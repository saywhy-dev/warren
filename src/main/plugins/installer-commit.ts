/**
 * 三段式插件安装提交协作者：agent-rpc 并发准备限流槽、`prepareInstall`、
 * `captureFingerprint` 与分阶段原子提交/回滚（`commitPrepared`）。
 */
import { mkdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import type { Store } from '../store';
import { ignoreExpectedCleanupError } from '../../shared/expected-error.ts';
import { isSameFingerprint, type ApprovalFingerprint } from './approval-gate.ts';
import { readOfficialArchiveSpec } from './official-catalog.ts';
import { diffPermissions, needsUserConfirmation, satisfiesEngines, type PluginPackage } from './package.ts';
import { detectGitTagMove } from './plugin-preview.ts';
import type { PluginProxyCleanupReason } from './plugin-proxy-cleanup.ts';
import {
  cleanupPluginDataSnapshot,
  createPluginDataSnapshot,
  restorePluginDataSnapshot,
  startUpgradeHealthWatch,
  type PluginDataSnapshot,
} from './installer-snapshot.ts';
import { tierOf, type Permission } from '../../shared/permissions.ts';
import type { PluginState } from './registry.ts';
import { cleanupPreparedPlugin, movePreparedPlugin, preparePluginSource, type PreparedPlugin } from './source.ts';
import type { InstalledPlugin, PluginAdminCaller, PluginDisposeReason, PluginStatus } from '../../shared/types.ts';
import {
  assertInsideManagedRoot,
  assertPluginStylesExist,
  copyRuntimeData,
  hashPluginDir,
  pluginError,
  statIfExists,
} from './installer-fs.ts';

const AGENT_PREPARE_MAX_CONCURRENCY = 1;
const AGENT_PREPARE_MAX_QUEUE = 2;
const AGENT_PREPARE_RATE_LIMIT = 3;
const AGENT_PREPARE_RATE_WINDOW_MS = 60_000;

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
  expectedDigest?: string;
  allowTagMove?: boolean;
}

export interface CommitDeps {
  root: string;
  store: Store;
  appVersion: string;
  officialCatalogDir?: string;
  restoreProxiesForPlugin?: (id: string, reason?: PluginProxyCleanupReason) => Promise<string[]>;
  runLocked?: <T>(id: string, fn: () => Promise<T>) => Promise<T>;
  runDetached?: <T>(fn: () => T) => T;
  clearCrashState?: (id: string) => void;
  upgradeHealthWindowMs?: number;
  onHealthWatchCreated?: (
    id: string,
    watch: { promise: Promise<'healthy' | 'rolled-back'>; cancel: () => void },
  ) => void;
  getState: () => PluginState;
  saveState: () => Promise<void>;
  managedDirFor: (id: string) => string;
  codeDirFor: (id: string) => string;
  readPackage: (id: string) => Promise<PluginPackage>;
  statusOf: (id: string) => { status: PluginStatus; detail?: string };
  setStatus: (id: string, status: { status: PluginStatus; detail?: string }) => void;
  disable: (id: string, reason?: PluginDisposeReason, options?: { skipProxyRestore?: boolean }) => Promise<void>;
  activate: (pkg: PluginPackage) => Promise<void>;
  invalidateMetadataCache: (id?: string) => void;
  onChange: () => void;
  one: (id: string) => Promise<InstalledPlugin>;
}

/** `agent-rpc` 安装准备阶段的速率限制与单飞排队槽。 */
export class AgentPrepareLimiter {
  #active = 0;
  #waiters: Array<() => void> = [];
  #rates = new Map<string, number[]>();

