import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SUGGESTED_ENV_ID_MAX, nextAvailableEnvironmentId, suggestEnvironmentId } from '../src/shared/env-id.ts';
import {
  ENVIRONMENT_ID_MAX,
  ENVIRONMENT_NAME_MAX,
  PROXY_URL_MAX,
  START_URL_MAX,
  isEnvironmentId,
  isSafeNavigationUrl,
  validateEnvironmentName,
  validateNavigationUrl,
  validateNewEnvironmentId,
  validateProxyUrl,
  validateStartUrl,
} from '../src/shared/validation.ts';
import { Store } from '../src/main/store.ts';
import { dispatchRpc } from '../src/main/rpc/registry.ts';
import type { DispatchDeps } from '../src/main/rpc/types.ts';

test('F11 suggestEnvironmentId：无损 ASCII 直接保留 slug，中文/纯数字/Emoji/过短/过长生成可读前缀+6位稳定短码', () => {
  // 无损纯 ASCII 保留可读 slug
  assert.equal(suggestEnvironmentId('shop-us-01'), 'shop-us-01');
  assert.equal(suggestEnvironmentId('  My Shop 02  '), 'my-shop-02');
  assert.equal(suggestEnvironmentId('store_eu_01'), 'store_eu_01');

  // 典型国内多账号命名：「北京门店01」vs「上海门店01」必须互异、确定且合法
  const bj1 = suggestEnvironmentId('北京门店01');
  const bj2 = suggestEnvironmentId('北京门店01');
  const sh1 = suggestEnvironmentId('上海门店01');
  assert.equal(bj1, bj2, '相同输入应确定性生成相同 ID');
  assert.notEqual(bj1, sh1, '北京门店01 与 上海门店01 绝不可撞车');
  assert.match(bj1, /^env-01-[a-z0-9]{6}$/);
  assert.match(sh1, /^env-01-[a-z0-9]{6}$/);
  assert.equal(isEnvironmentId(bj1), true);
  assert.equal(isEnvironmentId(sh1), true);

  // 纯中文 / Emoji / 纯数字 / 过短 ASCII / 40字长前缀
  const zhOnly = suggestEnvironmentId('财务专用');
  assert.match(zhOnly, /^env-[a-z0-9]{6}$/);
  const emojiMix = suggestEnvironmentId('主力号🔥');
  assert.match(emojiMix, /^env-[a-z0-9]{6}$/);
  const digitsShort = suggestEnvironmentId('01');
  assert.match(digitsShort, /^env-01-[a-z0-9]{6}$/);
  const digitsLong = suggestEnvironmentId('123456');
  assert.match(digitsLong, /^env-123456-[a-z0-9]{6}$/);
  const asciiShort = suggestEnvironmentId('ab');
  assert.match(asciiShort, /^ab-[a-z0-9]{6}$/);
  const empty = suggestEnvironmentId('   ');
  assert.match(empty, /^env-[a-z0-9]{6}$/);
  assert.equal(isEnvironmentId(empty), true);

  // 40 字同前缀仅尾字不同 -> 仍 <= 32 且互异
  const longA = 'prefix-shared-name-1234567890-alpha-a';
  const longB = 'prefix-shared-name-1234567890-alpha-b';
  const idLongA = suggestEnvironmentId(longA);
  const idLongB = suggestEnvironmentId(longB);
  assert.ok(idLongA.length <= SUGGESTED_ENV_ID_MAX);
  assert.ok(idLongB.length <= SUGGESTED_ENV_ID_MAX);
  assert.notEqual(idLongA, idLongB);

  // NFKC 等价性（全角 ASCII 与半角等价）
  assert.equal(suggestEnvironmentId('Ｓｈｏｐ－０１'), suggestEnvironmentId('Shop-01'));
  // Unicode NFC 与 NFD 等价
  const nfc = 'caf\u00e9-01';
  const nfd = 'cafe\u0301-01';
  assert.equal(suggestEnvironmentId(nfc), suggestEnvironmentId(nfd));

  // 全量样例均通过后端 validateNewEnvironmentId
  for (const sample of [
    '北京门店01',
    '上海门店01',
    '财务专用',
    '主力号🔥',
    'US门店🔥01',
    '01',
    'ab',
    '',
    '../evil/path',
    '超'.repeat(40),
    'x'.repeat(80),
  ]) {
    const id = suggestEnvironmentId(sample);
    assert.ok(id.length >= 1 && id.length <= SUGGESTED_ENV_ID_MAX, `${sample} -> ${id} 超长`);
    assert.equal(validateNewEnvironmentId(id), id, `${sample} -> ${id} 未通过校验`);
  }
});

