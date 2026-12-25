/**
 * 插件宿主门面：组合安装器、生命周期、调用调度与只读事件总线。
 *
 * 外部调用方（`main.ts`、`rpc-dispatch.ts`、测试）只依赖本门面。
 */
import { mkdir } from 'node:fs/promises';
import type { DatabaseSync } from 'node:sqlite';
import type { EnvironmentManager } from '../environments';
import type { Store } from '../store';
import { PluginEventBus } from './event-bus.ts';
import { PluginInstaller } from './installer.ts';
import { PluginInvoker, type RunResult } from './invoker.ts';
import { PluginLifecycle } from './lifecycle.ts';
import type { Permission } from '../../shared/permissions.ts';
import { loadPluginState, savePluginState, type PluginState } from './registry.ts';
import { probePluginSource, type ProbeCommand } from '../updates/probe.ts';
import type { PluginUpdateCandidate } from '../updates/compare.ts';
import type { PluginSkillEntry } from '../skills/composer.ts';
import type {
  InstalledPlugin,
  PluginDisposeReason,
  PluginLogEntry,
  PluginRpcCaller,
  PluginRpcResponse,
  PluginSettingDescriptor,
  PluginSkillDocument,
  PluginStatus,
} from '../../shared/types.ts';

export type { InstalledPlugin, RunResult };

export class PluginHost {
  #root: string;
  #db: DatabaseSync;
  #state: PluginState = { enabled: [], granted: {}, installs: {} };
  #eventBus: PluginEventBus;
  #lifecycle: PluginLifecycle;
  #installer: PluginInstaller;
  #invoker: PluginInvoker;
  #updates = new Map<string, PluginUpdateCandidate>();
  #checking?: Promise<void>;

  constructor(options: {
    root: string;
    manager: EnvironmentManager;
    store: Store;
    /** 共享连接（`warren.db`）：注册表 / kv / 设置 / 日志都在这一个库上 */
    db: DatabaseSync;
    appVersion?: string;
    onSignal?: (pluginId: string, channel: string, payload: unknown) => void;
    /** 插件集合或状态变了：渲染层要重取清单（CLI 改的也要通知到界面） */
    onChange?: () => void;
    reconnectBaseMs?: number;
    maxReconnectAttempts?: number;
  }) {
    this.#root = options.root;
    this.#db = options.db;
    const onSignal = options.onSignal ?? (() => {});
    const onChange = options.onChange ?? (() => {});
    const getState = () => this.#state;
    const saveState = async () => {
      savePluginState(this.#db, this.#state);
    };

    this.#eventBus = new PluginEventBus((pluginId, subscriptionId, event) => {
      const active = this.#lifecycle.activeOf(pluginId);
      if (!active || active.disposed) return;
      active.adapter.notifyEvent?.(subscriptionId, event);
    });

