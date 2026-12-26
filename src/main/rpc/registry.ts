/**
 * 统一 RPC 注册表与派发器。
 *
 * 将原本分裂在 `rpc-methods.ts` 与 `rpc-dispatch.ts` 的能力清单、唤醒条件、
 * 写/输入/弹窗门控与处理器收敛为单一事实源 `RPC_REGISTRY`，彻底消除契约漂移与 `as never` 绕过。
 * 本模块仅使用 type-only Electron 引用，可由 `node --test` 直接加载测试。
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { ignoreExpectedCleanupError } from '../../shared/expected-error.ts';
import {
  evaluateRpcCompatibility,
  isMutatingRpcMethod,
  MIN_COMPATIBLE_RPC_PROTOCOL,
  RPC_PROTOCOL_VERSION,
  type RpcCompatibilityResult,
} from '../../shared/rpc-protocol.ts';
import type {
  LeaseDenialReason,
  RpcErrorDetails,
  RpcRequest,
  RpcResponse,
  SpaceId,
  TabRef,
} from '../../shared/types.ts';
import { resolveErrorDetails } from '../browser/ops/remedy.ts';
import { browserRpcEndpoints } from './browser.ts';
import { envRpcEndpoints } from './env.ts';
import { netRpcEndpoints } from './net.ts';
import { pluginRpcEndpoints } from './plugin.ts';
import { storageRpcEndpoints } from './storage.ts';
import { systemRpcEndpoints } from './system.ts';
import { resolveRepoPath } from '../runtime-path.ts';
import { RpcError, type DispatchDeps, type RpcContext, type RpcEndpointDef, type RpcMethodMeta } from './types.ts';

export { RpcError, type DispatchDeps, type RpcEndpointDef, type RpcGate, type RpcMethodMeta } from './types.ts';

export interface DispatchOptions {
  /** 客户端显式声明的 RPC 协议版本号；缺省时按兼容旧版 CLI 放行。 */
  protocolVersion?: unknown;
  /** 可覆盖服务端声明的最低兼容客户端协议版本（默认 MIN_COMPATIBLE_RPC_PROTOCOL）。 */
  minCompatibleClientProtocol?: number;
  /** RPC 连接级取消信号与连接标识（供审批卡撤回与 prepare 限流）。 */
  signal?: AbortSignal;
  deadlineAt?: number;
  connectionKey?: string;
}

export type VersionedRpcResponse = RpcResponse & {
  protocolVersion: number;
  minCompatibleClientProtocol: number;
  protocolWarning?: string;
};

type DispatchDepsWithVersion = DispatchDeps & { appVersion?: string };

const SAFE_DIAGNOSTIC_READ_METHODS = new Set(['system.handshake', 'env.status', 'rpc.methods', 'ping']);

let cachedFallbackVersion: string | undefined;

function readFallbackAppVersion(): string {
  if (cachedFallbackVersion) return cachedFallbackVersion;
  try {
    const pkgPath = resolveRepoPath(['package.json']);
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: unknown };
    if (typeof pkg.version === 'string' && pkg.version.trim()) {
      cachedFallbackVersion = pkg.version.trim();
      return cachedFallbackVersion;
    }
  } catch (err) {
    ignoreExpectedCleanupError(err, 'enoent', { context: 'rpc:registry:fallbackVersion' });
  }
  return '0.0.0';
}

async function readBundledSkillsVersion(skillSourceDir: string | undefined): Promise<string> {
  if (!skillSourceDir) return 'unknown';
  try {
    const content = await readFile(path.join(skillSourceDir, 'warren', 'SKILL.md'), 'utf8');
    return createHash('sha256').update(content, 'utf8').digest('hex');
  } catch (err) {
    ignoreExpectedCleanupError(err, 'enoent', { context: 'rpc:registry:bundledSkillsVersion' });
    return 'unknown';
  }
}

async function readInstalledPluginsSummary(
  plugins: DispatchDeps['plugins'],
): Promise<Array<{ id: string; name: string; version: string; enabled: boolean; status: string }>> {
  if (!plugins || typeof plugins.list !== 'function') return [];
  try {
    const items = await plugins.list();
    return items.map((item) => ({
      id: item.id,
      name: item.name,
      version: item.version,
      enabled: item.enabled,
      status: item.status,
    }));
  } catch (err) {
    console.warn('[rpc:registry] readInstalledPluginsSummary failed:', err);
    return [];
  }
}

