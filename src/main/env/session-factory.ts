import type { X509Certificate } from 'node:crypto';
import electron, { type BrowserWindow, type Session, type WebContents } from 'electron';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import type { EphemeralReaderHandle } from '../browser/ops/batch-reader.ts';
import {
  clearCookies,
  copyCookies,
  importCookies,
  listCookies,
  type CookieFilter,
  type CookieInput,
} from '../browser/cookies.ts';
import { makeEvent } from '../domain/environment.ts';
import { leafSignedByCa, parseCa } from '../domain/trusted-ca.ts';
import { chromeUserAgent } from '../domain/user-agent.ts';
import { addExtension, listExtensions, removeExtension } from '../extensions.ts';
import { NetInterceptor } from '../net/interceptor.ts';
import { EnvironmentNetOps, type NetInterceptable } from '../net/ops.ts';
import { executeNetRequestStream, fetchRequestInSession, parseProxyCredentials } from './session-net-fetch.ts';
import { registerSessionProxyResolver, unregisterSessionProxyResolver } from './session-net-fetch-core.ts';
import { demoPage } from '../demo-page.ts';
import { newTabPage } from '../newtab.ts';
import { redactUrl, stripProxyCredentials } from '../../shared/redact.ts';
import { ignoreExpectedCleanupError } from '../../shared/expected-error.ts';
import type { Store } from '../store.ts';
import { Telemetry, type ConsoleEntry, type NetworkEntry } from '../telemetry.ts';
import type {
  CookieSummary,
  EnvironmentConfig,
  PluginBusEventType,
  TelemetryCursorPage,
  TelemetryEnvStats,
  TelemetryHealthState,
} from '../../shared/types.ts';
import { validateProxyUrl } from '../../shared/validation.ts';

function requireElectron(): typeof import('electron') {
  const raw: unknown = electron;
  if (typeof raw !== 'object' || raw === null) {
    throw new Error('electron runtime unavailable in current environment');
  }
  return raw as typeof import('electron');
}

export interface SessionFactoryDeps {
  store: Store;
  onChange: () => void;
  hasActiveDownload?: (id: string) => boolean;
  emitBusEvent?: (type: PluginBusEventType, environmentId: string, payload: Record<string, unknown>) => void;
  createInterceptor?: (id: string, record: (type: string, message: string) => void) => NetInterceptable;
  sessionFromPath?: (storagePath: string) => Session;
  createOffscreenWindow?: (options: Electron.BrowserWindowConstructorOptions) => BrowserWindow;
  executeNetRequest?: typeof executeNetRequestStream;
  fetchRequest?: typeof fetchRequestInSession;
  onProxyUpdated?: (envId: string) => void;
}

const ALLOWED_ENV_PERMISSIONS = new Set(['clipboard-read', 'clipboard-sanitized-write']);

/**
 * 环境 Session 工厂与运行时资源管理：
 * 负责 Session 创建、代理配置、`trustedCa` X509 验证、`warren://newtab` 协议注册、
 * `chromeUserAgent` 绑定、扩展加载、`#netOps` 与 `telemetry` 挂载及 Cookie 受控通道。
 */
export class EnvSessionFactory {
  #store: Store;
  #onChange: () => void;
  #hasActiveDownload?: (id: string) => boolean;
  #sessionFromPath?: (storagePath: string) => Session;
  #createOffscreenWindow?: (options: Electron.BrowserWindowConstructorOptions) => BrowserWindow;
  #executeNetRequest: typeof executeNetRequestStream;
  #fetchRequest: typeof fetchRequestInSession;
  #onProxyUpdated?: (envId: string) => void;
  #sessions = new Map<string, Session>();
  #sessionPaths = new Map<string, string>();
  #freeSessions: Array<{ storagePath: string; session: Session }> = [];
  #sessionToEnvId = new WeakMap<Session, string>();
  #trustedCas = new Map<string, X509Certificate | undefined>();
  #networkQueues = new Map<string, Promise<unknown>>();
  #lastEffectiveProxy = new Map<string, string | null>();
  #failedNetworkSync = new Set<string>();
  #netOps: EnvironmentNetOps;
  #telemetry: Telemetry;

