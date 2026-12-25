import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDatabase } from '../src/main/db.ts';
import { createHandlers, dispatchHostCall } from '../src/main/plugins/api/index.ts';
import { currentCaller, runWithPluginContext } from '../src/main/plugins/call-context.ts';
import { SandboxRuntime } from '../src/main/plugins/runtime-sandbox.ts';
import { PluginStorage } from '../src/main/plugins/storage.ts';
import {
  evaluateDomainRestriction,
  extractUrlMeta,
  validateDomainArrayInput,
  validateDomainFieldValue,
} from '../plugins/account-manager/src/domain-policy.js';
import { parseStrictDomainHost } from '../plugins/account-manager/src/host-parser.js';
import {
  allowAutoField,
  computeTotp,
  generatePassword,
  parseTotpConfig,
  pickTarget,
  scoreAccountForTarget,
} from '../plugins/account-manager/src/matching.js';
import {
  localMaskHint,
  resolveUsernameHint,
  toPublicAccount,
  trustedCallerOf,
} from '../plugins/account-manager/src/projection.js';

const ROOT = path.join(import.meta.dirname, '..');
const PLUGIN_DIR = path.join(ROOT, 'plugins', 'account-manager');
const SRC_DIR = path.join(PLUGIN_DIR, 'src');
const ENV = 'env-w4-modular';
const SECRET_PW = '[REDACTED]-w4-pw';
const SECRET_TOTP = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
const SECRET_EXTRA = '[REDACTED]-w4-extra';
const PLAIN_USER = 'w4-operator@example.test';