/** 评估入站 RPC 请求协议版本兼容性（服务端视角同时拦截过旧客户端与高于服务端的客户端）。 */
export function evaluateIncomingRpcProtocol(
  rawClientProtocol: unknown,
  minCompatibleClientProtocol: number = MIN_COMPATIBLE_RPC_PROTOCOL,
): RpcCompatibilityResult {
  const clientProtocol = typeof rawClientProtocol === 'number' ? rawClientProtocol : Number.NaN;
  const base = evaluateRpcCompatibility({
    clientProtocol,
    serverProtocol: RPC_PROTOCOL_VERSION,
    minCompatibleServerProtocol: MIN_COMPATIBLE_RPC_PROTOCOL,
    minCompatibleClientProtocol,
  });
  if (!base.compatible) return base;
  if (clientProtocol > RPC_PROTOCOL_VERSION) {
    return {
      compatible: false,
      clientProtocol,
      serverProtocol: RPC_PROTOCOL_VERSION,
      reason: 'server-too-old',
      message: `warren CLI 协议版本 v${clientProtocol} 高于运行中的 Warren 核心协议版本 v${RPC_PROTOCOL_VERSION}。`,
      remedy: '请升级并重启 Warren 桌面端应用，或在设置「Agent 接入」中重新安装匹配的命令行工具。',
    };
  }
  return base;
}

function buildProtocolMismatchError(
  compat: RpcCompatibilityResult,
  method: string,
  minCompatibleClientProtocol: number = MIN_COMPATIBLE_RPC_PROTOCOL,
): RpcError & {
  reason?: RpcCompatibilityResult['reason'];
} {
  const err = new RpcError('PROTOCOL_MISMATCH', `${compat.message ?? 'RPC 协议版本不兼容'}（已拒绝执行 ${method}）`, {
    hint: compat.remedy ?? '请升级并重启 Warren 桌面端应用，或在设置「Agent 接入」中修复命令行工具。',
    remedy: 'warren env status',
    data: {
      clientProtocol: Number.isFinite(compat.clientProtocol) ? compat.clientProtocol : null,
      serverProtocol: RPC_PROTOCOL_VERSION,
      minCompatibleClientProtocol,
      ...(compat.reason ? { reason: compat.reason } : {}),
    },
  }) as RpcError & { reason?: RpcCompatibilityResult['reason'] };
  if (compat.reason) err.reason = compat.reason;
  return err;
}

const baseEndpoints: Record<string, RpcEndpointDef> = {
  ...systemRpcEndpoints,
  ...envRpcEndpoints,
  ...browserRpcEndpoints,
  ...netRpcEndpoints,
  ...storageRpcEndpoints,
  ...pluginRpcEndpoints,
};

export const RPC_REGISTRY: Readonly<Record<string, RpcEndpointDef>> = {
  ...baseEndpoints,
  'system.handshake': {
    kind: 'read',
    summary: '执行 CLI 与桌面端核心的 RPC 协议版本与能力握手',
    params: ['clientProtocolVersion?'],
    gate: 'none',
    handler: async (ctx) => {
      const ext = ctx.deps as DispatchDepsWithVersion;
      const appVersion = ext.appVersion ?? readFallbackAppVersion();
      const [bundledSkillsVersion, installedPlugins] = await Promise.all([
        readBundledSkillsVersion(ext.skillSourceDir),
        readInstalledPluginsSummary(ext.plugins),
      ]);
      const clientRaw = ctx.params.clientProtocolVersion;
      const clientCompat = clientRaw !== undefined ? evaluateIncomingRpcProtocol(clientRaw) : undefined;
      return {
        appVersion,
        rpcProtocolVersion: RPC_PROTOCOL_VERSION,
        serverProtocolVersion: RPC_PROTOCOL_VERSION,
        minCompatibleProtocol: MIN_COMPATIBLE_RPC_PROTOCOL,
        minCompatibleClientProtocol: MIN_COMPATIBLE_RPC_PROTOCOL,
        bundledSkillsVersion,
        installedPlugins,
        ...(clientCompat
          ? {
              compatible: clientCompat.compatible,
              ...(clientCompat.reason ? { reason: clientCompat.reason } : {}),
              ...(clientCompat.message ? { message: clientCompat.message } : {}),
              ...(clientCompat.remedy ? { remedy: clientCompat.remedy } : {}),
            }
          : {}),
      };
    },
  },
  'rpc.methods': {
    kind: 'read',
    summary: '列出所有可用 RPC 方法与参数',
    params: ['name?'],
    gate: 'read',
    handler: (ctx) => findRpcMethods(ctx.optStr('name')),
  },
};

export const RPC_METHODS: readonly RpcMethodMeta[] = Object.entries(RPC_REGISTRY).map(([name, def]) => ({
  name,
  kind: def.kind,
  summary: def.summary,
  params: def.params,
}));

export function findRpcMethods(query?: string): RpcMethodMeta[] {
  const q = query?.trim().toLowerCase();
  if (!q) return [...RPC_METHODS];
  return RPC_METHODS.filter((m) => m.name.toLowerCase().includes(q) || m.summary.toLowerCase().includes(q));
}