  enforceRateLimit(connectionKey: string): void {
    const now = Date.now();
    const list = (this.#rates.get(connectionKey) ?? []).filter((ts) => now - ts < AGENT_PREPARE_RATE_WINDOW_MS);
    if (list.length >= AGENT_PREPARE_RATE_LIMIT) {
      this.#rates.set(connectionKey, list);
      pluginError(
        'PLUGIN_PREPARE_RATE_LIMITED',
        `单连接插件准备请求过于频繁（上限 ${AGENT_PREPARE_RATE_LIMIT} 次/分钟），请稍后重试`,
      );
    }
    list.push(now);
    this.#rates.set(connectionKey, list);
  }

  async acquireSlot(): Promise<() => void> {
    if (this.#active < AGENT_PREPARE_MAX_CONCURRENCY) {
      this.#active += 1;
      return () => this.#releaseSlot();
    }
    if (this.#waiters.length >= AGENT_PREPARE_MAX_QUEUE) {
      pluginError('PLUGIN_PREPARE_QUEUE_FULL', '插件安装准备队列已满，请等待前序任务完成');
    }
    await new Promise<void>((resolve) => {
      this.#waiters.push(resolve);
    });
    this.#active += 1;
    return () => this.#releaseSlot();
  }

  #releaseSlot(): void {
    this.#active = Math.max(0, this.#active - 1);
    const next = this.#waiters.shift();
    if (next) next();
  }
}

/**
 * 三段式安装 · 阶段一（锁外）：解包到 `.staging` 唯一目录并计算含 `node_modules` 的内容哈希。
 * 调用方必须在最外层 `try / finally` 调用 `cleanupPrepared(item)`。
 */
export async function preparePluginInstall(
  source: string,
  options: PrepareInstallOptions,
  deps: Pick<CommitDeps, 'root' | 'appVersion' | 'officialCatalogDir'>,
  limiter: AgentPrepareLimiter,
): Promise<PreparedInstall> {
  const adminCaller: PluginAdminCaller = options.adminCaller ?? 'trusted-ui';
  let releaseSlot: (() => void) | undefined;
  if (adminCaller === 'agent-rpc') {
    limiter.enforceRateLimit(options.connectionKey ?? 'global-agent-rpc');
    releaseSlot = await limiter.acquireSlot();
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
      officialCatalogDir: deps.officialCatalogDir,
    };
    if (trimmedSource.startsWith('official:')) {
      const officialId = trimmedSource.slice(9).trim();
      const spec = await readOfficialArchiveSpec(officialId, deps.officialCatalogDir);
      prepareOptions = {
        archivePath: spec.archivePath,
        expectedSha256: options.expectedSha256 ?? spec.sha256,
        offline: true,
        officialCatalogDir: spec.catalogDir,
      };
    }

    const prepared = await preparePluginSource(trimmedSource, path.join(deps.root, '.staging'), prepareOptions);
    try {
      const pkg = prepared.package;
      if (options.expectedId && pkg.id !== options.expectedId) {
        pluginError('PLUGIN_ID_MISMATCH', `更新源是 ${pkg.id}，不是 ${options.expectedId}`);
      }
      if (pkg.engines?.warren && !satisfiesEngines(pkg.engines.warren, deps.appVersion)) {
        pluginError('PLUGIN_ENGINE_MISMATCH', `插件要求 warren ${pkg.engines.warren}，当前 ${deps.appVersion}`);
      }
      await assertPluginStylesExist(prepared.dir, pkg.styles);
      const preparedDigest = await hashPluginDir(prepared.dir);
      return {
        prepared,
        preparedDigest,
        adminCaller,
        trustedDisplaySource: adminCaller === 'trusted-ui' ? options.displaySource : undefined,
      };
    } catch (error) {
      await cleanupPreparedPlugin(prepared).catch((cleanupErr) => {
        ignoreExpectedCleanupError(cleanupErr, 'enoent', { context: 'preparePluginInstall.cleanup' });
      });
      throw error;
    }
  } finally {
    releaseSlot?.();
  }
}

