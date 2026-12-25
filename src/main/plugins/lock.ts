/**
 * 单插件生命周期异步互斥锁（基于 `AsyncLocalStorage<Set<string>>` 防重入死锁）。
 *
 * 铁律：
 * - 锁**只加在门面入口**（`PluginHost` 公开方法、RPC/IPC 处理器、`lifecycle.ts` 的 `#autoReconnect`）；
 * - 锁内一律调用无锁 `*Locked` 内部实现，`InstallerDeps` 注入的 `disable/reload/activate` 严禁回调公开门面；
 * - 若同一异步调用链重复请求同一 `pluginId` 锁，立即抛出 `PLUGIN_LOCK_REENTRANT` 而非永久死锁。
 */
import { AsyncLocalStorage } from 'node:async_hooks';

export class PluginLockManager {
  #queues = new Map<string, Promise<unknown>>();
  #held = new AsyncLocalStorage<Set<string>>();

  async withPluginLock<T>(pluginId: string, fn: () => Promise<T>): Promise<T> {
    const active = this.#held.getStore();
    if (active?.has(pluginId)) {
      throw Object.assign(
        new Error(`PLUGIN_LOCK_REENTRANT: 检测到插件 ${pluginId} 锁重入调用（禁止锁内回调公开门面）`),
        { code: 'PLUGIN_LOCK_REENTRANT' },
      );
    }

    const prev = this.#queues.get(pluginId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev
      .catch((err: unknown) => {
        console.warn(`[plugins:lock] 前序任务异常（已继续队列）plugin=${pluginId}:`, err);
      })
      .then(() => gate);
    this.#queues.set(pluginId, tail);

    await prev.catch((err: unknown) => {
      console.warn(`[plugins:lock] 等待前序锁异常 plugin=${pluginId}:`, err);
    });

    const nextHeld = new Set(active ?? []);
    nextHeld.add(pluginId);
    try {
      return await this.#held.run(nextHeld, fn);
    } finally {
      release();
      if (this.#queues.get(pluginId) === tail) {
        this.#queues.delete(pluginId);
      }
    }
  }

  /** 脱离当前 ALS 持锁快照（用于 `child.on('exit')` 触发的独立重连定时器，防继承建进程时的旧上下文）。 */
  runDetached<T>(fn: () => T): T {
    return this.#held.exit(fn);
  }

  /** 当前异步链是否已持有指定插件锁（供断言与诊断使用）。 */
  isHeld(pluginId: string): boolean {
    return Boolean(this.#held.getStore()?.has(pluginId));
  }
}
