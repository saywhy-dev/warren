/**
 * 审批策略的判定。
 *
 * 纯函数、不 import electron —— 所以 `node --test` 能直接加载（真正用它的
 * `environments.ts` 和 `plugins/host.ts` 都在 electron 那条链上，测不了）。
 *
 * 见 docs/APPROVAL-EMBED-MEMORY-PLAN.md §3。
 */
import { DEVTOOLS_BOTTOM_SIZE, DEVTOOLS_RIGHT_SIZE } from '../../shared/devtools-layout.ts';
import { isSkinId, sanitizeSkinOverrides } from '../../shared/skin.ts';
import type {
  AccessMode,
  AppSettings,
  ApprovalMode,
  ControlPolicy,
  Creator,
  DevToolsDockMode,
  FullAccessOptions,
  LruEvictAction,
  PluginPolicy,
  SettingsEnvOverride,
  ThemePreference,
  ViewportPresetId,
} from '../../shared/types';
import { isUpdateInterval } from '../../shared/update-interval.ts';
import { resolveEffectiveSettings, type StartupEnvSnapshot } from './effective-settings.ts';
import { DEFAULT_APP_SETTINGS, DEFAULT_FULL_ACCESS_OPTIONS } from './settings-defaults.ts';

const CONTROL_POLICIES: readonly ControlPolicy[] = ['ask', 'agent-created', 'auto'];
const PLUGIN_POLICIES: readonly PluginPolicy[] = ['ask', 'auto'];
const ACCESS_MODES: readonly AccessMode[] = ['standard', 'full-access'];
const APPROVAL_MODES: readonly ApprovalMode[] = ['inherit', 'ask', 'auto'];
const THEMES: readonly ThemePreference[] = ['dark', 'light', 'system'];
const DOCKS: readonly DevToolsDockMode[] = ['right', 'bottom', 'detach'];
const VIEWPORTS: readonly ViewportPresetId[] = ['auto', 'desktop-1440', 'laptop-1280', 'mobile-390'];
const LRU_ACTIONS: readonly LruEvictAction[] = ['hibernate', 'stop'];

function stringListPref(raw: string | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return [...new Set(parsed.filter((item): item is string => typeof item === 'string' && item.trim().length > 0))];
  } catch {
    return [];
  }
}

function boolPref(raw: string | undefined, fallback: boolean): boolean {
  if (raw === 'true' || raw === '1') return true;
  if (raw === 'false' || raw === '0') return false;
  return fallback;
}

function intPref(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, Math.round(parsed)));
}

export function isControlPolicy(value: unknown): value is ControlPolicy {
  return typeof value === 'string' && (CONTROL_POLICIES as readonly string[]).includes(value);
}

export function isPluginPolicy(value: unknown): value is PluginPolicy {
  return typeof value === 'string' && (PLUGIN_POLICIES as readonly string[]).includes(value);
}

export function isAccessMode(value: unknown): value is AccessMode {
  return typeof value === 'string' && (ACCESS_MODES as readonly string[]).includes(value);
}

/** 归一化 Full Access 子开关；缺失或非法键退回默认值（默认全开，`respectRevoked: true`）。 */
export function resolveFullAccessOptions(raw: unknown): FullAccessOptions {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : undefined;
  return {
    unrestrictedFill:
      typeof input?.unrestrictedFill === 'boolean'
        ? input.unrestrictedFill
        : DEFAULT_FULL_ACCESS_OPTIONS.unrestrictedFill,
    pluginExec: typeof input?.pluginExec === 'boolean' ? input.pluginExec : DEFAULT_FULL_ACCESS_OPTIONS.pluginExec,
    devLinkAndLan:
      typeof input?.devLinkAndLan === 'boolean' ? input.devLinkAndLan : DEFAULT_FULL_ACCESS_OPTIONS.devLinkAndLan,
    respectRevoked:
      typeof input?.respectRevoked === 'boolean' ? input.respectRevoked : DEFAULT_FULL_ACCESS_OPTIONS.respectRevoked,
  };
}

