import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import {
  buildCurlCommand,
  buildFaultRuleLine,
  CONTROLLED_GROUPS,
  MOCK_VALUE_PREFIX,
  PATCH_VALUE_PREFIX,
} from '../plugins/whistle/intents.mjs';
import { ensureBound } from '../plugins/whistle/lib/ensure-bound.mjs';
import { describe, removeInstance } from '../plugins/whistle/lib/instances.mjs';
import {
  assertComposeTargetSafe,
  assertNotAdminImdsOrSelfPort,
  assertPatternNotAdminOrImds,
  assertReplayTargetSafe,
  assertTemporaryRulesSafe,
  parseTargetEndpoint,
} from '../plugins/whistle/lib/net-safety.mjs';
import { buildPatchTrafficPlan, buildSnippet, patchTraffic, toSnippet } from '../plugins/whistle/lib/patch-snippet.mjs';
import { redactStringSecrets } from '../plugins/whistle/lib/redact.mjs';
import { applyPreset, assertSafeRulesWrite, clearIntents, mapLocal } from '../plugins/whistle/lib/rules-presets.mjs';
import { envsBoundTo } from '../plugins/whistle/lib/shared.mjs';
import { compose, replay } from '../plugins/whistle/lib/traffic-replay.mjs';

const SECRET_COOKIE = 'sid=ultra_secret_cookie_w3b';
const SECRET_JWT =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ3M2ItdXNlciJ9.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U';
const SECRET_PWD = 'p@ss_w3b_secret!';

function assertNoSecrets(text: string, label: string) {
  for (const needle of ['ultra_secret_cookie_w3b', SECRET_JWT, SECRET_PWD]) {
    assert.equal(text.includes(needle), false, `[${label}] 泄漏了秘密: ${needle.slice(0, 12)}...`);
  }
}

