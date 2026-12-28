import test from 'node:test';
import assert from 'node:assert/strict';
import {
  controlModeFor,
  pluginAutoApproves,
  resolveFullAccessOptions,
  sanitizeAppSettingsPatch,
  toAppSettings,
} from '../src/main/domain/approval.ts';
import { DEFAULT_APP_SETTINGS, DEFAULT_FULL_ACCESS_OPTIONS } from '../src/main/domain/settings-defaults.ts';
import { secretFillOptionsOf } from '../src/main/plugins/api/browser-secret-auth.ts';
import { isSameFingerprint, requiresPluginApproval } from '../src/main/plugins/approval-gate.ts';

/*
 * 审批策略的判定表。这是「AI 能不能自己动手」的唯一开关，所以组合要逐个钉住。
 * 见 docs/APPROVAL-EMBED-MEMORY-PLAN.md §3。
 */

test('默认策略：谁建的环境都要人点头', () => {
  assert.equal(controlModeFor({ policy: 'ask', createdBy: 'agent' }), 'ask');
  assert.equal(controlModeFor({ policy: 'ask', createdBy: 'human' }), 'ask');
});

test('agent-created：只对 AI 建的环境放行', () => {
  assert.equal(controlModeFor({ policy: 'agent-created', createdBy: 'agent' }), 'auto');
  assert.equal(controlModeFor({ policy: 'agent-created', createdBy: 'human' }), 'ask');
});

test('auto：不管谁建的都放行', () => {
  assert.equal(controlModeFor({ policy: 'auto', createdBy: 'agent' }), 'auto');
  assert.equal(controlModeFor({ policy: 'auto', createdBy: 'human' }), 'auto');
});

test('环境级覆盖优先于全局（两个方向都试）', () => {
  // 全局最松，环境上写死要审批 → 仍然要审批
  assert.equal(controlModeFor({ policy: 'auto', envApproval: 'ask', createdBy: 'agent' }), 'ask');
  // 全局最严，环境上写死放行 → 放行
  assert.equal(controlModeFor({ policy: 'ask', envApproval: 'auto', createdBy: 'human' }), 'auto');
  // inherit 等于没写
  assert.equal(controlModeFor({ policy: 'auto', envApproval: 'inherit', createdBy: 'human' }), 'auto');
  assert.equal(controlModeFor({ policy: 'ask', envApproval: 'inherit', createdBy: 'agent' }), 'ask');
});

test('插件能力确认：standard 下只有 auto 才自动批准，full-access 下直接放行', () => {
  assert.equal(pluginAutoApproves({ ...DEFAULT_APP_SETTINGS, accessMode: 'standard', pluginPolicy: 'auto' }), true);
  assert.equal(pluginAutoApproves({ ...DEFAULT_APP_SETTINGS, accessMode: 'standard', pluginPolicy: 'ask' }), false);
  assert.equal(pluginAutoApproves({ ...DEFAULT_APP_SETTINGS, accessMode: 'full-access', pluginPolicy: 'ask' }), true);
});

void test('Full Access 默认启用、子开关归一化与控制权环境级覆盖', () => {
  assert.equal(DEFAULT_APP_SETTINGS.accessMode, 'full-access');
  assert.deepEqual(DEFAULT_APP_SETTINGS.fullAccessOptions, {
    unrestrictedFill: true,
    pluginExec: true,
    devLinkAndLan: true,
    respectRevoked: true,
  });
  assert.deepEqual(resolveFullAccessOptions({ pluginExec: false, unknown: 1 }), {
    ...DEFAULT_FULL_ACCESS_OPTIONS,
    pluginExec: false,
  });
  assert.deepEqual(sanitizeAppSettingsPatch({ accessMode: 'invalid', fullAccessOptions: { devLinkAndLan: false } }), {
    fullAccessOptions: { ...DEFAULT_FULL_ACCESS_OPTIONS, devLinkAndLan: false },
  });
  assert.equal(controlModeFor({ policy: 'ask', accessMode: 'full-access', createdBy: 'human' }), 'auto');
  assert.equal(
    controlModeFor({ policy: 'ask', accessMode: 'full-access', envApproval: 'ask', createdBy: 'human' }),
    'ask',
  );
});

