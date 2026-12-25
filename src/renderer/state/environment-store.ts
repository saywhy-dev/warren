import { useSyncExternalStore } from 'react';
import { toast } from 'sonner';
import { formatUiError } from '@/lib/labels';
import type {
  DownloadItemInfo,
  Environment,
  EventRecord,
  Group,
  NavigationAction,
  PageKey,
  SpaceId,
  TabRef,
  WorkspaceDelta,
  WorkspaceSnapshot,
} from '@shared/types';
import {
  applyWorkspaceDelta,
  applyWorkspaceSnapshot,
  createWorkspaceClientState,
  markWorkspaceResyncInFlight,
  materializeWorkspaceSnapshot,
  type WorkspaceClientState,
} from '@shared/workspace-client';

export interface PendingDirtyHibernate {
  envId: string;
  envName: string;
  dirtyTabCount: number;
  dirtiness: 'edited' | 'unknown';
  confirmToken?: string;
  reconfirmReason?: 'edited-during-confirm';
}

export interface OnboardingDemoResult {
  envId: string;
  personUrl: string;
  agentUrl: string;
  sessionId?: string;
}

export interface EnvironmentSnapshot {
  environments: Environment[];
  groups: Group[];
  events: EventRecord[];
  selected?: string;
  latestEventCursor?: number;
  ready: boolean;
  /** 首屏或列表拉取失败时的用户可读错误，成功刷新后自动清空。 */
  error?: string;
  /** 手动休眠命中未提交编辑（或 unknown）时挂起的知情确认目标。 */
  pendingDirtyHibernate?: PendingDirtyHibernate;
  /** 最近一次在当前会话完成的本地协作示例结果（对应环境删除后自动清理）。 */
  activeDemoResult?: OnboardingDemoResult;
  /** 最近一次启动协作示例失败时的用户可读错误（确保从 empty-workspace 切到 stopped 仍可见）。 */
  demoError?: string;
}

let state: EnvironmentSnapshot = {
  environments: [],
  groups: [],
  events: [],
  selected: undefined,
  latestEventCursor: 0,
  ready: false,
  error: undefined,
  pendingDirtyHibernate: undefined,
  activeDemoResult: undefined,
  demoError: undefined,
};

let clientState: WorkspaceClientState = createWorkspaceClientState();
let started = false;
let subscribed = false;
let refreshing = false;
let pendingRefresh = false;
let resyncInFlightPromise: Promise<void> | null = null;
let refreshSeq = 0;

let eventsObserverActive = false;
let eventsObserverEnvId: string | undefined;
let lastFetchedEventCursor = 0;
let eventsFetching = false;
let pendingEventsRefresh = false;
let eventsSeq = 0;

let downloadsById: Record<string, DownloadItemInfo> = {};
const listeners = new Set<() => void>();
const downloadListeners = new Set<() => void>();
let unsubscribeWorkspaceDelta: (() => void) | null = null;
let unsubscribeDownloadDelta: (() => void) | null = null;
let unsubscribeLegacyEnvDelta: (() => void) | null = null;

function cleanupSubscriptions(): void {
  unsubscribeWorkspaceDelta?.();
  unsubscribeWorkspaceDelta = null;
  unsubscribeDownloadDelta?.();
  unsubscribeDownloadDelta = null;
  unsubscribeLegacyEnvDelta?.();
  unsubscribeLegacyEnvDelta = null;
  subscribed = false;
}

export function resetEnvironmentStoreForTests(): void {
  cleanupSubscriptions();
  refreshSeq += 1;
  eventsSeq += 1;
  started = false;
  refreshing = false;
  pendingRefresh = false;
  resyncInFlightPromise = null;
  eventsObserverActive = false;
  eventsObserverEnvId = undefined;
  lastFetchedEventCursor = 0;
  eventsFetching = false;
  pendingEventsRefresh = false;
  downloadsById = {};
  clientState = createWorkspaceClientState();
  state = {
    environments: [],
    groups: [],
    events: [],
    selected: undefined,
    latestEventCursor: 0,
    ready: false,
    error: undefined,
    pendingDirtyHibernate: undefined,
    activeDemoResult: undefined,
    demoError: undefined,
  };
  emit();
  emitDownloads();
}

function emit(): void {
  for (const listener of listeners) listener();
}

function emitDownloads(): void {
  for (const listener of downloadListeners) listener();
}

