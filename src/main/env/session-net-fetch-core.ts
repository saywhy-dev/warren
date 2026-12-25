/**
 * 绑定目标 Electron Session 的底层请求转发核心（零运行时 `electron` 依赖，支持无头单测）。
 *
 * 通过注入 `createRequest` 适配 `electron.net.request`，完整覆盖：
 * - `POST/PUT/PATCH` 请求头与请求体流式透传（`credentials: 'omit'` 时同时剥离入站 `cookie` 头）；
 * - 响应前/响应后 `request.signal` abort、`req:abort` 与 `req:error` 全路径收敛与 `reader` 锁释放；
 * - 代理认证挑战仅允许匹配目标环境自身凭据，缺凭据直接 `callback()` 拒绝。
 */
import type { Session } from 'electron';
import { ignoreExpectedCleanupError } from '../../shared/expected-error.ts';

export interface ProxyCredentials {
  readonly host: string;
  readonly port: string;
  readonly username: string;
  readonly password: string;
}

interface NetClientResponseLike {
  readonly statusCode: number;
  readonly statusMessage?: string;
  readonly headers: Record<string, string | string[] | undefined>;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  pause?(): void;
  resume?(): void;
}

export interface NetClientRequestLike {
  setHeader(name: string, value: string): void;
  write(chunk: Buffer | Uint8Array | string): void;
  end(): void;
  abort(): void;
  followRedirect(): void;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  once(event: string, listener: (...args: unknown[]) => void): unknown;
  removeListener(event: string, listener: (...args: unknown[]) => void): unknown;
}

interface NetRequestOptionsLike {
  session: Session;
  url: string;
  method: string;
  credentials?: string;
  useSessionCookies?: boolean;
  cache?: string;
  redirect?: string;
  bypassCustomProtocolHandlers?: boolean;
}

export type NetRequestFactory = (options: NetRequestOptionsLike) => NetClientRequestLike;

function normalizeProxyHost(host: string): string {
  return host
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
}

/** 从代理 URL 中解析可选认证凭据（支持单用户名或单密码令牌；仅用于主进程 `login` 事件校验）。 */
export function parseProxyCredentials(proxyUrl: string | null | undefined): ProxyCredentials | undefined {
  if (!proxyUrl) return undefined;
  try {
    const parsed = new URL(proxyUrl);
    if (!parsed.username && !parsed.password) return undefined;
    return {
      host: normalizeProxyHost(parsed.hostname),
      port: parsed.port,
      username: decodeURIComponent(parsed.username),
      password: decodeURIComponent(parsed.password),
    };
  } catch (err) {
    console.warn('[session-net-fetch] 解析代理凭据失败:', err instanceof Error ? err.message : String(err));
    return undefined;
  }
}

function buildResponseHeaders(raw: Record<string, string | string[] | undefined>, stripSetCookie: boolean): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    // Electron net.request 已自动解压 gzip/deflate/br，剥离压缩头与压缩前长度避免下游误判
    if (lower === 'content-encoding' || lower === 'content-length') continue;
    if (stripSetCookie && (lower === 'set-cookie' || lower === 'set-cookie2')) continue;
    const items = Array.isArray(value) ? value : [String(value)];
    for (const item of items) {
      try {
        headers.append(lower, item);
      } catch (err) {
        console.warn(`[session-net-fetch] 跳过非法响应头 ${lower}:`, err instanceof Error ? err.message : String(err));
      }
    }
  }
  return headers;
}

function toAbortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : Object.assign(new Error('Request aborted'), { name: 'AbortError' });
}

function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

function forwardBody(
  req: NetClientRequestLike,
  request: Request,
  isCancelled: () => boolean,
  onReaderChange: (reader: ReadableStreamDefaultReader<Uint8Array> | null) => void,
): Promise<void> {
  const method = request.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || !request.body) {
    if (!isCancelled()) req.end();
    return Promise.resolve();
  }
  const bodyReader = request.body.getReader();
  onReaderChange(bodyReader);
  return (async () => {
    try {
      while (!isCancelled()) {
        const { value, done } = await bodyReader.read();
        if (done) break;
        if (value && value.byteLength > 0 && !isCancelled()) {
          req.write(Buffer.from(value));
        }
      }
      if (!isCancelled()) req.end();
    } finally {
      onReaderChange(null);
      bodyReader.releaseLock();
    }
  })();
}

