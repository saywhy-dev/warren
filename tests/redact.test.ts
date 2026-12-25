import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { hasProxyCredentials, redactEnvironmentProxy, stripProxyCredentials } from '../src/shared/redact.ts';
import { newTabPage } from '../src/main/newtab.ts';
import { runDoctor } from '../src/main/doctor.ts';
import { captureEvidence } from '../src/main/evidence.ts';
import { sanitizeWorkspaceEnvDto } from '../src/main/env/workspace-stream.ts';
import { dispatchHostRead } from '../src/main/plugins/host-read.ts';
import { toPluginEnvironment } from '../src/main/plugins/api/environment.ts';
import { netCapabilities } from '../src/main/plugins/api/net.ts';
import { envRpcEndpoints } from '../src/main/rpc/env.ts';
import type { Environment } from '../src/shared/types.ts';

function makeEnv(proxy?: string): Environment {
  const now = new Date().toISOString();
  return {
    id: 'env-cred',
    name: 'Credentialed Env',
    status: 'running',
    storagePath: '/tmp/nonexistent-env-cred',
    proxy,
    createdBy: 'human',
    headed: true,
    owner: 'human',
    order: 0,
    activeSpaceId: 'person',
    spaces: [],
    tabs: [],
    createdAt: now,
    updatedAt: now,
  };
}

void test('stripProxyCredentials & hasProxyCredentials：全协议、IPv6、无 scheme 及畸形串 fail-closed', () => {
  assert.equal(stripProxyCredentials(undefined), undefined);
  assert.equal(stripProxyCredentials(null), undefined);
  assert.equal(stripProxyCredentials(''), '');
  assert.equal(stripProxyCredentials('http://user:[REDACTED]@127.0.0.1:8899'), 'http://127.0.0.1:8899');
  assert.equal(stripProxyCredentials('http://user:[REDACTED]@127.0.0.1:8899/'), 'http://127.0.0.1:8899');
  assert.equal(stripProxyCredentials('https://token@proxy.example:8443'), 'https://proxy.example:8443');
  assert.equal(stripProxyCredentials('socks5://alice:[REDACTED]@127.0.0.1:1080'), 'socks5://127.0.0.1:1080');
  assert.equal(stripProxyCredentials('socks4://alice@127.0.0.1:1080'), 'socks4://127.0.0.1:1080');
  assert.equal(stripProxyCredentials('http://u:[REDACTED]@[::1]:8080'), 'http://[::1]:8080');
  assert.equal(stripProxyCredentials('http://127.0.0.1:8899'), 'http://127.0.0.1:8899');
  // 无 scheme 或畸形但含 '@'：fail-closed 剥离凭据
  assert.equal(stripProxyCredentials('alice:[REDACTED]@proxy.example:8080'), 'proxy.example:8080');
  assert.equal(stripProxyCredentials('http://user:[REDACTED]@proxy.example:99999/foo'), 'http://proxy.example:99999');

  // Whistle loopbackPortOf 兼容性（new URL 解析）
  const parsed = new URL(stripProxyCredentials('http://u:[REDACTED]@127.0.0.1:8899')!);
  assert.equal(parsed.hostname, '127.0.0.1');
  assert.equal(Number(parsed.port), 8899);

  assert.equal(hasProxyCredentials('http://user:[REDACTED]@127.0.0.1:8080'), true);
  assert.equal(hasProxyCredentials('https://token@proxy.example:8443'), true);
  assert.equal(hasProxyCredentials('alice:[REDACTED]@proxy.example:8080'), true);
  assert.equal(hasProxyCredentials('http://127.0.0.1:8080'), false);
  assert.equal(hasProxyCredentials(undefined), false);
});

void test('redactEnvironmentProxy 不修改原对象并标记 hasProxyCredentials', () => {
  const raw = makeEnv('http://user:[REDACTED]@127.0.0.1:8080');
  const redacted = redactEnvironmentProxy(raw);
  assert.equal(raw.proxy, 'http://user:[REDACTED]@127.0.0.1:8080');
  assert.equal(redacted.proxy, 'http://127.0.0.1:8080');
  assert.equal(redacted.hasProxyCredentials, true);
});

