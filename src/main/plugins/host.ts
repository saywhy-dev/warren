/**
 * 插件宿主门面：组合互斥锁、审批门、秘密加密、能力令牌、安装器、生命周期、调用调度与只读事件总线。
 *
 * 外部调用方（`main.ts`、`rpc-dispatch.ts`、测试）只依赖本门面。
 */
import { mkdir } from 'node:fs/promises';
import type { DatabaseSync } from 'node:sqlite';
import type { EnvironmentManager } from '../environments';
import type { Store } from '../store';
import { PluginApprovalGate, isSameFingerprint, type ApprovalFingerprint } from './approval-gate.ts';
import { DevLinkRuntime } from './dev-link-runtime.ts';
import { PluginEventBus } from './event-bus.ts';
import { PluginInstaller, hashPluginDir } from './installer.ts';
import { PluginInvoker, type RunResult } from './invoker.ts';
import { PluginLifecycle, type CrashRecord } from './lifecycle.ts';
import { PluginLockManager } from './lock.ts';
import type { NetGuardOptions, RawTransportRequest, RawTransportResponse } from './net-guard.ts';
import { loadOfficialCatalog, previewOfficialPlugin } from './official-catalog.ts';
import { PluginCapabilityTokenLedger } from './plugin-capability-tokens.ts';
import { detectGitTagMove, previewPluginSource } from './plugin-preview.ts';
import { evaluatePluginCompatibility } from './compat.ts';
import { readRawPluginPackageAt } from './installer-fs.ts';
import { restoreProxiesForPlugin, type PluginProxyCleanupReason } from './plugin-proxy-cleanup.ts';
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
  PluginSourcePreview,
  PluginStatus,
  PluginTrustTier,
  PluginUninstallResult,
} from '../../shared/types.ts';

export type { InstalledPlugin, RunResult };

export interface PluginAdminOptions {
  adminCaller?: PluginAdminCaller;
  signal?: AbortSignal;
  deadlineAt?: number;
  connectionKey?: string;
}

export interface PluginHostOptions {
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
  safeMode?: boolean;
  upgradeHealthWindowMs?: number;
  crashWindowMs?: number;
  crashThreshold?: number;
}

export class PluginHost {
  #root: string;
  #db: DatabaseSync;
  #manager: EnvironmentManager;
  #appVersion: string;
  #safeMode: boolean;
  #officialCatalogDir?: string;
  #restoreProxiesOverride?: (id: string) => Promise<string[]>;
  #state: PluginState = { enabled: [], granted: {}, revoked: {}, installs: {} };
  #lock = new PluginLockManager();
  #approvalGate: PluginApprovalGate;
  #devLinks: DevLinkRuntime;
  #capabilityTokens = new PluginCapabilityTokenLedger();
  #onChange: () => void = () => {};
  #cipher: SecretCipher;
  #secretCache: SharedSecretCache = new Map();
  #eventBus: PluginEventBus;
  #lifecycle: PluginLifecycle;
  #installer: PluginInstaller;
  #invoker: PluginInvoker;
  #updates = new Map<string, PluginUpdateCandidate>();
  #checking?: Promise<void>;

