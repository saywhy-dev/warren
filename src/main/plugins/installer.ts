/**
 * 插件包安装、更新、卸载、目录摘要（含 `node_modules` 内容哈希缓存）与权限/设置配置门面。
 */
import { stat } from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { Store } from '../store';
import type { ApprovalFingerprint } from './approval-gate.ts';
import { needsUserConfirmation, type PluginPackage } from './package.ts';
import { tierOf, type Permission } from '../../shared/permissions.ts';
import { pluginAutoApproves } from '../domain/approval.ts';
import type { PluginState } from './registry.ts';
import { createUnavailableCipher, type SecretCipher } from './secret-cipher.ts';
import { PluginSettings, type SharedSecretCache } from './settings.ts';
import { cleanupPreparedPlugin } from './source.ts';
import { loadPluginSkillEntry, type PluginSkillEntry } from '../skills/composer.ts';
import type {
  InstalledPlugin,
  PluginAdminCaller,
  PluginDevUnlinkResult,
  PluginDisposeReason,
  PluginSettingDescriptor,
  PluginSkillDocument,
  PluginStatus,
  PluginTrustTier,
  PluginUninstallResult,
} from '../../shared/types.ts';
import {
  assertInsideManagedRoot,
  assertPluginStylesExist,
  assertValidPluginId,
  hashPluginDir,
  isRuntimeFile,
  listPluginIds,
  pluginError,
  readPluginPackageAt,
  readRawPluginPackageAt,
  RUNTIME_FILES,
  uninstallPlugin,
} from './installer-fs.ts';
import { buildIncompatiblePluginStub, evaluatePluginCompatibility } from './compat.ts';
import type { PluginProxyCleanupReason } from './plugin-proxy-cleanup.ts';
import {
  buildOfflineDevStub,
  devUnlink as unlinkDevPlugin,
  preflightDevLink as preflightDevDir,
  recordDevLink as recordDevDir,
  type DevLinkDeps,
} from './installer-devlink.ts';
import {
  AgentPrepareLimiter,
  capturePluginFingerprint,
  commitPreparedInstall,
  preparePluginInstall,
  type CommitDeps,
  type CommitPreparedOptions,
  type PreparedInstall,
  type PrepareInstallOptions,
} from './installer-commit.ts';

export {
  assertInsideManagedRoot,
  assertPluginStylesExist,
  assertValidPluginId,
  hashPluginDir,
  isRuntimeFile,
  pluginError,
  RUNTIME_FILES,
};
export type { CommitPreparedOptions, PreparedInstall, PrepareInstallOptions };

export interface InstallerDeps {
  root: string;
  store: Store;
  db: DatabaseSync;
  appVersion: string;
  officialCatalogDir?: string;
  getCipher?: () => SecretCipher;
  secretCache?: SharedSecretCache;
  restoreProxiesForPlugin?: (id: string, reason?: PluginProxyCleanupReason) => Promise<string[]>;
  runLocked?: <T>(id: string, fn: () => Promise<T>) => Promise<T>;
  runDetached?: <T>(fn: () => T) => T;
  clearCrashState?: (id: string) => void;
  upgradeHealthWindowMs?: number;
  trustTierOf?: (id: string) => PluginTrustTier;
  autoDisabledReasonOf?: (id: string) => string | undefined;
  getState: () => PluginState;
  saveState: () => Promise<void>;
  statusOf: (id: string) => { status: PluginStatus; detail?: string };
  setStatus: (id: string, status: { status: PluginStatus; detail?: string }) => void;
  deleteStatus: (id: string) => void;
  /** 必须注入无锁内部实现（严禁回调 PluginHost 公开门面，B3） */
  disable: (id: string, reason?: PluginDisposeReason, options?: { skipProxyRestore?: boolean }) => Promise<void>;
  activate: (pkg: PluginPackage) => Promise<void>;
  reload: (id: string) => Promise<InstalledPlugin>;
  /** PC2：热推送设置给活跃 worker（返回 true 表示已推送免重启，false 表示无活跃 worker 需走 reload）。 */
  pushSettings?: (id: string, pkg: PluginPackage, settings: PluginSettings) => boolean;
  /** PC2：撤回 `events.subscribe` 时即时清空事件总线订阅。 */
  unsubscribePluginEvents?: (id: string) => void;
  /** PC2：查询最近一次崩溃记录供 UI 展示。 */
  crashOf?: (id: string) => { count: number; lastAt: number; reason: 'timeout' | 'exit'; message: string } | undefined;
  /** PC3：查询内存开发版本号 `dev-<seq>`。 */
  devRevOf?: (id: string) => string | undefined;
  /** PC3：清理开发版本号并解除文件监听。 */
  unwatchDev?: (id: string) => Promise<void>;
  onChange: () => void;
}