async function readPreviousPackageIfExists(
  id: string,
  existed: boolean,
  readPackage: (id: string) => Promise<PluginPackage>,
): Promise<PluginPackage | null> {
  if (!existed) return null;
  try {
    return await readPackage(id);
  } catch (error) {
    console.warn(`[plugins:commit] 读取既有插件 ${id} 清单失败:`, error instanceof Error ? error.message : error);
    return null;
  }
}

/** 采集审批前状态快照指纹，供锁内 commit 逐字段防 TOCTOU 复验（H2）。 */
export async function capturePluginFingerprint(
  id: string,
  preparedDigest: string | undefined,
  deps: Pick<CommitDeps, 'getState' | 'codeDirFor' | 'readPackage' | 'store'>,
): Promise<ApprovalFingerprint> {
  const state = deps.getState();
  const target = deps.codeDirFor(id);
  const existed = Boolean(await statIfExists(target));
  const previousPackage = await readPreviousPackageIfExists(id, existed, deps.readPackage);
  const install = state.installs[id];
  const appSettings = deps.store.appSettings();
  const policy = appSettings.pluginPolicy ?? 'ask';
  return {
    existed,
    installedDigest: install?.digest ?? '',
    runtime: previousPackage?.runtime,
    hasApp: Boolean(previousPackage?.app),
    granted: [...(state.granted[id] ?? [])],
    revoked: [...(state.revoked?.[id] ?? [])],
    enabled: state.enabled.includes(id),
    policy,
    accessMode: appSettings.accessMode ?? 'standard',
    ...(appSettings.fullAccessOptions ? { fullAccessOptions: { ...appSettings.fullAccessOptions } } : {}),
    ...(preparedDigest ? { preparedDigest } : {}),
    ...(install?.devLinkPath ? { devLinkPath: install.devLinkPath } : {}),
  };
}

interface CommitContext {
  id: string;
  pkg: PluginPackage;
  adminCaller: PluginAdminCaller;
  actor: 'agent' | 'human';
  target: string;
  backupRoot: string;
  backup: string;
  existed: boolean;
  previousInstall: PluginState['installs'][string] | undefined;
  previousGranted: Permission[];
  previousRevoked: Permission[];
  previousEnabled: boolean;
  keepEnabled: boolean;
  dataDir: string;
  added: Permission[];
  addedConfirmPermissions: Permission[];
  runtimeEscalated: boolean;
  appAdded: boolean;
  permissionEscalated: boolean;
}

