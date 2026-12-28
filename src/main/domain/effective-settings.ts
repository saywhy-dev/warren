/**
 * 配置有效值单一解析源（F04）。
 *
 * 启动时冻结 `WARREN_*` 环境变量快照；存储值、默认常量与覆盖值三分离。
 * 纯函数、零 electron 依赖，可由 `node --test` 直接加载。
 */
import type {
  AppSettings,
  EffectiveSettingEntry,
  ResolvedEffectiveSettings,
  SettingsEnvOverride,
} from '../../shared/types/settings.ts';
import { DEFAULT_APP_SETTINGS } from './settings-defaults.ts';

export const LEASE_TTL_MIN_MS = 30_000;
export const LEASE_TTL_MAX_MS = 600_000;

export interface StartupEnvSnapshot {
  readonly WARREN_MAX_RUNNING?: string;
  readonly WARREN_IDLE_MS?: string;
  readonly WARREN_LEASE_TTL_MS?: string;
}

export interface EffectiveSettingsDiff {
  readonly maxRunningChanged: boolean;
  readonly idleMsChanged: boolean;
  readonly leaseTtlMsChanged: boolean;
  readonly memorySoftLimitChanged: boolean;
  readonly updateIntervalChanged: boolean;
  readonly themeOrSkinChanged: boolean;
  readonly approvalChanged: boolean;
  readonly pinnedChanged: boolean;
}

const NON_NEGATIVE_INT_RE = /^\d+$/;

/** 进程启动入口一次性冻结环境变量覆盖快照，杜绝各协调器散读 `process.env`。 */
export function captureStartupEnvSnapshot(env: NodeJS.ProcessEnv = process.env): StartupEnvSnapshot {
  return Object.freeze({
    ...(env.WARREN_MAX_RUNNING !== undefined ? { WARREN_MAX_RUNNING: env.WARREN_MAX_RUNNING } : {}),
    ...(env.WARREN_IDLE_MS !== undefined ? { WARREN_IDLE_MS: env.WARREN_IDLE_MS } : {}),
    ...(env.WARREN_LEASE_TTL_MS !== undefined ? { WARREN_LEASE_TTL_MS: env.WARREN_LEASE_TTL_MS } : {}),
  });
}

function parseNonNegativeInt(raw: string): { ok: true; value: number } | { ok: false; reason: string } {
  const trimmed = raw.trim();
  if (trimmed === '') {
    return { ok: false, reason: '环境变量为空或仅含空白字符，已回退至已保存设置' };
  }
  if (!NON_NEGATIVE_INT_RE.test(trimmed)) {
    return { ok: false, reason: `环境变量值 "${raw}" 不是合法的非负整数，已回退至已保存设置` };
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    return { ok: false, reason: `环境变量值 "${raw}" 超出安全整数范围，已回退至已保存设置` };
  }
  return { ok: true, value: parsed };
}

function storedNonNegativeInt(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return fallback;
  return Math.floor(value);
}

function storedLeaseTtlMs(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(LEASE_TTL_MIN_MS, Math.min(LEASE_TTL_MAX_MS, Math.round(value)));
}

function idleMsToDisplayMinutes(ms: number): number {
  if (ms <= 0) return 0;
  return Math.max(1, Math.round(ms / 60_000));
}

function baseSource<T>(storedValue: T, defaultValue: T): 'default' | 'stored' {
  return storedValue === defaultValue ? 'default' : 'stored';
}

/**
 * 统一解析默认常量、SQLite 已存设置与启动环境变量快照：
 * - 非法/空串/负数/越界环境变量绝不误转为 0，也绝不覆写成默认值，而是标注 `isInvalid` 并回退到合法 `storedValue`；
 * - `WARREN_MAX_RUNNING` 允许 `0`（关闭上限）及 `> 32` 的正整数，不做二次截断；
 * - `WARREN_IDLE_MS` 保留毫秒级精度直入 `effectiveIdleMs`（`0` 表示关闭自动闲置）。
 */
