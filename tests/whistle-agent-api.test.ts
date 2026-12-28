import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  AGENT_ENDPOINTS,
  agentApiFor,
  callAgentApi,
  isAgentApiVersion,
  resolveAgentMethod,
} from '../plugins/whistle/agent-api.mjs';
import hostPlugin from '../plugins/whistle/host.mjs';
import { agent, agentStatus, requireLiveAgentInstance } from '../plugins/whistle/lib/traffic.mjs';

const ROOT = path.join(import.meta.dirname, '..');
const manifest = path.join(ROOT, 'plugins', 'whistle', 'package.json');

test('官方能力清单覆盖 network/rules/values/plugins/HTTPS 与 2.10.16 createUrl', () => {
  assert.equal(isAgentApiVersion('2.10.6'), false);
  assert.equal(isAgentApiVersion('2.10.7'), true);
  assert.equal(isAgentApiVersion('2.10.12'), true);
  assert.equal(isAgentApiVersion('2.10.16'), true);
  for (const method of [
    'network.getStatus',
    'network.getSessions',
    'network.getFrames',
    'network.request',
    'network.saveSessions',
    'rules.getStatus',
    'rules.getList',
    'rules.get',
    'rules.add',
    'rules.select',
    'rules.unselect',
    'values.getList',
    'values.get',
    'values.add',
    'values.remove',
    'values.rename',
    'plugins.getStatus',
    'plugins.getList',
    'plugins.get',
    'isEnabledHTTPS',
    'setEnableHTTPS',
    'getRootCA',
    'createFile',
    'getFile',
    'createUrl',
  ]) {
    assert.ok((AGENT_ENDPOINTS as Record<string, readonly string[]>)[method], method);
  }
});

test('resolveAgentMethod 支持无点平铺写法与命名空间别名路由', () => {
  for (const [input, canonical, group] of [
    ['isEnabledHTTPS', 'isEnabledHTTPS', 'https'],
    ['https.isEnabled', 'isEnabledHTTPS', 'https'],
    ['setEnableHTTPS', 'setEnableHTTPS', 'https'],
    ['https.setEnabled', 'setEnableHTTPS', 'https'],
    ['getRootCA', 'getRootCA', 'https'],
    ['https.getRootCA', 'getRootCA', 'https'],
    ['createFile', 'createFile', 'files'],
    ['files.create', 'createFile', 'files'],
    ['getFile', 'getFile', 'files'],
    ['files.get', 'getFile', 'files'],
    ['createUrl', 'createUrl', 'network'],
    ['network.createUrl', 'createUrl', 'network'],
    ['values.remove', 'values.remove', 'values'],
    ['values.rename', 'values.rename', 'values'],
  ]) {
    const resolved = resolveAgentMethod(input);
    assert.ok(resolved, `无法解析方法 ${input}`);
    assert.equal(resolved.canonical, canonical);
    assert.equal(resolved.group, group);
  }
  assert.equal(resolveAgentMethod('nonExistentMethod'), null);
});

test('插件暴露 agent / agentStatus，并与 RPC 共用同一派发表', async () => {
  const data = JSON.parse(await readFile(manifest, 'utf8')).warren;
  assert.equal(typeof (hostPlugin as Record<string, unknown>).agent, 'function');
  assert.equal(typeof (hostPlugin.rpc as Record<string, unknown>).agent, 'function');
  assert.equal(typeof (hostPlugin as Record<string, unknown>).agentStatus, 'function');
  assert.equal(typeof (hostPlugin.rpc as Record<string, unknown>).agentStatus, 'function');
  assert.equal(
    data.contributes.commands.some((item: { name: string }) => item.name === 'agent'),
    true,
  );
  assert.equal(
    data.contributes.commands.some((item: { name: string }) => item.name === 'agentStatus'),
    true,
  );
  assert.equal(data.contributes.rpc.includes('agent'), true);
  assert.equal(data.contributes.rpc.includes('agentStatus'), true);
});