async function prepareCommitContext(
  item: PreparedInstall,
  expectedFingerprint: ApprovalFingerprint,
  options: CommitPreparedOptions,
  deps: CommitDeps,
): Promise<CommitContext> {
  const pkg = item.prepared.package;
  const id = pkg.id;
  const adminCaller: PluginAdminCaller = options.adminCaller ?? item.adminCaller;
  const actor: 'agent' | 'human' = adminCaller === 'agent-rpc' ? 'agent' : 'human';

  if (options.expectedId && id !== options.expectedId) {
    pluginError('PLUGIN_ID_MISMATCH', `更新源是 ${id}，不是 ${options.expectedId}`);
  }
  if (options.expectedDigest && options.expectedDigest !== item.preparedDigest) {
    pluginError(
      'PLUGIN_PREVIEW_DIGEST_MISMATCH',
      `插件 ${id} 内容摘要与预览不一致（期望 ${options.expectedDigest.slice(0, 12)}，实际 ${item.preparedDigest.slice(0, 12)}），已中止安装`,
    );
  }
  if (!options.skipFingerprintCheck) {
    const actualFp = await capturePluginFingerprint(id, item.preparedDigest, deps);
    if (!isSameFingerprint(expectedFingerprint, actualFp)) {
      pluginError('PLUGIN_APPROVAL_STALE', `插件 ${id} 状态在审批期间已发生变化，请重新发起操作`);
    }
  }

  const target = deps.managedDirFor(id);
  assertInsideManagedRoot(target, deps.root);
  const state = deps.getState();
  const previousInstall = state.installs[id];
  if (previousInstall?.devLinkPath) {
    pluginError(
      'PLUGIN_DEV_LINK_ACTIVE',
      `插件 ${id} 正在开发目录关联态（${previousInstall.devLinkPath}），请先解除关联后再安装或更新`,
    );
  }
  const gitTagMoved = detectGitTagMove(previousInstall, item.prepared.source, item.prepared.resolved);
  if (gitTagMoved && !options.allowTagMove) {
    pluginError(
      'PLUGIN_GIT_TAG_MOVED',
      `检测到 git 引用 ${gitTagMoved.ref ?? item.prepared.source} 指向的提交发生漂移（${gitTagMoved.previousSha.slice(0, 8)} → ${gitTagMoved.nextSha.slice(0, 8)}），请核验后显式确认 allowTagMove`,
    );
  }
  const previousGranted = [...(state.granted[id] ?? [])];
  const previousRevoked = [...(state.revoked?.[id] ?? [])];
  const previousEnabled = state.enabled.includes(id);
  const existed = Boolean(await statIfExists(target));
  const previousPackage = await readPreviousPackageIfExists(id, existed, deps.readPackage);
  const previousDeclared = new Set(previousPackage?.permissions ?? []);
  const addedConfirmPermissions = needsUserConfirmation(pkg.permissions).filter(
    (permission) => !previousDeclared.has(permission) && !previousGranted.includes(permission),
  );
  const backupRoot = path.join(deps.root, '.backup');
  const dataDir = path.join(path.dirname(deps.root), 'plugin-data', id);
  const runtimeEscalated = previousPackage?.runtime === 'sandbox' && pkg.runtime === 'host';
  const appAdded = existed && !previousPackage?.app && Boolean(pkg.app);
  const permissionEscalated = existed && addedConfirmPermissions.length > 0;
  return {
    id,
    pkg,
    adminCaller,
    actor,
    target,
    backupRoot,
    backup: path.join(backupRoot, `${id}-${Date.now()}`),
    existed,
    previousInstall,
    previousGranted,
    previousRevoked,
    previousEnabled,
    keepEnabled: options.keepEnabled && previousEnabled && !runtimeEscalated && !appAdded && !permissionEscalated,
    dataDir,
    added: diffPermissions(previousGranted, pkg.permissions).added,
    addedConfirmPermissions,
    runtimeEscalated,
    appAdded,
    permissionEscalated,
  };
}

function buildInstallRecord(
  ctx: CommitContext,
  item: PreparedInstall,
  movedDigest: string,
  options: CommitPreparedOptions,
): PluginState['installs'][string] {
  const displaySource =
    ctx.adminCaller === 'trusted-ui' ? (options.trustedDisplaySource ?? item.trustedDisplaySource) : undefined;
  const recordedSource = displaySource || item.prepared.source;
  const recordedResolved =
    displaySource && displaySource.startsWith('path:') ? path.resolve(displaySource.slice(5)) : item.prepared.resolved;
  const officialSha256 =
    item.prepared.source === `official:${ctx.id}` && !displaySource && item.prepared.officialSha256
      ? item.prepared.officialSha256
      : undefined;
  return {
    installedAt: new Date().toISOString(),
    digest: movedDigest,
    version: ctx.pkg.version,
    packageName: ctx.pkg.packageName,
    source: recordedSource,
    resolved: recordedResolved,
    ...(officialSha256 ? { officialSha256 } : {}),
  };
}

