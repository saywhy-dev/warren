import { mkdir, rm } from 'node:fs/promises';
import type { X509Certificate } from 'node:crypto';
import type { Session } from 'electron';
import { EnvPending } from '../browser/pending.ts';
import { makeEvent, toEnvironment } from '../domain/environment.ts';
import type { CapacityLedger, SlotFailureInfo } from './capacity-ledger.ts';
import { waitForLoad, type DeferredWakeLoad } from './wake-sync.ts';
import type { Tab, TabManager } from '../tabs.ts';
import type { EnvRunPhase, Environment, EnvironmentConfig, SpaceId } from '../../shared/types.ts';
import type { EnvironmentSpaces } from './lifecycle.ts';

const SPACE_IDS: readonly SpaceId[] = ['person', 'agent'];

export interface RuntimeMetaPatch {
  fallbackBase?: 'stopped' | 'dormant';
  failureStage?: SlotFailureInfo['stage'];
  reason?: string;
  retryable: boolean;
}

export interface LifecycleStartHost {
  getConfig: (id: string) => EnvironmentConfig | undefined;
  decorate: (env: Environment) => Environment;
  hasSpaces: (id: string) => boolean;
  getSpaces: (id: string) => EnvironmentSpaces | undefined;
  setSpaces: (id: string, spaces: EnvironmentSpaces) => void;
  setPending: (id: string, pending: EnvPending) => void;
  getPending: (id: string) => EnvPending | undefined;
  isDormant: (id: string) => boolean;
  deleteDormant: (id: string) => void;
  getEpoch: (id: string) => number;
  hasInflightStart: (id: string) => boolean;
  getActiveRunId: (id: string) => string | undefined;
  setActiveRunId: (id: string, runId: string) => void;
  deleteActiveRunIdIf: (id: string, runId: string) => void;
  addWaking: (id: string) => void;
  deleteWaking: (id: string) => void;
  setLastActiveMono: (id: string, monoMs: number) => void;
  monoNow: () => number;
  recordRuntime: (id: string, phase: EnvRunPhase, extra: RuntimeMetaPatch) => void;
  capacity: CapacityLedger;
  ensureDirectory: (dir: string) => Promise<void>;
  prepareSession: (
    id: string,
    config: EnvironmentConfig,
  ) => Promise<{ session: Session; trustedCa: X509Certificate | undefined }>;
  wireDownloads: (ses: Session, envId: string, pendingFor: (envId: string) => EnvPending | undefined) => void;
  attachSessionTelemetry: (ses: Session) => void;
  createSpaceManager: (
    id: string,
    space: SpaceId,
    ses: Session,
    trustedCa: X509Certificate | undefined,
    pending: EnvPending,
  ) => TabManager;
  tabsFor: (id: string) => Array<{ space: SpaceId; url: string; active: boolean }>;
  newTabUrl: (id: string) => string;
  isLazyRestoreTabs: () => boolean;
  waitForInitialLoad: (tab: Tab, timeoutMs: number) => Promise<void>;
  detachNet: (id: string) => void;
  teardownSpaces: (
    id: string,
    spaces: EnvironmentSpaces,
    options: { hibernating: boolean; skipRememberTabs?: boolean },
  ) => void;
  recordEvent: (event: ReturnType<typeof makeEvent>) => void;
  emitEnvStatus: (id: string, status: 'running', reason: 'start') => void;
  selectEnv: (id: string) => void;
  rememberRunning: () => void;
  onChange: () => void;
}

function classifyStartFailureStage(error: unknown): SlotFailureInfo['stage'] {
  const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
  if (message.includes('proxy') || message.includes('certificate') || message.includes('ca')) return 'proxy';
  if (message.includes('capacity')) return 'quota';
  return 'session';
}

function handleAbortedStart(host: LifecycleStartHost, id: string, fallbackConfig: EnvironmentConfig): Environment {
  const latest = host.getConfig(id);
  if (!latest) throw Object.assign(new Error(`unknown environment ${id}`), { code: 'ENV_NOT_FOUND' });
  return host.decorate(toEnvironment(latest ?? fallbackConfig));
}

/**
 * 按标签快照建出真正的 WebContentsView。同步：透明唤醒要塞进所有同步 RPC 入口，
 * 不能把 120 个 case 都改成 await。session / 代理 / 扩展由调用方先准备好。
 */