export class PluginInstaller {
  #deps: InstallerDeps;
  #skillCache = new Map<string, PluginSkillEntry>();
  #packageCache = new Map<string, { pkg: PluginPackage; dir: string; installedAt: string }>();
  #dirEntriesCache?: string[];
  #limiter = new AgentPrepareLimiter();
  #healthWatches = new Map<string, { promise: Promise<'healthy' | 'rolled-back'>; cancel: () => void }>();

  constructor(deps: InstallerDeps) {
    this.#deps = deps;
  }

  waitUpgradeHealth(id: string): Promise<'healthy' | 'rolled-back'> | undefined {
    return this.#healthWatches.get(id)?.promise;
  }

  cancelUpgradeHealth(id: string): void {
    const watch = this.#healthWatches.get(id);
    if (!watch) return;
    this.#healthWatches.delete(id);
    watch.cancel();
  }

  cancelAllUpgradeHealth(): void {
    for (const watch of this.#healthWatches.values()) {
      watch.cancel();
    }
    this.#healthWatches.clear();
  }

  #commitDeps(): CommitDeps {
    return {
      root: this.#deps.root,
      store: this.#deps.store,
      appVersion: this.#deps.appVersion,
      officialCatalogDir: this.#deps.officialCatalogDir,
      restoreProxiesForPlugin: this.#deps.restoreProxiesForPlugin,
      runLocked: this.#deps.runLocked,
      runDetached: this.#deps.runDetached,
      clearCrashState: this.#deps.clearCrashState,
      upgradeHealthWindowMs: this.#deps.upgradeHealthWindowMs,
      onHealthWatchCreated: (id, watch) => {
        this.cancelUpgradeHealth(id);
        this.#healthWatches.set(id, watch);
        void watch.promise.finally(() => {
          if (this.#healthWatches.get(id) === watch) this.#healthWatches.delete(id);
        });
      },
      getState: this.#deps.getState,
      saveState: this.#deps.saveState,
      managedDirFor: (id) => this.managedDirFor(id),
      codeDirFor: (id) => this.codeDirFor(id),
      readPackage: (id) => this.readPackage(id),
      statusOf: this.#deps.statusOf,
      setStatus: this.#deps.setStatus,
      disable: this.#deps.disable,
      activate: this.#deps.activate,
      invalidateMetadataCache: (id) => this.invalidateMetadataCache(id),
      onChange: this.#deps.onChange,
      one: (id) => this.one(id),
    };
  }