async function applyPreparedStateAndActivate(
  ctx: CommitContext,
  item: PreparedInstall,
  options: CommitPreparedOptions,
  deps: CommitDeps,
): Promise<void> {
  await movePreparedPlugin(item.prepared, ctx.target);
  // 激活前重算 managedDir 内容摘要并与 preparedDigest 比对（H2 / M12）
  const movedDigest = await hashPluginDir(ctx.target);
  if (movedDigest !== item.preparedDigest) {
    pluginError('PLUGIN_PREPARED_TAMPERED', `搬入后插件 ${ctx.id} 产物摘要与审批摘要不一致，已中止并回滚`);
  }
  if (ctx.existed) await copyRuntimeData(ctx.backup, ctx.target);

  const state = deps.getState();
  state.granted[ctx.id] = ctx.pkg.permissions.filter(
    (permission) => tierOf(permission) === 'granted' || ctx.previousGranted.includes(permission),
  );
  // PC2：更新时按新声明 confirm 权限集裁剪 revoked
  const nextConfirm = new Set(needsUserConfirmation(ctx.pkg.permissions));
  const prunedRevoked = ctx.previousRevoked.filter((permission) => nextConfirm.has(permission));
  state.revoked ??= {};
  if (prunedRevoked.length) state.revoked[ctx.id] = prunedRevoked;
  else delete state.revoked[ctx.id];

  // 安全边界：更新时若从 sandbox 提权为 host、新增前端 app，或新增此前未获授予的 confirm 层权限，强制停用等待人工重新授权
  const keepEnabled =
    options.keepEnabled && ctx.previousEnabled && !ctx.runtimeEscalated && !ctx.appAdded && !ctx.permissionEscalated;
  state.enabled = state.enabled.filter((entry) => entry !== ctx.id);
  if (keepEnabled) state.enabled.push(ctx.id);
  state.installs[ctx.id] = buildInstallRecord(ctx, item, movedDigest, options);

  await deps.saveState();
  deps.setStatus(ctx.id, { status: 'disabled' });
  // 搬入新目录并落盘后、发通知与激活前立即失效协议缓存（M3）
  deps.onChange();

  if (keepEnabled) {
    await deps.activate(ctx.pkg);
    const current = deps.statusOf(ctx.id);
    if (current.status !== 'running') {
      throw current.detail ? new Error(current.detail) : new Error(`插件 ${ctx.id} 更新后无法激活`);
    }
  }
}

function recordCommitAuditEvents(ctx: CommitContext, store: Store): void {
  const now = new Date().toISOString();
  store.record({
    id: crypto.randomUUID(),
    type: ctx.previousInstall ? 'plugin.updated' : 'plugin.installed',
    actor: ctx.actor,
    message: `plugin ${ctx.id}@${ctx.pkg.version} ${ctx.previousInstall ? 'updated' : 'installed'}`,
    createdAt: now,
  });
  if (ctx.added.length) {
    store.record({
      id: crypto.randomUUID(),
      type: 'plugin.permissions.added',
      actor: 'system',
      message: `[${ctx.id}] 新增权限: ${ctx.added.join(', ')}（confirm 层要用户在设置里批准）`,
      createdAt: now,
    });
  }
  if (ctx.permissionEscalated) {
    store.record({
      id: crypto.randomUUID(),
      type: 'plugin.permissions.escalated',
      actor: 'system',
      message: `[${ctx.id}] 更新后新增待确认权限 (${ctx.addedConfirmPermissions.join(', ')})，已自动停用，请重新授权后启用`,
      createdAt: now,
    });
  }
  if (ctx.runtimeEscalated) {
    store.record({
      id: crypto.randomUUID(),
      type: 'plugin.runtime.escalated',
      actor: 'system',
      message: `[${ctx.id}] 更新后 runtime 从 sandbox 变为 host（全权 Node 进程），已自动停用，请人工核验后重新启用`,
      createdAt: now,
    });
  }
}