test('Agent API 使用隔离 HOME、版本门槛校验并精准路由到实例端口', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'warren-whistle-api-test-'));
  const seenRequests: Array<{ url: string; method: string }> = [];
  let reportedVersion = '2.10.16';

  const server = http.createServer((req, res) => {
    seenRequests.push({ url: req.url || '/', method: req.method || 'GET' });
    res.setHeader('content-type', 'application/json');
    if (req.url === '/cgi-bin/status') {
      res.end(JSON.stringify({ version: reportedVersion, storage: 'iso-a' }));
      return;
    }
    if (req.url === '/cgi-bin/rules/list') {
      res.end(
        JSON.stringify({
          ec: 0,
          list: [{ name: 'warren', data: 'a.test 127.0.0.1:9000', selected: true }],
        }),
      );
      return;
    }
    if (req.url === '/cgi-bin/rules/status') {
      res.end(JSON.stringify({ ec: 0, count: 1 }));
      return;
    }
    if (req.url === '/cgi-bin/plugins/status') {
      res.end(JSON.stringify({ ec: 0, count: 0 }));
      return;
    }
    if (req.url === '/cgi-bin/is-enabled-https') {
      res.end(JSON.stringify({ enabled: true }));
      return;
    }
    res.end(JSON.stringify({ ec: 0, items: [{ id: 's1' }] }));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const port = address.port;

  const homeLog = path.join(dir, 'home-log.json');
  const stubApiFile = path.join(dir, 'api-stub.cjs');
  const stubW2Script = path.join(dir, 'stub-w2.cjs');

  await writeFile(
    stubApiFile,
    `module.exports = {
      network: { getStatus() {}, getSessions() {} },
      rules: { getList() {}, getStatus() {} },
      plugins: { getStatus() {} },
      isEnabledHTTPS() {},
    };`,
  );
  await writeFile(
    stubW2Script,
    `const fs = require('node:fs');
    fs.writeFileSync(process.env.STUB_HOME_LOG, JSON.stringify({ home: process.env.HOME, argv: process.argv.slice(2) }));
    process.stdout.write(process.env.STUB_API_FILE);`,
  );

  const isolatedHomeDir = path.join(os.tmpdir(), 'warren-whistle-api-iso-a-999999');

  try {
    const api = agentApiFor(
      { storage: 'iso-a', port, pid: 999_999, specialAuth: 'tok-xyz' },
      {
        file: process.execPath,
        prefixArgs: [stubW2Script],
        env: { STUB_HOME_LOG: homeLog, STUB_API_FILE: stubApiFile },
        display: 'stub-w2',
        source: 'test',
      },
    );

    const rules = await api.rules.getList();
    assert.deepEqual(rules, [{ name: 'warren', value: 'a.test 127.0.0.1:9000', selected: true }]);
    assert.equal(seenRequests[0]?.url, '/cgi-bin/status');
    assert.equal(seenRequests[1]?.url, '/cgi-bin/rules/list');

    const w2Call = JSON.parse(await readFile(homeLog, 'utf8')) as { home: string; argv: string[] };
    assert.deepEqual(w2Call.argv, ['root', 'bin/api']);
    assert.notEqual(w2Call.home, os.homedir());
    const clientPid = await readFile(path.join(w2Call.home, '.whistle_client.pid'), 'utf8');
    assert.equal(clientPid, `999999,127.0.0.1,${port},tok-xyz\n`);

    reportedVersion = '2.10.6';
    await assert.rejects(
      () => api.network.getStatus(),
      (error: Error & { code?: string }) => error.code === 'WHISTLE_API_VERSION',
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(isolatedHomeDir, { recursive: true, force: true });
    await rm(dir, { recursive: true, force: true });
  }
});

test('Agent API 端到端通过 traffic.mjs 调用内置 Whistle（别名解析与规则脱敏）', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'warren-whistle-traffic-agent-'));
  const server = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/cgi-bin/status') {
      res.end(JSON.stringify({ name: 'whistle', version: '2.10.16', storage: 'live-e2e' }));
      return;
    }
    if (req.url === '/cgi-bin/rules/list') {
      res.end(
        JSON.stringify({ ec: 0, list: [{ name: 'warren', data: 'secret.test 127.0.0.1:9000', selected: true }] }),
      );
      return;
    }
    if (req.url === '/cgi-bin/rules/status') {
      res.end(JSON.stringify({ ec: 0, activeCount: 1 }));
      return;
    }
    if (req.url === '/cgi-bin/plugins/status') {
      res.end(JSON.stringify({ ec: 0, count: 0 }));
      return;
    }
    if (req.url === '/cgi-bin/is-enabled-https') {
      res.end(JSON.stringify({ enabled: true }));
      return;
    }
    res.end(JSON.stringify({ ec: 0 }));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as { port: number }).port;
  const whistleDir = path.join(dir, 'whistle-root');
  const startingDir = path.join(whistleDir, '.startingAppData');
  await mkdir(startingDir, { recursive: true });
  await writeFile(
    path.join(startingDir, '#live-e2e#'),
    JSON.stringify({ pid: process.pid, options: { storage: 'live-e2e', port } }),
  );
  const isolatedHome = path.join(os.tmpdir(), `warren-whistle-api-live-e2e-${process.pid}`);

  const fakeHost = {
    settings: { get: async () => ({ whistlePath: whistleDir }) },
    log: { warn: async () => undefined },
    storage: {
      kv: {
        get: async () => [{ storage: 'live-e2e', port, startingDataDir: whistleDir }],
      },
    },
  };

  try {
    const viaAlias = await agent(fakeHost, { storage: 'live-e2e', method: 'https.isEnabled' });
    assert.equal(viaAlias.method, 'isEnabledHTTPS');
    assert.equal(viaAlias.result, true);

    const redactedRules = await agent(fakeHost, { storage: 'live-e2e', method: 'rules.getList' });
    assert.deepEqual(redactedRules.result, [{ name: 'warren', value: '', selected: true }]);

    const fullRules = await agent(fakeHost, {
      storage: 'live-e2e',
      method: 'rules.getList',
      includeValues: true,
    });
    assert.deepEqual(fullRules.result, [{ name: 'warren', value: 'secret.test 127.0.0.1:9000', selected: true }]);

    const summary = await agentStatus(fakeHost, { storage: 'live-e2e' });
    assert.equal(summary.https, true);
    assert.equal((summary.status as { storage: string }).storage, 'live-e2e');

    // CF-P0-08: Agent 通道禁止调用写/发包方法，UI 通道 LAN 模式写规则受 assertSafeRulesWrite 保护
    for (const forbidden of ['rules.add', 'rules.select', 'network.request', 'values.add', 'setEnableHTTPS']) {
      await assert.rejects(
        () =>
          agent(
            fakeHost,
            { storage: 'live-e2e', method: forbidden, args: [{ name: 'x', value: '* disable://abort' }] },
            { caller: 'agent' },
          ),
        (err: Error & { code?: string }) => err.code === 'WHISTLE_AGENT_METHOD_FORBIDDEN',
        `Agent 必须禁止调用 ${forbidden}`,
      );
    }
    const lanHost = {
      ...fakeHost,
      settings: { get: async () => ({ whistlePath: whistleDir, allowLanListen: true }) },
    };
    await assert.rejects(
      () =>
        agent(
          lanHost,
          { storage: 'live-e2e', method: 'rules.add', args: [{ name: 'bad', value: '* disable://abort' }] },
          { caller: 'ui' },
        ),
      (err: Error & { code?: string }) => err.code === 'WHISTLE_RULE_FORBIDDEN',
    );
    await assert.rejects(
      () =>
        agent(
          lanHost,
          {
            storage: 'live-e2e',
            method: 'rules.add',
            args: [{ name: 'bad-empty-value', value: '', data: '* disable://abort' }],
          },
          { caller: 'ui' },
        ),
      (err: Error & { code?: string }) => err.code === 'WHISTLE_RULE_FORBIDDEN',
    );
    await assert.rejects(
      () =>
        agent(
          lanHost,
          {
            storage: 'live-e2e',
            method: 'network.request',
            args: [{ url: 'http://169.254.169.254/latest/meta-data/' }],
          },
          { caller: 'ui' },
        ),
      (err: Error & { code?: string }) => err.code === 'WHISTLE_SSRF_DENIED',
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(isolatedHome, { recursive: true, force: true });
    await rm(dir, { recursive: true, force: true });
  }
});

