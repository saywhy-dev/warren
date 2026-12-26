/**
 * 跨版本 CLI ↔ 桌面核心 Unix Socket RPC 协议版本契约与兼容判定纯函数。
 * 零运行时外部依赖，供主进程与无头测试共用。
 *
 * 注意：打包态下 `Contents/Resources/bin/` 独立分发不含 `src/shared/`，
 * `bin/rpc-client.mjs` 内维护同步副本并由 `tests/w5-updater-cli-release.test.ts` 锁定一致性。
 */

export const RPC_PROTOCOL_VERSION = 2;
export const MIN_COMPATIBLE_RPC_PROTOCOL = 1;

export interface RpcCompatibilityInput {
  readonly clientProtocol: number;
  readonly serverProtocol?: number | null;
  readonly minCompatibleServerProtocol?: number | null;
  readonly minCompatibleClientProtocol?: number | null;
}

export type RpcIncompatibilityReason = 'client-too-old' | 'server-too-old' | 'invalid-protocol';

export interface RpcCompatibilityResult {
  readonly compatible: boolean;
  readonly clientProtocol: number;
  readonly serverProtocol?: number;
  readonly reason?: RpcIncompatibilityReason;
  readonly message?: string;
  readonly remedy?: string;
}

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

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1;
}

/** 判定 RPC 方法是否可能产生写操作/外部副作用；未列在只读白名单中的方法默认按写操作保护。 */
export function isMutatingRpcMethod(method: string): boolean {
  return !READ_ONLY_RPC_METHODS.has(method.trim());
}

/** 评估 CLI 客户端与桌面端 RPC 服务端的协议版本兼容性。 */
export function evaluateRpcCompatibility(input: RpcCompatibilityInput): RpcCompatibilityResult {
  const { clientProtocol, serverProtocol, minCompatibleServerProtocol, minCompatibleClientProtocol } = input;

  if (!isPositiveInteger(clientProtocol)) {
    return {
      compatible: false,
      clientProtocol,
      reason: 'invalid-protocol',
      message: `非法的 CLI 协议版本号：${String(clientProtocol)}`,
      remedy: '请在 Warren 桌面端设置「Agent 接入」中重新安装或修复命令行工具。',
    };
  }

  // 旧版桌面核心 / mock socket 未携带 protocolVersion 字段时，按 legacy v1 兼容区间处理
  if (serverProtocol === undefined || serverProtocol === null) {
    const minServer = isPositiveInteger(minCompatibleServerProtocol)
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

  const minServer = isPositiveInteger(minCompatibleServerProtocol)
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

  if (isPositiveInteger(minCompatibleClientProtocol)) {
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
