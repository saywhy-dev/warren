import { hostEnvApi } from '@/lib/host-bridge';
import { useSyncExternalStore } from 'react';
import { toast } from 'sonner';
import { formatUiError } from '@/lib/labels';
import { setEventsObserverActive } from '@/state/environment-store';
import type {
  ConsoleEntry,
  CookieSummary,
  NavigationState,
  NetHit,
  NetRule,
  NetworkEntry,
  PageKey,
  SpaceId,
  TelemetryEnvStats,
  TelemetryHealthState,
  VersionedSnapshotResult,
} from '@shared/types';

const TELEMETRY_POLL_MS = 1500;

export interface TelemetrySnapshot {
  envId?: string;
  space: SpaceId;
  activeTabId?: string;
  documentVersion?: number;
  logs: ConsoleEntry[];
  requests: NetworkEntry[];
  rules: NetRule[];
  hits: NetHit[];
  nav?: NavigationState;
  snapshot?: VersionedSnapshotResult;
  snapshotLoading: boolean;
  snapshotError?: string;
  cookies?: CookieSummary[];
  cookiesLoading: boolean;
  cookiesError?: string;
  consoleHistoryTruncated: boolean;
  networkHistoryTruncated: boolean;
  telemetryStats?: TelemetryEnvStats;
  telemetryHealth?: TelemetryHealthState;
}

interface TargetConfig {
  envId?: string;
  running: boolean;
  space: SpaceId;
  activeTabId?: string;
  documentVersion?: number;
  inspectorOpen: boolean;
  inspectorTab: string;
}

let target: TargetConfig = {
  envId: undefined,
  running: false,
  space: 'person',
  activeTabId: undefined,
  documentVersion: undefined,
  inspectorOpen: false,
  inspectorTab: 'events',
};

let state: TelemetrySnapshot = {
  envId: undefined,
  space: 'person',
  activeTabId: undefined,
  documentVersion: undefined,
  logs: [],
  requests: [],
  rules: [],
  hits: [],
  nav: undefined,
  snapshot: undefined,
  snapshotLoading: false,
  snapshotError: undefined,
  cookies: undefined,
  cookiesLoading: false,
  cookiesError: undefined,
  consoleHistoryTruncated: false,
  networkHistoryTruncated: false,
  telemetryStats: undefined,
  telemetryHealth: undefined,
};

let timer: ReturnType<typeof setInterval> | undefined;
let started = false;
let unsubscribeWorkspaceDelta: (() => void) | null = null;
let pullSeq = 0;
let snapshotRequestSeq = 0;
let cookiesRequestSeq = 0;
const listeners = new Set<() => void>();

export function resetTelemetryStoreForTests(): void {
  if (timer) {
    clearInterval(timer);
    timer = undefined;
  }
  unsubscribeWorkspaceDelta?.();
  unsubscribeWorkspaceDelta = null;
  started = false;
  pullSeq += 1;
  snapshotRequestSeq += 1;
  cookiesRequestSeq += 1;
  target = {
    envId: undefined,
    running: false,
    space: 'person',
    activeTabId: undefined,
    documentVersion: undefined,
    inspectorOpen: false,
    inspectorTab: 'events',
  };
  state = {
    envId: undefined,
    space: 'person',
    activeTabId: undefined,
    documentVersion: undefined,
    logs: [],
    requests: [],
    rules: [],
    hits: [],
    nav: undefined,
    snapshot: undefined,
    snapshotLoading: false,
    snapshotError: undefined,
    cookies: undefined,
    cookiesLoading: false,
    cookiesError: undefined,
    consoleHistoryTruncated: false,
    networkHistoryTruncated: false,
    telemetryStats: undefined,
    telemetryHealth: undefined,
  };
  emit();
}

function snapshotTargetKey(
  envId: string | undefined,
  space: SpaceId,
  tabId: string | undefined,
  documentVersion: number | undefined,
): string {
  return `${envId ?? ''}|${space}|${tabId ?? ''}|${documentVersion ?? ''}`;
}

