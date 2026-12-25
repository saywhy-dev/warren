/**
 * Whistle 崩溃死代理冷恢复（W-03，零运行时 `import 'electron'`）。
 *
 * 在宿主启动（`safeMode` 或 `plugins.activateEnabled()` 结算）后核验由
 * `com.warren.whistle` 托管代理/CA 的环境：
 * - 安全模式 / 未安装 / 未启用 / 状态为 `incompatible | error | disabled`：全量回退至快照；
 * - 插件已激活：探测 `127.0.0.1:<port>`（短等一次重检以兼容异步自拉起），仅精准回退确认死亡的孤儿环境。
 */
import net from 'node:net';
import type { EnvironmentConfig, PluginStatus } from '../../shared/types.ts';

export const WHISTLE_PLUGIN_ID = 'com.warren.whistle';
const DEFAULT_PROBE_TIMEOUT_MS = 600;
const DEFAULT_RETRY_DELAY_MS = 800;
const DEAD_PLUGIN_STATUSES = new Set<PluginStatus>(['incompatible', 'error', 'disabled']);

export interface DeadProxyRecoveryDeps {
  safeMode: boolean;
  listEnvironments: () => ReadonlyArray<Pick<EnvironmentConfig, 'id' | 'proxy' | 'proxyOwnerPlugin' | 'caOwnerPlugin'>>;
  getPluginState: () =>
    | { installed: boolean; enabled: boolean; status: PluginStatus }
    | Promise<{
        installed: boolean;
        enabled: boolean;
        status: PluginStatus;
      }>;
  revertManagedConfigs: (pluginId: string, envIds?: ReadonlyArray<string>) => Promise<string[]>;
  recordRecovered?: (envIds: string[], reason: string) => void;
  probePortAlive?: (host: string, port: number, timeoutMs: number) => Promise<boolean>;
  probeTimeoutMs?: number;
  retryDelayMs?: number;
}

/** 默认 TCP 回环探活（带超时销毁句柄，绝不挂起）。 */
function defaultProbePortAlive(host: string, port: number, timeoutMs = DEFAULT_PROBE_TIMEOUT_MS): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const socket = net.createConnection({ host, port });
    const done = (alive: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeAllListeners();
      socket.destroy();
      resolve(alive);
    };
    const timer = setTimeout(() => done(false), Math.max(50, timeoutMs));
    timer.unref?.();
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/** 仅解析本机回环代理地址（S2-P1-3：严禁向任何非回环外部主机发起 TCP 探测）。 */
function parseLoopbackProxyEndpoint(proxyUrl: string | undefined): { host: string; port: number } | null {
  if (!proxyUrl || !URL.canParse(proxyUrl)) return null;
  const parsed = new URL(proxyUrl);
  const rawHost = parsed.hostname.toLowerCase();
  if (!LOOPBACK_HOSTS.has(rawHost)) return null;
  const port = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80));
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host: '127.0.0.1', port };
}

function delay(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/** 执行一次冷恢复检测，返回实际回退的环境 ID 列表。 */
export async function recoverDeadWhistleProxies(deps: DeadProxyRecoveryDeps): Promise<string[]> {
  const managedEnvs = deps
    .listEnvironments()
    .filter((env) => env.proxyOwnerPlugin === WHISTLE_PLUGIN_ID || env.caOwnerPlugin === WHISTLE_PLUGIN_ID);
  if (managedEnvs.length === 0) return [];

  const revertAndRecord = async (reason: string, envIds?: ReadonlyArray<string>): Promise<string[]> => {
    const reverted = await deps.revertManagedConfigs(WHISTLE_PLUGIN_ID, envIds);
    if (reverted.length > 0) {
      deps.recordRecovered?.(reverted, reason);
    }
    return reverted;
  };

  if (deps.safeMode) {
    return revertAndRecord('safe-mode');
  }

  const pluginState = await deps.getPluginState();
  if (!pluginState.installed || !pluginState.enabled || DEAD_PLUGIN_STATUSES.has(pluginState.status)) {
    const reason = !pluginState.installed
      ? 'plugin-missing'
      : !pluginState.enabled
        ? 'plugin-disabled'
        : `plugin-${pluginState.status}`;
    return revertAndRecord(reason);
  }

  const probe = deps.probePortAlive ?? defaultProbePortAlive;
  const timeoutMs = deps.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const retryDelayMs = deps.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;

  const immediateDeadIds: string[] = [];
  const probeTargets: Array<{ envId: string; endpoint: { host: string; port: number } }> = [];

  for (const env of managedEnvs) {
    if (env.proxyOwnerPlugin !== WHISTLE_PLUGIN_ID) {
      // 仅残留受管 CA 但无受管代理的孤儿环境（S2-P1-3）：直接回退
      immediateDeadIds.push(env.id);
      continue;
    }
    const endpoint = parseLoopbackProxyEndpoint(env.proxy);
    if (!endpoint) {
      // proxy 为空、URL 损坏或非回环地址：绝不发外网 TCP 探针，直接回退
      immediateDeadIds.push(env.id);
      continue;
    }
    probeTargets.push({ envId: env.id, endpoint });
  }

  const uniqueKeys = new Map<string, { host: string; port: number }>();
  for (const item of probeTargets) {
    uniqueKeys.set(`${item.endpoint.host}:${item.endpoint.port}`, item.endpoint);
  }

  const aliveMap = new Map<string, boolean>();
  await Promise.all(
    [...uniqueKeys.entries()].map(async ([key, ep]) => {
      aliveMap.set(key, await probe(ep.host, ep.port, timeoutMs));
    }),
  );

  const deadKeys = [...aliveMap.entries()].filter(([, alive]) => !alive).map(([key]) => key);
  if (deadKeys.length > 0) {
    await delay(retryDelayMs);
    await Promise.all(
      deadKeys.map(async (key) => {
        const ep = uniqueKeys.get(key)!;
        aliveMap.set(key, await probe(ep.host, ep.port, timeoutMs));
      }),
    );
  }

  const deadEnvIds = [
    ...immediateDeadIds,
    ...probeTargets
      .filter((item) => aliveMap.get(`${item.endpoint.host}:${item.endpoint.port}`) !== true)
      .map((item) => item.envId),
  ];

  if (deadEnvIds.length === 0) return [];
  return revertAndRecord('dead-port', deadEnvIds);
}
