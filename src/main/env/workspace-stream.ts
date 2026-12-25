import { randomUUID } from 'node:crypto';
import { hasProxyCredentials, stripProxyCredentials } from '../../shared/redact.ts';
import type {
  AgentSessionState,
  ControlSummary,
  DownloadDeltaPayload,
  DownloadItemInfo,
  Environment,
  EnvironmentRuntimeDetail,
  EnvironmentSpace,
  Group,
  TabState,
  WorkspaceDelta,
  WorkspaceSnapshot,
} from '../../shared/types.ts';
import { compareWorkspaceEnvironments, compareWorkspaceGroups } from '../../shared/workspace-client.ts';

export const WORKSPACE_BATCH_WINDOW_MS = 50;
const MAX_TAB_FAVICON_CHARS = 32 * 1024;

export interface WorkspaceStreamSource {
  listEnvironments(): Environment[];
  listGroups(): Group[];
  getSelectedId(): string | null;
  getLatestEventCursor?(): number;
}

export interface WorkspaceStreamOptions {
  source: WorkspaceStreamSource;
  emitDelta: (delta: WorkspaceDelta) => void;
  emitDownloadDelta?: (payload: DownloadDeltaPayload) => void;
  streamId?: string;
  batchWindowMs?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

function sanitizeAgentSession(session: AgentSessionState): AgentSessionState {
  const clean: AgentSessionState = {
    active: session.active,
    phase: session.phase,
    label: session.label,
    startedAt: session.startedAt,
    lastActivityAt: session.lastActivityAt,
    actionCount: session.actionCount,
  };
  if (session.sessionId !== undefined) clean.sessionId = session.sessionId;
  if (session.lastAction !== undefined) clean.lastAction = session.lastAction;
  return clean;
}

function sanitizeControlSummary(summary: ControlSummary): ControlSummary {
  return {
    state: summary.state,
    ...(summary.sessionId !== undefined ? { sessionId: summary.sessionId } : {}),
    writeOwner: summary.writeOwner,
    ...(summary.callerLabel !== undefined ? { callerLabel: summary.callerLabel } : {}),
    ...(summary.currentOrLastAction !== undefined ? { currentOrLastAction: summary.currentOrLastAction } : {}),
    ...(summary.startedAt !== undefined ? { startedAt: summary.startedAt } : {}),
    ...(summary.lastActivityAt !== undefined ? { lastActivityAt: summary.lastActivityAt } : {}),
    ...(summary.inactiveMs !== undefined ? { inactiveMs: summary.inactiveMs } : {}),
    ...(summary.isLongInactive !== undefined ? { isLongInactive: summary.isLongInactive } : {}),
    ...(summary.lastEndedSummary !== undefined
      ? {
          lastEndedSummary: {
            reason: summary.lastEndedSummary.reason,
            ...(summary.lastEndedSummary.label !== undefined ? { label: summary.lastEndedSummary.label } : {}),
            ...(summary.lastEndedSummary.lastAction !== undefined
              ? { lastAction: summary.lastEndedSummary.lastAction }
              : {}),
            at: summary.lastEndedSummary.at,
          },
        }
      : {}),
    canAgentRecover: summary.canAgentRecover,
  };
}

function sanitizeRuntimeDetail(runtime: EnvironmentRuntimeDetail): EnvironmentRuntimeDetail {
  return {
    phase: runtime.phase,
    runId: runtime.runId,
    revision: runtime.revision,
    since: runtime.since,
    ...(runtime.fallbackBase !== undefined ? { fallbackBase: runtime.fallbackBase } : {}),
    ...(runtime.failureStage !== undefined ? { failureStage: runtime.failureStage } : {}),
    ...(runtime.reason !== undefined ? { reason: runtime.reason } : {}),
    retryable: runtime.retryable,
  };
}

function sanitizeTab(tab: TabState): TabState {
  const clean: TabState = {
    id: tab.id,
    space: tab.space,
    title: tab.title,
    url: tab.url,
    loading: tab.loading,
    audible: tab.audible,
    muted: tab.muted,
    createdAt: tab.createdAt,
  };
  if (tab.favicon !== undefined && tab.favicon.length <= MAX_TAB_FAVICON_CHARS) {
    clean.favicon = tab.favicon;
  }
  if (tab.sleeping !== undefined) clean.sleeping = tab.sleeping;
  if (tab.shortRef !== undefined) clean.shortRef = tab.shortRef;
  if (tab.openedBy !== undefined) clean.openedBy = tab.openedBy;
  if (tab.error !== undefined) clean.error = tab.error;
  if (tab.documentVersion !== undefined) clean.documentVersion = tab.documentVersion;
  if (tab.editDirtiness !== undefined) clean.editDirtiness = tab.editDirtiness;
  return clean;
}

function sanitizeSpace(space: EnvironmentSpace): EnvironmentSpace {
  const clean: EnvironmentSpace = {
    id: space.id,
    label: space.label,
    owner: space.owner,
    tabs: space.tabs.map(sanitizeTab),
  };
  if (space.agentSession !== undefined) clean.agentSession = sanitizeAgentSession(space.agentSession);
  if (space.activeTabId !== undefined) clean.activeTabId = space.activeTabId;
  return clean;
}

/**
 * 裁剪并白名单化工作台环境 DTO：
 * - 剥离内部租约私密令牌 `leaseId` 与本地磁盘路径 `storagePath` / `trustedCa`；
 * - 忽略任何意外夹带的二进制大图或非白名单字段；
 * - 省略值为 `undefined` 的可选键，确保 IPC JSON 往返后键集合严格一致。
 */
export function sanitizeWorkspaceEnvDto(env: Environment): Environment {
  const clean: Environment = {
    id: env.id,
    name: env.name,
    status: env.status,
    storagePath: '',
    createdBy: env.createdBy,
    headed: env.headed,
    owner: env.owner,
    order: env.order,
    activeSpaceId: env.activeSpaceId,
    spaces: env.spaces.map(sanitizeSpace),
    createdAt: env.createdAt,
    updatedAt: env.updatedAt,
  };
  if (env.proxy !== undefined) {
    const safeProxy = stripProxyCredentials(env.proxy);
    if (safeProxy) clean.proxy = safeProxy;
    if (hasProxyCredentials(env.proxy) || env.hasProxyCredentials) {
      clean.hasProxyCredentials = true;
    }
  } else if (env.hasProxyCredentials) {
    clean.hasProxyCredentials = true;
  }
  if (env.approval !== undefined) clean.approval = env.approval;
  if (env.startUrl !== undefined) clean.startUrl = env.startUrl;
  if (env.currentUrl !== undefined) clean.currentUrl = env.currentUrl;
  if (env.title !== undefined) clean.title = env.title;
  if (env.leaseLabel !== undefined) clean.leaseLabel = env.leaseLabel;
  if (env.leaseExpiresAt !== undefined) clean.leaseExpiresAt = env.leaseExpiresAt;
  if (env.agentSession !== undefined) clean.agentSession = sanitizeAgentSession(env.agentSession);
  if (env.controlSummary !== undefined) clean.controlSummary = sanitizeControlSummary(env.controlSummary);
  if (env.error !== undefined) clean.error = env.error;
  if (env.groupId !== undefined) clean.groupId = env.groupId;
  if (env.tabs !== undefined) clean.tabs = env.tabs.map(sanitizeTab);
  if (env.activeTabId !== undefined) clean.activeTabId = env.activeTabId;
  if (env.runtime !== undefined) clean.runtime = sanitizeRuntimeDetail(env.runtime);
  if (env.editDirtiness !== undefined) clean.editDirtiness = env.editDirtiness;
  if (env.isPinned !== undefined) clean.isPinned = env.isPinned;
  return clean;
}

/** 规范化分组 DTO（白名单拷贝，消除非白名单字段与 undefined 键）。 */
export function sanitizeWorkspaceGroupDto(group: Group): Group {
  return {
    id: group.id,
    name: group.name,
    order: group.order,
    collapsed: group.collapsed,
    createdAt: group.createdAt,
    updatedAt: group.updatedAt,
  };
}

interface StagedEntityDiff<T> {
  upserts: T[];
  removedIds: string[];
  stagedUpserts: Array<readonly [string, { dto: T; json: string }]>;
  stagedDeletes: string[];
}

function diffEntityMap<T extends { id: string }>(
  lastMap: Map<string, { dto: T; json: string }>,
  currentList: T[],
  dirtyAll: boolean,
  dirtyIds: Set<string>,
  sanitize: (raw: T) => T,
): StagedEntityDiff<T> {
  const upserts: T[] = [];
  const removedIds: string[] = [];
  const stagedUpserts: Array<readonly [string, { dto: T; json: string }]> = [];
  const stagedDeletes: string[] = [];
  if (!dirtyAll && dirtyIds.size === 0) {
    return { upserts, removedIds, stagedUpserts, stagedDeletes };
  }

  const currentMap = new Map<string, T>();
  for (const item of currentList) currentMap.set(item.id, item);

  const checkUpsert = (id: string, raw: T) => {
    const dto = sanitize(raw);
    const json = JSON.stringify(dto);
    if (lastMap.get(id)?.json !== json) {
      upserts.push(dto);
      stagedUpserts.push([id, { dto, json }]);
    }
  };

  if (dirtyAll) {
    for (const [id, raw] of currentMap) checkUpsert(id, raw);
    for (const id of lastMap.keys()) {
      if (!currentMap.has(id)) {
        removedIds.push(id);
        stagedDeletes.push(id);
      }
    }
  } else {
    for (const id of dirtyIds) {
      const raw = currentMap.get(id);
      if (raw) checkUpsert(id, raw);
      else if (lastMap.has(id)) {
        removedIds.push(id);
        stagedDeletes.push(id);
      }
    }
  }
  return { upserts, removedIds, stagedUpserts, stagedDeletes };
}

function applyStagedDiff<T>(target: Map<string, { dto: T; json: string }>, diff: StagedEntityDiff<T>): void {
  for (const [id, entry] of diff.stagedUpserts) target.set(id, entry);
  for (const id of diff.stagedDeletes) target.delete(id);
}

/**
 * 工作台单调版本实体增量流：
 * - 维护进程级唯一 `streamId` 与从 `1` 开始的单调 `revision`；
 * - 50ms 窗口按实体 ID 合并净变化（新建后即删抵消、空变动零广播）；
 * - 下载进度走独立 `emitDownloadDelta`，绝不污染环境增量流。
 */
export class WorkspaceStream {
  #source: WorkspaceStreamSource;
  #emitDelta: (delta: WorkspaceDelta) => void;
  #emitDownloadDelta: ((payload: DownloadDeltaPayload) => void) | undefined;
  #streamId: string;
  #revision = 1;
  #batchWindowMs: number;
  #setTimer: (fn: () => void, ms: number) => unknown;
  #clearTimer: (handle: unknown) => void;

