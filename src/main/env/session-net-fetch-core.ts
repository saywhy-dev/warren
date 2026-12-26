/**
 * 绑定目标 Electron Session 的底层请求转发核心（零运行时 `electron` 依赖，支持无头单测）。
 *
 * 统一承载 `fetchRequestInSession`（`NetInterceptor` 标准 `Request` 透传）与
 * `pluginFetchInProxySession`（插件 `host.net.fetch` 受控代理通道）的共享 `net.request` 流式桥接：
 * - `POST/PUT/PATCH` 请求头与请求体（`string` 或 `ReadableStream`）流式透传（`stripSetCookie` 时同时剥离入站 `cookie`）；
 * - 响应前/响应后 `signal` abort、`req:abort`、`req:error` 与 Electron 45 `res:close` 全路径收敛与 `reader` 锁释放；
 * - 代理认证挑战统一经 `normalizeProxyHost`（大小写 + IPv6 方括号剥离 + 默认端口回退）匹配凭据，缺凭据直接拒绝。
 */
import { createHash } from 'node:crypto';
import type { Session } from 'electron';
import { ignoreExpectedCleanupError } from '../../shared/expected-error.ts';

const sessionProxyUrlResolvers = new WeakMap<Session, () => string | undefined>();

/** 绑定目标环境 Session 与动态有效代理 URL 解析器（供 2 参 `fetchRequestInSession` 透明走 `net.request`）。 */
export function registerSessionProxyResolver(ses: Session, resolver: () => string | undefined): void {
  sessionProxyUrlResolvers.set(ses, resolver);
}

/** 解除目标环境 Session 的代理 URL 解析器绑定（销毁环境时调用）。 */
export function unregisterSessionProxyResolver(ses: Session): void {
  sessionProxyUrlResolvers.delete(ses);
}

/** 查询当前 Session 绑定的有效代理 URL（无绑定或直连返回 `undefined`）。 */
export function lookupSessionProxyUrl(ses: Session): string | undefined {
  return sessionProxyUrlResolvers.get(ses)?.();
}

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
  origin?: string;
  credentials?: string;
  useSessionCookies?: boolean;
  cache?: string;
  redirect?: string;
  bypassCustomProtocolHandlers?: boolean;
}

export type NetRequestFactory = (options: NetRequestOptionsLike) => NetClientRequestLike;

export interface NetRequestStreamOptions {
  session: Session;
  url: string;
  method: string;
  origin?: string;
  headers: Iterable<[string, string]>;
  body?: string | ReadableStream<Uint8Array> | null;
  signal: AbortSignal;
  credentials?: string;
  useSessionCookies?: boolean;
  cache?: string;
  redirect: 'follow' | 'manual' | 'error';
  stripSetCookie?: boolean;
  fallbackAbortError?: () => Error;
  resolveProxyCreds?: () => ProxyCredentials | undefined;
  logContext?: string;
}

export interface NetRequestStreamResult {
  status: number;
  statusText: string;
  url: string;
  headers: Array<[string, string]>;
  isRedirect: boolean;
  redirectUrl?: string;
  body: ReadableStream<Uint8Array> | null;
  cancel: () => void;
  cleanup: () => Promise<void>;
}

/** 归一化代理主机名：去首尾空白、转小写、剥离 IPv6 方括号。 */
export function normalizeProxyHost(host: string): string {
  return host
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
}

function defaultPortForProtocol(protocol: string): string {
  switch (protocol.toLowerCase()) {
    case 'http:':
      return '80';
    case 'https:':
      return '443';
    case 'socks:':
    case 'socks4:':
    case 'socks4a:':
    case 'socks5:':
    case 'socks5h:':
      return '1080';
    default:
      return '';
  }
}

