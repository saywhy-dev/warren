/**
 * 标签休眠/物化保护策略、进程指标聚合与「最近关闭」栈纯逻辑（零运行时 electron 依赖）。
 */
import { tabReclaimDecision } from './domain/reclaim-policy.ts';
import type { EditDirtiness, EnvRunPhase, SpaceId, TabState } from '../shared/types.ts';

export interface SleepBatchOptions {
  includeActiveIfHidden?: boolean;
  envPhase?: EnvRunPhase;
  isEnvSelected?: boolean;
  isEnvPinned?: boolean;
  hasActiveLease?: boolean;
  hasManagedSession?: boolean;
  inFlightCommands?: number;
  hasActiveNetSession?: boolean;
}

export interface LiveTabSnapshot {
  id: string;
  state: TabState;
  editDirtiness: EditDirtiness;
  osProcessId?: number;
  devToolsOpened: boolean;
}

export interface TabProcessMetric {
  id: string;
  space: SpaceId;
  title: string;
  url: string;
  active: boolean;
  sleeping: boolean;
  audible: boolean;
  pid?: number;
}

/** 判定单个标签是否满足安全休眠前提（保护加载中、发声、未保存/未知编辑、DevTools 与可见激活标签）。 */
export function canSleepTab(options: {
  isActive: boolean;
  allowActive: boolean;
  spaceVisible: boolean;
  spaceAttached: boolean;
  state: TabState;
  editDirtiness: EditDirtiness;
  devToolsOpened: boolean;
}): boolean {
  if (options.isActive && (!options.allowActive || options.spaceVisible || options.spaceAttached)) {
    return false;
  }
  if (
    options.state.audible ||
    options.state.loading ||
    options.editDirtiness === 'edited' ||
    options.editDirtiness === 'unknown'
  ) {
    return false;
  }
  return !options.devToolsOpened;
}

/** 按单一 `tabReclaimDecision` 策略筛选可休眠标签 id（供 `sleepIdle` 与 `sleepAllInactive` 复用）。 */
export function selectSleepableTabIds(
  tabs: ReadonlyArray<{ id: string; state: TabState; editDirtiness: EditDirtiness }>,
  ctx: {
    envId: string;
    activeId?: string;
    spaceVisible: boolean;
    spaceAttached: boolean;
    leaseActive: boolean;
    idleThresholdMs: number;
    now: number;
    lastActiveMonoMs: (id: string) => number | null;
    options?: SleepBatchOptions;
  },
): { allowActive: boolean; ids: string[] } {
  const opts = ctx.options ?? {};
  const allowActive = Boolean(opts.includeActiveIfHidden) && !ctx.spaceVisible && !ctx.spaceAttached;
  const ids: string[] = [];
  for (const tab of tabs) {
    const isActive = tab.id === ctx.activeId;
    if (isActive && !allowActive) continue;
    const decision = tabReclaimDecision(
      {
        envId: ctx.envId,
        tabId: tab.id,
        envPhase: opts.envPhase ?? 'ready',
        isEnvSelected: opts.isEnvSelected ?? false,
        isEnvPinned: opts.isEnvPinned ?? false,
        isActiveTab: isActive && !allowActive,
        isVisibleInUi: isActive && (ctx.spaceVisible || ctx.spaceAttached),
        hasActiveLease: opts.hasActiveLease ?? ctx.leaseActive,
        hasManagedSession: opts.hasManagedSession ?? false,
        inFlightCommands: opts.inFlightCommands ?? 0,
        isAudible: tab.state.audible,
        isLoading: tab.state.loading,
        hasActiveNetSession: opts.hasActiveNetSession ?? false,
        editDirtiness: tab.editDirtiness,
        lastActiveMonoMs: ctx.lastActiveMonoMs(tab.id),
        idleThresholdMs: ctx.idleThresholdMs,
      },
      ctx.now,
    );
    if (decision.allowed) ids.push(tab.id);
  }
  return { allowActive, ids };
}

/** 判断标签是否应保持未降频（全局关降频、Agent 持权、主窗口展示或借挂隐藏宿主窗）。 */
export function isTabUnthrottled(ctx: {
  throttlingAllowed: boolean;
  leaseActive: boolean;
  isAttached: boolean;
  isBelow: boolean;
}): boolean {
  return !ctx.throttlingAllowed || ctx.leaseActive || ctx.isAttached || ctx.isBelow;
}

/** 聚合当前 Space 全部标签的进程归因信息（不触发休眠标签唤醒）。 */
export function aggregateTabProcessMetrics(
  list: ReadonlyArray<TabState>,
  activeId: string | undefined,
  getLive: (id: string) => LiveTabSnapshot | undefined,
): TabProcessMetric[] {
  return list.map((entry) => {
    const live = getLive(entry.id);
    const sleeping = Boolean(entry.sleeping) || !live;
    return {
      id: entry.id,
      space: entry.space,
      title: live ? live.state.title || entry.title : entry.title,
      url: live ? live.state.url || entry.url : entry.url,
      active: entry.id === activeId,
      sleeping,
      audible: live ? live.state.audible : false,
      pid: sleeping ? undefined : live?.osProcessId,
    };
  });
}

/** 记一条「刚关掉的标签」。没有地址的标签（about:blank）不入栈——重开一个空白页没意义。 */
export function pushRecentlyClosed(
  stack: Array<{ url: string; title: string }>,
  state: Pick<TabState, 'url' | 'title'>,
  maxDepth: number,
): void {
  if (!state.url || state.url === 'about:blank') return;
  stack.unshift({ url: state.url, title: state.title });
  if (stack.length > maxDepth) stack.length = maxDepth;
}
