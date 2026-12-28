/**
 * 插件实例激活装配器：承载摘要复验、存储/设置初始化、`guardedHostCall` 实例存活守卫
 * 与 `HostRuntime` / `SandboxRuntime` 构造启动（从 `lifecycle.ts` 拆出以控制单文件物理行数）。
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { EnvironmentManager } from '../environments.ts';
import type { Store } from '../store.ts';
import { ignoreExpectedCleanupError } from '../../shared/expected-error.ts';
import type { Permission } from '../../shared/permissions.ts';
import { createHandlers, dispatchHostCall } from './api/index.ts';
import type { HostHandler } from './api/types.ts';
import type { PluginApprovalGate } from './approval-gate.ts';
import { currentCaller, currentEnvironmentId, currentLeaseId, runWithPluginContext } from './call-context.ts';
import type { PluginEventBus } from './event-bus.ts';
import { assertPluginStylesExist, hashPluginDir, pluginError } from './installer-fs.ts';
import type { NetGuardOptions, RawTransportRequest, RawTransportResponse } from './net-guard.ts';
import type { PluginPackage } from './package.ts';
import { filterOwnedExternalPids, readProcessTable, type PsProcessEntry } from './process-table.ts';
import type { PluginState } from './registry.ts';
import type { LogLevel, PluginCrashInfo, PluginRuntimeAdapter } from './runtime-base.ts';
import { HOST_BOOTSTRAP, HostRuntime } from './runtime-host.ts';
import { SANDBOX_BOOTSTRAP, SandboxRuntime } from './runtime-sandbox.ts';
import type { PluginSettings } from './settings.ts';
import { PluginStorage } from './storage.ts';

export interface ActivePluginInstance {
  instanceId: string;
  adapter: PluginRuntimeAdapter;
  storage: PluginStorage;
  settings: PluginSettings;
  handlers: Record<string, HostHandler>;
  permissions: ReadonlySet<Permission>;
  startedAt: number;
  disposing?: boolean;
  disposed: boolean;
}

export class CancelledActivationError extends Error {
  constructor() {
    super('activation cancelled');
    this.name = 'CancelledActivationError';
  }
}

export interface ActivationHostContext {
  root: string;
  hostBootstrapPath: string;
  sandboxBootstrapPath: string;
  manager: EnvironmentManager;
  store: Store;
  db: DatabaseSync;
  eventBus: PluginEventBus;
  approvalGate?: PluginApprovalGate;
  netGuard?: NetGuardOptions;
  proxyFetch?: (
    envId: string,
    req: RawTransportRequest,
  ) => Promise<{ response: RawTransportResponse; cleanup?: () => Promise<void> }>;
  getState: () => PluginState;
  dirFor: (id: string) => string;
  settingsFor: (id: string, pkg?: PluginPackage) => Promise<PluginSettings>;
  log: (id: string, level: LogLevel, message: string) => Promise<void>;
  onSignal: (pluginId: string, channel: string, payload: unknown) => void;
  isDisposed: () => boolean;
  currentEpoch: (id: string) => number;
  setDeclaredPermissions: (id: string, permissions: ReadonlySet<Permission>) => void;
  requirePermission: (id: string, permission: Permission) => void;
  withLease: <T>(
    id: string,
    envId: string,
    fn: (leaseId: string) => Promise<T>,
    existingLeaseId?: string,
  ) => Promise<T>;
  reportExternalPids: (
    id: string,
    runtime: 'sandbox' | 'host',
    rawPids: unknown,
  ) => Promise<{ accepted: number[]; rejected: unknown[] }>;
  ensureBootstraps: () => Promise<void>;
  onCrash: (id: string, instance: ActivePluginInstance, info: PluginCrashInfo) => void;
  onRecycle: (id: string, instance: ActivePluginInstance) => void;
}

function buildGuardedHostCall(
  id: string,
  expectedEpoch: number,
  handlers: Record<string, HostHandler>,
  ctx: ActivationHostContext,
  getActiveRef: () => ActivePluginInstance | undefined,
) {
  return (
    callPath: string,
    args: unknown[],
    context: {
      environmentId?: string;
      leaseId?: string;
      caller?: 'ui' | 'agent';
      signal?: AbortSignal;
      deadlineAt?: number;
    },
  ) => {
    const assertInstanceAlive = (): void => {
      const activeRef = getActiveRef();
      if (ctx.isDisposed() || !activeRef || activeRef.disposed) {
        throw Object.assign(new Error(`PLUGIN_INSTANCE_DISPOSED: 插件 ${id} 实例已停用或被替换`), {
          code: 'PLUGIN_INSTANCE_DISPOSED',
        });
      }
      // 销毁阶段仅允许 storage.*/log.* 收尾持久化，硬阻断对外副作用（environment/browser/events/signal）
      if (activeRef.disposing) {
        if (!callPath.startsWith('storage.') && !callPath.startsWith('log.')) {
          throw Object.assign(new Error(`PLUGIN_INSTANCE_DISPOSED: 插件 ${id} 正在销毁，拒绝执行 ${callPath}`), {
            code: 'PLUGIN_INSTANCE_DISPOSED',
          });
        }
        return;
      }
      if (ctx.currentEpoch(id) !== expectedEpoch) {
        throw Object.assign(new Error(`PLUGIN_INSTANCE_DISPOSED: 插件 ${id} 实例已停用或被替换`), {
          code: 'PLUGIN_INSTANCE_DISPOSED',
        });
      }
    };
    assertInstanceAlive();
    return runWithPluginContext(
      {
        pluginId: id,
        environmentId: context.environmentId,
        leaseId: context.leaseId,
        caller: context.caller,
        signal: context.signal,
        deadlineAt: context.deadlineAt,
      },
      () => {
        assertInstanceAlive();
        return dispatchHostCall(handlers, callPath, args);
      },
    );
  };
}