/** 从代理 URL 中解析可选认证凭据（支持单用户名或单密码令牌；仅用于主进程 `login` 事件校验）。 */
export function parseProxyCredentials(proxyUrl: string | null | undefined): ProxyCredentials | undefined {
  if (!proxyUrl) return undefined;
  try {
    const parsed = new URL(proxyUrl);
    if (!parsed.username && !parsed.password) return undefined;
    return {
      host: normalizeProxyHost(parsed.hostname),
      port: parsed.port || defaultPortForProtocol(parsed.protocol),
      username: decodeURIComponent(parsed.username),
      password: decodeURIComponent(parsed.password),
    };
  } catch (err) {
    console.warn('[session-net-fetch] 解析代理凭据失败:', err instanceof Error ? err.message : String(err));
    return undefined;
  }
}

/** 校验 Electron `login` 挑战的 `authInfo` 是否匹配给定代理凭据（主机名归一化 + 默认端口回退）。 */
export function matchProxyCredential(
  creds: ProxyCredentials | undefined,
  authInfo: { isProxy?: boolean; host?: string; port?: number },
): boolean {
  if (!creds || !authInfo.isProxy || typeof authInfo.host !== 'string') return false;
  if (normalizeProxyHost(authInfo.host) !== creds.host) return false;
  if (creds.port && authInfo.port) {
    return Number(creds.port) === authInfo.port;
  }
  return true;
}

/** 从多个环境代理 URL 中解析匹配指定 `host[:port]` 的首个凭据（用于 `app.on('login')`）。 */
export function resolveProxyCredentialFromUrls(
  proxyUrls: Iterable<string | null | undefined>,
  host: string,
  port?: number,
): { username: string; password: string } | null {
  for (const proxyUrl of proxyUrls) {
    if (!proxyUrl) continue;
    const creds = parseProxyCredentials(proxyUrl);
    if (creds && matchProxyCredential(creds, { isProxy: true, host, port })) {
      return { username: creds.username, password: creds.password };
    }
  }
  return null;
}

function buildResponseHeaderEntries(
  raw: Record<string, string | string[] | undefined>,
  stripSetCookie: boolean,
): Array<[string, string]> {
  const entries: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    // Electron net.request 已自动解压 gzip/deflate/br，剥离压缩头与压缩前长度避免下游误判
    if (lower === 'content-encoding' || lower === 'content-length') continue;
    if (stripSetCookie && (lower === 'set-cookie' || lower === 'set-cookie2')) continue;
    const items = Array.isArray(value) ? value : [String(value)];
    for (const item of items) {
      entries.push([lower, item]);
    }
  }
  return entries;
}

function toHeaders(entries: ReadonlyArray<[string, string]>, redirectUrl?: string): Headers {
  const headers = new Headers();
  for (const [key, value] of entries) {
    try {
      headers.append(key, value);
    } catch (err) {
      console.warn(`[session-net-fetch] 跳过非法响应头 ${key}:`, err instanceof Error ? err.message : String(err));
    }
  }
  if (redirectUrl && !headers.has('location')) {
    headers.set('location', redirectUrl);
  }
  return headers;
}

function toAbortError(signal: AbortSignal, fallback?: () => Error): Error {
  if (signal.reason instanceof Error) return signal.reason;
  if (fallback) return fallback();
  return Object.assign(new Error('Request aborted'), { name: 'AbortError' });
}

function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