  #lastEnvs = new Map<string, { dto: Environment; json: string }>();
  #lastGroups = new Map<string, { dto: Group; json: string }>();
  #lastSelectedId: string | null = null;
  #lastEventCursor = 0;

  #dirtyEnvs = new Set<string>();
  #dirtyGroups = new Set<string>();
  #dirtySelection = false;
  #dirtyAll = false;
  #pendingReason: string | undefined;
  #reasonMixed = false;
  #pendingEventCursor: number | null = null;
  #timerHandle: unknown = undefined;
  #hasPendingFlush = false;
  #disposed = false;

  constructor(options: WorkspaceStreamOptions) {
    this.#source = options.source;
    this.#emitDelta = options.emitDelta;
    this.#emitDownloadDelta = options.emitDownloadDelta;
    this.#streamId = options.streamId ?? randomUUID();
    this.#batchWindowMs = Math.max(0, options.batchWindowMs ?? WORKSPACE_BATCH_WINDOW_MS);
    this.#setTimer =
      options.setTimer ??
      ((fn, ms) => {
        const handle = setTimeout(fn, ms);
        handle.unref?.();
        return handle;
      });
    this.#clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));

    this.#seedBaseline();
  }

  get streamId(): string {
    return this.#streamId;
  }

  get revision(): number {
    return this.#revision;
  }