  #devLinkDeps(): DevLinkDeps {
    return {
      root: this.#deps.root,
      appVersion: this.#deps.appVersion,
      store: this.#deps.store,
      getState: this.#deps.getState,
      saveState: this.#deps.saveState,
      managedDirFor: (id) => this.managedDirFor(id),
      deleteStatus: this.#deps.deleteStatus,
      disable: this.#deps.disable,
      unwatchDev: this.#deps.unwatchDev,
      invalidateMetadataCache: (id) => this.invalidateMetadataCache(id),
      onChange: this.#deps.onChange,
      one: (id) => this.one(id),
    };
  }

  invalidateMetadataCache(id?: string): void {
    this.#dirEntriesCache = undefined;
    if (!id) {
      this.#packageCache.clear();
      this.#skillCache.clear();
      return;
    }
    this.#packageCache.delete(id);
    this.#invalidateSkillCache(id);
  }

  #invalidateSkillCache(id?: string): void {
    if (!id) {
      this.#skillCache.clear();
      return;
    }
    const prefix = `${id}\0`;
    for (const key of this.#skillCache.keys()) {
      if (key.startsWith(prefix)) this.#skillCache.delete(key);
    }
  }

  async #loadSkillEntryCached(
    dir: string,
    pkg: PluginPackage,
    options: { enabled: boolean; digest: string; skillExposed: boolean },
  ): Promise<PluginSkillEntry> {
    if (!options.digest) return loadPluginSkillEntry(dir, pkg, options);
    const key = `${pkg.id}\0${options.digest}\0${options.enabled ? 1 : 0}\0${options.skillExposed ? 1 : 0}`;
    const cached = this.#skillCache.get(key);
    if (cached) return cached;
    const entry = await loadPluginSkillEntry(dir, pkg, options);
    this.#skillCache.set(key, entry);
    return entry;
  }

  /** 受管安装目录（固定 `<coreDir>/plugins/<id>`）：一切 `rm / rename / backup` 仅准触碰这里！ */
  managedDirFor(id: string): string {
    assertValidPluginId(id);
    return assertInsideManagedRoot(path.join(this.#deps.root, id), this.#deps.root);
  }

  /** 只读代码目录：若插件处于 `devLinkPath` 开发关联态则指向开发者本地目录，否则回退 `managedDirFor(id)`。 */
  codeDirFor(id: string): string {
    const devLinkPath = this.#deps.getState().installs[id]?.devLinkPath;
    if (devLinkPath) return devLinkPath;
    return this.managedDirFor(id);
  }

  async readPackage(id: string): Promise<PluginPackage> {
    return readPluginPackageAt(this.codeDirFor(id));
  }

  async settingsFor(id: string, pkg?: PluginPackage): Promise<PluginSettings> {
    const settings = new PluginSettings({
      pluginId: id,
      db: this.#deps.db,
      cipher: this.#deps.getCipher ? this.#deps.getCipher() : createUnavailableCipher(),
      secretCache: this.#deps.secretCache,
    });
    await settings.load();
    if (pkg) await settings.seedDefaults(pkg.contributes.settings);
    return settings;
  }

  async #loadSkillFor(
    id: string,
    pkg: PluginPackage,
    dir: string,
  ): Promise<{ entry: PluginSkillEntry; skillExposed: boolean }> {
    const state = this.#deps.getState();
    const enabled = state.enabled.includes(id);
    const skillExposed = state.skillExposed?.[id] !== false;
    const digest = this.#deps.devRevOf?.(id) || state.installs[id]?.digest || '';
    const entry = await this.#loadSkillEntryCached(dir, pkg, { enabled, digest, skillExposed });
    return { entry, skillExposed };
  }

  #skillMetadata(entry: PluginSkillEntry, skillExposed: boolean) {
    return {
      ...(entry.entry ? { entry: entry.entry } : {}),
      summary: entry.summary,
      triggers: entry.triggers,
      references: entry.references.map((item) => item.relativePath),
      hasExplicitSkill: entry.hasExplicitSkill,
      exposed: skillExposed,
      bytes: entry.bytes,
      sha256: entry.skillSha,
    };
  }

  async decorate(pkg: PluginPackage, dir: string): Promise<InstalledPlugin> {
    const state = this.#deps.getState();
    const install = state.installs[pkg.id];
    const installedAt = install?.installedAt ?? (await stat(dir)).mtime.toISOString();
    const granted = [...(state.granted[pkg.id] ?? [])];
    const revoked = [...(state.revoked?.[pkg.id] ?? [])];
    const settings = await this.settingsFor(pkg.id, pkg);
    const status = this.#deps.statusOf(pkg.id);
    const devRev = this.#deps.devRevOf?.(pkg.id);
    const crashed = this.#deps.crashOf?.(pkg.id);
    const autoDisabledReason = this.#deps.autoDisabledReasonOf?.(pkg.id);
    const trustTier: PluginTrustTier =
      this.#deps.trustTierOf?.(pkg.id) ??
      (install?.devLinkPath ? 'dev' : install?.officialSha256 ? 'official' : 'third-party');
    const { entry: skillEntry, skillExposed } = await this.#loadSkillFor(pkg.id, pkg, dir);
    return {
      id: pkg.id,
      packageName: pkg.packageName,
      name: pkg.name,
      version: pkg.version,
      apiVersion: pkg.apiVersion,
      description: pkg.description,
      server: pkg.server,
      runtime: pkg.runtime,
      host: pkg.host,
      app: pkg.app,
      ...(pkg.styles?.length ? { styles: pkg.styles } : {}),
      icon: pkg.icon,
      permissions: pkg.permissions,
      granted,
      ...(revoked.length ? { revoked } : {}),
      // 策略 auto 或用户显式撤销（revoked）的权限不显示在「待确认」列表
      needsConfirmation: pluginAutoApproves(this.#deps.store.appSettings())
        ? []
        : needsUserConfirmation(pkg.permissions).filter((p) => !granted.includes(p) && !revoked.includes(p)),
      enabled: state.enabled.includes(pkg.id),
      skillExposed,
      skill: this.#skillMetadata(skillEntry, skillExposed),
      status: status.status,
      statusDetail: status.detail,
      ...(status.status === 'incompatible' && status.detail ? { incompatibleReason: status.detail } : {}),
      trustTier,
      ...(autoDisabledReason ? { autoDisabledReason } : {}),
      contributes: pkg.contributes,
      settings: settings.list(pkg.contributes.settings),
      dir,
      installedAt,
      digest: install?.digest ?? '',
      source: install?.source ?? '',
      resolved: install?.resolved ?? '',
      ...(install?.devLinkPath ? { devLinkPath: install.devLinkPath } : {}),
      ...(devRev ? { devRev } : {}),
      ...(crashed ? { crashed } : {}),
    };
  }

  async list(): Promise<InstalledPlugin[]> {
    const state = this.#deps.getState();
    const { entries, allIds } = await listPluginIds(this.#deps.root, state, this.#dirEntriesCache);
    this.#dirEntriesCache = entries;

    const items = await Promise.all(
      allIds.map(async (id): Promise<InstalledPlugin | null> => {
        const install = state.installs[id];
        const expectedDir = this.codeDirFor(id);
        try {
          const rawPkg = await readRawPluginPackageAt(expectedDir);
          const compat = evaluatePluginCompatibility(rawPkg, this.#deps.appVersion);
          if (!compat.compatible) {
            return buildIncompatiblePluginStub({
              id,
              rawPkg,
              dir: expectedDir,
              state,
              reason: compat.reason ?? `插件 ${id} 与当前版本不兼容`,
              trustTier: this.#deps.trustTierOf?.(id),
            });
          }
          let cached = this.#packageCache.get(id);
          if (!cached || cached.dir !== expectedDir || Boolean(install?.devLinkPath)) {
            const pkg = await this.readPackage(id);
            const installedAt = install?.installedAt ?? (await stat(expectedDir)).mtime.toISOString();
            cached = { pkg, dir: expectedDir, installedAt };
            if (!install?.devLinkPath) this.#packageCache.set(id, cached);
          }
          return await this.decorate(cached.pkg, cached.dir);
        } catch (error) {
          if (install?.devLinkPath) {
            return buildOfflineDevStub(
              id,
              install.devLinkPath,
              `开发目录不可读或清单异常: ${(error as Error).message}`,
              state,
              this.#deps.statusOf(id),
            );
          }
          // 目录存在但 pkg 坏了：跳过，不阻塞其它插件
          return null;
        }
      }),
    );
    return items.filter((item): item is InstalledPlugin => item !== null);
  }

  async one(id: string): Promise<InstalledPlugin> {
    const pkg = await this.readPackage(id);
    return this.decorate(pkg, this.codeDirFor(id));
  }

  /** 三段式安装 · 阶段一（锁外）：解包到 `.staging` 并计算内容哈希。 */
  async prepareInstall(source: string, options: PrepareInstallOptions = {}): Promise<PreparedInstall> {
    return preparePluginInstall(source, options, this.#commitDeps(), this.#limiter);
  }

  /** 采集审批前状态快照指纹，供锁内 commit 逐字段防 TOCTOU 复验（H2）。 */
  async captureFingerprint(id: string, preparedDigest?: string): Promise<ApprovalFingerprint> {
    return capturePluginFingerprint(id, preparedDigest, this.#commitDeps());
  }

  async cleanupPrepared(item: PreparedInstall | undefined): Promise<void> {
    if (!item) return;
    await cleanupPreparedPlugin(item.prepared).catch((err: unknown) => {
      console.warn('[plugins:installer] cleanupPrepared failed:', err);
    });
  }

  /** 三段式安装 · 阶段三（锁内）：逐字段复验指纹、搬入产物、校验摘要并激活。 */
  async commitPrepared(
    item: PreparedInstall,
    expectedFingerprint: ApprovalFingerprint,
    options: CommitPreparedOptions,
  ): Promise<InstalledPlugin> {
    return commitPreparedInstall(item, expectedFingerprint, options, this.#commitDeps());
  }

  /** 安装一个 official / path / npm / git 包（无审批内部便捷入口，默认 disabled）。 */
  async install(
    source: string,
    options: {
      displaySource?: string;
      expectedSha256?: string;
      offline?: boolean;
      adminCaller?: PluginAdminCaller;
      connectionKey?: string;
    } = {},
  ): Promise<InstalledPlugin> {
    const item = await this.prepareInstall(source, options);
    try {
      const fp = await this.captureFingerprint(item.prepared.package.id, item.preparedDigest);
      return await this.commitPrepared(item, fp, {
        keepEnabled: false,
        adminCaller: item.adminCaller,
        trustedDisplaySource: item.trustedDisplaySource,
        skipFingerprintCheck: true,
      });
    } finally {
      await this.cleanupPrepared(item);
    }
  }

  /** 按安装时记录的来源重新解析、安装；启用中的插件失败会回滚到旧版本。 */
  async update(
    id: string,
    options: {
      stagedSource?: string;
      expectedSha256?: string;
      offline?: boolean;
      adminCaller?: PluginAdminCaller;
      connectionKey?: string;
    } = {},
  ): Promise<InstalledPlugin> {
    const adminCaller: PluginAdminCaller = options.adminCaller ?? 'trusted-ui';
    if (adminCaller === 'agent-rpc' && options.stagedSource !== undefined) {
      pluginError('PLUGIN_PARAM_FORBIDDEN', 'agent-rpc 通道禁止传入 stagedSource 参数');
    }
    const install = this.#deps.getState().installs[id];
    if (install?.devLinkPath) {
      pluginError(
        'PLUGIN_DEV_LINK_ACTIVE',
        `插件 ${id} 正在开发目录关联态，禁止执行 plugin.update（请直接编辑源码或先 unlink）`,
      );
    }
    if (!install?.source) {
      pluginError('PLUGIN_SOURCE_MISSING', `插件 ${id} 没有可更新的安装源`);
    }
    const sourceToPrepare = options.stagedSource || install.source;
    const item = await this.prepareInstall(sourceToPrepare, {
      adminCaller,
      expectedId: id,
      displaySource: options.stagedSource ? install.source : undefined,
      expectedSha256: options.expectedSha256,
      offline: options.offline,
      connectionKey: options.connectionKey,
    });
    try {
      const fp = await this.captureFingerprint(id, item.preparedDigest);
      return await this.commitPrepared(item, fp, {
        keepEnabled: true,
        expectedId: id,
        adminCaller,
        trustedDisplaySource: options.stagedSource ? install.source : undefined,
        skipFingerprintCheck: true,
      });
    } finally {
      await this.cleanupPrepared(item);
    }
  }

  async uninstall(
    id: string,
    options: { purgeData?: boolean; adminCaller?: PluginAdminCaller } = {},
  ): Promise<PluginUninstallResult> {
    this.cancelUpgradeHealth(id);
    return uninstallPlugin(id, options, {
      root: this.#deps.root,
      db: this.#deps.db,
      store: this.#deps.store,
      getState: this.#deps.getState,
      saveState: this.#deps.saveState,
      managedDirFor: (pluginId) => this.managedDirFor(pluginId),
      readPackage: (pluginId) => this.readPackage(pluginId),
      settingsFor: (pluginId, pkg) => this.settingsFor(pluginId, pkg),
      restoreProxiesForPlugin: this.#deps.restoreProxiesForPlugin,
      disable: this.#deps.disable,
      unwatchDev: this.#deps.unwatchDev,
      deleteStatus: this.#deps.deleteStatus,
      invalidateMetadataCache: (pluginId) => this.invalidateMetadataCache(pluginId),
      onChange: this.#deps.onChange,
    });
  }

  /** 用户批准 confirm 级权限（同步从 `revoked` 移除并加入 `granted`）。 */
  async grant(id: string, permissions: Permission[]): Promise<InstalledPlugin> {
    return this.#updatePermissions(id, permissions, 'grant', 'human');
  }

  /** PC2：显式撤销 confirm 级权限（写入 `revoked` 压过 `pluginPolicy='auto'`）。 */
  async revoke(id: string, permissions: Permission[], actor: 'human' | 'agent' = 'human'): Promise<InstalledPlugin> {
    return this.#updatePermissions(id, permissions, 'revoke', actor);
  }

  async #updatePermissions(
    id: string,
    permissions: Permission[],
    mode: 'grant' | 'revoke',
    actor: 'human' | 'agent',
  ): Promise<InstalledPlugin> {
    const pkg = await this.readPackage(id);
    const declared = new Set(pkg.permissions);
    const state = this.#deps.getState();
    const granted = new Set(state.granted[id] ?? []);
    const revoked = new Set(state.revoked?.[id] ?? []);
    const revokedNow: Permission[] = [];
    for (const permission of permissions) {
      if (mode === 'grant') {
        if (!declared.has(permission) || tierOf(permission) === 'denied') {
          pluginError('PLUGIN_PERMISSION_DENIED', `插件未声明或该权限被禁止: ${permission}`);
        }
        revoked.delete(permission);
        granted.add(permission);
      } else {
        if (!declared.has(permission)) {
          pluginError('PLUGIN_PERMISSION_DENIED', `插件未声明权限: ${permission}`);
        }
        if (tierOf(permission) !== 'confirm') {
          pluginError('PLUGIN_PERMISSION_REVOKE_FORBIDDEN', `仅允许撤销 confirm 层权限: ${permission}`);
        }
        granted.delete(permission);
        revoked.add(permission);
        revokedNow.push(permission);
      }
    }
    state.granted[id] = [...granted];
    state.revoked ??= {};
    if (revoked.size) state.revoked[id] = [...revoked];
    else delete state.revoked[id];
    if (revokedNow.includes('events.subscribe')) {
      this.#deps.unsubscribePluginEvents?.(id);
    }
    await this.#deps.saveState();
    if (revokedNow.length) {
      this.#deps.store.record({
        id: crypto.randomUUID(),
        type: 'plugin.permissions.revoked',
        actor,
        message: `[${id}] 已撤销权限: ${revokedNow.join(', ')}`,
        createdAt: new Date().toISOString(),
      });
    }
    this.#deps.onChange();
    return this.one(id);
  }

  async setSetting(id: string, key: string, value: string): Promise<InstalledPlugin> {
    const pkg = await this.readPackage(id);
    const descriptor = pkg.contributes.settings.find((item) => item.key === key);
    const settings = await this.settingsFor(id, pkg);
    await settings.set(pkg.contributes.settings, key, value);
    // PC2：reloadOnChange === true 才重启 worker；默认无感 IPC 热推送（零重启）
    if (this.#deps.getState().enabled.includes(id)) {
      if (descriptor?.reloadOnChange === true) {
        return this.#deps.reload(id);
      }
      const pushed = this.#deps.pushSettings?.(id, pkg, settings) ?? false;
      if (!pushed) {
        return this.#deps.reload(id);
      }
    }
    this.#deps.onChange();
    return this.one(id);
  }

  async preflightDevLink(rawDir: string): Promise<{ realDir: string; pkg: PluginPackage }> {
    return preflightDevDir(rawDir, { managedRoot: this.#deps.root, appVersion: this.#deps.appVersion });
  }

  async recordDevLink(realDir: string, pkg: PluginPackage, actor: 'human' | 'agent' = 'human'): Promise<void> {
    return recordDevDir(realDir, pkg, actor, this.#devLinkDeps());
  }

  async devUnlink(id: string, actor: 'human' | 'agent' = 'human'): Promise<PluginDevUnlinkResult> {
    return unlinkDevPlugin(id, actor, this.#devLinkDeps());
  }

  async settingDescriptors(id: string): Promise<PluginSettingDescriptor[]> {
    return (await this.readPackage(id)).contributes.settings;
  }

  async setSkillExposed(id: string, exposed: boolean): Promise<InstalledPlugin> {
    await this.readPackage(id);
    const state = this.#deps.getState();
    state.skillExposed ??= {};
    state.skillExposed[id] = Boolean(exposed);
    this.#invalidateSkillCache(id);
    await this.#deps.saveState();
    this.#deps.onChange();
    return this.one(id);
  }

  async readSkill(id: string): Promise<PluginSkillDocument> {
    const pkg = await this.readPackage(id);
    const { entry, skillExposed } = await this.#loadSkillFor(id, pkg, this.codeDirFor(id));
    return {
      pluginId: pkg.id,
      pluginName: pkg.name,
      version: pkg.version,
      ...this.#skillMetadata(entry, skillExposed),
      markdown: entry.markdown,
    };
  }

  async listSkillEntries(): Promise<PluginSkillEntry[]> {
    const state = this.#deps.getState();
    const { allIds } = await listPluginIds(this.#deps.root, state);
    const items = await Promise.all(
      allIds.map(async (id): Promise<PluginSkillEntry | null> => {
        try {
          const dir = this.codeDirFor(id);
          const rawPkg = await readRawPluginPackageAt(dir);
          if (!evaluatePluginCompatibility(rawPkg, this.#deps.appVersion).compatible) {
            return null;
          }
          const pkg = await this.readPackage(id);
          return (await this.#loadSkillFor(id, pkg, dir)).entry;
        } catch (err) {
          console.warn(`[plugins:installer] skip unreadable plugin skill dir ${id}:`, err);
          return null;
        }
      }),
    );
    return items.filter((item): item is PluginSkillEntry => item !== null);
  }
}