function forwardRequestBody(
  req: NetClientRequestLike,
  method: string,
  body: string | ReadableStream<Uint8Array> | null | undefined,
  isCancelled: () => boolean,
  onReaderChange: (reader: ReadableStreamDefaultReader<Uint8Array> | null) => void,
): Promise<void> {
  const upperMethod = method.toUpperCase();
  if (upperMethod === 'GET' || upperMethod === 'HEAD' || body === undefined || body === null) {
    if (!isCancelled()) req.end();
    return Promise.resolve();
  }
  if (typeof body === 'string') {
    if (!isCancelled()) {
      req.write(body);
      req.end();
    }
    return Promise.resolve();
  }
  const bodyReader = body.getReader();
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

/** 共享 `net.request` 流式桥接原语，供 `fetchRequestInSession` 与 `pluginFetchInProxySession` 共用。 */
export function executeNetRequestStreamWith(
  createRequest: NetRequestFactory,
  options: NetRequestStreamOptions,
): Promise<NetRequestStreamResult> {
  const { signal, logContext = 'session-net-fetch', stripSetCookie = false } = options;
  const abortError = () => toAbortError(signal, options.fallbackAbortError);
  if (signal.aborted) {
    return Promise.reject(abortError());
  }

  return new Promise<NetRequestStreamResult>((resolve, reject) => {
    let settled = false;
    let streamEnded = false;
    let cancelled = false;
    let finalUrl = options.url;
    const triedCredFingerprints = new Set<string>();
    let activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;

    // Electron 45 net.request 要求 credentials='same-origin' 必同时传 origin；无 origin 时按 useSessionCookies 归一化
    const effectiveCredentials =
      options.credentials === 'same-origin' && !options.origin
        ? options.useSessionCookies === false
          ? 'omit'
          : 'include'
        : options.credentials;
    const req = createRequest({
      session: options.session,
      url: options.url,
      method: options.method,
      ...(options.origin ? { origin: options.origin } : {}),
      credentials: effectiveCredentials,
      useSessionCookies: options.useSessionCookies,
      cache: options.cache,
      redirect: options.redirect,
      bypassCustomProtocolHandlers: true,
    });

    for (const [key, value] of options.headers) {
      if (stripSetCookie && key.toLowerCase() === 'cookie') continue;
      try {
        req.setHeader(key, value);
      } catch (err) {
        console.warn(`[${logContext}] 跳过受保护请求头 ${key}:`, err instanceof Error ? err.message : String(err));
      }
    }

    const cancelBodyReader = () => {
      const current = activeReader;
      activeReader = null;
      if (!current) return;
      void current.cancel().catch((err) => {
        ignoreExpectedCleanupError(err, 'stream-aborted', { context: `${logContext}:cancelReader` });
      });
    };

    const abortReq = () => {
      cancelled = true;
      cancelBodyReader();
      try {
        req.abort();
      } catch (err) {
        ignoreExpectedCleanupError(err, 'stream-aborted', { context: `${logContext}:abortReq` });
      }
    };

    const failStream = (err: unknown) => {
      if (streamEnded) return;
      streamEnded = true;
      try {
        streamController?.error(toError(err));
      } catch (streamErr) {
        ignoreExpectedCleanupError(streamErr, 'stream-aborted', { context: `${logContext}:failStream` });
      }
    };

    const detachAbort = () => {
      signal.removeEventListener('abort', onAbort);
    };

    const onPreResponseAbort = () => {
      rejectOnce(options.fallbackAbortError ? options.fallbackAbortError() : new Error('Request aborted'));
    };

    const cleanup = async () => {
      detachAbort();
      req.removeListener('abort', onPreResponseAbort);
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
      const err = abortError();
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
      const creds = options.resolveProxyCreds?.();
      if (creds && matchProxyCredential(creds, authInfo)) {
        const hostKey = normalizeProxyHost(authInfo.host ?? '');
        const credFp = createHash('sha256')
          .update(`${hostKey}:${authInfo.port ?? ''}\0${creds.username}\0${creds.password}`)
          .digest('hex');
        if (triedCredFingerprints.has(credFp)) {
          callback();
          return;
        }
        triedCredFingerprints.add(credFp);
        callback(creds.username, creds.password);
        return;
      }
      // 缺凭据直接拒绝认证，严禁静默放行
      callback();
    });

    req.on('redirect', (rawStatusCode, _method, rawRedirectUrl, rawResponseHeaders) => {
      const statusCode = Number(rawStatusCode);
      const redirectUrl = typeof rawRedirectUrl === 'string' ? rawRedirectUrl : '';
      if (options.redirect === 'manual') {
        if (settled) return;
        settled = true;
        req.removeListener('abort', onPreResponseAbort);
        const headers = buildResponseHeaderEntries(
          rawResponseHeaders as Record<string, string | string[] | undefined>,
          stripSetCookie,
        );
        abortReq();
        resolve({
          status: statusCode,
          statusText: '',
          url: options.url,
          headers,
          isRedirect: true,
          ...(redirectUrl ? { redirectUrl } : {}),
          body: null,
          cancel: abortReq,
          cleanup,
        });
        return;
      }
      if (options.redirect === 'error') {
        abortReq();
        rejectOnce(new TypeError('Redirect was cancelled'));
        return;
      }
      if (redirectUrl) {
        try {
          finalUrl = new URL(redirectUrl, finalUrl).toString();
        } catch {
          finalUrl = redirectUrl;
        }
      }
      req.followRedirect();
    });

    req.on('response', (rawRes) => {
      const res = rawRes as NetClientResponseLike;
      if (settled) return;
      settled = true;
      req.removeListener('abort', onPreResponseAbort);
      const status = res.statusCode;
      const headers = buildResponseHeaderEntries(res.headers, stripSetCookie);
      const bodyless = status < 200 || status === 204 || status === 205 || status === 304;
      if (bodyless) {
        detachAbort();
        resolve({
          status,
          statusText: res.statusMessage ?? '',
          url: finalUrl,
          headers,
          isRedirect: false,
          body: null,
          cancel: abortReq,
          cleanup,
        });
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
              ignoreExpectedCleanupError(err, 'stream-aborted', { context: `${logContext}:enqueue` });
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
              ignoreExpectedCleanupError(err, 'already-closed', { context: `${logContext}:close` });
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
          // Electron 45 实测：响应头到达后调 req.abort() 仅触发 res:close（不发 aborted/end/error）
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
      resolve({
        status,
        statusText: res.statusMessage ?? '',
        url: finalUrl,
        headers,
        isRedirect: false,
        body,
        cancel: () => {
          failStream(abortError());
          abortReq();
        },
        cleanup,
      });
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

    void forwardRequestBody(
      req,
      options.method,
      options.body,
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
export async function fetchRequestInSessionWith(
  createRequest: NetRequestFactory,
  ses: Session,
  request: Request,
  resolveProxyCreds?: () => ProxyCredentials | undefined,
): Promise<Response> {
  const boundProxyUrl = lookupSessionProxyUrl(ses);
  if (
    resolveProxyCreds !== undefined ||
    Boolean(boundProxyUrl) ||
    request.redirect === 'manual' ||
    request.credentials === 'omit'
  ) {
    const effectiveCredsResolver =
      resolveProxyCreds ??
      (() => {
        const currentUrl = lookupSessionProxyUrl(ses);
        return currentUrl ? parseProxyCredentials(currentUrl) : undefined;
      });
    const requestOrigin = request.headers.get('origin') || undefined;
    const result = await executeNetRequestStreamWith(createRequest, {
      session: ses,
      url: request.url,
      method: request.method,
      origin: requestOrigin,
      headers: request.headers.entries(),
      body: request.body,
      signal: request.signal,
      credentials: request.credentials,
      useSessionCookies: request.credentials !== 'omit',
      cache: request.cache,
      redirect: request.redirect,
      stripSetCookie: request.credentials === 'omit',
      resolveProxyCreds: effectiveCredsResolver,
    });
    const attachUrl = (response: Response): Response => {
      if (result.url) {
        try {
          Object.defineProperty(response, 'url', { value: result.url, configurable: true });
        } catch (err) {
          console.warn('[session-net-fetch] 写入 response.url 跳过:', err instanceof Error ? err.message : String(err));
        }
      }
      return response;
    };
    if (result.isRedirect) {
      await result.cleanup();
      return attachUrl(
        new Response(null, { status: result.status, headers: toHeaders(result.headers, result.redirectUrl) }),
      );
    }
    if (result.body === null) {
      await result.cleanup();
      return attachUrl(
        new Response(null, {
          status: result.status,
          statusText: result.statusText,
          headers: toHeaders(result.headers),
        }),
      );
    }
    return attachUrl(
      new Response(result.body, {
        status: result.status,
        statusText: result.statusText,
        headers: toHeaders(result.headers),
      }),
    );
  }
  return ses.fetch(request, { bypassCustomProtocolHandlers: true });
}
