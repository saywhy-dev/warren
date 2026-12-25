/**
 * 环境与标签级统一回收保护判定（F07）。
 *
 * 所有自动/批量回收入口（闲置、LRU、内存压力、一键休眠后台、标签睡眠）共享此纯函数，
 * 完整汇总全部命中保护原因而不短路漏报。零 electron 依赖。
 */
import type { EditDirtiness, EnvRunPhase } from '../../shared/types/environment.ts';

export type ProtectionReason =
  | 'selected-in-ui'
  | 'pinned'
  | 'active-lease'
  | 'managed-session'
  | 'in-flight-command'
  | 'audio-audible'
  | 'page-loading'
  | 'network-recording-or-mock'
  | 'unsaved-edit-dirty'
  | 'unsaved-edit-unknown'
  | 'lifecycle-transitioning'
  | 'missing-activity-baseline';

export type ReclaimTrigger = 'idle' | 'lru' | 'memory-pressure' | 'manual-bulk';

export interface ReclaimFacts {
  readonly envId: string;
  readonly phase: EnvRunPhase;
  readonly lastActiveMonoMs: number | null;
  readonly idleThresholdMs: number;
  readonly isSelected: boolean;
  readonly isPinned: boolean;
  readonly hasActiveLease: boolean;
  readonly hasManagedSession: boolean;
  readonly inFlightCommands: number;
  readonly isAudible: boolean;
  readonly isAnyActiveTabLoading: boolean;
  readonly hasActiveNetSession: boolean;
  readonly dirtyTabStates: ReadonlyArray<EditDirtiness>;
}

export interface TabReclaimFacts {
  readonly envId: string;
  readonly tabId: string;
  readonly envPhase: EnvRunPhase;
  readonly isEnvSelected?: boolean;
  readonly isEnvPinned?: boolean;
  readonly isActiveTab: boolean;
  readonly isVisibleInUi: boolean;
  readonly hasActiveLease: boolean;
  readonly hasManagedSession: boolean;
  readonly inFlightCommands: number;
  readonly isAudible: boolean;
  readonly isLoading: boolean;
  readonly hasActiveNetSession: boolean;
  readonly editDirtiness: EditDirtiness;
  readonly lastActiveMonoMs: number | null;
  readonly idleThresholdMs: number;
}

export interface ReclaimDecision {
  readonly allowed: boolean;
  readonly reasons: ReadonlyArray<ProtectionReason>;
}

function isValidMonoMs(value: number | null): value is number {
  return value !== null && Number.isFinite(value);
}

/** 环境级统一回收判定：不短路收集全部命中原因；缺失活跃基准绝不按纪元 0 起算。 */
export function reclaimDecision(facts: ReclaimFacts, trigger: ReclaimTrigger, nowMonoMs: number): ReclaimDecision {
  const reasons: ProtectionReason[] = [];

  if (facts.phase !== 'ready') reasons.push('lifecycle-transitioning');
  if (facts.isSelected) reasons.push('selected-in-ui');
  if (facts.isPinned) reasons.push('pinned');
  if (facts.hasActiveLease) reasons.push('active-lease');
  if (facts.hasManagedSession) reasons.push('managed-session');
  if (facts.inFlightCommands > 0) reasons.push('in-flight-command');
  if (facts.isAudible) reasons.push('audio-audible');
  if (facts.isAnyActiveTabLoading) reasons.push('page-loading');
  if (facts.hasActiveNetSession) reasons.push('network-recording-or-mock');
  if (facts.dirtyTabStates.includes('edited')) reasons.push('unsaved-edit-dirty');
  if (facts.dirtyTabStates.includes('unknown')) reasons.push('unsaved-edit-unknown');
  if (!isValidMonoMs(facts.lastActiveMonoMs)) reasons.push('missing-activity-baseline');

  if (reasons.length > 0) {
    return { allowed: false, reasons };
  }

  if (trigger === 'idle') {
    const threshold = facts.idleThresholdMs;
    const elapsed = Number.isFinite(nowMonoMs) ? nowMonoMs - (facts.lastActiveMonoMs as number) : -1;
    if (!(threshold > 0 && Number.isFinite(threshold) && elapsed >= threshold)) {
      return { allowed: false, reasons: [] };
    }
  }

  return { allowed: true, reasons: [] };
}

/** 标签级统一睡眠判定：防止环境级受保护时绕道销毁正被操作或含脏表单的标签。 */
export function tabReclaimDecision(facts: TabReclaimFacts, nowMonoMs: number): ReclaimDecision {
  const reasons: ProtectionReason[] = [];

  if (facts.envPhase !== 'ready') reasons.push('lifecycle-transitioning');
  if (facts.isEnvSelected || facts.isActiveTab || facts.isVisibleInUi) reasons.push('selected-in-ui');
  if (facts.isEnvPinned) reasons.push('pinned');
  if (facts.hasActiveLease) reasons.push('active-lease');
  if (facts.hasManagedSession) reasons.push('managed-session');
  if (facts.inFlightCommands > 0) reasons.push('in-flight-command');
  if (facts.isAudible) reasons.push('audio-audible');
  if (facts.isLoading) reasons.push('page-loading');
  if (facts.hasActiveNetSession) reasons.push('network-recording-or-mock');
  if (facts.editDirtiness === 'edited') reasons.push('unsaved-edit-dirty');
  if (facts.editDirtiness === 'unknown') reasons.push('unsaved-edit-unknown');
  if (!isValidMonoMs(facts.lastActiveMonoMs)) reasons.push('missing-activity-baseline');

  if (reasons.length > 0) {
    return { allowed: false, reasons };
  }

  if (facts.idleThresholdMs > 0) {
    const elapsed = Number.isFinite(nowMonoMs) ? nowMonoMs - (facts.lastActiveMonoMs as number) : -1;
    if (!(Number.isFinite(facts.idleThresholdMs) && elapsed >= facts.idleThresholdMs)) {
      return { allowed: false, reasons: [] };
    }
  }

  return { allowed: true, reasons: [] };
}

/** 过滤可回收候选并按 `(lastActiveMonoMs ASC, envId ASC)` 确定性稳定排序。 */
export function pickReclaimCandidates(
  candidates: ReadonlyArray<ReclaimFacts>,
  trigger: ReclaimTrigger,
  nowMonoMs: number,
  maxPick?: number,
): ReclaimFacts[] {
  if (maxPick !== undefined && maxPick <= 0) return [];

  const eligible = candidates.filter((candidate) => reclaimDecision(candidate, trigger, nowMonoMs).allowed);
  eligible.sort((a, b) => {
    const diff = (a.lastActiveMonoMs as number) - (b.lastActiveMonoMs as number);
    if (diff !== 0) return diff;
    if (a.envId < b.envId) return -1;
    if (a.envId > b.envId) return 1;
    return 0;
  });

  if (maxPick !== undefined) {
    return eligible.slice(0, Math.floor(maxPick));
  }
  return eligible;
}
