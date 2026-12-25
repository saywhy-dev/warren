/**
 * 插件包安装、更新、卸载、目录摘要（含 `node_modules` 内容哈希缓存）与权限/设置配置。
 */
import { existsSync } from 'node:fs';
import { cp, mkdir, readFile, readdir, readlink, rename, rm, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { Store } from '../store';
import {
  diffPermissions,
  needsUserConfirmation,
  satisfiesEngines,
  validatePluginPackage,
  type PluginPackage,
} from './package.ts';
import { isSameFingerprint, type ApprovalFingerprint } from './approval-gate.ts';
import { readOfficialArchiveSpec } from './official-catalog.ts';
import { tierOf, type Permission } from '../../shared/permissions.ts';
import { pluginAutoApproves } from '../domain/approval.ts';
import type { PluginState } from './registry.ts';
import { createUnavailableCipher, type SecretCipher } from './secret-cipher.ts';
import { PluginSettings, type SharedSecretCache } from './settings.ts';
import { cleanupPreparedPlugin, movePreparedPlugin, preparePluginSource, type PreparedPlugin } from './source.ts';
import { loadPluginSkillEntry, type PluginSkillEntry } from '../skills/composer.ts';
import type {
  InstalledPlugin,
  PluginAdminCaller,
  PluginDisposeReason,
  PluginSettingDescriptor,
  PluginSkillDocument,
  PluginStatus,
  PluginUninstallResult,
} from '../../shared/types.ts';

/** 插件目录里的运行时数据：算摘要、卸载清理时按这个区分「代码」和「数据」 */
export const RUNTIME_FILES = new Set(['data.db', 'data.db-wal', 'data.db-shm']);

export function isRuntimeFile(name: string): boolean {
  return RUNTIME_FILES.has(name);
}

export function pluginError(code: string, message: string): never {
  throw Object.assign(new Error(message), { code });
}

const HASH_READ_CONCURRENCY = 16;
const AGENT_PREPARE_MAX_CONCURRENCY = 1;
const AGENT_PREPARE_MAX_QUEUE = 2;
const AGENT_PREPARE_RATE_LIMIT = 3;
const AGENT_PREPARE_RATE_WINDOW_MS = 60_000;

interface CachedFileHash {
  mtimeNs: bigint;
  ino: bigint;
  size: bigint;
  sha256: string;
}

const FILE_HASH_CACHE = new Map<string, CachedFileHash>();

/**
 * 计算插件目录（含 `node_modules` 实际文件内容与软链目标）的 SHA-256 摘要，
 * 使用 `(mtimeNs, ino, size)` 内存缓存加速二次校验并可检出等长字节篡改（M12）。
 */
export async function hashPluginDir(dir: string): Promise<string> {
  const entriesList: Array<
    { kind: 'file'; relative: string; fullPath: string } | { kind: 'symlink'; relative: string; target: string }
  > = [];

  const collect = async (current: string, prefix: string): Promise<void> => {
    const entries = (await readdir(current, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const fullPath = path.join(current, entry.name);
      if (entry.isSymbolicLink()) {
        const target = await readlink(fullPath);
        entriesList.push({ kind: 'symlink', relative, target });
        continue;
      }
      if (entry.isDirectory()) {
        await collect(fullPath, relative);
        continue;
      }
      if (isRuntimeFile(entry.name)) continue;
      if (entry.isFile()) {
        entriesList.push({ kind: 'file', relative, fullPath });
      }
    }
  };
  await collect(dir, '');

  const fileItems = entriesList.filter(
    (item): item is { kind: 'file'; relative: string; fullPath: string } => item.kind === 'file',
  );
  const fileHashes = new Map<string, string>();
  let cursor = 0;
  const workers = Array.from({ length: Math.min(HASH_READ_CONCURRENCY, fileItems.length) }, async () => {
    while (true) {
      const index = cursor;
      cursor += 1;
      if (index >= fileItems.length) break;
      const item = fileItems[index]!;
      const st = await stat(item.fullPath, { bigint: true });
      const cached = FILE_HASH_CACHE.get(item.fullPath);
      if (cached && cached.mtimeNs === st.mtimeNs && cached.ino === st.ino && cached.size === st.size) {
        fileHashes.set(item.fullPath, cached.sha256);
        continue;
      }
      const data = await readFile(item.fullPath);
      const digest = createHash('sha256').update(data).digest('hex');
      if (FILE_HASH_CACHE.size > 50_000) FILE_HASH_CACHE.clear();
      FILE_HASH_CACHE.set(item.fullPath, {
        mtimeNs: st.mtimeNs,
        ino: st.ino,
        size: st.size,
        sha256: digest,
      });
      fileHashes.set(item.fullPath, digest);
    }
  });
  await Promise.all(workers);

  const hash = createHash('sha256');
  for (const item of entriesList) {
    if (item.kind === 'symlink') {
      hash.update('L\0');
      hash.update(item.relative);
      hash.update('\0');
      hash.update(item.target);
      hash.update('\0');
    } else {
      hash.update('F\0');
      hash.update(item.relative);
      hash.update('\0');
      hash.update(fileHashes.get(item.fullPath)!);
      hash.update('\0');
    }
  }
  return hash.digest('hex');
}

export interface PreparedInstall {
  prepared: PreparedPlugin;
  preparedDigest: string;
  adminCaller: PluginAdminCaller;
  trustedDisplaySource?: string;
}

export interface PrepareInstallOptions {
  adminCaller?: PluginAdminCaller;
  displaySource?: string;
  expectedSha256?: string;
  offline?: boolean;
  connectionKey?: string;
  expectedId?: string;
}

export interface CommitPreparedOptions {
  keepEnabled: boolean;
  expectedId?: string;
  adminCaller?: PluginAdminCaller;
  trustedDisplaySource?: string;
  skipFingerprintCheck?: boolean;
}

export interface InstallerDeps {
  root: string;
  store: Store;
  db: DatabaseSync;
  appVersion: string;
  officialCatalogDir?: string;
  getCipher?: () => SecretCipher;
  secretCache?: SharedSecretCache;
  restoreProxiesForPlugin?: (id: string) => Promise<string[]>;
  getState: () => PluginState;
  saveState: () => Promise<void>;
  statusOf: (id: string) => { status: PluginStatus; detail?: string };
  setStatus: (id: string, status: { status: PluginStatus; detail?: string }) => void;
  deleteStatus: (id: string) => void;
  /** 必须注入无锁内部实现（严禁回调 PluginHost 公开门面，B3） */
  disable: (id: string, reason?: PluginDisposeReason, options?: { skipProxyRestore?: boolean }) => Promise<void>;
  activate: (pkg: PluginPackage) => Promise<void>;
  reload: (id: string) => Promise<InstalledPlugin>;
  onChange: () => void;
}

export class PluginInstaller {
  #deps: InstallerDeps;
  #skillCache = new Map<string, PluginSkillEntry>();
  #packageCache = new Map<string, { pkg: PluginPackage; dir: string; installedAt: string }>();
  #dirEntriesCache?: string[];
  #agentPrepareActive = 0;
  #agentPrepareWaiters: Array<() => void> = [];
  #agentPrepareRates = new Map<string, number[]>();

  constructor(deps: InstallerDeps) {
    this.#deps = deps;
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

  dirFor(id: string): string {
    return path.join(this.#deps.root, id);
  }

  async readPackage(id: string): Promise<PluginPackage> {
    const file = path.join(this.dirFor(id), 'package.json');
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(file, 'utf8'));
    } catch {
      pluginError('PLUGIN_PACKAGE_MISSING', `读取 ${file} 失败`);
    }
    const validation = validatePluginPackage(raw);
    if (!validation.ok || !validation.package) {
      pluginError('PLUGIN_PACKAGE_INVALID', validation.errors.join('; '));
    }
    return validation.package;
  }

  async settingsFor(id: string, pkg?: PluginPackage): Promise<PluginSettings> {
    const settings = new PluginSettings({
      dir: this.dirFor(id),
      pluginId: id,
      db: this.#deps.db,
      cipher: this.#deps.getCipher ? this.#deps.getCipher() : createUnavailableCipher(),
      secretCache: this.#deps.secretCache,
    });
    await settings.load();
    if (pkg) await settings.seedDefaults(pkg.contributes.settings);
    return settings;
  }

  async decorate(pkg: PluginPackage, dir: string): Promise<InstalledPlugin> {
    const state = this.#deps.getState();
    const install = state.installs[pkg.id];
    const installedAt = install?.installedAt ?? (await stat(dir)).mtime.toISOString();
    const digest = install?.digest ?? '';
    const granted = state.granted[pkg.id] ?? [];
    const settings = await this.settingsFor(pkg.id, pkg);
    const status = this.#deps.statusOf(pkg.id);
    const enabled = state.enabled.includes(pkg.id);
    const skillExposed = state.skillExposed?.[pkg.id] !== false;
    const skillEntry = await this.#loadSkillEntryCached(dir, pkg, { enabled, digest, skillExposed });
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
      icon: pkg.icon,
      permissions: pkg.permissions,
      granted,
      // 策略 auto 时「没有待确认的」——界面上的「全部批准」按钮也就跟着消失
      needsConfirmation: pluginAutoApproves(this.#deps.store.appSettings())
        ? []
        : needsUserConfirmation(pkg.permissions).filter((p) => !granted.includes(p)),
      enabled,
      skillExposed,
      skill: {
        ...(skillEntry.entry ? { entry: skillEntry.entry } : {}),
        summary: skillEntry.summary,
        triggers: skillEntry.triggers,
        references: skillEntry.references.map((item) => item.relativePath),
        hasExplicitSkill: skillEntry.hasExplicitSkill,
        exposed: skillExposed,
        bytes: skillEntry.bytes,
        sha256: skillEntry.skillSha,
      },
      status: status.status,
      statusDetail: status.detail,
      contributes: pkg.contributes,
      settings: settings.list(pkg.contributes.settings),
      dir,
      installedAt,
      digest,
      source: install?.source ?? '',
      resolved: install?.resolved ?? '',
    };
  }

  async list(): Promise<InstalledPlugin[]> {
    let entries = this.#dirEntriesCache;
    if (!entries) {
      try {
        entries = (await readdir(this.#deps.root, { withFileTypes: true }))
          .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
          .map((entry) => entry.name)
          .sort((a, b) => a.localeCompare(b));
        this.#dirEntriesCache = entries;
      } catch {
        return [];
      }
    }

    const items = await Promise.all(
      entries.map(async (id): Promise<InstalledPlugin | null> => {
        try {
          let cached = this.#packageCache.get(id);
          if (!cached) {
            const dir = this.dirFor(id);
            const pkg = await this.readPackage(id);
            const install = this.#deps.getState().installs[pkg.id];
            const installedAt = install?.installedAt ?? (await stat(dir)).mtime.toISOString();
            cached = { pkg, dir, installedAt };
            this.#packageCache.set(id, cached);
          }
          return await this.decorate(cached.pkg, cached.dir);
        } catch {
          // 目录存在但 pkg 坏了：跳过，不阻塞其它插件
          return null;
        }
      }),
    );
    return items.filter((item): item is InstalledPlugin => item !== null);
  }

  async one(id: string): Promise<InstalledPlugin> {
    const pkg = await this.readPackage(id);
    return this.decorate(pkg, this.dirFor(id));
  }

  #enforceAgentPrepareRateLimit(connectionKey: string): void {
    const now = Date.now();
    const list = (this.#agentPrepareRates.get(connectionKey) ?? []).filter(
      (ts) => now - ts < AGENT_PREPARE_RATE_WINDOW_MS,
    );
    if (list.length >= AGENT_PREPARE_RATE_LIMIT) {
      this.#agentPrepareRates.set(connectionKey, list);
      pluginError(
        'PLUGIN_PREPARE_RATE_LIMITED',
        `单连接插件准备请求过于频繁（上限 ${AGENT_PREPARE_RATE_LIMIT} 次/分钟），请稍后重试`,
      );
    }
    list.push(now);
    this.#agentPrepareRates.set(connectionKey, list);
  }

  async #acquireAgentPrepareSlot(): Promise<() => void> {
    if (this.#agentPrepareActive < AGENT_PREPARE_MAX_CONCURRENCY) {
      this.#agentPrepareActive += 1;
      return () => this.#releaseAgentPrepareSlot();
    }
    if (this.#agentPrepareWaiters.length >= AGENT_PREPARE_MAX_QUEUE) {
      pluginError('PLUGIN_PREPARE_QUEUE_FULL', '插件安装准备队列已满，请等待前序任务完成');
    }
    await new Promise<void>((resolve) => {
      this.#agentPrepareWaiters.push(resolve);
    });
    this.#agentPrepareActive += 1;
    return () => this.#releaseAgentPrepareSlot();
  }

  #releaseAgentPrepareSlot(): void {
    this.#agentPrepareActive = Math.max(0, this.#agentPrepareActive - 1);
    const next = this.#agentPrepareWaiters.shift();
    if (next) next();
  }

  /**
   * 三段式安装 · 阶段一（锁外）：解包到 `.staging` 唯一目录并计算含 `node_modules` 的内容哈希。
   * 调用方必须在最外层 `try / finally` 调用 `cleanupPrepared(item)`。
   */
  async prepareInstall(source: string, options: PrepareInstallOptions = {}): Promise<PreparedInstall> {
    const adminCaller: PluginAdminCaller = options.adminCaller ?? 'trusted-ui';
    let releaseSlot: (() => void) | undefined;
    if (adminCaller === 'agent-rpc') {
      this.#enforceAgentPrepareRateLimit(options.connectionKey ?? 'global-agent-rpc');
      releaseSlot = await this.#acquireAgentPrepareSlot();
    }

    try {
      const trimmedSource = source.trim();
      let prepareOptions: {
        expectedSha256?: string;
        offline?: boolean;
        archivePath?: string;
        officialCatalogDir?: string;
      } = {
        expectedSha256: options.expectedSha256,
        offline: options.offline,
        officialCatalogDir: this.#deps.officialCatalogDir,
      };
      if (trimmedSource.startsWith('official:')) {
        const officialId = trimmedSource.slice(9).trim();
        const spec = await readOfficialArchiveSpec(officialId, this.#deps.officialCatalogDir);
        prepareOptions = {
          archivePath: spec.archivePath,
          expectedSha256: options.expectedSha256 ?? spec.sha256,
          offline: true,
          officialCatalogDir: spec.catalogDir,
        };
      }

      const prepared = await preparePluginSource(trimmedSource, path.join(this.#deps.root, '.staging'), prepareOptions);
      try {
        const pkg = prepared.package;
        if (options.expectedId && pkg.id !== options.expectedId) {
          pluginError('PLUGIN_ID_MISMATCH', `更新源是 ${pkg.id}，不是 ${options.expectedId}`);
        }
        if (pkg.engines?.warren && !satisfiesEngines(pkg.engines.warren, this.#deps.appVersion)) {
          pluginError('PLUGIN_ENGINE_MISMATCH', `插件要求 warren ${pkg.engines.warren}，当前 ${this.#deps.appVersion}`);
        }
        const preparedDigest = await hashPluginDir(prepared.dir);
        return {
          prepared,
          preparedDigest,
          adminCaller,
          trustedDisplaySource: adminCaller === 'trusted-ui' ? options.displaySource : undefined,
        };
      } catch (error) {
        await cleanupPreparedPlugin(prepared).catch(() => undefined);
        throw error;
      }
    } finally {
      releaseSlot?.();
    }
  }

  /** 采集审批前状态快照指纹，供锁内 commit 逐字段防 TOCTOU 复验（H2）。 */
  async captureFingerprint(id: string, preparedDigest?: string): Promise<ApprovalFingerprint> {
    const target = this.dirFor(id);
    const existed = Boolean(await stat(target).catch(() => null));
    const state = this.#deps.getState();
    const previousPackage = existed ? await this.readPackage(id).catch(() => null) : null;
    const install = state.installs[id];
    const policy = this.#deps.store.appSettings().pluginPolicy ?? 'ask';
    const granted = [...(state.granted[id] ?? [])];
    const grantedSet = new Set(granted);
    const revoked = previousPackage
      ? needsUserConfirmation(previousPackage.permissions).filter((permission) => !grantedSet.has(permission))
      : [];
    return {
      existed,
      installedDigest: install?.digest ?? '',
      runtime: previousPackage?.runtime,
      hasApp: Boolean(previousPackage?.app),
      granted,
      revoked,
      enabled: state.enabled.includes(id),
      policy,
      ...(preparedDigest ? { preparedDigest } : {}),
    };
  }

  async cleanupPrepared(item: PreparedInstall | undefined): Promise<void> {
    if (!item) return;
    await cleanupPreparedPlugin(item.prepared).catch(() => undefined);
  }

  async #copyRuntimeData(from: string, to: string): Promise<void> {
    for (const name of RUNTIME_FILES) {
      await cp(path.join(from, name), path.join(to, name), { force: true, recursive: false }).catch(() => undefined);
    }
  }

  /**
   * 保留数据卸载前，若旧版插件代码目录仍残存未迁移的 `data.db`（含 `-wal`/`-shm`），
   * 且独立数据目录尚未建立 `data.db`，则先安全迁移过去再删代码目录；
   * 若目标 `data.db` 已存在，绝不拿旧 WAL/DB 覆盖活跃库。
   */
  async #migrateLegacyRuntimeFiles(fromDir: string, toDir: string): Promise<void> {
    if (path.resolve(fromDir) === path.resolve(toDir)) return;
    const legacyDb = path.join(fromDir, 'data.db');
    const targetDb = path.join(toDir, 'data.db');
    const hasLegacy = Boolean(await stat(legacyDb).catch(() => null));
    if (!hasLegacy) return;
    const hasTarget = Boolean(await stat(targetDb).catch(() => null));
    if (hasTarget) return;
    await mkdir(toDir, { recursive: true });
    for (const name of RUNTIME_FILES) {
      const src = path.join(fromDir, name);
      if (!(await stat(src).catch(() => null))) continue;
      await cp(src, path.join(toDir, name), { force: false, errorOnExist: false, recursive: false });
    }
  }

  /**
   * 三段式安装 · 阶段三（锁内）：逐字段复验指纹、搬入同一产物、重算摘要防篡改、激活并按需回退代理。
   */
  async commitPrepared(
    item: PreparedInstall,
    expectedFingerprint: ApprovalFingerprint,
    options: CommitPreparedOptions,
  ): Promise<InstalledPlugin> {
    const { prepared, preparedDigest } = item;
    const pkg = prepared.package;
    const id = pkg.id;
    const adminCaller: PluginAdminCaller = options.adminCaller ?? item.adminCaller;
    const actor = adminCaller === 'agent-rpc' ? 'agent' : 'human';

    if (options.expectedId && id !== options.expectedId) {
      pluginError('PLUGIN_ID_MISMATCH', `更新源是 ${id}，不是 ${options.expectedId}`);
    }

    if (!options.skipFingerprintCheck) {
      const actualFp = await this.captureFingerprint(id, preparedDigest);
      if (!isSameFingerprint(expectedFingerprint, actualFp)) {
        pluginError('PLUGIN_APPROVAL_STALE', `插件 ${id} 状态在审批期间已发生变化，请重新发起操作`);
      }
    }

    const target = this.dirFor(id);
    const state = this.#deps.getState();
    const previousInstall = state.installs[id];
    const previousGranted = [...(state.granted[id] ?? [])];
    const previousEnabled = state.enabled.includes(id);
    const added = diffPermissions(previousGranted, pkg.permissions).added;
    const backupRoot = path.join(this.#deps.root, '.backup');
    const backup = path.join(backupRoot, `${id}-${Date.now()}`);
    const existed = Boolean(await stat(target).catch(() => null));
    const previousPackage = existed ? await this.readPackage(id).catch(() => null) : null;
    const previousRuntime = previousPackage?.runtime;
    const runtimeEscalated = previousRuntime === 'sandbox' && pkg.runtime === 'host';
    const appAdded = existed && !previousPackage?.app && Boolean(pkg.app);
    const previousDeclared = new Set(previousPackage?.permissions ?? []);
    const addedConfirmPermissions = needsUserConfirmation(pkg.permissions).filter(
      (permission) => !previousDeclared.has(permission) && !previousGranted.includes(permission),
    );
    const permissionEscalated = existed && addedConfirmPermissions.length > 0;

    await this.#deps.disable(id, existed ? 'update' : 'disable').catch(() => undefined);
    await mkdir(backupRoot, { recursive: true });
    if (existed) await rename(target, backup);

    try {
      await movePreparedPlugin(prepared, target);
      // 激活前重算 managedDir 内容摘要并与 preparedDigest 比对（H2 / M12）
      const movedDigest = await hashPluginDir(target);
      if (movedDigest !== preparedDigest) {
        pluginError('PLUGIN_PREPARED_TAMPERED', `搬入后插件 ${id} 产物摘要与审批摘要不一致，已中止并回滚`);
      }
      if (existed) await this.#copyRuntimeData(backup, target);

      state.granted[id] = pkg.permissions.filter(
        (permission) => tierOf(permission) === 'granted' || previousGranted.includes(permission),
      );
      // 安全边界：更新时若从 sandbox 提权为 host、新增前端 app，或新增此前未获授予的 confirm 层权限，强制停用等待人工重新授权
      const keepEnabled =
        options.keepEnabled && previousEnabled && !runtimeEscalated && !appAdded && !permissionEscalated;
      state.enabled = state.enabled.filter((entry) => entry !== id);
      if (keepEnabled) state.enabled.push(id);
      const displaySource =
        adminCaller === 'trusted-ui' ? (options.trustedDisplaySource ?? item.trustedDisplaySource) : undefined;
      const recordedSource = displaySource || prepared.source;
      const recordedResolved =
        displaySource && displaySource.startsWith('path:') ? path.resolve(displaySource.slice(5)) : prepared.resolved;
      const officialSha256 =
        prepared.source === `official:${id}` && !displaySource && prepared.officialSha256
          ? prepared.officialSha256
          : undefined;
      state.installs[id] = {
        installedAt: new Date().toISOString(),
        digest: movedDigest,
        version: pkg.version,
        packageName: pkg.packageName,
        source: recordedSource,
        resolved: recordedResolved,
        ...(officialSha256 ? { officialSha256 } : {}),
      };
      await this.#deps.saveState();
      this.#deps.setStatus(id, { status: 'disabled' });
      // 搬入新目录并落盘后、发通知与激活前立即失效协议缓存（M3）
      this.#deps.onChange();

      if (keepEnabled) {
        await this.#deps.activate(pkg);
        const current = this.#deps.statusOf(id);
        if (current.status !== 'running') {
          throw current.detail ? new Error(current.detail) : new Error(`插件 ${id} 更新后无法激活`);
        }
      }

      if (existed) await rm(backup, { recursive: true, force: true });
      // PB5 (PW1)：若 update 结束时插件未处于 running 态（如提权停用），回退其托管的环境代理/CA
      if (this.#deps.statusOf(id).status !== 'running' && this.#deps.restoreProxiesForPlugin) {
        await this.#deps.restoreProxiesForPlugin(id).catch((error) => {
          console.warn(`[plugins:update] 回退插件 ${id} 托管配置失败:`, error instanceof Error ? error.message : error);
        });
      }

      this.invalidateMetadataCache(id);
      this.#deps.onChange();
      this.#deps.store.record({
        id: crypto.randomUUID(),
        type: previousInstall ? 'plugin.updated' : 'plugin.installed',
        actor,
        message: `plugin ${id}@${pkg.version} ${previousInstall ? 'updated' : 'installed'}`,
        createdAt: new Date().toISOString(),
      });
      if (added.length) {
        this.#deps.store.record({
          id: crypto.randomUUID(),
          type: 'plugin.permissions.added',
          actor: 'system',
          message: `[${id}] 新增权限: ${added.join(', ')}（confirm 层要用户在设置里批准）`,
          createdAt: new Date().toISOString(),
        });
      }
      if (permissionEscalated) {
        this.#deps.store.record({
          id: crypto.randomUUID(),
          type: 'plugin.permissions.escalated',
          actor: 'system',
          message: `[${id}] 更新后新增待确认权限 (${addedConfirmPermissions.join(', ')})，已自动停用，请重新授权后启用`,
          createdAt: new Date().toISOString(),
        });
      }
      if (runtimeEscalated) {
        this.#deps.store.record({
          id: crypto.randomUUID(),
          type: 'plugin.runtime.escalated',
          actor: 'system',
          message: `[${id}] 更新后 runtime 从 sandbox 变为 host（全权 Node 进程），已自动停用，请人工核验后重新启用`,
          createdAt: new Date().toISOString(),
        });
      }
      return this.one(id);
    } catch (error) {
      await rm(target, { recursive: true, force: true });
      if (existed) await rename(backup, target);
      if (previousInstall) state.installs[id] = previousInstall;
      else delete state.installs[id];
      if (previousGranted.length) state.granted[id] = previousGranted;
      else delete state.granted[id];
      state.enabled = state.enabled.filter((entry) => entry !== id);
      if (previousEnabled) state.enabled.push(id);
      await this.#deps.saveState();
      this.invalidateMetadataCache(id);
      if (previousEnabled) {
        await this.#deps.activate(await this.readPackage(id)).catch(() => undefined);
      }
      if (this.#deps.statusOf(id).status !== 'running' && this.#deps.restoreProxiesForPlugin) {
        await this.#deps.restoreProxiesForPlugin(id).catch(() => undefined);
      }
      throw error;
    }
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

  async #collectResidualPaths(dir: string, limit = 50): Promise<string[]> {
    if (!existsSync(dir)) return [];
    const found: string[] = [];
    const walk = async (current: string): Promise<void> => {
      if (found.length >= limit) return;
      try {
        const entries = await readdir(current, { withFileTypes: true });
        if (entries.length === 0) {
          found.push(current);
          return;
        }
        for (const entry of entries) {
          if (found.length >= limit) break;
          const full = path.join(current, entry.name);
          if (entry.isDirectory()) {
            await walk(full);
          } else {
            found.push(full);
          }
        }
      } catch {
        found.push(current);
      }
    };
    await walk(dir);
    return found.length > 0 ? found : [dir];
  }

  async uninstall(
    id: string,
    options: { purgeData?: boolean; adminCaller?: PluginAdminCaller } = {},
  ): Promise<PluginUninstallResult> {
    const purgeData = options.purgeData === true;
    const actor = options.adminCaller === 'agent-rpc' ? 'agent' : 'human';
    // 卸载路径跳过 disable 内置回退，由下方在 worker 退出后独占执行并收集 restoredProxyEnvIds
    await this.#deps.disable(id, 'disable', { skipProxyRestore: true }).catch((error) => {
      console.warn(`[plugins:uninstall] disable ${id} 失败，继续卸载:`, error instanceof Error ? error.message : error);
    });

    // 在删除 plugin_values 之前先执行代理恢复钩子（worker 已在 disable 中确认退出）
    let restoredProxyEnvIds: string[] = [];
    if (this.#deps.restoreProxiesForPlugin) {
      try {
        restoredProxyEnvIds = await this.#deps.restoreProxiesForPlugin(id);
      } catch (error) {
        console.warn(
          `[plugins:uninstall] 恢复插件 ${id} 接管的代理失败:`,
          error instanceof Error ? error.message : error,
        );
      }
    }

    // 安全底线：无论 purgeData 真假，卸载必须撤销 secret 密钥与已授予权限
    try {
      const pkg = await this.readPackage(id);
      await (await this.settingsFor(id, pkg)).purge(pkg.contributes.settings);
    } catch (error) {
      console.warn(
        `[plugins:uninstall] 读取 ${id} 清单失败，按兜底路径清理 secret:`,
        error instanceof Error ? error.message : error,
      );
      try {
        this.#deps.db.prepare("DELETE FROM plugin_values WHERE plugin_id = ? AND scope = 'secret'").run(id);
      } catch (dbError) {
        console.warn(
          `[plugins:uninstall] 清理 ${id} secret 失败:`,
          dbError instanceof Error ? dbError.message : dbError,
        );
      }
    }

    const pluginDir = this.dirFor(id);
    const dataDir = path.join(path.dirname(this.#deps.root), 'plugin-data', id);
    const residualPaths: string[] = [];

    // 默认保留数据：删包目录前先抢救未迁移的旧版 data.db* 到独立 plugin-data 目录
    if (!purgeData) {
      await this.#migrateLegacyRuntimeFiles(pluginDir, dataDir);
    }

    try {
      await rm(pluginDir, { recursive: true, force: true });
    } catch (error) {
      console.warn(
        `[plugins:uninstall] 删除插件代码目录失败 (${pluginDir}):`,
        error instanceof Error ? error.message : error,
      );
      residualPaths.push(...(await this.#collectResidualPaths(pluginDir)));
    }
    const removedCode = !existsSync(pluginDir);
    if (!removedCode && !residualPaths.some((p) => p === pluginDir || p.startsWith(pluginDir + path.sep))) {
      residualPaths.push(...(await this.#collectResidualPaths(pluginDir)));
    }

    let purgedData = false;
    if (purgeData) {
      try {
        await rm(dataDir, { recursive: true, force: true });
      } catch (error) {
        console.warn(
          `[plugins:uninstall] 删除插件数据目录失败 (${dataDir}):`,
          error instanceof Error ? error.message : error,
        );
      }
      if (existsSync(dataDir)) {
        residualPaths.push(...(await this.#collectResidualPaths(dataDir)));
        purgedData = false;
      } else {
        purgedData = true;
      }
      try {
        this.#deps.db.prepare('DELETE FROM plugin_values WHERE plugin_id = ?').run(id);
        this.#deps.db.prepare('DELETE FROM plugin_logs WHERE plugin_id = ?').run(id);
      } catch (error) {
        console.warn(`[plugins:uninstall] 清空 ${id} 数据库残留失败:`, error instanceof Error ? error.message : error);
      }
    }

    const state = this.#deps.getState();
    state.enabled = state.enabled.filter((entry) => entry !== id);
    delete state.granted[id];
    delete state.installs[id];
    if (state.skillExposed) delete state.skillExposed[id];
    this.#deps.deleteStatus(id);
    this.invalidateMetadataCache(id);
    await this.#deps.saveState();
    this.#deps.onChange();
    this.#deps.store.record({
      id: crypto.randomUUID(),
      type: 'plugin.uninstalled',
      actor,
      message: `plugin ${id} uninstalled${purgeData ? ' (purged data)' : ''}`,
      createdAt: new Date().toISOString(),
    });

    const uniqueResiduals = [...new Set(residualPaths)];
    return {
      removedCode,
      purgedData,
      ...(restoredProxyEnvIds.length > 0 ? { restoredProxyEnvIds } : {}),
      ...(uniqueResiduals.length > 0 ? { residualPaths: uniqueResiduals } : {}),
    };
  }

  /** 用户批准 confirm 级权限 */
  async grant(id: string, permissions: Permission[]): Promise<InstalledPlugin> {
    const pkg = await this.readPackage(id);
    const allowed = new Set(pkg.permissions.filter((p) => tierOf(p) !== 'denied'));
    const state = this.#deps.getState();
    const granted = new Set(state.granted[id] ?? []);
    for (const permission of permissions) {
      if (!allowed.has(permission)) {
        pluginError('PLUGIN_PERMISSION_DENIED', `插件未声明或该权限被禁止: ${permission}`);
      }
      granted.add(permission);
    }
    state.granted[id] = [...granted];
    await this.#deps.saveState();
    this.#deps.onChange();
    return this.one(id);
  }

  async setSetting(id: string, key: string, value: string): Promise<InstalledPlugin> {
    const pkg = await this.readPackage(id);
    const settings = await this.settingsFor(id, pkg);
    await settings.set(pkg.contributes.settings, key, value);
    // 设置变了要重载，插件才会用上新值（必须调用无锁内部 reload，B3）
    if (this.#deps.getState().enabled.includes(id)) return this.#deps.reload(id);
    this.#deps.onChange();
    return this.one(id);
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
    const state = this.#deps.getState();
    const dir = this.dirFor(id);
    const enabled = state.enabled.includes(id);
    const skillExposed = state.skillExposed?.[id] !== false;
    const digest = state.installs[id]?.digest ?? '';
    const entry = await this.#loadSkillEntryCached(dir, pkg, { enabled, digest, skillExposed });
    return {
      pluginId: pkg.id,
      pluginName: pkg.name,
      version: pkg.version,
      ...(entry.entry ? { entry: entry.entry } : {}),
      summary: entry.summary,
      triggers: entry.triggers,
      references: entry.references.map((item) => item.relativePath),
      hasExplicitSkill: entry.hasExplicitSkill,
      exposed: skillExposed,
      bytes: entry.bytes,
      sha256: entry.skillSha,
      markdown: entry.markdown,
    };
  }

  async listSkillEntries(): Promise<PluginSkillEntry[]> {
    let entries: string[] = [];
    try {
      entries = (await readdir(this.#deps.root, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
        .map((entry) => entry.name)
        .sort((a, b) => a.localeCompare(b));
    } catch {
      return [];
    }
    const state = this.#deps.getState();
    const items = await Promise.all(
      entries.map(async (id): Promise<PluginSkillEntry | null> => {
        try {
          const pkg = await this.readPackage(id);
          const enabled = state.enabled.includes(id);
          const skillExposed = state.skillExposed?.[id] !== false;
          const digest = state.installs[id]?.digest ?? '';
          return await this.#loadSkillEntryCached(this.dirFor(id), pkg, { enabled, digest, skillExposed });
        } catch {
          // 损坏目录跳过，不影响其它插件 Skill 合成
          return null;
        }
      }),
    );
    return items.filter((item): item is PluginSkillEntry => item !== null);
  }
}