void test('R2-P2 回归：redact 括号/方括号边界、applyPreset 拦 disable://abort、removeInstance 探测 prelocked PID', async () => {
  // 1) resCookies:// 尾部不多 ]，reqHeaders://(...) 保留闭合 )
  const cookieRule = redactStringSecrets('example.com resCookies://token=secret123');
  assert.equal(cookieRule, 'example.com resCookies://token=[REDACTED]');

  const headerRule = redactStringSecrets('example.com reqHeaders://(Authorization: Bearer secret123, Cookie: a=b)');
  assert.equal(headerRule, 'example.com reqHeaders://(Authorization: [REDACTED], Cookie: [REDACTED])');

  // 2) applyPreset 拦截 disable://abort / abortReq / abortRes
  const server = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/cgi-bin/status') {
      res.end(JSON.stringify({ name: 'whistle', version: '2.10.16', storage: 'r2-preset' }));
      return;
    }
    res.end(JSON.stringify({ ec: 0, allowMultipleChoice: true, list: [] }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as { port: number }).port;
  try {
    const presetHost = {
      settings: { get: async () => ({ allowLanListen: true }) },
      environment: { list: async () => [] },
      storage: {
        kv: { get: async () => [{ storage: 'r2-preset', port }] },
        sql: {
          query: async () => [
            {
              id: 'evil-preset',
              revision: 1,
              definitionJson: JSON.stringify({
                schemaVersion: 1,
                id: 'evil-preset',
                name: 'Evil',
                category: 'test',
                builtin: false,
                variables: {},
                layers: [{ id: 'base', kind: 'raw', name: 'Base', enabled: true, rules: ['* disable://abortReq'] }],
              }),
              hash: 'h',
              createdAt: '2026-01-01T00:00:00.000Z',
            },
          ],
          run: async () => undefined,
        },
      },
    };
    await assert.rejects(
      () => applyPreset(presetHost, { storage: 'r2-preset', id: 'evil-preset' }, { caller: 'agent' }),
      (e: Error & { code?: string }) => e.code === 'WHISTLE_RULE_FORBIDDEN',
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  // 3) removeInstance 在无端口响应但有存活 prelocked PID 时也能正常完成移除不崩溃
  const removedList: unknown[] = [];
  await removeInstance(
    {
      settings: { get: async () => ({}) },
      environment: { list: async () => [] },
      storage: {
        kv: {
          get: async () => [{ storage: 'gone-inst', port: 19977 }],
          set: async (_k: string, v: unknown) => {
            removedList.push(v);
          },
        },
      },
      log: { info: async () => undefined, warn: async () => undefined },
    },
    { storage: 'gone-inst' },
    { caller: 'agent' },
  );
  assert.deepEqual(removedList[0], []);
});

void test('W-06 ①: patchTraffic 写入 warren-patch 与 warren-patch-*、clearIntents 全清、injectFault 真实 enable://abort + Chaos', async () => {
  assert.equal(CONTROLLED_GROUPS.patch, 'warren-patch');
  assert.equal(PATCH_VALUE_PREFIX, 'warren-patch-');

  const plan = buildPatchTrafficPlan({
    pattern: 'https://api.example.com/v1/order',
    reqHeaders: { 'x-canary': '1' },
    resMerge: { featureFlag: true },
    resCors: '*',
    method: ['POST', 'PUT'],
  });
  assert.equal(plan.group, 'warren-patch');
  assert.equal(plan.extraValues.length, 2);
  assert.ok(plan.valueNames.every((n) => n.startsWith('warren-patch-')));
  assert.match(plan.ruleLine, /reqHeaders:\/\/\{warren-patch-/);
  assert.match(plan.ruleLine, /resMerge:\/\/\{warren-patch-/);
  assert.match(plan.ruleLine, /resCors:\/\/\*/);
  assert.match(plan.ruleLine, /includeFilter:\/\/m:POST\|PUT/);

  // injectFault: abort / abortPhase / Chaos presets
  const abortAll = buildFaultRuleLine({ pattern: 'api.example.com/', abort: true });
  assert.equal(abortAll.ruleLine, 'api.example.com/ enable://abort');
  const abortReq = buildFaultRuleLine({ pattern: 'api.example.com/', abort: true, abortPhase: 'req' });
  assert.equal(abortReq.ruleLine, 'api.example.com/ enable://abortReq');
  const abortRes = buildFaultRuleLine({ pattern: 'api.example.com/', abort: true, abortPhase: 'res' });
  assert.equal(abortRes.ruleLine, 'api.example.com/ enable://abortRes');

  const p3g = buildFaultRuleLine({ pattern: 'api.example.com/', profile: '3g' });
  assert.equal(p3g.ruleLine, 'api.example.com/ resDelay://300 resSpeed://96');
  const p3gOverride = buildFaultRuleLine({ pattern: 'api.example.com/', profile: '3g', delayMs: 800 });
  assert.equal(p3gOverride.ruleLine, 'api.example.com/ resDelay://800 resSpeed://96');
  const p4g = buildFaultRuleLine({ pattern: 'api.example.com/', profile: 'slow-4g' });
  assert.equal(p4g.ruleLine, 'api.example.com/ resDelay://150 resSpeed://256');
  const pOffline = buildFaultRuleLine({ pattern: 'api.example.com/', profile: 'offline' });
  assert.equal(pOffline.ruleLine, 'api.example.com/ enable://abort');

  // 模拟 Whistle HTTP 端到端验证 patchTraffic + clearIntents(removeValues: true)
  const rulesStore = new Map<string, { name: string; data: string; selected: boolean }>([
    ['warren-mock', { name: 'warren-mock', data: 'a.test resBody://{m}', selected: true }],
    ['warren-main', { name: 'warren-main', data: 'keep.test 127.0.0.1:4000', selected: true }],
  ]);
  const valuesStore = new Map<string, string>([
    [`${MOCK_VALUE_PREFIX}1.json`, '{"m":1}'],
    ['user-keep.json', '{"keep":true}'],
  ]);
  const server = http.createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      res.setHeader('content-type', 'application/json');
      if (req.url === '/cgi-bin/status') {
        res.end(JSON.stringify({ name: 'whistle', version: '2.10.16', storage: 'patch-e2e' }));
        return;
      }
      if (req.url === '/cgi-bin/rules/allow-multiple-choice') {
        res.end(JSON.stringify({ ec: 0 }));
        return;
      }
      if (req.url?.startsWith('/cgi-bin/rules/list')) {
        res.end(JSON.stringify({ allowMultipleChoice: true, list: [...rulesStore.values()] }));
        return;
      }
      if (req.url === '/cgi-bin/rules/project') {
        const form = new URLSearchParams(bodyStr);
        const name = form.get('name') ?? '';
        const prev = rulesStore.get(name) ?? { name, data: '', selected: false };
        if (form.has('rules')) prev.data = form.get('rules') ?? '';
        if (form.has('enable')) prev.selected = form.get('enable') === '1';
        rulesStore.set(name, prev);
        res.end(JSON.stringify({ ec: 0 }));
        return;
      }
      if (req.url === '/cgi-bin/rules/unselect') {
        const form = new URLSearchParams(bodyStr);
        const name = form.get('name') ?? '';
        const prev = rulesStore.get(name);
        if (prev) {
          prev.selected = false;
          if (form.has('value')) prev.data = form.get('value') ?? '';
        }
        res.end(JSON.stringify({ ec: 0 }));
        return;
      }
      if (req.url === '/cgi-bin/values/add') {
        const json = JSON.parse(bodyStr) as { name: string; value: string };
        valuesStore.set(json.name, json.value);
        res.end(JSON.stringify({ ec: 0 }));
        return;
      }
      if (req.url === '/cgi-bin/values/list') {
        res.end(
          JSON.stringify({
            ec: 0,
            list: [...valuesStore.entries()].map(([name, data]) => ({ name, data })),
          }),
        );
        return;
      }
      if (req.url === '/cgi-bin/values/remove') {
        const json = JSON.parse(bodyStr) as { list?: string[]; name?: string };
        for (const n of json.list ?? (json.name ? [json.name] : [])) valuesStore.delete(n);
        res.end(JSON.stringify({ ec: 0 }));
        return;
      }
      res.end(JSON.stringify({ ec: 0 }));
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as { port: number }).port;
  const fakeHost = {
    settings: { get: async () => ({}) },
    storage: { kv: { get: async () => [{ storage: 'patch-e2e', port }] } },
    signal: { publish: async () => undefined },
  };
  try {
    const res = await patchTraffic(
      fakeHost,
      {
        storage: 'patch-e2e',
        pattern: 'https://api.example.com/v1/user',
        reqHeaders: { 'x-env': 'stage' },
        resMerge: { patched: true },
        resCors: true,
      },
      { caller: 'agent' },
    );
    assert.equal(res.group, 'warren-patch');
    assert.equal(res.selected, true);
    assert.equal(rulesStore.get('warren-patch')?.selected, true);
    assert.ok(res.valueNames.every((n: string) => valuesStore.has(n)));

    const cleared = await clearIntents(fakeHost, { storage: 'patch-e2e', removeValues: true });
    assert.ok(cleared.clearedGroups.includes('warren-patch'));
    assert.ok(cleared.clearedGroups.includes('warren-mock'));
    assert.equal(rulesStore.get('warren-patch')?.selected, false);
    assert.equal(rulesStore.get('warren-patch')?.data, '');
    assert.equal(rulesStore.get('warren-main')?.selected, true);
    assert.equal(valuesStore.has('user-keep.json'), true);
    assert.equal(
      [...valuesStore.keys()].some((k) => k.startsWith('warren-patch-') || k.startsWith('warren-mock-')),
      false,
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

void test('W-06 ②: toSnippet 四种 target 语法合法（vm.Script 校验）、转义特殊字符与非 JSON 表单体且 100% 脱敏', async () => {
  const trickySession = {
    id: 'snip-1',
    url: `https://api.example.com/v1/login?q=it's%20"quoted"&token=${SECRET_JWT}`,
    req: {
      method: 'POST',
      headers: {
        authorization: `Bearer ${SECRET_JWT}`,
        cookie: SECRET_COOKIE,
        'content-type': 'application/x-www-form-urlencoded',
        'x-multi': ['v1', 'v2\'"`\\'],
      },
      body: `user=alice's&note=\`backtick\`&password=${encodeURIComponent(SECRET_PWD)}`,
    },
    res: {
      statusCode: 201,
      headers: {
        'content-type': 'text/plain; charset=utf-8',
        'set-cookie': SECRET_COOKIE,
        'content-encoding': 'gzip',
      },
      body: `hello "world" 'single' \`tpl\` \\slash\\ password=${SECRET_PWD}`,
    },
  };

  for (const target of ['curl', 'fetch', 'playwright-route', 'playwright-expect'] as const) {
    const out = buildSnippet(trickySession, { target, includeSensitive: false });
    assert.equal(out.target, target);
    assertNoSecrets(out.url, `${target}.url`);
    assertNoSecrets(out.snippet, `${target}.snippet`);
    if (target !== 'curl') {
      // 用 vm.Script 编译校验 JS 语法完全合法
      assert.doesNotThrow(() => new vm.Script(`(async () => {\n${out.snippet}\n});`), `${target} 片段存在 JS 语法错误`);
    }
  }

  // 验证端到端 Agent 强制脱敏（即便传入 includeSensitive: true）
  const server = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/cgi-bin/status') {
      res.end(JSON.stringify({ name: 'whistle', version: '2.10.16', storage: 'snip-e2e' }));
      return;
    }
    if (req.url?.startsWith('/cgi-bin/get-data?ids=snip-1')) {
      res.end(JSON.stringify({ ec: 0, data: { data: { 'snip-1': trickySession } } }));
      return;
    }
    res.end(JSON.stringify({ ec: 0 }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as { port: number }).port;
  try {
    const res = await toSnippet(
      {
        settings: { get: async () => ({}) },
        storage: { kv: { get: async () => [{ storage: 'snip-e2e', port }] } },
      },
      { storage: 'snip-e2e', reqId: 'snip-1', target: 'playwright-route', includeSensitive: true },
      { caller: 'agent' },
    );
    assert.equal(res.sensitiveIncluded, false);
    assertNoSecrets(res.snippet, 'toSnippet.e2e');
    assert.doesNotThrow(() => new vm.Script(`(async () => {\n${res.snippet}\n});`));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

void test('W-06 ③: lib/net-safety.mjs 在 compose 与 replay 中硬拒管理域/IMDS/自身端口并放行未改主机 127.0.0.1 重放', async () => {
  const inst = { storage: 'ssrf-test', port: 18990 };

  // 永久硬拒目标
  for (const blocked of [
    'http://whistlejs.com/api',
    'https://local.whistlejs.com/',
    'http://wproxy.org/',
    'https://sub.rootca.pro./',
    'http://169.254.169.254/latest/meta-data/',
    'http://100.100.100.200/latest/meta-data/',
    'http://[fd00:ec2::254]/latest/meta-data/',
    'http://2852039166/latest/meta-data/', // 十进制 169.254.169.254
    'http://0xa9fea9fe/latest/meta-data/', // 十六进制 169.254.169.254
    'http://metadata.google.internal./computeMetadata/v1/',
    `http://127.0.0.1:${inst.port}/cgi-bin/status`,
    `http://localhost:${inst.port}/`,
  ]) {
    assert.throws(
      () => assertComposeTargetSafe({ url: blocked, instance: inst, caller: 'ui' }),
      (e: Error & { code?: string }) => e.code === 'WHISTLE_SSRF_DENIED',
      `compose 必须全通道拦截 ${blocked}`,
    );
    assert.throws(
      () =>
        assertReplayTargetSafe({
          origUrl: blocked,
          finalUrl: blocked,
          instance: inst,
          caller: 'ui',
        }),
      (e: Error & { code?: string }) => e.code === 'WHISTLE_SSRF_DENIED',
      `replay 必须全通道拦截 ${blocked}`,
    );
  }

  // replay 改写主机名指向回环/RFC1918 被拦截；未改主机名 127.0.0.1:<devPort> 放行
  assert.throws(
    () =>
      assertReplayTargetSafe({
        origUrl: 'https://api.example.com/v1/user',
        finalUrl: 'http://127.0.0.1:9200/secret',
        instance: inst,
        caller: 'agent',
      }),
    (e: Error & { code?: string }) => e.code === 'WHISTLE_SSRF_DENIED',
  );
  assert.throws(
    () =>
      assertReplayTargetSafe({
        origUrl: 'https://api.example.com/v1/user',
        finalUrl: 'http://192.168.1.1/admin',
        instance: inst,
        caller: 'agent',
      }),
    (e: Error & { code?: string }) => e.code === 'WHISTLE_SSRF_DENIED',
  );
  assert.throws(
    () =>
      assertReplayTargetSafe({
        origUrl: 'https://api.example.com/v1/user',
        finalUrl: 'https://api.example.com/v1/user',
        headers: { Host: '127.0.0.1:9200' },
        instance: inst,
        caller: 'agent',
      }),
    (e: Error & { code?: string }) => e.code === 'WHISTLE_SSRF_DENIED',
  );
  assert.doesNotThrow(() =>
    assertReplayTargetSafe({
      origUrl: 'http://127.0.0.1:5173/api/login',
      finalUrl: 'http://127.0.0.1:5173/api/login?retry=1',
      instance: inst,
      caller: 'agent',
    }),
  );

  // 端到端 compose & replay SSRF 拦截与放行
  let composerCalls = 0;
  const server = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/cgi-bin/status') {
      res.end(JSON.stringify({ name: 'whistle', version: '2.10.16', storage: 'ssrf-e2e' }));
      return;
    }
    if (req.url?.startsWith('/cgi-bin/get-data?ids=local-1')) {
      res.end(
        JSON.stringify({
          ec: 0,
          data: {
            data: {
              'local-1': {
                url: 'http://127.0.0.1:5173/api/hello',
                req: { method: 'GET', headers: {} },
                res: { statusCode: 200, headers: {}, body: '{"ok":true}' },
              },
            },
          },
        }),
      );
      return;
    }
    if (req.url?.startsWith('/cgi-bin/get-data?count=50')) {
      res.end(JSON.stringify({ ec: 0, data: { data: {} } }));
      return;
    }
    if (req.url?.startsWith('/cgi-bin/composer')) {
      composerCalls += 1;
      res.end(JSON.stringify({ ec: 0, res: { statusCode: 200, headers: {}, body: '{"replayed":true}' } }));
      return;
    }
    res.end(JSON.stringify({ ec: 0 }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as { port: number }).port;
  const fakeHost = {
    settings: { get: async () => ({}) },
    storage: { kv: { get: async () => [{ storage: 'ssrf-e2e', port }] } },
  };
  try {
    await assert.rejects(
      () => compose(fakeHost, { storage: 'ssrf-e2e', url: 'http://127.0.0.1:9200/probe' }, { caller: 'agent' }),
      (e: Error & { code?: string }) => e.code === 'WHISTLE_SSRF_DENIED',
    );
    await assert.rejects(
      () =>
        replay(
          fakeHost,
          { storage: 'ssrf-e2e', reqId: 'local-1', url: 'http://192.168.1.1/admin' },
          { caller: 'agent' },
        ),
      (e: Error & { code?: string }) => e.code === 'WHISTLE_SSRF_DENIED',
    );
    const allowedReplay = await replay(
      fakeHost,
      { storage: 'ssrf-e2e', reqId: 'local-1', url: 'http://127.0.0.1:5173/api/hello?v=2' },
      { caller: 'agent' },
    );
    assert.equal(allowedReplay.ok, true);
    assert.equal(composerCalls, 1);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

void test('W-07: ensureBound per-env 并发互斥锁与多环境 envsBoundTo / describe 兼容字段', async () => {
  // 1) 多环境兼容
  const envs = [
    { id: 'env-a', name: 'Env A', proxy: 'http://127.0.0.1:8910' },
    { id: 'env-b', name: 'Env B', proxy: 'http://127.0.0.1:8910' },
    { id: 'env-c', name: 'Env C', proxy: 'http://127.0.0.1:8911' },
  ];
  assert.equal(envsBoundTo(envs, 8910).length, 2);
  const desc = await describe(
    { storage: 'shared-inst', port: 8910, createdAt: '2026-01-01' },
    envs,
    null,
    { storage: 'shared-inst', version: '2.10.16' },
    {},
    { caller: 'agent' },
  );
  assert.equal(desc.environmentId, 'env-a');
  assert.equal(desc.environmentName, 'Env A');
  assert.deepEqual(desc.environmentIds, ['env-a', 'env-b']);
  assert.deepEqual(desc.environments, [
    { id: 'env-a', name: 'Env A' },
    { id: 'env-b', name: 'Env B' },
  ]);

  // 2) ensureBound 并发双调同一 environmentId，仅执行 1 次完整绑定闭环
  let getCalls = 0;
  let bindCalls = 0;
  const server = http.createServer((req, res) => {
    if (req.url === '/cgi-bin/rootca?type=pem') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('-----BEGIN CERTIFICATE-----\nSTUB\n-----END CERTIFICATE-----\n');
      return;
    }
    res.setHeader('content-type', 'application/json');
    if (req.url === '/cgi-bin/status') {
      res.end(JSON.stringify({ name: 'whistle', version: '2.10.16', storage: 'env-race' }));
      return;
    }
    if (req.url === '/cgi-bin/https-status') {
      res.end(JSON.stringify({ ec: 0, enableCapture: true, enableHttp2: true }));
      return;
    }
    if (req.url?.startsWith('/cgi-bin/rules/list')) {
      res.end(JSON.stringify({ ec: 0, allowMultipleChoice: true, list: [] }));
      return;
    }
    res.end(JSON.stringify({ ec: 0 }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as { port: number }).port;
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'warren-w3b-eb-'));
  const startingDir = path.join(tmpDir, '.startingAppData');
  await mkdir(startingDir, { recursive: true });
  await writeFile(
    path.join(startingDir, '#env-race#'),
    JSON.stringify({
      pid: process.pid,
      options: { storage: 'env-race', port, host: '127.0.0.1' },
    }),
  );
  try {
    const fakeHost = {
      settings: { get: async () => ({ whistlePath: tmpDir }) },
      storage: {
        kv: {
          get: async () => [{ storage: 'env-race', port }],
          set: async () => undefined,
        },
      },
      environment: {
        get: async (id: string) => {
          getCalls += 1;
          await new Promise((r) => setTimeout(r, 40));
          return {
            id,
            name: 'Race Env',
            status: 'stopped',
            proxy: `http://127.0.0.1:${port}`,
            storagePath: tmpDir,
          };
        },
        update: async () => {
          bindCalls += 1;
        },
        list: async () => [{ id: 'race', name: 'Race Env', status: 'stopped', proxy: `http://127.0.0.1:${port}` }],
      },
      log: { info: async () => undefined, warn: async () => undefined },
      signal: { publish: async () => undefined },
    };

    const [r1, r2] = await Promise.all([
      ensureBound(fakeHost, { environmentId: 'race' }, { caller: 'agent' }),
      ensureBound(fakeHost, { environmentId: 'race' }, { caller: 'agent' }),
    ]);
    assert.equal(
      getCalls,
      2,
      '并发双调应共享 in-flight Promise，environment.get 仅在 runEnsureBound + bindEnvironment 内各调 1 次',
    );
    assert.equal(bindCalls, 1, '并发双调同一 environmentId 仅应执行 1 次 bindEnvironment');
    assert.equal(r1.bound, true);
    assert.equal(r2.bound, true);
    assert.equal(r1.storage, 'env-race');
    assert.equal(r1.doctor?.ok, true);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(tmpDir, { recursive: true, force: true });
  }
});

void test('W3-R1 回归：compose/replay 临时 rules SSRF 拦截、disable 绕过、重复 Host、CGNAT、mapLocal/patchTraffic 守卫与 Referer/Location 脱敏', async () => {
  const inst = { storage: 'r1-sec', port: 19881 };

  // 1) assertSafeRulesWrite 拦截组合/别称 disable://
  for (const evil of [
    '* disable://cache|abort',
    '* disable://cache,abort',
    '* disable://cache&abortReq',
    '* disable://intercept',
    '* disable://ALL',
  ]) {
    assert.throws(
      () => assertSafeRulesWrite(evil, { caller: 'agent', allowLan: false }),
      (e: Error & { code?: string }) => e.code === 'WHISTLE_RULE_FORBIDDEN',
      `必须拦截 ${evil}`,
    );
  }

  // 2) 重复大小写 Host / 数组 Host 与 CGNAT 100.64.0.0/10
  assert.throws(
    () =>
      assertComposeTargetSafe({
        url: 'https://public-api.example.com/v1',
        headers: { Host: 'public-api.example.com', host: '127.0.0.1:8080' },
        instance: inst,
        caller: 'agent',
      }),
    (e: Error & { code?: string }) => e.code === 'WHISTLE_SSRF_DENIED',
  );
  assert.throws(
    () =>
      assertComposeTargetSafe({
        url: 'https://public-api.example.com/v1',
        headers: { Host: ['public-api.example.com', '127.0.0.1:8080'] },
        instance: inst,
        caller: 'agent',
      }),
    (e: Error & { code?: string }) => e.code === 'WHISTLE_SSRF_DENIED',
  );
  assert.throws(
    () => assertComposeTargetSafe({ url: 'http://100.64.0.1/internal', instance: inst, caller: 'agent' }),
    (e: Error & { code?: string }) => e.code === 'WHISTLE_SSRF_DENIED',
  );

  // 3) toSnippet 与 toCurl 对 Referer / Location URL query 秘密 100% 脱敏
  const urlLeakSession = {
    id: 'leak-1',
    url: 'https://app.example.com/callback',
    req: {
      method: 'GET',
      headers: {
        referer: 'https://idp.test/cb?access_token=TOK_REFERER_SECRET',
      },
    },
    res: {
      statusCode: 302,
      headers: {
        location: 'https://app.test/cb?code=OAUTH_CODE_SECRET&token=TOK_LOC_SECRET',
        'content-type': 'text/plain',
      },
      body: '',
    },
  };
  const curlOut = buildCurlCommand(urlLeakSession, { includeSensitive: false });
  assert.equal(curlOut.includes('TOK_REFERER_SECRET'), false);
  for (const target of ['curl', 'fetch', 'playwright-route'] as const) {
    const snip = buildSnippet(urlLeakSession, { target, includeSensitive: false });
    assert.equal(snip.snippet.includes('TOK_REFERER_SECRET'), false, `${target} 泄漏 Referer token`);
    assert.equal(snip.snippet.includes('OAUTH_CODE_SECRET'), false, `${target} 泄漏 Location code`);
    assert.equal(snip.snippet.includes('TOK_LOC_SECRET'), false, `${target} 泄漏 Location token`);
    assert.equal(snip.snippet.includes('[REDACTED]'), true, `${target} 应含 [REDACTED] 占位符`);
  }

  // 4) 端到端 mock Whistle 验证 compose/replay input.rules、mapLocal、patchTraffic 守卫及孤儿 Values 清理
  const rulesStore = new Map<string, { name: string; data: string; selected: boolean }>();
  const valuesStore = new Map<string, string>();
  const server = http.createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      res.setHeader('content-type', 'application/json');
      if (req.url === '/cgi-bin/status') {
        res.end(JSON.stringify({ name: 'whistle', version: '2.10.16', storage: 'r1-sec-e2e' }));
        return;
      }
      if (req.url?.startsWith('/cgi-bin/get-data?ids=s1')) {
        res.end(
          JSON.stringify({
            ec: 0,
            data: {
              data: {
                s1: {
                  url: 'https://safe.example.com/api',
                  req: { method: 'GET', headers: {} },
                  res: { statusCode: 200, headers: {}, body: '{}' },
                },
              },
            },
          }),
        );
        return;
      }
      if (req.url?.startsWith('/cgi-bin/rules/list')) {
        res.end(JSON.stringify({ allowMultipleChoice: true, list: [...rulesStore.values()] }));
        return;
      }
      if (req.url === '/cgi-bin/rules/project') {
        const form = new URLSearchParams(bodyStr);
        const name = form.get('name') ?? '';
        const prev = rulesStore.get(name) ?? { name, data: '', selected: false };
        if (form.has('rules')) prev.data = form.get('rules') ?? '';
        if (form.has('enable')) prev.selected = form.get('enable') === '1';
        rulesStore.set(name, prev);
        res.end(JSON.stringify({ ec: 0 }));
        return;
      }
      if (req.url === '/cgi-bin/values/add') {
        const json = JSON.parse(bodyStr) as { name: string; value: string };
        valuesStore.set(json.name, json.value);
        res.end(JSON.stringify({ ec: 0 }));
        return;
      }
      if (req.url === '/cgi-bin/values/list') {
        res.end(JSON.stringify({ ec: 0, list: [...valuesStore.entries()].map(([name, data]) => ({ name, data })) }));
        return;
      }
      if (req.url === '/cgi-bin/values/remove') {
        const json = JSON.parse(bodyStr) as { list?: string[] };
        for (const n of json.list ?? []) valuesStore.delete(n);
        res.end(JSON.stringify({ ec: 0 }));
        return;
      }
      if (req.url?.startsWith('/cgi-bin/composer')) {
        throw new Error('不应到达 composer 端点');
      }
      res.end(JSON.stringify({ ec: 0 }));
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as { port: number }).port;
  const fakeHost = {
    settings: { get: async () => ({}) },
    storage: { kv: { get: async () => [{ storage: 'r1-sec-e2e', port }] } },
    signal: { publish: async () => undefined },
  };
  try {
    // compose & replay input.rules SSRF + disable://cache|abort
    for (const [badRule, expectedCode] of [
      [`safe.com 127.0.0.1:${port}`, 'WHISTLE_SSRF_DENIED'],
      ['safe.com 169.254.169.254', 'WHISTLE_SSRF_DENIED'],
      ['safe.com file:///etc/passwd', 'WHISTLE_SSRF_DENIED'],
      ['* disable://cache|abort', 'WHISTLE_RULE_FORBIDDEN'],
    ] as const) {
      await assert.rejects(
        () =>
          compose(
            fakeHost,
            { storage: 'r1-sec-e2e', url: 'https://safe.example.com/', rules: badRule },
            { caller: 'agent' },
          ),
        (e: Error & { code?: string }) => e.code === expectedCode,
      );
      await assert.rejects(
        () => replay(fakeHost, { storage: 'r1-sec-e2e', reqId: 's1', rules: badRule }, { caller: 'agent' }),
        (e: Error & { code?: string }) => e.code === expectedCode,
      );
    }

    // mapLocal 守卫
    await assert.rejects(
      () =>
        mapLocal(
          fakeHost,
          { storage: 'r1-sec-e2e', pattern: 'safe.com', targetUrl: `http://127.0.0.1:${port}/cgi-bin/values/list` },
          { caller: 'agent' },
        ),
      (e: Error & { code?: string }) => e.code === 'WHISTLE_SSRF_DENIED',
    );
    await assert.rejects(
      () => mapLocal(fakeHost, { storage: 'r1-sec-e2e', pattern: 'whistlejs.com', targetPort: 3000 }, { caller: 'ui' }),
      (e: Error & { code?: string }) => e.code === 'WHISTLE_SSRF_DENIED',
    );
    await assert.rejects(
      () => mapLocal(fakeHost, { storage: 'r1-sec-e2e', pattern: 'safe.com', localDir: '/etc' }, { caller: 'agent' }),
      (e: Error & { code?: string }) => e.code === 'PATH_DENIED',
    );
    await assert.rejects(
      () =>
        mapLocal(
          fakeHost,
          { storage: 'r1-sec-e2e', pattern: 'safe.com', localDir: path.join(os.homedir(), '.ssh') },
          { caller: 'agent' },
        ),
      (e: Error & { code?: string }) => e.code === 'PATH_DENIED',
    );

    // patchTraffic 守卫 + 孤儿 Values 自动清理
    await assert.rejects(
      () =>
        patchTraffic(
          fakeHost,
          { storage: 'r1-sec-e2e', pattern: 'http://169.254.169.254/latest/', resCors: true },
          { caller: 'agent' },
        ),
      (e: Error & { code?: string }) => e.code === 'WHISTLE_SSRF_DENIED',
    );
    await assert.rejects(
      () =>
        patchTraffic(
          fakeHost,
          { storage: 'r1-sec-e2e', pattern: 'safe.example.com', reqHeaders: { Host: `127.0.0.1:${port}` } },
          { caller: 'agent' },
        ),
      (e: Error & { code?: string }) => e.code === 'WHISTLE_SSRF_DENIED',
    );
    const p1 = await patchTraffic(
      fakeHost,
      {
        storage: 'r1-sec-e2e',
        pattern: 'https://api.example.com/clean',
        reqHeaders: { 'x-one': '1' },
        resMerge: { a: 1 },
      },
      { caller: 'agent' },
    );
    assert.equal(p1.valueNames.length, 2);
    const p2 = await patchTraffic(
      fakeHost,
      {
        storage: 'r1-sec-e2e',
        pattern: 'https://api.example.com/clean',
        resHeaders: { 'x-two': '2' },
      },
      { caller: 'agent' },
    );
    assert.equal(p2.valueNames.length, 1);
    assert.equal(
      p1.valueNames.some((oldName: string) => valuesStore.has(oldName)),
      false,
      '旧孤儿 warren-patch-* Value 必须被自动清理',
    );
    assert.equal(valuesStore.has(p2.valueNames[0]), true);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

void test('W3-R1 回归：跨环境并发 ensureBound 串行建 2 个真实 Whistle 实例零撞车、零丢记录、零孤儿进程', async () => {
  const tmpRoot = await mkdtemp(path.join(tmpdirPick(), 'warren-w3b-race-'));
  const kvStore = new Map<string, unknown>();
  const envMap = new Map<
    string,
    { id: string; name: string; status: string; proxy: string | null; storagePath: string }
  >([
    ['env-a', { id: 'env-a', name: 'Env A', status: 'stopped', proxy: null, storagePath: path.join(tmpRoot, 'env-a') }],
    ['env-b', { id: 'env-b', name: 'Env B', status: 'stopped', proxy: null, storagePath: path.join(tmpRoot, 'env-b') }],
  ]);
  await mkdir(path.join(tmpRoot, 'env-a'), { recursive: true });
  await mkdir(path.join(tmpRoot, 'env-b'), { recursive: true });
  const fakeHost = {
    settings: {
      get: async () => ({ whistlePath: tmpRoot, portBase: String(19600 + Math.floor(Math.random() * 200)) }),
    },
    storage: {
      kv: {
        get: async (k: string) => kvStore.get(k) ?? [],
        set: async (k: string, v: unknown) => {
          kvStore.set(k, v);
        },
      },
    },
    environment: {
      get: async (id: string) => envMap.get(id) ?? null,
      update: async ({ id, proxy }: { id: string; proxy: string | null }) => {
        const cur = envMap.get(id);
        if (cur) cur.proxy = proxy;
      },
      list: async () => [...envMap.values()],
    },
    log: { info: async () => undefined, warn: async () => undefined },
    signal: { publish: async () => undefined },
  };
  const createdStorages: string[] = [];
  const createdPids: number[] = [];
  try {
    const [resA, resB] = await Promise.all([
      ensureBound(fakeHost, { environmentId: 'env-a' }, { caller: 'agent' }),
      ensureBound(fakeHost, { environmentId: 'env-b' }, { caller: 'agent' }),
    ]);
    createdStorages.push(resA.storage, resB.storage);
    assert.equal(resA.bound, true);
    assert.equal(resB.bound, true);
    assert.notEqual(resA.storage, resB.storage);
    assert.notEqual(resA.port, resB.port);
    const saved = (kvStore.get('instances') as Array<{ storage: string; port: number; pid?: number }>) ?? [];
    for (const item of saved) {
      if (typeof item.pid === 'number' && item.pid > 1) createdPids.push(item.pid);
    }
    assert.equal(saved.length, 2, 'KV 必须完整保留 2 条实例记录');
    assert.deepEqual(saved.map((i) => i.storage).sort(), ['env-env-a', 'env-env-b']);
  } finally {
    for (const storage of createdStorages) {
      await removeInstance(fakeHost, { storage }, { caller: 'agent' }).catch((err: unknown) => {
        console.warn('[w3b-race cleanup]', err);
      });
    }
    for (const pid of createdPids) {
      let alive = true;
      try {
        process.kill(pid, 0);
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException).code === 'ESRCH') alive = false;
      }
      assert.equal(alive, false, `Whistle 进程 pid=${pid} 应已被彻底清理至 ESRCH`);
    }
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

function tmpdirPick(): string {
  return os.tmpdir();
}

void test('W3-R2 回归：Seat 1 R2 全部 19 条 Whistle 穿透向量硬断言拦截与相对路径 OAuth code 脱敏', async () => {
  const inst = { storage: 'r2-redteam', port: 8901 };

  // 1) R2-P0-1: parseTargetEndpoint 必须拒绝无 scheme 的 host:port / user:pass@host:port
  assert.equal(parseTargetEndpoint('localhost:8901'), null);
  assert.equal(parseTargetEndpoint('user:pass@127.0.0.1:8901'), null);
  assert.equal(parseTargetEndpoint('whistlejs.com:80'), null);
  assert.equal(parseTargetEndpoint('//169.254.169.254/latest/meta-data/')?.host, '169.254.169.254');

  // 2) R2-P0-1 & R2-P0-2: 14 条临时规则 SSRF 绕过向量全拦截
  const ruleVectors: Array<{ label: string; rule: string; caller: 'agent' | 'ui' }> = [
    { label: 'host-localhost-self', rule: 'public.com host://localhost:8901', caller: 'agent' },
    { label: 'proxy-localhost-self', rule: 'public.com proxy://localhost:8901', caller: 'agent' },
    { label: 'proxy-userinfo-self', rule: 'public.com proxy://user:pass@127.0.0.1:8901', caller: 'agent' },
    { label: 'proxy-userinfo-loopback', rule: 'public.com proxy://user:pass@127.0.0.1:8080', caller: 'agent' },
    { label: 'proto-relative-imds', rule: 'public.com //169.254.169.254/latest/meta-data/', caller: 'agent' },
    { label: 'reqHeaders-json-self', rule: 'public.com reqHeaders://({"Host":"127.0.0.1:8901"})', caller: 'agent' },
    { label: 'reqHeaders-json-imds', rule: 'public.com reqHeaders://({"host":"169.254.169.254"})', caller: 'agent' },
    { label: 'reqHeaders-json-loopback', rule: 'public.com reqHeaders://({"Host":"127.0.0.1:8080"})', caller: 'agent' },
    { label: 'reqHeaders-eq-self', rule: 'public.com reqHeaders://Host=127.0.0.1:8901', caller: 'agent' },
    { label: 'reqHeaders-json-self-ui', rule: 'public.com reqHeaders://({"Host":"127.0.0.1:8901"})', caller: 'ui' },
    { label: 'host-value-indirection', rule: 'public.com host://{evil_val}', caller: 'ui' },
    { label: 'proxy-value-indirection', rule: 'public.com proxy://{evil_val}', caller: 'ui' },
    { label: 'reqHeaders-value-indirection', rule: 'public.com reqHeaders://{evil_val}', caller: 'ui' },
    { label: 'disable-value-indirection', rule: 'public.com disable://{evil_disable}', caller: 'agent' },
    {
      label: 'headerReplace-req-host-self',
      rule: 'public.com headerReplace://req.host:/.*/=127.0.0.1:8901',
      caller: 'agent',
    },
    {
      label: 'headerReplace-req-host-imds',
      rule: 'public.com headerReplace://req.host:/public.com/=169.254.169.254',
      caller: 'ui',
    },
  ];
  for (const vec of ruleVectors) {
    assert.throws(
      () => assertTemporaryRulesSafe(vec.rule, { instance: inst, caller: vec.caller }),
      (e: Error & { code?: string }) => e.code === 'WHISTLE_SSRF_DENIED',
      `必须拦截 ${vec.label}: ${vec.rule}`,
    );
  }

  // 3) R2-P0-1: mapLocal / patchTraffic pattern & target 拦截 localhost:8901 / whistlejs.com:80
  assert.throws(
    () => assertNotAdminImdsOrSelfPort('localhost:8901', inst, 'mapLocal'),
    (e: Error & { code?: string }) => e.code === 'WHISTLE_SSRF_DENIED',
  );
  assert.throws(
    () => assertNotAdminImdsOrSelfPort('whistlejs.com:80', inst, 'mapLocal'),
    (e: Error & { code?: string }) => e.code === 'WHISTLE_SSRF_DENIED',
  );
  assert.throws(
    () => assertPatternNotAdminOrImds('localhost:8901', inst, 'patchTraffic'),
    (e: Error & { code?: string }) => e.code === 'WHISTLE_SSRF_DENIED',
  );

  // 4) R2-P1-1: assertSafeRulesWrite 拦截 disable://abort/ 与 disable://{evil}
  for (const badDisable of [
    'public.com disable://abort/',
    'public.com disable://(abort/)',
    'public.com disable://abort.',
    'public.com disable://{evil_disable}',
    'public.com disable://cache|abort/',
  ]) {
    assert.throws(
      () => assertSafeRulesWrite(badDisable, { caller: 'agent', allowLan: false }),
      (e: Error & { code?: string }) => e.code === 'WHISTLE_RULE_FORBIDDEN',
      `必须拦截 ${badDisable}`,
    );
  }

  // 5) R2-P2-1: 相对路径 URL 头（x-original-url: /cb?code=ORIG_CODE&token=ORIG_TOK）脱敏
  const relSession = {
    id: 'rel-1',
    url: 'https://app.example.com/api',
    req: {
      method: 'GET',
      headers: {
        'x-original-url': '/cb?code=ORIG_CODE&token=ORIG_TOK',
      },
    },
    res: {
      statusCode: 200,
      headers: {
        'content-type': 'text/plain',
        'x-original-url': '/cb?code=RES_ORIG_CODE&token=RES_ORIG_TOK',
      },
      body: '',
    },
  };
  for (const target of ['curl', 'fetch', 'playwright-route'] as const) {
    const out = buildSnippet(relSession, { target, includeSensitive: false });
    assert.equal(out.snippet.includes('ORIG_CODE'), false, `${target} 泄漏相对路径 req code`);
    assert.equal(out.snippet.includes('ORIG_TOK'), false, `${target} 泄漏相对路径 req token`);
    assert.equal(out.snippet.includes('RES_ORIG_CODE'), false, `${target} 泄漏相对路径 res code`);
    assert.equal(out.snippet.includes('RES_ORIG_TOK'), false, `${target} 泄漏相对路径 res token`);
    assert.equal(out.snippet.includes('[REDACTED]'), true, `${target} 应含 [REDACTED]`);
  }
});