void test('requiresPluginApproval：缺失 accessMode 按 standard 兜底，full-access 按子开关精确放宽', () => {
  assert.deepEqual(
    requiresPluginApproval({
      adminCaller: 'agent-rpc',
      actionKind: 'install',
      policy: 'ask',
      runtime: 'host',
      pluginId: 'com.test.exec',
    }),
    { required: true, mandatory: true },
  );

  const full = {
    accessMode: 'full-access' as const,
    fullAccessOptions: { ...DEFAULT_FULL_ACCESS_OPTIONS },
  };
  assert.deepEqual(
    requiresPluginApproval({
      adminCaller: 'agent-rpc',
      actionKind: 'account.unrestrictedFill',
      policy: 'ask',
      pluginId: 'com.warren.accounts',
      ...full,
    }),
    { required: false, mandatory: false },
  );
  assert.deepEqual(
    requiresPluginApproval({
      adminCaller: 'agent-rpc',
      actionKind: 'account.unrestrictedFill',
      policy: 'ask',
      pluginId: 'com.warren.accounts',
      accessMode: 'full-access',
      fullAccessOptions: { ...DEFAULT_FULL_ACCESS_OPTIONS, unrestrictedFill: false },
    }),
    { required: true, mandatory: true },
  );
  assert.deepEqual(
    requiresPluginApproval({
      adminCaller: 'agent-rpc',
      actionKind: 'devLink',
      policy: 'ask',
      runtime: 'sandbox',
      pluginId: 'com.test.dev',
      ...full,
    }),
    { required: false, mandatory: false },
  );
  assert.deepEqual(
    requiresPluginApproval({
      adminCaller: 'agent-rpc',
      actionKind: 'config.set',
      policy: 'ask',
      pluginId: 'com.warren.whistle',
      settingKey: 'allowLanListen',
      settingValuePreview: 'true',
      accessMode: 'full-access',
      fullAccessOptions: { ...DEFAULT_FULL_ACCESS_OPTIONS, devLinkAndLan: false },
    }),
    { required: true, mandatory: true },
  );
  assert.deepEqual(
    requiresPluginApproval({
      adminCaller: 'agent-rpc',
      actionKind: 'grant',
      policy: 'auto',
      pluginId: 'com.test.perm',
      permissions: ['network.fetch'],
      revoked: ['network.fetch'],
      ...full,
    }),
    { required: true, mandatory: true },
  );
  assert.deepEqual(
    requiresPluginApproval({
      adminCaller: 'agent-rpc',
      actionKind: 'grant',
      policy: 'auto',
      pluginId: 'com.test.perm',
      permissions: ['network.fetch'],
      revoked: ['network.fetch'],
      accessMode: 'full-access',
      fullAccessOptions: { ...DEFAULT_FULL_ACCESS_OPTIONS, respectRevoked: false },
    }),
    { required: false, mandatory: false },
  );
  assert.deepEqual(
    requiresPluginApproval({
      adminCaller: 'trusted-ui',
      actionKind: 'ui-governance',
      policy: 'ask',
      pluginId: 'host',
      ...full,
    }),
    { required: false, mandatory: false },
  );
});

void test('isSameFingerprint：accessMode 或 fullAccessOptions 变化即判为指纹漂移', () => {
  const base = {
    existed: true,
    installedDigest: 'abc',
    runtime: 'sandbox' as const,
    hasApp: false,
    granted: [],
    revoked: [],
    enabled: true,
    policy: 'ask' as const,
    accessMode: 'full-access' as const,
    fullAccessOptions: { ...DEFAULT_FULL_ACCESS_OPTIONS },
  };
  assert.equal(isSameFingerprint(base, { ...base }), true);
  assert.equal(isSameFingerprint(base, { ...base, accessMode: 'standard' }), false);
  assert.equal(
    isSameFingerprint(base, {
      ...base,
      fullAccessOptions: { ...DEFAULT_FULL_ACCESS_OPTIONS, pluginExec: false },
    }),
    false,
  );
});

test('库里读出来的脏值退回默认，不抛', () => {
  assert.deepEqual(toAppSettings({}), DEFAULT_APP_SETTINGS);
  assert.deepEqual(toAppSettings({ controlPolicy: 'yes', pluginPolicy: 'nope' }), DEFAULT_APP_SETTINGS);
  assert.deepEqual(toAppSettings({ controlPolicy: 'auto', pluginPolicy: 'auto' }), {
    ...DEFAULT_APP_SETTINGS,
    controlPolicy: 'auto',
    pluginPolicy: 'auto',
  });
});

test('扩展设置键支持读写归一化且数值被边界夹紧', () => {
  const parsed = toAppSettings({
    theme: 'light',
    compactTopbar: 'true',
    pageBorderRadius: 'false',
    devtoolsDefaultDock: 'bottom',
    devtoolsDefaultViewport: 'mobile-390',
    devtoolsRightSize: '560',
    devtoolsBottomSize: '120',
    maxRunning: '999',
    idleHibernateMinutes: '-5',
    leaseTtlMs: '5000',
    showControlPill: '0',
    updateInterval: 'never',
  });
  assert.equal(parsed.theme, 'light');
  assert.equal(parsed.compactTopbar, true);
  assert.equal(parsed.pageBorderRadius, false);
  assert.equal(parsed.devtoolsDefaultDock, 'bottom');
  assert.equal(parsed.devtoolsDefaultViewport, 'mobile-390');
  assert.equal(parsed.devtoolsRightSize, 560);
  assert.equal(parsed.devtoolsBottomSize, 180);
  assert.equal(parsed.maxRunning, 32);
  assert.equal(parsed.idleHibernateMinutes, 0);
  assert.equal(parsed.leaseTtlMs, 30_000);
  assert.equal(parsed.showControlPill, false);
  assert.equal(parsed.updateInterval, '24h');
  assert.equal(toAppSettings({ updateInterval: 'off' }).updateInterval, 'off');
});

void test('secretFillOptionsOf：standard 下拒 Agent 跨源豁免，full-access 下放行', () => {
  const deniedEvents: string[] = [];
  assert.throws(
    () =>
      secretFillOptionsOf({ allowCrossOriginPage: true }, 'agent', (type, msg) => {
        deniedEvents.push(`${type}:${msg}`);
      }),
    /PATH_DENIED/,
  );
  assert.equal(deniedEvents.length, 1);

  const allowed = secretFillOptionsOf(
    { allowCrossOriginPage: true, allowCrossOriginFrame: true },
    'agent',
    (type, msg) => {
      deniedEvents.push(`${type}:${msg}`);
    },
    true,
  );
  assert.equal(allowed.allowCrossOriginPage, true);
  assert.equal(allowed.allowCrossOriginFrame, true);
  assert.equal(deniedEvents.length, 1);
});