export function resolveEffectiveSettings(
  stored: AppSettings,
  startupEnv: StartupEnvSnapshot = {},
  defaults: AppSettings = DEFAULT_APP_SETTINGS,
): ResolvedEffectiveSettings {
  const defaultMaxRunning = storedNonNegativeInt(defaults.maxRunning, DEFAULT_APP_SETTINGS.maxRunning);
  const defaultIdleMinutes = storedNonNegativeInt(
    defaults.idleHibernateMinutes,
    DEFAULT_APP_SETTINGS.idleHibernateMinutes,
  );
  const defaultIdleMs = defaultIdleMinutes * 60_000;
  const defaultLeaseTtlMs = storedLeaseTtlMs(defaults.leaseTtlMs, DEFAULT_APP_SETTINGS.leaseTtlMs);

  const storedMaxRunning = storedNonNegativeInt(stored.maxRunning, defaultMaxRunning);
  const storedIdleMinutes = storedNonNegativeInt(stored.idleHibernateMinutes, defaultIdleMinutes);
  const storedIdleMs = storedIdleMinutes * 60_000;
  const storedLeaseTtl = storedLeaseTtlMs(stored.leaseTtlMs, defaultLeaseTtlMs);

  const resolvedStored: AppSettings = {
    ...defaults,
    ...stored,
    maxRunning: storedMaxRunning,
    idleHibernateMinutes: storedIdleMinutes,
    leaseTtlMs: storedLeaseTtl,
    ...(stored.pinnedEnvIds ? { pinnedEnvIds: [...stored.pinnedEnvIds] } : {}),
  };

  const overrides: SettingsEnvOverride[] = [];

  // 1. WARREN_MAX_RUNNING
  let effectiveMaxRunning = storedMaxRunning;
  let maxRunningEntry: EffectiveSettingEntry<number> = {
    storedValue: storedMaxRunning,
    effectiveValue: storedMaxRunning,
    source: baseSource(storedMaxRunning, defaultMaxRunning),
  };
  if (startupEnv.WARREN_MAX_RUNNING !== undefined) {
    const raw = startupEnv.WARREN_MAX_RUNNING;
    const parsed = parseNonNegativeInt(raw);
    if (parsed.ok) {
      effectiveMaxRunning = parsed.value;
      maxRunningEntry = {
        storedValue: storedMaxRunning,
        effectiveValue: parsed.value,
        source: 'env-override',
        envVarName: 'WARREN_MAX_RUNNING',
        rawEnvValue: raw,
      };
      overrides.push({
        setting: 'maxRunning',
        envVar: 'WARREN_MAX_RUNNING',
        rawValue: raw,
        effectiveValue: parsed.value,
      });
    } else {
      maxRunningEntry = {
        storedValue: storedMaxRunning,
        effectiveValue: storedMaxRunning,
        source: baseSource(storedMaxRunning, defaultMaxRunning),
        envVarName: 'WARREN_MAX_RUNNING',
        rawEnvValue: raw,
        isInvalid: true,
        invalidReason: parsed.reason,
      };
      overrides.push({
        setting: 'maxRunning',
        envVar: 'WARREN_MAX_RUNNING',
        rawValue: raw,
        effectiveValue: storedMaxRunning,
        isInvalid: true,
        invalidReason: parsed.reason,
      });
    }
  }

  // 2. WARREN_IDLE_MS（毫秒精度直入运行时）
  let effectiveIdleMs = storedIdleMs;
  let effectiveIdleMinutes = storedIdleMinutes;
  let idleMinutesEntry: EffectiveSettingEntry<number> = {
    storedValue: storedIdleMinutes,
    effectiveValue: storedIdleMinutes,
    source: baseSource(storedIdleMinutes, defaultIdleMinutes),
    effectiveMs: storedIdleMs,
  };
  let idleMsEntry: EffectiveSettingEntry<number> = {
    storedValue: storedIdleMs,
    effectiveValue: storedIdleMs,
    source: baseSource(storedIdleMs, defaultIdleMs),
    effectiveMs: storedIdleMs,
  };
  if (startupEnv.WARREN_IDLE_MS !== undefined) {
    const raw = startupEnv.WARREN_IDLE_MS;
    const parsed = parseNonNegativeInt(raw);
    if (parsed.ok) {
      effectiveIdleMs = parsed.value;
      effectiveIdleMinutes = idleMsToDisplayMinutes(parsed.value);
      idleMinutesEntry = {
        storedValue: storedIdleMinutes,
        effectiveValue: effectiveIdleMinutes,
        source: 'env-override',
        envVarName: 'WARREN_IDLE_MS',
        rawEnvValue: raw,
        effectiveMs: parsed.value,
      };
      idleMsEntry = {
        storedValue: storedIdleMs,
        effectiveValue: parsed.value,
        source: 'env-override',
        envVarName: 'WARREN_IDLE_MS',
        rawEnvValue: raw,
        effectiveMs: parsed.value,
      };
      overrides.push({
        setting: 'idleHibernateMinutes',
        envVar: 'WARREN_IDLE_MS',
        rawValue: raw,
        effectiveValue: effectiveIdleMinutes,
        effectiveMs: parsed.value,
      });
    } else {
      idleMinutesEntry = {
        storedValue: storedIdleMinutes,
        effectiveValue: storedIdleMinutes,
        source: baseSource(storedIdleMinutes, defaultIdleMinutes),
        envVarName: 'WARREN_IDLE_MS',
        rawEnvValue: raw,
        isInvalid: true,
        invalidReason: parsed.reason,
        effectiveMs: storedIdleMs,
      };
      idleMsEntry = {
        storedValue: storedIdleMs,
        effectiveValue: storedIdleMs,
        source: baseSource(storedIdleMs, defaultIdleMs),
        envVarName: 'WARREN_IDLE_MS',
        rawEnvValue: raw,
        isInvalid: true,
        invalidReason: parsed.reason,
        effectiveMs: storedIdleMs,
      };
      overrides.push({
        setting: 'idleHibernateMinutes',
        envVar: 'WARREN_IDLE_MS',
        rawValue: raw,
        effectiveValue: storedIdleMinutes,
        isInvalid: true,
        invalidReason: parsed.reason,
        effectiveMs: storedIdleMs,
      });
    }
  }

  // 3. WARREN_LEASE_TTL_MS（严格区间 [30_000, 600_000]，越界判非法并回退到存储值）
  let effectiveLeaseTtlMs = storedLeaseTtl;
  let leaseEntry: EffectiveSettingEntry<number> = {
    storedValue: storedLeaseTtl,
    effectiveValue: storedLeaseTtl,
    source: baseSource(storedLeaseTtl, defaultLeaseTtlMs),
    effectiveMs: storedLeaseTtl,
  };
  if (startupEnv.WARREN_LEASE_TTL_MS !== undefined) {
    const raw = startupEnv.WARREN_LEASE_TTL_MS;
    const parsed = parseNonNegativeInt(raw);
    if (parsed.ok && parsed.value >= LEASE_TTL_MIN_MS && parsed.value <= LEASE_TTL_MAX_MS) {
      effectiveLeaseTtlMs = parsed.value;
      leaseEntry = {
        storedValue: storedLeaseTtl,
        effectiveValue: parsed.value,
        source: 'env-override',
        envVarName: 'WARREN_LEASE_TTL_MS',
        rawEnvValue: raw,
        effectiveMs: parsed.value,
      };
      overrides.push({
        setting: 'leaseTtlMs',
        envVar: 'WARREN_LEASE_TTL_MS',
        rawValue: raw,
        effectiveValue: parsed.value,
        effectiveMs: parsed.value,
      });
    } else {
      const invalidReason = parsed.ok
        ? `环境变量值 "${raw}" 超出有效范围 [${LEASE_TTL_MIN_MS}, ${LEASE_TTL_MAX_MS}]ms，已回退至已保存设置`
        : parsed.reason;
      leaseEntry = {
        storedValue: storedLeaseTtl,
        effectiveValue: storedLeaseTtl,
        source: baseSource(storedLeaseTtl, defaultLeaseTtlMs),
        envVarName: 'WARREN_LEASE_TTL_MS',
        rawEnvValue: raw,
        isInvalid: true,
        invalidReason,
        effectiveMs: storedLeaseTtl,
      };
      overrides.push({
        setting: 'leaseTtlMs',
        envVar: 'WARREN_LEASE_TTL_MS',
        rawValue: raw,
        effectiveValue: storedLeaseTtl,
        isInvalid: true,
        invalidReason,
        effectiveMs: storedLeaseTtl,
      });
    }
  }

  const effective: AppSettings = {
    ...resolvedStored,
    maxRunning: effectiveMaxRunning,
    idleHibernateMinutes: effectiveIdleMinutes,
    leaseTtlMs: effectiveLeaseTtlMs,
    ...(resolvedStored.pinnedEnvIds ? { pinnedEnvIds: [...resolvedStored.pinnedEnvIds] } : {}),
  };

  return {
    stored: resolvedStored,
    effective,
    effectiveIdleMs,
    effectiveMaxRunning,
    effectiveLeaseTtlMs,
    entries: {
      maxRunning: maxRunningEntry,
      idleHibernateMinutes: idleMinutesEntry,
      idleMs: idleMsEntry,
      leaseTtlMs: leaseEntry,
    },
    overrides,
  };
}

function sameJsonValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  const aObj = a as Record<string, unknown>;
  const bObj = b as Record<string, unknown>;
  const aKeys = Object.keys(aObj).sort();
  const bKeys = Object.keys(bObj).sort();
  if (aKeys.length !== bKeys.length) return false;
  for (let i = 0; i < aKeys.length; i += 1) {
    if (aKeys[i] !== bKeys[i]) return false;
    if (!sameJsonValue(aObj[aKeys[i]], bObj[bKeys[i]])) return false;
  }
  return true;
}

function sameStringSet(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  const setA = new Set(a ?? []);
  const setB = new Set(b ?? []);
  if (setA.size !== setB.size) return false;
  for (const item of setA) {
    if (!setB.has(item)) return false;
  }
  return true;
}

/** 计算两次有效设置快照的精确副作用差异，避免改外观误触发调度/租约重配。 */
export function diffEffectiveSettings(
  prev: ResolvedEffectiveSettings,
  next: ResolvedEffectiveSettings,
): EffectiveSettingsDiff {
  return {
    maxRunningChanged: prev.effectiveMaxRunning !== next.effectiveMaxRunning,
    idleMsChanged: prev.effectiveIdleMs !== next.effectiveIdleMs,
    leaseTtlMsChanged: prev.effectiveLeaseTtlMs !== next.effectiveLeaseTtlMs,
    memorySoftLimitChanged: (prev.effective.memorySoftLimitMb ?? 0) !== (next.effective.memorySoftLimitMb ?? 0),
    updateIntervalChanged: prev.effective.updateInterval !== next.effective.updateInterval,
    themeOrSkinChanged:
      prev.effective.theme !== next.effective.theme ||
      prev.effective.skin !== next.effective.skin ||
      !sameJsonValue(prev.effective.skinOverrides ?? {}, next.effective.skinOverrides ?? {}) ||
      prev.effective.compactTopbar !== next.effective.compactTopbar ||
      prev.effective.pageBorderRadius !== next.effective.pageBorderRadius,
    approvalChanged:
      prev.effective.controlPolicy !== next.effective.controlPolicy ||
      prev.effective.pluginPolicy !== next.effective.pluginPolicy ||
      prev.effective.accessMode !== next.effective.accessMode ||
      !sameJsonValue(prev.effective.fullAccessOptions ?? {}, next.effective.fullAccessOptions ?? {}),
    pinnedChanged: !sameStringSet(prev.effective.pinnedEnvIds, next.effective.pinnedEnvIds),
  };
}