function parseFullAccessOptionsPref(raw: string | undefined): FullAccessOptions {
  if (!raw) return { ...DEFAULT_FULL_ACCESS_OPTIONS };
  try {
    return resolveFullAccessOptions(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_FULL_ACCESS_OPTIONS };
  }
}

export function isApprovalMode(value: unknown): value is ApprovalMode {
  return typeof value === 'string' && (APPROVAL_MODES as readonly string[]).includes(value);
}

/** 从库里读出来的原始字符串 → 设置对象。认不出来的值退回默认，不抛。 */
export function toAppSettings(raw: Record<string, string | undefined>): AppSettings {
  return {
    controlPolicy: isControlPolicy(raw.controlPolicy) ? raw.controlPolicy : DEFAULT_APP_SETTINGS.controlPolicy,
    pluginPolicy: isPluginPolicy(raw.pluginPolicy) ? raw.pluginPolicy : DEFAULT_APP_SETTINGS.pluginPolicy,
    accessMode: isAccessMode(raw.accessMode) ? raw.accessMode : DEFAULT_APP_SETTINGS.accessMode,
    fullAccessOptions: parseFullAccessOptionsPref(raw.fullAccessOptions),
    theme:
      typeof raw.theme === 'string' && (THEMES as readonly string[]).includes(raw.theme)
        ? (raw.theme as ThemePreference)
        : DEFAULT_APP_SETTINGS.theme,
    skin: isSkinId(raw.skin) ? raw.skin : DEFAULT_APP_SETTINGS.skin,
    skinOverrides: sanitizeSkinOverrides(raw.skinOverrides),
    compactTopbar: boolPref(raw.compactTopbar, DEFAULT_APP_SETTINGS.compactTopbar),
    pageBorderRadius: boolPref(raw.pageBorderRadius, DEFAULT_APP_SETTINGS.pageBorderRadius),
    devtoolsDefaultDock:
      typeof raw.devtoolsDefaultDock === 'string' && (DOCKS as readonly string[]).includes(raw.devtoolsDefaultDock)
        ? (raw.devtoolsDefaultDock as DevToolsDockMode)
        : DEFAULT_APP_SETTINGS.devtoolsDefaultDock,
    devtoolsDefaultViewport:
      typeof raw.devtoolsDefaultViewport === 'string' &&
      (VIEWPORTS as readonly string[]).includes(raw.devtoolsDefaultViewport)
        ? (raw.devtoolsDefaultViewport as ViewportPresetId)
        : DEFAULT_APP_SETTINGS.devtoolsDefaultViewport,
    devtoolsRightSize: intPref(
      raw.devtoolsRightSize,
      DEFAULT_APP_SETTINGS.devtoolsRightSize,
      DEVTOOLS_RIGHT_SIZE.min,
      DEVTOOLS_RIGHT_SIZE.maxConfig,
    ),
    devtoolsBottomSize: intPref(
      raw.devtoolsBottomSize,
      DEFAULT_APP_SETTINGS.devtoolsBottomSize,
      DEVTOOLS_BOTTOM_SIZE.min,
      DEVTOOLS_BOTTOM_SIZE.maxConfig,
    ),
    maxRunning: intPref(raw.maxRunning, DEFAULT_APP_SETTINGS.maxRunning, 0, 32),
    idleHibernateMinutes: intPref(raw.idleHibernateMinutes, DEFAULT_APP_SETTINGS.idleHibernateMinutes, 0, 240),
    memorySoftLimitMb: intPref(raw.memorySoftLimitMb, DEFAULT_APP_SETTINGS.memorySoftLimitMb, 0, 65_536),
    tabSleepMinutes: intPref(raw.tabSleepMinutes, DEFAULT_APP_SETTINGS.tabSleepMinutes, 0, 240),
    lazyRestoreTabs: boolPref(raw.lazyRestoreTabs, DEFAULT_APP_SETTINGS.lazyRestoreTabs),
    throttleBackgroundTabs: boolPref(raw.throttleBackgroundTabs, DEFAULT_APP_SETTINGS.throttleBackgroundTabs),
    lruEvictAction:
      typeof raw.lruEvictAction === 'string' && (LRU_ACTIONS as readonly string[]).includes(raw.lruEvictAction)
        ? (raw.lruEvictAction as LruEvictAction)
        : DEFAULT_APP_SETTINGS.lruEvictAction,
    pinnedEnvIds: stringListPref(raw.pinnedEnvIds),
    leaseTtlMs: intPref(raw.leaseTtlMs, DEFAULT_APP_SETTINGS.leaseTtlMs, 30_000, 600_000),
    showControlPill: boolPref(raw.showControlPill, DEFAULT_APP_SETTINGS.showControlPill),
    updateInterval: isUpdateInterval(raw.updateInterval) ? raw.updateInterval : DEFAULT_APP_SETTINGS.updateInterval,
  };
}