async function createRuntimeAdapter(
  pkg: PluginPackage,
  dir: string,
  ctx: ActivationHostContext,
  callbacks: {
    log: (level: LogLevel, message: string) => void;
    onCrash: (info: PluginCrashInfo) => void;
    onRecycle: () => void;
    onHostCall: ReturnType<typeof buildGuardedHostCall>;
  },
): Promise<PluginRuntimeAdapter> {
  if (pkg.runtime === 'host') {
    if (!pkg.host) pluginError('PLUGIN_PACKAGE_INVALID', 'runtime=host 的插件必须声明 host 入口');
    await ctx.ensureBootstraps();
    return new HostRuntime({
      pluginId: pkg.id,
      entryPath: path.join(dir, pkg.host),
      bootstrapPath: ctx.hostBootstrapPath,
      ...callbacks,
    });
  }
  if (!pkg.server) pluginError('PLUGIN_PACKAGE_INVALID', 'runtime=sandbox 的插件必须声明 server 入口');
  await ctx.ensureBootstraps();
  const entryPath = path.join(dir, pkg.server);
  const code = await readFile(entryPath, 'utf8');
  return new SandboxRuntime({
    pluginId: pkg.id,
    entryPath,
    code,
    bootstrapPath: ctx.sandboxBootstrapPath,
    ...callbacks,
  });
}