function makeAccountFixture(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    name: 'Example Portal',
    url: 'https://auth.example.test/login',
    urls: ['https://sso.example.test/oauth'],
    username: PLAIN_USER,
    password: SECRET_PW,
    totpSecret: SECRET_TOTP,
    extraFields: { tenant: SECRET_EXTRA },
    note: 'modular fixture',
    tags: 'test,modular',
    displayAliases: ['portal.example.test'],
    appHints: ['web'],
    manualVerificationHint: '',
    selectors: {},
    allowedHosts: ['*.sub.example.test'],
    envIds: [ENV],
    pinned: false,
    useCount: 0,
    lastUsedAt: '',
    deletedAt: '',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

test('domain-policy 纯函数：域名规范化、三态推导与非法域名拒绝退化', () => {
  assert.equal(parseStrictDomainHost('https://App.Example.test:8443/login?a=1', 'url'), 'app.example.test');
  assert.equal(parseStrictDomainHost('javascript:alert(1)', 'url'), '');
  assert.equal(parseStrictDomainHost('*.sub.example.test', 'host'), 'sub.example.test');
  assert.equal(parseStrictDomainHost('*', 'host'), '');
  assert.equal(parseStrictDomainHost('*.localhost', 'host'), '');
  assert.equal(parseStrictDomainHost('999.999.999.999', 'host'), '');

  assert.equal(
    validateDomainFieldValue({ url: '  https://ok.example.test/login  ' }, 'url', 2000, 'url'),
    'https://ok.example.test/login',
  );
  assert.equal(validateDomainFieldValue({ url: '' }, 'url', 2000, 'url'), '');
  assert.throws(
    () => validateDomainFieldValue({ url: 'not a valid host///' }, 'url', 2000, 'url'),
    (err: Error & { code?: string }) => err.code === 'ACCOUNT_INVALID_DOMAIN',
  );
  assert.throws(
    () => validateDomainArrayInput({ allowedHosts: ['ok.example.test', '*'] }, 'allowedHosts', 50, 255, 'host'),
    (err: Error & { code?: string }) => err.code === 'ACCOUNT_INVALID_DOMAIN',
  );

  // 三态：unrestricted / restricted / invalid（含损坏 JSON 原始行）
  assert.deepEqual(evaluateDomainRestriction({ url: '', urls: [], allowedHosts: [] }), {
    domainRestriction: 'unrestricted',
    allowedDomains: [],
    invalidCount: 0,
  });
  assert.deepEqual(
    evaluateDomainRestriction({
      url: 'https://auth.example.test/login',
      urls: ['https://sso.example.test/oauth'],
      allowedHosts: ['*.sub.example.test'],
    }),
    {
      domainRestriction: 'restricted',
      allowedDomains: ['auth.example.test', 'sso.example.test', 'sub.example.test'],
      invalidCount: 0,
    },
  );
  assert.equal(
    evaluateDomainRestriction({ url: '', urls: 'not-json', allowed_hosts: '[]' }).domainRestriction,
    'invalid',
  );
  assert.equal(
    evaluateDomainRestriction({ url: 'https://ok.example.test', urls: '[]', allowed_hosts: '["*"]' }).domainRestriction,
    'invalid',
  );
});

test('matching 纯函数：RFC 6238 TOTP 向量、选择器优先级、密码生成与匹配打分隔离', () => {
  // RFC 6238 Appendix B: SHA-1 / SHA-256 / SHA-512
  const sha1Key = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  const sha256Key = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZA';
  const sha512Key =
    'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNA';

  assert.equal(
    computeTotp(`otpauth://totp/RFC:s1?secret=${sha1Key}&algorithm=SHA1&digits=8&period=30`, 59_000).code,
    '94287082',
  );
  assert.equal(
    computeTotp(`otpauth://totp/RFC:s1?secret=${sha1Key}&algorithm=SHA1&digits=8&period=30`, 1_111_111_109_000).code,
    '07081804',
  );
  assert.equal(
    computeTotp(`otpauth://totp/RFC:s256?secret=${sha256Key}&algorithm=SHA256&digits=8&period=30`, 59_000).code,
    '46119246',
  );
  assert.equal(
    computeTotp(`otpauth://totp/RFC:s512?secret=${sha512Key}&algorithm=SHA512&digits=8&period=30`, 1_111_111_109_000)
      .code,
    '25091201',
  );
  assert.throws(
    () => parseTotpConfig('otpauth://hotp/Test?secret=GEZDGNBV'),
    (err: Error & { code?: string }) => err.code === 'ACCOUNT_TOTP_UNSUPPORTED',
  );

  // 登录表单选择器优先级：explicit > saved > detected
  assert.equal(pickTarget('#explicit', '#saved', { target: '#detected' }), '#explicit');
  assert.equal(pickTarget(undefined, '#saved', { target: '#detected' }), '#saved');
  assert.equal(pickTarget(undefined, undefined, { target: '#detected', selector: '#sel' }), '#detected');
  assert.equal(pickTarget(undefined, undefined, { selector: '#sel' }), '#sel');
  assert.equal(allowAutoField('username-only', 'username'), true);
  assert.equal(allowAutoField('username-only', 'password'), false);
  assert.equal(allowAutoField('totp-only', 'totp'), true);

  // 密码生成
  const generated = generatePassword({ length: 24, excludeAmbiguous: true });
  assert.equal(generated.password.length, 24);
  assert.equal(/[IOl01]/.test(generated.password), false);

  // 匹配打分：exact-origin > same-domain，且 agent 通道不将明文 username 纳入 query 匹配
  const exactAccount = makeAccountFixture({ url: 'https://auth.example.test/login', envIds: [] });
  const sameDomainAccount = makeAccountFixture({
    id: 2,
    url: 'https://docs.example.test/login',
    urls: [],
    allowedHosts: [],
    displayAliases: [],
    envIds: [],
  });
  const targetMeta = extractUrlMeta('https://auth.example.test/oauth');
  const exactScore = scoreAccountForTarget(exactAccount, targetMeta, '', '', 'agent');
  const sameScore = scoreAccountForTarget(sameDomainAccount, targetMeta, '', '', 'agent');
  assert.ok(exactScore.score > sameScore.score);
  assert.ok(exactScore.reasons.includes('exact-origin'));
  assert.equal(scoreAccountForTarget(exactAccount, extractUrlMeta(''), '', 'w4-operator', 'agent').score, 0);
  assert.ok(scoreAccountForTarget(exactAccount, extractUrlMeta(''), '', 'w4-operator', 'ui').score > 0);
});

test('projection 纯函数：caller 隔离、脱敏掩码与异步 maskHint 拒绝', () => {
  assert.equal(trustedCallerOf({ caller: 'ui' }), 'ui');
  assert.equal(trustedCallerOf({ caller: 'agent' }), 'agent');
  assert.equal(trustedCallerOf({}), 'agent');
  assert.equal(localMaskHint('alice@example.test'), 'a***@example.test');
  assert.equal(localMaskHint('alice'), 'a***');
  assert.equal(resolveUsernameHint({ vault: { maskHint: () => 'custom-hint' } }, 'alice'), 'custom-hint');
  assert.throws(
    () => resolveUsernameHint({ vault: { maskHint: async () => 'async' } }, 'alice'),
    (err: Error & { code?: string }) => err.code === 'ACCOUNT_HINT_UNAVAILABLE',
  );

  const account = makeAccountFixture();
  const agentView = toPublicAccount(account, 'agent');
  assert.equal('username' in agentView, false);
  assert.equal('password' in agentView, false);
  assert.equal('totpSecret' in agentView, false);
  assert.equal('extraFields' in agentView, false);
  assert.equal(agentView.usernameHint, 'w***@example.test');
  assert.equal(agentView.hasPassword, true);
  assert.equal(agentView.hasTotp, true);
  assert.deepEqual(agentView.extraFieldKeys, ['tenant']);
  assert.equal(agentView.domainRestriction, 'restricted');
  assert.equal(JSON.stringify(agentView).includes(SECRET_PW), false);
  assert.equal(JSON.stringify(agentView).includes(SECRET_TOTP), false);
  assert.equal(JSON.stringify(agentView).includes(SECRET_EXTRA), false);
  assert.equal(JSON.stringify(agentView).includes(PLAIN_USER), false);

  const uiView = toPublicAccount(account, 'ui');
  assert.equal(uiView.username, PLAIN_USER);
  assert.equal('password' in uiView, false);
  assert.equal('totpSecret' in uiView, false);
  assert.equal('extraFields' in uiView, false);
});

test('架构边界：四层反向依赖约束、sandbox 清单与构建产物字节一致', async () => {
  const pkg = JSON.parse(await readFile(path.join(PLUGIN_DIR, 'package.json'), 'utf8')) as {
    warren: { runtime: string; server: string };
  };
  assert.equal(pkg.warren.runtime, 'sandbox');
  assert.equal(pkg.warren.server, 'server.js');

  const [
    pslDataSrc,
    hostParserSrc,
    domainSrc,
    uriMatchSrc,
    matchingSrc,
    projectionSrc,
    storeSrc,
    fillRunnerSrc,
    appServiceSrc,
    indexSrc,
  ] = await Promise.all([
    readFile(path.join(SRC_DIR, 'psl-data.js'), 'utf8'),
    readFile(path.join(SRC_DIR, 'host-parser.js'), 'utf8'),
    readFile(path.join(SRC_DIR, 'domain-policy.js'), 'utf8'),
    readFile(path.join(SRC_DIR, 'uri-match.js'), 'utf8'),
    readFile(path.join(SRC_DIR, 'matching.js'), 'utf8'),
    readFile(path.join(SRC_DIR, 'projection.js'), 'utf8'),
    readFile(path.join(SRC_DIR, 'store.js'), 'utf8'),
    readFile(path.join(SRC_DIR, 'fill-runner.js'), 'utf8'),
    readFile(path.join(SRC_DIR, 'app-service.js'), 'utf8'),
    readFile(path.join(SRC_DIR, 'index.js'), 'utf8'),
  ]);

  // 1. psl-data.js 是零依赖纯数据叶子层；host-parser / domain-policy / uri-match / matching 零宿主 ctx / SQL
  assert.equal(/^\s*import\s+/m.test(pslDataSrc), false, 'psl-data.js 不得有任何 import');
  const hostParserImports = [...hostParserSrc.matchAll(/\bfrom\s+['"]([^'"]+)['"]/g)].map((m) => m[1]);
  assert.deepEqual(hostParserImports, ['./psl-data.js'], 'host-parser.js 仅允许依赖 ./psl-data.js');
  for (const [name, src] of [
    ['psl-data.js', pslDataSrc],
    ['host-parser.js', hostParserSrc],
    ['domain-policy.js', domainSrc],
    ['uri-match.js', uriMatchSrc],
    ['matching.js', matchingSrc],
  ] as const) {
    assert.equal(
      /\bctx\.|\bhost\.(storage|browser|vault|log|events|signal|settings|net|env|clipboard|ui)\b/.test(src),
      false,
      `${name} 禁止引用宿主 ctx/host API`,
    );
    assert.equal(/\bstorage\.sql\b/.test(src), false, `${name} 禁止引用 SQLite`);
    assert.equal(
      /\b(SELECT|INSERT INTO|UPDATE accounts|DELETE FROM|CREATE TABLE)\b/.test(src),
      false,
      `${name} 禁止包含 SQL`,
    );
    assert.equal(/\b(electron|react|require\s*\()/i.test(src), false, `${name} 禁止引用 electron/react/require`);
  }

  // 2. store.js 独占 SQLite 且不得知晓 caller 或反向依赖上层
  assert.equal(/\bcaller\b/.test(storeSrc), false, 'store.js 严禁读取或判断 caller');
  assert.equal(/['"](ui|agent)['"]/.test(storeSrc), false, 'store.js 严禁出现 ui/agent 身份分支');
  assert.equal(
    /from '\.\/(projection|matching|app-service|index)\.js'/.test(storeSrc),
    false,
    'store.js 禁止反向依赖上层',
  );
  assert.equal(/\b(electron|react|require\s*\()/i.test(storeSrc), false, 'store.js 禁止引用 electron/react/require');

  // 3. projection.js 零 SQL、零 store 反向依赖
  assert.equal(/\bstorage\.sql\b/.test(projectionSrc), false);
  assert.equal(/from '\.\/(store|matching|app-service|index)\.js'/.test(projectionSrc), false);

  // 4. app-service.js 与 fill-runner.js 不直接拼写 SQL 语句（统一收口 store.js）
  assert.equal(/\bstorage\.sql\b/.test(appServiceSrc), false, 'app-service.js 不得绕过 store.js 直连 SQL');
  assert.equal(/\bstorage\.sql\b/.test(fillRunnerSrc), false, 'fill-runner.js 不得绕过 store.js 直连 SQL');

  // 5. index.js 不得读取客户端输入里的 caller
  assert.equal(/\b(input|rawInput)\.caller\b/.test(indexSrc), false, 'index.js 严禁读取请求体 caller');

  // 6. 构建脚本 --check 验证产物与源码字节级一致，且产物不含动态 require/import
  const checkOutput = execFileSync(
    process.execPath,
    [path.join(ROOT, 'scripts', 'build-account-manager.mjs'), '--check'],
    {
      cwd: ROOT,
      encoding: 'utf8',
    },
  );
  assert.match(checkOutput, /OK/);
  const bundled = await readFile(path.join(PLUGIN_DIR, 'server.js'), 'utf8');
  assert.equal(/\brequire\s*\(/.test(bundled), false, 'server.js 不得包含外部 require()');
  assert.equal(/\bimport\s*\(/.test(bundled), false, 'server.js 不得包含动态 import()');
  assert.match(bundled, /module\.exports = plugin;/);
});

test('SandboxRuntime 实跑打包产物：旧版 data.db 无损迁移、全套读写填充与防越权拒绝对齐', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'warren-w4-acct-'));
  const storage = new PluginStorage({
    dir,
    pluginId: 'com.warren.accounts',
    db: openDatabase(':memory:'),
  });
  let currentUrl = 'https://allowed.example.test/login';
  const fills: Array<{ space: string; target: unknown; value: string }> = [];
  let runtime: SandboxRuntime | undefined;

  try {
    await storage.load();
    // 预置旧版 9 列数据表与存量行
    storage.db().exec(`
      CREATE TABLE accounts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        url TEXT NOT NULL DEFAULT '',
        username TEXT NOT NULL DEFAULT '',
        password TEXT NOT NULL DEFAULT '',
        note TEXT NOT NULL DEFAULT '',
        tags TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS _warren_migrations (id INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
      INSERT INTO _warren_migrations (id, applied_at) VALUES (0, '2026-01-01T00:00:00.000Z');
      INSERT INTO accounts (name, url, username, password, note, tags, created_at, updated_at)
      VALUES ('Legacy', 'https://allowed.example.test/login', '${PLAIN_USER}', '${SECRET_PW}', 'old-note', 'legacy', '2026-01-01', '2026-01-01');
    `);

    const handlers = createHandlers({
      pluginId: 'com.warren.accounts',
      currentEnvironmentId: () => ENV,
      currentCaller,
      require: () => undefined,
      manager: {
        get: () => ({ id: ENV, activeSpaceId: 'agent' }),
        assertWritable: () => ({ leaseId: 'lease-w4' }),
        controllerFor: (_id: string, _tab?: unknown, space: 'person' | 'agent' = 'agent') => ({
          currentUrl: () => currentUrl,
          title: async () => 'Modular Login',
          info: async () => ({
            url: currentUrl,
            title: 'Modular Login',
            loading: false,
            dialog: null,
            tab: { id: 'tab-1', index: 0 },
            env: ENV,
          }),
          detectLoginFields: async () => ({
            url: currentUrl,
            host: new URL(currentUrl).hostname,
            step: 'single',
            fields: {
              username: { kind: 'username', selector: '#u', target: '#u', confidence: 0.9 },
              password: { kind: 'password', selector: '#p', target: '#p', confidence: 0.95 },
            },
            candidates: [],
          }),
          handleAutoDialogIfNeeded: async () => undefined,
          assertNoDialog: () => undefined,
          fill: async (target: unknown, value: string) => {
            fills.push({ space, target, value });
          },
          click: async () => ({}),
        }),
        withInputContext: async (_id: string, _space: unknown, _tab: unknown, fn: () => Promise<unknown>) => fn(),
      } as never,
      storage,
      settings: { get: () => ({}) } as never,
      descriptors: [],
      record: () => undefined,
      log: () => undefined,
      signal: () => undefined,
      withLease: async (_env, fn) => fn('lease-w4'),
    });

    runtime = new SandboxRuntime({
      pluginId: 'com.warren.accounts',
      entryPath: path.join(PLUGIN_DIR, 'server.js'),
      code: await readFile(path.join(PLUGIN_DIR, 'server.js'), 'utf8'),
      onHostCall: (callPath, args, context) =>
        runWithPluginContext(
          {
            pluginId: 'com.warren.accounts',
            environmentId: context.environmentId ?? ENV,
            leaseId: context.leaseId,
            caller: context.caller,
          },
          () => dispatchHostCall(handlers, callPath, args),
        ),
      log: () => undefined,
    });
    await runtime.start();
    const activeRuntime = runtime;

    // 旧行完整保留且通过扩展列迁移
    const listed = (await activeRuntime.rpc('list', {}, { caller: 'ui' })) as {
      accounts: Array<{ id: number; name: string; username: string; note: string; domainRestriction: string }>;
    };
    assert.equal(listed.accounts.length, 1);
    const legacy = listed.accounts[0]!;
    assert.equal(legacy.name, 'Legacy');
    assert.equal(legacy.username, PLAIN_USER);
    assert.equal(legacy.note, 'old-note');
    assert.equal(legacy.domainRestriction, 'restricted');

    // agent 伪造 caller='ui' 调 reveal/export 仍被拒
    await assert.rejects(
      () => activeRuntime.rpc('reveal', { id: legacy.id, field: 'password', caller: 'ui' }, { caller: 'agent' }),
      (err: Error & { code?: string }) => err.code === 'ACCOUNT_REVEAL_UI_ONLY',
    );
    await assert.rejects(
      () => activeRuntime.rpc('export', { confirm: 'plaintext', caller: 'ui' }, { caller: 'agent' }),
      (err: Error & { code?: string }) => err.code === 'ACCOUNT_EXPORT_UI_ONLY',
    );
    // 非对象请求参数被入口适配器拒绝
    await assert.rejects(
      () => activeRuntime.rpc('list', ['not-an-object'], { caller: 'agent' }),
      (err: Error & { code?: string }) => err.code === 'ACCOUNT_FIELD_INVALID',
    );

    // 匹配成功站点可自动填充
    const filled = (await activeRuntime.rpc('autoFill', { environmentId: ENV }, { caller: 'agent' })) as {
      filled: string[];
    };
    assert.deepEqual(filled.filled, ['username', 'password']);
    assert.equal(fills.length, 2);

    // 跨域页面即便高匹配别名也必须被拒绝填充（匹配高分 != 越权许可）
    await activeRuntime.rpc('update', { id: legacy.id, displayAliases: ['phish.example.test'] }, { caller: 'agent' });
    currentUrl = 'https://phish.example.test/login';
    const matched = (await activeRuntime.rpc('match', { url: currentUrl }, { caller: 'agent' })) as {
      matches: Array<{ score: number }>;
    };
    assert.ok(matched.matches.length === 1 && matched.matches[0]!.score > 0);
    await assert.rejects(
      () =>
        activeRuntime.rpc('fill', { id: legacy.id, environmentId: ENV, allowCrossOrigin: true }, { caller: 'agent' }),
      (err: Error & { code?: string }) => err.code === 'PATH_DENIED',
    );
    assert.equal(fills.length, 2);

    // UI 通道可正常 reveal 与 export
    const revealed = (await activeRuntime.rpc('reveal', { id: legacy.id, field: 'password' }, { caller: 'ui' })) as {
      value: string;
    };
    assert.equal(revealed.value, SECRET_PW);
    const exported = (await activeRuntime.rpc('export', { confirm: 'plaintext' }, { caller: 'ui' })) as {
      version: number;
      accounts: Array<{ id: number }>;
    };
    assert.equal(exported.version, 2);
    assert.equal(exported.accounts[0]!.id, legacy.id);

    // 回收站闭环：trash -> 默认列表隐藏、onlyDeleted 可见 -> restore 恢复 -> purge 单条与 all 彻底清除
    const createdForTrash = (await activeRuntime.rpc(
      'create',
      { name: 'TrashMe', url: 'https://trash.example.test/login', username: 't@example.test', password: SECRET_PW },
      { caller: 'ui' },
    )) as { id: number };
    await activeRuntime.rpc('trash', { id: createdForTrash.id }, { caller: 'ui' });
    const afterTrash = (await activeRuntime.rpc('list', {}, { caller: 'ui' })) as { accounts: Array<{ id: number }> };
    assert.equal(
      afterTrash.accounts.some((item) => item.id === createdForTrash.id),
      false,
    );
    const trashOnly = (await activeRuntime.rpc('list', { onlyDeleted: true }, { caller: 'ui' })) as {
      accounts: Array<{ id: number; deletedAt: string }>;
    };
    assert.equal(trashOnly.accounts.length, 1);
    assert.equal(trashOnly.accounts[0]!.id, createdForTrash.id);
    assert.ok(trashOnly.accounts[0]!.deletedAt);

    await activeRuntime.rpc('restore', { id: createdForTrash.id }, { caller: 'ui' });
    const afterRestore = (await activeRuntime.rpc('list', {}, { caller: 'ui' })) as { accounts: Array<{ id: number }> };
    assert.equal(
      afterRestore.accounts.some((item) => item.id === createdForTrash.id),
      true,
    );

    await activeRuntime.rpc('trash', { id: createdForTrash.id }, { caller: 'ui' });
    await activeRuntime.rpc('purge', { id: createdForTrash.id }, { caller: 'ui' });
    const afterSinglePurge = (await activeRuntime.rpc('list', { includeDeleted: true }, { caller: 'ui' })) as {
      accounts: Array<{ id: number }>;
    };
    assert.equal(
      afterSinglePurge.accounts.some((item) => item.id === createdForTrash.id),
      false,
    );

    const bulk1 = (await activeRuntime.rpc(
      'create',
      { name: 'Bulk1', url: 'https://b1.example.test' },
      { caller: 'ui' },
    )) as {
      id: number;
    };
    const bulk2 = (await activeRuntime.rpc(
      'create',
      { name: 'Bulk2', url: 'https://b2.example.test' },
      { caller: 'ui' },
    )) as {
      id: number;
    };
    await activeRuntime.rpc('trash', { id: bulk1.id }, { caller: 'ui' });
    await activeRuntime.rpc('trash', { id: bulk2.id }, { caller: 'ui' });
    const purgedAll = (await activeRuntime.rpc('purge', { all: true }, { caller: 'ui' })) as { purgedCount: number };
    assert.equal(purgedAll.purgedCount, 2);
    const emptyTrash = (await activeRuntime.rpc('list', { onlyDeleted: true }, { caller: 'ui' })) as {
      accounts: Array<{ id: number }>;
    };
    assert.equal(emptyTrash.accounts.length, 0);

    // 导入闭环：JSON skip（重复跳过 + 非法域名 savepoint 隔离不回滚合法行）、overwrite 与 duplicate
    const importSkip = (await activeRuntime.rpc(
      'importAccounts',
      {
        format: 'json',
        strategy: 'skip',
        content: JSON.stringify([
          { name: 'Legacy', url: 'https://allowed.example.test/login', username: PLAIN_USER, password: SECRET_PW },
          {
            name: 'ImportedOk',
            url: 'https://imp.example.test/login',
            username: 'imp@example.test',
            password: SECRET_PW,
          },
          { name: 'ImportedBad', url: 'https://bad.example.test', allowedHosts: ['*'] },
        ]),
      },
      { caller: 'ui' },
    )) as { imported: number; updated: number; skipped: number; failed: number; errors: Array<{ code?: string }> };
    assert.equal(importSkip.imported, 1);
    assert.equal(importSkip.skipped, 1);
    assert.equal(importSkip.failed, 1);
    assert.equal(importSkip.errors[0]?.code, 'ACCOUNT_INVALID_DOMAIN');

    const importOverwrite = (await activeRuntime.rpc(
      'importAccounts',
      {
        format: 'json',
        strategy: 'overwrite',
        content: JSON.stringify([
          {
            name: 'ImportedOk',
            url: 'https://imp.example.test/login',
            username: 'imp@example.test',
            password: SECRET_PW,
            note: 'overwritten-note',
          },
        ]),
      },
      { caller: 'ui' },
    )) as { imported: number; updated: number; skipped: number; failed: number };
    assert.equal(importOverwrite.updated, 1);
    assert.equal(importOverwrite.imported, 0);
    assert.equal(importOverwrite.failed, 0);

    const importDup = (await activeRuntime.rpc(
      'importAccounts',
      {
        format: 'csv',
        strategy: 'duplicate',
        content:
          'name,url,username,password\nImportedOk,https://imp.example.test/login,imp@example.test,[REDACTED]-dup\n',
      },
      { caller: 'ui' },
    )) as { imported: number; updated: number; failed: number };
    assert.equal(importDup.imported, 1);
    assert.equal(importDup.failed, 0);

    const afterImport = (await activeRuntime.rpc('list', { query: 'ImportedOk' }, { caller: 'ui' })) as {
      accounts: Array<{ note: string }>;
    };
    assert.equal(afterImport.accounts.length, 2);
    assert.ok(afterImport.accounts.some((item) => item.note === 'overwritten-note'));
  } finally {
    await runtime?.dispose();
    storage.close();
    await rm(dir, { recursive: true, force: true });
  }
});
