/**
 * 本地开发直链运行时协作者（PC3）：
 * 统一托管 `PluginDevWatcher`、`devRev` 内存版本号、冷启动恢复监听、
 * 启用前重挂监听、后端改动锁内热重载以及 `devLink` TOCTOU 复验激活。
 */
import { PluginDevWatcher } from './dev-watcher.ts';
import { hashPluginDir } from './installer-fs.ts';
import type { PluginPackage } from './package.ts';
import type { PluginState } from './registry.ts';
import type { PluginStatus } from '../../shared/types.ts';

export interface DevLinkRuntimeDeps {
  getState: () => PluginState;
  readPackage: (id: string) => Promise<PluginPackage>;
  preflightDevLink: (rawDir: string) => Promise<{ realDir: string; pkg: PluginPackage }>;
  recordDevLink: (realDir: string, pkg: PluginPackage, actor: 'human' | 'agent') => Promise<void>;
  invalidateMetadataCache: (id?: string) => void;
  withPluginLock: <T>(id: string, fn: () => Promise<T>) => Promise<T>;
  runDetached: <T>(fn: () => T) => T;
  reloadLocked: (id: string) => Promise<unknown>;
  disableLocked: (id: string, reason: 'reload', options: { skipProxyRestore: true }) => Promise<void>;
  enableLocked: (id: string, actor: 'human' | 'agent') => Promise<unknown>;
  setStatus: (id: string, status: { status: PluginStatus; detail?: string }) => void;
  log: (id: string, level: 'warn' | 'error', message: string) => Promise<void>;
  onChange: () => void;
}

const sortPermKey = (list: readonly string[]): string => [...new Set(list)].sort().join('\0');

export class DevLinkRuntime {
  #deps: DevLinkRuntimeDeps;
  #watcher: PluginDevWatcher;
  #devRevs = new Map<string, string>();