    this.#installer = new PluginInstaller({
      root: options.root,
      store: options.store,
      db: options.db,
      appVersion: options.appVersion ?? '0.1.0',
      getState,
      saveState,
      statusOf: (id) => this.#lifecycle.statusOf(id),
      setStatus: (id, status) => this.#lifecycle.setStatus(id, status),
      deleteStatus: (id) => this.#lifecycle.deleteStatus(id),
      disable: (id, reason) => this.disable(id, reason),
      activate: (pkg) => this.#lifecycle.activate(pkg),
      reload: (id) => this.reload(id),
      onChange,
    });

    this.#lifecycle = new PluginLifecycle({
      root: options.root,
      manager: options.manager,
      store: options.store,
      db: options.db,
      eventBus: this.#eventBus,
      getState,
      saveState,
      readPackage: (id) => this.#installer.readPackage(id),
      settingsFor: (id, pkg) => this.#installer.settingsFor(id, pkg),
      decorate: (pkg, dir) => this.#installer.decorate(pkg, dir),
      dirFor: (id) => this.#installer.dirFor(id),
      log: (id, level, message) => this.#invoker.log(id, level, message),
      onSignal,
      onChange,
      reconnectBaseMs: options.reconnectBaseMs,
      maxReconnectAttempts: options.maxReconnectAttempts,
    });

    this.#invoker = new PluginInvoker({
      db: options.db,
      manager: options.manager,
      store: options.store,
      getState,
      readPackage: (id) => this.#installer.readPackage(id),
      activeOf: (id) => this.#lifecycle.activeOf(id),
      statusOf: (id) => this.#lifecycle.statusOf(id),
      setStatus: (id, status) => this.#lifecycle.setStatus(id, status),
      requirePermission: (id, permission) => this.#lifecycle.requirePermission(id, permission),
      waitReady: (id) => this.#lifecycle.waitReady(id),
    });
  }

  /** 第一阶段（毫秒级）：准备目录、读注册表并把已启用插件标为 starting，不阻塞窗口或 IPC。 */
  async loadState(): Promise<void> {
    await mkdir(this.#root, { recursive: true });
    this.#state = await loadPluginState(this.#db);
    this.#lifecycle.markStarting(this.#state.enabled);
  }

  /** 第二阶段：后台有界并发激活全部已启用插件。 */
  async activateEnabled(options?: { concurrency?: number; notify?: boolean }): Promise<void> {
    await this.#lifecycle.ensureBootstraps();
    await this.#lifecycle.activateAll(this.#state.enabled, options);
  }

  /** 兼容同步入口（单测/CLI 测试）：两阶段串联完成全部已启用插件激活。 */
  async load(): Promise<void> {
    await this.loadState();
    await this.activateEnabled({ notify: false });
  }

  /** 若指定插件正在后台激活中，等待（并在队列中优先插队）其激活完成。 */
  async waitReady(id: string): Promise<void> {
    await this.#lifecycle.waitReady(id);
  }

  async logs(id: string, limit = 200): Promise<PluginLogEntry[]> {
    return this.#invoker.logs(id, limit);
  }

  async list(): Promise<InstalledPlugin[]> {
    const items = await this.#installer.list();
    return items.map((item) => {
      const update = this.#updates.get(item.id);
      return update ? { ...item, updateAvailable: update } : item;
    });
  }

  /** 只读比较安装源上的版本。失败的来源留空，不下载、不安装。 */
  async checkUpdates(run?: ProbeCommand): Promise<void> {
    if (this.#checking) return this.#checking;
    this.#checking = this.#checkUpdates(run).finally(() => {
      this.#checking = undefined;
    });
    return this.#checking;
  }

  async #checkUpdates(run?: ProbeCommand): Promise<void> {
    const probe = run ?? ((file, args, cwd) => import('./source.ts').then((mod) => mod.runPublished(file, args, cwd)));
    const next = new Map<string, PluginUpdateCandidate>();
    await Promise.all(
      Object.entries(this.#state.installs).map(async ([id, install]) => {
        if (!install.source || !install.version) return;
        try {
          const found = await probePluginSource(install.source, install.version, probe);
          if (found) next.set(id, found);
        } catch {
          // 来源暂时不可达，不把上一次的结果保留成过期提醒
        }
      }),
    );
    this.#updates = next;
  }

  /** 安装一个 path / npm / git 包。默认 disabled，必须显式 enable。 */
  async install(source: string, options?: { displaySource?: string }): Promise<InstalledPlugin> {
    return this.#installer.install(source, options);
  }

  /** 按安装时记录的来源重新解析、安装；启用中的插件失败会回滚到旧版本。 */
  async update(id: string, options?: { stagedSource?: string }): Promise<InstalledPlugin> {
    return this.#installer.update(id, options);
  }

  async uninstall(id: string, options?: { purgeData?: boolean }): Promise<void> {
    return this.#installer.uninstall(id, options);
  }

  async enable(id: string): Promise<InstalledPlugin> {
    return this.#lifecycle.enable(id);
  }

  async disable(id: string, reason?: PluginDisposeReason): Promise<void> {
    return this.#lifecycle.disable(id, reason);
  }

  /** 重载：候选先起，成功再替换；失败保留旧实例。 */
  async reload(id: string): Promise<InstalledPlugin> {
    return this.#lifecycle.reload(id);
  }

  async reconnect(id: string): Promise<InstalledPlugin> {
    return this.#lifecycle.reconnect(id);
  }

  async dispose(): Promise<void> {
    return this.#lifecycle.dispose();
  }

  /** 用户批准 confirm 级权限 */
  async grant(id: string, permissions: Permission[]): Promise<InstalledPlugin> {
    return this.#installer.grant(id, permissions);
  }

  async setSetting(id: string, key: string, value: string): Promise<InstalledPlugin> {
    return this.#installer.setSetting(id, key, value);
  }

  async settingDescriptors(id: string): Promise<PluginSettingDescriptor[]> {
    return this.#installer.settingDescriptors(id);
  }

  async setSkillExposed(id: string, exposed: boolean): Promise<InstalledPlugin> {
    return this.#installer.setSkillExposed(id, exposed);
  }

  async readSkill(id: string): Promise<PluginSkillDocument> {
    return this.#installer.readSkill(id);
  }

  async skillEntries(): Promise<PluginSkillEntry[]> {
    return this.#installer.listSkillEntries();
  }

  /** 命令：一次性调用（v1 兼容）。 */
  async run(
    id: string,
    command: string,
    options: { environmentId?: string; input?: unknown; leaseId?: string; caller?: PluginRpcCaller },
  ): Promise<RunResult> {
    return this.#invoker.run(id, command, options);
  }

  async rpc(
    id: string,
    method: string,
    input: unknown,
    options: { leaseId?: string; environmentId?: string; caller?: PluginRpcCaller } = {},
  ): Promise<PluginRpcResponse> {
    return this.#invoker.rpc(id, method, input, options);
  }

  async hostRead(
    id: string,
    method: string,
    environmentId: string | undefined,
    args: unknown[],
  ): Promise<PluginRpcResponse> {
    return this.#invoker.hostRead(id, method, environmentId, args);
  }

  statusOf(id: string): { status: PluginStatus; detail?: string } {
    return this.#lifecycle.statusOf(id);
  }

  pidOf(id: string): number | undefined {
    return this.#lifecycle.pidOf(id);
  }

  isCrashed(id: string): boolean {
    return this.#lifecycle.isCrashed(id);
  }

  dispatchEvent(event: { type: string; environmentId: string; at: string; payload: Record<string, unknown> }): void {
    this.#eventBus.dispatchEvent(event);
  }

  subscriptionCount(pluginId?: string): number {
    return this.#eventBus.subscriptionCount(pluginId);
  }
}
