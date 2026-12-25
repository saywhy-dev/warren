import type { Environment, Group, WorkspaceDelta, WorkspaceSnapshot } from './types/environment.ts';

export const DEFAULT_MAX_PENDING_DELTAS = 256;

export type WorkspaceResyncReason = 'gap' | 'stream-changed' | 'buffer-overflow';

export interface WorkspaceClientState {
  readonly initialized: boolean;
  readonly streamId: string | null;
  readonly revision: number;
  readonly environmentsById: Readonly<Record<string, Environment>>;
  readonly groupsById: Readonly<Record<string, Group>>;
  readonly selectedId: string | null;
  readonly latestEventCursor: number;
  readonly pendingDeltas: readonly WorkspaceDelta[];
  readonly resyncInFlight: boolean;
  readonly resyncReason: WorkspaceResyncReason | null;
  readonly pendingResyncRequested: boolean;
}

export type WorkspaceApplyAction =
  | 'applied'
  | 'applied-snapshot'
  | 'ignored-stale'
  | 'buffered-pre-init'
  | 'buffered-gap'
  | 'stream-changed'
  | 'buffer-overflow';

export interface WorkspaceApplyResult {
  readonly state: WorkspaceClientState;
  readonly action: WorkspaceApplyAction;
  readonly appliedDeltas: number;
  /** 为 true 时调用方应发起一次全量 `workspaceSnapshot()` 重同步（同一缺口期内只会置 true 一次）。 */
  readonly shouldRequestResync: boolean;
  readonly resyncReason?: WorkspaceResyncReason;
}

