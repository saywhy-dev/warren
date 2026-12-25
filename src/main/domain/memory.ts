/**
 * 纯领域内存归因与压力水位决策引擎（无 Electron 依赖，支持 node --test 直接单测）。
 *
 * 关键不变量：
 * 1. 同 Session / 同源多标签可能共享同一 Chromium Renderer OS PID，
 *    所有总计与环境小计都严格按 PID 去重，绝不重复相加虚报内存；
 * 2. 内存压力自动回收遵循迟滞（hysteresis）原则，超软顶触发后只回收到 85% 安全水位，
 *    并绝不触碰当前显示、Agent 持权、Pin 固定或活跃音频/录制中的环境。
 */
import type {
  EnvMemoryProtectionReason,
  EnvironmentStatus,
  MemoryEnvAttribution,
  MemoryPluginAttribution,
  MemoryPressureLevel,
  MemoryProcessEntry,
  MemorySnapshot,
  MemoryTabAttribution,
  PluginRuntime,
  PluginStatus,
  ProcessCategory,
  SpaceId,
} from '../../shared/types.ts';

export interface RawAppMetric {
  pid: number;
  type: string;
  name?: string;
  serviceName?: string;
  workingSetSizeKb: number;
  privateBytesKb?: number;
  cpuPercent: number;
}

export interface RawTabProcessInfo {
  id: string;
  space: SpaceId;
  title: string;
  url: string;
  active: boolean;
  sleeping: boolean;
  audible: boolean;
  pid?: number;
}

export interface RawEnvProcessInfo {
  id: string;
  name: string;
  status: EnvironmentStatus;
  idleSeconds: number;
  pinned: boolean;
  protectedReason?: EnvMemoryProtectionReason;
  tabs: RawTabProcessInfo[];
}

export interface RawPluginProcessInfo {
  id: string;
  name: string;
  runtime: PluginRuntime;
  status: PluginStatus;
  pid?: number;
  /** 归因到该插件的额外存活子进程 / `PPID=1` 外部守护进程 PID。 */
  extraPids?: number[];
  crashed?: { count: number; lastAt: number; reason: 'timeout' | 'exit'; message: string };
}

export interface RawShellProcessInfo {
  pid: number;
  label: string;
}

export interface AggregateMemoryInput {
  capturedAt?: string;
  softLimitMb: number;
  systemTotalKb: number;
  systemFreeKb: number;
  metrics: RawAppMetric[];
  environments: RawEnvProcessInfo[];
  plugins: RawPluginProcessInfo[];
  shellProcesses: RawShellProcessInfo[];
}

export const MEMORY_PRESSURE_HYSTERESIS_RATIO = 0.85;

function roundCpu(value: number): number {
  if (!Number.isFinite(value) || value < 0) return 0;
  return Math.round(value * 10) / 10;
}

function safeKb(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0;
  return Math.round(value);
}

/** 判定当前内存压力等级。设了软顶按软顶比例判，不限时退回宿主机空闲比例。 */
export function evaluateMemoryPressure(
  totalMemoryKb: number,
  softLimitMb: number,
  systemTotalKb: number,
  systemFreeKb: number,
): MemoryPressureLevel {
  if (softLimitMb > 0) {
    const ratio = totalMemoryKb / (softLimitMb * 1024);
    if (ratio >= 0.95) return 'high';
    if (ratio >= 0.75) return 'elevated';
    return 'normal';
  }
  if (systemTotalKb > 0) {
    const freeRatio = systemFreeKb / systemTotalKb;
    if (freeRatio <= 0.1) return 'high';
    if (freeRatio <= 0.18) return 'elevated';
  }
  return 'normal';
}

interface PidAttributionIndex {
  tabCountByPid: Map<number, number>;
  envIdsByPid: Map<number, Set<string>>;
  pluginByPid: Map<number, RawPluginProcessInfo>;
  shellLabelByPid: Map<number, string>;
}

function dedupeMetricsByPid(metrics: RawAppMetric[]): Map<number, RawAppMetric> {
  const metricByPid = new Map<number, RawAppMetric>();
  for (const raw of metrics) {
    if (!Number.isInteger(raw.pid) || raw.pid <= 0) continue;
    const prev = metricByPid.get(raw.pid);
    if (!prev || safeKb(raw.workingSetSizeKb) > safeKb(prev.workingSetSizeKb)) {
      metricByPid.set(raw.pid, {
        ...raw,
        workingSetSizeKb: safeKb(raw.workingSetSizeKb),
        privateBytesKb: raw.privateBytesKb === undefined ? undefined : safeKb(raw.privateBytesKb),
        cpuPercent: roundCpu(raw.cpuPercent),
      });
    }
  }
  return metricByPid;
}

