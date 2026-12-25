import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Session } from 'electron';
import { closeDatabases } from '../src/main/db.ts';
import { activeSettingsEnvOverrides, sanitizeAppSettingsPatch } from '../src/main/domain/approval.ts';
import {
  acquireLease,
  assertEnvironmentId,
  canMutate,
  createEnvironmentConfig,
  diagnoseLease,
  ENVIRONMENT_NAME_MAX,
  isEnvironmentId,
  leaseDenialError,
  pickDormant,
  pickEvictions,
  renewLease,
  releaseLease,
  safeEnvKey,
  toEnvironment,
} from '../src/main/domain/environment.ts';
import { EnvLifecycle } from '../src/main/env/lifecycle.ts';
import { environmentCapabilities } from '../src/main/plugins/api/environment.ts';
import { dispatchRpc } from '../src/main/rpc/registry.ts';
import { Store } from '../src/main/store.ts';
import {
  GROUP_NAME_MAX,
  redactProxyUrl,
  URL_HISTORY_LIMIT,
  validateEnvironmentName,
  validateProxyUrl,
} from '../src/shared/validation.ts';

test('environment starts stopped and unowned', () => {
  const config = createEnvironmentConfig({
    id: 'alpha',
    storagePath: '/tmp/alpha',
    now: '2026-01-01T00:00:00.000Z',
  });
  const environment = toEnvironment(config);
  assert.equal(environment.status, 'stopped');
  assert.equal(environment.owner, 'none');
});

test('environment lease allows only its owner to mutate', () => {
  const config = createEnvironmentConfig({ id: 'alpha', storagePath: '/tmp/alpha' });
  const environment = acquireLease(toEnvironment(config), 'agent', 'lease-1', 10_000, 1000);
  assert.equal(canMutate(environment, 'agent', 'lease-1'), true);
  assert.equal(canMutate(environment, 'human', 'lease-1'), false);
  assert.throws(() => acquireLease(environment, 'human', 'lease-2', 10_000, 1001), /ENV_BUSY/);
});

test('expired lease can be replaced and old lease cannot release it', () => {
  const config = createEnvironmentConfig({ id: 'alpha', storagePath: '/tmp/alpha' });
  const first = acquireLease(toEnvironment(config), 'agent', 'lease-1', 10, 1000);
  const second = acquireLease(first, 'human', 'lease-2', 10_000, 1011);
  assert.equal(second.owner, 'human');
  assert.throws(() => releaseLease(second, 'lease-1', 1012), /CONTROL_REVOKED/);
  assert.equal(releaseLease(second, 'lease-2', 1012).owner, 'none');
});

test('环境名超过 40 字直接报 BAD_REQUEST，不再静默截断', () => {
  const exact = 'x'.repeat(ENVIRONMENT_NAME_MAX);
  const ok = createEnvironmentConfig({ id: 'a', name: `  ${exact}  `, storagePath: '/tmp/a' });
  assert.equal(ok.name, exact);

  const tooLong = 'x'.repeat(ENVIRONMENT_NAME_MAX + 1);
  assert.throws(
    () => createEnvironmentConfig({ id: 'a', name: tooLong, storagePath: '/tmp/a' }),
    (error: Error & { code?: string }) => error.code === 'BAD_REQUEST' && /不能超过 40/.test(error.message),
  );
  assert.throws(
    () => validateEnvironmentName(tooLong),
    (error: Error & { code?: string }) => error.code === 'BAD_REQUEST' && /不能超过 40/.test(error.message),
  );
});

test('空环境名在 fallbackToId 时回退到 id，编辑态（无 fallbackToId）报错', () => {
  const config = createEnvironmentConfig({ id: 'alpha', name: '   ', storagePath: '/tmp/alpha' });
  assert.equal(config.name, 'alpha');
  assert.equal(validateEnvironmentName(undefined, { fallbackToId: true, id: 'beta' }), 'beta');
  assert.throws(
    () => validateEnvironmentName('   '),
    (error: Error & { code?: string }) => error.code === 'BAD_REQUEST' && /不能为空/.test(error.message),
  );
});