/** 使用指定 `createRequest` 工厂执行绑定 `Session` 的 `net.request` 转发。 */
function fetchViaNetRequestWith(
  createRequest: NetRequestFactory,
  ses: Session,
  request: Request,
  resolveProxyCreds?: () => ProxyCredentials | undefined,
): Promise<Response> {
  const signal = request.signal;
  if (signal.aborted) {
    return Promise.reject(toAbortError(signal));
  }

  return new Promise<Response>((resolve, reject) => {
    let settled = false;
    let streamEnded = false;
    let cancelled = false;
    let activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
    const stripSetCookie = request.credentials === 'omit';

    const req = createRequest({
      session: ses,
      url: request.url,
      method: request.method,
      credentials: request.credentials,
      useSessionCookies: request.credentials !== 'omit',
      cache: request.cache,
      redirect: request.redirect,
      bypassCustomProtocolHandlers: true,
    });

    request.headers.forEach((value, key) => {
      if (stripSetCookie && key.toLowerCase() === 'cookie') return;
      try {
        req.setHeader(key, value);
      } catch (err) {
        console.warn(`[session-net-fetch] 跳过受保护请求头 ${key}:`, err instanceof Error ? err.message : String(err));
      }
    });

    const cancelBodyReader = () => {
      const current = activeReader;
      activeReader = null;
      if (!current) return;
      void current.cancel().catch((err) => {
        ignoreExpectedCleanupError(err, 'stream-aborted', { context: 'session-net-fetch:cancelReader' });
      });
    };

    const abortReq = () => {
      cancelled = true;
      cancelBodyReader();
      try {
        req.abort();
      } catch (err) {
        ignoreExpectedCleanupError(err, 'stream-aborted', { context: 'session-net-fetch:abortReq' });
      }
    };

    const failStream = (err: unknown) => {
      if (streamEnded) return;
      streamEnded = true;
      try {
        streamController?.error(toError(err));
      } catch (streamErr) {
        ignoreExpectedCleanupError(streamErr, 'stream-aborted', { context: 'session-net-fetch:failStream' });
      }
    };

    const detachAbort = () => {
      signal.removeEventListener('abort', onAbort);
    };

    const onPreResponseAbort = () => {
      rejectOnce(new Error('Request aborted'));
    };

    const rejectOnce = (err: unknown) => {
      if (settled) return;
      settled = true;
      cancelled = true;
      cancelBodyReader();
      req.removeListener('abort', onPreResponseAbort);
      detachAbort();
      reject(toError(err));
    };

    const onAbort = () => {
      const err = toAbortError(signal);
      abortReq();
      if (!settled) {
        rejectOnce(err);
        return;
      }
      detachAbort();
      failStream(err);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    req.once('abort', onPreResponseAbort);

    req.on('login', (rawAuthInfo, rawCallback) => {
      const authInfo = rawAuthInfo as { isProxy?: boolean; host?: string; port?: number };
      const callback = rawCallback as (username?: string, password?: string) => void;
      const creds = resolveProxyCreds?.();
      if (
        authInfo.isProxy &&
        creds &&
        typeof authInfo.host === 'string' &&
        normalizeProxyHost(authInfo.host) === creds.host &&
        (!creds.port || !authInfo.port || Number(creds.port) === authInfo.port)
      ) {
        callback(creds.username, creds.password);
        return;
      }
      // 缺凭据直接拒绝认证，严禁静默放行
      callback();
    });

    req.on('redirect', (rawStatusCode, _method, rawRedirectUrl, rawResponseHeaders) => {
      const statusCode = Number(rawStatusCode);
      const redirectUrl = typeof rawRedirectUrl === 'string' ? rawRedirectUrl : '';
      if (request.redirect === 'manual') {
        if (settled) return;
        settled = true;
        req.removeListener('abort', onPreResponseAbort);
        detachAbort();
        const headers = buildResponseHeaders(
          rawResponseHeaders as Record<string, string | string[] | undefined>,
          stripSetCookie,
        );
        if (redirectUrl && !headers.has('location')) headers.set('location', redirectUrl);
        abortReq();
        resolve(new Response(null, { status: statusCode, headers }));
        return;
      }
      if (request.redirect === 'error') {
        abortReq();
        rejectOnce(new TypeError('Redirect was cancelled'));
        return;
      }
      req.followRedirect();
    });

    req.on('response', (rawRes) => {
      const res = rawRes as NetClientResponseLike;
      if (settled) return;
      settled = true;
      req.removeListener('abort', onPreResponseAbort);
      const status = res.statusCode;
      const headers = buildResponseHeaders(res.headers, stripSetCookie);
      const bodyless = status < 200 || status === 204 || status === 205 || status === 304;
      if (bodyless) {
        detachAbort();
        resolve(new Response(null, { status, statusText: res.statusMessage ?? '', headers }));
        return;
      }
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          streamController = controller;
          res.on('data', (rawChunk) => {
            if (streamEnded) return;
            const chunk = rawChunk as Buffer;
            try {
              controller.enqueue(new Uint8Array(chunk));
              if (controller.desiredSize !== null && controller.desiredSize <= 0) {
                res.pause?.();
              }
            } catch (err) {
              ignoreExpectedCleanupError(err, 'stream-aborted', { context: 'session-net-fetch:enqueue' });
              streamEnded = true;
              detachAbort();
              abortReq();
            }
          });
          res.on('end', () => {
            if (streamEnded) return;
            streamEnded = true;
            detachAbort();
            try {
              controller.close();
            } catch (err) {
              ignoreExpectedCleanupError(err, 'already-closed', { context: 'session-net-fetch:close' });
            }
          });
          res.on('error', (err) => {
            detachAbort();
            failStream(err);
          });
          res.on('aborted', () => {
            detachAbort();
            failStream(new Error('response aborted'));
          });
          res.on('close', () => {
            detachAbort();
            failStream(new Error('response closed'));
          });
        },
        pull() {
          res.resume?.();
        },
        cancel() {
          streamEnded = true;
          detachAbort();
          abortReq();
        },
      });
      resolve(new Response(body, { status, statusText: res.statusMessage ?? '', headers }));
    });

    req.on('error', (err) => {
      abortReq();
      if (!settled) {
        rejectOnce(err);
        return;
      }
      detachAbort();
      failStream(err);
    });

    void forwardBody(
      req,
      request,
      () => cancelled || signal.aborted,
      (nextReader) => {
        activeReader = nextReader;
      },
    ).catch((err) => {
      abortReq();
      if (!settled) rejectOnce(err);
      else failStream(err);
    });
  });
}

/** 严格绑定指定 `Session` 发起请求，杜绝全局 `net.fetch` 漂移至 `defaultSession`。 */
export function fetchRequestInSessionWith(
  createRequest: NetRequestFactory,
  ses: Session,
  request: Request,
  resolveProxyCreds?: () => ProxyCredentials | undefined,
): Promise<Response> {
  if (request.redirect === 'manual' || request.credentials === 'omit') {
    return fetchViaNetRequestWith(createRequest, ses, request, resolveProxyCreds);
  }
  return ses.fetch(request, { bypassCustomProtocolHandlers: true });
}
