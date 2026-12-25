/**
 * 唤醒与启动期的标签首跳加载辅助：
 * - `waitForLoad` 等待首个标签完成主框架加载；
 * - `flushDeferredWakeLoads` 在代理同步屏障完成后统一释放唤醒期暂缓的首跳导航（失败时阻断并记事件）。
 */
import { makeEvent } from '../domain/environment.ts';
import type { EventRecord } from '../../shared/types.ts';
import type { Tab } from '../tabs.ts';

export interface DeferredWakeLoad {
  tab: Tab;
  url: string;
}

/**
 * 等第一个标签加载完。和原来 `controller.navigate()` 的等待语义一致。
 *
 * **只有主框架失败才算加载失败**：iframe 和子资源失败不该让它提前返回。
 */
export function waitForLoad(tab: Tab, timeoutMs: number): Promise<void> {
  const wc = tab.webContents;
  if (!wc || wc.isDestroyed() || !wc.isLoading()) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      wc.off('did-stop-loading', onStop);
      wc.off('did-fail-load', onFail);
      resolve();
    };
    const onStop = () => finish();
    const onFail = (_event: unknown, _code: number, _desc: string, _url: string, isMainFrame: boolean) => {
      if (isMainFrame) finish();
    };
    const timer = setTimeout(finish, timeoutMs);
    wc.once('did-stop-loading', onStop);
    wc.on('did-fail-load', onFail);
  });
}

/** 在唤醒异常回滚路径安全挂接拒绝处理，避免未消费的 `syncPromise` 触发 `unhandledRejection`。 */
export function absorbSyncPromiseRejection(id: string, syncPromise: Promise<void> | undefined): void {
  if (!syncPromise) return;
  void syncPromise.catch((error) => {
    console.warn(
      `[wake-sync] 唤醒回滚期忽略环境 ${id} 网络同步异常:`,
      error instanceof Error ? error.message : String(error),
    );
  });
}

/** 经可选网络同步屏障后执行标签 `loadURL`；同步失败时 fail-closed 阻断导航并留痕。 */
export function loadUrlAfterNetworkSync(
  safeUrl: string,
  ensureSynced: (() => Promise<void>) | undefined,
  doLoad: () => Promise<void>,
  onSyncFailed?: (error: unknown) => void,
): void {
  const run = () => {
    doLoad().catch((error: Error) => {
      console.error('[tab] loadURL failed', safeUrl, error.message);
    });
  };
  if (!ensureSynced) {
    run();
    return;
  }
  void ensureSynced().then(run, (error: unknown) => {
    console.error(
      '[tab] loadURL blocked by network sync failure',
      safeUrl,
      error instanceof Error ? error.message : String(error),
    );
    onSyncFailed?.(error);
  });
}

/** 带 LRU 缓存与代理同步屏障的 favicon 拉取；同步失败时绝不写入负缓存 `undefined`。 */
export async function fetchCachedFavicon(
  cache: Map<string, string | undefined>,
  url: string,
  options: {
    ensureNetworkSynced?: () => Promise<void>;
    isDestroyed: () => boolean;
    fetch: (input: string) => Promise<Response>;
    maxBytes: number;
    maxCache: number;
  },
): Promise<string | undefined> {
  if (cache.has(url)) {
    const cached = cache.get(url);
    cache.delete(url);
    cache.set(url, cached);
    return cached;
  }
  let dataUrl: string | undefined;
  try {
    const fetched = await fetchFaviconAfterNetworkSync(url, options);
    if (fetched.syncFailed) return undefined;
    dataUrl = fetched.dataUrl;
  } catch (err) {
    // 取不到就当没有图标，UI 退回占位图标（仍留痕便于排查代理或站点异常）
    console.warn('[tab] favicon fetch failed:', url, err instanceof Error ? err.message : String(err));
  }
  if (options.isDestroyed()) return undefined;
  if (cache.size >= options.maxCache) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(url, dataUrl);
  return dataUrl;
}

/** 经网络同步屏障执行标签刷新；同步期间销毁则中止，同步失败则回调回退 loading 状态。 */
export function reloadWithNetworkSync(options: {
  url: string;
  ensureNetworkSynced?: () => Promise<void>;
  isDestroyed: () => boolean;
  hard?: boolean;
  reload: () => void;
  reloadIgnoringCache: () => void;
  onSyncFailed: () => void;
}): void {
  loadUrlAfterNetworkSync(
    options.url,
    options.ensureNetworkSynced,
    async () => {
      if (options.isDestroyed()) return;
      if (options.hard) options.reloadIgnoringCache();
      else options.reload();
    },
    options.onSyncFailed,
  );
}

/** 冷唤醒窗口期先等待网络同步完成且未销毁再拉取 favicon，严防抢在 setProxy 前直连逃逸。 */
export async function fetchFaviconAfterNetworkSync(
  url: string,
  options: {
    ensureNetworkSynced?: () => Promise<void>;
    isDestroyed: () => boolean;
    fetch: (input: string) => Promise<Response>;
    maxBytes: number;
  },
): Promise<{ dataUrl: string | undefined; syncFailed?: boolean }> {
  try {
    await options.ensureNetworkSynced?.();
  } catch (err) {
    console.warn(
      '[tab] favicon fetch blocked by network sync failure',
      url,
      err instanceof Error ? err.message : String(err),
    );
    return { dataUrl: undefined, syncFailed: true };
  }
  if (options.isDestroyed()) return { dataUrl: undefined };
  const response = await options.fetch(url);
  if (options.isDestroyed()) return { dataUrl: undefined };
  const type = response.headers.get('content-type') ?? '';
  if (!response.ok || !type.startsWith('image/')) throw new Error(`favicon ${response.status} ${type}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.byteLength > options.maxBytes) throw new Error('favicon too large');
  return { dataUrl: `data:${type};base64,${bytes.toString('base64')}` };
}
export function flushDeferredWakeLoads(
  id: string,
  syncPromise: Promise<void>,
  deferredLoads: DeferredWakeLoad[],
  isCurrent: () => boolean,
  record: (event: EventRecord) => void,
  onSyncFailed?: () => void,
): void {
  void syncPromise.then(
    () => {
      if (deferredLoads.length === 0 || !isCurrent()) return;
      for (const entry of deferredLoads) {
        entry.tab.loadURL(entry.url);
      }
    },
    (error) => {
      const message = error instanceof Error ? error.message : String(error);
      if (!isCurrent()) {
        console.warn(`[wake-sync] 唤醒环境 ${id} 已失效，忽略滞后网络同步失败:`, message);
        return;
      }
      try {
        record(
          makeEvent(
            'environment.wakeNetworkSyncFailed',
            `唤醒同步环境 ${id} 网络失败，已阻断首跳导航并回滚停机：${message}`,
            'system',
            id,
          ),
        );
      } catch (recordErr) {
        console.warn(
          `[wake-sync] 记录环境 ${id} 网络同步失败事件异常:`,
          recordErr instanceof Error ? recordErr.message : String(recordErr),
        );
      }
      try {
        onSyncFailed?.();
      } catch (rollbackErr) {
        console.warn(
          `[wake-sync] 唤醒环境 ${id} 网络同步失败回滚停机异常:`,
          rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr),
        );
      }
    },
  );
}