test('Agent API 使用已验证 live pid，不依赖 startingData 注册表', async () => {
  const api = agentApiFor(
    { storage: 'live-instance', port: 8933, pid: 20_505 },
    {
      file: '/definitely/missing/whistle.js',
      prefixArgs: [],
      env: {},
      display: 'missing-test-w2',
      source: 'test',
    },
  );

  await assert.rejects(
    () => api.network.getStatus(),
    (error: Error & { code?: string }) => {
      assert.notEqual(error.code, 'WHISTLE_API_INSTANCE_UNKNOWN');
      assert.equal(error.code, 'WHISTLE_API_LOAD_FAILED');
      return true;
    },
  );
});

test('Agent API 只接受同 storage 存活实例与有效 pid', () => {
  const instance = { storage: 'live-instance', port: 8933 };
  assert.deepEqual(requireLiveAgentInstance(instance, { storage: 'live-instance' }, 20_505), {
    ...instance,
    pid: 20_505,
  });
  assert.throws(
    () => requireLiveAgentInstance(instance, { storage: 'other-instance' }, 20_505),
    (error: Error & { code?: string }) => error.code === 'WHISTLE_INSTANCE_MISMATCH',
  );
  assert.throws(
    () => requireLiveAgentInstance(instance, { storage: 'live-instance' }, null),
    (error: Error & { code?: string }) => error.code === 'WHISTLE_API_INSTANCE_UNKNOWN',
  );
});

