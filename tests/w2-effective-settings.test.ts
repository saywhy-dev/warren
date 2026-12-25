import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_APP_SETTINGS } from '../src/main/domain/settings-defaults.ts';
import {
  captureStartupEnvSnapshot,
  diffEffectiveSettings,
  resolveEffectiveSettings,
} from '../src/main/domain/effective-settings.ts';
import type { AppSettings } from '../src/shared/types/settings.ts';

function makeStored(overrides: Partial<AppSettings> = {}): AppSettings {
  return {
    ...DEFAULT_APP_SETTINGS,
    ...overrides,
  };
}

test('captureStartupEnvSnapshot 冻结启动快照且隔离后续环境修改', () => {
  const env: NodeJS.ProcessEnv = {
    WARREN_MAX_RUNNING: '2',
    WARREN_IDLE_MS: '45000',
  };
  const snap = captureStartupEnvSnapshot(env);
  assert.equal(Object.isFrozen(snap), true);

  env.WARREN_MAX_RUNNING = '9';
  env.WARREN_LEASE_TTL_MS = '90000';

  const resolved = resolveEffectiveSettings(makeStored({ maxRunning: 8 }), snap);
  assert.equal(resolved.effectiveMaxRunning, 2);
  assert.equal(resolved.effectiveIdleMs, 45_000);
  assert.equal(resolved.entries.leaseTtlMs.envVarName, undefined);
});

test('无环境变量覆盖时保留存储值与来源区分', () => {
  const stored = makeStored({ maxRunning: 12, idleHibernateMinutes: 10, leaseTtlMs: 90_000 });
  const resolved = resolveEffectiveSettings(stored, {});

  assert.equal(resolved.effectiveMaxRunning, 12);
  assert.equal(resolved.effective.maxRunning, 12);
  assert.equal(resolved.entries.maxRunning.source, 'stored');

  assert.equal(resolved.effectiveIdleMs, 600_000);
  assert.equal(resolved.entries.idleHibernateMinutes.source, 'default');
  assert.equal(resolved.entries.idleMs.source, 'default');

  assert.equal(resolved.effectiveLeaseTtlMs, 90_000);
  assert.equal(resolved.entries.leaseTtlMs.source, 'stored');
  assert.deepEqual(resolved.overrides, []);
});

test('WARREN_MAX_RUNNING 支持 0（关闭上限）及大于 32 的正整数而不被二次裁切', () => {
  const stored = makeStored({ maxRunning: 8 });

  const zero = resolveEffectiveSettings(stored, { WARREN_MAX_RUNNING: '0' });
  assert.equal(zero.effectiveMaxRunning, 0);
  assert.equal(zero.effective.maxRunning, 0);
  assert.equal(zero.entries.maxRunning.source, 'env-override');
  assert.equal(zero.entries.maxRunning.isInvalid, undefined);
  assert.equal(zero.overrides[0]?.effectiveValue, 0);

  const large = resolveEffectiveSettings(stored, { WARREN_MAX_RUNNING: '64' });
  assert.equal(large.effectiveMaxRunning, 64);
  assert.equal(large.effective.maxRunning, 64);
  assert.equal(large.stored.maxRunning, 8);
  assert.equal(large.overrides[0]?.effectiveValue, 64);

  const trimmed = resolveEffectiveSettings(stored, { WARREN_MAX_RUNNING: ' 16 ' });
  assert.equal(trimmed.effectiveMaxRunning, 16);
});

test('非法/空串/空白/负数环境变量标注 isInvalid 并安全回退到存储值', () => {
  const stored = makeStored({ maxRunning: 12, idleHibernateMinutes: 15, leaseTtlMs: 90_000 });

  for (const raw of ['', '   ', '-1', 'abc', '2.5', 'NaN', 'Infinity', '1e2']) {
    const res = resolveEffectiveSettings(stored, { WARREN_MAX_RUNNING: raw });
    assert.equal(res.effectiveMaxRunning, 12, `raw=${JSON.stringify(raw)} 不得误转为 0 或默认值`);
    assert.equal(res.effective.maxRunning, 12);
    assert.equal(res.entries.maxRunning.isInvalid, true);
    assert.ok(res.entries.maxRunning.invalidReason && res.entries.maxRunning.invalidReason.length > 0);
    assert.equal(res.overrides[0]?.isInvalid, true);
    assert.equal(res.overrides[0]?.rawValue, raw);
    assert.equal(res.overrides[0]?.effectiveValue, 12);
    assert.ok(res.overrides[0]?.invalidReason);
  }

  for (const raw of ['', '   ', '-50', 'not-a-num', '12.3']) {
    const res = resolveEffectiveSettings(stored, { WARREN_IDLE_MS: raw });
    assert.equal(res.effectiveIdleMs, 15 * 60_000, `raw=${JSON.stringify(raw)} 应回退至存储毫秒值`);
    assert.equal(res.effective.idleHibernateMinutes, 15);
    assert.equal(res.entries.idleMs.isInvalid, true);
    assert.equal(res.overrides[0]?.isInvalid, true);
    assert.equal(res.overrides[0]?.effectiveMs, 15 * 60_000);
  }

  for (const raw of ['', '   ', '-1', 'abc', '29999', '600001', '900000']) {
    const res = resolveEffectiveSettings(stored, { WARREN_LEASE_TTL_MS: raw });
    assert.equal(res.effectiveLeaseTtlMs, 90_000, `raw=${JSON.stringify(raw)} 越界或非法必须回退到存储值`);
    assert.equal(res.effective.leaseTtlMs, 90_000);
    assert.equal(res.entries.leaseTtlMs.isInvalid, true);
    assert.equal(res.overrides[0]?.isInvalid, true);
    assert.equal(res.overrides[0]?.effectiveValue, 90_000);
  }
});