  constructor(options: PluginHostOptions) {
    this.#root = options.root;
    this.#db = options.db;
    this.#manager = options.manager;
    this.#appVersion = options.appVersion ?? '0.1.0';
    this.#safeMode = options.safeMode === true;
    this.#officialCatalogDir = options.officialCatalogDir;
    this.#restoreProxiesOverride = options.restoreProxiesForPlugin;
    this.#cipher = options.secretCipher ?? createUnavailableCipher();
    this.#approvalGate = options.approvalGate ?? new PluginApprovalGate();
    const onSignal = options.onSignal ?? (() => {});
    const onChangeRaw = options.onChange ?? (() => {});
    const onChange = () => {
      this.#capabilityTokens.pruneRevoked(this.#state, (id) => this.revOf(id));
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

    this.#devLinks = new DevLinkRuntime({
      getState,
      readPackage: (id) => this.#installer.readPackage(id),
      preflightDevLink: (rawDir) => this.#installer.preflightDevLink(rawDir),
      recordDevLink: (realDir, pkg, actor) => this.#installer.recordDevLink(realDir, pkg, actor),
      invalidateMetadataCache: (id) => this.#installer.invalidateMetadataCache(id),
      withPluginLock: (id, fn) => this.#lock.withPluginLock(id, fn),
      runDetached: (fn) => this.#lock.runDetached(fn),
      reloadLocked: (id) => this.#lifecycle.reload(id),
      disableLocked: (id, reason, opts) => this.#lifecycle.disable(id, reason, opts),
      enableLocked: (id, actor) => this.#lifecycle.enable(id, actor),
      setStatus: (id, status) => this.#lifecycle.setStatus(id, status),
      log: (id, level, message) => this.#invoker.log(id, level, message),
      onChange,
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
      restoreProxiesForPlugin: (id, reason) => this.#restoreProxies(id, reason ?? 'disable'),
      runLocked: (id, fn) => this.#lock.withPluginLock(id, fn),
      runDetached: (fn) => this.#lock.runDetached(fn),
      clearCrashState: (id) => this.#lifecycle.clearCrashState(id),
      upgradeHealthWindowMs: options.upgradeHealthWindowMs,
      trustTierOf: (id) => this.trustTierOf(id),
      autoDisabledReasonOf: (id) => this.#lifecycle.autoDisabledReasonOf(id),
      getState,
      saveState,
      statusOf: (id) => this.#lifecycle.statusOf(id),
      setStatus: (id, status) => this.#lifecycle.setStatus(id, status),
      deleteStatus: (id) => this.#lifecycle.deleteStatus(id),
      disable: (id, reason, opts) => this.#lifecycle.disable(id, reason, opts),
      activate: (pkg) => this.#lifecycle.activate(pkg),
      reload: (id) => this.#lifecycle.reload(id),
      pushSettings: (id, pkg, settings) => this.#lifecycle.pushSettings(id, pkg, settings),
      unsubscribePluginEvents: (id) => this.#eventBus.unsubscribePlugin(id),
      crashOf: (id) => this.#lifecycle.crashOf(id),
      devRevOf: (id) => this.#devLinks.devRevOf(id),
      unwatchDev: (id) => this.#devLinks.unwatch(id, { clearRev: true }),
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
      restoreProxiesForPlugin: (id, reason) => this.#restoreProxies(id, reason ?? 'disable'),
      appVersion: this.#appVersion,
      crashWindowMs: options.crashWindowMs,
      crashThreshold: options.crashThreshold,
      readProcessTable: options.readProcessTable,
      approvalGate: this.#approvalGate,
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

  #restoreProxies(id: string, reason: PluginProxyCleanupReason): Promise<string[]> {
    return restoreProxiesForPlugin(
      id,
      {
        override: this.#restoreProxiesOverride,
        manager: this.#manager as { revertPluginManagedConfigs?: (pluginId: string) => Promise<string[]> },
      },
      reason,
    );
  }

  get approvalGate(): PluginApprovalGate {
    return this.#approvalGate;
  }

  /** 在 `app.whenReady()` 后注入系统 `safeStorage` 并一次性迁移存量明文 secret（H4）。 */
  setSecretCipher(
    cipher: SecretCipher,
    options: { migrate?: boolean } = {},
  ): { migrated: number; skippedUnavailable: boolean } {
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
    const devRev = this.#devLinks.devRevOf(id);
    if (devRev) return devRev;
    const install = this.#state.installs[id];
    return install?.digest || install?.version || '';
  }

  /** 由后端权威判定插件信任层级（仅验签通过的 official:<id> 为 'official'，devLink 为 'dev'，其余一律 'third-party'）。 */
  trustTierOf(id: string): PluginTrustTier {
    const install = this.#state.installs[id];
    if (install?.devLinkPath) return 'dev';
    if (this.#capabilityTokens.isVerifiedOfficial(id, install?.digest ?? '', this.#state)) return 'official';
    return 'third-party';
  }

  /** 是否处于安全模式（跳过激活与前端能力令牌签发，绝不修改 SQLite `plugins.enabled`）。 */
  isSafeMode(): boolean {
    return this.#safeMode;
  }

  /** 等待升级后 3s 健康观察窗完成（供自动化单测验证双回滚）。 */
  waitUpgradeHealth(id: string): Promise<'healthy' | 'rolled-back'> | undefined {
    return this.#installer.waitUpgradeHealth(id);
  }

  /** 零副作用预览任意插件安装源（在 `withPluginLock` 锁外解包提取元数据，结束后清理临时目录）。 */
  async previewSource(source: string): Promise<PluginSourcePreview> {
    return previewPluginSource(source, {
      root: this.#root,
      appVersion: this.#appVersion,
      officialCatalogDir: this.#officialCatalogDir,
      getState: () => this.#state,
    });
  }

  /** 为指定渲染进程 `webContentsId` 签发每插件能力令牌（仅 `plugin:list` IPC 调用，RPC 不发）。 */
  issueCapabilityTokens(webContentsId: number, plugins: InstalledPlugin[]): InstalledPlugin[] {
    return this.#capabilityTokens.issueCapabilityTokens(webContentsId, plugins, this.#state, (id) => this.revOf(id), {
      safeMode: this.#safeMode,
    });
  }