void test('callAgentApi 表驱动路由覆盖全动作（rules/values/plugins/https/files/network/createUrl）与未知动作报错', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'warren-whistle-api-routes-'));
  const recorded: Array<{ url: string; method: string; body: string }> = [];
  const server = http.createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const body = Buffer.concat(chunks).toString('utf8');
      recorded.push({ url: req.url || '/', method: req.method || 'GET', body });
      if (req.url === '/cgi-bin/status') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ version: '2.10.16', storage: 'route-all' }));
        return;
      }
      if (req.url === '/cgi-bin/rootca') {
        res.setHeader('content-type', 'text/plain');
        res.end('-----BEGIN CERTIFICATE-----\nSTUB\n-----END CERTIFICATE-----\n');
        return;
      }
      if (req.url?.startsWith('/cgi-bin/temp/create')) {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ ec: 0, filepath: '/temp/abc123.json' }));
        return;
      }
      if (req.url?.startsWith('/cgi-bin/temp/get')) {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ ec: 0, value: 'hello-file' }));
        return;
      }
      if (req.url?.startsWith('/cgi-bin/rules/value')) {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ ec: 0, value: 'rule-body' }));
        return;
      }
      if (req.url?.startsWith('/cgi-bin/rules/is-multi-select')) {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ ec: 0, multiSelect: true }));
        return;
      }
      if (req.url?.startsWith('/cgi-bin/values/list')) {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ ec: 0, list: [{ name: 'k1', data: 'v1' }] }));
        return;
      }
      if (req.url?.startsWith('/cgi-bin/values/value')) {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ ec: 0, value: 'v1' }));
        return;
      }
      if (req.url?.startsWith('/cgi-bin/plugins/disable-plugin')) {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ ec: 0, exists: true }));
        return;
      }
      if (req.url?.startsWith('/cgi-bin/plugins/plugin')) {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ ec: 0, plugin: { name: 'demo' } }));
        return;
      }
      if (req.url?.startsWith('/cgi-bin/saved/sessions')) {
        assert.equal(req.method, 'GET', 'network.getSavedSessions 必须发送 HTTP GET 请求');
        const { gzipSync } = await import('node:zlib');
        res.setHeader('content-type', 'application/octet-stream');
        res.end(gzipSync(JSON.stringify([{ id: 'saved-1' }])));
        return;
      }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ec: 0, enabled: true }));
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as { port: number }).port;
  const stubApiFile = path.join(dir, 'api-all-stub.cjs');
  const stubW2Script = path.join(dir, 'stub-w2-all.cjs');
  await writeFile(
    stubApiFile,
    `module.exports = {
      network: { getStatus(){}, getSessions(){}, getFrames(){}, request(){}, saveSessions(){}, getSavedSessions(){}, abort(){} },
      rules: { getStatus(){}, getList(){}, get(){}, add(){}, select(){}, unselect(){}, moveToTop(){}, isMultiSelect(){}, setMultiSelect(){}, setLaterFirst(){}, turnOn(){}, turnOff(){} },
      values: { getList(){}, get(){}, add(){} },
      plugins: { getStatus(){}, getList(){}, get(){}, select(){}, unselect(){}, turnOn(){}, turnOff(){} },
      isEnabledHTTPS(){}, setEnableHTTPS(){}, getRootCA(){}, createFile(){}, getFile(){}, createUrl(){}
    };`,
  );
  await writeFile(stubW2Script, `process.stdout.write(process.env.STUB_API_FILE);`);
  const isolatedHomeDir = path.join(os.tmpdir(), 'warren-whistle-api-route-all-888888');
  const inst = { storage: 'route-all', port, pid: 888_888 };
  const w2 = {
    file: process.execPath,
    prefixArgs: [stubW2Script],
    env: { STUB_API_FILE: stubApiFile },
    display: 'stub-w2-all',
    source: 'test',
  };

  try {
    await assert.rejects(
      () => callAgentApi(inst, w2, 'unknown.action'),
      (err: Error & { code?: string }) => err.code === 'WHISTLE_API_METHOD_UNKNOWN',
    );
    assert.equal(await callAgentApi(inst, w2, 'rules.get', 'warren'), 'rule-body');
    assert.equal(await callAgentApi(inst, w2, 'rules.isMultiSelect'), true);
    assert.equal(await callAgentApi(inst, w2, 'rules.select', 'g1'), true);
    assert.equal(await callAgentApi(inst, w2, 'rules.unselect'), true);
    assert.equal(await callAgentApi(inst, w2, 'rules.moveToTop', 'g1'), true);
    assert.equal(await callAgentApi(inst, w2, 'rules.setMultiSelect', true), true);
    assert.equal(await callAgentApi(inst, w2, 'rules.setLaterFirst', true), true);
    assert.equal(await callAgentApi(inst, w2, 'rules.turnOn'), true);
    assert.equal(await callAgentApi(inst, w2, 'rules.turnOff'), true);
    assert.deepEqual(await callAgentApi(inst, w2, 'values.getList'), [{ name: 'k1', value: 'v1' }]);
    assert.equal(await callAgentApi(inst, w2, 'values.get', 'k1'), 'v1');
    assert.equal(await callAgentApi(inst, w2, 'values.add', 'k1', 'v2'), true);
    assert.equal(await callAgentApi(inst, w2, 'values.remove', ['k1']), true);
    assert.equal(await callAgentApi(inst, w2, 'values.rename', 'k1', 'k2'), true);
    assert.deepEqual(await callAgentApi(inst, w2, 'plugins.get', 'demo'), { name: 'demo' });
    assert.equal(await callAgentApi(inst, w2, 'plugins.select', 'demo'), true);
    assert.equal(await callAgentApi(inst, w2, 'plugins.unselect', 'demo'), true);
    assert.equal(await callAgentApi(inst, w2, 'plugins.turnOn'), true);
    assert.equal(await callAgentApi(inst, w2, 'plugins.turnOff'), true);
    assert.equal(await callAgentApi(inst, w2, 'setEnableHTTPS', true), true);
    assert.match(String(await callAgentApi(inst, w2, 'getRootCA')), /BEGIN CERTIFICATE/);
    assert.equal(await callAgentApi(inst, w2, 'createFile', 'payload'), '/temp/abc123.json');
    assert.equal(await callAgentApi(inst, w2, 'getFile', 'abc123.json'), 'hello-file');
    assert.deepEqual(await callAgentApi(inst, w2, 'network.getSavedSessions', { filename: 'snap', count: 5 }), [
      { id: 'saved-1' },
    ]);
    assert.equal(await callAgentApi(inst, w2, 'createUrl', []), `http://127.0.0.1:${port}/`);
    assert.equal(
      await callAgentApi(inst, w2, 'createUrl', [{ id: 's1' }]),
      `http://127.0.0.1:${port}/#network?dataUrl=abc123.json`,
    );
    const hash64 = 'a'.repeat(64);
    assert.equal(
      await callAgentApi(inst, w2, 'createUrl', `/temp/${hash64}.json`),
      `http://127.0.0.1:${port}/#network?dataUrl=${hash64}`,
    );
    assert.ok(recorded.some((r) => r.url.startsWith('/cgi-bin/rules/value?name=warren')));
    assert.ok(recorded.some((r) => r.url.startsWith('/cgi-bin/values/remove') && r.body.includes('"list":["k1"]')));
    assert.ok(
      recorded.some((r) => r.url.startsWith('/cgi-bin/plugins/disable-plugin') && r.body.includes('"disabled":1')),
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(isolatedHomeDir, { recursive: true, force: true });
    await rm(dir, { recursive: true, force: true });
  }
});