function buildPidAttributionIndex(
  input: AggregateMemoryInput,
  metricByPid: Map<number, RawAppMetric>,
): PidAttributionIndex {
  const tabCountByPid = new Map<number, number>();
  const envIdsByPid = new Map<number, Set<string>>();
  for (const env of input.environments) {
    for (const tab of env.tabs) {
      if (tab.sleeping || !tab.pid || tab.pid <= 0) continue;
      tabCountByPid.set(tab.pid, (tabCountByPid.get(tab.pid) ?? 0) + 1);
      let owners = envIdsByPid.get(tab.pid);
      if (!owners) {
        owners = new Set();
        envIdsByPid.set(tab.pid, owners);
      }
      owners.add(env.id);
    }
  }

  const pluginByPid = new Map<number, RawPluginProcessInfo>();
  const pluginByServiceName = new Map<string, RawPluginProcessInfo>();
  for (const plugin of input.plugins) {
    pluginByServiceName.set(`warren-plugin-${plugin.id}`, plugin);
    if (plugin.pid && plugin.pid > 0) pluginByPid.set(plugin.pid, plugin);
    for (const extraPid of plugin.extraPids ?? []) {
      if (extraPid > 0 && !pluginByPid.has(extraPid)) pluginByPid.set(extraPid, plugin);
    }
  }
  // 兜底：若 utilityProcess 尚未回填 pid，可通过 serviceName 匹配归属
  for (const metric of metricByPid.values()) {
    if (!pluginByPid.has(metric.pid) && metric.serviceName) {
      const matched = pluginByServiceName.get(metric.serviceName);
      if (matched) pluginByPid.set(metric.pid, matched);
    }
  }

  const shellLabelByPid = new Map<number, string>();
  for (const shell of input.shellProcesses) {
    if (shell.pid <= 0) continue;
    const existing = shellLabelByPid.get(shell.pid);
    if (!existing) shellLabelByPid.set(shell.pid, shell.label);
    else if (!existing.includes(shell.label)) shellLabelByPid.set(shell.pid, `${existing} + ${shell.label}`);
  }
  return { tabCountByPid, envIdsByPid, pluginByPid, shellLabelByPid };
}

function classifyMetricProcess(
  metric: RawAppMetric,
  index: PidAttributionIndex,
): { category: ProcessCategory; label: string; envIds?: string[]; tabCount?: number; pluginId?: string } {
  const envOwners = index.envIdsByPid.get(metric.pid);
  if (envOwners && envOwners.size > 0) {
    const envIds = [...envOwners];
    const tabCount = index.tabCountByPid.get(metric.pid) ?? 1;
    const label =
      tabCount > 1 ? `环境渲染进程 (${envIds.join(', ')} · ${tabCount} 标签共享)` : `环境渲染进程 (${envIds[0]})`;
    return { category: 'environment', label, envIds, tabCount };
  }
  const pluginOwner = index.pluginByPid.get(metric.pid);
  if (pluginOwner) {
    return { category: 'plugin', label: `插件 ${pluginOwner.name} (${pluginOwner.id})`, pluginId: pluginOwner.id };
  }
  const shellLabel = index.shellLabelByPid.get(metric.pid);
  if (shellLabel) return { category: 'shell', label: shellLabel };
  if (metric.type === 'GPU') return { category: 'system', label: 'GPU 合成进程' };
  const label = metric.serviceName || metric.name || (metric.type === 'Browser' ? 'Warren 主进程' : metric.type);
  return { category: 'system', label };
}

function aggregateProcesses(metricByPid: Map<number, RawAppMetric>, index: PidAttributionIndex) {
  const processes: MemoryProcessEntry[] = [];
  const breakdown = { environmentsKb: 0, pluginsKb: 0, shellKb: 0, systemKb: 0 };
  let totalMemoryKb = 0;

  for (const metric of metricByPid.values()) {
    const kb = metric.workingSetSizeKb;
    totalMemoryKb += kb;
    const info = classifyMetricProcess(metric, index);
    if (info.category === 'environment') breakdown.environmentsKb += kb;
    else if (info.category === 'plugin') breakdown.pluginsKb += kb;
    else if (info.category === 'shell') breakdown.shellKb += kb;
    else breakdown.systemKb += kb;

    processes.push({
      pid: metric.pid,
      type: metric.type,
      category: info.category,
      label: info.label,
      memoryKb: kb,
      ...(metric.privateBytesKb === undefined ? {} : { privateKb: metric.privateBytesKb }),
      cpuPercent: metric.cpuPercent,
      ...(info.envIds ? { envIds: info.envIds, tabCount: info.tabCount } : {}),
      ...(info.pluginId ? { pluginId: info.pluginId } : {}),
    });
  }
  processes.sort((a, b) => b.memoryKb - a.memoryKb || a.pid - b.pid);
  return { processes, breakdown, totalMemoryKb };
}