  /** 凭 `(sender.id, capabilityToken)` 反查真实插件 ID，并就地核验当前生效 `rev`（H1）。 */
  resolveCapabilityToken(webContentsId: number, token: string): { pluginId: string; rev: string } | null {
    return this.#capabilityTokens.resolveCapabilityToken(webContentsId, token, this.#state, (id) => this.revOf(id));
  }

  revokeCapabilityTokensForWebContents(webContentsId: number): void {
    this.#capabilityTokens.revokeForWebContents(webContentsId);
  }

  /**
   * 判定目标窗口（或全局）当前是否挂载（或曾在本 Realm 生命周期内挂载）非官方前端 `app` 插件（H1）。
   * 仅当同时满足：① ID 在官方集合 ② 安装源确为 `official:<id>` ③ 记录的 `officialSha256` 匹配随包目录
   * ④ 当前令牌 `rev === install.digest` 时，才视为可信官方前端，严防本地 `path:` 自报官方 ID 或自调 `disable` 洗白。
   */
  hasUnofficialAppMounted(webContentsId?: number): boolean {
    return this.#capabilityTokens.hasUnofficialAppMounted(this.#state, webContentsId);
  }

  async #assertFingerprintFresh(id: string, expected: ApprovalFingerprint): Promise<void> {
    const actual = await this.#installer.captureFingerprint(id, expected.preparedDigest);
    if (!isSameFingerprint(expected, actual)) {
      throw Object.assign(new Error(`PLUGIN_APPROVAL_STALE: 插件 ${id} 状态在审批期间已发生变化，请重新发起操作`), {
        code: 'PLUGIN_APPROVAL_STALE',
      });
    }
  }

  /** 统一审批请求基础字段，避免多处管理入口重复拼接。 */
  #approvalBase(
    actionKind: Parameters<PluginApprovalGate['request']>[0]['actionKind'],
    id: string,
    pkg: { name: string; runtime?: 'sandbox' | 'host'; app?: string } | null | undefined,
    fp: ApprovalFingerprint,
    adminCaller: PluginAdminCaller,
    options: PluginAdminOptions,
    extra: Partial<Parameters<PluginApprovalGate['request']>[0]> = {},
  ): Parameters<PluginApprovalGate['request']>[0] {
    return {
      adminCaller,
      actionKind,
      policy: fp.policy,
      accessMode: fp.accessMode,
      fullAccessOptions: fp.fullAccessOptions,
      pluginId: id,
      pluginName: pkg?.name ?? id,
      runtime: pkg?.runtime,
      hasApp: Boolean(pkg?.app),
      revoked: [...fp.revoked],
      signal: options.signal,
      deadlineAt: options.deadlineAt,
      ...extra,
    };
  }

  /** 统一锁外审批 + 锁内指纹复验编排（严守 B3/H2：弹窗永远在 `withPluginLock` 之外）。 */
  async #runApprovedAction<T>(
    id: string,
    options: PluginAdminOptions,
    buildRequest: (
      adminCaller: PluginAdminCaller,
      fp: ApprovalFingerprint,
    ) => Parameters<PluginApprovalGate['request']>[0],
    action: (adminCaller: PluginAdminCaller, fp: ApprovalFingerprint) => Promise<T>,
    preparedDigest?: string,
  ): Promise<T> {
    const adminCaller: PluginAdminCaller = options.adminCaller ?? 'trusted-ui';
    const fp = await this.#installer.captureFingerprint(id, preparedDigest);
    await this.#approvalGate.request(buildRequest(adminCaller, fp));
    return this.#lock.withPluginLock(id, async () => {
      if (adminCaller === 'agent-rpc') await this.#assertFingerprintFresh(id, fp);
      return action(adminCaller, fp);
    });
  }

  /** 统一 install/update 的锁外 prepare → 锁外审批 → 锁内复验原子提交管线（B2/B3/H2）。 */
  async #prepareApproveAndCommit(params: {
    actionKind: 'install' | 'update';
    source: string;
    options: PluginAdminOptions & {
      displaySource?: string;
      expectedSha256?: string;
      expectedDigest?: string;
      allowTagMove?: boolean;
      offline?: boolean;
      expectedId?: string;
      keepEnabled: boolean;
    };
    previousSource?: (id: string) => string | undefined;
  }): Promise<InstalledPlugin> {
    const { actionKind, source, options } = params;
    const adminCaller: PluginAdminCaller = options.adminCaller ?? 'trusted-ui';
    const item = await this.#installer.prepareInstall(source, {
      adminCaller,
      expectedId: options.expectedId,
      displaySource: options.displaySource,
      expectedSha256: options.expectedSha256,
      offline: options.offline,
      connectionKey: options.connectionKey,
    });
    try {
      const pkg = item.prepared.package;
      const targetId = options.expectedId ?? pkg.id;
      const fp = await this.#installer.captureFingerprint(targetId, item.preparedDigest);
      const gitTagMoved = detectGitTagMove(
        this.#state.installs[targetId],
        item.prepared.source,
        item.prepared.resolved,
      );
      const canonicalArgs =
        actionKind === 'update' ? { id: targetId, source: item.prepared.source } : { source: item.prepared.source };
      await this.#approvalGate.request(
        this.#approvalBase(actionKind, targetId, pkg, fp, adminCaller, options, {
          previousRuntime: fp.runtime,
          previousHasApp: fp.hasApp,
          installedDigest: fp.installedDigest,
          preparedDigest: item.preparedDigest,
          source: item.prepared.source,
          previousSource: params.previousSource?.(targetId),
          permissions: pkg.permissions,
          canonicalArgs,
          ...(gitTagMoved ? { gitTagMoved } : {}),
        }),
      );
      return await this.#lock.withPluginLock(targetId, () =>
        this.#installer.commitPrepared(item, fp, {
          keepEnabled: options.keepEnabled,
          expectedId: options.expectedId,
          adminCaller,
          trustedDisplaySource: options.expectedId ? options.displaySource : item.trustedDisplaySource,
          skipFingerprintCheck: adminCaller === 'trusted-ui',
          expectedDigest: options.expectedDigest,
          allowTagMove: options.allowTagMove,
        }),
      );
    } finally {
      await this.#installer.cleanupPrepared(item);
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
    await this.#capabilityTokens.refreshOfficialCatalogShas(this.#officialCatalogDir);
    await this.#devLinks.restoreOnLoad();
    if (!this.#safeMode) {
      this.#lifecycle.markStarting(this.#state.enabled.filter((id) => this.#lifecycle.statusOf(id).status !== 'error'));
    }
  }

  /** 第二阶段：后台有界并发激活全部已启用插件（安全模式下跳过，不修改 SQLite `plugins.enabled`）。 */
  async activateEnabled(options?: { concurrency?: number; notify?: boolean }): Promise<void> {
    if (this.#safeMode) {
      console.info('[plugins:host] 安全模式生效：跳过激活所有插件后台运行时（未改动 plugins.enabled）');
      return;
    }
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
        } catch (err) {
          console.warn(`[plugins:host] checkUpdate failed for ${id}:`, err);
        }
      }),
    );
    this.#updates = next;
  }

  /** 读取随包官方离线插件目录（纯只读）。 */
  async officialCatalog(): Promise<OfficialPluginCatalogItem[]> {
    return loadOfficialCatalog(this.#officialCatalogDir);
  }

  /** 零副作用预览随包官方插件元数据、SHA-256 与 API 兼容性。 */
  async previewOfficial(id: string): Promise<OfficialPluginPreview> {
    return previewOfficialPlugin(id, {
      catalogDir: this.#officialCatalogDir,
      installedVersion: this.#state.installs[id]?.version,
    });
  }

  /** 通过标准安装器离线安装随包官方插件（默认 disabled，须显式授权启用）。 */
  async installOfficial(id: string, options: PluginAdminOptions = {}): Promise<InstalledPlugin> {
    return this.install(`official:${id}`, options);
  }

  /** 安装一个 official / path / npm / git 包（锁外 prepare + 锁外审批 + 锁内复验原子提交）。 */
  async install(
    source: string,
    options: PluginAdminOptions & {
      displaySource?: string;
      expectedSha256?: string;
      expectedDigest?: string;
      allowTagMove?: boolean;
      offline?: boolean;
    } = {},
  ): Promise<InstalledPlugin> {
    const adminCaller: PluginAdminCaller = options.adminCaller ?? 'trusted-ui';
    if (adminCaller === 'agent-rpc' && options.displaySource !== undefined) {
      throw Object.assign(new Error('PLUGIN_PARAM_FORBIDDEN: agent-rpc 通道禁止传入 displaySource 参数'), {
        code: 'PLUGIN_PARAM_FORBIDDEN',
      });
    }
    return this.#prepareApproveAndCommit({
      actionKind: 'install',
      source,
      options: { ...options, keepEnabled: false },
      previousSource: (id) => this.#state.installs[id]?.source,
    });
  }

  /** 按安装时记录的来源重新解析、安装；启用中的插件失败会回滚到旧版本。 */
  async update(
    id: string,
    options: PluginAdminOptions & {
      stagedSource?: string;
      expectedSha256?: string;
      expectedDigest?: string;
      allowTagMove?: boolean;
      offline?: boolean;
    } = {},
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
    return this.#prepareApproveAndCommit({
      actionKind: 'update',
      source: options.stagedSource || install.source,
      options: {
        ...options,
        expectedId: id,
        displaySource: options.stagedSource ? install.source : undefined,
        keepEnabled: true,
      },
      previousSource: () => install.source,
    });
  }

  async uninstall(
    id: string,
    options: PluginAdminOptions & { purgeData?: boolean } = {},
  ): Promise<PluginUninstallResult> {
    const pkg = await this.#installer.readPackage(id).catch((err: unknown) => {
      console.warn(`[plugins:host] uninstall readPackage fallback for ${id}:`, err);
      return null;
    });
    return this.#runApprovedAction(
      id,
      options,
      (adminCaller, fp) =>
        this.#approvalBase('uninstall', id, pkg, fp, adminCaller, options, {
          purgeData: options.purgeData === true,
          canonicalArgs: { id, purgeData: options.purgeData === true },
        }),
      (adminCaller) => this.#installer.uninstall(id, { purgeData: options.purgeData, adminCaller }),
    );
  }

  async enable(id: string, options: PluginAdminOptions = {}): Promise<InstalledPlugin> {
    // 若磁盘上为旧 apiVersion / 不兼容 engines，先触发兼容性判定与托管代理回退，再抛出 PLUGIN_INCOMPATIBLE
    let rawPkg: unknown = null;
    try {
      rawPkg = await readRawPluginPackageAt(this.#installer.codeDirFor(id));
    } catch (readErr) {
      console.warn(
        `[plugins:enable] 预读插件 ${id} 原始清单失败，交由标准流程处理:`,
        readErr instanceof Error ? readErr.message : readErr,
      );
    }
    if (rawPkg) {
      const compat = evaluatePluginCompatibility(rawPkg, this.#appVersion);
      if (!compat.compatible) {
        this.#installer.cancelUpgradeHealth(id);
        await this.#lifecycle.disable(id, 'error', { skipProxyRestore: true }).catch((disableErr: unknown) => {
          console.warn(
            `[plugins:enable] 停用不兼容插件 ${id} 失败:`,
            disableErr instanceof Error ? disableErr.message : disableErr,
          );
        });
        await this.#restoreProxies(id, 'incompatible').catch((err: unknown) => {
          console.warn(`[plugins:enable] 回退不兼容插件 ${id} 托管配置失败:`, err);
        });
        const reason = compat.reason ?? `插件 ${id} 与当前宿主版本 ${this.#appVersion} 不兼容`;
        this.#lifecycle.setStatus(id, { status: 'incompatible', detail: reason });
        this.#onChange();
        throw Object.assign(new Error(reason), { code: 'PLUGIN_INCOMPATIBLE' });
      }
    }
    const pkg = await this.#installer.readPackage(id);
    return this.#runApprovedAction(
      id,
      options,
      (adminCaller, fp) =>
        this.#approvalBase('enable', id, pkg, fp, adminCaller, options, {
          preparedDigest: fp.installedDigest,
          permissions: pkg.permissions,
          canonicalArgs: { id },
        }),
      async (adminCaller) => {
        this.#installer.cancelUpgradeHealth(id);
        try {
          await this.#devLinks.ensureWatchingForEnable(id);
          return await this.#lifecycle.enable(id, adminCaller === 'agent-rpc' ? 'agent' : 'human');
        } catch (error) {
          this.#onChange();
          throw error;
        }
      },
      this.#state.installs[id]?.digest,
    );
  }

  async disable(id: string, reason?: PluginDisposeReason, options: PluginAdminOptions = {}): Promise<void> {
    const adminCaller: PluginAdminCaller = options.adminCaller ?? 'trusted-ui';
    if (adminCaller === 'agent-rpc') {
      const pkg = await this.#installer.readPackage(id).catch((err: unknown) => {
        console.warn(`[plugins:host] disable readPackage fallback for ${id}:`, err);
        return null;
      });
      return this.#runApprovedAction(
        id,
        options,
        (caller, fp) =>
          this.#approvalBase('disable', id, pkg, fp, caller, options, {
            canonicalArgs: { id, reason: reason ?? 'disable' },
          }),
        async () => {
          this.#installer.cancelUpgradeHealth(id);
          await this.#devLinks.unwatch(id);
          return this.#lifecycle.disable(id, reason);
        },
      );
    }
    return this.#lock.withPluginLock(id, async () => {
      this.#installer.cancelUpgradeHealth(id);
      await this.#devLinks.unwatch(id);
      return this.#lifecycle.disable(id, reason);
    });
  }

  /** 重载：候选先起，成功再替换；失败保留旧实例。 */
  async reload(id: string): Promise<InstalledPlugin> {
    return this.#lock.withPluginLock(id, () => {
      this.#installer.cancelUpgradeHealth(id);
      return this.#lifecycle.reload(id);
    });
  }

  async reconnect(id: string): Promise<InstalledPlugin> {
    return this.#lock.withPluginLock(id, () => {
      this.#installer.cancelUpgradeHealth(id);
      return this.#lifecycle.reconnect(id);
    });
  }

  async dispose(): Promise<void> {
    this.#installer.cancelAllUpgradeHealth();
    await this.#devLinks.closeAll();
    return this.#lifecycle.dispose();
  }

  /** 用户批准 confirm 级权限（同时移出 `revoked`）。 */
  async grant(id: string, permissions: Permission[], options: PluginAdminOptions = {}): Promise<InstalledPlugin> {
    const pkg = await this.#installer.readPackage(id);
    return this.#runApprovedAction(
      id,
      options,
      (adminCaller, fp) =>
        this.#approvalBase('grant', id, pkg, fp, adminCaller, options, {
          permissions: [...permissions],
          canonicalArgs: { id, permissions: [...permissions].sort() },
        }),
      () => this.#installer.grant(id, permissions),
    );
  }

  /** PC2：显式撤销 confirm 层权限（写入 `revoked`，压过 `pluginPolicy='auto'`）。 */
  async revoke(id: string, permissions: Permission[], options: PluginAdminOptions = {}): Promise<InstalledPlugin> {
    const pkg = await this.#installer.readPackage(id);
    return this.#runApprovedAction(
      id,
      options,
      (adminCaller, fp) =>
        this.#approvalBase('revoke', id, pkg, fp, adminCaller, options, {
          permissions: [...permissions],
          canonicalArgs: { id, permissions: [...permissions].sort() },
        }),
      (adminCaller) => this.#installer.revoke(id, permissions, adminCaller === 'agent-rpc' ? 'agent' : 'human'),
    );
  }

  /** PC3：关联本地开发目录（无条件红色持久代码执行审批，仅原生选目录且无非官方污点时可免重弹）。 */
  async devLink(
    rawDir: string,
    options: PluginAdminOptions & { fromNativeDialog?: boolean; webContentsId?: number } = {},
  ): Promise<InstalledPlugin> {
    const adminCaller: PluginAdminCaller = options.adminCaller ?? 'trusted-ui';
    const { realDir, pkg } = await this.#installer.preflightDevLink(rawDir);
    const initialDigest = await hashPluginDir(realDir);
    const skipNativeDialogApproval =
      adminCaller === 'trusted-ui' &&
      options.fromNativeDialog === true &&
      !this.hasUnofficialAppMounted(options.webContentsId);

    return this.#runApprovedAction(
      pkg.id,
      options,
      (caller, fp) =>
        this.#approvalBase('devLink', pkg.id, pkg, fp, caller, options, {
          preparedDigest: initialDigest,
          devLinkPath: realDir,
          source: `path:${realDir}`,
          permissions: pkg.permissions,
          skipNativeDialogApproval,
          canonicalArgs: { path: realDir },
        }),
      async (caller) => {
        this.#installer.cancelUpgradeHealth(pkg.id);
        const actor = caller === 'agent-rpc' ? 'agent' : 'human';
        await this.#devLinks.verifyAndActivateLink(realDir, pkg, initialDigest, actor);
        return this.#installer.one(pkg.id);
      },
      initialDigest,
    );
  }

  /** PC3：解除开发目录关联（绝不删除开发者目录）；经 `agent-rpc` 调用时与 `disable` 对齐过审批门。 */
  async devUnlink(id: string, options: PluginAdminOptions = {}): Promise<PluginDevUnlinkResult> {
    const adminCaller: PluginAdminCaller = options.adminCaller ?? 'trusted-ui';
    if (adminCaller === 'agent-rpc') {
      const pkg = await this.#installer.readPackage(id).catch((err: unknown) => {
        console.warn(`[plugins:host] devUnlink readPackage fallback for ${id}:`, err);
        return null;
      });
      return this.#runApprovedAction(
        id,
        options,
        (caller, fp) =>
          this.#approvalBase('disable', id, pkg, fp, caller, options, {
            canonicalArgs: { id, action: 'devUnlink' },
          }),
        () => this.#installer.devUnlink(id, 'agent'),
      );
    }
    return this.#lock.withPluginLock(id, () => this.#installer.devUnlink(id, 'human'));
  }

  async setSetting(id: string, key: string, value: string, options: PluginAdminOptions = {}): Promise<InstalledPlugin> {
    const pkg = await this.#installer.readPackage(id);
    const desc = pkg.contributes.settings.find((item) => item.key === key);
    const maskedValue = desc?.type === 'secret' ? '[REDACTED]' : String(value).slice(0, 120);
    return this.#runApprovedAction(
      id,
      options,
      (adminCaller, fp) =>
        this.#approvalBase('config.set', id, pkg, fp, adminCaller, options, {
          settingKey: key,
          settingLabel: desc?.label ?? key,
          settingValuePreview: maskedValue,
          canonicalArgs: { id, key, value: desc?.type === 'secret' ? '[REDACTED]' : value },
        }),
      () => this.#installer.setSetting(id, key, value),
    );
  }

  async settingDescriptors(id: string): Promise<PluginSettingDescriptor[]> {
    return this.#installer.settingDescriptors(id);
  }

  async setSkillExposed(id: string, exposed: boolean, options: PluginAdminOptions = {}): Promise<InstalledPlugin> {
    const pkg = await this.#installer.readPackage(id);
    return this.#runApprovedAction(
      id,
      options,
      (adminCaller, fp) =>
        this.#approvalBase('setSkillExposed', id, pkg, fp, adminCaller, options, {
          canonicalArgs: { id, exposed: Boolean(exposed) },
        }),
      () => this.#installer.setSkillExposed(id, exposed),
    );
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
