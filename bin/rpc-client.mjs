/**
 * CLI Unix Socket RPC 客户端与租约生命周期管理（续租、等待取权、withLease 兜底释放）。
 */
import { readFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { computeRpcTimeoutMs } from './output-guard.mjs';
import { warrenPaths } from './paths.mjs';

const DEFAULT_CALL_TIMEOUT_MS = Number(process.env.WARREN_TIMEOUT_MS ?? 60_000);

export const RPC_PROTOCOL_VERSION = 2;
export const MIN_COMPATIBLE_RPC_PROTOCOL = 1;

const READ_ONLY_RPC_METHODS = new Set([
  'browser.a11y',
  'browser.console',
  'browser.detectLoginFields',
  'browser.diff',
  'browser.downloadStatus',
  'browser.events',
  'browser.frame.list',
  'browser.get',
  'browser.highlight',
  'browser.info',
  'browser.is',
  'browser.network',
  'browser.react',
  'browser.read',
  'browser.readBatch',
  'browser.screenshot',
  'browser.snapshot',
  'browser.vitals',
  'browser.waitFor',
  'browser.waitForEvent',
  'browser.waitForFunction',
  'browser.waitForLoadState',
  'browser.waitForSelector',
  'browser.waitForTimeout',
  'browser.waitForURL',
  'browser.webmcp.list',
  'debug.layout',
  'debug.point',
  'env.doctor',
  'env.egress',
  'env.get',
  'env.list',
  'env.status',
  'env.telemetryStats',
  'events.list',
  'events.since',
  'exec.state.get',
  'extension.list',
  'flow.list',
  'flow.run',
  'flow.show',
  'flow.steps',
  'group.list',
  'net.body',
  'net.hits',
  'net.rules',
  'notes.get',
  'notes.list',
  'ping',
  'plugin.list',
  'plugin.logs',
  'plugin.readSkill',
  'rpc.methods',
  'settings.get',
  'skills.compose',
  'skills.plugin',
  'skills.status',
  'system.handshake',
  'system.memory',
  'system.safeModeStatus',
  'tab.list',
]);

function isPositiveInteger(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1;
}

/** 与 src/shared/rpc-protocol.ts 保持一致（由 tests/w5-updater-cli-release.test.ts 锁定）。 */
export function isMutatingRpcMethod(method) {
  return !READ_ONLY_RPC_METHODS.has(String(method ?? '').trim());
}

/**
 * 与 src/shared/rpc-protocol.ts 保持一致（由 tests/w5-updater-cli-release.test.ts 锁定）。
 * @param {{ clientProtocol: number, serverProtocol?: number | null, minCompatibleServerProtocol?: number | null, minCompatibleClientProtocol?: number | null }} input
 */
export function evaluateRpcCompatibility({
  clientProtocol,
  serverProtocol,
  minCompatibleServerProtocol = MIN_COMPATIBLE_RPC_PROTOCOL,
  minCompatibleClientProtocol,
}) {
  if (!isPositiveInteger(clientProtocol)) {
    return {
      compatible: false,
      clientProtocol,
      reason: 'invalid-protocol',
      message: `非法的 CLI 协议版本号：${String(clientProtocol)}`,
      remedy: '请在 Warren 桌面端设置「Agent 接入」中重新安装或修复命令行工具。',
    };
  }
  if (serverProtocol === undefined || serverProtocol === null) {
    const minServer =
      typeof minCompatibleServerProtocol === 'number' && isPositiveInteger(minCompatibleServerProtocol)
        ? minCompatibleServerProtocol
        : MIN_COMPATIBLE_RPC_PROTOCOL;
    if (minServer > 1) {
      return {
        compatible: false,
        clientProtocol,
        reason: 'server-too-old',
        message: `运行中的 Warren 核心未提供协议版本号，不满足最低要求 v${minServer}。`,
        remedy: '请升级并重启 Warren 桌面端应用。',
      };
    }
    return { compatible: true, clientProtocol };
  }
  if (!isPositiveInteger(serverProtocol)) {
    return {
      compatible: false,
      clientProtocol,
      reason: 'invalid-protocol',
      message: `非法的服务端 RPC 协议版本号：${String(serverProtocol)}`,
      remedy: '请重启 Warren 桌面端应用并确认 CLI 与应用版本匹配。',
    };
  }
  const minServer =
    typeof minCompatibleServerProtocol === 'number' && isPositiveInteger(minCompatibleServerProtocol)
      ? minCompatibleServerProtocol
      : MIN_COMPATIBLE_RPC_PROTOCOL;
  if (serverProtocol < minServer) {
    return {
      compatible: false,
      clientProtocol,
      serverProtocol,
      reason: 'server-too-old',
      message: `Warren 核心协议版本 v${serverProtocol} 过旧（当前 CLI 最低兼容 v${minServer}）。`,
      remedy: '请升级并重启 Warren 桌面端应用后再执行写入操作。',
    };
  }
  if (typeof minCompatibleClientProtocol === 'number' && isPositiveInteger(minCompatibleClientProtocol)) {
    if (clientProtocol < minCompatibleClientProtocol) {
      return {
        compatible: false,
        clientProtocol,
        serverProtocol,
        reason: 'client-too-old',
        message: `warren CLI 协议版本 v${clientProtocol} 过旧（当前核心最低兼容 v${minCompatibleClientProtocol}）。`,
        remedy: '请在 Warren 桌面端设置「Agent 接入」中点击「修复命令行链接」或更新 CLI。',
      };
    }
    return { compatible: true, clientProtocol, serverProtocol };
  }
  if (serverProtocol > clientProtocol) {
    return {
      compatible: false,
      clientProtocol,
      serverProtocol,
      reason: 'client-too-old',
      message: `warren CLI 协议版本 v${clientProtocol} 低于运行中的核心协议版本 v${serverProtocol}。`,
      remedy: '请在 Warren 桌面端设置「Agent 接入」中点击「修复命令行链接」或更新 CLI。',
    };
  }
  return { compatible: true, clientProtocol, serverProtocol };
}

function buildProtocolMismatchError(compat, method) {
  return Object.assign(new Error(`${compat.message ?? 'RPC 协议版本不兼容'}（已拒绝执行 ${method}）`), {
    code: 'PROTOCOL_MISMATCH',
    reason: compat.reason,
    details: {
      hint: compat.remedy ?? '请升级 Warren 桌面端应用或在设置「Agent 接入」中修复命令行工具。',
      remedy: 'warren env status',
      data: {
        clientProtocol: compat.clientProtocol,
        serverProtocol: compat.serverProtocol,
      },
    },
  });
}

const TAKEOVER_HINT = '当前环境已由人工接管，请停止写入并等待用户在桌面端交还控制权，切勿强抢。';

function enrichEnvBusyDetails(existing, reason, environmentId) {
  const hasAcquireRemedy = typeof existing.remedy === 'string' && /warren\s+env\s+acquire/i.test(existing.remedy);
  const hasAcquireHint = typeof existing.hint === 'string' && /warren\s+env\s+acquire/i.test(existing.hint);
  const remedy = !existing.remedy || hasAcquireRemedy ? 'warren env list' : existing.remedy;
  if (reason === 'user_takeover') {
    return {
      ...existing,
      hint: existing.hint && !hasAcquireHint ? existing.hint : TAKEOVER_HINT,
      remedy,
    };
  }
  const label = existing.data?.holderLabel;
  const ttl = existing.data?.remainingSec;
  const holderDesc = label ? `（标签：${label}${ttl ? `，剩余 ${ttl}s` : ''}）` : '';
  const autoHint = `当前环境由显式或并发租约持有${holderDesc}：若正是你刚才 acquire 的锁，请传入 --lease=<leaseId> 或先 warren env release ${environmentId} --lease=<leaseId>；若是其他 Agent 正在操作，请等待或在桌面端核对，切勿强抢。`;
  return {
    ...existing,
    hint: !existing.hint || hasAcquireHint ? autoHint : existing.hint,
    remedy,
  };
}

function enrichLeaseError(error, environmentId, { mode }) {
  void mode;
  if (!error || typeof error !== 'object') return error;
  const { code, reason } = error;
  const existing = error.details && typeof error.details === 'object' ? error.details : {};
  const hasAcquireRemedy = typeof existing.remedy === 'string' && /warren\s+env\s+acquire/i.test(existing.remedy);
  const hasAcquireHint = typeof existing.hint === 'string' && /warren\s+env\s+acquire/i.test(existing.hint);

  if (code === 'ENV_BUSY') {
    error.details = enrichEnvBusyDetails(existing, reason, environmentId);
    return error;
  }
  if (code === 'CONTROL_REVOKED' && reason === 'user_takeover') {
    error.details = {
      ...existing,
      hint: existing.hint && !hasAcquireHint ? existing.hint : TAKEOVER_HINT,
      remedy: !existing.remedy || hasAcquireRemedy ? 'warren env list' : existing.remedy,
    };
    return error;
  }
  const simpleFallbacks = {
    PROTOCOL_MISMATCH: {
      hint: '当前 warren CLI 与运行中的桌面端 RPC 协议不兼容，请在桌面端设置「Agent 接入」中修复命令行链接或升级桌面端。',
      remedy: 'warren env status',
    },
    APPROVAL_TIMEOUT: {
      hint: '等待人工批准超时；请在 Warren 窗口顶部横幅或巡检墙批准后再重试。',
      remedy: 'warren env list',
    },
    APPROVAL_DENIED: {
      hint: '人工拒绝了本次控制权请求；已立即退出，切勿反复抢锁。',
      remedy: 'warren env list',
    },
  };
  if (code === 'ENV_NOT_LEASED' && reason === 'expired') {
    error.details = {
      ...existing,
      hint:
        existing.hint ??
        `所持 --lease 已过期。请重新执行 warren env acquire ${environmentId} 获取新租约并更新 --lease，或改用单命令自动租约模式（省略 --lease）。`,
      remedy: existing.remedy ?? `warren env acquire ${environmentId}`,
    };
    return error;
  }
  const fallback = Object.hasOwn(simpleFallbacks, code) ? simpleFallbacks[code] : undefined;
  if (fallback) {
    error.details = { ...existing, hint: existing.hint ?? fallback.hint, remedy: existing.remedy ?? fallback.remedy };
  }
  return error;
}

export function createRpcClient({
  runtimeFile = path.join(warrenPaths().runtime, 'runtime.json'),
  callerLabel = 'warren',
  defaultTimeoutMs = DEFAULT_CALL_TIMEOUT_MS,
  clientProtocol = RPC_PROTOCOL_VERSION,
  minCompatibleServerProtocol = MIN_COMPATIBLE_RPC_PROTOCOL,
} = {}) {
  let runtime;
  let seq = 0;

  const runtimeInfo = () => {
    if (runtime) return runtime;
    try {
      runtime = JSON.parse(readFileSync(runtimeFile, 'utf8'));
      return runtime;
    } catch {
      throw Object.assign(new Error('找不到运行中的核心。请先启动桌面端：npm start'), { code: 'CORE_NOT_RUNNING' });
    }
  };

  function call(method, params = {}) {
    return new Promise((resolve, reject) => {
      let info;
      try {
        info = runtimeInfo();
      } catch (error) {
        reject(error);
        return;
      }
      if (isMutatingRpcMethod(method)) {
        const preflight = evaluateRpcCompatibility({
          clientProtocol,
          serverProtocol: info.rpcProtocolVersion,
          minCompatibleServerProtocol,
          minCompatibleClientProtocol: info.minCompatibleClientProtocol,
        });
        if (!preflight.compatible) {
          reject(buildProtocolMismatchError(preflight, method));
          return;
        }
      }
      const socket = net.connect(info.socketPath);
      let buffer = '';
      let settled = false;
      const id = String(++seq);
      const timeoutMs = computeRpcTimeoutMs(method, params, defaultTimeoutMs);
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn(value);
      };
      const timer = setTimeout(() => {
        socket.destroy();
        finish(reject, Object.assign(new Error(`RPC 超时 ${timeoutMs}ms: ${method}`), { code: 'TIMEOUT' }));
      }, timeoutMs);
      socket.on('connect', () =>
        socket.write(
          JSON.stringify({
            id,
            token: info.token,
            protocolVersion: clientProtocol,
            deadlineAt: Date.now() + timeoutMs,
            method,
            params,
          }) + '\n',
        ),
      );
      socket.on('data', (chunk) => {
        if (settled) return;
        buffer += chunk.toString('utf8');
        const index = buffer.indexOf('\n');
        if (index < 0) return;
        let message;
        try {
          message = JSON.parse(buffer.slice(0, index));
        } catch {
          socket.end();
          finish(reject, Object.assign(new Error('RPC 响应不是合法 JSON'), { code: 'BAD_RESPONSE' }));
          return;
        }
        socket.end();
        const responseServerProtocol = message.protocolVersion ?? message.result?.serverProtocolVersion;
        const minClient =
          message.minCompatibleClientProtocol ??
          message.result?.minCompatibleClientProtocol ??
          info.minCompatibleClientProtocol;
        if (message.ok) {
          if (method !== 'system.handshake' && isMutatingRpcMethod(method)) {
            const postCheck = evaluateRpcCompatibility({
              clientProtocol,
              serverProtocol: responseServerProtocol,
              minCompatibleServerProtocol,
              minCompatibleClientProtocol: minClient,
            });
            if (!postCheck.compatible) {
              finish(reject, buildProtocolMismatchError(postCheck, method));
              return;
            }
          }
          finish(resolve, message.result);
        } else {
          const err = Object.assign(new Error(message.error.message), {
            code: message.error.code,
            reason: message.error.reason,
            expiredAt: message.error.expiredAt,
            details: message.error.details,
          });
          finish(reject, err.code === 'PROTOCOL_MISMATCH' ? enrichLeaseError(err, '', { mode: 'explicit' }) : err);
        }
      });
      socket.on('error', (error) => finish(reject, error));
      socket.on('close', () => {
        if (!settled) {
          finish(reject, Object.assign(new Error(`RPC 连接意外关闭: ${method}`), { code: 'CONNECTION_CLOSED' }));
        }
      });
    });
  }

  async function handshake() {
    let info;
    try {
      info = runtimeInfo();
    } catch {
      return {
        connected: false,
        compatible: true,
        rpcProtocolVersion: clientProtocol,
        minCompatibleRpcProtocol: minCompatibleServerProtocol,
      };
    }
    try {
      const result = await call('system.handshake', {
        clientProtocolVersion: clientProtocol,
      });
      const serverProtocol = result?.serverProtocolVersion ?? result?.rpcProtocolVersion ?? info.rpcProtocolVersion;
      const minClient = result?.minCompatibleClientProtocol ?? info.minCompatibleClientProtocol;
      const compat = evaluateRpcCompatibility({
        clientProtocol,
        serverProtocol,
        minCompatibleServerProtocol,
        minCompatibleClientProtocol: minClient,
      });
      return {
        connected: true,
        handshakeSupported: true,
        ...(result?.appVersion ? { appVersion: result.appVersion } : {}),
        rpcProtocolVersion: clientProtocol,
        minCompatibleRpcProtocol: minCompatibleServerProtocol,
        ...(serverProtocol !== undefined ? { serverProtocolVersion: serverProtocol } : {}),
        ...(minClient !== undefined ? { minCompatibleClientProtocol: minClient } : {}),
        compatible: compat.compatible,
        ...(compat.reason ? { reason: compat.reason } : {}),
        ...(compat.message ? { message: compat.message } : {}),
        ...(compat.remedy ? { remedy: compat.remedy } : {}),
      };
    } catch (error) {
      const serverProtocol = info.rpcProtocolVersion;
      const minClient = info.minCompatibleClientProtocol;
      const compat = evaluateRpcCompatibility({
        clientProtocol,
        serverProtocol,
        minCompatibleServerProtocol,
        minCompatibleClientProtocol: minClient,
      });
      return {
        connected: error?.code !== 'CORE_NOT_RUNNING' && error?.code !== 'CONNECTION_CLOSED',
        handshakeSupported: false,
        rpcProtocolVersion: clientProtocol,
        minCompatibleRpcProtocol: minCompatibleServerProtocol,
        ...(serverProtocol !== undefined ? { serverProtocolVersion: serverProtocol } : {}),
        ...(minClient !== undefined ? { minCompatibleClientProtocol: minClient } : {}),
        compatible: compat.compatible,
        ...(compat.reason ? { reason: compat.reason } : {}),
        ...(compat.message ? { message: compat.message } : {}),
        ...(compat.remedy ? { remedy: compat.remedy } : {}),
      };
    }
  }

  function startLeaseRenewer(environmentId, leaseId, expiresAt) {
    // 兼容旧双参数调用（environmentId, expiresAt）
    let resolvedLeaseId = typeof leaseId === 'string' ? leaseId : undefined;
    let resolvedExpiresAt = typeof leaseId === 'number' ? leaseId : expiresAt;
    let stopped = false;
    let timer;
    const schedule = (until) => {
      const target = typeof until === 'number' && Number.isFinite(until) ? until : Date.now() + 60_000;
      const delay = Math.max(1000, Math.floor((target - Date.now()) / 2));
      timer = setTimeout(() => {
        if (!resolvedLeaseId) {
          stopped = true;
          return;
        }
        void call('env.renew', { id: environmentId, leaseId: resolvedLeaseId })
          .then((lease) => {
            if (!stopped) schedule(lease.expiresAt ?? lease.leaseExpiresAt ?? Date.now() + 60_000);
          })
          .catch((error) => {
            stopped = true;
            const reason = error?.reason ? `（reason=${error.reason}）` : '';
            const guidance =
              error?.reason === 'user_takeover'
                ? '人工已接管，请停止写入并等待桌面端交还，切勿强抢'
                : error?.reason === 'expired'
                  ? `所持 --lease 已过期，请重新执行 warren env acquire ${environmentId} 并更新 --lease`
                  : (error?.details?.hint ?? '请核对当前持锁方或桌面端状态后再继续，切勿盲目抢锁');
            console.error(`续租失败${reason}：${error?.code ?? 'ERROR'}: ${error?.message ?? error}；${guidance}`);
          });
      }, delay);
      timer.unref?.();
    };
    schedule(resolvedExpiresAt);
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }

  async function withLease(environmentId, flags, label, fn) {
    let leaseId = typeof flags.lease === 'string' ? flags.lease : undefined;
    let sessionId;
    const auto = !leaseId;
    let stopRenewer = () => {};
    const effectiveLabel =
      typeof flags.label === 'string' ? flags.label : callerLabel !== 'warren' ? callerLabel : label;
    if (auto) {
      let lease;
      try {
        lease = await call('env.acquire', { id: environmentId, label: effectiveLabel });
      } catch (error) {
        throw enrichLeaseError(error, environmentId, { mode: 'auto' });
      }
      leaseId = lease.leaseId;
      sessionId = typeof lease.sessionId === 'string' && lease.sessionId ? lease.sessionId : undefined;
      stopRenewer = startLeaseRenewer(environmentId, leaseId, lease.expiresAt ?? lease.leaseExpiresAt);
    }
    try {
      return await fn(leaseId);
    } catch (error) {
      throw enrichLeaseError(error, environmentId, { mode: auto ? 'auto' : 'explicit' });
    } finally {
      stopRenewer();
      // 单条命令结束后仅释放瞬时写锁，保留 Agent 空间托管会话态（思考期间蒙层常驻不闪烁，由 `env finish` 或人工结束）
      if (auto) {
        await call('env.release', {
          id: environmentId,
          leaseId,
          keepSession: true,
          ...(sessionId ? { sessionId } : {}),
        }).catch((err) => {
          console.warn('[warren:rpc] auto env.release failed:', err?.message || err);
        });
      }
    }
  }

  async function acquire(environmentId, flags) {
    const waitMs = typeof flags.wait === 'string' ? Number(flags.wait) : flags.wait === true ? 30_000 : 0;
    const deadline = Date.now() + (Number.isFinite(waitMs) ? waitMs : 0);
    const label = typeof flags.label === 'string' ? flags.label : callerLabel;
    for (;;) {
      try {
        return await call('env.acquire', { id: environmentId, label });
      } catch (error) {
        const retryable = error.code === 'ENV_BUSY' && error.reason !== 'user_takeover' && Date.now() < deadline;
        if (!retryable) throw enrichLeaseError(error, environmentId, { mode: 'explicit' });
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
  }

  return {
    call,
    handshake,
    startLeaseRenewer,
    withLease,
    acquire,
    defaultTimeoutMs,
    protocolVersion: clientProtocol,
    minCompatibleRpcProtocol: minCompatibleServerProtocol,
  };
}