  constructor(deps: DevLinkRuntimeDeps) {
    this.#deps = deps;
    this.#watcher = new PluginDevWatcher({
      onFrontendChange: (pluginId, devRev) => {
        const state = this.#deps.getState();
        if (!state.installs[pluginId]?.devLinkPath || !state.enabled.includes(pluginId)) return;
        this.#devRevs.set(pluginId, devRev);
        this.#deps.invalidateMetadataCache(pluginId);
        this.#deps.onChange();
      },
      onBackendChange: (pluginId, changedPaths) => {
        const state = this.#deps.getState();
        if (!state.installs[pluginId]?.devLinkPath || !state.enabled.includes(pluginId)) return;
        const startReload = () =>
          this.#deps.withPluginLock(pluginId, async () => {
            const latest = this.#deps.getState();
            if (!latest.installs[pluginId]?.devLinkPath || !latest.enabled.includes(pluginId)) return;
            try {
              const pkg = await this.#deps.readPackage(pluginId);
              this.#watcher.updateMeta(pluginId, {
                appEntry: pkg.app,
                backendEntries: [pkg.server, pkg.host].filter((v): v is string => Boolean(v)),
                styles: pkg.styles,
              });
              this.#devRevs.set(pluginId, this.#watcher.nextDevRev());
              this.#deps.invalidateMetadataCache(pluginId);
              if (latest.enabled.includes(pluginId)) await this.#deps.reloadLocked(pluginId);
              else this.#deps.onChange();
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error);
              this.#deps.setStatus(pluginId, {
                status: 'error',
                detail: `开发热重载失败（等待下次保存恢复）: ${message}`,
              });
              await this.#deps.log(pluginId, 'error', `dev reload (${changedPaths.join(', ')}) 失败: ${message}`);
              this.#deps.onChange();
            }
          });
        void this.#deps.runDetached(startReload).catch((error) => {
          console.warn(`[plugins:dev] 插件 ${pluginId} 热重载异常:`, error instanceof Error ? error.message : error);
        });
      },
      onError: (pluginId, error) => {
        void this.#deps.log(
          pluginId,
          'warn',
          `dev watcher 异常: ${error instanceof Error ? error.message : String(error)}`,
        );
      },
    });
  }

  devRevOf(id: string): string | undefined {
    return this.#devRevs.get(id);
  }

  async watchDevDir(
    id: string,
    realDir: string,
    pkg: { app?: string; server?: string; host?: string; styles?: string[] },
  ): Promise<void> {
    this.#devRevs.set(id, this.#watcher.nextDevRev());
    await this.#watcher.watch(id, realDir, {
      appEntry: pkg.app,
      backendEntries: [pkg.server, pkg.host].filter((v): v is string => Boolean(v)),
      styles: pkg.styles,
    });
  }

  /** 冷启动时扫描并恢复全部 `devLinkPath` 插件的文件监听，单项不可用仅标记 error 不阻塞启动。 */
  async restoreOnLoad(): Promise<void> {
    for (const [id, rec] of Object.entries(this.#deps.getState().installs)) {
      if (!rec.devLinkPath) continue;
      try {
        const { realDir, pkg } = await this.#deps.preflightDevLink(rec.devLinkPath);
        if (pkg.id !== id) throw new Error(`开发目录清单 ID (${pkg.id}) 与已记录 ID (${id}) 不一致`);
        await this.watchDevDir(id, realDir, pkg);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        this.#deps.setStatus(id, { status: 'error', detail: `开发关联目录不可用（应用未中断）: ${msg}` });
      }
    }
  }

  /** 启用开发直链插件前确保文件监听已挂载。 */
  async ensureWatchingForEnable(id: string): Promise<void> {
    const devLinkPath = this.#deps.getState().installs[id]?.devLinkPath;
    if (!devLinkPath || this.#watcher.isWatching(id)) return;
    const { realDir, pkg: checkedPkg } = await this.#deps.preflightDevLink(devLinkPath);
    if (checkedPkg.id !== id) {
      throw Object.assign(new Error(`开发目录清单 ID (${checkedPkg.id}) 与已记录 ID (${id}) 不一致`), {
        code: 'PLUGIN_ID_MISMATCH',
      });
    }
    await this.watchDevDir(id, realDir, checkedPkg);
  }

  /** 锁内复验开发目录防 TOCTOU 掉包/提权后登记直链、挂监听并激活。 */
  async verifyAndActivateLink(
    realDir: string,
    expectedPkg: PluginPackage,
    initialDigest: string,
    actor: 'human' | 'agent',
  ): Promise<void> {
    const rechecked = await this.#deps.preflightDevLink(realDir);
    const recheckedDigest = await hashPluginDir(rechecked.realDir);
    if (
      rechecked.pkg.id !== expectedPkg.id ||
      rechecked.pkg.runtime !== expectedPkg.runtime ||
      Boolean(rechecked.pkg.app) !== Boolean(expectedPkg.app) ||
      sortPermKey(rechecked.pkg.permissions) !== sortPermKey(expectedPkg.permissions) ||
      recheckedDigest !== initialDigest
    ) {
      throw Object.assign(
        new Error('PLUGIN_APPROVAL_STALE: 审批期间开发目录内容或清单已发生变化，请重新发起 devLink'),
        { code: 'PLUGIN_APPROVAL_STALE' },
      );
    }
    await this.#deps.disableLocked(expectedPkg.id, 'reload', { skipProxyRestore: true }).catch((error) => {
      console.warn(
        `[plugins:dev] 关联前停用旧实例 ${expectedPkg.id} 失败:`,
        error instanceof Error ? error.message : error,
      );
    });
    await this.#deps.recordDevLink(rechecked.realDir, rechecked.pkg, actor);
    await this.watchDevDir(expectedPkg.id, rechecked.realDir, rechecked.pkg);
    await this.#deps.enableLocked(expectedPkg.id, actor);
  }

  /** 解除文件监听；仅在卸载/devUnlink 路径传 `clearRev: true` 同步清空 `devRev`（`disable` 保留原值冻结）。 */
  async unwatch(id: string, options: { clearRev?: boolean } = {}): Promise<void> {
    if (options.clearRev) {
      this.#devRevs.delete(id);
    }
    await this.#watcher.unwatch(id);
  }

  async closeAll(): Promise<void> {
    await this.#watcher.closeAll();
    this.#devRevs.clear();
  }
}
