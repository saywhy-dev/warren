/**
 * 插件宿主门面：组合互斥锁、审批门、秘密加密、能力令牌、安装器、生命周期、调用调度与只读事件总线。
 *
 * 外部调用方（`main.ts`、`rpc-dispatch.ts`、测试）只依赖本门面。
 */
import { mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { EnvironmentManager } from '../environments';
import type { Store } from '../store';
import { PluginApprovalGate, isSameFingerprint, type ApprovalFingerprint } from './approval-gate.ts';
import { PluginDevWatcher } from './dev-watcher.ts';
import { PluginEventBus } from './event-bus.ts';
import { PluginInstaller, hashPluginDir } from './installer.ts';
import { PluginInvoker, type RunResult } from './invoker.ts';
import { PluginLifecycle, type CrashRecord } from './lifecycle.ts';
import { PluginLockManager } from './lock.ts';
import type { NetGuardOptions, RawTransportRequest, RawTransportResponse } from './net-guard.ts';
import { loadOfficialCatalog, previewOfficialPlugin } from './official-catalog.ts';
import type { PsProcessEntry } from './process-table.ts';
import type { Permission } from '../../shared/permissions.ts';
import { loadPluginState, savePluginState, type PluginState } from './registry.ts';
import { createUnavailableCipher, type SecretCipher } from './secret-cipher.ts';
import { migratePlaintextSecrets, type SharedSecretCache } from './settings.ts';
import { probePluginSource, type ProbeCommand } from '../updates/probe.ts';
import type { PluginUpdateCandidate } from '../updates/compare.ts';
import type { PluginSkillEntry } from '../skills/composer.ts';
import type {
  InstalledPlugin,
  OfficialPluginCatalogItem,
  OfficialPluginPreview,
  PluginAdminCaller,
  PluginDevUnlinkResult,
  PluginDisposeReason,
  PluginLogEntry,
  PluginRpcCaller,
  PluginRpcResponse,
  PluginSettingDescriptor,
  PluginSkillDocument,
  PluginStatus,
  PluginUninstallResult,
} from '../../shared/types.ts';

export type { InstalledPlugin, RunResult };

export interface PluginAdminOptions {
  adminCaller?: PluginAdminCaller;
  signal?: AbortSignal;
  deadlineAt?: number;
  connectionKey?: string;
}

const OFFICIAL_PLUGIN_IDS = new Set(['com.warren.whistle', 'com.warren.accounts']);

export class PluginHost {
  #root: string;
  #db: DatabaseSync;
  #manager: EnvironmentManager;
  #officialCatalogDir?: string;
  #restoreProxiesForPlugin?: (id: string) => Promise<string[]>;
  #state: PluginState = { enabled: [], granted: {}, revoked: {}, installs: {} };
  #lock = new PluginLockManager();
  #approvalGate: PluginApprovalGate;
  #devWatcher: PluginDevWatcher;
  #devRevs = new Map<string, string>();
  #onChange: () => void = () => {};
  #cipher: SecretCipher;
  #secretCache: SharedSecretCache = new Map();
  #eventBus: PluginEventBus;
  #lifecycle: PluginLifecycle;
  #installer: PluginInstaller;
  #invoker: PluginInvoker;
  #updates = new Map<string, PluginUpdateCandidate>();
  #checking?: Promise<void>;
  /** 按 `(webContentsId, pluginId, rev)` 签发的能力令牌（防同 Realm 跨插件混淆代理，H1） */
  #capTokens = new Map<string, { webContentsId: number; pluginId: string; rev: string }>();
  #capTokensByOwner = new Map<string, { token: string; rev: string }>();
  /**
   * 按 `webContentsId` 维护只增不减的非官方 Realm 污点集（H1）：
   * 一旦该渲染进程挂载过非官方前端 `app` 插件，插件自调 `disable/uninstall` 绝不清除污点，
   * 仅在该 `webContents` 主框架导航/重载、`render-process-gone` 或 `destroyed` 时清除。
   */
  #taintedUnofficialWebContents = new Set<number>();
  /** 随包官方插件归档 SHA-256（来自 `official-catalog.json`，用于 `hasUnofficialAppMounted` 真源校验）。 */
  #officialCatalogShas = new Map<string, string>();

  constructor(options: {
    root: string;
    manager: EnvironmentManager;
    store: Store;
    /** 共享连接（`warren.db`）：注册表 / kv / 设置 / 日志都在这一个库上 */
    db: DatabaseSync;
    appVersion?: string;
    officialCatalogDir?: string;
    secretCipher?: SecretCipher;
    approvalGate?: PluginApprovalGate;
    restoreProxiesForPlugin?: (id: string) => Promise<string[]>;
    /** 仅限纯代码级自动化测试放行回环夹具端口；严禁从环境变量读取（PB2 / M6）。 */
    allowLoopbackPortsForTests?: ReadonlyArray<number>;
    /** 可选注入：替代 `/bin/ps` 进程表读取（供外部守护进程 PID 归因单测）。 */
    readProcessTable?: () => Promise<PsProcessEntry[]>;
    netGuard?: NetGuardOptions;
    proxyFetch?: (
      envId: string,
      req: RawTransportRequest,
    ) => Promise<{ response: RawTransportResponse; cleanup?: () => Promise<void> }>;
    onSignal?: (pluginId: string, channel: string, payload: unknown) => void;
    /** 插件集合或状态变了：渲染层要重取清单（CLI 改的也要通知到界面） */
    onChange?: () => void;
    reconnectBaseMs?: number;
    maxReconnectAttempts?: number;
  }) {
    this.#root = options.root;
    this.#db = options.db;
    this.#manager = options.manager;
    this.#officialCatalogDir = options.officialCatalogDir;
    this.#restoreProxiesForPlugin = options.restoreProxiesForPlugin;
    this.#cipher = options.secretCipher ?? createUnavailableCipher();
    this.#approvalGate = options.approvalGate ?? new PluginApprovalGate();
    const onSignal = options.onSignal ?? (() => {});
    const onChangeRaw = options.onChange ?? (() => {});
    const onChange = () => {
      this.#pruneRevokedCapabilityTokens();
      onChangeRaw();
    };
    this.#onChange = onChange;
    const getState = () => this.#state;
    const saveState = async () => {
      savePluginState(this.#db, this.#state);
    };

    this.#eventBus = new PluginEventBus((pluginId, subscriptionId, event) => {
      const active = this.#lifecycle.activeOf(pluginId);
      if (!active || active.disposed) return;
      active.adapter.notifyEvent?.(subscriptionId, event);
    });

    this.#devWatcher = new PluginDevWatcher({
      onFrontendChange: (pluginId, devRev) => {
        if (!this.#state.installs[pluginId]?.devLinkPath || !this.#state.enabled.includes(pluginId)) return;
        this.#devRevs.set(pluginId, devRev);
        this.#installer.invalidateMetadataCache(pluginId);
        onChange();
      },
      onBackendChange: (pluginId, changedPaths) => {
        if (!this.#state.installs[pluginId]?.devLinkPath || !this.#state.enabled.includes(pluginId)) return;
        const startReload = () =>
          this.#lock.withPluginLock(pluginId, async () => {
            if (!this.#state.installs[pluginId]?.devLinkPath || !this.#state.enabled.includes(pluginId)) return;
            try {
              const pkg = await this.#installer.readPackage(pluginId);
              this.#devWatcher.updateMeta(pluginId, {
                appEntry: pkg.app,
                backendEntries: [pkg.server, pkg.host].filter((v): v is string => Boolean(v)),
                styles: pkg.styles,
              });
              this.#devRevs.set(pluginId, this.#devWatcher.nextDevRev());
              this.#installer.invalidateMetadataCache(pluginId);
              if (this.#state.enabled.includes(pluginId)) {
                await this.#lifecycle.reload(pluginId);
              } else {
                onChange();
              }
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error);
              this.#lifecycle.setStatus(pluginId, {
                status: 'error',
                detail: `开发热重载失败（等待下次保存恢复）: ${message}`,
              });
              await this.#invoker.log(pluginId, 'error', `dev reload (${changedPaths.join(', ')}) 失败: ${message}`);
              onChange();
            }
          });
        void this.#lock.runDetached(startReload).catch((error) => {
          console.warn(`[plugins:dev] 插件 ${pluginId} 热重载异常:`, error instanceof Error ? error.message : error);
        });
      },
      onError: (pluginId, error) => {
        void this.#invoker.log(
          pluginId,
          'warn',
          `dev watcher 异常: ${error instanceof Error ? error.message : String(error)}`,
        );
      },
    });

    // 关键（B3）：InstallerDeps 一律绑定无锁内部实现（this.#lifecycle.*），绝不回调 PluginHost 公开门面！
    this.#installer = new PluginInstaller({
      root: options.root,
      store: options.store,
      db: options.db,
      appVersion: options.appVersion ?? '0.1.0',
      officialCatalogDir: options.officialCatalogDir,
      getCipher: () => this.#cipher,
      secretCache: this.#secretCache,
      restoreProxiesForPlugin: (id) => this.#restoreProxiesForPluginOrDefault(id),
      getState,
      saveState,
      statusOf: (id) => this.#lifecycle.statusOf(id),
      setStatus: (id, status) => this.#lifecycle.setStatus(id, status),
      deleteStatus: (id) => this.#lifecycle.deleteStatus(id),
      disable: (id, reason, options) => this.#lifecycle.disable(id, reason, options),
      activate: (pkg) => this.#lifecycle.activate(pkg),
      reload: (id) => this.#lifecycle.reload(id),
      pushSettings: (id, pkg, settings) => this.#lifecycle.pushSettings(id, pkg, settings),
      unsubscribePluginEvents: (id) => this.#eventBus.unsubscribePlugin(id),
      crashOf: (id) => this.#lifecycle.crashOf(id),
      devRevOf: (id) => this.#devRevs.get(id),
      unwatchDev: async (id) => {
        this.#devRevs.delete(id);
        await this.#devWatcher.unwatch(id);
      },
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
      dirFor: (id) => this.#installer.codeDirFor(id),
      log: (id, level, message) => this.#invoker.log(id, level, message),
      onSignal,
      onChange,
      runLocked: (id, fn) => this.#lock.withPluginLock(id, fn),
      runDetached: (fn) => this.#lock.runDetached(fn),
      restoreProxiesForPlugin: (id) => this.#restoreProxiesForPluginOrDefault(id),
      readProcessTable: options.readProcessTable,
      netGuard:
        options.netGuard || options.allowLoopbackPortsForTests
          ? {
              ...options.netGuard,
              ...(options.allowLoopbackPortsForTests
                ? { allowLoopbackPortsForTests: options.allowLoopbackPortsForTests }
                : {}),
            }
          : undefined,
      proxyFetch: options.proxyFetch,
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

  get approvalGate(): PluginApprovalGate {
    return this.#approvalGate;
  }

  /** 在 `app.whenReady()` 后注入系统 `safeStorage` 并一次性迁移存量明文 secret（H4）。 */
  setSecretCipher(
    cipher: SecretCipher,
    options: { migrate?: boolean } = {},
  ): {
    migrated: number;
    skippedUnavailable: boolean;
  } {
    this.#cipher = cipher;
    this.#secretCache.clear();
    if (options.migrate === false) return { migrated: 0, skippedUnavailable: !cipher.isAvailable() };
    return migratePlaintextSecrets(this.#db, cipher);
  }

  /** 门面互斥锁直通入口（供测试验证重入保护或外部编排）。 */
  withPluginLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
    return this.#lock.withPluginLock(id, fn);
  }

  /** 返回插件当前有效修订号（开发态优先使用内存 `devRev`）。 */
  revOf(id: string): string {
    const devRev = this.#devRevs.get(id);
    if (devRev) return devRev;
    const install = this.#state.installs[id];
    return install?.digest || install?.version || '';
  }

  /** 为指定渲染进程 `webContentsId` 签发每插件能力令牌（仅 `plugin:list` IPC 调用，RPC 不发）。 */
  issueCapabilityTokens(webContentsId: number, plugins: InstalledPlugin[]): InstalledPlugin[] {
    return plugins.map((plugin) => {
      if (!plugin.enabled || !plugin.app) {
        this.#revokeTokenForOwner(webContentsId, plugin.id);
        return plugin;
      }
      const rev = plugin.devRev || this.#devRevs.get(plugin.id) || plugin.digest || plugin.version;
      if (!this.#isVerifiedOfficial(plugin.id, rev)) {
        this.#taintedUnofficialWebContents.add(webContentsId);
      }
      const ownerKey = `${webContentsId}\0${plugin.id}`;
      const existing = this.#capTokensByOwner.get(ownerKey);
      if (existing && existing.rev === rev) {
        return { ...plugin, capabilityToken: existing.token };
      }
      if (existing) this.#capTokens.delete(existing.token);
      const token = crypto.randomUUID();
      this.#capTokens.set(token, { webContentsId, pluginId: plugin.id, rev });
      this.#capTokensByOwner.set(ownerKey, { token, rev });
      return { ...plugin, capabilityToken: token };
    });
  }

  /** 凭 `(sender.id, capabilityToken)` 反查真实插件 ID，并就地核验当前生效 `rev`（H1）。 */
  resolveCapabilityToken(webContentsId: number, token: string): { pluginId: string; rev: string } | null {
    if (typeof token !== 'string' || !token) return null;
    const hit = this.#capTokens.get(token);
    if (!hit || hit.webContentsId !== webContentsId) return null;
    const currentRev = this.revOf(hit.pluginId);
    if (!this.#state.enabled.includes(hit.pluginId) || !currentRev || hit.rev !== currentRev) {
      this.#revokeTokenForOwner(hit.webContentsId, hit.pluginId);
      return null;
    }
    return { pluginId: hit.pluginId, rev: hit.rev };
  }

  revokeCapabilityTokensForWebContents(webContentsId: number): void {
    this.#taintedUnofficialWebContents.delete(webContentsId);
    const prefix = `${webContentsId}\0`;
    for (const [ownerKey, entry] of [...this.#capTokensByOwner.entries()]) {
      if (!ownerKey.startsWith(prefix)) continue;
      this.#capTokensByOwner.delete(ownerKey);
      this.#capTokens.delete(entry.token);
    }
  }

  #revokeTokenForOwner(webContentsId: number, pluginId: string): void {
    const ownerKey = `${webContentsId}\0${pluginId}`;
    const existing = this.#capTokensByOwner.get(ownerKey);
    if (!existing) return;
    this.#capTokensByOwner.delete(ownerKey);
    this.#capTokens.delete(existing.token);
  }

  #pruneRevokedCapabilityTokens(): void {
    for (const [ownerKey, entry] of [...this.#capTokensByOwner.entries()]) {
      const sep = ownerKey.indexOf('\0');
      const pluginId = sep >= 0 ? ownerKey.slice(sep + 1) : '';
      const currentRev = this.revOf(pluginId);
      if (!this.#state.enabled.includes(pluginId) || (currentRev && currentRev !== entry.rev)) {
        this.#capTokensByOwner.delete(ownerKey);
        this.#capTokens.delete(entry.token);
      }
    }
  }

  #isVerifiedOfficial(pluginId: string, rev: string): boolean {
    const install = this.#state.installs[pluginId];
    if (install?.devLinkPath) return false;
    const expectedSha = this.#officialCatalogShas.get(pluginId)?.toLowerCase();
    return (
      OFFICIAL_PLUGIN_IDS.has(pluginId) &&
      install?.source === `official:${pluginId}` &&
      Boolean(expectedSha && install.officialSha256 && install.officialSha256.toLowerCase() === expectedSha) &&
      Boolean(install.digest && rev === install.digest)
    );
  }

  /**
   * 判定目标窗口（或全局）当前是否挂载（或曾在本 Realm 生命周期内挂载）非官方前端 `app` 插件（H1）。
   * 仅当同时满足：① ID 在官方集合 ② 安装源确为 `official:<id>` ③ 记录的 `officialSha256` 匹配随包目录
   * ④ 当前令牌 `rev === install.digest` 时，才视为可信官方前端，严防本地 `path:` 自报官方 ID 或自调 `disable` 洗白。
   */
  hasUnofficialAppMounted(webContentsId?: number): boolean {
    if (
      webContentsId !== undefined
        ? this.#taintedUnofficialWebContents.has(webContentsId)
        : this.#taintedUnofficialWebContents.size > 0
    ) {
      return true;
    }
    for (const entry of this.#capTokens.values()) {
      if (webContentsId !== undefined && entry.webContentsId !== webContentsId) continue;
      if (!this.#state.enabled.includes(entry.pluginId)) continue;
      if (!this.#isVerifiedOfficial(entry.pluginId, entry.rev)) {
        return true;
      }
    }
    return false;
  }

  async #refreshOfficialCatalogShas(): Promise<void> {
    try {
      const items = await loadOfficialCatalog(this.#officialCatalogDir);
      const next = new Map<string, string>();
      for (const item of items) {
        next.set(item.id, item.sha256.toLowerCase());
      }
      this.#officialCatalogShas = next;
    } catch {
      // 缺失官方目录时保持空表：保守按非官方对待
      this.#officialCatalogShas.clear();
    }
  }

  async #assertFingerprintFresh(id: string, expected: ApprovalFingerprint): Promise<void> {
    const actual = await this.#installer.captureFingerprint(id, expected.preparedDigest);
    if (!isSameFingerprint(expected, actual)) {
      throw Object.assign(new Error(`PLUGIN_APPROVAL_STALE: 插件 ${id} 状态在审批期间已发生变化，请重新发起操作`), {
        code: 'PLUGIN_APPROVAL_STALE',
      });
    }
  }

  /** 当前权限判定（供 `ipc-routes.ts` 的 `plugin:shellOpenTab / Highlight` 鉴权使用）。 */
  hasPermission(id: string, permission: Permission): boolean {
    return this.#lifecycle.hasPermission(id, permission);
  }

  /** 第一阶段（毫秒级）：准备目录、读注册表并把已启用插件标为 starting，不阻塞窗口或 IPC。 */
  async loadState(): Promise<void> {
    await mkdir(this.#root, { recursive: true });
    this.#state = await loadPluginState(this.#db);
    await this.#refreshOfficialCatalogShas();
    for (const [id, rec] of Object.entries(this.#state.installs)) {
      if (!rec.devLinkPath) continue;
      try {
        const { realDir, pkg } = await this.#installer.preflightDevLink(rec.devLinkPath);
        if (pkg.id !== id) {
          throw new Error(`开发目录清单 ID (${pkg.id}) 与已记录 ID (${id}) 不一致`);
        }
        this.#devRevs.set(id, this.#devWatcher.nextDevRev());
        await this.#devWatcher.watch(id, realDir, {
          appEntry: pkg.app,
          backendEntries: [pkg.server, pkg.host].filter((v): v is string => Boolean(v)),
          styles: pkg.styles,
        });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        this.#lifecycle.setStatus(id, {
          status: 'error',
          detail: `开发关联目录不可用（应用未中断）: ${msg}`,
        });
      }
    }
    this.#lifecycle.markStarting(this.#state.enabled.filter((id) => this.#lifecycle.statusOf(id).status !== 'error'));
  }

  /** 第二阶段：后台有界并发激活全部已启用插件（跳过已在 loadState 标记错误诊断的离线开发插件）。 */
  async activateEnabled(options?: { concurrency?: number; notify?: boolean }): Promise<void> {
    await this.#lifecycle.ensureBootstraps();
    const runnable = this.#state.enabled.filter((id) => this.#lifecycle.statusOf(id).status !== 'error');
    await this.#lifecycle.activateAll(runnable, options);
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

  #isManagedWhistleCa(
    env: { storagePath?: string },
    trustedCa: string | null | undefined,
    whistleRootDir?: string,
  ): boolean {
    if (!trustedCa) return false;
    const resolvedCa = path.resolve(trustedCa);
    const base = path.basename(resolvedCa);
    if (env.storagePath) {
      const envRoot = path.resolve(env.storagePath);
      if (resolvedCa === path.join(envRoot, 'trusted-ca.pem') || resolvedCa.startsWith(`${envRoot}${path.sep}`)) {
        return true;
      }
    }
    const managedDirs: string[] = [];
    if (whistleRootDir) managedDirs.push(path.resolve(whistleRootDir));
    const warrenHome = process.env.WARREN_HOME
      ? path.resolve(process.env.WARREN_HOME)
      : path.join(os.homedir(), '.warren');
    managedDirs.push(path.join(warrenHome, 'whistle'));
    managedDirs.push(path.join(warrenHome, 'core', 'plugin-data', 'com.warren.whistle', 'whistle'));
    for (const dir of managedDirs) {
      if (resolvedCa.startsWith(`${dir}${path.sep}`)) return true;
    }
    return base === 'trusted-ca.pem' || base === 'rootCA.crt';
  }

  async #restoreProxiesForPluginOrDefault(id: string): Promise<string[]> {
    if (this.#restoreProxiesForPlugin) {
      return this.#restoreProxiesForPlugin(id);
    }
    // 1. 权威归属账本回退（PB5 PW1）：恢复 proxy_before_plugin / ca_before_plugin 快照并热同步 Session
    const manager = this.#manager as {
      revertPluginManagedConfigs?: (pluginId: string) => Promise<string[]>;
      list?: () => Array<{ id: string; proxy?: string | null; trustedCa?: string | null; storagePath?: string }>;
      update?: (envId: string, patch: { proxy?: string | null; trustedCa?: string | null }) => Promise<unknown>;
    };
    const reverted = new Set<string>();
    if (typeof manager.revertPluginManagedConfigs === 'function') {
      const owned = await manager.revertPluginManagedConfigs(id);
      for (const envId of owned) reverted.add(envId);
    }

    // 2. 兼容老库未登记 proxy_owner_plugin 的存量 Whistle 环境（绝不覆盖已被新归属托管的环境）
    if (id !== 'com.warren.whistle') return [...reverted];
    if (typeof manager.list !== 'function' || typeof manager.update !== 'function') return [...reverted];

    let rawInstances: string | undefined;
    let whistleRootDir: string | undefined;
    try {
      const row = this.#db
        .prepare("SELECT value FROM plugin_values WHERE plugin_id = ? AND scope = 'kv' AND key = 'instances'")
        .get(id) as { value?: string } | undefined;
      rawInstances = row?.value;
      const pathRow = this.#db
        .prepare("SELECT value FROM plugin_values WHERE plugin_id = ? AND scope = 'settings' AND key = 'whistlePath'")
        .get(id) as { value?: string } | undefined;
      if (pathRow?.value) {
        const parsedPath = JSON.parse(pathRow.value) as unknown;
        if (typeof parsedPath === 'string' && parsedPath.trim()) whistleRootDir = parsedPath.trim();
      }
    } catch {
      if (!rawInstances) return [...reverted];
    }
    if (!rawInstances) return [...reverted];

    let ports: Set<number>;
    try {
      const parsed = JSON.parse(rawInstances);
      ports = new Set(
        Array.isArray(parsed)
          ? parsed
              .filter((item): item is { port: number } =>
                Boolean(item && typeof item.port === 'number' && item.port > 0),
              )
              .map((item) => item.port)
          : [],
      );
    } catch {
      return [...reverted];
    }
    if (ports.size === 0) return [...reverted];

    for (const env of manager.list()) {
      if (reverted.has(env.id) || !env.proxy) continue;
      // 跳过已由归属账本显式管理或被人类接管改走的环境（仅处理从未写入过 owner 列的旧库残留）
      if ((env as { proxyOwnerPlugin?: string }).proxyOwnerPlugin) continue;
      let matchedPort = false;
      try {
        const parsed = new URL(env.proxy);
        const port = Number(parsed.port);
        if ((parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost') && ports.has(port)) {
          matchedPort = true;
        }
      } catch {
        continue;
      }
      if (!matchedPort) continue;
      const clearCa = this.#isManagedWhistleCa(env, env.trustedCa, whistleRootDir);
      try {
        await manager.update(env.id, clearCa ? { proxy: null, trustedCa: null } : { proxy: null });
        reverted.add(env.id);
      } catch (error) {
        console.warn(
          `[plugins:uninstall] 恢复环境 ${env.id} 代理失败:`,
          error instanceof Error ? error.message : error,
        );
      }
    }
    return [...reverted];
  }

  /** 读取随包官方离线插件目录（纯只读）。 */
  async officialCatalog(): Promise<OfficialPluginCatalogItem[]> {
    return loadOfficialCatalog(this.#officialCatalogDir);
  }

  /** 零副作用预览随包官方插件元数据、SHA-256 与 API 兼容性。 */
  async previewOfficial(id: string): Promise<OfficialPluginPreview> {
    const installedVersion = this.#state.installs[id]?.version;
    return previewOfficialPlugin(id, {
      catalogDir: this.#officialCatalogDir,
      installedVersion,
    });
  }

  /** 通过标准安装器离线安装随包官方插件（默认 disabled，须显式授权启用）。 */
  async installOfficial(id: string, options: PluginAdminOptions = {}): Promise<InstalledPlugin> {
    return this.install(`official:${id}`, options);
  }

  /** 安装一个 official / path / npm / git 包（锁外 prepare + 锁外审批 + 锁内复验原子提交）。 */
  async install(
    source: string,
    options: PluginAdminOptions & { displaySource?: string; expectedSha256?: string; offline?: boolean } = {},
  ): Promise<InstalledPlugin> {
    const adminCaller: PluginAdminCaller = options.adminCaller ?? 'trusted-ui';
    if (adminCaller === 'agent-rpc' && options.displaySource !== undefined) {
      throw Object.assign(new Error('PLUGIN_PARAM_FORBIDDEN: agent-rpc 通道禁止传入 displaySource 参数'), {
        code: 'PLUGIN_PARAM_FORBIDDEN',
      });
    }
    const item = await this.#installer.prepareInstall(source, {
      adminCaller,
      displaySource: options.displaySource,
      expectedSha256: options.expectedSha256,
      offline: options.offline,
      connectionKey: options.connectionKey,
    });
    try {
      const pkg = item.prepared.package;
      const fp = await this.#installer.captureFingerprint(pkg.id, item.preparedDigest);
      const prevInstall = this.#state.installs[pkg.id];
      // 严格在 withPluginLock 锁外等待人工审批（B3 / H2）
      await this.#approvalGate.request({
        adminCaller,
        actionKind: 'install',
        policy: fp.policy,
        pluginId: pkg.id,
        pluginName: pkg.name,
        runtime: pkg.runtime,
        hasApp: Boolean(pkg.app),
        previousRuntime: fp.runtime,
        previousHasApp: fp.hasApp,
        installedDigest: fp.installedDigest,
        preparedDigest: item.preparedDigest,
        source: item.prepared.source,
        previousSource: prevInstall?.source,
        permissions: pkg.permissions,
        canonicalArgs: { source: item.prepared.source },
        signal: options.signal,
        deadlineAt: options.deadlineAt,
      });
      return await this.#lock.withPluginLock(pkg.id, () =>
        this.#installer.commitPrepared(item, fp, {
          keepEnabled: false,
          adminCaller,
          trustedDisplaySource: item.trustedDisplaySource,
          skipFingerprintCheck: adminCaller === 'trusted-ui',
        }),
      );
    } finally {
      await this.#installer.cleanupPrepared(item);
    }
  }

  /** 按安装时记录的来源重新解析、安装；启用中的插件失败会回滚到旧版本。 */
  async update(
    id: string,
    options: PluginAdminOptions & { stagedSource?: string; expectedSha256?: string; offline?: boolean } = {},
  ): Promise<InstalledPlugin> {
    const adminCaller: PluginAdminCaller = options.adminCaller ?? 'trusted-ui';
    if (adminCaller === 'agent-rpc' && options.stagedSource !== undefined) {
      throw Object.assign(new Error('PLUGIN_PARAM_FORBIDDEN: agent-rpc 通道禁止传入 stagedSource 参数'), {
        code: 'PLUGIN_PARAM_FORBIDDEN',
      });
    }
    const install = this.#state.installs[id];
    if (install?.devLinkPath) {
      throw Object.assign(
        new Error(
          `PLUGIN_DEV_LINK_ACTIVE: 插件 ${id} 正在开发目录关联态（${install.devLinkPath}），禁止执行 plugin.update`,
        ),
        { code: 'PLUGIN_DEV_LINK_ACTIVE' },
      );
    }
    if (!install?.source) {
      throw Object.assign(new Error(`插件 ${id} 没有可更新的安装源`), { code: 'PLUGIN_SOURCE_MISSING' });
    }
    const sourceToPrepare = options.stagedSource || install.source;
    const item = await this.#installer.prepareInstall(sourceToPrepare, {
      adminCaller,
      expectedId: id,
      displaySource: options.stagedSource ? install.source : undefined,
      expectedSha256: options.expectedSha256,
      offline: options.offline,
      connectionKey: options.connectionKey,
    });
    try {
      const pkg = item.prepared.package;
      const fp = await this.#installer.captureFingerprint(id, item.preparedDigest);
      // 严格在 withPluginLock 锁外审批（含摘要变更检查，B2）
      await this.#approvalGate.request({
        adminCaller,
        actionKind: 'update',
        policy: fp.policy,
        pluginId: id,
        pluginName: pkg.name,
        runtime: pkg.runtime,
        hasApp: Boolean(pkg.app),
        previousRuntime: fp.runtime,
        previousHasApp: fp.hasApp,
        installedDigest: fp.installedDigest,
        preparedDigest: item.preparedDigest,
        source: item.prepared.source,
        previousSource: install.source,
        permissions: pkg.permissions,
        canonicalArgs: { id, source: item.prepared.source },
        signal: options.signal,
        deadlineAt: options.deadlineAt,
      });
      return await this.#lock.withPluginLock(id, () =>
        this.#installer.commitPrepared(item, fp, {
          keepEnabled: true,
          expectedId: id,
          adminCaller,
          trustedDisplaySource: options.stagedSource ? install.source : undefined,
          skipFingerprintCheck: adminCaller === 'trusted-ui',
        }),
      );
    } finally {
      await this.#installer.cleanupPrepared(item);
    }
  }

  async uninstall(
    id: string,
    options: PluginAdminOptions & { purgeData?: boolean } = {},
  ): Promise<PluginUninstallResult> {
    const adminCaller: PluginAdminCaller = options.adminCaller ?? 'trusted-ui';
    const pkg = await this.#installer.readPackage(id).catch(() => null);
    const fp = await this.#installer.captureFingerprint(id);
    await this.#approvalGate.request({
      adminCaller,
      actionKind: 'uninstall',
      policy: fp.policy,
      pluginId: id,
      pluginName: pkg?.name ?? id,
      runtime: pkg?.runtime,
      hasApp: Boolean(pkg?.app),
      purgeData: options.purgeData === true,
      canonicalArgs: { id, purgeData: options.purgeData === true },
      signal: options.signal,
      deadlineAt: options.deadlineAt,
    });
    return this.#lock.withPluginLock(id, async () => {
      if (adminCaller === 'agent-rpc') await this.#assertFingerprintFresh(id, fp);
      return this.#installer.uninstall(id, { purgeData: options.purgeData, adminCaller });
    });
  }

  async enable(id: string, options: PluginAdminOptions = {}): Promise<InstalledPlugin> {
    const adminCaller: PluginAdminCaller = options.adminCaller ?? 'trusted-ui';
    const pkg = await this.#installer.readPackage(id);
    const fp = await this.#installer.captureFingerprint(id, this.#state.installs[id]?.digest);
    await this.#approvalGate.request({
      adminCaller,
      actionKind: 'enable',
      policy: fp.policy,
      pluginId: id,
      pluginName: pkg.name,
      runtime: pkg.runtime,
      hasApp: Boolean(pkg.app),
      preparedDigest: fp.installedDigest,
      permissions: pkg.permissions,
      canonicalArgs: { id },
      signal: options.signal,
      deadlineAt: options.deadlineAt,
    });
    return this.#lock.withPluginLock(id, async () => {
      if (adminCaller === 'agent-rpc') await this.#assertFingerprintFresh(id, fp);
      try {
        const devLinkPath = this.#state.installs[id]?.devLinkPath;
        if (devLinkPath && !this.#devWatcher.isWatching(id)) {
          const { realDir, pkg: checkedPkg } = await this.#installer.preflightDevLink(devLinkPath);
          if (checkedPkg.id !== id) {
            throw Object.assign(new Error(`开发目录清单 ID (${checkedPkg.id}) 与已记录 ID (${id}) 不一致`), {
              code: 'PLUGIN_ID_MISMATCH',
            });
          }
          this.#devRevs.set(id, this.#devWatcher.nextDevRev());
          await this.#devWatcher.watch(id, realDir, {
            appEntry: checkedPkg.app,
            backendEntries: [checkedPkg.server, checkedPkg.host].filter((v): v is string => Boolean(v)),
            styles: checkedPkg.styles,
          });
        }
        return await this.#lifecycle.enable(id, adminCaller === 'agent-rpc' ? 'agent' : 'human');
      } catch (error) {
        this.#onChange();
        throw error;
      }
    });
  }

  async disable(id: string, reason?: PluginDisposeReason, options: PluginAdminOptions = {}): Promise<void> {
    const adminCaller: PluginAdminCaller = options.adminCaller ?? 'trusted-ui';
    if (adminCaller === 'agent-rpc') {
      const pkg = await this.#installer.readPackage(id).catch(() => null);
      const fp = await this.#installer.captureFingerprint(id);
      await this.#approvalGate.request({
        adminCaller,
        actionKind: 'disable',
        policy: fp.policy,
        pluginId: id,
        pluginName: pkg?.name ?? id,
        runtime: pkg?.runtime,
        hasApp: Boolean(pkg?.app),
        canonicalArgs: { id, reason: reason ?? 'disable' },
        signal: options.signal,
        deadlineAt: options.deadlineAt,
      });
      return this.#lock.withPluginLock(id, async () => {
        await this.#assertFingerprintFresh(id, fp);
        await this.#devWatcher.unwatch(id);
        return this.#lifecycle.disable(id, reason);
      });
    }
    return this.#lock.withPluginLock(id, async () => {
      await this.#devWatcher.unwatch(id);
      return this.#lifecycle.disable(id, reason);
    });
  }

  /** 重载：候选先起，成功再替换；失败保留旧实例。 */
  async reload(id: string): Promise<InstalledPlugin> {
    return this.#lock.withPluginLock(id, () => this.#lifecycle.reload(id));
  }

  async reconnect(id: string): Promise<InstalledPlugin> {
    return this.#lock.withPluginLock(id, () => this.#lifecycle.reconnect(id));
  }

  async dispose(): Promise<void> {
    await this.#devWatcher.closeAll();
    this.#devRevs.clear();
    return this.#lifecycle.dispose();
  }

  /** 用户批准 confirm 级权限（同时移出 `revoked`）。 */
  async grant(id: string, permissions: Permission[], options: PluginAdminOptions = {}): Promise<InstalledPlugin> {
    const adminCaller: PluginAdminCaller = options.adminCaller ?? 'trusted-ui';
    const pkg = await this.#installer.readPackage(id);
    const fp = await this.#installer.captureFingerprint(id);
    await this.#approvalGate.request({
      adminCaller,
      actionKind: 'grant',
      policy: fp.policy,
      pluginId: id,
      pluginName: pkg.name,
      runtime: pkg.runtime,
      hasApp: Boolean(pkg.app),
      permissions: [...permissions],
      canonicalArgs: { id, permissions: [...permissions].sort() },
      signal: options.signal,
      deadlineAt: options.deadlineAt,
    });
    return this.#lock.withPluginLock(id, async () => {
      if (adminCaller === 'agent-rpc') await this.#assertFingerprintFresh(id, fp);
      return this.#installer.grant(id, permissions);
    });
  }

  /** PC2：显式撤销 confirm 层权限（写入 `revoked`，压过 `pluginPolicy='auto'`）。 */
  async revoke(id: string, permissions: Permission[], options: PluginAdminOptions = {}): Promise<InstalledPlugin> {
    const adminCaller: PluginAdminCaller = options.adminCaller ?? 'trusted-ui';
    const pkg = await this.#installer.readPackage(id);
    const fp = await this.#installer.captureFingerprint(id);
    await this.#approvalGate.request({
      adminCaller,
      actionKind: 'revoke',
      policy: fp.policy,
      pluginId: id,
      pluginName: pkg.name,
      runtime: pkg.runtime,
      hasApp: Boolean(pkg.app),
      permissions: [...permissions],
      canonicalArgs: { id, permissions: [...permissions].sort() },
      signal: options.signal,
      deadlineAt: options.deadlineAt,
    });
    return this.#lock.withPluginLock(id, async () => {
      if (adminCaller === 'agent-rpc') await this.#assertFingerprintFresh(id, fp);
      return this.#installer.revoke(id, permissions, adminCaller === 'agent-rpc' ? 'agent' : 'human');
    });
  }

  /** PC3：关联本地开发目录（无条件红色持久代码执行审批，仅原生选目录且无非官方污点时可免重弹）。 */
  async devLink(
    rawDir: string,
    options: PluginAdminOptions & { fromNativeDialog?: boolean; webContentsId?: number } = {},
  ): Promise<InstalledPlugin> {
    const adminCaller: PluginAdminCaller = options.adminCaller ?? 'trusted-ui';
    const { realDir, pkg } = await this.#installer.preflightDevLink(rawDir);
    const initialDigest = await hashPluginDir(realDir);
    const fp = await this.#installer.captureFingerprint(pkg.id, initialDigest);
    const skipNativeDialogApproval =
      adminCaller === 'trusted-ui' &&
      options.fromNativeDialog === true &&
      !this.hasUnofficialAppMounted(options.webContentsId);

    await this.#approvalGate.request({
      adminCaller,
      actionKind: 'devLink',
      policy: fp.policy,
      pluginId: pkg.id,
      pluginName: pkg.name,
      runtime: pkg.runtime,
      hasApp: Boolean(pkg.app),
      preparedDigest: initialDigest,
      devLinkPath: realDir,
      source: `path:${realDir}`,
      permissions: pkg.permissions,
      skipNativeDialogApproval,
      canonicalArgs: { path: realDir },
      signal: options.signal,
      deadlineAt: options.deadlineAt,
    });

    const sortPerms = (list: readonly string[]) => [...new Set(list)].sort().join('\0');

    return this.#lock.withPluginLock(pkg.id, async () => {
      if (adminCaller === 'agent-rpc') await this.#assertFingerprintFresh(pkg.id, fp);
      // 再次预检并核验目录内容摘要防审批期间目录掉包/提权 TOCTOU
      const rechecked = await this.#installer.preflightDevLink(realDir);
      const recheckedDigest = await hashPluginDir(rechecked.realDir);
      if (
        rechecked.pkg.id !== pkg.id ||
        rechecked.pkg.runtime !== pkg.runtime ||
        Boolean(rechecked.pkg.app) !== Boolean(pkg.app) ||
        sortPerms(rechecked.pkg.permissions) !== sortPerms(pkg.permissions) ||
        recheckedDigest !== initialDigest
      ) {
        throw Object.assign(
          new Error('PLUGIN_APPROVAL_STALE: 审批期间开发目录内容或清单已发生变化，请重新发起 devLink'),
          {
            code: 'PLUGIN_APPROVAL_STALE',
          },
        );
      }
      await this.#lifecycle.disable(pkg.id, 'reload', { skipProxyRestore: true }).catch(() => undefined);
      await this.#installer.recordDevLink(
        rechecked.realDir,
        rechecked.pkg,
        adminCaller === 'agent-rpc' ? 'agent' : 'human',
      );
      this.#devRevs.set(pkg.id, this.#devWatcher.nextDevRev());
      await this.#devWatcher.watch(pkg.id, rechecked.realDir, {
        appEntry: rechecked.pkg.app,
        backendEntries: [rechecked.pkg.server, rechecked.pkg.host].filter((v): v is string => Boolean(v)),
        styles: rechecked.pkg.styles,
      });
      await this.#lifecycle.enable(pkg.id, adminCaller === 'agent-rpc' ? 'agent' : 'human');
      return this.#installer.one(pkg.id);
    });
  }

  /** PC3：解除开发目录关联（绝不删除开发者目录）。 */
  async devUnlink(id: string, options: PluginAdminOptions = {}): Promise<PluginDevUnlinkResult> {
    const adminCaller: PluginAdminCaller = options.adminCaller ?? 'trusted-ui';
    return this.#lock.withPluginLock(id, () =>
      this.#installer.devUnlink(id, adminCaller === 'agent-rpc' ? 'agent' : 'human'),
    );
  }

  async setSetting(id: string, key: string, value: string, options: PluginAdminOptions = {}): Promise<InstalledPlugin> {
    const adminCaller: PluginAdminCaller = options.adminCaller ?? 'trusted-ui';
    const pkg = await this.#installer.readPackage(id);
    const desc = pkg.contributes.settings.find((item) => item.key === key);
    const fp = await this.#installer.captureFingerprint(id);
    await this.#approvalGate.request({
      adminCaller,
      actionKind: 'config.set',
      policy: fp.policy,
      pluginId: id,
      pluginName: pkg.name,
      runtime: pkg.runtime,
      hasApp: Boolean(pkg.app),
      settingKey: key,
      settingLabel: desc?.label ?? key,
      settingValuePreview: desc?.type === 'secret' ? '[REDACTED]' : String(value).slice(0, 120),
      canonicalArgs: { id, key, value: desc?.type === 'secret' ? '[REDACTED]' : value },
      signal: options.signal,
      deadlineAt: options.deadlineAt,
    });
    return this.#lock.withPluginLock(id, async () => {
      if (adminCaller === 'agent-rpc') await this.#assertFingerprintFresh(id, fp);
      return this.#installer.setSetting(id, key, value);
    });
  }

  async settingDescriptors(id: string): Promise<PluginSettingDescriptor[]> {
    return this.#installer.settingDescriptors(id);
  }

  async setSkillExposed(id: string, exposed: boolean, options: PluginAdminOptions = {}): Promise<InstalledPlugin> {
    const adminCaller: PluginAdminCaller = options.adminCaller ?? 'trusted-ui';
    const pkg = await this.#installer.readPackage(id);
    const fp = await this.#installer.captureFingerprint(id);
    await this.#approvalGate.request({
      adminCaller,
      actionKind: 'setSkillExposed',
      policy: fp.policy,
      pluginId: id,
      pluginName: pkg.name,
      runtime: pkg.runtime,
      hasApp: Boolean(pkg.app),
      canonicalArgs: { id, exposed: Boolean(exposed) },
      signal: options.signal,
      deadlineAt: options.deadlineAt,
    });
    return this.#lock.withPluginLock(id, async () => {
      if (adminCaller === 'agent-rpc') await this.#assertFingerprintFresh(id, fp);
      return this.#installer.setSkillExposed(id, exposed);
    });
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
    options: {
      environmentId?: string;
      input?: unknown;
      leaseId?: string;
      caller?: PluginRpcCaller;
      signal?: AbortSignal;
    },
  ): Promise<RunResult> {
    return this.#invoker.run(id, command, options);
  }

  async rpc(
    id: string,
    method: string,
    input: unknown,
    options: { leaseId?: string; environmentId?: string; caller?: PluginRpcCaller; signal?: AbortSignal } = {},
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

  externalPidsOf(id: string): number[] {
    return this.#lifecycle.externalPidsOf(id);
  }

  crashOf(id: string): CrashRecord | undefined {
    return this.#lifecycle.crashOf(id);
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