export function materializeEnvironmentSpaces(
  host: LifecycleStartHost,
  id: string,
  config: EnvironmentConfig,
  ses: Session,
  trustedCa: X509Certificate | undefined,
  deferredLoads?: DeferredWakeLoad[],
): Tab | undefined {
  const pending = new EnvPending();
  host.setPending(id, pending);
  host.wireDownloads(ses, id, (envId) => host.getPending(envId));

  const spaces: EnvironmentSpaces = {
    person: host.createSpaceManager(id, 'person', ses, trustedCa, pending),
    agent: host.createSpaceManager(id, 'agent', ses, trustedCa, pending),
    active: 'person',
  };
  host.setSpaces(id, spaces);
  host.attachSessionTelemetry(ses);

  const remembered = host.tabsFor(id).filter((tab) => tab.url);
  const lazyRestoreTabs = host.isLazyRestoreTabs();
  let first: Tab | undefined;
  for (const space of SPACE_IDS) {
    const list = remembered.filter((tab) => tab.space === space);
    if (!list.length) continue;
    const activeIndex = Math.max(
      0,
      list.findIndex((tab) => tab.active),
    );
    for (let index = 0; index < list.length; index += 1) {
      const isActive = index === activeIndex;
      const canLazy = lazyRestoreTabs && typeof spaces[space].createSleeping === 'function';
      if (canLazy && (space !== spaces.active || !isActive)) {
        // 惰性恢复：后台标签与未显示 Space 的历史标签仅占位不建渲染进程，切换或操作时透明加载
        spaces[space].createSleeping({
          url: list[index].url,
          activate: isActive,
          materializeIfActive: false,
        });
      } else {
        const url = list[index].url;
        const tab = spaces[space].create({ url, activate: isActive, deferLoad: Boolean(deferredLoads) });
        if (deferredLoads && url) deferredLoads.push({ tab, url });
        first ??= tab;
      }
    }
  }
  // Person Space 始终至少有一个入口；Agent Space 则等 agent 第一次操作时再懒建。
  if (spaces.person.size === 0) {
    const url = config.startUrl ?? host.newTabUrl(id);
    first = spaces.person.create({ url, deferLoad: Boolean(deferredLoads) });
    if (deferredLoads && url) deferredLoads.push({ tab: first, url });
  }
  return first;
}

interface StartContext {
  host: LifecycleStartHost;
  id: string;
  config: EnvironmentConfig;
  runId: string;
  wasDormant: boolean;
  fallbackBase: 'stopped' | 'dormant';
  aborted: () => boolean;
  ownedSpaces?: EnvironmentSpaces;
  sessionPrepared: boolean;
}

function cleanupPartialStart(
  ctx: StartContext,
  finalPhase: 'stopped' | 'dormant' | 'failed' | 'removed',
  failure?: SlotFailureInfo,
): void {
  const { host, id, runId, wasDormant } = ctx;
  const detachNetIfSafe = () => {
    if (!ctx.sessionPrepared || host.hasSpaces(id)) return;
    // 仅当没有新代 start 接管时才摘除 netOps，防止误伤紧随其后的新代会话
    if (!host.hasInflightStart(id) || host.getActiveRunId(id) === runId) {
      host.detachNet(id);
    }
  };
  if (ctx.ownedSpaces && host.getSpaces(id) === ctx.ownedSpaces) {
    // 启动/恢复失败或中止时严禁 rememberTabs 覆盖原有休眠/历史标签快照
    host.teardownSpaces(id, ctx.ownedSpaces, { hibernating: wasDormant, skipRememberTabs: true });
  } else if (host.getActiveRunId(id) === runId) {
    const partial = host.getSpaces(id);
    if (partial) host.teardownSpaces(id, partial, { hibernating: wasDormant, skipRememberTabs: true });
    else detachNetIfSafe();
  } else {
    detachNetIfSafe();
  }
  host.deleteActiveRunIdIf(id, runId);
  host.capacity.releaseSlot(id, runId, finalPhase, failure);
}

function cleanupAborted(ctx: StartContext): Environment {
  cleanupPartialStart(ctx, ctx.host.getConfig(ctx.id) ? ctx.fallbackBase : 'removed');
  return handleAbortedStart(ctx.host, ctx.id, ctx.config);
}

