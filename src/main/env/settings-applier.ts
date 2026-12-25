/**
 * 有效运行设置增量派发与环境运行状态派生纯逻辑（零运行时 electron 依赖）。
 */
import {
  diffEffectiveSettings,
  resolveEffectiveSettings,
  type StartupEnvSnapshot,
} from '../domain/effective-settings.ts';
import type {
  AppSettings,
  DevToolsDockMode,
  EnvRunPhase,
  EnvironmentStatus,
  LruEvictAction,
  ResolvedEffectiveSettings,
  ViewportPresetId,
} from '../../shared/types.ts';

export interface ReconfigStats {
  lifecycle: number;
  capacity: number;
  lease: number;
  views: number;
}

export interface ApplySettingsOptions {
  respectEnvOverrides?: boolean;
  force?: boolean;
  lruEvictActionExplicit?: boolean;
}

interface LifecycleLimitsPatch {
  maxRunning?: number;
  idleMs?: number;
  tabSleepMinutes?: number;
  lazyRestoreTabs?: boolean;
  throttleBackgroundTabs?: boolean;
  lruEvictAction?: LruEvictAction;
  pinnedEnvIds?: string[];
}

export interface SettingsApplierTargets {
  setLifecycleLimits: (patch: LifecycleLimitsPatch) => void;
  setLeaseTtlMs: (ttlMs: number) => void;
  setShowControlPill: (show: boolean) => void;
  setViewDefaultPreferences: (prefs: {
    dock?: DevToolsDockMode;
    defaultViewport?: ViewportPresetId;
    pageBorderRadius?: boolean;
    devtoolsRightSize?: number;
    devtoolsBottomSize?: number;
  }) => void;
}

export function deriveEnvironmentStatus(phase: EnvRunPhase): EnvironmentStatus {
  switch (phase) {
    case 'starting':
    case 'waking':
    case 'queued':
      return 'starting';
    case 'ready':
    case 'hibernating':
    case 'stopping':
      return 'running';
    case 'dormant':
      return 'dormant';
    case 'failed':
      return 'error';
    case 'stopped':
    case 'removed':
    default:
      return 'stopped';
  }
}

function buildLifecyclePatch(
  prevResolved: ResolvedEffectiveSettings,
  nextResolved: ResolvedEffectiveSettings,
  diff: ReturnType<typeof diffEffectiveSettings>,
  options: ApplySettingsOptions,
): LifecycleLimitsPatch | undefined {
  const prev = prevResolved.effective;
  const next = nextResolved.effective;
  const force = Boolean(options.force);
  const changed =
    force ||
    diff.maxRunningChanged ||
    diff.idleMsChanged ||
    diff.pinnedChanged ||
    Boolean(options.lruEvictActionExplicit) ||
    prev.tabSleepMinutes !== next.tabSleepMinutes ||
    prev.lazyRestoreTabs !== next.lazyRestoreTabs ||
    prev.throttleBackgroundTabs !== next.throttleBackgroundTabs ||
    prev.lruEvictAction !== next.lruEvictAction;
  if (!changed) return undefined;

  return {
    ...(force || diff.maxRunningChanged ? { maxRunning: nextResolved.effectiveMaxRunning } : {}),
    ...(force || diff.idleMsChanged ? { idleMs: nextResolved.effectiveIdleMs } : {}),
    ...(force || prev.tabSleepMinutes !== next.tabSleepMinutes ? { tabSleepMinutes: next.tabSleepMinutes } : {}),
    ...(force || prev.lazyRestoreTabs !== next.lazyRestoreTabs ? { lazyRestoreTabs: next.lazyRestoreTabs } : {}),
    ...(force || prev.throttleBackgroundTabs !== next.throttleBackgroundTabs
      ? { throttleBackgroundTabs: next.throttleBackgroundTabs }
      : {}),
    ...(force || options.lruEvictActionExplicit || prev.lruEvictAction !== next.lruEvictAction
      ? { lruEvictAction: next.lruEvictAction }
      : {}),
    ...(force || diff.pinnedChanged ? { pinnedEnvIds: next.pinnedEnvIds } : {}),
  };
}

function hasViewPreferencesChanged(prev: AppSettings, next: AppSettings): boolean {
  return (
    prev.devtoolsDefaultDock !== next.devtoolsDefaultDock ||
    prev.devtoolsDefaultViewport !== next.devtoolsDefaultViewport ||
    prev.pageBorderRadius !== next.pageBorderRadius ||
    prev.devtoolsRightSize !== next.devtoolsRightSize ||
    prev.devtoolsBottomSize !== next.devtoolsBottomSize
  );
}

/**
 * 按有效值差异精确同步运行期协作者；仅改主题/皮肤等无关字段时零重配调度与租约。
 */
export function applyEffectiveSettings(
  prevResolved: ResolvedEffectiveSettings,
  settings: AppSettings,
  startupEnv: StartupEnvSnapshot,
  targets: SettingsApplierTargets,
  stats: ReconfigStats,
  options: ApplySettingsOptions = {},
): ResolvedEffectiveSettings {
  const useEnv = options.respectEnvOverrides !== false;
  const nextResolved = resolveEffectiveSettings(settings, useEnv ? startupEnv : {});
  const diff = diffEffectiveSettings(prevResolved, nextResolved);
  const prev = prevResolved.effective;
  const next = nextResolved.effective;
  const force = Boolean(options.force);

  const lifecyclePatch = buildLifecyclePatch(prevResolved, nextResolved, diff, options);
  if (lifecyclePatch) {
    stats.lifecycle += 1;
    if (force || diff.maxRunningChanged) stats.capacity += 1;
    targets.setLifecycleLimits(lifecyclePatch);
  }

  if (force || diff.leaseTtlMsChanged || diff.approvalChanged) {
    stats.lease += 1;
    if (force || diff.leaseTtlMsChanged) targets.setLeaseTtlMs(nextResolved.effectiveLeaseTtlMs);
  }
  if ((force || prev.showControlPill !== next.showControlPill) && next.showControlPill !== undefined) {
    targets.setShowControlPill(next.showControlPill);
  }

  if (force || hasViewPreferencesChanged(prev, next)) {
    stats.views += 1;
    targets.setViewDefaultPreferences({
      dock: next.devtoolsDefaultDock,
      defaultViewport: next.devtoolsDefaultViewport,
      pageBorderRadius: next.pageBorderRadius,
      devtoolsRightSize: next.devtoolsRightSize,
      devtoolsBottomSize: next.devtoolsBottomSize,
    });
  }
  return nextResolved;
}