/**
 * 这个环境此刻的控制权策略。
 *
 * 优先级 **环境级 > 全局**：环境上显式写了 `ask` / `auto` 就照它，
 * 只有 `inherit`（或没写）才看全局（`accessMode === 'full-access'` 直接视为 `auto`）。
 */
export function controlModeFor(input: {
  policy: ControlPolicy;
  accessMode?: AccessMode;
  envApproval?: ApprovalMode;
  createdBy: Creator;
}): 'ask' | 'auto' {
  if (input.envApproval === 'ask' || input.envApproval === 'auto') return input.envApproval;
  if (input.accessMode === 'full-access') return 'auto';
  if (input.policy === 'auto') return 'auto';
  if (input.policy === 'agent-created' && input.createdBy === 'agent') return 'auto';
  return 'ask';
}

/**
 * `confirm` 层的权限此刻算不算已授予。
 *
 * **不落库**：策略是 `auto`（或全局 `full-access`）就当场放行，切回 `ask` 立刻恢复拦截。
 * 落库的话会留下「曾经批准过」的痕迹，切回去还得反向清理，那种状态最容易漂。
 */
export function pluginAutoApproves(settings: AppSettings): boolean {
  return settings.accessMode === 'full-access' || settings.pluginPolicy === 'auto';
}

function clampInt(value: unknown, min: number, max: number): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return Math.max(min, Math.min(max, Math.round(value)));
}

function applyApprovalPolicyPatch(input: Record<string, unknown>, out: Partial<AppSettings>): void {
  if (isControlPolicy(input.controlPolicy)) out.controlPolicy = input.controlPolicy;
  if (isPluginPolicy(input.pluginPolicy)) out.pluginPolicy = input.pluginPolicy;
  if (isAccessMode(input.accessMode)) out.accessMode = input.accessMode;
  if (
    input.fullAccessOptions !== undefined &&
    input.fullAccessOptions !== null &&
    typeof input.fullAccessOptions === 'object' &&
    !Array.isArray(input.fullAccessOptions)
  ) {
    out.fullAccessOptions = resolveFullAccessOptions(input.fullAccessOptions);
  }
}

/**
 * 清洗并按白名单校验 `settings:set` 传入的部分设置补丁：
 * - 丢弃任何未知键与非法枚举/类型值，防止脏键污染 `app_settings` 表；
 * - 数值字段按与 `toAppSettings` 一致的上下界夹紧；
 * - `updateInterval` 严格校验 `'off' | '6h' | '24h' | '7d'`。
 */