/** 创建并启动插件运行时实例（失败时自动销毁已创建的 adapter 并关闭 SQLite 存储句柄）。 */
export async function createActivePlugin(
  pkg: PluginPackage,
  instanceId: string,
  expectedEpoch: number,
  ctx: ActivationHostContext,
): Promise<ActivePluginInstance> {
  const id = pkg.id;
  const dir = ctx.dirFor(id);
  let storageToClose: PluginStorage | undefined;
  let adapterToDispose: PluginRuntimeAdapter | undefined;
  const assertAlive = (): void => {
    if (ctx.isDisposed() || ctx.currentEpoch(id) !== expectedEpoch || !ctx.getState().enabled.includes(id)) {
      throw new CancelledActivationError();
    }
  };
  try {
    assertAlive();
    const install = ctx.getState().installs[id];
    await assertPluginStylesExist(dir, pkg.styles);
    if (!install?.devLinkPath) {
      const recorded = install?.digest;
      const actual = await hashPluginDir(dir);
      assertAlive();
      if (recorded && recorded !== actual) {
        throw Object.assign(new Error('插件目录内容与安装时不一致（摘要不符），请重新安装'), {
          code: 'PLUGIN_DIGEST_MISMATCH',
        });
      }
    }

    const dataDir = path.join(path.dirname(ctx.root), 'plugin-data', id);
    const storage = new PluginStorage({ dir, dataDir, pluginId: id, db: ctx.db });
    storageToClose = storage;
    await storage.load();
    ctx.setDeclaredPermissions(id, new Set(pkg.permissions));
    const settings = await ctx.settingsFor(id, pkg);
    // 仅在激活阶段预热解密 secret（list/decorate 热路径永不解密，H4）
    settings.warmSecrets(pkg.contributes.settings);
    assertAlive();

    const handlers = createHandlers({
      pluginId: id,
      runtime: pkg.runtime,
      currentEnvironmentId,
      currentCaller,
      require: (permission) => ctx.requirePermission(id, permission),
      manager: ctx.manager,
      storage,
      settings,
      descriptors: pkg.contributes.settings,
      record: (type, message, actor) => {
        ctx.store.record({
          id: crypto.randomUUID(),
          type,
          actor: actor ?? (currentCaller() === 'ui' ? 'human' : 'agent'),
          message: `[${id}] ${message}`,
          createdAt: new Date().toISOString(),
        });
      },
      log: (level, message) => void ctx.log(id, level, message),
      signal: (channel, payload) => ctx.onSignal(id, channel, payload),
      withLease: (envId, fn) => ctx.withLease(id, envId, fn, currentLeaseId()),
      subscribeEvents: (rawFilter) => ctx.eventBus.subscribe(id, rawFilter, instanceId),
      unsubscribeEvents: (subscriptionId) => {
        ctx.eventBus.unsubscribe(id, subscriptionId);
      },
      reportExternalPids: (rawPids) => ctx.reportExternalPids(id, pkg.runtime, rawPids),
      approvalGate: ctx.approvalGate,
      getAppSettings: () => ctx.store.appSettings(),
      netGuard: ctx.netGuard,
      proxyFetch: ctx.proxyFetch,
    });

    const log = (level: LogLevel, message: string) => void ctx.log(id, level, message);
    let activeRef: ActivePluginInstance | undefined;
    const onHostCall = buildGuardedHostCall(id, expectedEpoch, handlers, ctx, () => activeRef);
    const adapter = await createRuntimeAdapter(pkg, dir, ctx, {
      log,
      onCrash: (info) => {
        if (activeRef) ctx.onCrash(id, activeRef, info);
      },
      onRecycle: () => {
        if (activeRef) ctx.onRecycle(id, activeRef);
      },
      onHostCall,
    });

    activeRef = {
      instanceId,
      adapter,
      storage,
      settings,
      handlers,
      permissions: new Set(pkg.permissions),
      startedAt: Date.now(),
      disposing: false,
      disposed: false,
    };

    assertAlive();
    adapterToDispose = adapter;
    await adapter.start();
    assertAlive();
    adapterToDispose = undefined;
    return activeRef;
  } catch (error) {
    if (adapterToDispose) {
      await adapterToDispose.dispose('error').catch((err: unknown) => {
        ignoreExpectedCleanupError(err, 'already-closed', { context: `plugins:disposeOnActivateFail:${id}` });
      });
    }
    storageToClose?.close();
    throw error;
  }
}

export async function writeRuntimeBootstraps(hostBootstrapPath: string, sandboxBootstrapPath: string): Promise<void> {
  await mkdir(path.dirname(hostBootstrapPath), { recursive: true });
  await Promise.all([writeFile(hostBootstrapPath, HOST_BOOTSTRAP), writeFile(sandboxBootstrapPath, SANDBOX_BOOTSTRAP)]);
}

export async function verifyAndFilterExternalPids(params: {
  id: string;
  runtime: 'sandbox' | 'host';
  rawPids: unknown;
  expectedEpoch: number;
  startActive: ActivePluginInstance | undefined;
  readTable?: () => Promise<PsProcessEntry[]>;
  isStillValid: () => boolean;
}): Promise<{ apply: boolean; accepted: number[]; rejected: unknown[] }> {
  if (params.runtime !== 'host') {
    pluginError('PLUGIN_RUNTIME_FORBIDDEN', '仅 runtime=host 插件允许上报外部进程 PID');
  }
  if (!Array.isArray(params.rawPids)) {
    pluginError('PLUGIN_BAD_REQUEST', 'reportExternalPids 需要 PID 数字数组');
  }
  if (params.rawPids.length > 32) {
    pluginError('PLUGIN_BAD_REQUEST', '单插件上报外部进程 PID 上限为 32 个');
  }
  if (params.rawPids.length === 0) {
    return { apply: true, accepted: [], rejected: [] };
  }
  const table = await (params.readTable ? params.readTable() : readProcessTable());
  if (!params.startActive || !params.isStillValid()) {
    return { apply: false, accepted: [], rejected: [] };
  }
  const currentUid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  const { accepted, rejected } = filterOwnedExternalPids(params.rawPids as number[], table, currentUid, process.pid);
  return { apply: true, accepted, rejected };
}

export function resolveCrashCount(
  prev: { count: number; lastAt: number } | undefined,
  startedAt: number,
  now: number,
  resetWindowMs: number,
): number {
  const ranHealthy = now - startedAt >= resetWindowMs;
  return !prev || ranHealthy ? 1 : prev.count + 1;
}