async function prepareAndMaterializeStart(ctx: StartContext): Promise<Environment | undefined> {
  const { host, id, config, runId } = ctx;
  if (ctx.aborted()) return cleanupAborted(ctx);

  if (host.ensureDirectory) await host.ensureDirectory(config.storagePath);
  else await mkdir(config.storagePath, { recursive: true });
  if (ctx.aborted()) return cleanupAborted(ctx);

  ctx.sessionPrepared = true;
  const { session, trustedCa } = await host.prepareSession(id, config);
  if (ctx.aborted()) return cleanupAborted(ctx);

  if (host.hasSpaces(id)) {
    host.deleteActiveRunIdIf(id, runId);
    return host.decorate(toEnvironment(config));
  }
  if (host.capacity.activeRunIdOf(id) !== runId) {
    return cleanupAborted(ctx);
  }

  const first = materializeEnvironmentSpaces(host, id, config, session, trustedCa);
  ctx.ownedSpaces = host.getSpaces(id);
  if (first) await (host.waitForInitialLoad ?? waitForLoad)(first, 30_000);
  if (ctx.aborted()) return cleanupAborted(ctx);
  return undefined;
}

function commitStartedEnvironment(ctx: StartContext): Environment {
  const { host, id, runId, fallbackBase } = ctx;
  const latestConfig = host.getConfig(id);
  if (!latestConfig) {
    cleanupPartialStart(ctx, 'removed');
    throw Object.assign(new Error(`unknown environment ${id}`), { code: 'ENV_NOT_FOUND' });
  }
  // 严格校验 promoteToResident 返回值：若代际已失效则立即销毁刚建出的视图，绝不留幽灵活体视图
  if (!host.capacity.promoteToResident(id, runId)) {
    cleanupPartialStart(ctx, host.getConfig(id) ? fallbackBase : 'removed');
    return handleAbortedStart(host, id, latestConfig);
  }
  // 进入 ready 前强制初始化单调活跃基准，绝不留 0 等外部补 touch()
  host.setLastActiveMono(id, host.monoNow());
  host.deleteDormant(id);
  host.recordRuntime(id, 'ready', { retryable: false });
  host.recordEvent(makeEvent('environment.started', `environment ${id} started`, 'human', id));
  host.emitEnvStatus(id, 'running', 'start');
  // headed=false：起了但不把人正在看的页面切走（批量拉起环境时界面不该被刷来刷去）
  if (latestConfig.headed) host.selectEnv(id);
  host.rememberRunning();
  host.onChange();
  return host.decorate(toEnvironment(latestConfig));
}

function handleStartError(ctx: StartContext, error: unknown): never | Environment {
  if (ctx.aborted()) return cleanupAborted(ctx);
  const { host, id, runId, fallbackBase } = ctx;
  const stage = classifyStartFailureStage(error);
  const reason = error instanceof Error ? error.message : String(error);
  const exists = Boolean(host.getConfig(id));
  const ownsCurrentRun = host.getActiveRunId(id) === runId;
  cleanupPartialStart(ctx, exists ? 'failed' : 'removed', { stage, reason, fallbackBase });
  if (exists && ownsCurrentRun) {
    host.recordRuntime(id, 'failed', { fallbackBase, failureStage: stage, reason, retryable: true });
    host.onChange();
  }
  throw error;
}