  /** 返回与当前 `(streamId, revision)` 严格一致的脱敏权威全量快照（无副作用）。 */
  snapshot(): WorkspaceSnapshot {
    const environments = [...this.#lastEnvs.values()].map((entry) => entry.dto).sort(compareWorkspaceEnvironments);
    const groups = [...this.#lastGroups.values()].map((entry) => entry.dto).sort(compareWorkspaceGroups);
    return {
      streamId: this.#streamId,
      revision: this.#revision,
      environments,
      groups,
      selectedId: this.#lastSelectedId,
      latestEventCursor: this.#lastEventCursor,
    };
  }

  markEnvChanged(envId: string, reason?: string): void {
    if (this.#disposed) return;
    this.#dirtyEnvs.add(envId);
    this.#scheduleFlush(reason);
  }

  markEnvRemoved(envId: string, reason?: string): void {
    if (this.#disposed) return;
    this.#dirtyEnvs.add(envId);
    this.#scheduleFlush(reason);
  }

  markGroupChanged(groupId: string, reason?: string): void {
    if (this.#disposed) return;
    this.#dirtyGroups.add(groupId);
    this.#scheduleFlush(reason);
  }

  markGroupRemoved(groupId: string, reason?: string): void {
    if (this.#disposed) return;
    this.#dirtyGroups.add(groupId);
    this.#scheduleFlush(reason);
  }

  markSelectionChanged(reason?: string): void {
    if (this.#disposed) return;
    this.#dirtySelection = true;
    this.#scheduleFlush(reason);
  }

  markAllDirty(reason?: string): void {
    if (this.#disposed) return;
    this.#dirtyAll = true;
    this.#scheduleFlush(reason);
  }

  notifyEventRecorded(cursor: number, reason?: string): void {
    if (this.#disposed) return;
    if (cursor > this.#lastEventCursor) {
      this.#pendingEventCursor = Math.max(this.#pendingEventCursor ?? 0, cursor);
      this.#scheduleFlush(reason);
    }
  }

  /** 独立派发下载进度增量：绝不递增工作台 revision，也绝不触发 `workspace:delta` 或环境重拉。 */
  emitDownloadDelta(download: DownloadItemInfo): void {
    if (this.#disposed) return;
    this.#emitDownloadDelta?.({ download });
  }

  /** 立即结算当前窗口内的净变化；若无实质字段变更则返回 null（不递增 revision、不广播）。 */
  flush(): WorkspaceDelta | null {
    if (this.#timerHandle !== undefined) {
      this.#clearTimer(this.#timerHandle);
      this.#timerHandle = undefined;
    }
    this.#hasPendingFlush = false;

    if (
      !this.#dirtyAll &&
      this.#dirtyEnvs.size === 0 &&
      this.#dirtyGroups.size === 0 &&
      !this.#dirtySelection &&
      this.#pendingEventCursor === null
    ) {
      this.#pendingReason = undefined;
      this.#reasonMixed = false;
      return null;
    }

    const dirtyAll = this.#dirtyAll;
    const dirtyEnvs = this.#dirtyEnvs;
    const dirtyGroups = this.#dirtyGroups;
    const dirtySelection = this.#dirtySelection;
    const reason = this.#reasonMixed ? undefined : this.#pendingReason;
    const pendingEventCursor = this.#pendingEventCursor;

    this.#dirtyAll = false;
    this.#dirtyEnvs = new Set();
    this.#dirtyGroups = new Set();
    this.#dirtySelection = false;
    this.#pendingReason = undefined;
    this.#reasonMixed = false;
    this.#pendingEventCursor = null;

    const envDiff = diffEntityMap(
      this.#lastEnvs,
      dirtyAll || dirtyEnvs.size > 0 ? this.#source.listEnvironments() : [],
      dirtyAll,
      dirtyEnvs,
      sanitizeWorkspaceEnvDto,
    );
    const groupDiff = diffEntityMap(
      this.#lastGroups,
      dirtyAll || dirtyGroups.size > 0 ? this.#source.listGroups() : [],
      dirtyAll,
      dirtyGroups,
      sanitizeWorkspaceGroupDto,
    );

    const { hasSelectionChange, nextSelectedId } = this.#resolveSelectionChange(
      dirtyAll,
      dirtySelection,
      envDiff.removedIds,
    );
    const sourceCursor = this.#source.getLatestEventCursor?.() ?? this.#lastEventCursor;
    const candidateCursor = Math.max(sourceCursor, pendingEventCursor ?? this.#lastEventCursor);
    const hasEventCursorChange = candidateCursor > this.#lastEventCursor;

    const hasChanges =
      envDiff.upserts.length > 0 ||
      envDiff.removedIds.length > 0 ||
      groupDiff.upserts.length > 0 ||
      groupDiff.removedIds.length > 0 ||
      hasSelectionChange ||
      hasEventCursorChange;

    if (!hasChanges) {
      return null;
    }

    applyStagedDiff(this.#lastEnvs, envDiff);
    applyStagedDiff(this.#lastGroups, groupDiff);
    this.#lastSelectedId = nextSelectedId;
    if (hasEventCursorChange) this.#lastEventCursor = candidateCursor;

    const fromRevision = this.#revision;
    const toRevision = ++this.#revision;

    const delta: WorkspaceDelta = {
      streamId: this.#streamId,
      fromRevision,
      toRevision,
      upserts: envDiff.upserts,
      removedEnvIds: envDiff.removedIds,
      ...(groupDiff.upserts.length > 0 ? { groupUpserts: groupDiff.upserts } : {}),
      ...(groupDiff.removedIds.length > 0 ? { removedGroupIds: groupDiff.removedIds } : {}),
      ...(hasSelectionChange ? { selectedId: nextSelectedId, hasSelectionChange: true } : {}),
      ...(hasEventCursorChange ? { latestEventCursor: candidateCursor } : {}),
      ...(reason !== undefined ? { reason } : {}),
    };

    this.#emitDelta(delta);
    return delta;
  }

  #resolveSelectionChange(
    dirtyAll: boolean,
    dirtySelection: boolean,
    removedEnvIds: string[],
  ): { hasSelectionChange: boolean; nextSelectedId: string | null } {
    const selectedWasRemoved = this.#lastSelectedId !== null && removedEnvIds.includes(this.#lastSelectedId);
    if (!dirtyAll && !dirtySelection && !selectedWasRemoved) {
      return { hasSelectionChange: false, nextSelectedId: this.#lastSelectedId };
    }
    const candidate = this.#source.getSelectedId() ?? null;
    return candidate !== this.#lastSelectedId
      ? { hasSelectionChange: true, nextSelectedId: candidate }
      : { hasSelectionChange: false, nextSelectedId: this.#lastSelectedId };
  }

  dispose(): void {
    this.#disposed = true;
    if (this.#timerHandle !== undefined) {
      this.#clearTimer(this.#timerHandle);
      this.#timerHandle = undefined;
    }
    this.#hasPendingFlush = false;
    this.#dirtyEnvs.clear();
    this.#dirtyGroups.clear();
    this.#dirtySelection = false;
    this.#dirtyAll = false;
    this.#pendingEventCursor = null;
  }

  #seedBaseline(): void {
    for (const raw of this.#source.listEnvironments()) {
      const dto = sanitizeWorkspaceEnvDto(raw);
      this.#lastEnvs.set(dto.id, { dto, json: JSON.stringify(dto) });
    }
    for (const raw of this.#source.listGroups()) {
      const dto = sanitizeWorkspaceGroupDto(raw);
      this.#lastGroups.set(dto.id, { dto, json: JSON.stringify(dto) });
    }
    this.#lastSelectedId = this.#source.getSelectedId() ?? null;
    this.#lastEventCursor = this.#source.getLatestEventCursor?.() ?? 0;
  }

  #scheduleFlush(reason?: string): void {
    if (!this.#hasPendingFlush) {
      this.#hasPendingFlush = true;
      this.#pendingReason = reason;
      this.#reasonMixed = false;
      this.#timerHandle = this.#setTimer(() => {
        this.#timerHandle = undefined;
        this.flush();
      }, this.#batchWindowMs);
      return;
    }
    if (!this.#reasonMixed && this.#pendingReason !== reason) {
      this.#pendingReason = undefined;
      this.#reasonMixed = true;
    }
  }
}
