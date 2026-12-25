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
  });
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
