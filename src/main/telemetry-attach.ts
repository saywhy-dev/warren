import type { Session, WebContents } from 'electron';
import { ignoreExpectedCleanupError } from '../shared/expected-error.ts';
import type { ConsoleEntry, NetworkEntry } from '../shared/types/browser.ts';
import { extractErrorCode, normalizeLevel } from './telemetry-budget.ts';
import { IGNORED_INFLIGHT_TYPES, STALE_INFLIGHT_MS, type NavigationErrorRecord } from './telemetry-schema.ts';

export interface TelemetryEventCollectorDeps {
  now: () => number;
  onConsole: (envId: string, entry: ConsoleEntry) => void;
  onNetwork: (envId: string, entry: NetworkEntry) => void;
}

/**
 * 遥测事件采集绑定协作者（封装 `webRequest` / `console-message` 与代际映射）。
 * 用 Electron 原生 `session.webRequest` 与 `webContents` 事件，**绝不开启 CDP `Runtime.enable` / `Network.enable`**。
 */
export class TelemetryEventCollector {
  #deps: TelemetryEventCollectorDeps;
  #envTabs = new Map<string, Set<string>>();
  #tabToEnv = new Map<string, string>();
  #webContentsToTab = new Map<number, string>();
  #tabConsoleListeners = new Map<string, { wc: WebContents; listener: (...args: unknown[]) => void }>();
  #sessions = new Set<Session>();
  #lastActivity = new Map<string, number>();
  /** per-tab 在途请求表：`tabId -> Map<requestId, startedAt>`。 */
  #inFlight = new Map<string, Map<number, number>>();
  /** per-tab 最近一次主文档导航失败记录（用于诊断 `chrome-error://` 页）。 */
  #lastNavError = new Map<string, NavigationErrorRecord>();
  /** 环境监听绑定代际（clear / forgetEnv 递增，防已解绑旧监听残留写入）。 */
  #lifecycleGen = new Map<string, number>();

  constructor(deps: TelemetryEventCollectorDeps) {
    this.#deps = deps;
  }