async function rollbackFailedCommit(
  ctx: CommitContext,
  deps: CommitDeps,
  dataSnapshot?: PluginDataSnapshot,
): Promise<void> {
  // P1-4 硬顺序：① 第一步先 disable(id, 'error') 杀掉新 worker、清重连定时器并关闭 #pluginDb DatabaseSync 句柄
  await deps.disable(ctx.id, 'error', { skipProxyRestore: true }).catch((disableErr) => {
    console.warn(
      `[plugins:rollback] 释放新版本实例 ${ctx.id} 失败:`,
      disableErr instanceof Error ? disableErr.message : disableErr,
    );
  });
  // ② 彻底清空目标 plugin-data/<id>（尤其新版本残留 data.db-wal / data.db-shm）并恢复备份快照
  if (dataSnapshot) {
    await restorePluginDataSnapshot(dataSnapshot).catch((snapErr) => {
      console.warn(
        `[plugins:rollback] 恢复插件 ${ctx.id} data.db 快照失败:`,
        snapErr instanceof Error ? snapErr.message : snapErr,
      );
    });
  }
  const state = deps.getState();
  await rm(ctx.target, { recursive: true, force: true });
  if (ctx.existed) await rename(ctx.backup, ctx.target);
  if (ctx.previousInstall) state.installs[ctx.id] = ctx.previousInstall;
  else delete state.installs[ctx.id];
  if (ctx.previousGranted.length) state.granted[ctx.id] = ctx.previousGranted;
  else delete state.granted[ctx.id];
  state.revoked ??= {};
  if (ctx.previousRevoked.length) state.revoked[ctx.id] = ctx.previousRevoked;
  else delete state.revoked[ctx.id];
  state.enabled = state.enabled.filter((entry) => entry !== ctx.id);
  if (ctx.previousEnabled) state.enabled.push(ctx.id);
  await deps.saveState();
  deps.clearCrashState?.(ctx.id);
  deps.invalidateMetadataCache(ctx.id);
  if (ctx.previousEnabled) {
    try {
      await deps.activate(await deps.readPackage(ctx.id));
    } catch (activateErr) {
      console.warn(
        `[plugins:rollback] 恢复激活旧版本 ${ctx.id} 失败:`,
        activateErr instanceof Error ? activateErr.message : activateErr,
      );
    }
  }
  deps.clearCrashState?.(ctx.id);
  if (deps.statusOf(ctx.id).status !== 'running' && deps.restoreProxiesForPlugin) {
    await deps.restoreProxiesForPlugin(ctx.id, 'update').catch((restoreErr) => {
      console.warn(
        `[plugins:rollback] 回退插件 ${ctx.id} 托管配置失败:`,
        restoreErr instanceof Error ? restoreErr.message : restoreErr,
      );
    });
  }
}

/**
 * 三段式安装 · 阶段三（锁内）：逐字段复验指纹、搬入同一产物、重算摘要防篡改、
 * APFS 数据快照 + 3s 健康观察窗双回滚与按需回退代理。
 */