function syncStateFromClient(): void {
  const materialized = materializeWorkspaceSnapshot(clientState);
  const nextSelected = materialized.selectedId ?? undefined;
  const nextDemoResult =
    state.activeDemoResult && materialized.environments.some((env) => env.id === state.activeDemoResult?.envId)
      ? state.activeDemoResult
      : undefined;
  state = {
    ...state,
    environments: materialized.environments,
    groups: materialized.groups,
    selected: nextSelected,
    latestEventCursor: materialized.latestEventCursor,
    ready: true,
    error: undefined,
    activeDemoResult: nextDemoResult,
  };
  emit();
}

function subscribe(listener: () => void): () => void {
  ensureEnvironmentStoreStarted();
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** 独立订阅下载进度增量流，不触发工作台环境列表重渲染或重拉。 */
export function subscribeDownloads(listener: () => void): () => void {
  ensureWorkspaceSubscriptions();
  downloadListeners.add(listener);
  return () => downloadListeners.delete(listener);
}

export function getDownloadSnapshot(): Record<string, DownloadItemInfo> {
  return downloadsById;
}

export function getWorkspaceClientSnapshot(): WorkspaceSnapshot {
  return materializeWorkspaceSnapshot(clientState);
}

function mergeEvents(existing: readonly EventRecord[], incoming: readonly EventRecord[]): EventRecord[] {
  if (incoming.length === 0) return [...existing];
  const seen = new Set(existing.map((item) => item.id));
  const next = [...existing];
  for (const item of incoming) {
    if (!seen.has(item.id)) {
      seen.add(item.id);
      next.push(item);
    }
  }
  return next;
}

/** 按需拉取事件历史（仅检查器「事件」页签激活或显式调用时触发）。 */
export async function refreshEvents(options?: {
  envId?: string;
  beforeId?: number;
  afterId?: number;
  limit?: number;
}): Promise<void> {
  if (typeof window === 'undefined' || !window.envApi) return;
  if (eventsFetching) {
    pendingEventsRefresh = true;
    return;
  }
  eventsFetching = true;
  const seq = ++eventsSeq;
  try {
    if (typeof window.envApi.eventsPage === 'function') {
      const incremental =
        options?.afterId !== undefined || (options?.beforeId === undefined && lastFetchedEventCursor > 0);
      const afterId = options?.afterId ?? (incremental ? lastFetchedEventCursor : undefined);
      const page = await window.envApi.eventsPage({
        ...(options?.envId ? { envId: options.envId } : {}),
        ...(options?.beforeId !== undefined ? { beforeId: options.beforeId } : {}),
        ...(afterId !== undefined && afterId > 0 ? { afterId } : {}),
        limit: options?.limit ?? 120,
      });
      if (seq !== eventsSeq) return;
      const nextEvents =
        afterId !== undefined && afterId > 0 && state.events.length > 0
          ? mergeEvents(state.events, page.events)
          : page.events;
      lastFetchedEventCursor = Math.max(lastFetchedEventCursor, page.latestCursor, clientState.latestEventCursor);
      state = { ...state, events: nextEvents };
      emit();
    } else {
      const events = await window.envApi.events(options?.envId);
      if (seq !== eventsSeq) return;
      lastFetchedEventCursor = Math.max(lastFetchedEventCursor, clientState.latestEventCursor, events.length);
      state = { ...state, events };
      emit();
    }
  } catch (error) {
    if (seq !== eventsSeq) return;
    console.warn('[environment-store] 按需拉取事件历史失败:', formatUiError(error));
  } finally {
    if (seq === eventsSeq) {
      eventsFetching = false;
      if (pendingEventsRefresh) {
        pendingEventsRefresh = false;
        if (eventsObserverActive) {
          void refreshEvents({ envId: eventsObserverEnvId });
        }
      }
    }
  }
}

/** 同步检查器「事件」页签是否处于活跃态；开启时或游标前进时才拉取事件历史。 */
export function setEventsObserverActive(active: boolean, envId?: string): void {
  const becameActive = active && !eventsObserverActive;
  eventsObserverActive = active;
  eventsObserverEnvId = envId;
  if (!active) return;
  if (becameActive || clientState.latestEventCursor > lastFetchedEventCursor) {
    void refreshEvents();
  }
}

async function fetchAuthoritativeSnapshot(): Promise<WorkspaceSnapshot> {
  if (typeof window.envApi.workspaceSnapshot === 'function') {
    return window.envApi.workspaceSnapshot();
  }
  const [environments, groups, selectedId] = await Promise.all([
    window.envApi.list(),
    window.envApi.groups(),
    window.envApi.selected(),
  ]);
  return {
    streamId: clientState.streamId ?? 'legacy-stream',
    revision: clientState.revision + 1,
    environments,
    groups,
    selectedId: selectedId ?? null,
    latestEventCursor: clientState.latestEventCursor,
  };
}

function triggerResyncSnapshot(): Promise<void> {
  if (resyncInFlightPromise) return resyncInFlightPromise;
  if (typeof window === 'undefined' || !window.envApi) return Promise.resolve();
  clientState = markWorkspaceResyncInFlight(clientState);
  const seq = ++refreshSeq;
  const run = (async () => {
    try {
      const snapshot = await fetchAuthoritativeSnapshot();
      if (seq !== refreshSeq) return;
      const applied = applyWorkspaceSnapshot(clientState, snapshot);
      clientState = applied.state;
      syncStateFromClient();
      if (eventsObserverActive && clientState.latestEventCursor > lastFetchedEventCursor) {
        void refreshEvents();
      }
      if (applied.shouldRequestResync) {
        resyncInFlightPromise = null;
        await triggerResyncSnapshot();
        return;
      }
    } catch (error) {
      if (seq !== refreshSeq) return;
      clientState = {
        ...clientState,
        resyncInFlight: false,
        pendingResyncRequested: false,
      };
      console.error('[environment-store] 刷新环境列表失败:', error);
      state = {
        ...state,
        ready: true,
        error: formatUiError(error, '无法加载环境列表，请稍后重试'),
      };
      emit();
    } finally {
      if (seq === refreshSeq) {
        resyncInFlightPromise = null;
      }
    }
  })();
  resyncInFlightPromise = run;
  return run;
}

function handleWorkspaceDelta(delta: WorkspaceDelta): void {
  const result = applyWorkspaceDelta(clientState, delta);
  clientState = result.state;
  if (result.action === 'applied') {
    syncStateFromClient();
    if (eventsObserverActive && clientState.latestEventCursor > lastFetchedEventCursor) {
      void refreshEvents();
    }
  }
  if (result.shouldRequestResync) {
    void triggerResyncSnapshot();
  }
}

function ensureWorkspaceSubscriptions(): void {
  if (subscribed || typeof window === 'undefined' || !window.envApi) return;
  subscribed = true;
  if (typeof window.envApi.onWorkspaceDelta === 'function') {
    unsubscribeWorkspaceDelta = window.envApi.onWorkspaceDelta(handleWorkspaceDelta);
  }
  if (typeof window.envApi.onDownloadDelta === 'function') {
    unsubscribeDownloadDelta = window.envApi.onDownloadDelta((payload) => {
      if (!payload?.download?.downloadId) return;
      downloadsById = {
        ...downloadsById,
        [payload.download.downloadId]: payload.download,
      };
      emitDownloads();
    });
  }
  if (typeof window.envApi.onEnvDelta === 'function') {
    unsubscribeLegacyEnvDelta = window.envApi.onEnvDelta((payload) => {
      // 下载进度变更与非工作台实体表变更（settings / domainPrefs）绝不触发工作台重拉
      if (payload?.reason === 'downloads' || payload?.reason === 'settings' || payload?.reason === 'domainPrefs') {
        return;
      }
      // 工作台实体状态由 workspaceSnapshot() + onWorkspaceDelta 唯一驱动；仅兼容未暴露 onWorkspaceDelta 的旧宿主
      if (typeof window.envApi.onWorkspaceDelta === 'function') return;
      void refreshEnvironments();
    });
  }
}

export async function refreshEnvironments(): Promise<void> {
  if (typeof window === 'undefined' || !window.envApi) return;
  ensureWorkspaceSubscriptions();
  if (refreshing || resyncInFlightPromise) {
    pendingRefresh = true;
    if (resyncInFlightPromise) await resyncInFlightPromise;
    return;
  }
  refreshing = true;
  const seq = ++refreshSeq;
  try {
    const snapshot = await fetchAuthoritativeSnapshot();
    if (seq !== refreshSeq) return;
    const applied = applyWorkspaceSnapshot(clientState, snapshot);
    clientState = applied.state;
    syncStateFromClient();
    if (eventsObserverActive && clientState.latestEventCursor > lastFetchedEventCursor) {
      void refreshEvents();
    }
    if (applied.shouldRequestResync) {
      refreshing = false;
      await triggerResyncSnapshot();
      return;
    }
  } catch (error) {
    if (seq !== refreshSeq) return;
    console.error('[environment-store] 刷新环境列表失败:', error);
    state = {
      ...state,
      ready: true,
      error: formatUiError(error, '无法加载环境列表，请稍后重试'),
    };
    emit();
  } finally {
    if (seq === refreshSeq) {
      refreshing = false;
      if (pendingRefresh) {
        pendingRefresh = false;
        void refreshEnvironments();
      }
    }
  }
}

/** 清除首屏加载错误并重新拉取环境列表。 */
export async function retryLoadEnvironments(): Promise<void> {
  state = {
    ...state,
    ready: false,
    error: undefined,
  };
  emit();
  await refreshEnvironments();
}

export function ensureEnvironmentStoreStarted(): void {
  if (started || typeof window === 'undefined' || !window.envApi) return;
  started = true;
  // 严格先注册增量订阅暂存早到包，再发起首份权威快照拉取
  ensureWorkspaceSubscriptions();
  void refreshEnvironments();
}

export function getEnvironmentSnapshot(): EnvironmentSnapshot {
  return state;
}

export function useEnvironmentState(): EnvironmentSnapshot {
  return useSyncExternalStore(subscribe, getEnvironmentSnapshot, getEnvironmentSnapshot);
}

async function runAction(action: () => Promise<unknown>, failureMessage: string): Promise<boolean> {
  try {
    await action();
    return true;
  } catch (error) {
    toast.error(failureMessage, {
      description: formatUiError(error, failureMessage),
    });
    return false;
  }
}

function countDirtyTabs(env?: Environment): number {
  if (!env) return 1;
  const tabs = env.spaces.length > 0 ? env.spaces.flatMap((space) => space.tabs) : (env.tabs ?? []);
  const dirtyCount = tabs.filter((tab) => tab.editDirtiness === 'edited' || tab.editDirtiness === 'unknown').length;
  return dirtyCount > 0 ? dirtyCount : 1;
}

function setPendingDirtyHibernate(next?: PendingDirtyHibernate): void {
  state = { ...state, pendingDirtyHibernate: next };
  emit();
}

export const environmentActions = {
  retryLoad: () => retryLoadEnvironments(),
  dismissDirtyHibernate: () => {
    if (state.pendingDirtyHibernate) setPendingDirtyHibernate(undefined);
  },
  select: (id: string) => runAction(() => window.envApi.select(id), '切换环境失败'),
  selectSpace: (id: string, space: SpaceId) => runAction(() => window.envApi.spaceSelect(id, space), '切换空间失败'),
  start: (id: string) => runAction(() => window.envApi.start(id), '启动失败'),
  stop: (id: string) => runAction(() => window.envApi.stop(id), '停止失败'),
  hibernate: async (id: string, options?: { discardUnsaved?: boolean; confirmToken?: string }): Promise<boolean> => {
    const env = state.environments.find((item) => item.id === id);
    const isDiscard = options?.discardUnsaved === true;
    const requestOptions = isDiscard
      ? options.confirmToken
        ? { discardUnsaved: true, confirmToken: options.confirmToken }
        : { discardUnsaved: true }
      : undefined;

    try {
      const res = requestOptions
        ? await window.envApi.hibernate(id, requestOptions)
        : await window.envApi.hibernate(id);
      if (res.ok) {
        if (state.pendingDirtyHibernate?.envId === id) setPendingDirtyHibernate(undefined);
        toast.success(`环境 ${env?.name ?? id} 已休眠；保留登录状态与标签网址，唤醒时页面会重新加载`);
        return true;
      }
      if (res.blockedReason === 'unsaved-edits') {
        const prev = state.pendingDirtyHibernate?.envId === id ? state.pendingDirtyHibernate : undefined;
        setPendingDirtyHibernate({
          envId: id,
          envName: env?.name ?? prev?.envName ?? id,
          dirtyTabCount:
            res.dirtyTabCount && res.dirtyTabCount > 0
              ? res.dirtyTabCount
              : (prev?.dirtyTabCount ?? countDirtyTabs(env)),
          dirtiness:
            env?.editDirtiness === 'unknown' || (isDiscard && prev?.dirtiness === 'unknown') ? 'unknown' : 'edited',
          confirmToken: res.confirmToken,
          reconfirmReason: isDiscard ? 'edited-during-confirm' : undefined,
        });
        return false;
      }
      if (state.pendingDirtyHibernate?.envId === id) setPendingDirtyHibernate(undefined);
      if (res.blockedReason === 'capacity') {
        toast.error(formatUiError('CAPACITY_BLOCKED'));
      } else {
        toast.info(`环境 ${env?.name ?? id} 当前受保护（正在查看、已固定或由 Agent 持有），暂无法休眠`);
      }
      return false;
    } catch (error) {
      toast.error('休眠环境失败', {
        description: formatUiError(error, '休眠环境失败'),
      });
      return false;
    }
  },
  hibernateBackground: () =>
    runAction(async () => {
      const res = await window.envApi.hibernateBackground();
      if (res.count > 0) toast.success(`已休眠 ${res.count} 个后台环境`);
      else toast.info('当前没有可安全休眠的后台环境');
    }, '批量休眠后台环境失败'),
  wake: (id: string) => runAction(() => window.envApi.wake(id), '唤醒环境失败'),
  clearCache: (id: string) =>
    runAction(async () => {
      const res = await window.envApi.clearEnvCache(id);
      if (res.ok) toast.success(`已清理环境 ${id} 的 HTTP 缓存（登录态保留）`);
      else toast.info(`环境 ${id} 尚未初始化缓存`);
    }, '清理环境缓存失败'),
  clearAllCaches: () =>
    runAction(async () => {
      const res = await window.envApi.clearAllCaches();
      toast.success(`已清理 ${res.cleared} 个环境的 HTTP 缓存（登录态保留）`);
    }, '清理全部缓存失败'),
  remove: (id: string) => runAction(() => window.envApi.remove(id), '删除失败'),
  takeover: (id: string, space: SpaceId = 'agent', options?: { expectedKey?: Partial<PageKey> }) =>
    runAction(() => window.envApi.takeover(id, space, options), '接管失败'),
  release: (id: string, space: SpaceId = 'agent') => runAction(() => window.envApi.release(id, space), '交还失败'),
  finishAgentSession: (id: string) => runAction(() => window.envApi.finishAgentSession(id), '结束 AI 托管失败'),
  approveAgentControl: async (id: string): Promise<boolean> => {
    try {
      if (typeof window.envApi.approveAgentControl !== 'function') {
        toast.error('当前版本暂不支持批准控制权操作');
        return false;
      }
      const res = await window.envApi.approveAgentControl(id);
      await refreshEnvironments();
      if (res.approved) {
        toast.success('已批准 Agent 接管控制权');
        return true;
      }
      toast.info('当前没有待批准的控制请求');
      return false;
    } catch (error) {
      toast.error('批准控制权失败', {
        description: formatUiError(error, '批准控制权失败'),
      });
      return false;
    }
  },
  rejectAgentControl: async (id: string): Promise<boolean> => {
    try {
      if (typeof window.envApi.rejectAgentControl !== 'function') {
        toast.error('当前版本暂不支持拒绝控制权操作');
        return false;
      }
      const res = await window.envApi.rejectAgentControl(id);
      await refreshEnvironments();
      if (res.rejected) {
        toast.success('已拒绝此次 Agent 控制请求');
        return true;
      }
      toast.info('当前没有待拒绝的控制请求');
      return false;
    } catch (error) {
      toast.error('拒绝控制权失败', {
        description: formatUiError(error, '拒绝控制权失败'),
      });
      return false;
    }
  },
  runOnboardingDemo: async (options?: {
    envId?: string;
  }): Promise<{ ok: true; result: OnboardingDemoResult } | { ok: false; error: string }> => {
    if (state.demoError) {
      state = { ...state, demoError: undefined };
      emit();
    }
    try {
      const result = await window.envApi.runOnboardingDemo(options);
      await window.envApi.select(result.envId).catch((err) => {
        console.warn('[environment-store] 选中协作示例环境失败:', formatUiError(err));
      });
      state = { ...state, activeDemoResult: result, selected: result.envId, demoError: undefined };
      emit();
      await refreshEnvironments();
      if (state.selected !== result.envId && state.environments.some((env) => env.id === result.envId)) {
        state = { ...state, selected: result.envId, activeDemoResult: result, demoError: undefined };
        emit();
      }
      return { ok: true, result };
    } catch (error) {
      const message = formatUiError(error, '创建并启动协作示例失败');
      state = { ...state, demoError: message };
      emit();
      toast.error('创建并启动协作示例失败', {
        description: message,
      });
      return { ok: false, error: message };
    }
  },
  clearDemoError: () => {
    if (state.demoError) {
      state = { ...state, demoError: undefined };
      emit();
    }
  },
  clearDemoBanner: () => {
    if (state.activeDemoResult) {
      state = { ...state, activeDemoResult: undefined };
      emit();
    }
  },
  cleanupDemo: async (envId: string): Promise<boolean> => {
    const isTrackedDemo = state.activeDemoResult?.envId === envId || envId === 'warren-demo';
    if (!isTrackedDemo) {
      toast.error('仅允许清理本地协作示例环境，已拦截误删风险');
      return false;
    }
    let removed = true;
    const ok = await runAction(async () => {
      if (typeof window.envApi.cleanupOnboardingDemo === 'function') {
        const res = await window.envApi.cleanupOnboardingDemo(envId);
        removed = res.removed;
        return;
      }
      await window.envApi.remove(envId);
    }, '清理示例环境失败');
    if (ok) {
      state = { ...state, activeDemoResult: undefined, demoError: undefined };
      emit();
      await refreshEnvironments();
      if (removed) toast.success('已清理本地协作示例环境');
      else toast.info('本地协作示例环境已不存在');
    }
    return ok && removed;
  },
  renameGroup: (id: string, name: string) => runAction(() => window.envApi.groupRename(id, name), '重命名分组失败'),
  removeGroup: (id: string) => runAction(() => window.envApi.groupRemove(id), '删除分组失败'),
  toggleGroup: (id: string, collapsed: boolean) =>
    runAction(() => window.envApi.groupCollapse(id, collapsed), '切换分组失败'),
  moveToGroup: (id: string, groupId: string | undefined) =>
    runAction(() => window.envApi.moveToGroup(id, groupId), '移动分组失败'),
  tabCreate: (id: string, space: SpaceId, url?: string, activate = true) =>
    runAction(() => window.envApi.tabCreate(id, space, url, activate), '新建标签失败'),
  tabSelect: (id: string, space: SpaceId, ref: TabRef) =>
    runAction(() => window.envApi.tabSelect(id, space, ref), '切换标签失败'),
  tabReload: (
    id: string,
    space: SpaceId,
    ref: TabRef,
    options?: { hard?: boolean; expectedDocumentVersion?: number },
  ) => runAction(() => window.envApi.tabReload(id, space, ref, options), '刷新标签失败'),
  tabClose: (id: string, space: SpaceId, ref: TabRef) =>
    runAction(() => window.envApi.tabClose(id, space, ref), '关闭标签失败'),
  tabCloseOthers: (id: string, space: SpaceId, ref: TabRef) =>
    runAction(() => window.envApi.tabCloseOthers(id, space, ref), '关闭其他标签失败'),
  tabCloseRight: (id: string, space: SpaceId, ref: TabRef) =>
    runAction(() => window.envApi.tabCloseRight(id, space, ref), '关闭右侧标签失败'),
  tabReorder: (id: string, space: SpaceId, from: number, to: number) =>
    runAction(() => window.envApi.tabReorder(id, space, from, to), '调整标签顺序失败'),
  tabReopen: (id: string, space: SpaceId) => runAction(() => window.envApi.tabReopen(id, space), '恢复关闭标签失败'),
  tabMute: (id: string, space: SpaceId, ref: TabRef, muted: boolean) =>
    runAction(() => window.envApi.tabMute(id, space, ref, muted), '切换静音失败'),
  tabSleep: (id: string, space: SpaceId, ref: TabRef) =>
    runAction(async () => {
      const res = await window.envApi.tabSleep(id, space, ref);
      if (!res.ok) toast.info('当前激活、加载中、发声中或打开 DevTools 的标签无法休眠');
    }, '休眠标签失败'),
  sleepIdleTabs: (id?: string) =>
    runAction(async () => {
      const res = await window.envApi.sleepIdleTabs(id);
      if (res.slept > 0) toast.success(`已休眠 ${res.slept} 个非激活标签`);
      else toast.info('没有可安全休眠的非激活标签');
    }, '释放非激活标签失败'),
  navigate: (id: string, space: SpaceId, action: NavigationAction) =>
    runAction(() => window.envApi.humanNavigate(id, space, action), '导航失败'),
  startAndNavigate: (id: string, space: SpaceId, url: string) =>
    runAction(async () => {
      await window.envApi.start(id);
      try {
        await window.envApi.humanNavigate(id, space, { kind: 'goto', url });
      } catch {
        await window.envApi.tabCreate(id, space, url, true);
      }
    }, '启动并打开地址失败'),
};