test('validateProxyUrl：白名单协议、默认端口 :80/:443、socks5h 报错与直连归一化', () => {
  assert.equal(GROUP_NAME_MAX, 40);
  assert.equal(URL_HISTORY_LIMIT, 5000);
  assert.equal(redactProxyUrl('http://alice:pw@proxy.test:8080'), 'proxy.test:8080');

  // 清空 / 直连归一化
  for (const empty of [undefined, null, '', '   ', 'none', 'NONE']) {
    assert.equal(validateProxyUrl(empty), null);
  }

  // 合法协议与端口（含 :80 / :443 被 new URL() 置空端口的合法代理）
  assert.equal(validateProxyUrl('http://127.0.0.1:8899'), 'http://127.0.0.1:8899');
  assert.equal(validateProxyUrl('HTTP://127.0.0.1:8899/'), 'http://127.0.0.1:8899');
  assert.equal(validateProxyUrl('http://proxy.corp:80'), 'http://proxy.corp:80');
  assert.equal(validateProxyUrl('https://proxy.corp:443'), 'https://proxy.corp:443');
  assert.equal(validateProxyUrl('http://proxy.corp'), 'http://proxy.corp');
  assert.equal(validateProxyUrl('https://proxy.corp'), 'https://proxy.corp');
  assert.equal(validateProxyUrl('http://user:pass@proxy.corp:8080'), 'http://user:pass@proxy.corp:8080');
  assert.equal(validateProxyUrl('http://[::1]:8899'), 'http://[::1]:8899');
  assert.equal(validateProxyUrl('socks4://127.0.0.1:1080'), 'socks4://127.0.0.1:1080');
  assert.equal(validateProxyUrl('socks5://127.0.0.1:1080'), 'socks5://127.0.0.1:1080');
  assert.equal(validateProxyUrl('socks5://user:pass@127.0.0.1:1080'), 'socks5://user:pass@127.0.0.1:1080');

  // socks5h 显式中文报错
  assert.throws(
    () => validateProxyUrl('socks5h://127.0.0.1:1080'),
    (error: Error & { code?: string }) =>
      error.code === 'BAD_REQUEST' && error.message.includes('Chromium 不支持 socks5h://'),
  );

  // 无协议缩写提示补全 http://
  for (const bare of ['127.0.0.1:8899', 'localhost:7890', 'proxy.corp:8080']) {
    assert.throws(
      () => validateProxyUrl(bare),
      (error: Error & { code?: string }) => error.code === 'BAD_REQUEST' && error.message.includes('http://'),
      `${bare} 应提示补全 http://`,
    );
  }

  // 非白名单协议、非法端口、socks 缺端口、注入字符与路径均报错
  for (const invalid of [
    'ftp://127.0.0.1:21',
    'http://127.0.0.1:0',
    'http://127.0.0.1:65536',
    'socks4://127.0.0.1',
    'socks5://127.0.0.1',
    'socks5://127.0.0.1:0',
    'http://127.0.0.1:8899/path',
    'http://foo;bar:8899',
    'http://127.0.0.1:8899?k=v',
    'http://127.0.0.1:8899\nhttps://evil:1',
  ]) {
    assert.throws(
      () => validateProxyUrl(invalid),
      (error: Error & { code?: string }) => error.code === 'BAD_REQUEST',
      `${invalid} 必须被拒绝`,
    );
  }
});

