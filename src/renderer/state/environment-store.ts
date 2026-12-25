import { useSyncExternalStore } from 'react';
import { toast } from 'sonner';
import { formatUiError } from '@/lib/labels';
import type { Environment, EventRecord, Group, NavigationAction, PageKey, SpaceId, TabRef } from '@shared/types';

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
  ready: false,
  error: undefined,
  pendingDirtyHibernate: undefined,
  activeDemoResult: undefined,
  demoError: undefined,
};

let started = false;
let refreshing = false;
let pendingRefresh = false;
let refreshSeq = 0;
const listeners = new Set<() => void>();

export function resetEnvironmentStoreForTests(): void {
  refreshSeq += 1;
  started = false;
  refreshing = false;
  pendingRefresh = false;
  state = {
    environments: [],
    groups: [],
    events: [],
    selected: undefined,
    ready: false,
    error: undefined,
    pendingDirtyHibernate: undefined,
    activeDemoResult: undefined,
    demoError: undefined,
  };
  emit();
}

function emit(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  ensureEnvironmentStoreStarted();
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export async function refreshEnvironments(): Promise<void> {
  if (typeof window === 'undefined' || !window.envApi) return;
  if (refreshing) {
    pendingRefresh = true;
    return;
  }
  refreshing = true;
  const seq = ++refreshSeq;
  try {
    const [environments, groups, selectedId, events] = await Promise.all([
      window.envApi.list(),
      window.envApi.groups(),
      window.envApi.selected(),
      window.envApi.events(),
    ]);
    if (seq !== refreshSeq) return;
    const nextSelected = selectedId ?? environments[0]?.id;
    const nextDemoResult =
      state.activeDemoResult && environments.some((env) => env.id === state.activeDemoResult?.envId)
        ? state.activeDemoResult
        : undefined;
    state = {
      ...state,
      environments,
      groups,
      events,
      selected: nextSelected,
      ready: true,
      error: undefined,
      activeDemoResult: nextDemoResult,
    };
    emit();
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
  void refreshEnvironments();
  window.envApi.onEnvDelta((payload) => {
    // 下载进度变更不影响环境/分组/事件列表，避免下载期间触发全量列表重拉
    if (payload?.reason === 'downloads') return;
    void refreshEnvironments();
  });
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