/** 删除环境目录（供 `EnvLifecycle.remove` 复用），失败时记事件并抛 `ENV_REMOVE_FAILED`。 */
export async function removeEnvDirectory(
  id: string,
  storagePath: string,
  customRemove: ((dir: string) => Promise<void>) | undefined,
  recordEvent: (event: ReturnType<typeof makeEvent>) => void,
): Promise<void> {
  try {
    if (customRemove) await customRemove(storagePath);
    else await rm(storagePath, { recursive: true, force: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    recordEvent(makeEvent('environment.removeFailed', `environment ${id} remove failed: ${message}`, 'system', id));
    throw Object.assign(new Error(`environment ${id} removed, but failed to delete ${storagePath}: ${message}`), {
      code: 'ENV_REMOVE_FAILED',
    });
  }
}

/** 序列化运行中双空间的非空标签列表，供去重持久化快照使用。 */
export function collectTabSnapshot(spaces: EnvironmentSpaces): {
  list: Array<{ space: SpaceId; url: string; active: boolean }>;
  snapshot: string;
} {
  const list = SPACE_IDS.flatMap((space) => spaces[space].list().filter((tab) => tab.url)).map((tab) => ({
    space: tab.space,
    url: tab.url,
    active: tab.active,
  }));
  const snapshot = list.map((tab) => `${tab.space}:${tab.active ? '*' : ''}${tab.url}`).join('\n');
  return { list, snapshot };
}

/** 批量回退插件接管的代理/CA 配置快照并强制切断旧代理复用连接。 */
export async function runRevertPluginConfigs(
  pluginId: string,
  revertFn: ((pluginId: string, envIds?: ReadonlyArray<string>) => string[]) | undefined,
  syncSessionNetwork:
    | ((id: string, config?: EnvironmentConfig, options?: { forceCloseConnections?: boolean }) => Promise<void>)
    | undefined,
  recordEvent: (event: ReturnType<typeof makeEvent>) => void,
  onChange: () => void,
  envIds?: ReadonlyArray<string>,
): Promise<string[]> {
  const revertedIds = revertFn ? revertFn(pluginId, envIds) : [];
  for (const envId of revertedIds) {
    await syncSessionNetwork?.(envId, undefined, { forceCloseConnections: true });
    recordEvent(
      makeEvent(
        'environment.proxyReverted',
        `环境 ${envId} 已恢复插件 ${pluginId} 接管前的代理/CA 配置快照`,
        'system',
        envId,
      ),
    );
  }
  if (revertedIds.length > 0) onChange();
  return revertedIds;
}

/** 崩溃恢复：按 selected → pinned → others 顺序恢复，避免容量受限时关键环境被普通环境挤占。 */
export async function runRestoreRunning(
  host: {
    hasConfig: (id: string) => boolean;
    isHeadedFalse: (id: string) => boolean;
    isDormant: (id: string) => boolean;
    hasSpaces: (id: string) => boolean;
    isPinned: (id: string) => boolean;
    selectEnv: (id: string) => void;
    clearSelectedIf: (id: string) => void;
    start: (id: string) => Promise<Environment>;
    recordEvent: (event: ReturnType<typeof makeEvent>) => void;
  },
  ids: string[],
  selected?: string,
): Promise<string[]> {
  const uniqueIds = [...new Set(ids)];
  if (selected && host.hasConfig(selected) && !host.isDormant(selected)) {
    host.selectEnv(selected);
  }
  const ordered = [...uniqueIds].sort((a, b) => {
    const rank = (id: string) => (id === selected ? 0 : host.isPinned(id) ? 1 : 2);
    return rank(a) - rank(b);
  });
  const restored: string[] = [];
  for (const id of ordered) {
    if (host.isDormant(id) || !host.hasConfig(id) || host.hasSpaces(id)) continue;
    try {
      await host.start(id);
      restored.push(id);
      if (id === selected && host.hasSpaces(id) && host.isHeadedFalse(id)) {
        host.selectEnv(id);
      }
    } catch (error) {
      host.recordEvent(makeEvent('env.restoreFailed', `${id} 恢复失败：${(error as Error).message}`, 'system', id));
    }
  }
  if (selected && !host.hasSpaces(selected) && !host.isDormant(selected)) {
    host.clearSelectedIf(selected);
  }
  return restored;
}

/** 执行冷启动流程：原子预留槽位 → 建目录/会话 → 物化标签 → 晋升 resident → 异常/中止回滚。 */
export async function runStartImpl(host: LifecycleStartHost, id: string, signal: AbortSignal): Promise<Environment> {
  const config = host.getConfig(id);
  if (!config) throw Object.assign(new Error(`unknown environment ${id}`), { code: 'ENV_NOT_FOUND' });
  if (host.hasSpaces(id)) return host.decorate(toEnvironment(config));

  const epoch = host.getEpoch(id);
  const aborted = (): boolean => signal.aborted || host.getEpoch(id) !== epoch || !host.getConfig(id);
  const wasDormant = host.isDormant(id);
  const fallbackBase: 'stopped' | 'dormant' = wasDormant ? 'dormant' : 'stopped';

  // 1. 创建目录 / Session / 视图之前先经代际容量账本原子预留槽位（绑定 AbortSignal 以响应 stop/remove 立即取消）
  let slotLease;
  try {
    slotLease = await host.capacity.acquireSlot(id, 'start', { signal });
  } catch (error) {
    if (aborted()) return handleAbortedStart(host, id, config);
    throw error;
  }
  const runId = slotLease.runId;
  if (slotLease.reused && host.hasSpaces(id)) return host.decorate(toEnvironment(config));
  if (aborted()) {
    host.capacity.releaseSlot(id, runId, host.getConfig(id) ? fallbackBase : 'removed');
    return handleAbortedStart(host, id, config);
  }
  host.setActiveRunId(id, runId);
  host.recordRuntime(id, 'starting', { fallbackBase, retryable: false });

  const ctx: StartContext = { host, id, config, runId, wasDormant, fallbackBase, aborted, sessionPrepared: false };
  if (wasDormant) host.addWaking(id);
  try {
    const early = await prepareAndMaterializeStart(ctx);
    if (early) return early;
    return commitStartedEnvironment(ctx);
  } catch (error) {
    return handleStartError(ctx, error);
  } finally {
    if (wasDormant) host.deleteWaking(id);
  }
}