void test('Full Access 下 Whistle 写与调试约束放宽，IMDS/管理端口仍硬拒', async () => {
  const { effectiveWhistleWriteCaller } = await import('../plugins/whistle/lib/shared.mjs');
  const { assertReplayTargetSafe, assertTemporaryRulesSafe } = await import('../plugins/whistle/lib/net-safety.mjs');
  assert.equal(effectiveWhistleWriteCaller({ caller: 'agent' }), 'agent');
  assert.equal(effectiveWhistleWriteCaller({ caller: 'agent', accessMode: 'standard' }), 'agent');
  assert.equal(effectiveWhistleWriteCaller({ caller: 'agent', accessMode: 'full-access' }), 'ui');

  const inst = { storage: 'demo', port: 8901 };
  const faCaller = effectiveWhistleWriteCaller({ caller: 'agent', accessMode: 'full-access' });
  // standard 下拒改写至回环与 {value} 模板
  assert.throws(
    () =>
      assertReplayTargetSafe({
        origUrl: 'https://example.test/api',
        finalUrl: 'http://127.0.0.1:3000/api',
        instance: inst,
        caller: 'agent',
      }),
    { code: 'WHISTLE_SSRF_DENIED' },
  );
  assert.throws(
    () => assertTemporaryRulesSafe('example.test file://{mock.json}', { instance: inst, caller: 'agent' }),
    { code: 'WHISTLE_SSRF_DENIED' },
  );

  // full-access 下放宽本地调试与模板，但 IMDS 与自身管理端口仍硬拒
  assert.doesNotThrow(() =>
    assertReplayTargetSafe({
      origUrl: 'https://example.test/api',
      finalUrl: 'http://127.0.0.1:3000/api',
      instance: inst,
      caller: faCaller,
    }),
  );
  assert.doesNotThrow(() =>
    assertTemporaryRulesSafe('example.test file://{mock.json}', { instance: inst, caller: faCaller }),
  );
  assert.throws(
    () =>
      assertReplayTargetSafe({
        origUrl: 'https://example.test/api',
        finalUrl: 'http://169.254.169.254/latest/meta-data/',
        instance: inst,
        caller: faCaller,
      }),
    { code: 'WHISTLE_SSRF_DENIED' },
  );
  assert.throws(
    () =>
      assertReplayTargetSafe({
        origUrl: 'https://example.test/api',
        finalUrl: 'http://127.0.0.1:8901/cgi-bin/status',
        instance: inst,
        caller: faCaller,
      }),
    { code: 'WHISTLE_SSRF_DENIED' },
  );
});