export function sanitizeAppSettingsPatch(raw: unknown): Partial<AppSettings> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const input = raw as Record<string, unknown>;
  const out: Partial<AppSettings> = {};

  applyApprovalPolicyPatch(input, out);
  if (typeof input.theme === 'string' && (THEMES as readonly string[]).includes(input.theme)) {
    out.theme = input.theme as ThemePreference;
  }
  if (isSkinId(input.skin)) out.skin = input.skin;
  if (
    input.skinOverrides !== undefined &&
    input.skinOverrides !== null &&
    typeof input.skinOverrides === 'object' &&
    !Array.isArray(input.skinOverrides)
  ) {
    out.skinOverrides = sanitizeSkinOverrides(input.skinOverrides);
  }
  if (typeof input.compactTopbar === 'boolean') out.compactTopbar = input.compactTopbar;
  if (typeof input.pageBorderRadius === 'boolean') out.pageBorderRadius = input.pageBorderRadius;
  if (
    typeof input.devtoolsDefaultDock === 'string' &&
    (DOCKS as readonly string[]).includes(input.devtoolsDefaultDock)
  ) {
    out.devtoolsDefaultDock = input.devtoolsDefaultDock as DevToolsDockMode;
  }
  if (
    typeof input.devtoolsDefaultViewport === 'string' &&
    (VIEWPORTS as readonly string[]).includes(input.devtoolsDefaultViewport)
  ) {
    out.devtoolsDefaultViewport = input.devtoolsDefaultViewport as ViewportPresetId;
  }

  const devtoolsRightSize = clampInt(input.devtoolsRightSize, DEVTOOLS_RIGHT_SIZE.min, DEVTOOLS_RIGHT_SIZE.maxConfig);
  if (devtoolsRightSize !== undefined) out.devtoolsRightSize = devtoolsRightSize;
  const devtoolsBottomSize = clampInt(
    input.devtoolsBottomSize,
    DEVTOOLS_BOTTOM_SIZE.min,
    DEVTOOLS_BOTTOM_SIZE.maxConfig,
  );
  if (devtoolsBottomSize !== undefined) out.devtoolsBottomSize = devtoolsBottomSize;
  const maxRunning = clampInt(input.maxRunning, 0, 32);
  if (maxRunning !== undefined) out.maxRunning = maxRunning;
  const idleHibernateMinutes = clampInt(input.idleHibernateMinutes, 0, 240);
  if (idleHibernateMinutes !== undefined) out.idleHibernateMinutes = idleHibernateMinutes;
  const memorySoftLimitMb = clampInt(input.memorySoftLimitMb, 0, 65_536);
  if (memorySoftLimitMb !== undefined) out.memorySoftLimitMb = memorySoftLimitMb;
  const tabSleepMinutes = clampInt(input.tabSleepMinutes, 0, 240);
  if (tabSleepMinutes !== undefined) out.tabSleepMinutes = tabSleepMinutes;
  if (typeof input.lazyRestoreTabs === 'boolean') out.lazyRestoreTabs = input.lazyRestoreTabs;
  if (typeof input.throttleBackgroundTabs === 'boolean') out.throttleBackgroundTabs = input.throttleBackgroundTabs;
  if (typeof input.lruEvictAction === 'string' && (LRU_ACTIONS as readonly string[]).includes(input.lruEvictAction)) {
    out.lruEvictAction = input.lruEvictAction as LruEvictAction;
  }
  if (Array.isArray(input.pinnedEnvIds)) {
    out.pinnedEnvIds = [
      ...new Set(
        input.pinnedEnvIds
          .filter((item): item is string => typeof item === 'string')
          .map((item) => item.trim())
          .filter(Boolean),
      ),
    ];
  }
  const leaseTtlMs = clampInt(input.leaseTtlMs, 30_000, 600_000);
  if (leaseTtlMs !== undefined) out.leaseTtlMs = leaseTtlMs;
  if (typeof input.showControlPill === 'boolean') out.showControlPill = input.showControlPill;
  if (isUpdateInterval(input.updateInterval)) out.updateInterval = input.updateInterval;

  return out;
}

/**
 * 列出当前被 `WARREN_*` 环境变量启动接管的设置字段与生效值。
 * 直接委托 `resolveEffectiveSettings` 单一解析源派生（包含非法回退告警与毫秒精度）。
 */
export function activeSettingsEnvOverrides(
  env: NodeJS.ProcessEnv | StartupEnvSnapshot = process.env,
  stored: AppSettings = DEFAULT_APP_SETTINGS,
): SettingsEnvOverride[] {
  const snapshot: StartupEnvSnapshot = {
    ...(env.WARREN_MAX_RUNNING !== undefined ? { WARREN_MAX_RUNNING: env.WARREN_MAX_RUNNING } : {}),
    ...(env.WARREN_IDLE_MS !== undefined ? { WARREN_IDLE_MS: env.WARREN_IDLE_MS } : {}),
    ...(env.WARREN_LEASE_TTL_MS !== undefined ? { WARREN_LEASE_TTL_MS: env.WARREN_LEASE_TTL_MS } : {}),
  };
  return resolveEffectiveSettings(stored, snapshot).overrides;
}