function aggregateSingleEnvironment(
  env: RawEnvProcessInfo,
  metricByPid: Map<number, RawAppMetric>,
  tabCountByPid: Map<number, number>,
  protectedPids: Set<number>,
  reclaimablePids: Set<number>,
): MemoryEnvAttribution {
  const pidSet = new Set<number>();
  let activeTabs = 0;
  let sleepingTabs = 0;
  const reclaimable = env.status === 'running' && !env.protectedReason;

  const tabs: MemoryTabAttribution[] = env.tabs.map((tab) => {
    if (tab.sleeping) {
      sleepingTabs += 1;
      return {
        id: tab.id,
        space: tab.space,
        title: tab.title,
        url: tab.url,
        active: tab.active,
        sleeping: true,
        audible: false,
        sharedPidCount: 0,
        memoryKb: 0,
      };
    }
    activeTabs += 1;
    const pid = tab.pid && tab.pid > 0 ? tab.pid : undefined;
    const metric = pid ? metricByPid.get(pid) : undefined;
    if (pid) {
      pidSet.add(pid);
      if (!reclaimable && (tab.active || tab.audible || env.protectedReason === 'leased')) {
        protectedPids.add(pid);
      } else {
        reclaimablePids.add(pid);
      }
    }
    return {
      id: tab.id,
      space: tab.space,
      title: tab.title,
      url: tab.url,
      active: tab.active,
      sleeping: false,
      audible: tab.audible,
      ...(pid ? { pid } : {}),
      sharedPidCount: pid ? (tabCountByPid.get(pid) ?? 1) : 0,
      memoryKb: metric?.workingSetSizeKb ?? 0,
    };
  });

  const pids = [...pidSet];
  let memoryKb = 0;
  let cpuPercent = 0;
  for (const pid of pids) {
    const m = metricByPid.get(pid);
    if (!m) continue;
    memoryKb += m.workingSetSizeKb;
    cpuPercent += m.cpuPercent;
  }

  return {
    id: env.id,
    name: env.name,
    status: env.status,
    memoryKb,
    cpuPercent: roundCpu(cpuPercent),
    activeTabs,
    sleepingTabs,
    pids,
    ...(env.protectedReason ? { protectedReason: env.protectedReason } : {}),
    idleSeconds: Math.max(0, Math.round(env.idleSeconds)),
    pinned: env.pinned,
    reclaimable,
    tabs,
  };
}

function aggregateSinglePlugin(
  plugin: RawPluginProcessInfo,
  metricByPid: Map<number, RawAppMetric>,
  pluginByPid: Map<number, RawPluginProcessInfo>,
): MemoryPluginAttribution {
  let resolvedPid = plugin.pid && plugin.pid > 0 ? plugin.pid : undefined;
  if (!resolvedPid) {
    for (const [pid, owner] of pluginByPid.entries()) {
      if (owner.id === plugin.id && !(plugin.extraPids ?? []).includes(pid)) {
        resolvedPid = pid;
        break;
      }
    }
  }
  const uniquePids = new Set<number>();
  if (resolvedPid) uniquePids.add(resolvedPid);
  const extraPids: number[] = [];
  for (const extraPid of plugin.extraPids ?? []) {
    if (extraPid > 0 && !uniquePids.has(extraPid)) {
      uniquePids.add(extraPid);
      extraPids.push(extraPid);
    }
  }
  let memoryKb = 0;
  let cpuPercent = 0;
  for (const pid of uniquePids) {
    const metric = metricByPid.get(pid);
    if (!metric) continue;
    memoryKb += metric.workingSetSizeKb;
    cpuPercent += metric.cpuPercent;
  }
  return {
    id: plugin.id,
    name: plugin.name,
    runtime: plugin.runtime,
    status: plugin.status,
    ...(resolvedPid ? { pid: resolvedPid } : {}),
    ...(extraPids.length > 0 ? { extraPids } : {}),
    ...(plugin.crashed ? { crashed: plugin.crashed } : {}),
    memoryKb,
    cpuPercent: roundCpu(cpuPercent),
  };
}