export async function commitPreparedInstall(
  item: PreparedInstall,
  expectedFingerprint: ApprovalFingerprint,
  options: CommitPreparedOptions,
  deps: CommitDeps,
): Promise<InstalledPlugin> {
  const ctx = await prepareCommitContext(item, expectedFingerprint, options, deps);
  await deps.disable(ctx.id, ctx.existed ? 'update' : 'disable').catch((disableErr) => {
    console.warn(
      `[plugins:commit] 停用旧实例 ${ctx.id} 失败:`,
      disableErr instanceof Error ? disableErr.message : disableErr,
    );
  });
  await mkdir(ctx.backupRoot, { recursive: true });
  // P1-4：仅在停旧 worker 后创建 APFS CoW 数据快照；无 data.db 时绝不创建空库
  const dataSnapshot = ctx.existed ? await createPluginDataSnapshot(ctx.id, ctx.dataDir, ctx.backupRoot) : undefined;
  if (ctx.existed) await rename(ctx.target, ctx.backup);

  try {
    await applyPreparedStateAndActivate(ctx, item, options, deps);
    const shouldWatchHealth = ctx.existed && ctx.keepEnabled && deps.statusOf(ctx.id).status === 'running';
    if (shouldWatchHealth) {
      let watchCancelled = false;
      let watchSettled = false;
      let cancelCleanupStarted = false;
      const cleanupBackupAndSnapshot = async (): Promise<void> => {
        const resolvedRoot = path.resolve(ctx.backupRoot);
        const resolvedBackup = path.resolve(ctx.backup);
        if (ctx.existed && resolvedBackup.startsWith(resolvedRoot + path.sep)) {
          await rm(resolvedBackup, { recursive: true, force: true }).catch((err: unknown) => {
            if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
              console.warn(`[plugins:commit] 清理备份目录失败 ${ctx.id}:`, err instanceof Error ? err.message : err);
            }
          });
        }
        await cleanupPluginDataSnapshot(dataSnapshot);
      };
      const runSerialized = async (fn: () => Promise<void>): Promise<void> => {
        const execute = async () => {
          if (watchCancelled) return;
          watchSettled = true;
          await fn();
        };
        if (deps.runLocked) {
          await deps.runLocked(ctx.id, execute);
          return;
        }
        await execute();
      };
      const createWatch = () =>
        startUpgradeHealthWatch({
          windowMs: deps.upgradeHealthWindowMs,
          isHealthy: () => {
            if (watchCancelled) return true;
            return deps.statusOf(ctx.id).status === 'running';
          },
          onHealthy: () =>
            runSerialized(async () => {
              await rm(ctx.backup, { recursive: true, force: true });
              await cleanupPluginDataSnapshot(dataSnapshot);
            }),
          onUnhealthy: () =>
            runSerialized(async () => {
              // 持锁后二次核验观察窗未被 cancelUpgradeHealth 取消，且插件当前确实异常
              if (watchCancelled || deps.statusOf(ctx.id).status === 'running') return;
              await rollbackFailedCommit(ctx, deps, dataSnapshot);
              await cleanupPluginDataSnapshot(dataSnapshot);
              deps.store.record({
                id: crypto.randomUUID(),
                type: 'plugin.upgrade.rolled-back',
                actor: 'system',
                message: `[${ctx.id}] 升级后健康观察窗内异常退出，已原子双回滚代码与 data.db 快照`,
                createdAt: new Date().toISOString(),
              });
              deps.onChange();
            }),
        });
      // 脱离创建观察窗时的 ALS 持锁快照，防定时器回调调 runLocked 时误触 PLUGIN_LOCK_REENTRANT
      const rawWatch = deps.runDetached ? deps.runDetached(createWatch) : createWatch();
      const guardedWatch = {
        promise: rawWatch.promise,
        cancel: () => {
          watchCancelled = true;
          rawWatch.cancel();
          if (!watchSettled && !cancelCleanupStarted) {
            cancelCleanupStarted = true;
            void cleanupBackupAndSnapshot().catch((err: unknown) => {
              console.warn(
                `[plugins:commit] 取消观察窗后清理备份失败 ${ctx.id}:`,
                err instanceof Error ? err.message : String(err),
              );
            });
          }
        },
      };
      deps.onHealthWatchCreated?.(ctx.id, guardedWatch);
    } else {
      if (ctx.existed) await rm(ctx.backup, { recursive: true, force: true });
      await cleanupPluginDataSnapshot(dataSnapshot);
    }
    // PB5 (PW1)：若 update 结束时插件未处于 running 态（如提权停用），回退其托管的环境代理/CA
    if (deps.statusOf(ctx.id).status !== 'running' && deps.restoreProxiesForPlugin) {
      await deps.restoreProxiesForPlugin(ctx.id, 'update').catch((error) => {
        console.warn(
          `[plugins:update] 回退插件 ${ctx.id} 托管配置失败:`,
          error instanceof Error ? error.message : error,
        );
      });
    }
    deps.invalidateMetadataCache(ctx.id);
    deps.onChange();
    recordCommitAuditEvents(ctx, deps.store);
    return deps.one(ctx.id);
  } catch (error) {
    await rollbackFailedCommit(ctx, deps, dataSnapshot);
    await cleanupPluginDataSnapshot(dataSnapshot);
    throw error;
  }
}