function buildContext(
  deps: DispatchDeps,
  method: string,
  params: Record<string, unknown>,
  options?: DispatchOptions,
): RpcContext {
  const str = (key: string): string => {
    const value = params[key];
    if (typeof value !== 'string' || !value) throw new RpcError('BAD_REQUEST', `missing string param: ${key}`);
    return value;
  };
  const optStr = (key: string): string | undefined =>
    typeof params[key] === 'string' ? (params[key] as string) : undefined;
  const num = (key: string): number | undefined =>
    typeof params[key] === 'number' && Number.isFinite(params[key]) ? (params[key] as number) : undefined;
  const reqNum = (key: string): number => {
    const value = num(key);
    if (value === undefined) throw new RpcError('BAD_REQUEST', `missing number param: ${key}`);
    return value;
  };
  const tabRef = (key: string): TabRef => {
    const value = params[key];
    if (typeof value === 'number' || (typeof value === 'string' && value)) return value;
    throw new RpcError('BAD_REQUEST', `missing tab ref param: ${key}`);
  };
  const tab: TabRef | undefined =
    typeof params.tabId === 'number' || (typeof params.tabId === 'string' && params.tabId)
      ? (params.tabId as TabRef)
      : undefined;
  const leaseId = typeof params.leaseId === 'string' ? params.leaseId : undefined;
  const space: SpaceId = params.space === 'person' ? 'person' : 'agent';

  const assertWritable = (envId?: string): string => {
    const id = envId ?? str('id');
    deps.manager.assertWritable(id, leaseId, space);
    return id;
  };

  const controller = (envId?: string) => deps.manager.controllerFor(envId ?? str('id'), tab, space);

  const runWithInput: RpcContext['runWithInput'] = async (id, fn) => {
    const c = controller(id);
    return deps.manager.withInputContext(id, space, tab, async () => {
      if (params.autoDialog === 'accept') {
        await c.acceptDialog().catch((err: unknown) => {
          console.warn('[rpc:registry] autoDialog accept failed:', err);
        });
      } else if (params.autoDialog === 'dismiss') {
        await c.dismissDialog().catch((err: unknown) => {
          console.warn('[rpc:registry] autoDialog dismiss failed:', err);
        });
      } else if (typeof c.handleAutoDialogIfNeeded === 'function') await c.handleAutoDialogIfNeeded();
      c.assertNoDialog();
      return fn(c);
    });
  };

  return {
    deps,
    method,
    params,
    space,
    leaseId,
    tab,
    signal: options?.signal,
    deadlineAt:
      options?.deadlineAt ??
      (typeof params.deadlineAt === 'number' && Number.isFinite(params.deadlineAt) ? params.deadlineAt : undefined),
    connectionKey: options?.connectionKey,
    str,
    optStr,
    num,
    reqNum,
    tabRef,
    controller,
    assertWritable,
    runWithInput,
  };
}

const ENV_SCOPED_COMMAND_PREFIXES = ['browser.', 'net.', 'flow.', 'evidence.', 'tab.', 'extension.', 'exec.'];

function isEnvScopedCommand(method: string): boolean {
  if (ENV_SCOPED_COMMAND_PREFIXES.some((prefix) => method.startsWith(prefix))) return true;
  return method === 'debug.point' || method === 'debug.sendInput';
}