void test('全部对外出口（newtab / doctor / rpc / workspace-stream / evidence / host-read / plugin-api）均不泄露代理账密', async () => {
  const rawProxy = 'http://alice:SECRET_CANARY_PW@127.0.0.1:8080';
  const rawEnv = makeEnv(rawProxy);
  const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'warren-redact-test-'));
  const prevHome = process.env.WARREN_HOME;
  process.env.WARREN_HOME = tmpHome;

  try {
    // 1. newtab.ts
    const html = newTabPage(rawEnv);
    assert.ok(!html.includes('SECRET_CANARY_PW'));
    assert.ok(!html.includes('alice:'));
    assert.ok(html.includes('127.0.0.1:8080'));

    // 2. doctor.ts
    const fakeManager = {
      list: () => [rawEnv],
      get: () => rawEnv,
      create: () => rawEnv,
      update: async () => rawEnv,
      start: async () => rawEnv,
      moveToGroup: () => rawEnv,
      netRules: () => ({ rules: [], hits: 0, recording: false, replaying: false }),
      netHits: () => [],
      consoleEntries: () => [],
      networkEntries: () => [],
      controllerFor: () => ({
        currentUrl: () => 'https://example.test',
        title: async () => 'Example',
        snapshot: async () => [],
        info: async () => ({ url: 'https://example.test', title: 'Example' }),
        screenshot: async () => ({ path: undefined, bytes: 0, sha256: '' }),
      }),
      selected: rawEnv.id,
    };
    const doctor = await runDoctor(fakeManager as never, rawEnv.id);
    assert.ok(!JSON.stringify(doctor).includes('SECRET_CANARY_PW'));
    assert.ok(!JSON.stringify(doctor).includes('alice:'));

    // 3. rpc/env.ts（list / get / create / update / start / egress / moveToGroup）
    const makeCtx = (params: Record<string, unknown>) =>
      ({
        deps: { manager: fakeManager, store: { get: () => rawEnv } },
        params,
        space: 'person',
        str: (k: string) => {
          const val = params[k];
          return typeof val === 'string' ? val : '';
        },
        optStr: (k: string) => (typeof params[k] === 'string' ? (params[k] as string) : undefined),
      }) as never;

    for (const [name, params] of [
      ['env.list', {}],
      ['env.get', { id: rawEnv.id }],
      ['env.create', { id: 'new-env', proxy: rawProxy }],
      ['env.update', { id: rawEnv.id, proxy: rawProxy }],
      ['env.start', { id: rawEnv.id }],
      ['env.egress', { id: rawEnv.id }],
      ['env.moveToGroup', { id: rawEnv.id, groupId: 'g1' }],
    ] as const) {
      const result = await envRpcEndpoints[name].handler(makeCtx({ ...params }));
      const serialized = JSON.stringify(result);
      assert.ok(!serialized.includes('SECRET_CANARY_PW'), `${name} 泄露了代理密码`);
      assert.ok(!serialized.includes('alice:'), `${name} 泄露了代理用户名`);
    }

    // 4. workspace-stream.ts
    const wsDto = sanitizeWorkspaceEnvDto(rawEnv);
    assert.equal(wsDto.proxy, 'http://127.0.0.1:8080');
    assert.equal(wsDto.hasProxyCredentials, true);

    // 5. evidence.ts
    const ev = await captureEvidence(fakeManager as never, rawEnv.id, { screenshot: false });
    assert.ok(!JSON.stringify(ev.manifest).includes('SECRET_CANARY_PW'));
    assert.ok(!JSON.stringify(ev.manifest).includes('alice:'));

    // 6. plugins/host-read.ts
    const readList = await dispatchHostRead(
      { manager: fakeManager as never, require: () => undefined },
      'environment.list',
      undefined,
      [],
    );
    assert.equal((readList as Array<{ proxy?: string }>)[0]?.proxy, 'http://127.0.0.1:8080');
    assert.ok(!JSON.stringify(readList).includes('SECRET_CANARY_PW'));

    // 7. plugins/api/environment.ts
    const pluginEnv = toPluginEnvironment(rawEnv);
    assert.equal(pluginEnv.proxy, 'http://127.0.0.1:8080');
    assert.equal(pluginEnv.hasProxyCredentials, true);
    assert.ok(!JSON.stringify(pluginEnv).includes('SECRET_CANARY_PW'));

    // 8. plugins/api/net.ts: PLUGIN_FETCH_PROXY_FORBIDDEN 错误消息零账密泄露
    await assert.rejects(
      async () =>
        netCapabilities['net.fetch'].handler(
          {
            deps: {
              pluginId: 'com.untrusted.other',
              manager: fakeManager as never,
              require: () => undefined,
              net: {} as never,
            } as never,
            text: (v: unknown) => (typeof v === 'string' ? v : ''),
          } as never,
          'http://example.com',
          { environmentId: rawEnv.id },
        ),
      (err: Error & { code?: string }) => {
        assert.equal(err.code, 'PLUGIN_FETCH_PROXY_FORBIDDEN');
        assert.ok(!err.message.includes('SECRET_CANARY_PW'), `错误消息泄露密码: ${err.message}`);
        assert.ok(!err.message.includes('alice:'), `错误消息泄露用户名: ${err.message}`);
        assert.ok(err.message.includes('127.0.0.1:8080'));
        return true;
      },
    );
  } finally {
    if (prevHome === undefined) delete process.env.WARREN_HOME;
    else process.env.WARREN_HOME = prevHome;
    await fs.rm(tmpHome, { recursive: true, force: true });
  }
});