test('F11 nextAvailableEnvironmentId：碰撞递增 -2/-3，超 32 时先裁前缀再拼后缀', () => {
  const existing = new Set(['shop-us-01', 'shop-us-01-2']);
  assert.equal(nextAvailableEnvironmentId('shop-us-01', existing), 'shop-us-01-3');
  assert.equal(nextAvailableEnvironmentId('shop-us-02', existing), 'shop-us-02');

  const maxBase = 'a'.repeat(SUGGESTED_ENV_ID_MAX);
  const takenMax = new Set([maxBase, `${'a'.repeat(SUGGESTED_ENV_ID_MAX - 2)}-2`]);
  const next = nextAvailableEnvironmentId(maxBase, [...takenMax]);
  assert.ok(next.length <= SUGGESTED_ENV_ID_MAX);
  assert.equal(next, `${'a'.repeat(SUGGESTED_ENV_ID_MAX - 2)}-3`);
  assert.equal(validateNewEnvironmentId(next), next);
});

test('F11 字段长度边界与代理报错密码 [REDACTED] 脱敏（Store + RPC 端到端）', async () => {
  // 1. 新建手动 ID 上限 64 ASCII，存量合法检查不限制历史长 ID
  const exactId = 'a'.repeat(ENVIRONMENT_ID_MAX);
  assert.equal(validateNewEnvironmentId(exactId), exactId);
  const tooLongId = 'a'.repeat(ENVIRONMENT_ID_MAX + 1);
  assert.equal(isEnvironmentId(tooLongId), true, '旧库长 ID 仍视为路径安全');
  assert.throws(
    () => validateNewEnvironmentId(tooLongId),
    (err: Error & { code?: string }) => err.code === 'BAD_REQUEST' && err.message.includes('64'),
  );
  assert.throws(() => validateNewEnvironmentId('../escape'), { code: 'BAD_REQUEST' });

  // 2. 环境名上限 40
  assert.equal(validateEnvironmentName('名'.repeat(ENVIRONMENT_NAME_MAX)), '名'.repeat(ENVIRONMENT_NAME_MAX));
  assert.throws(() => validateEnvironmentName('名'.repeat(ENVIRONMENT_NAME_MAX + 1)), { code: 'BAD_REQUEST' });

  // 3. 启动 URL 上限 8192，绝不静默截断
  const exactStart = `https://example.com/${'x'.repeat(START_URL_MAX - 'https://example.com/'.length)}`;
  assert.equal(validateStartUrl(exactStart), exactStart);
  assert.throws(
    () => validateStartUrl(`${exactStart}y`),
    (err: Error & { code?: string }) => err.code === 'BAD_REQUEST' && err.message.includes('8192'),
  );
  assert.equal(validateStartUrl('   '), undefined);

  // 4. 代理 URL 上限 2048 且报错密码必须脱敏为 [REDACTED]
  const secretPass = 'SUPER_SECRET_PROXY_PW_987654';
  const overlongProxy = `http://alice:${secretPass}@proxy.example.com:8080${'x'.repeat(PROXY_URL_MAX)}`;
  assert.throws(
    () => validateProxyUrl(overlongProxy),
    (err: Error & { code?: string }) =>
      err.code === 'BAD_REQUEST' &&
      err.message.includes('2048') &&
      err.message.includes('[REDACTED]') &&
      !err.message.includes(secretPass),
  );
  const badPathProxy = `http://alice:${secretPass}@proxy.example.com:8080/forbidden`;
  assert.throws(
    () => validateProxyUrl(badPathProxy),
    (err: Error & { code?: string }) =>
      err.code === 'BAD_REQUEST' && err.message.includes('[REDACTED]') && !err.message.includes(secretPass),
  );
  const badFormatProxy = `http://alice:${secretPass}@bad host:8080`;
  assert.throws(
    () => validateProxyUrl(badFormatProxy),
    (err: Error & { code?: string }) =>
      err.code === 'BAD_REQUEST' && err.message.includes('[REDACTED]') && !err.message.includes(secretPass),
  );
  // 4b. 密码包含空格、@、?、#、/ 时报错回显必须 100% 脱敏且零片段泄漏
  for (const trickyProxy of [
    'http://alice:p@ss word@proxy.example.com:8080',
    'http://alice:my secret/pw?a=1#frag@proxy.example.com:8080',
    'http://alice:tok?en#hash/sub@bad@proxy.example.com:8080',
  ]) {
    assert.throws(
      () => validateProxyUrl(trickyProxy),
      (err: Error & { code?: string }) =>
        err.code === 'BAD_REQUEST' &&
        err.message.includes('[REDACTED]') &&
        !err.message.includes('p@ss') &&
        !err.message.includes('word') &&
        !err.message.includes('my secret') &&
        !err.message.includes('frag') &&
        !err.message.includes('tok?en') &&
        !err.message.includes('hash/sub'),
    );
  }

  // 5. Store & RPC 写入口强校验生效，既有超长老库 ID 查询/更新不追杀
  const dir = await mkdtemp(path.join(tmpdir(), 'warren-w3-val-'));
  try {
    const store = new Store(dir);
    await store.load();

    assert.throws(() => store.create({ id: tooLongId }), { code: 'BAD_REQUEST' });
    assert.throws(() => store.create({ id: 'ok-id', startUrl: `${exactStart}z` }), { code: 'BAD_REQUEST' });
    assert.throws(() => store.create({ id: 'bad-file', startUrl: 'file:///etc/passwd' }), { code: 'BAD_REQUEST' });
    assert.throws(() => store.create({ id: 'bad-js', startUrl: 'javascript:alert(1)' }), { code: 'BAD_REQUEST' });

    const created = store.create({ id: 'ok-id', name: '北京门店01', startUrl: exactStart });
    assert.equal(created.startUrl, exactStart);
    assert.throws(() => store.update('ok-id', { startUrl: `${exactStart}z` }), { code: 'BAD_REQUEST' });
    assert.throws(() => store.update('ok-id', { startUrl: 'file:///etc/passwd' }), { code: 'BAD_REQUEST' });
    assert.throws(() => store.update('ok-id', { startUrl: 'javascript:alert(1)' }), { code: 'BAD_REQUEST' });

    // 老库直插一个合法语法但 > 64 的 ID，仍允许读与改名（不追杀存量）
    const legacyId = 'legacy-' + 'b'.repeat(70);
    store.database
      .prepare(
        `INSERT INTO environments (id, name, storage_path, created_by, headed, sort_order, created_at, updated_at)
         VALUES (?, ?, ?, 'human', 1, 1, ?, ?)`,
      )
      .run(legacyId, '老环境', path.join(dir, 'sessions', legacyId), created.createdAt, created.updatedAt);
    assert.equal(store.get(legacyId)?.id, legacyId);
    assert.equal(store.update(legacyId, { name: '老环境已更新' }).name, '老环境已更新');

    // RPC 入口也拦截超长 ID 与超长 startUrl
    const deps = {
      manager: {
        create: (input: Parameters<Store['create']>[0]) => store.create(input),
        update: async (id: string, patch: Parameters<Store['update']>[1]) => store.update(id, patch),
        isDormant: () => false,
      },
      store,
      plugins: {},
      isPackaged: false,
      quit: () => {},
    } as unknown as DispatchDeps;
    await assert.rejects(() => dispatchRpc(deps, 'env.create', { id: tooLongId }), { code: 'BAD_REQUEST' });
    await assert.rejects(() => dispatchRpc(deps, 'env.create', { id: 'rpc-ok', startUrl: `${exactStart}z` }), {
      code: 'BAD_REQUEST',
    });
    await assert.rejects(() => dispatchRpc(deps, 'env.create', { id: 'rpc-file', startUrl: 'file:///etc/passwd' }), {
      code: 'BAD_REQUEST',
    });
    await assert.rejects(() => dispatchRpc(deps, 'env.create', { id: 'rpc-js', startUrl: 'javascript:alert(1)' }), {
      code: 'BAD_REQUEST',
    });
    await assert.rejects(() => dispatchRpc(deps, 'env.update', { id: 'ok-id', startUrl: `${exactStart}z` }), {
      code: 'BAD_REQUEST',
    });
    await assert.rejects(() => dispatchRpc(deps, 'env.update', { id: 'ok-id', startUrl: 'file:///etc/passwd' }), {
      code: 'BAD_REQUEST',
    });
    await assert.rejects(() => dispatchRpc(deps, 'env.update', { id: 'ok-id', startUrl: 'javascript:alert(1)' }), {
      code: 'BAD_REQUEST',
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('F10 validateNavigationUrl / isSafeNavigationUrl 协议白名单与脱敏报错', () => {
  for (const allowed of [
    'http://localhost:3000/path?a=1#hash',
    'https://example.com',
    'about:blank',
    'warren://newtab',
    'warren://newtab/?env=alpha#sec',
    'warren://demo',
    'warren://demo?role=agent&env=warren-demo',
  ]) {
    assert.equal(validateNavigationUrl(allowed), allowed);
    assert.equal(isSafeNavigationUrl(allowed), true);
  }

  for (const blocked of [
    '',
    '   ',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    'chrome://settings',
    'warren://other',
    'warren://shell/index.html',
    'about:blank?foo=bar',
    'not-a-url',
  ]) {
    assert.throws(() => validateNavigationUrl(blocked), { code: 'BAD_REQUEST' });
    assert.equal(isSafeNavigationUrl(blocked), false);
  }

  assert.throws(
    () => validateNavigationUrl('ftp://alice:SECRET_FTP_PW@example.com/file'),
    (err: Error & { code?: string }) =>
      err.code === 'BAD_REQUEST' && err.message.includes('[REDACTED]') && !err.message.includes('SECRET_FTP_PW'),
  );

  // view-source 仅在 allowViewSource: true 且内部为 http(s) 时放行
  assert.equal(
    validateNavigationUrl('view-source:https://example.com', { allowViewSource: true }),
    'view-source:https://example.com',
  );
  assert.equal(
    validateNavigationUrl('VIEW-SOURCE:http://127.0.0.1:8080/a', { allowViewSource: true }),
    'view-source:http://127.0.0.1:8080/a',
  );
  assert.equal(isSafeNavigationUrl('view-source:https://example.com', { allowViewSource: true }), true);
  assert.throws(() => validateNavigationUrl('view-source:https://example.com'), { code: 'BAD_REQUEST' });
  for (const blockedViewSource of [
    'view-source:',
    'view-source:file:///etc/passwd',
    'view-source:javascript:alert(1)',
    'view-source:about:blank',
    'view-source:warren://newtab',
    'view-source:view-source:https://example.com',
  ]) {
    assert.throws(() => validateNavigationUrl(blockedViewSource, { allowViewSource: true }), { code: 'BAD_REQUEST' });
    assert.equal(isSafeNavigationUrl(blockedViewSource, { allowViewSource: true }), false);
  }

  // validateStartUrl 同样强制协议白名单（且拒绝 view-source:）
  for (const badStart of [
    'file:///etc/passwd',
    'javascript:alert(1)',
    'data:text/html,<script>1</script>',
    'view-source:https://example.com',
  ]) {
    assert.throws(() => validateStartUrl(badStart), { code: 'BAD_REQUEST' });
  }
});