function matchesSnapshotTarget(
  actualKey: PageKey | undefined,
  expected: { envId: string; space: SpaceId; tabId?: string; documentVersion?: number },
  requireActualKey = false,
): boolean {
  if (!actualKey) return !requireActualKey;
  if (actualKey.envId !== expected.envId) return false;
  if (actualKey.spaceId !== expected.space) return false;
  if (expected.tabId !== undefined && actualKey.tabId !== expected.tabId) return false;
  if (expected.documentVersion !== undefined && actualKey.documentVersion !== expected.documentVersion) return false;
  return true;
}

function emit(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  ensureTelemetryListeners();
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function syncTimer(): void {
  const needsPolling =
    target.inspectorOpen &&
    Boolean(target.envId) &&
    target.running &&
    (target.inspectorTab === 'console' || target.inspectorTab === 'network' || target.inspectorTab === 'rules');
  if (needsPolling && !timer) {
    timer = setInterval(() => void pullTelemetry(true), TELEMETRY_POLL_MS);
  } else if (!needsPolling && timer) {
    clearInterval(timer);
    timer = undefined;
  }
}

async function pullNavOnly(): Promise<void> {
  if (typeof window === 'undefined' || !hostEnvApi) return;
  const { envId, running, space } = target;
  if (!envId || !running) {
    if (state.nav !== undefined) {
      state = { ...state, envId, space, nav: undefined };
      emit();
    }
    return;
  }
  const seq = ++pullSeq;
  try {
    const nav = (await hostEnvApi.navState(envId, space)) ?? undefined;
    if (seq !== pullSeq) return;
    if (target.envId !== envId || target.space !== space || !target.running) return;
    state = { ...state, envId, space, nav };
    emit();
  } catch (err) {
    console.debug('[telemetry-store] 导航态同步跳过:', err instanceof Error ? err.message : String(err));
  }
}

async function fetchInspectorTabSlice(envId: string, inspectorTab: string) {
  const consolePromise =
    inspectorTab !== 'console'
      ? Promise.resolve(null)
      : typeof hostEnvApi.consolePage === 'function'
        ? hostEnvApi.consolePage(envId, { limit: 300 })
        : hostEnvApi.console(envId).then((entries) => ({ entries, historyTruncated: false, stats: undefined }));
  const networkPromise =
    inspectorTab !== 'network'
      ? Promise.resolve(null)
      : typeof hostEnvApi.networkPage === 'function'
        ? hostEnvApi.networkPage(envId, { limit: 300 })
        : hostEnvApi.network(envId).then((entries) => ({ entries, historyTruncated: false, stats: undefined }));
  const rulesPromise = inspectorTab === 'rules' ? hostEnvApi.netRules(envId) : Promise.resolve(null);
  const hitsPromise = inspectorTab === 'rules' ? hostEnvApi.netHits(envId, 100) : Promise.resolve(state.hits);
  const [consoleResult, networkResult, rulesResult, hits] = await Promise.all([
    consolePromise,
    networkPromise,
    rulesPromise,
    hitsPromise,
  ]);
  return { consoleResult, networkResult, rulesResult, hits };
}

async function pullTelemetry(telemetryOnly = false): Promise<void> {
  if (typeof window === 'undefined' || !hostEnvApi) return;
  const { envId, running, space, activeTabId, inspectorOpen, inspectorTab } = target;
  if (!envId || !running) {
    if (state.logs.length || state.requests.length || state.rules.length || state.hits.length || state.nav) {
      state = { ...state, envId, space, logs: [], requests: [], rules: [], hits: [], nav: undefined };
      emit();
    }
    return;
  }
  const seq = ++pullSeq;
  try {
    const navPromise = telemetryOnly ? Promise.resolve(state.nav) : hostEnvApi.navState(envId, space);
    if (!inspectorOpen) {
      const nav = (await navPromise) ?? undefined;
      if (seq !== pullSeq) return;
      state = { ...state, envId, space, nav };
      emit();
      return;
    }

    const [nav, slice] = await Promise.all([navPromise, fetchInspectorTabSlice(envId, inspectorTab)]);
    if (seq !== pullSeq || target.envId !== envId || !target.running) return;
    const sameNavTarget = target.space === space && target.activeTabId === activeTabId;
    const nextStats = slice.consoleResult?.stats ?? slice.networkResult?.stats ?? state.telemetryStats;
    state = {
      ...state,
      envId,
      space: target.space,
      nav: sameNavTarget ? (nav ?? undefined) : state.nav,
      logs: slice.consoleResult ? slice.consoleResult.entries : state.logs,
      requests: slice.networkResult ? slice.networkResult.entries : state.requests,
      rules: slice.rulesResult ? slice.rulesResult.rules : state.rules,
      hits: slice.hits,
      consoleHistoryTruncated: slice.consoleResult
        ? slice.consoleResult.historyTruncated
        : state.consoleHistoryTruncated,
      networkHistoryTruncated: slice.networkResult
        ? slice.networkResult.historyTruncated
        : state.networkHistoryTruncated,
      telemetryStats: nextStats,
      telemetryHealth: nextStats?.health ?? state.telemetryHealth,
    };
    emit();
  } catch (err) {
    console.debug('[telemetry-store] 遥测轮询跳过:', err instanceof Error ? err.message : String(err));
  }
}

function ensureTelemetryListeners(): void {
  if (started || typeof window === 'undefined' || !hostEnvApi) return;
  started = true;
  unsubscribeWorkspaceDelta = hostEnvApi.onWorkspaceDelta((delta) => {
    if (!target.envId || !target.running) return;
    const touchesTarget =
      delta.hasSelectionChange ||
      delta.upserts.some((env) => env.id === target.envId) ||
      delta.removedEnvIds.includes(target.envId);
    if (!touchesTarget) return;
    if (target.inspectorOpen) void pullTelemetry(false);
    else void pullNavOnly();
  });
}

export function getTelemetrySnapshot(): TelemetrySnapshot {
  return state;
}

export function useTelemetryState(): TelemetrySnapshot {
  return useSyncExternalStore(subscribe, getTelemetrySnapshot, getTelemetrySnapshot);
}

/**
 * 同步当前观察目标。仅在 `inspectorOpen === true` 时启用按需遥测抓取/轮询；
 * 检查器关闭时零轮询，只按需刷新轻量 `navState`。
 * 观察目标键 `(envId, space, activeTabId, documentVersion)` 任一变化即同步清空旧快照与错误。
 */
export function configureTelemetryTarget(next: TargetConfig): void {
  ensureTelemetryListeners();
  const sameViewIdentity =
    target.envId === next.envId && target.space === next.space && target.activeTabId === next.activeTabId;
  const resolvedDocVersion =
    next.documentVersion !== undefined ? next.documentVersion : sameViewIdentity ? target.documentVersion : undefined;
  const resolvedNext: TargetConfig = { ...next, documentVersion: resolvedDocVersion };

  const prevTargetKey = snapshotTargetKey(target.envId, target.space, target.activeTabId, target.documentVersion);
  const nextTargetKey = snapshotTargetKey(
    resolvedNext.envId,
    resolvedNext.space,
    resolvedNext.activeTabId,
    resolvedNext.documentVersion,
  );
  const envChanged = target.envId !== resolvedNext.envId || target.running !== resolvedNext.running;
  const snapshotTargetChanged = envChanged || prevTargetKey !== nextTargetKey;
  const navChanged =
    envChanged || target.space !== resolvedNext.space || target.activeTabId !== resolvedNext.activeTabId;
  const inspectorChanged =
    target.inspectorOpen !== resolvedNext.inspectorOpen ||
    (resolvedNext.inspectorOpen && target.inspectorTab !== resolvedNext.inspectorTab);

  target = resolvedNext;
  if (envChanged) {
    snapshotRequestSeq += 1;
    cookiesRequestSeq += 1;
    state = {
      envId: resolvedNext.envId,
      space: resolvedNext.space,
      activeTabId: resolvedNext.activeTabId,
      documentVersion: resolvedNext.documentVersion,
      logs: [],
      requests: [],
      rules: [],
      hits: [],
      nav: undefined,
      snapshot: undefined,
      snapshotLoading: false,
      snapshotError: undefined,
      cookies: undefined,
      cookiesLoading: false,
      cookiesError: undefined,
      consoleHistoryTruncated: false,
      networkHistoryTruncated: false,
      telemetryStats: undefined,
      telemetryHealth: undefined,
    };
    emit();
  } else if (snapshotTargetChanged) {
    snapshotRequestSeq += 1;
    state = {
      ...state,
      envId: resolvedNext.envId,
      space: resolvedNext.space,
      activeTabId: resolvedNext.activeTabId,
      documentVersion: resolvedNext.documentVersion,
      ...(navChanged ? { nav: undefined } : {}),
      snapshot: undefined,
      snapshotLoading: false,
      snapshotError: undefined,
    };
    emit();
  }
  syncTimer();
  setEventsObserverActive(resolvedNext.inspectorOpen && resolvedNext.inspectorTab === 'events', resolvedNext.envId);
  if (resolvedNext.inspectorOpen && (navChanged || inspectorChanged)) {
    void pullTelemetry(!navChanged);
    if (resolvedNext.inspectorTab === 'storage' && resolvedNext.envId && resolvedNext.running) {
      void telemetryActions.readCookies(resolvedNext.envId);
    }
  } else if (navChanged) {
    void pullNavOnly();
  }
}

/** 仅同步当前活动标签的 documentVersion（供尚未在 App 层透传版本的舞台组件即时触发快照失效）。 */
export function syncSnapshotDocumentVersion(
  envId: string,
  space: SpaceId,
  tabId: string | undefined,
  documentVersion: number | undefined,
): void {
  if (target.envId !== envId || target.space !== space || target.activeTabId !== tabId) return;
  if (target.documentVersion === documentVersion) return;
  target = { ...target, documentVersion };
  snapshotRequestSeq += 1;
  state = {
    ...state,
    documentVersion,
    snapshot: undefined,
    snapshotLoading: false,
    snapshotError: undefined,
  };
  emit();
}

export const telemetryActions = {
  readSnapshot: async (
    id: string,
    space: SpaceId,
    options?: { tabId?: string; documentVersion?: number },
  ): Promise<void> => {
    const matchesCurrentTarget = target.envId === id && target.space === space;
    const tabId = options?.tabId ?? (matchesCurrentTarget ? target.activeTabId : undefined);
    const documentVersion =
      options?.documentVersion ??
      (matchesCurrentTarget && target.activeTabId === tabId ? target.documentVersion : undefined);
    const reqKey = snapshotTargetKey(id, space, tabId, documentVersion);
    const seq = ++snapshotRequestSeq;
    const requestId = `snapshot-${seq}`;
    const expectedKey: Partial<PageKey> = {
      envId: id,
      spaceId: space,
      ...(tabId !== undefined ? { tabId } : {}),
      ...(documentVersion !== undefined ? { documentVersion } : {}),
    };
    const isCurrent = (): boolean => {
      const currentKey = snapshotTargetKey(target.envId, target.space, target.activeTabId, target.documentVersion);
      return seq === snapshotRequestSeq && currentKey === reqKey;
    };

    state = { ...state, snapshotLoading: true, snapshotError: undefined };
    emit();
    try {
      const data = await hostEnvApi.snapshot(id, space, { expectedKey, requestId });
      if (!isCurrent()) return;
      if (!matchesSnapshotTarget(data?.actualKey, { envId: id, space, tabId, documentVersion }, true)) {
        state = {
          ...state,
          snapshot: undefined,
          snapshotLoading: false,
          snapshotError: '页面已切换或更新，请重新读取快照',
        };
        emit();
        return;
      }
      state = { ...state, snapshot: data, snapshotLoading: false, snapshotError: undefined };
      emit();
    } catch (error) {
      if (!isCurrent()) return;
      const rawMessage = error instanceof Error ? error.message : String(error);
      const targetChanged =
        (error as { code?: string } | null)?.code === 'TARGET_CHANGED' || /TARGET_CHANGED/i.test(rawMessage);
      const displayMessage = targetChanged ? '页面已切换或刷新，请重新读取快照' : formatUiError(error, '读取快照失败');
      state = {
        ...state,
        snapshot: undefined,
        snapshotLoading: false,
        snapshotError: displayMessage,
      };
      emit();
      toast.error(targetChanged ? '页面已切换，快照已失效' : '读取快照失败', {
        description: targetChanged ? '请确认当前页面后重新读取快照' : displayMessage,
      });
    } finally {
      if (isCurrent() && state.snapshotLoading) {
        state = { ...state, snapshotLoading: false };
        emit();
      }
    }
  },
  readCookies: async (id: string): Promise<void> => {
    const seq = ++cookiesRequestSeq;
    state = { ...state, cookiesLoading: true, cookiesError: undefined };
    emit();
    try {
      const list = await hostEnvApi.cookies(id);
      if (seq === cookiesRequestSeq && target.envId === id) {
        state = { ...state, cookies: list, cookiesLoading: false, cookiesError: undefined };
        emit();
      }
    } catch (error) {
      const msg = formatUiError(error, '读取存储失败');
      if (seq === cookiesRequestSeq && target.envId === id) {
        state = { ...state, cookiesLoading: false, cookiesError: msg };
        emit();
      }
      toast.error('读取存储失败', { description: msg });
    }
  },
  toggleNetRule: async (id: string, ruleId: string, enabled: boolean): Promise<void> => {
    try {
      await hostEnvApi.netRuleSet(id, ruleId, enabled);
      await pullTelemetry(true);
    } catch (error) {
      toast.error('改网络规则失败', {
        description: error instanceof Error ? error.message : String(error),
      });
    }
  },
  refreshStats: async (id: string): Promise<TelemetryEnvStats | null> => {
    if (typeof window === 'undefined' || typeof hostEnvApi?.telemetryStats !== 'function') return null;
    try {
      const stats = await hostEnvApi.telemetryStats(id);
      if (target.envId === id) {
        state = { ...state, telemetryStats: stats, telemetryHealth: stats.health };
        emit();
      }
      return stats;
    } catch (error) {
      console.warn('[telemetry-store] 读取遥测统计失败:', formatUiError(error));
      return null;
    }
  },
  clearEnvTelemetry: async (id: string): Promise<boolean> => {
    if (typeof window === 'undefined' || typeof hostEnvApi?.clearEnvTelemetry !== 'function') return false;
    try {
      const stats = await hostEnvApi.clearEnvTelemetry(id);
      if (stats.rowCount > 0) {
        if (target.envId === id || state.envId === id) {
          state = {
            ...state,
            telemetryStats: stats,
            telemetryHealth: stats.health,
          };
          emit();
        }
        toast.error('清空诊断日志未完成', {
          description: `仍有 ${stats.rowCount.toLocaleString('en-US')} 条诊断日志未能移除，请检查存储状态后重试。`,
        });
        return false;
      }
      if (target.envId === id || state.envId === id) {
        state = {
          ...state,
          logs: [],
          requests: [],
          consoleHistoryTruncated: false,
          networkHistoryTruncated: false,
          telemetryStats: stats,
          telemetryHealth: stats.health,
        };
        emit();
      }
      toast.success('已清空此环境诊断日志', {
        description: '环境配置、标签与登录态已保留。',
      });
      return true;
    } catch (error) {
      toast.error('清空诊断日志失败', {
        description: formatUiError(error, '清空诊断日志失败'),
      });
      return false;
    }
  },
  retryTelemetryWrites: async (): Promise<TelemetryHealthState | null> => {
    if (typeof window === 'undefined' || typeof hostEnvApi?.retryTelemetryWrites !== 'function') return null;
    try {
      const health = await hostEnvApi.retryTelemetryWrites();
      state = {
        ...state,
        telemetryHealth: health,
        ...(state.telemetryStats ? { telemetryStats: { ...state.telemetryStats, health } } : {}),
      };
      emit();
      if (!health.circuitOpen) {
        toast.success('诊断日志写入已恢复');
      } else {
        toast.info('诊断日志写入仍处于降级状态，请稍后重试');
      }
      return health;
    } catch (error) {
      toast.error('重试诊断日志写入失败', {
        description: formatUiError(error, '重试诊断日志写入失败'),
      });
      return null;
    }
  },
};