  tabsOf(envId: string): string[] {
    return [...(this.#envTabs.get(envId) ?? [])];
  }

  lastActivityAt(tabId: string): number {
    return this.#lastActivity.get(tabId) ?? 0;
  }

  inFlightCount(tabId: string): number {
    const map = this.#inFlight.get(tabId);
    if (!map || map.size === 0) return 0;
    const now = this.#deps.now();
    for (const [reqId, startedAt] of [...map.entries()]) {
      if (now - startedAt > STALE_INFLIGHT_MS) map.delete(reqId);
    }
    return map.size;
  }

  lastNavigationError(tabId: string): NavigationErrorRecord | null {
    return this.#lastNavError.get(tabId) ?? null;
  }

  /** 递增环境监听代际并解绑其全部标签监听，防异步回调残留写入。 */
  forgetEnv(envId: string): void {
    this.#lifecycleGen.set(envId, this.#lifecycleGenOf(envId) + 1);
    for (const tabId of this.tabsOf(envId)) {
      this.detachTab(tabId);
    }
    this.#envTabs.delete(envId);
  }

  attachSession(session: Session): void {
    if (this.#sessions.has(session)) return;
    this.#sessions.add(session);
    try {
      session.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, callback) => {
        try {
          this.#handleBeforeRequest(details);
        } catch (error) {
          // 遥测永远不能阻断请求
          console.warn('[telemetry] onBeforeRequest 异常:', extractErrorCode(error));
        }
        callback({});
      });

      session.webRequest.onCompleted({ urls: ['<all_urls>'] }, (details) => {
        try {
          this.#handleCompleted(details);
        } catch (error) {
          // 遥测永远不能影响页面本身
          console.warn('[telemetry] onCompleted 异常:', extractErrorCode(error));
        }
      });

      session.webRequest.onErrorOccurred({ urls: ['<all_urls>'] }, (details) => {
        try {
          this.#handleErrorOccurred(details);
        } catch (error) {
          // 遥测永远不能影响页面本身
          console.warn('[telemetry] onErrorOccurred 异常:', extractErrorCode(error));
        }
      });
    } catch (error) {
      // 网络摘要挂不上不影响环境可用
      console.warn('[telemetry] attachSession 绑定失败:', extractErrorCode(error));
    }
  }

  detachSession(session: Session): void {
    if (!this.#sessions.delete(session)) return;
    try {
      session.webRequest.onBeforeRequest(null);
      session.webRequest.onCompleted(null);
      session.webRequest.onErrorOccurred(null);
    } catch (error) {
      ignoreExpectedCleanupError(error, 'already-destroyed', { context: 'telemetry.detachSession' });
    }
  }

  attachTab(envId: string, tabId: string, webContents: WebContents): void {
    const existing = this.#tabConsoleListeners.get(tabId);
    if (existing) {
      try {
        existing.wc.off('console-message', existing.listener as never);
      } catch (error) {
        ignoreExpectedCleanupError(error, 'already-destroyed', { context: 'telemetry.attachTab.offPrev' });
      }
      this.#tabConsoleListeners.delete(tabId);
    }
    const tabs = this.#envTabs.get(envId) ?? new Set<string>();
    tabs.add(tabId);
    this.#envTabs.set(envId, tabs);
    this.#tabToEnv.set(tabId, envId);
    this.#webContentsToTab.set(webContents.id, tabId);
    const boundLifecycleGen = this.#lifecycleGenOf(envId);

    const onConsole = (...args: unknown[]) => {
      try {
        if (this.#lifecycleGenOf(envId) !== boundLifecycleGen) return;
        if (this.#tabConsoleListeners.get(tabId)?.listener !== onConsole) return;
        const first = args[0] as Record<string, unknown> | undefined;
        const event = first && typeof first === 'object' && 'message' in first ? first : undefined;
        const level = event ? String(event.level ?? '') : String(args[1] ?? '');
        const message = event ? String(event.message ?? '') : String(args[2] ?? '');
        const line = event ? Number(event.lineNumber ?? 0) : Number(args[3] ?? 0);
        const source = event ? String(event.sourceId ?? '') : String(args[4] ?? '');
        this.#deps.onConsole(envId, {
          level: normalizeLevel(level),
          message,
          line,
          source,
          at: new Date(this.#deps.now()).toISOString(),
          tabId,
        });
      } catch (error) {
        // 遥测永远不能影响页面本身
        console.warn('[telemetry] console-message 采集异常:', extractErrorCode(error));
      }
    };
    this.#tabConsoleListeners.set(tabId, { wc: webContents, listener: onConsole });
    webContents.on('console-message', onConsole as never);
  }

  detachTab(tabId: string): void {
    const bound = this.#tabConsoleListeners.get(tabId);
    if (bound) {
      try {
        bound.wc.off('console-message', bound.listener as never);
      } catch (error) {
        ignoreExpectedCleanupError(error, 'already-destroyed', { context: 'telemetry.detachTab' });
      }
      this.#tabConsoleListeners.delete(tabId);
    }
    this.#lastActivity.delete(tabId);
    this.#inFlight.delete(tabId);
    this.#lastNavError.delete(tabId);
    this.#tabToEnv.delete(tabId);
    for (const tabs of this.#envTabs.values()) tabs.delete(tabId);
    for (const [id, mapped] of this.#webContentsToTab) {
      if (mapped === tabId) this.#webContentsToTab.delete(id);
    }
  }

  #lifecycleGenOf(envId: string): number {
    return this.#lifecycleGen.get(envId) ?? 0;
  }

  #handleBeforeRequest(details: { id: number; webContentsId?: number; resourceType?: string; url: string }): void {
    const tabId = details.webContentsId === undefined ? undefined : this.#webContentsToTab.get(details.webContentsId);
    if (!tabId) return;
    const type = String(details.resourceType ?? '');
    const isFavicon = /\/favicon\.ico(\?|$)/i.test(details.url);
    if (!IGNORED_INFLIGHT_TYPES.has(type) && !isFavicon) {
      let map = this.#inFlight.get(tabId);
      if (!map) {
        map = new Map<number, number>();
        this.#inFlight.set(tabId, map);
      }
      const now = this.#deps.now();
      map.set(details.id, now);
      this.#lastActivity.set(tabId, now);
    }
    if (type === 'mainFrame') {
      this.#lastNavError.delete(tabId);
    }
  }

  #handleCompleted(details: {
    id: number;
    webContentsId?: number;
    method: string;
    url: string;
    statusCode: number;
    resourceType?: string;
  }): void {
    const tabId = details.webContentsId === undefined ? undefined : this.#webContentsToTab.get(details.webContentsId);
    if (!tabId) return;
    const now = this.#deps.now();
    this.#inFlight.get(tabId)?.delete(details.id);
    const envId = this.#tabToEnv.get(tabId);
    if (!envId) return;
    this.#deps.onNetwork(envId, {
      method: details.method,
      url: details.url,
      status: details.statusCode,
      resourceType: String(details.resourceType ?? ''),
      at: new Date(now).toISOString(),
      tabId,
    });
    this.#lastActivity.set(tabId, now);
  }

  #handleErrorOccurred(details: {
    id: number;
    webContentsId?: number;
    method: string;
    url: string;
    resourceType?: string;
    error: string;
  }): void {
    const tabId = details.webContentsId === undefined ? undefined : this.#webContentsToTab.get(details.webContentsId);
    if (!tabId) return;
    const now = this.#deps.now();
    this.#inFlight.get(tabId)?.delete(details.id);
    const nowIso = new Date(now).toISOString();
    if (String(details.resourceType ?? '') === 'mainFrame' && details.error !== 'net::ERR_ABORTED') {
      this.#lastNavError.set(tabId, { url: details.url, error: details.error, at: nowIso });
    }
    const envId = this.#tabToEnv.get(tabId);
    if (!envId) return;
    this.#deps.onNetwork(envId, {
      method: details.method,
      url: details.url,
      status: 0,
      resourceType: String(details.resourceType ?? ''),
      at: nowIso,
      tabId,
      error: details.error,
    });
    this.#lastActivity.set(tabId, now);
  }
}