/** 规范化环境排序：与服务端权威投影保持严格一致。 */
export function compareWorkspaceEnvironments(a: Environment, b: Environment): number {
  if (a.order !== b.order) return a.order - b.order;
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** 规范化分组排序：与服务端权威投影保持严格一致。 */
export function compareWorkspaceGroups(a: Group, b: Group): number {
  if (a.order !== b.order) return a.order - b.order;
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export function createWorkspaceClientState(): WorkspaceClientState {
  return {
    initialized: false,
    streamId: null,
    revision: 0,
    environmentsById: {},
    groupsById: {},
    selectedId: null,
    latestEventCursor: 0,
    pendingDeltas: [],
    resyncInFlight: false,
    resyncReason: null,
    pendingResyncRequested: false,
  };
}

/** 标记客户端已发起一次全量重同步请求，防止同一缺口内并发重复重拉。 */
export function markWorkspaceResyncInFlight(state: WorkspaceClientState): WorkspaceClientState {
  if (state.resyncInFlight && state.pendingResyncRequested) return state;
  return {
    ...state,
    resyncInFlight: true,
    pendingResyncRequested: true,
  };
}

function insertDeltaSorted(existing: readonly WorkspaceDelta[], incoming: WorkspaceDelta): readonly WorkspaceDelta[] {
  const isDup = existing.some(
    (d) =>
      d.streamId === incoming.streamId &&
      d.fromRevision === incoming.fromRevision &&
      d.toRevision === incoming.toRevision,
  );
  if (isDup) return existing;
  const next = [...existing, incoming];
  next.sort((a, b) => a.fromRevision - b.fromRevision || a.toRevision - b.toRevision);
  return next;
}

function applySingleDelta(state: WorkspaceClientState, delta: WorkspaceDelta): WorkspaceClientState {
  const nextEnvs: Record<string, Environment> = { ...state.environmentsById };
  for (const removedId of delta.removedEnvIds) {
    delete nextEnvs[removedId];
  }
  for (const env of delta.upserts) {
    nextEnvs[env.id] = env;
  }

  let nextGroups = state.groupsById;
  if (
    (delta.removedGroupIds && delta.removedGroupIds.length > 0) ||
    (delta.groupUpserts && delta.groupUpserts.length > 0)
  ) {
    const mutableGroups: Record<string, Group> = { ...state.groupsById };
    if (delta.removedGroupIds) {
      for (const removedId of delta.removedGroupIds) {
        delete mutableGroups[removedId];
      }
    }
    if (delta.groupUpserts) {
      for (const group of delta.groupUpserts) {
        mutableGroups[group.id] = group;
      }
    }
    nextGroups = mutableGroups;
  }

  const nextSelectedId = delta.hasSelectionChange ? (delta.selectedId ?? null) : state.selectedId;
  const nextEventCursor =
    typeof delta.latestEventCursor === 'number'
      ? Math.max(state.latestEventCursor, delta.latestEventCursor)
      : state.latestEventCursor;

  return {
    ...state,
    revision: delta.toRevision,
    environmentsById: nextEnvs,
    groupsById: nextGroups,
    selectedId: nextSelectedId,
    latestEventCursor: nextEventCursor,
  };
}

function drainContiguousDeltas(
  state: WorkspaceClientState,
  pending: readonly WorkspaceDelta[],
): { state: WorkspaceClientState; pending: readonly WorkspaceDelta[]; applied: number } {
  let current = state;
  let remaining = pending.filter((d) => d.streamId === current.streamId && d.toRevision > current.revision);
  let applied = 0;

  while (remaining.length > 0) {
    const exactIndex = remaining.findIndex((d) => d.fromRevision === current.revision);
    if (exactIndex === -1) break;
    const nextDelta = remaining[exactIndex]!;
    remaining = remaining.slice(0, exactIndex).concat(remaining.slice(exactIndex + 1));
    current = applySingleDelta(current, nextDelta);
    applied += 1;
    remaining = remaining.filter((d) => d.toRevision > current.revision);
  }

  return { state: current, pending: remaining, applied };
}

function triggerResyncDecision(
  state: WorkspaceClientState,
  reason: WorkspaceResyncReason,
): { shouldRequestResync: boolean; resyncReason: WorkspaceResyncReason; pendingResyncRequested: boolean } {
  if (state.resyncInFlight || state.pendingResyncRequested) {
    return {
      shouldRequestResync: false,
      resyncReason: state.resyncReason ?? reason,
      pendingResyncRequested: true,
    };
  }
  return {
    shouldRequestResync: true,
    resyncReason: reason,
    pendingResyncRequested: true,
  };
}

/**
 * 应用权威全量快照，并自动丢弃旧包、按顺序回放同代际且高于快照版本的暂存增量。
 * 若同 `streamId` 下快照版本落后于本地已应用版本，则拒绝回退仅清理 `resyncInFlight`。
 */
export function applyWorkspaceSnapshot(state: WorkspaceClientState, snapshot: WorkspaceSnapshot): WorkspaceApplyResult {
  if (state.initialized && state.streamId === snapshot.streamId && snapshot.revision < state.revision) {
    const drained = drainContiguousDeltas(state, state.pendingDeltas);
    const hasResidualGap = drained.pending.length > 0;
    const resyncDecision = hasResidualGap
      ? triggerResyncDecision({ ...drained.state, resyncInFlight: false, pendingResyncRequested: false }, 'gap')
      : null;
    return {
      state: {
        ...drained.state,
        pendingDeltas: drained.pending,
        resyncInFlight: false,
        resyncReason: resyncDecision ? resyncDecision.resyncReason : null,
        pendingResyncRequested: resyncDecision ? resyncDecision.pendingResyncRequested : false,
      },
      action: 'ignored-stale',
      appliedDeltas: drained.applied,
      shouldRequestResync: resyncDecision?.shouldRequestResync ?? false,
      ...(resyncDecision ? { resyncReason: resyncDecision.resyncReason } : {}),
    };
  }

  let baseState: WorkspaceClientState;
  if (state.initialized && state.streamId === snapshot.streamId && snapshot.revision === state.revision) {
    baseState = state;
  } else {
    const environmentsById: Record<string, Environment> = {};
    for (const env of snapshot.environments) {
      environmentsById[env.id] = env;
    }
    const groupsById: Record<string, Group> = {};
    for (const group of snapshot.groups) {
      groupsById[group.id] = group;
    }
    baseState = {
      initialized: true,
      streamId: snapshot.streamId,
      revision: snapshot.revision,
      environmentsById,
      groupsById,
      selectedId: snapshot.selectedId ?? null,
      latestEventCursor: snapshot.latestEventCursor,
      pendingDeltas: [],
      resyncInFlight: false,
      resyncReason: null,
      pendingResyncRequested: false,
    };
  }

  const drained = drainContiguousDeltas(baseState, state.pendingDeltas);
  const hasResidualGap = drained.pending.length > 0;
  if (hasResidualGap) {
    const nextState: WorkspaceClientState = {
      ...drained.state,
      pendingDeltas: drained.pending,
      resyncInFlight: false,
      resyncReason: 'gap',
      pendingResyncRequested: true,
    };
    return {
      state: nextState,
      action: 'applied-snapshot',
      appliedDeltas: drained.applied,
      shouldRequestResync: true,
      resyncReason: 'gap',
    };
  }

  return {
    state: {
      ...drained.state,
      pendingDeltas: [],
      resyncInFlight: false,
      resyncReason: null,
      pendingResyncRequested: false,
    },
    action: 'applied-snapshot',
    appliedDeltas: drained.applied,
    shouldRequestResync: false,
  };
}

/**
 * 接收并归约单条工作台增量包：
 * - 初始化前暂存进有界队列，等待首份全量快照；
 * - 重复/过期包直接忽略；
 * - 连续增量即时应用并自动排空后续已缓冲连续包；
 * - 版本缺口 / 重叠 / 流代际切换 / 缓冲溢出时最多触发 1 次全量重同步。
 */
export function applyWorkspaceDelta(
  state: WorkspaceClientState,
  delta: WorkspaceDelta,
  options?: { maxPendingDeltas?: number },
): WorkspaceApplyResult {
  const maxPending = Math.max(1, options?.maxPendingDeltas ?? DEFAULT_MAX_PENDING_DELTAS);

  if (!state.initialized) {
    const nextPending = insertDeltaSorted(state.pendingDeltas, delta);
    if (nextPending.length > maxPending) {
      return {
        state: {
          ...state,
          pendingDeltas: nextPending.slice(nextPending.length - maxPending),
          resyncReason: 'buffer-overflow',
        },
        action: 'buffer-overflow',
        appliedDeltas: 0,
        shouldRequestResync: false,
      };
    }
    return {
      state: {
        ...state,
        pendingDeltas: nextPending,
      },
      action: 'buffered-pre-init',
      appliedDeltas: 0,
      shouldRequestResync: false,
    };
  }

  if (delta.streamId !== state.streamId) {
    const sameStreamPending = state.pendingDeltas.filter((d) => d.streamId === delta.streamId);
    const nextPending = insertDeltaSorted(sameStreamPending, delta);
    const bounded = nextPending.length > maxPending ? nextPending.slice(nextPending.length - maxPending) : nextPending;
    const decision = triggerResyncDecision(state, 'stream-changed');
    return {
      state: {
        ...state,
        pendingDeltas: bounded,
        resyncReason: decision.resyncReason,
        pendingResyncRequested: decision.pendingResyncRequested,
      },
      action: 'stream-changed',
      appliedDeltas: 0,
      shouldRequestResync: decision.shouldRequestResync,
      resyncReason: decision.resyncReason,
    };
  }

  if (delta.toRevision <= state.revision) {
    return {
      state,
      action: 'ignored-stale',
      appliedDeltas: 0,
      shouldRequestResync: false,
    };
  }

  if (delta.fromRevision === state.revision) {
    const afterOne = applySingleDelta(state, delta);
    const drained = drainContiguousDeltas(afterOne, state.pendingDeltas);
    const cleared = drained.pending.length === 0;
    return {
      state: {
        ...drained.state,
        pendingDeltas: drained.pending,
        resyncReason: cleared ? null : state.resyncReason,
        pendingResyncRequested: cleared ? false : state.pendingResyncRequested,
      },
      action: 'applied',
      appliedDeltas: 1 + drained.applied,
      shouldRequestResync: false,
    };
  }

  // 乱序早到、缺失缺口或异常重叠区间（fromRevision < revision < toRevision）
  if (delta.fromRevision < state.revision) {
    const decision = triggerResyncDecision(state, 'gap');
    return {
      state: {
        ...state,
        resyncReason: decision.resyncReason,
        pendingResyncRequested: decision.pendingResyncRequested,
      },
      action: 'buffered-gap',
      appliedDeltas: 0,
      shouldRequestResync: decision.shouldRequestResync,
      resyncReason: decision.resyncReason,
    };
  }

  const nextPending = insertDeltaSorted(state.pendingDeltas, delta);
  if (nextPending.length > maxPending) {
    const decision = triggerResyncDecision(state, 'buffer-overflow');
    return {
      state: {
        ...state,
        pendingDeltas: [],
        resyncReason: decision.resyncReason,
        pendingResyncRequested: decision.pendingResyncRequested,
      },
      action: 'buffer-overflow',
      appliedDeltas: 0,
      shouldRequestResync: decision.shouldRequestResync,
      resyncReason: decision.resyncReason,
    };
  }

  const decision = triggerResyncDecision(state, 'gap');
  return {
    state: {
      ...state,
      pendingDeltas: nextPending,
      resyncReason: decision.resyncReason,
      pendingResyncRequested: decision.pendingResyncRequested,
    },
    action: 'buffered-gap',
    appliedDeltas: 0,
    shouldRequestResync: decision.shouldRequestResync,
    resyncReason: decision.resyncReason,
  };
}

/** 将客户端归约状态物化为与服务端同序的 `WorkspaceSnapshot`，供校验与调试对比使用。 */
export function materializeWorkspaceSnapshot(state: WorkspaceClientState): WorkspaceSnapshot {
  return {
    streamId: state.streamId ?? '',
    revision: state.revision,
    environments: Object.values(state.environmentsById).sort(compareWorkspaceEnvironments),
    groups: Object.values(state.groupsById).sort(compareWorkspaceGroups),
    selectedId: state.selectedId,
    latestEventCursor: state.latestEventCursor,
  };
}