test('Store / EnvLifecycle：写路径代理与名称校验、旧库长名可读、删除环境同步清理幽灵 pinnedEnvIds', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'warren-env-val-'));
  try {
    const store = new Store(dir);
    await store.load();

    // 非法代理在 create 与 update 均被拒绝
    assert.throws(() => store.create({ id: 'bad-proxy', proxy: 'socks5h://127.0.0.1:1080' }), {
      code: 'BAD_REQUEST',
    });
    assert.throws(() => store.create({ id: 'bad-name', name: '超'.repeat(41) }), { code: 'BAD_REQUEST' });

    const created = store.create({ id: 'alpha', name: 'Alpha', proxy: 'http://127.0.0.1:8899' });
    assert.equal(created.proxy, 'http://127.0.0.1:8899');
    assert.throws(() => store.update('alpha', { proxy: '127.0.0.1:8899' }), { code: 'BAD_REQUEST' });
    assert.throws(() => store.update('alpha', { name: '超'.repeat(41) }), { code: 'BAD_REQUEST' });
    assert.throws(() => store.update('alpha', { name: '   ' }), { code: 'BAD_REQUEST' });

    // 空串 / none / null 均可清空代理回直连
    assert.equal(store.update('alpha', { proxy: '' }).proxy, undefined);
    assert.equal(store.update('alpha', { proxy: 'http://proxy.corp:80' }).proxy, 'http://proxy.corp:80');
    assert.equal(store.update('alpha', { proxy: 'none' }).proxy, undefined);
    assert.equal(store.update('alpha', { proxy: 'https://proxy.corp:443' }).proxy, 'https://proxy.corp:443');
    assert.equal(store.update('alpha', { proxy: null }).proxy, undefined);

    // 旧库中已存超长名读取时不拒载，原样展示
    const legacyLongName = '旧'.repeat(55);
    store.database.prepare('UPDATE environments SET name = ? WHERE id = ?').run(legacyLongName, 'alpha');
    assert.equal(store.get('alpha')?.name, legacyLongName);

    // 删除环境同步清理 SQLite app_settings.pinnedEnvIds 与 EnvLifecycle 内存 #pinned
    store.create({ id: 'beta', name: 'Beta' });
    store.setAppSettings({ pinnedEnvIds: ['alpha', 'beta'] });
    assert.deepEqual(store.appSettings().pinnedEnvIds, ['alpha', 'beta']);

    const lifecycle = new EnvLifecycle({
      store,
      prepareSession: async () => ({ session: {} as Session, trustedCa: undefined }),
      prepareWakeSession: () => ({ session: {} as Session, trustedCa: undefined }),
      clearStorageData: async () => {},
      dropNet: () => {},
      removeDirectory: async () => {},
      wireDownloads: () => {},
      attachSessionTelemetry: () => {},
      detachNet: () => {},
      detachTelemetry: () => {},
      isNetBusy: () => false,
      createSpaceManager: () => {
        throw new Error('unused');
      },
      newTabUrl: () => 'warren://newtab',
      decorate: (env) => env,
      selectEnv: () => {},
      clearSelectedIf: () => {},
      getSelectedId: () => undefined,
      hasLiveLease: () => false,
      clearLeaseAndShield: () => {},
      closeEnvDevTools: () => {},
      destroyAllDevTools: () => {},
      onChange: () => {},
      emitBusEvent: () => {},
      pinnedEnvIds: ['alpha', 'beta'],
      idleMs: 0,
    });

    assert.equal(lifecycle.isPinned('alpha'), true);
    await lifecycle.remove('alpha');
    assert.equal(lifecycle.isPinned('alpha'), false);
    assert.equal(lifecycle.isPinned('beta'), true);
    assert.deepEqual(store.appSettings().pinnedEnvIds, ['beta']);

    // RPC env.create / env.update 同样拒绝非法代理与超长名
    const fakeDeps = {
      manager: {
        create: (input: unknown) => input,
        update: (id: string, patch: unknown) => ({ id, patch }),
      } as never,
      store: store as never,
      plugins: {} as never,
      isPackaged: false,
      quit: () => {},
    };
    await assert.rejects(
      () => dispatchRpc(fakeDeps, 'env.create', { id: 'gamma', proxy: 'socks5h://127.0.0.1:1080' }),
      {
        code: 'BAD_REQUEST',
      },
    );
    await assert.rejects(() => dispatchRpc(fakeDeps, 'env.update', { id: 'beta', proxy: '127.0.0.1:8899' }), {
      code: 'BAD_REQUEST',
    });
    await assert.rejects(() => dispatchRpc(fakeDeps, 'env.update', { id: 'beta', name: 'x'.repeat(41) }), {
      code: 'BAD_REQUEST',
    });

    // Plugin API environment.update 同样校验代理与直连归一化
    const envUpdateSpec = environmentCapabilities['environment.update']!;
    const pluginPatches: Array<{ id: string; patch: Record<string, unknown> }> = [];
    const capCtx = {
      deps: {
        manager: {
          update: async (id: string, patch: Record<string, unknown>) => {
            pluginPatches.push({ id, patch });
            return toEnvironment(createEnvironmentConfig({ id, storagePath: `/tmp/${id}` }));
          },
        },
      },
      text: (v: unknown) => (typeof v === 'string' ? v.trim() : ''),
    } as never;
    assert.throws(() => envUpdateSpec.validate?.(capCtx, [{ id: 'beta', proxy: 'socks5h://127.0.0.1:1080' }]), {
      code: 'BAD_REQUEST',
    });
    assert.throws(() => envUpdateSpec.validate?.(capCtx, [{ id: 'beta', proxy: '127.0.0.1:8899' }]), {
      code: 'BAD_REQUEST',
    });
    await envUpdateSpec.handler(capCtx, { id: 'beta', proxy: 'none' });
    await envUpdateSpec.handler(capCtx, { id: 'beta', proxy: 'http://proxy.corp:80' });
    assert.deepEqual(pluginPatches, [
      { id: 'beta', patch: { proxy: null } },
      { id: 'beta', patch: { proxy: 'http://proxy.corp:80' } },
    ]);

    lifecycle.shutdown();
    closeDatabases();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('sanitizeAppSettingsPatch 与 activeSettingsEnvOverrides 白名单校验与环境变量元信息', () => {
  const sanitized = sanitizeAppSettingsPatch({
    updateInterval: '6h',
    autoCheckUpdates: true,
    unknownKey: 'drop-me',
    controlPolicy: 'evil',
    theme: 'light',
    maxRunning: 999,
    memorySoftLimitMb: -50,
    pinnedEnvIds: [' a ', 'b', 'a', '', 123],
    compactTopbar: 'yes',
  });
  assert.deepEqual(sanitized, {
    updateInterval: '6h',
    theme: 'light',
    maxRunning: 32,
    memorySoftLimitMb: 0,
    pinnedEnvIds: ['a', 'b'],
  });
  assert.deepEqual(sanitizeAppSettingsPatch({ updateInterval: 'invalid' }), {});
  assert.deepEqual(sanitizeAppSettingsPatch(null), {});

  const overrides = activeSettingsEnvOverrides({
    WARREN_MAX_RUNNING: '4',
    WARREN_IDLE_MS: '300000',
    WARREN_LEASE_TTL_MS: '120000',
  });
  assert.deepEqual(overrides, [
    { setting: 'maxRunning', envVar: 'WARREN_MAX_RUNNING', rawValue: '4', effectiveValue: 4 },
    {
      setting: 'idleHibernateMinutes',
      envVar: 'WARREN_IDLE_MS',
      rawValue: '300000',
      effectiveValue: 5,
      effectiveMs: 300_000,
    },
    {
      setting: 'leaseTtlMs',
      envVar: 'WARREN_LEASE_TTL_MS',
      rawValue: '120000',
      effectiveValue: 120_000,
      effectiveMs: 120_000,
    },
  ]);
  assert.deepEqual(activeSettingsEnvOverrides({}), []);
});

test('environment id validation rejects path traversal and keeps safe path keys', () => {
  for (const id of ['', '.', '..', 'a/b', '/abs', 'a\\b', '../x', '.hidden']) {
    assert.equal(isEnvironmentId(id), false, `${JSON.stringify(id)} 不是合法 id`);
    assert.throws(
      () => assertEnvironmentId(id),
      (error: Error & { code?: string }) => error.code === 'BAD_REQUEST',
    );
  }
  for (const id of ['alpha', 'a1', 'my.env', 'my-env']) {
    assert.equal(isEnvironmentId(id), true);
    assert.equal(safeEnvKey(id), id, '正常 id 原样使用');
  }
  const escaped = safeEnvKey('../../../../tmp/warren-escape');
  assert.equal(escaped.includes('/'), false);
  assert.equal(escaped.includes('..'), false);
  assert.match(escaped, /^[a-f0-9]{64}$/);
});

test('renewLease 只推到期时间，leaseId 和 owner 不动', () => {
  const config = createEnvironmentConfig({ id: 'alpha', storagePath: '/tmp/alpha' });
  const leased = acquireLease(toEnvironment(config), 'agent', 'lease-1', 10_000, 1000);
  const renewed = renewLease(leased, 'lease-1', 60_000, 5000);
  assert.equal(renewed.leaseId, 'lease-1', '续租不能换 leaseId，否则 CLI 手上的那个立刻作废');
  assert.equal(renewed.owner, 'agent');
  assert.equal(renewed.leaseExpiresAt, 65_000);
  assert.equal(leased.leaseExpiresAt, 11_000, '不能就地改原对象');
});

test('renewLease 拒绝别人的 leaseId 与已过期的 lease', () => {
  const config = createEnvironmentConfig({ id: 'alpha', storagePath: '/tmp/alpha' });
  const leased = acquireLease(toEnvironment(config), 'agent', 'lease-1', 10_000, 1000);
  assert.throws(() => renewLease(leased, 'lease-2', 10_000, 2000), /CONTROL_REVOKED/);
  assert.throws(() => renewLease(leased, 'lease-1', 10_000, 99_999), /ENV_NOT_LEASED/);
});

// ── lease 被拒的原因（ENV_NOT_LEASED / CONTROL_REVOKED 共用） ─────────────
// 五个 reason 都要能从「环境的 lease 状态」推出来：agent 靠它决定是重取还是等人交还。

const now = 10_000;

test('diagnoseLease：没 lease → never_leased', () => {
  const denial = diagnoseLease({
    environmentId: 'alpha',
    lease: undefined,
    providedLeaseId: undefined,
    space: 'agent',
    now,
  });
  assert.equal(denial?.reason, 'never_leased');
  assert.equal(denial?.code, 'ENV_NOT_LEASED', '错误码保持不变');
  assert.match(denial!.message, /warren env acquire alpha/, '消息里要带下一步命令');
});

test('diagnoseLease：到期 → expired，带 expiredAt', () => {
  const denial = diagnoseLease({
    environmentId: 'alpha',
    lease: { leaseId: 'lease-1', owner: 'agent', space: 'agent', expiresAt: 9_000 },
    providedLeaseId: 'lease-1',
    space: 'agent',
    now,
  });
  assert.equal(denial?.reason, 'expired');
  assert.equal(denial?.code, 'ENV_NOT_LEASED');
  assert.equal(denial?.expiredAt, 9_000);
  assert.match(denial!.message, /过期/);
});

test('diagnoseLease：leaseId 对不上且 owner 还是 agent → superseded', () => {
  const denial = diagnoseLease({
    environmentId: 'alpha',
    lease: { leaseId: 'lease-2', owner: 'agent', space: 'agent', expiresAt: 99_000 },
    providedLeaseId: 'lease-1',
    space: 'agent',
    now,
  });
  assert.equal(denial?.reason, 'superseded');
  assert.equal(denial?.code, 'CONTROL_REVOKED');
});

test('diagnoseLease：leaseId 对不上且 owner 是人 → user_takeover', () => {
  const denial = diagnoseLease({
    environmentId: 'alpha',
    lease: { leaseId: 'lease-2', owner: 'human', space: 'agent', expiresAt: 99_000 },
    providedLeaseId: 'lease-1',
    space: 'agent',
    now,
  });
  assert.equal(denial?.reason, 'user_takeover');
  assert.equal(denial?.code, 'CONTROL_REVOKED');
  assert.match(denial!.message, /人工接管/);
});

test('diagnoseLease：lease 属于别的 space → wrong_space', () => {
  const denial = diagnoseLease({
    environmentId: 'alpha',
    lease: { leaseId: 'lease-1', owner: 'agent', space: 'person', expiresAt: 99_000 },
    providedLeaseId: 'lease-1',
    space: 'agent',
    now,
  });
  assert.equal(denial?.reason, 'wrong_space');
  assert.equal(denial?.code, 'CONTROL_REVOKED');
});

test('diagnoseLease：一切正常时返回 undefined', () => {
  assert.equal(
    diagnoseLease({
      environmentId: 'alpha',
      lease: { leaseId: 'lease-1', owner: 'agent', space: 'agent', expiresAt: 99_000 },
      providedLeaseId: 'lease-1',
      space: 'agent',
      now,
    }),
    undefined,
  );
});

test('leaseDenialError 把 reason / expiredAt 挂到 Error 上（RPC 才能转发）', () => {
  const error = leaseDenialError({
    code: 'ENV_NOT_LEASED',
    reason: 'expired',
    expiredAt: 9_000,
    message: 'lease 已过期',
  });
  assert.equal(error.code, 'ENV_NOT_LEASED');
  assert.equal(error.reason, 'expired');
  assert.equal(error.expiredAt, 9_000);
  assert.equal(error.message, 'lease 已过期');
  const plain = leaseDenialError({ code: 'CONTROL_REVOKED', reason: 'superseded', message: 'x' });
  assert.equal('expiredAt' in plain, false, '没有过期时间就不带这个字段');
});

test('releaseLease / renewLease 的错误带得上 reason', () => {
  const config = createEnvironmentConfig({ id: 'alpha', storagePath: '/tmp/alpha' });
  const takenByHuman = acquireLease(toEnvironment(config), 'human', 'lease-2', 10_000, 1000);
  assert.throws(
    () => releaseLease(takenByHuman, 'lease-1', 1001),
    (error: Error & { reason?: string }) => error.reason === 'user_takeover',
  );
  const leased = acquireLease(toEnvironment(config), 'agent', 'lease-1', 10_000, 1000);
  assert.throws(
    () => renewLease(leased, 'lease-1', 10_000, 99_999),
    (error: Error & { reason?: string; expiredAt?: number }) =>
      error.reason === 'expired' && error.expiredAt === 11_000,
  );
});

const running = (id: string, lastActiveAt: number, over: Partial<{ selected: boolean; leased: boolean }> = {}) => ({
  id,
  lastActiveAt,
  selected: false,
  leased: false,
  ...over,
});

test('pickEvictions：没超上限就一个都不回收', () => {
  const others = [running('a', 1), running('b', 2)];
  assert.deepEqual(pickEvictions(others, 8), [], '上限 8，现在只有 2 个在跑');
  assert.deepEqual(pickEvictions(others, 3), [], '再加一个正好 3，不超');
});

test('pickEvictions：超了就回收最久没用过的', () => {
  const others = [running('new', 300), running('old', 100), running('mid', 200)];
  // 上限 2，再加一个就是 4 个 → 要回收 2 个
  assert.deepEqual(pickEvictions(others, 2), ['old', 'mid']);
  assert.deepEqual(pickEvictions(others, 3), ['old']);
});

test('pickEvictions 绝不碰选中的和持着租约的', () => {
  const others = [
    running('selected', 1, { selected: true }),
    running('leased', 2, { leased: true }),
    running('free', 3),
  ];
  // 要回收 2 个，但只有 1 个可回收 → 宁可超限，也不动正在用的
  assert.deepEqual(pickEvictions(others, 2), ['free']);
});

test('pickEvictions：limit 0 表示不限', () => {
  assert.deepEqual(pickEvictions([running('a', 1), running('b', 2)], 0), []);
});

const dormant = (
  id: string,
  lastActiveAt: number,
  over: Partial<{ selected: boolean; leased: boolean; busy: boolean }> = {},
) => ({
  id,
  lastActiveAt,
  selected: false,
  leased: false,
  busy: false,
  ...over,
});

test('pickDormant：只挑闲置超过阈值的，最久没用的在前', () => {
  const now = 10_000;
  const candidates = [dormant('fresh', 9_000), dormant('old', 1_000), dormant('mid', 5_000), dormant('exact', 5_000)];
  assert.deepEqual(pickDormant(candidates, now, 5_000), ['old', 'mid', 'exact']);
});

test('pickDormant：选中的 / 持租约的 / 忙的绝不休眠', () => {
  const candidates = [
    dormant('selected', 1, { selected: true }),
    dormant('leased', 1, { leased: true }),
    dormant('loading', 1, { busy: true }),
    dormant('audible', 1, { busy: true }),
    dormant('recording', 1, { busy: true }),
    dormant('free', 1),
  ];
  assert.deepEqual(pickDormant(candidates, 10_000, 1_000), ['free']);
});

test('pickDormant：idleMs <= 0 关掉自动休眠', () => {
  const candidates = [dormant('old', 1)];
  assert.deepEqual(pickDormant(candidates, 10_000, 0), []);
  assert.deepEqual(pickDormant(candidates, 10_000, -1), []);
});
