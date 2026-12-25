import type {
  AgentSessionState,
  ControlOwner,
  EnvironmentSpace,
  EnvironmentStatus,
  PageKey,
  PreviewPurpose,
  ResolvedTarget,
  SpaceId,
  SpaceLayoutMode,
  TabState,
  TargetAbsentReason,
  WorkspaceView,
} from '../../shared/types.ts';

/** 供纯目标解析器消费的最小环境运行态快照（零 Electron 依赖）。 */
export interface TargetEnvSnapshot {
  readonly envId?: string;
  readonly runId?: string;
  readonly status?: EnvironmentStatus;
  readonly spaces?: ReadonlyArray<EnvironmentSpace>;
  readonly activeSpaceId?: SpaceId;
  readonly agentSession?: AgentSessionState;
  readonly owner?: ControlOwner;
}

export interface ResolvePreviewOptions {
  readonly expectedSpace?: SpaceId;
  readonly expectedKey?: Partial<PageKey>;
}

export interface ResolveWorkspaceViewOptions {
  readonly layoutMode: SpaceLayoutMode;
  readonly focusedSpace?: SpaceId;
  /** 双面同屏下检查器显式绑定的观察空间；省略时默认跟随主栏（Person）。 */
  readonly inspectorSpace?: SpaceId;
}

/** 将环境非运行状态映射为结构化缺席原因。 */
export function envAbsentReason(status?: EnvironmentStatus): TargetAbsentReason {
  switch (status) {
    case 'starting':
      return 'env-starting';
    case 'dormant':
      return 'env-dormant';
    case 'error':
      return 'env-error';
    case 'stopped':
    default:
      return 'env-stopped';
  }
}

/** 从标签运行态构造唯一主文档代际键。 */
export function pageKeyOf(envId: string, spaceId: SpaceId, tab: TabState, runId?: string): PageKey {
  return {
    envId,
    ...(runId ? { runId } : {}),
    spaceId,
    tabId: tab.id,
    documentVersion: tab.documentVersion ?? 1,
  };
}

/** 严格判断两枚 PageKey 是否指向完全相同的运行代际、空间、标签与文档版本。 */
export function isSamePageKey(a: PageKey | undefined, b: PageKey | undefined): boolean {
  if (!a || !b) return false;
  return (
    a.envId === b.envId &&
    a.runId === b.runId &&
    a.spaceId === b.spaceId &&
    a.tabId === b.tabId &&
    a.documentVersion === b.documentVersion &&
    a.frameScope === b.frameScope
  );
}

/** 校验实际采集到的 PageKey 是否匹配调用方声明的预期子集（省略字段视为不限定）。 */
export function matchesExpectedPageKey(actual: PageKey, expected?: Partial<PageKey>): boolean {
  if (!expected) return true;
  if (expected.envId !== undefined && actual.envId !== expected.envId) return false;
  if (expected.runId !== undefined && actual.runId !== expected.runId) return false;
  if (expected.spaceId !== undefined && actual.spaceId !== expected.spaceId) return false;
  if (expected.tabId !== undefined && actual.tabId !== expected.tabId) return false;
  if (expected.documentVersion !== undefined && actual.documentVersion !== expected.documentVersion) return false;
  if (expected.frameScope !== undefined && actual.frameScope !== expected.frameScope) return false;
  return true;
}

/** 纯只读解析指定空间的当前有效活动标签；绝不触发唤醒、建标签或跨空间回退。 */
export function resolveSpaceTarget(env: TargetEnvSnapshot | undefined, spaceId: SpaceId): ResolvedTarget {
  if (!env || !env.envId) {
    return { status: 'absent', spaceId, reason: 'no-env-selected' };
  }
  if (env.status !== 'running') {
    return { status: 'absent', envId: env.envId, spaceId, reason: envAbsentReason(env.status) };
  }
  const space = env.spaces?.find((item) => item.id === spaceId);
  if (!space || space.tabs.length === 0) {
    return { status: 'absent', envId: env.envId, spaceId, reason: 'space-has-no-tab' };
  }
  const activeTab = space.activeTabId ? space.tabs.find((tab) => tab.id === space.activeTabId) : space.tabs[0];
  if (!activeTab) {
    return { status: 'absent', envId: env.envId, spaceId, reason: 'target-destroyed' };
  }
  if (activeTab.sleeping) {
    return { status: 'absent', envId: env.envId, spaceId, reason: 'tab-sleeping' };
  }
  return {
    status: 'present',
    key: pageKeyOf(env.envId, spaceId, activeTab, env.runId),
    url: activeTab.url,
    title: activeTab.title,
    loadState: activeTab.error ? 'failed' : activeTab.loading ? 'loading' : 'loaded',
    editDirtiness: 'unknown',
  };
}

/**
 * 按业务意图解析巡检缩略图目标：
 * - `purpose === 'agent-task'` 强制只解析 `agent` Space，绝不回退读取 `person` Space；
 * - `purpose === 'workspace-current'` 按 `expectedSpace ?? env.activeSpaceId ?? 'person'` 严格解析单空间。
 */
export function resolvePreviewTarget(
  env: TargetEnvSnapshot | undefined,
  purpose: PreviewPurpose = 'workspace-current',
  options?: ResolvePreviewOptions,
): ResolvedTarget {
  const spaceId: SpaceId =
    purpose === 'agent-task' ? 'agent' : (options?.expectedSpace ?? env?.activeSpaceId ?? 'person');
  return resolveSpaceTarget(env, spaceId);
}

/** 实现 §4.1 场景矩阵：从环境快照与布局模式生成主进程权威 WorkspaceView。 */
export function resolveWorkspaceView(
  env: TargetEnvSnapshot | undefined,
  options: ResolveWorkspaceViewOptions,
): WorkspaceView {
  const activeSpace: SpaceId = env?.activeSpaceId ?? 'person';
  const personTarget = resolveSpaceTarget(env, 'person');
  const agentTarget = resolveSpaceTarget(env, 'agent');

  if (options.layoutMode === 'split') {
    const inspectorSpace: SpaceId = options.inspectorSpace === 'agent' ? 'agent' : 'person';
    return {
      layoutMode: 'split',
      visibleSlots: [
        { slot: 'primary', spaceId: 'person', target: personTarget },
        { slot: 'secondary', spaceId: 'agent', target: agentTarget },
      ],
      toolbarTarget: personTarget,
      focusedSpace: options.focusedSpace ?? 'person',
      agentActiveTarget: agentTarget,
      inspectorTarget: inspectorSpace === 'agent' ? agentTarget : personTarget,
    };
  }

  const visibleTarget = activeSpace === 'agent' ? agentTarget : personTarget;
  return {
    layoutMode: 'single',
    visibleSlots: [{ slot: 'primary', spaceId: activeSpace, target: visibleTarget }],
    toolbarTarget: visibleTarget,
    focusedSpace: options.focusedSpace ?? activeSpace,
    agentActiveTarget: agentTarget,
    inspectorTarget: visibleTarget,
  };
}