test('WARREN_IDLE_MS 保留非整分钟毫秒精度与 0 关闭语义', () => {
  const stored = makeStored({ idleHibernateMinutes: 10 });

  const subMin = resolveEffectiveSettings(stored, { WARREN_IDLE_MS: '45000' });
  assert.equal(subMin.effectiveIdleMs, 45_000);
  assert.equal(subMin.entries.idleMs.effectiveValue, 45_000);
  assert.equal(subMin.entries.idleMs.effectiveMs, 45_000);
  assert.equal(subMin.overrides[0]?.effectiveMs, 45_000);
  assert.equal(subMin.overrides[0]?.effectiveValue, 1);

  const fifteenSec = resolveEffectiveSettings(stored, { WARREN_IDLE_MS: '15000' });
  assert.equal(fifteenSec.effectiveIdleMs, 15_000);
  assert.equal(fifteenSec.effective.idleHibernateMinutes, 1, '正亚半分钟覆盖不应误显为 0（关闭）');
  assert.equal(fifteenSec.overrides[0]?.effectiveMs, 15_000);

  const off = resolveEffectiveSettings(stored, { WARREN_IDLE_MS: '0' });
  assert.equal(off.effectiveIdleMs, 0);
  assert.equal(off.effective.idleHibernateMinutes, 0);
  assert.equal(off.overrides[0]?.effectiveMs, 0);
});

test('WARREN_LEASE_TTL_MS 边界值 30000 与 600000 合法生效', () => {
  const stored = makeStored({ leaseTtlMs: 60_000 });
  assert.equal(resolveEffectiveSettings(stored, { WARREN_LEASE_TTL_MS: '30000' }).effectiveLeaseTtlMs, 30_000);
  assert.equal(resolveEffectiveSettings(stored, { WARREN_LEASE_TTL_MS: '600000' }).effectiveLeaseTtlMs, 600_000);
});

test('diffEffectiveSettings 仅改主题/皮肤时不触碰调度与租约，且覆盖生效时存储变更不产生假差异', () => {
  const env = captureStartupEnvSnapshot({ WARREN_MAX_RUNNING: '2', WARREN_IDLE_MS: '45000' });
  const base = resolveEffectiveSettings(
    makeStored({
      maxRunning: 8,
      theme: 'dark',
      skin: 'neutral',
      skinOverrides: { dark: { accent: '#112233', border: '#445566' } },
      pinnedEnvIds: ['a', 'b'],
    }),
    env,
  );

  const themeOnly = resolveEffectiveSettings(
    makeStored({
      maxRunning: 4, // 被 WARREN_MAX_RUNNING=2 接管，有效值不变
      theme: 'light',
      skin: 'neutral',
      skinOverrides: { dark: { border: '#445566', accent: '#112233' } },
      pinnedEnvIds: ['b', 'a'], // 顺序变化不算集合变更
    }),
    env,
  );

  const diff = diffEffectiveSettings(base, themeOnly);
  assert.deepEqual(diff, {
    maxRunningChanged: false,
    idleMsChanged: false,
    leaseTtlMsChanged: false,
    memorySoftLimitChanged: false,
    updateIntervalChanged: false,
    themeOrSkinChanged: true,
    approvalChanged: false,
    pinnedChanged: false,
  });

  const sameSkinDifferentKeyOrder = resolveEffectiveSettings(
    makeStored({
      maxRunning: 8,
      theme: 'dark',
      skin: 'neutral',
      skinOverrides: { dark: { border: '#445566', accent: '#112233' } },
      pinnedEnvIds: ['a', 'b'],
    }),
    env,
  );
  assert.equal(diffEffectiveSettings(base, sameSkinDifferentKeyOrder).themeOrSkinChanged, false);

  const idleChanged = diffEffectiveSettings(
    base,
    resolveEffectiveSettings(makeStored({ maxRunning: 8, pinnedEnvIds: ['a', 'b'] }), {
      WARREN_MAX_RUNNING: '2',
      WARREN_IDLE_MS: '46000',
    }),
  );
  assert.equal(idleChanged.idleMsChanged, true);
  assert.equal(idleChanged.maxRunningChanged, false);

  const multiChanged = diffEffectiveSettings(
    base,
    resolveEffectiveSettings(
      makeStored({
        maxRunning: 8,
        skinOverrides: { dark: { accent: '#112233', border: '#445566' } },
        memorySoftLimitMb: 4096,
        updateInterval: '6h',
        controlPolicy: 'auto',
        pinnedEnvIds: ['a', 'c'],
      }),
      { WARREN_MAX_RUNNING: '3', WARREN_IDLE_MS: '45000', WARREN_LEASE_TTL_MS: '120000' },
    ),
  );
  assert.deepEqual(multiChanged, {
    maxRunningChanged: true,
    idleMsChanged: false,
    leaseTtlMsChanged: true,
    memorySoftLimitChanged: true,
    updateIntervalChanged: true,
    themeOrSkinChanged: false,
    approvalChanged: true,
    pinnedChanged: true,
  });
});