export async function dispatchRpc(
  deps: DispatchDeps,
  method: string,
  params: Record<string, unknown>,
  options?: DispatchOptions,
): Promise<unknown> {
  const endpoint = RPC_REGISTRY[method];
  if (!endpoint) throw new RpcError('METHOD_NOT_FOUND', `unknown method: ${method}`);

  // 协议版本门控必须在 wake / beginCommand / assertWritable / handler 之前拦截写操作
  if (
    options &&
    Object.prototype.hasOwnProperty.call(options, 'protocolVersion') &&
    options.protocolVersion !== undefined
  ) {
    const compat = evaluateIncomingRpcProtocol(options.protocolVersion, options.minCompatibleClientProtocol);
    if (!compat.compatible) {
      const isMutating =
        endpoint.kind === 'change' || (!SAFE_DIAGNOSTIC_READ_METHODS.has(method) && isMutatingRpcMethod(method));
      if (isMutating) {
        throw buildProtocolMismatchError(compat, method, options.minCompatibleClientProtocol);
      }
    }
  }

  const targetEnvId = typeof params.id === 'string' && params.id ? params.id : undefined;
  const shouldTrackCommand = Boolean(targetEnvId && isEnvScopedCommand(method));
  const trackMgr = deps.manager as {
    beginCommand?: (id: string) => void;
    endCommand?: (id: string) => void;
  };
  if (shouldTrackCommand && targetEnvId && typeof trackMgr.beginCommand === 'function') {
    trackMgr.beginCommand(targetEnvId);
  }
  try {
    if (endpoint.wake && targetEnvId) {
      const wasDormant = deps.manager.isDormant(targetEnvId);
      if (wasDormant) deps.manager.wake(targetEnvId);
      const syncMgr = deps.manager as {
        isNetworkSynced?: (id: string) => boolean;
        ensureNetworkSynced?: (id: string) => Promise<void>;
      };
      const status = deps.manager.get?.(targetEnvId)?.status;
      const alreadySynced = typeof syncMgr.isNetworkSynced === 'function' && syncMgr.isNetworkSynced(targetEnvId);
      if (
        typeof syncMgr.ensureNetworkSynced === 'function' &&
        !alreadySynced &&
        (wasDormant || status === 'running' || status === 'starting')
      ) {
        await syncMgr.ensureNetworkSynced(targetEnvId);
      }
    }

    const ctx = buildContext(deps, method, params, options);
    switch (endpoint.gate) {
      case 'write':
      case 'dialog':
        ctx.assertWritable();
        return await endpoint.handler(ctx);
      case 'input': {
        const id = ctx.assertWritable();
        return await ctx.runWithInput(id, () => endpoint.handler(ctx));
      }
      case 'tab':
        if (ctx.space === 'agent') ctx.assertWritable();
        return await endpoint.handler(ctx);
      case 'read':
      case 'none':
      case 'custom':
        return await endpoint.handler(ctx);
    }
  } finally {
    if (shouldTrackCommand && targetEnvId && typeof trackMgr.endCommand === 'function') {
      trackMgr.endCommand(targetEnvId);
    }
  }
}

/** 处理单行 Unix Socket JSON-RPC 请求并返回带服务端协议版本字段的响应（供 RpcServer 与无头测试共用）。 */
export async function handleRpcRequestLine(
  deps: DispatchDeps,
  token: string,
  line: string,
  options?: {
    minCompatibleClientProtocol?: number;
    signal?: AbortSignal;
    deadlineAt?: number;
    connectionKey?: string;
  },
): Promise<VersionedRpcResponse> {
  const versionMeta = {
    protocolVersion: RPC_PROTOCOL_VERSION,
    minCompatibleClientProtocol: options?.minCompatibleClientProtocol ?? MIN_COMPATIBLE_RPC_PROTOCOL,
  };
  let request: RpcRequest & { token?: string; protocolVersion?: unknown; deadlineAt?: unknown };
  try {
    request = JSON.parse(line);
  } catch {
    return { id: 'unknown', ok: false, ...versionMeta, error: { code: 'BAD_REQUEST', message: 'invalid JSON' } };
  }
  const hasProtocolVersion =
    request !== null &&
    typeof request === 'object' &&
    Object.prototype.hasOwnProperty.call(request, 'protocolVersion') &&
    request.protocolVersion !== undefined;
  const clientProtocolForCheck = hasProtocolVersion ? request.protocolVersion : 1;
  const protocolCompat = evaluateIncomingRpcProtocol(clientProtocolForCheck, versionMeta.minCompatibleClientProtocol);
  const reqDeadlineAt =
    options?.deadlineAt ??
    (typeof request?.deadlineAt === 'number' && Number.isFinite(request.deadlineAt) ? request.deadlineAt : undefined);
  try {
    if (request.token !== token) throw new RpcError('UNAUTHORIZED', 'invalid token');
    const result = await dispatchRpc(deps, request.method, request.params ?? {}, {
      protocolVersion: clientProtocolForCheck,
      minCompatibleClientProtocol: versionMeta.minCompatibleClientProtocol,
      signal: options?.signal,
      deadlineAt: reqDeadlineAt,
      connectionKey: options?.connectionKey,
    });
    return {
      id: request.id,
      ok: true,
      ...versionMeta,
      ...(protocolCompat && !protocolCompat.compatible
        ? { protocolWarning: `${protocolCompat.message ?? 'RPC 协议版本不兼容'} ${protocolCompat.remedy ?? ''}`.trim() }
        : {}),
      result,
    };
  } catch (error) {
    const err = error as Error & {
      code?: string;
      reason?: LeaseDenialReason;
      expiredAt?: number;
      details?: RpcErrorDetails;
    };
    const envId = typeof request.params?.id === 'string' ? request.params.id : undefined;
    const details = resolveErrorDetails(err, { envId, code: err.code ?? 'INTERNAL', reason: err.reason });
    return {
      id: request.id,
      ok: false,
      ...versionMeta,
      error: {
        code: err.code ?? 'INTERNAL',
        message: err.message,
        retryable: err.code === 'ENV_BUSY',
        ...(err.reason ? { reason: err.reason } : {}),
        ...(err.expiredAt === undefined ? {} : { expiredAt: err.expiredAt }),
        ...(details ? { details } : {}),
      },
    };
  }
}