/** 将原始进程指标按 PID 去重并归因到环境 / 标签 / 插件 / 壳层 / 系统底座。 */
export function aggregateMemorySnapshot(input: AggregateMemoryInput): MemorySnapshot {
  const metricByPid = dedupeMetricsByPid(input.metrics);
  const index = buildPidAttributionIndex(input, metricByPid);
  const { processes, breakdown, totalMemoryKb } = aggregateProcesses(metricByPid, index);

  const protectedPids = new Set<number>();
  const reclaimablePids = new Set<number>();
  const environments = input.environments
    .map((env) => aggregateSingleEnvironment(env, metricByPid, index.tabCountByPid, protectedPids, reclaimablePids))
    .sort((a, b) => {
      if (b.memoryKb !== a.memoryKb) return b.memoryKb - a.memoryKb;
      const rank = (s: EnvironmentStatus) => (s === 'running' ? 0 : s === 'dormant' ? 1 : 2);
      if (rank(a.status) !== rank(b.status)) return rank(a.status) - rank(b.status);
      return a.name.localeCompare(b.name);
    });

  // 预计可释放内存 = 只归属可回收目标、且不与任何受保护活跃标签共享的唯一 PID 内存之和
  let reclaimableMemoryKb = 0;
  for (const pid of reclaimablePids) {
    if (!protectedPids.has(pid)) reclaimableMemoryKb += metricByPid.get(pid)?.workingSetSizeKb ?? 0;
  }

  const plugins = input.plugins
    .map((plugin) => aggregateSinglePlugin(plugin, metricByPid, index.pluginByPid))
    .sort((a, b) => b.memoryKb - a.memoryKb || a.name.localeCompare(b.name));

  const totalActiveTabs = environments.reduce((sum, env) => sum + env.activeTabs, 0);
  const totalSleepingTabs = environments.reduce((sum, env) => sum + env.sleepingTabs, 0);
  const softLimitMb = Math.max(0, Math.round(input.softLimitMb));

  return {
    capturedAt: input.capturedAt ?? new Date().toISOString(),
    totalMemoryKb,
    reclaimableMemoryKb,
    softLimitMb,
    pressure: evaluateMemoryPressure(totalMemoryKb, softLimitMb, input.systemTotalKb, input.systemFreeKb),
    systemTotalKb: safeKb(input.systemTotalKb),
    systemFreeKb: safeKb(input.systemFreeKb),
    breakdown,
    counts: {
      totalEnvs: environments.length,
      runningEnvs: environments.filter((env) => env.status === 'running').length,
      dormantEnvs: environments.filter((env) => env.status === 'dormant').length,
      activeTabs: totalActiveTabs,
      sleepingTabs: totalSleepingTabs,
      runningPlugins: plugins.filter((plugin) => plugin.status === 'running').length,
      processCount: processes.length,
    },
    environments,
    plugins,
    processes,
  };
}

/**
 * 内存水位超限时挑选应休眠的后台环境：
 * - 仅考虑 `reclaimable === true`（自动排除当前显示、Agent 持权、Pin 固定与活跃发声/忙碌环境）；
 * - 优先按内存占大头 + 闲置更久排序；
 * - 回收到预计总内存 <= `softLimitMb * 0.85` 即止（迟滞防抖动）。
 */
export function pickPressureHibernations(snapshot: MemorySnapshot, softLimitMb = snapshot.softLimitMb): string[] {
  if (softLimitMb <= 0) return [];
  const limitKb = softLimitMb * 1024;
  if (snapshot.totalMemoryKb <= limitKb) return [];
  const targetKb = Math.floor(limitKb * MEMORY_PRESSURE_HYSTERESIS_RATIO);

  const candidates = snapshot.environments
    .filter((env) => env.reclaimable && env.status === 'running')
    .sort((a, b) => {
      // 综合考量：优先释放最占内存或最久未用的后台环境
      if (b.memoryKb !== a.memoryKb) return b.memoryKb - a.memoryKb;
      return b.idleSeconds - a.idleSeconds;
    });

  const picked: string[] = [];
  let projectedKb = snapshot.totalMemoryKb;
  for (const env of candidates) {
    if (projectedKb <= targetKb) break;
    picked.push(env.id);
    projectedKb -= env.memoryKb;
  }
  return picked;
}