  constructor(deps: SessionFactoryDeps) {
    this.#store = deps.store;
    this.#onChange = deps.onChange;
    this.#hasActiveDownload = deps.hasActiveDownload;
    this.#sessionFromPath = deps.sessionFromPath;
    this.#createOffscreenWindow = deps.createOffscreenWindow;
    this.#executeNetRequest = deps.executeNetRequest ?? executeNetRequestStream;
    this.#fetchRequest = deps.fetchRequest ?? fetchRequestInSession;
    this.#onProxyUpdated = deps.onProxyUpdated;
    this.#netOps = new EnvironmentNetOps({
      record: (type, message, actor, envId) => this.#store.record(makeEvent(type, message, actor, envId)),
      onChange: () => this.#onChange(),
      createInterceptor:
        deps.createInterceptor ??
        ((id, record) =>
          new NetInterceptor(
            record,
            (hit) =>
              deps.emitBusEvent?.('net.hit', id, {
                ruleId: hit.ruleId,
                action: hit.action,
                method: hit.method,
                url: redactUrl(hit.url),
                status: hit.status,
              }),
            (ses, request) => this.#fetchRequest(ses, request, () => parseProxyCredentials(this.effectiveProxyFor(id))),
          )),
    });
    // 遥测也落在同一个库上（console / network 摘要）
    this.#telemetry = new Telemetry(this.#store.database);
  }

  get telemetryWriteStats(): { writes: number; ms: number } {
    return this.#telemetry.writeStats;
  }

  existingSession(id: string): Session | undefined {
    return this.#sessions.get(id);
  }

  envIdForSession(ses: Session): string | undefined {
    return this.#sessionToEnvId.get(ses);
  }

  /** 读取当前环境的有效代理 URL（显式直连 `null` 绝不回退旧 `store.configFor`）。 */
  effectiveProxyFor(id: string): string | undefined {
    if (this.#failedNetworkSync.has(id)) return undefined;
    if (this.#lastEffectiveProxy.has(id)) {
      return this.#lastEffectiveProxy.get(id) ?? undefined;
    }
    return this.#store.configFor(id)?.proxy;
  }

  trustedCaFor(id: string): X509Certificate | undefined {
    return this.#trustedCas.get(id);
  }

  sessionFor(id: string, storagePath: string): Session {
    const existing = this.#sessions.get(id);
    if (existing) return existing;
    let resolvedPath = storagePath;
    let created: Session | undefined;
    const exactIdx = this.#freeSessions.findIndex((slot) => slot.storagePath === storagePath);
    if (exactIdx >= 0) {
      const [slot] = this.#freeSessions.splice(exactIdx, 1);
      created = slot!.session;
      resolvedPath = slot!.storagePath;
    } else if (this.#freeSessions.length > 0 && !this.#hasPersistedSessionData(storagePath)) {
      // Electron 45 无 BrowserContext 销毁 API，新建空白环境复用已彻底清空的 retired 槽位以保持 FD 常数界
      const slot = this.#freeSessions.pop()!;
      created = slot.session;
      resolvedPath = slot.storagePath;
      this.#store.updateStoragePath?.(id, resolvedPath);
    }
    if (!created) {
      const createSession = this.#sessionFromPath ?? ((dir: string) => requireElectron().session.fromPath(dir));
      created = createSession(storagePath);
    }
    created.setUserAgent(chromeUserAgent(created.getUserAgent()));
    created.setPermissionRequestHandler((_wc, permission, callback) => {
      callback(ALLOWED_ENV_PERMISSIONS.has(permission));
    });
    /*
     * 内置页面（`warren://newtab`）挂**每环境自己的 session**。
     *
     * 不能挂在 `electron.protocol` 上：那一个只作用于默认 session，而页面跑在环境
     * session 里（实测症状：`loadURL` 报 `ERR_FAILED (-2)`，标签一片空白）。
     * `warren-plugin://` 没踩到这条是因为渲染层在默认 session 里。
     */
    created.protocol.handle('warren', (request) => {
      const url = new URL(request.url);
      if (url.hostname === 'newtab') {
        return new Response(newTabPage(this.#store.get(id)), {
          headers: {
            'content-type': 'text/html; charset=utf-8',
            'x-content-type-options': 'nosniff',
            'cache-control': 'no-store',
          },
        });
      }
      if (url.hostname === 'demo') {
        const role = url.searchParams.get('role') === 'agent' ? 'agent' : 'person';
        const note = url.searchParams.get('note') ?? undefined;
        const checked = url.searchParams.get('checked') === '1';
        const done = url.searchParams.get('done') === '1' || checked;
        return new Response(demoPage({ role, environment: this.#store.get(id), note, checked, done }), {
          headers: {
            'content-type': 'text/html; charset=utf-8',
            'x-content-type-options': 'nosniff',
            'cache-control': 'no-store',
          },
        });
      }
      return new Response('not found', { status: 404 });
    });
    this.#sessions.set(id, created);
    this.#sessionPaths.set(id, resolvedPath);
    this.#sessionToEnvId.set(created, id);
    registerSessionProxyResolver(created, () => this.effectiveProxyFor(id));
    return created;
  }

  #hasPersistedSessionData(storagePath: string): boolean {
    return (
      existsSync(path.join(storagePath, 'Cookies')) ||
      existsSync(path.join(storagePath, 'Local Storage')) ||
      existsSync(path.join(storagePath, 'Session Storage'))
    );
  }

  /** 运行中或没运行的环境都要能拿到 session（cookie 是磁盘上的状态，不依赖页面）。 */
  sessionOf(id: string): Session {
    const config = this.#store.configFor(id);
    if (!config) throw Object.assign(new Error(`unknown environment ${id}`), { code: 'ENV_NOT_FOUND' });
    return this.sessionFor(id, config.storagePath);
  }

  /**
   * 为后台并发读池创建一个与环境共享 Session 的隐藏离屏页面；
   * 绝不显示窗口、不抢焦点、不碰主窗口视图栈，并在 `close()` 中销毁渲染进程。
   */
  async openOffscreenReaderPage(id: string): Promise<EphemeralReaderHandle> {
    const ses = this.sessionOf(id);
    await this.ensureNetworkSynced(id, ses);
    const winOpts: Electron.BrowserWindowConstructorOptions = {
      show: false,
      width: 1280,
      height: 800,
      focusable: false,
      skipTaskbar: true,
      webPreferences: {
        session: ses,
        offscreen: true,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
      },
    };
    const win = this.#createOffscreenWindow
      ? this.#createOffscreenWindow(winOpts)
      : new (requireElectron().BrowserWindow)(winOpts);
    try {
      win.webContents.stopPainting?.();
    } catch (err) {
      ignoreExpectedCleanupError(err, 'already-destroyed', { context: 'session-factory:stopPainting' });
    }

    const load = async (url: string, timeoutMs: number): Promise<void> => {
      await this.ensureNetworkSynced(id, ses);
      return new Promise((resolve, reject) => {
        if (win.isDestroyed()) {
          reject(new Error('offscreen reader window already destroyed'));
          return;
        }
        let settled = false;
        const done = (err?: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (!win.isDestroyed()) {
            win.webContents.off('did-finish-load', onDone);
            win.webContents.off('did-fail-load', onFail);
          }
          if (err) reject(err);
          else resolve();
        };
        const onDone = () => done();
        const onFail = (_e: unknown, code: number, desc: string, _failedUrl: string, isMainFrame: boolean) => {
          if (!isMainFrame || code === -3) return;
          done(new Error(`页面加载失败 (${code}): ${desc}`));
        };
        const timer = setTimeout(() => done(new Error(`页面加载超时 ${timeoutMs}ms: ${url}`)), timeoutMs);
        win.webContents.once('did-finish-load', onDone);
        win.webContents.on('did-fail-load', onFail);
        void win.loadURL(url).catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          if (!/ERR_ABORTED/i.test(msg)) done(err instanceof Error ? err : new Error(msg));
        });
      });
    };

    const client = {
      currentUrl: () => (win.isDestroyed() ? '' : win.webContents.getURL()),
      title: async () => (win.isDestroyed() ? '' : win.webContents.getTitle()),
      evaluate: async (fn: string, arg?: unknown) => {
        if (win.isDestroyed()) throw new Error('offscreen reader window destroyed');
        const expr = `(${fn})(${JSON.stringify(arg)})`;
        return win.webContents.executeJavaScript(expr, true);
      },
    };

    return {
      client,
      load,
      close: () => {
        if (!win.isDestroyed()) win.destroy();
      },
    };
  }

  /** 同步 O(1) 判断当前环境 Session 是否已完成代理与 CA 同步且无在途队列/失败脏态。 */
  isNetworkSynced(id: string): boolean {
    return !this.#networkQueues.has(id) && this.#lastEffectiveProxy.has(id) && !this.#failedNetworkSync.has(id);
  }

  /** 确保目标环境 Session 的代理与 CA 同步队列已完成（冷环境或上次同步失败时强制重跑 `syncSessionNetwork`）。 */
  async ensureNetworkSynced(id: string, ses?: Session): Promise<void> {
    while (this.#networkQueues.has(id)) {
      await this.#networkQueues.get(id);
    }
    const target = ses ?? this.sessionOf(id);
    if (!this.#lastEffectiveProxy.has(id) || this.#failedNetworkSync.has(id)) {
      await this.syncSessionNetwork(id, undefined, target);
    }
  }

  /** 使用目标环境的隔离 Electron Session 直接发起只读 GET 请求（自动复用环境 Cookie、代理与自定义 CA）。 */
  async fetchInSession(
    id: string,
    url: string,
    opts: { method?: string; headers?: Record<string, string> } = {},
  ): Promise<{
    ok: boolean;
    status: number;
    statusText: string;
    url: string;
    headers: Record<string, string>;
    body: string;
  }> {
    const ses = this.sessionOf(id);
    await this.ensureNetworkSynced(id, ses);
    const req = new Request(url, {
      method: opts.method ?? 'GET',
      headers: opts.headers,
      credentials: 'include',
      redirect: 'follow',
    });
    const resp = await this.#fetchRequest(ses, req, () => parseProxyCredentials(this.effectiveProxyFor(id)));
    const body = await resp.text();
    const headers: Record<string, string> = {};
    resp.headers.forEach((v, k) => {
      headers[k] = v;
    });
    return {
      ok: resp.ok,
      status: resp.status,
      statusText: resp.statusText,
      url: resp.url || url,
      headers,
      body,
    };
  }

  /**
   * 插件 `host.net.fetch` 受控代理会话通道（PB2 / H5）：
   * 基于 Electron 45.5.0 实测，使用 `net.request`（而非会在 `redirect: 'manual'` 抛错、
   * 且在 `credentials: 'omit'` 抑制代理 `login` 的 `ses.fetch`）：
   * - `credentials: 'omit'` + `useSessionCookies: false` + `cache: 'no-store'`：零 Cookie 双向泄露；
   * - `redirect: 'manual'` + `'redirect'` 事件：向调用方交回真实 3xx + Location 逐跳重跑 `net-guard`；
   * - `bypassCustomProtocolHandlers: true`：严防被 `interceptor.ts` 劫持漂移至 `defaultSession`；
   * - `'login'` 事件仅使用目标环境自身 proxy URL 凭据；缺凭据直接 `callback()` 拒绝认证。
   */
  async pluginFetchInProxySession(
    id: string,
    request: {
      url: string;
      method: string;
      headers: Record<string, string>;
      body?: string;
      signal: AbortSignal;
    },
  ): Promise<{
    response: {
      status: number;
      statusText: string;
      url?: string;
      headers: Record<string, string>;
      body: ReadableStream<Uint8Array> | null;
      cancel?: () => void;
    };
    cleanup?: () => Promise<void>;
  }> {
    // 等待在途代理同步队列完成，且对离线（stopped/冷启动 dormant）首次创建 Session 强制先执行 syncSessionNetwork
    const ses = this.sessionOf(id);
    await this.ensureNetworkSynced(id, ses);
    const effectiveProxy = this.#lastEffectiveProxy.get(id);
    if (!effectiveProxy) {
      throw Object.assign(
        new Error(`PLUGIN_FETCH_PROXY_UNAVAILABLE: 环境 ${id} 未配置有效代理，拒绝在未设代理的 Session 上直连发包`),
        { code: 'PLUGIN_FETCH_PROXY_UNAVAILABLE' },
      );
    }

    const proxyCreds = parseProxyCredentials(effectiveProxy);
    const result = await this.#executeNetRequest({
      session: ses,
      url: request.url,
      method: request.method,
      headers: Object.entries(request.headers),
      body: request.body,
      signal: request.signal,
      credentials: 'omit',
      useSessionCookies: false,
      cache: 'no-store',
      redirect: 'manual',
      stripSetCookie: true,
      fallbackAbortError: () => Object.assign(new Error('PLUGIN_CALL_CANCELLED'), { code: 'PLUGIN_CALL_CANCELLED' }),
      resolveProxyCreds: () => proxyCreds,
      logContext: 'session-factory',
    });

    const headers: Record<string, string> = {};
    for (const [key, value] of result.headers) {
      headers[key] = Object.hasOwn(headers, key) ? `${headers[key]}, ${value}` : value;
    }
    if (result.isRedirect && result.redirectUrl) {
      headers.location = result.redirectUrl;
    }

    return {
      response: {
        status: result.status,
        statusText: result.statusText,
        url: result.url,
        headers,
        body: result.body,
        cancel: result.cancel,
      },
      cleanup: result.cleanup,
    };
  }

  /**
   * 同步环境网络出口（代理与自定义 CA）到已创建的 Session：
   * - 按单环境 `networkGen` Promise 链串行化（PB5 / H6）；
   * - 队列内一律重新读取 `store.configFor(id)` 最新权威配置，绝不使用跨 `await` 传入的陈旧快照；
   * - 仅当有效 `proxy` 实际发生变化（且无活跃下载，或强制安全回退）时才调 `closeAllConnections()`（M5）。
   */
  async syncSessionNetwork(
    id: string,
    _staleConfig?: EnvironmentConfig,
    ses: Session | undefined = this.#sessions.get(id),
    options?: { forceCloseConnections?: boolean },
  ): Promise<ReturnType<typeof parseCa>> {
    if (!ses) return undefined;
    const prev = this.#networkQueues.get(id) ?? Promise.resolve();
    const task = prev
      .catch((err: unknown) => {
        console.warn(`[session-factory] previous network queue failed env=${id}:`, err);
      })
      .then(async () => {
        const latest = this.#store.configFor(id);
        if (!latest) return undefined;
        try {
          // 复验代理配置：存量非法代理必须显式抛错阻断，绝不静默降级直连
          const validatedProxy = latest.proxy === undefined ? null : validateProxyUrl(latest.proxy);
          const hadPrev = this.#lastEffectiveProxy.has(id);
          const prevProxy = this.#lastEffectiveProxy.get(id) ?? null;
          // Chromium ProxyRules::ParseFromString 拒绝内嵌 user:pass@（报 ERR_NO_SUPPORTED_PROXIES），
          // 传入 setProxy 前剥离凭据；#lastEffectiveProxy 与 proxyChanged 仍对比完整 validatedProxy，
          // 确保同主机凭据轮换仍触发 closeAllConnections() 且 store 原配置保留凭据供 login 挑战读取。
          const proxyRules = validatedProxy ? stripProxyCredentials(validatedProxy) || validatedProxy : null;
          await ses.setProxy(proxyRules ? { proxyRules } : { mode: 'direct' });
          this.#lastEffectiveProxy.set(id, validatedProxy);
          this.#failedNetworkSync.delete(id);

          const proxyChanged = hadPrev && prevProxy !== validatedProxy;
          if (proxyChanged) {
            this.#onProxyUpdated?.(id);
          }
          const prevCaFp = this.#trustedCas.get(id)?.fingerprint256;
          // 证书钩子要早于第一次导航：结果会被网络服务缓存，晚装就对已经验过的域名不生效
          const nextCa = this.applyTrustedCa(id, ses, latest.trustedCa, { deferCloseConnections: true });
          const caChanged = prevCaFp !== nextCa?.fingerprint256;
          const shouldCloseConnections = proxyChanged || caChanged;
          if (shouldCloseConnections) {
            const activeDownload = Boolean(this.#hasActiveDownload?.(id));
            if (options?.forceCloseConnections || !activeDownload) {
              const closeFn = (ses as Session & { closeAllConnections?: () => Promise<void> }).closeAllConnections;
              if (typeof closeFn === 'function') {
                await closeFn.call(ses).catch((err: unknown) => {
                  ignoreExpectedCleanupError(err, 'already-closed', { context: `session-factory:closeAll:${id}` });
                });
              }
            } else if (proxyChanged) {
              this.#store.record(
                makeEvent(
                  'environment.proxyCloseDeferred',
                  `环境 ${id} 代理已变更，但存在活跃下载，已跳过中断现有连接`,
                  'system',
                  id,
                ),
              );
            }
          }
          return nextCa;
        } catch (err) {
          // 同步失败标记为脏态并清除缓存代理；若环境配置了非空代理则尽力挂死代理黑洞物理阻断直连逃逸
          this.#lastEffectiveProxy.delete(id);
          this.#failedNetworkSync.add(id);
          if (typeof latest.proxy === 'string' && latest.proxy.trim() !== '') {
            await ses.setProxy({ mode: 'fixed_servers', proxyRules: 'http://127.0.0.1:1' }).catch((blackholeErr) => {
              console.warn(
                `[session-factory] 环境 ${id} 挂接黑洞代理失败:`,
                blackholeErr instanceof Error ? blackholeErr.message : String(blackholeErr),
              );
            });
          }
          throw err;
        }
      });
    this.#networkQueues.set(id, task);
    try {
      return await task;
    } finally {
      if (this.#networkQueues.get(id) === task) {
        this.#networkQueues.delete(id);
      }
    }
  }

  /** 启动环境前准备 Session：落目录、清/设代理、装 CA 验签、挂拦截器与扩展。 */
  async prepareSession(
    id: string,
    config: EnvironmentConfig,
  ): Promise<{ session: Session; trustedCa: ReturnType<typeof parseCa> }> {
    const latest = this.#store.configFor(id) ?? config;
    if (latest.proxy !== undefined) validateProxyUrl(latest.proxy);
    await mkdir(latest.storagePath, { recursive: true });
    const ses = this.sessionFor(id, latest.storagePath);
    const trustedCa = await this.syncSessionNetwork(id, undefined, ses);
    // 拦截器要在第一个页面加载之前挂上：晚挂的请求会走真实网络
    this.#netOps.for(id).attach(ses);
    // 扩展也要在**第一个页面加载之前**装上，否则内容脚本注入不到首个页面
    await this.#loadExtensions(id, ses, latest.storagePath);
    return { session: ses, trustedCa };
  }

  /** 透明唤醒用的同步准备：委托单环境串行队列重读最新配置同步代理、重挂拦截器并同步 CA 验签钩子。 */
  prepareWakeSession(
    id: string,
    config: EnvironmentConfig,
  ): { session: Session; trustedCa: ReturnType<typeof parseCa> } {
    const latest = this.#store.configFor(id) ?? config;
    if (latest.proxy !== undefined) validateProxyUrl(latest.proxy);
    const ses = this.sessionFor(id, latest.storagePath);
    // 在单环境串行队列内重读最新 store.configFor(id)，避免入队前捕获陈旧 validatedProxy 闭包
    void this.syncSessionNetwork(id, undefined, ses).catch((error) => {
      console.warn(`[session-factory] 唤醒同步环境 ${id} 代理失败:`, error instanceof Error ? error.message : error);
    });
    const trustedCa = this.applyTrustedCa(id, ses, latest.trustedCa);
    this.#netOps.for(id).attach(ses);
    return { session: ses, trustedCa };
  }

  /**
   * 给这个环境的 Session 装证书校验钩子 —— **全项目唯一的证书放宽点**。
   *
   * 只放行「由 `trustedCa` 那张 CA 签发」的叶子证书，不是无脑 `callback(0)`：
   * 钩子一装，这个 session 的每一张证书都要过它，写成无脑放行等于关掉整个环境的证书校验。
   * CA 读不出来时**不装**（回到 Chromium 默认校验）并记一条事件，不静默放行。
   *
   * 用途见 docs/WHISTLE-PLUGIN-PLAN.md §3.3：代理做 HTTPS 中间人时页面会直接
   * `ERR_CERT_AUTHORITY_INVALID`，靠这张 CA 放行。
   */
  applyTrustedCa(
    id: string,
    ses: Session,
    pemPath: string | undefined,
    options?: { deferCloseConnections?: boolean },
  ): ReturnType<typeof parseCa> {
    const prevFp = this.#trustedCas.get(id)?.fingerprint256;
    const maybeClose = (nextFp: string | undefined) => {
      if (options?.deferCloseConnections || prevFp === nextFp) return;
      const closeFn = (ses as Session & { closeAllConnections?: () => Promise<void> }).closeAllConnections;
      if (typeof closeFn === 'function') {
        void closeFn.call(ses).catch((err: unknown) => {
          console.warn(
            `[session-factory] ca closeAllConnections skipped env=${id}:`,
            err instanceof Error ? err.message : err,
          );
        });
      }
    };
    if (!pemPath) {
      ses.setCertificateVerifyProc(null);
      this.#trustedCas.delete(id);
      maybeClose(undefined);
      return undefined;
    }
    let ca: ReturnType<typeof parseCa>;
    try {
      ca = parseCa(readFileSync(pemPath, 'utf8'));
    } catch {
      ca = undefined;
    }
    if (!ca) {
      ses.setCertificateVerifyProc(null);
      this.#trustedCas.delete(id);
      this.#store.record(
        makeEvent('environment.trustedCaUnreadable', `trustedCa 读不出来，已回到默认校验: ${pemPath}`, 'system', id),
      );
      maybeClose(undefined);
      return undefined;
    }
    this.#trustedCas.set(id, ca);
    ses.setCertificateVerifyProc((request, callback) => {
      // -2 = 拒绝（Electron 文档：callback(0) 接受、callback(-2) 拒绝）
      callback(leafSignedByCa(request.certificate.data, ca) ? 0 : -2);
    });
    maybeClose(ca.fingerprint256);
    return ca;
  }

  attachSessionTelemetry(ses: Session): void {
    this.#telemetry.attachSession(ses);
  }

  detachNet(id: string): void {
    this.#netOps.detach(id);
  }

  detachTelemetry(id: string): void {
    const ses = this.#sessions.get(id);
    if (ses) this.#telemetry.detachSession(ses);
    // 停/休眠只清理运行期内存映射，保留 console/network SQLite 历史便于事后排查
    this.#telemetry.forgetEnv(id);
  }

  clearTelemetry(id: string): void {
    const ses = this.#sessions.get(id);
    if (ses) this.#telemetry.detachSession(ses);
    this.#telemetry.clear(id);
  }

  drop(id: string): void {
    this.#netOps.drop(id);
  }

  async #runSafeCleanup(label: string, fn: () => unknown): Promise<void> {
    try {
      await fn();
    } catch (err) {
      ignoreExpectedCleanupError(err, 'already-closed', { context: label });
    }
  }

  async #resetSessionForPool(
    id: string,
    ses: Session,
    slotPath: string | undefined,
    purgeData: boolean,
  ): Promise<boolean> {
    const ext = ses as Session & {
      closeAllConnections?: () => Promise<void>;
      clearAuthCache?: () => Promise<void>;
      clearCodeCaches?: (opts: Record<string, never>) => Promise<void>;
      clearHostResolverCache?: () => Promise<void>;
      clearData?: () => Promise<void>;
      getAllExtensions?: () => Array<{ id: string }>;
      removeExtension?: (extId: string) => void;
    };
    if (typeof ses.setCertificateVerifyProc === 'function') ses.setCertificateVerifyProc(null);
    if (typeof ses.setPermissionRequestHandler === 'function') {
      ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
    }
    const prePurgeOps: Array<() => unknown> = [];
    if (typeof ses.setProxy === 'function') prePurgeOps.push(() => ses.setProxy({ mode: 'direct' }));
    if (typeof ext.getAllExtensions === 'function' && typeof ext.removeExtension === 'function') {
      for (const loaded of ext.getAllExtensions()) {
        prePurgeOps.push(() => ext.removeExtension?.(loaded.id));
      }
    }
    for (const op of prePurgeOps) {
      await this.#runSafeCleanup(`session-factory:reset:${id}`, op);
    }
    for (const op of [
      ext.closeAllConnections ? () => ext.closeAllConnections?.() : undefined,
      ses.clearCache ? () => ses.clearCache() : undefined,
      ext.clearAuthCache ? () => ext.clearAuthCache?.() : undefined,
    ]) {
      if (op) await this.#runSafeCleanup(`session-factory:clear:${id}`, op);
    }
    if (!purgeData) return false;
    await this.clearStorageData(id);
    if (typeof ext.clearData === 'function') {
      await ext.clearData().catch((err: unknown) => {
        console.warn(`[session-factory] clearData failed env=${id}:`, err instanceof Error ? err.message : err);
      });
    }
    for (const op of [
      ext.clearCodeCaches ? () => ext.clearCodeCaches?.({}) : undefined,
      ext.clearHostResolverCache ? () => ext.clearHostResolverCache?.() : undefined,
      slotPath ? () => rm(path.join(slotPath, 'extensions'), { recursive: true, force: true }) : undefined,
    ]) {
      if (op) await this.#runSafeCleanup(`session-factory:postPurge:${id}`, op);
    }
    return true;
  }

  /**
   * 删除环境时彻底回收 Session 资源：先摘 `warren` 协议与 WeakMap 绑定，重置代理/CA/权限/扩展，
   * 断连并彻底清空存储数据（保留 `ENV_REMOVE_FAILED` 失败契约），随后落盘释放句柄；
   * 因 Electron 45 无 `BrowserContext` 销毁 API，清洗成功的槽位回收入 `#freeSessions` 实现 FD O(1) 有界复用。
   */
  async remove(id: string, options?: { purgeData?: boolean }): Promise<{ pooled: boolean }> {
    const ses = this.#sessions.get(id);
    const slotPath = this.#sessionPaths.get(id) ?? this.#store.configFor(id)?.storagePath;
    if (!ses) {
      this.#sessionPaths.delete(id);
      this.#trustedCas.delete(id);
      this.#lastEffectiveProxy.delete(id);
      this.#failedNetworkSync.delete(id);
      this.#networkQueues.delete(id);
      return { pooled: false };
    }
    try {
      ses.protocol.unhandle('warren');
    } catch (err) {
      if (err instanceof TypeError) throw err;
      console.warn(`[session-factory] unhandle(warren) skipped env=${id}:`, err instanceof Error ? err.message : err);
    }
    unregisterSessionProxyResolver(ses);
    this.#sessionToEnvId.delete(ses);
    const ext = ses as Session & { flushStorageData?: () => void };
    let clearedCleanly = false;
    try {
      clearedCleanly = await this.#resetSessionForPool(id, ses, slotPath, options?.purgeData !== false);
    } finally {
      if (typeof ext.flushStorageData === 'function') {
        await this.#runSafeCleanup(`session-factory:flush:${id}`, () => ext.flushStorageData?.());
      }
      this.#sessions.delete(id);
      this.#sessionPaths.delete(id);
      this.#trustedCas.delete(id);
      this.#lastEffectiveProxy.delete(id);
      this.#failedNetworkSync.delete(id);
      this.#networkQueues.delete(id);
    }
    if (clearedCleanly && slotPath && !this.#freeSessions.some((item) => item.session === ses)) {
      this.#freeSessions.push({ storagePath: slotPath, session: ses });
      return { pooled: true };
    }
    return { pooled: false };
  }

  /**
   * 删环境前清掉这份 Session 的存储数据，但保留 `#sessions` 缓存条目：
   * Electron 对同一个 storagePath 返回同一个 Session，删掉再 fromPath 会二次注册 `warren` 协议。
   */
  async clearStorageData(id: string): Promise<void> {
    const ses = this.#sessions.get(id);
    if (!ses) return;
    try {
      await ses.clearStorageData();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.#store.record(
        makeEvent('environment.removeFailed', `environment ${id} clear storage failed: ${message}`, 'system', id),
      );
      throw Object.assign(new Error(`environment ${id} clear storage failed: ${message}`), {
        code: 'ENV_REMOVE_FAILED',
      });
    }
  }

  /** 仅清 HTTP 缓存，不动 Cookie / LocalStorage / 登录态。 */
  async clearCache(id: string): Promise<boolean> {
    const ses = this.#sessions.get(id);
    if (!ses) return false;
    await ses.clearCache();
    return true;
  }

  /** 批量清理所有已初始化环境 Session 的 HTTP 缓存（保留登录态）。 */
  async clearAllCaches(): Promise<number> {
    let cleared = 0;
    for (const ses of this.#sessions.values()) {
      await ses.clearCache().catch((err: unknown) => {
        console.warn('[session-factory] clearCache failed', err);
      });
      cleared += 1;
    }
    return cleared;
  }

  attachTabTelemetry(envId: string, tabId: string, wc: WebContents): void {
    this.#telemetry.attachTab(envId, tabId, wc);
  }

  detachTabTelemetry(tabId: string): void {
    this.#telemetry.detachTab(tabId);
  }

  lastActivityAt(tabId: string): number {
    return this.#telemetry.lastActivityAt(tabId);
  }

  inFlightCount(tabId: string): number {
    return this.#telemetry.inFlightCount(tabId);
  }

  lastNavigationError(tabId: string) {
    return this.#telemetry.lastNavigationError(tabId);
  }

  consoleEntries(id: string): ConsoleEntry[] {
    return this.#telemetry.consoleEntries(id);
  }

  networkEntries(id: string): NetworkEntry[] {
    return this.#telemetry.networkEntries(id);
  }

  networkEntriesSince(id: string, afterId: number, limit?: number): NetworkEntry[] {
    return this.#telemetry.networkEntriesSince(id, afterId, limit);
  }

  consolePage(id: string, options?: { sinceId?: number; limit?: number }): TelemetryCursorPage<ConsoleEntry> {
    return this.#telemetry.consolePage(id, options);
  }

  networkPage(id: string, options?: { sinceId?: number; limit?: number }): TelemetryCursorPage<NetworkEntry> {
    return this.#telemetry.networkPage(id, options);
  }

  telemetryStats(id: string): TelemetryEnvStats {
    return this.#telemetry.telemetryStats(id);
  }

  clearEnvTelemetry(id: string): TelemetryEnvStats {
    return this.#telemetry.clearEnvTelemetry(id);
  }

  retryTelemetryWrites(): TelemetryHealthState {
    return this.#telemetry.retryWrites();
  }

  dispose(): void {
    this.#telemetry.dispose();
  }

  // ── 扩展 ────────────────────────────────────────────────────────────

  /**
   * 把这个环境装过的扩展挂到 session 上。
   *
   * `loadExtension` **每次启动都要重调**（Electron 不记住），所以放在 `start()` 里。
   * 单个扩展失败不能拖垮整个环境 —— 坏扩展只记一条事件。
   */
  async #loadExtensions(id: string, ses: Session, storagePath: string): Promise<void> {
    for (const ext of await listExtensions(storagePath)) {
      try {
        await ses.loadExtension(ext.dir);
      } catch (error) {
        this.#store.record(makeEvent('extension.loadFailed', `${ext.id}: ${(error as Error).message}`, 'system', id));
      }
    }
  }

  /** 该环境的存储目录（扩展放在它下面的 `extensions/`）。 */
  #storageOf(id: string): string {
    const config = this.#store.configFor(id);
    if (!config) throw Object.assign(new Error(`unknown environment ${id}`), { code: 'ENV_NOT_FOUND' });
    return config.storagePath;
  }

  /** 该环境装了哪些扩展（目录名 + 磁盘路径）。 */
  async extensionsOf(id: string): Promise<{ id: string; dir: string }[]> {
    return listExtensions(this.#storageOf(id));
  }

  /** 装一个解包好的扩展；正在跑的环境**当场**生效，不用重启。 */
  async extensionAdd(id: string, srcDir: string, name?: string): Promise<{ id: string; dir: string }> {
    const storagePath = this.#storageOf(id);
    const added = await addExtension(storagePath, srcDir, name);
    const ses = this.#sessions.get(id);
    if (ses) {
      try {
        await ses.loadExtension(added.dir);
      } catch (error) {
        this.#store.record(makeEvent('extension.loadFailed', `${added.id}: ${(error as Error).message}`, 'system', id));
      }
    }
    this.#onChange();
    return added;
  }

  /** 卸载：删目录。已经挂上的那个要等环境重启才真的消失（Electron 没有 unload 扩展的 API）。 */
  async extensionRemove(id: string, name: string): Promise<{ removed: boolean }> {
    const storagePath = this.#storageOf(id);
    const removed = await removeExtension(storagePath, name);
    this.#onChange();
    return { removed };
  }

  // ── Cookie 受控通道（只搬运不返回，见 docs/PLUGIN-CAPABILITY-DESIGN.md §9）──
  // Session 对象不外泄：插件侧只拿得到 summarize 过的元数据与计数。

  /** 列 cookie 元数据（没有值）。环境没在跑也能查——cookie 存在 session 目录里。 */
  async cookieNames(id: string, url?: string): Promise<CookieSummary[]> {
    return listCookies(this.sessionOf(id), url);
  }

  /** 环境 → 环境搬运。值在主进程内部从 from 读出来直接写进 to。 */
  async cookieCopy(from: string, to: string, filter: CookieFilter = {}): Promise<{ copied: number; names: string[] }> {
    if (from === to) {
      throw Object.assign(new Error('copy 的 from 和 to 不能是同一个环境'), {
        code: 'BAD_REQUEST',
      });
    }
    return copyCookies(this.sessionOf(from), this.sessionOf(to), filter);
  }

  async cookieImport(id: string, cookies: CookieInput[]): Promise<{ written: number; names: string[] }> {
    return importCookies(this.sessionOf(id), cookies);
  }

  async cookieClear(id: string, filter: CookieFilter = {}): Promise<{ removed: number }> {
    return clearCookies(this.sessionOf(id), filter);
  }

  // ── 网络拦截（委托给 EnvironmentNetOps）───────────────────────────

  isNetBusy(id: string): boolean {
    const net = this.#netOps.summary(id);
    return net.recording || net.replaying;
  }

  netRules(id: string) {
    return this.#netOps.summary(id);
  }
  netHits(id: string, limit?: number) {
    return this.#netOps.hits(id, limit);
  }
  netAddRule(id: string, input: unknown, actor: 'agent' | 'human') {
    return this.#netOps.addRule(id, input, actor);
  }
  netPassthrough(
    id: string,
    input: { match: string; isRegex?: boolean; method?: string; forMs: number },
    actor: 'agent' | 'human',
  ) {
    return this.#netOps.passthrough(id, input, actor);
  }
  netSetRuleEnabled(id: string, ruleId: string, enabled: boolean, actor: 'agent' | 'human') {
    return this.#netOps.setRuleEnabled(id, ruleId, enabled, actor);
  }
  netRemoveRule(id: string, ruleId: string, actor: 'agent' | 'human') {
    return this.#netOps.removeRule(id, ruleId, actor);
  }
  netRecord(id: string, action: string, output: string | undefined, actor: 'agent' | 'human') {
    return this.#netOps.record(id, action, output, actor);
  }
  netReplay(id: string, action: string, file: string | undefined, offline: boolean, actor: 'agent' | 'human') {
    return this.#netOps.replay(id, action, file, offline, actor);
  }
  netBody(id: string, index: number) {
    return this.#netOps.body(id, index);
  }
}
