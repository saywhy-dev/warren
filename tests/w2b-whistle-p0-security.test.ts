import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import hostPlugin from '../plugins/whistle/host.mjs';
import { agentApiFor, cleanupIsolatedAgentHomes } from '../plugins/whistle/agent-api.mjs';
import {
  buildInternalAuthHeaders,
  buildLanShadowRules,
  buildStartArgs,
  cleanupLanGuardFiles,
  clearLanCredentialsMemory,
  consumeOneTimeLanHint,
  generateLanCredentials,
  inspectBinding,
  readSpecialAuthForPort,
  stripLanSecrets,
  writeLanGuardFiles,
} from '../plugins/whistle/lib/lan-guard.mjs';
import {
  isSensitiveHeader,
  isSensitiveJsonKey,
  redactAgentResult,
  redactErrorText,
  redactFrameItem,
  redactJson,
  redactSessionObject,
  redactStringSecrets,
  redactUrl,
} from '../plugins/whistle/lib/redact.mjs';
import { loadOfficialRuleBuilder, ruleCompose } from '../plugins/whistle/lib/rule-compose.mjs';
import {
  exportData,
  guardExportDirectory,
  resolveSafeExportFile,
  toCurl,
} from '../plugins/whistle/lib/traffic-export.mjs';
import { compose, replay } from '../plugins/whistle/lib/traffic-replay.mjs';
import { clampAgentTrafficInput, trafficDetail, trafficSummary } from '../plugins/whistle/lib/traffic-summary.mjs';
import { call, callJson, resolveW2, runW2, whistleEnv } from '../plugins/whistle/lib/w2-client.mjs';
import { isWhistleProcessCommand, stopInstanceWithWatchdog } from '../plugins/whistle/lib/watchdog.mjs';
import { stopInstance, unbindEnvironment } from '../plugins/whistle/lib/instances.mjs';
import { setRule } from '../plugins/whistle/lib/rules-presets.mjs';
import { doctor } from '../plugins/whistle/lib/traffic.mjs';

const requireCjs = createRequire(import.meta.url);

const SECRET_COOKIE = 'sid=ultra_secret_cookie_val_999';
const SECRET_JWT =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U';
const SECRET_API_KEY = 'sk-live-secret-api-key-8888';
const SECRET_PWD = 'superSecretPass123!';
const SECRET_BASIC = 'dXNlcjpzdXBlclNlY3JldA==';

function assertNoSecrets(payload: unknown, label: string) {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
  for (const needle of ['ultra_secret_cookie_val_999', SECRET_JWT, SECRET_API_KEY, SECRET_PWD, SECRET_BASIC]) {
    assert.equal(text.includes(needle), false, `[${label}] 泄漏了原始秘密: ${needle.slice(0, 12)}...`);
  }
}

void test('W-01: 默认启动参数锁定 127.0.0.1 + --no-prev-options；LAN 模式四重护栏与凭据隔离', async () => {
  const loopbackArgs = buildStartArgs({ storage: 'dev-a', port: 8901, allowLan: false });
  assert.deepEqual(loopbackArgs, ['start', '-H', '127.0.0.1', '--no-prev-options', '-S', 'dev-a', '-p', '8901']);

  const dir = await mkdtemp(path.join(os.tmpdir(), 'warren-w2b-lan-'));
  try {
    const creds = generateLanCredentials();
    assert.ok(creds.username.length >= 10);
    assert.ok(creds.password.length >= 20);
    assert.ok(creds.specialAuth.length >= 24);

    const { shadowRulesFile, configFile } = writeLanGuardFiles(dir, 'lan-a', 8912, creds);
    const lanArgs = buildStartArgs({
      storage: 'lan-a',
      port: 8912,
      allowLan: true,
      creds,
      shadowRulesFile,
      configFile,
    });
    assert.ok(lanArgs.includes('-H') && lanArgs[lanArgs.indexOf('-H') + 1] === '0.0.0.0');
    assert.ok(lanArgs.includes('--no-prev-options'));
    assert.equal(lanArgs.includes('-n'), false, 'CLI argv 不得包含 -n 明文用户名');
    assert.equal(lanArgs.includes('-w'), false, 'CLI argv 不得包含 -w 明文密码');
    assert.equal(lanArgs.includes(creds.password), false, 'CLI argv 不得包含密码');
    assert.ok(lanArgs.includes('-r') && lanArgs[lanArgs.indexOf('-r') + 1] === shadowRulesFile);
    assert.ok(lanArgs.includes('--config') && lanArgs[lanArgs.indexOf('--config') + 1] === configFile);

    const shadow = buildLanShadowRules(8912);
    for (const token of [
      '127',
      'localhost',
      '\\[::1\\]',
      '169\\.254',
      '100\\.100\\.100\\.200',
      'fd00:ec2::254',
      'metadata',
      'whistlejs\\.com',
      'wproxy\\.org',
      'rootca\\.pro',
      'enable://abort',
      'includeFilter://remoteAddress:!',
    ]) {
      assert.ok(shadow.includes(token), `影子规则缺少防护模式 ${token}`);
    }
    assert.equal(shadow.includes('clientIp:!'), false, '不得再使用可被 XFF 伪造的 clientIp');

    // 一次性 UI 凭据提示仅可消费一次，Agent 通道剥离
    const hint1 = consumeOneTimeLanHint('lan-a');
    assert.equal(hint1?.username, creds.username);
    assert.equal(consumeOneTimeLanHint('lan-a'), null);
    const stripped = stripLanSecrets({
      storage: 'lan-a',
      lanUsername: creds.username,
      lanPassword: creds.password,
      specialAuth: creds.specialAuth,
    });
    assert.equal('lanUsername' in stripped, false);
    assert.equal('lanPassword' in stripped, false);
    assert.equal('specialAuth' in stripped, false);

    // 模拟 .startingAppData 绑定检查 + specialAuth 自动注入
    const startingDir = path.join(dir, '.startingAppData');
    await mkdir(startingDir, { recursive: true });
    await writeFile(
      path.join(startingDir, '#lan-a#'),
      JSON.stringify({
        pid: process.pid,
        options: {
          storage: 'lan-a',
          port: 8912,
          host: '0.0.0.0',
          username: creds.username,
          password: creds.password,
          shadowRules: shadowRulesFile,
          specialAuth: creds.specialAuth,
        },
      }),
    );
    const binding = inspectBinding({ storage: 'lan-a', port: 8912 }, { whistlePath: dir }, dir);
    assert.equal(binding.boundHost, '0.0.0.0');
    assert.equal(binding.loopbackOnly, false);
    assert.equal(binding.lanProtected, true);

    assert.equal(readSpecialAuthForPort(8912, { whistlePath: dir }, 'lan-a', dir), creds.specialAuth);
    const headers = buildInternalAuthHeaders(8912, {}, { whistlePath: dir }, 'lan-a', dir) as Record<string, string>;
    assert.equal(headers['x-whistle-special-auth'], creds.specialAuth);

    // 真实 HTTP 验证：无 specialAuth 返 401，插件 internal call 带 x-whistle-special-auth 返 200
    const authServer = http.createServer((req, res) => {
      if (req.headers['x-whistle-special-auth'] !== creds.specialAuth) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ec: 0, name: 'whistle', storage: 'lan-auth', version: '2.10.16' }));
    });
    await new Promise<void>((resolve) => authServer.listen(0, '127.0.0.1', () => resolve()));
    const authPort = (authServer.address() as { port: number }).port;
    try {
      const unauth = await fetch(`http://127.0.0.1:${authPort}/cgi-bin/status`);
      assert.equal(unauth.status, 401);

      const authStart = path.join(startingDir, '#lan-auth#');
      await writeFile(
        authStart,
        JSON.stringify({
          pid: process.pid,
          options: { storage: 'lan-auth', port: authPort, host: '0.0.0.0', specialAuth: creds.specialAuth },
        }),
      );
      readSpecialAuthForPort(authPort, { whistlePath: dir }, 'lan-auth', dir);
      const okRes = await call(authPort, '/cgi-bin/status');
      assert.equal(okRes.status, 200);
      const jsonRes = await callJson(authPort, '/cgi-bin/status');
      assert.equal(jsonRes.ec, 0);
    } finally {
      await new Promise<void>((resolve) => authServer.close(() => resolve()));
    }

    cleanupLanGuardFiles(dir, 'lan-a');
    assert.equal(existsSync(shadowRulesFile), false);
    assert.equal(existsSync(configFile), false);
  } finally {
    clearLanCredentialsMemory();
    await rm(dir, { recursive: true, force: true });
  }
});

void test('W-02: 全链路脱敏引擎 + 全出口 0 原始秘密残留（含 base64 / 表单 / URL / frames / errors / rules / values）', async () => {
  // 白名单放行与敏感键拦截
  assert.equal(isSensitiveHeader('Authorization'), true);
  assert.equal(isSensitiveHeader('x-openai-api-key'), true);
  assert.equal(isSensitiveHeader('x-whistle-special-auth'), true);
  assert.equal(isSensitiveHeader('content-type'), false);
  assert.equal(isSensitiveJsonKey('token_type'), false);
  assert.equal(isSensitiveJsonKey('total_tokens'), false);
  assert.equal(isSensitiveJsonKey('client_secret'), true);

  // URL / String / JSON / Session / Frame / Error
  assertNoSecrets(
    redactUrl(`https://user:${SECRET_PWD}@api.test/v1?access_token=${SECRET_JWT}&api_key=${SECRET_API_KEY}&ok=1`),
    'redactUrl',
  );
  assertNoSecrets(
    redactStringSecrets(`user=alice&password=${encodeURIComponent(SECRET_PWD)}`, 'application/x-www-form-urlencoded'),
    'redactForm',
  );
  assertNoSecrets(redactStringSecrets(`Authorization: Bearer ${SECRET_JWT}\nCookie: ${SECRET_COOKIE}`), 'redactHdrStr');
  assertNoSecrets(redactStringSecrets(`Basic ${SECRET_BASIC}`), 'redactBasic');
  assertNoSecrets(redactJson({ token_type: 'Bearer', total_tokens: 42, access_token: SECRET_JWT }), 'redactJson');
  assert.equal((redactJson({ token_type: 'Bearer', total_tokens: 42 }) as { total_tokens: number }).total_tokens, 42);

  const rawSession = {
    id: 's-1',
    url: `https://api.test/login?token=${SECRET_JWT}`,
    startTime: 1000,
    endTime: 1200,
    req: {
      method: 'POST',
      headers: {
        cookie: SECRET_COOKIE,
        authorization: `Bearer ${SECRET_JWT}`,
        'x-api-key': SECRET_API_KEY,
        'content-type': 'application/x-www-form-urlencoded',
      },
      base64: Buffer.from(`user=alice&password=${encodeURIComponent(SECRET_PWD)}`).toString('base64'),
      size: 64,
    },
    res: {
      statusCode: 200,
      headers: { 'set-cookie': SECRET_COOKIE, 'content-type': 'application/json' },
      base64: Buffer.from(JSON.stringify({ token: SECRET_JWT, ok: true })).toString('base64'),
      size: 128,
    },
  };
  const redactedSess = redactSessionObject(rawSession);
  assertNoSecrets(redactedSess, 'redactSessionObject');
  assertNoSecrets(Buffer.from(redactedSess.req.base64, 'base64').toString('utf8'), 'redactedReqBase64');
  assertNoSecrets(Buffer.from(redactedSess.res.base64, 'base64').toString('utf8'), 'redactedResBase64');

  const frame = {
    frameId: 'f1',
    text: `{"authorization":"Bearer ${SECRET_JWT}","cookie":"${SECRET_COOKIE}"}`,
    base64: Buffer.from(`password=${SECRET_PWD}&api_key=${SECRET_API_KEY}`).toString('base64'),
    bin: Buffer.from(`Basic ${SECRET_BASIC}`).toString('base64'),
  };
  const safeFrame = redactFrameItem(frame);
  assertNoSecrets(safeFrame, 'redactFrameItem');
  assertNoSecrets(Buffer.from(safeFrame.base64, 'base64').toString('utf8'), 'frameBase64');
  assertNoSecrets(Buffer.from(safeFrame.bin, 'base64').toString('utf8'), 'frameBin');
  assertNoSecrets(redactAgentResult([rawSession, frame]), 'redactAgentResult');
  assertNoSecrets(
    redactErrorText(
      `FAIL https://api.test?token=${SECRET_JWT} Authorization: Bearer ${SECRET_JWT} password=${SECRET_PWD}`,
    ),
    'redactErrorText',
  );

  // 端到端通过 hostPlugin Agent 通道调用全出口
  const exportDir = await mkdtemp(path.join(os.tmpdir(), 'warren-w2b-export-'));
  const server = http.createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      res.setHeader('content-type', 'application/json');
      if (req.url === '/cgi-bin/status') {
        res.end(JSON.stringify({ name: 'whistle', version: '2.10.16', storage: 'sec-e2e' }));
        return;
      }
      if (req.url?.startsWith('/cgi-bin/get-data')) {
        res.end(JSON.stringify({ ec: 0, data: { data: { 's-1': rawSession }, newIds: ['s-1'] } }));
        return;
      }
      if (req.url?.startsWith('/cgi-bin/get-frames')) {
        res.end(JSON.stringify({ ec: 0, frames: [frame] }));
        return;
      }
      if (req.url?.startsWith('/cgi-bin/composer')) {
        res.end(JSON.stringify({ ec: 0, res: rawSession.res }));
        return;
      }
      if (req.url?.startsWith('/cgi-bin/rules/list')) {
        res.end(
          JSON.stringify({
            ec: 0,
            allowMultipleChoice: true,
            list: [
              { name: 'warren', data: `api.test reqHeaders://(Authorization: Bearer ${SECRET_JWT})`, selected: true },
            ],
          }),
        );
        return;
      }
      if (req.url?.startsWith('/cgi-bin/rules/value')) {
        res.end(JSON.stringify({ ec: 0, value: `api.test reqHeaders://(x-api-key: ${SECRET_API_KEY})` }));
        return;
      }
      if (req.url?.startsWith('/cgi-bin/values/list')) {
        res.end(
          JSON.stringify({
            ec: 0,
            list: [{ name: 'secret.json', data: JSON.stringify({ password: SECRET_PWD, apiKey: SECRET_API_KEY }) }],
          }),
        );
        return;
      }
      if (req.url?.startsWith('/cgi-bin/values/value')) {
        res.end(JSON.stringify({ ec: 0, value: JSON.stringify({ token: SECRET_JWT, cookie: SECRET_COOKIE }) }));
        return;
      }
      if (req.url?.startsWith('/cgi-bin/sessions/export')) {
        const params = new URLSearchParams(bodyStr);
        const sessionsText = params.get('sessions') || '';
        assertNoSecrets(sessionsText, 'sessionsExportBeforeUpload');
        res.setHeader('content-type', 'application/octet-stream');
        res.end(Buffer.from(sessionsText, 'utf8'));
        return;
      }
      res.end(JSON.stringify({ ec: 0, em: `err password=${SECRET_PWD} Bearer ${SECRET_JWT}` }));
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as { port: number }).port;
  const fakeHost = {
    settings: { get: async () => ({}) },
    environment: { list: async () => [] },
    log: { info: async () => undefined, warn: async () => undefined },
    storage: { kv: { get: async () => [{ storage: 'sec-e2e', port }] } },
  };
  const agentCtx = { host: fakeHost, caller: 'agent' };

  try {
    assertNoSecrets(
      await hostPlugin.traffic({ ...agentCtx, input: { storage: 'sec-e2e', includeSensitive: true } }),
      'traffic',
    );
    assertNoSecrets(
      await hostPlugin.trafficSummary({ ...agentCtx, input: { storage: 'sec-e2e', includeSensitive: true } }),
      'trafficSummary',
    );
    assertNoSecrets(
      await hostPlugin.trafficDetail({
        ...agentCtx,
        input: { storage: 'sec-e2e', reqId: 's-1', includeSensitive: true },
      }),
      'trafficDetail',
    );
    assertNoSecrets(
      await hostPlugin.frames({ ...agentCtx, input: { storage: 'sec-e2e', reqId: 's-1', includeSensitive: true } }),
      'frames',
    );
    assertNoSecrets(
      await hostPlugin.rules({ ...agentCtx, input: { storage: 'sec-e2e', includeSensitive: true } }),
      'rules',
    );
    assertNoSecrets(
      await hostPlugin.ruleGet({ ...agentCtx, input: { storage: 'sec-e2e', name: 'warren', includeSensitive: true } }),
      'ruleGet',
    );
    assertNoSecrets(
      await hostPlugin.valueList({
        ...agentCtx,
        input: { storage: 'sec-e2e', includeValues: true, includeSensitive: true },
      }),
      'valueList',
    );
    assertNoSecrets(
      await hostPlugin.valueGet({
        ...agentCtx,
        input: { storage: 'sec-e2e', name: 'secret.json', includeSensitive: true },
      }),
      'valueGet',
    );

    const curlOut = await toCurl(fakeHost, { storage: 'sec-e2e', reqId: 's-1' });
    assertNoSecrets(curlOut.url, 'toCurl.url');
    assertNoSecrets(curlOut.curl, 'toCurl.curl');

    const compOut = await compose(fakeHost, {
      storage: 'sec-e2e',
      url: `https://api.test/submit?api_key=${SECRET_API_KEY}`,
      method: 'POST',
      headers: { authorization: `Bearer ${SECRET_JWT}` },
      data: `user=a&password=${SECRET_PWD}`,
    });
    assertNoSecrets(compOut.url, 'compose.url');
    assertNoSecrets(compOut.request, 'compose.request');
    assertNoSecrets(compOut.response, 'compose.response');

    const exported = await exportData(
      fakeHost,
      { storage: 'sec-e2e', type: 'har', directory: exportDir, includeSensitive: true },
      { caller: 'agent' },
    );
    assert.equal(exported.sensitiveIncluded, false);
    assertNoSecrets(await readFile(exported.file, 'utf8'), 'exportedHarFile');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(exportDir, { recursive: true, force: true });
  }
});

void test('W-02 OD-5: guardExportDirectory 双轨物理隔离与软链 TOCTOU 防护', async () => {
  const tmpSub = await mkdtemp(path.join(os.tmpdir(), 'warren-w2b-dual-'));
  const prevHome = process.env.WARREN_HOME;
  const fakeWarrenHome = path.join(tmpSub, 'warren-home');
  process.env.WARREN_HOME = fakeWarrenHome;
  const artifactsWhistle = path.join(fakeWarrenHome, 'artifacts', 'whistle');
  const coreDir = path.join(fakeWarrenHome, 'core');
  await mkdir(artifactsWhistle, { recursive: true });
  await mkdir(coreDir, { recursive: true });

  try {
    // Agent 白名单：允许 artifacts/whistle 与 os.tmpdir() 严格子目录
    assert.ok(guardExportDirectory(artifactsWhistle, 'agent'));
    assert.ok(guardExportDirectory(tmpSub, 'agent'));
    // Agent 硬拒 os.tmpdir() 根目录、core、桌面、.ssh
    assert.throws(
      () => guardExportDirectory(os.tmpdir(), 'agent'),
      (e: Error & { code?: string }) => e.code === 'PATH_DENIED',
    );
    assert.throws(
      () => guardExportDirectory(coreDir, 'agent'),
      (e: Error & { code?: string }) => e.code === 'PATH_DENIED',
    );
    assert.throws(
      () => guardExportDirectory(path.join(os.homedir(), 'Desktop'), 'agent'),
      (e: Error & { code?: string }) => e.code === 'PATH_DENIED',
    );
    assert.throws(
      () => guardExportDirectory(path.join(os.homedir(), '.ssh'), 'agent'),
      (e: Error & { code?: string }) => e.code === 'PATH_DENIED',
    );

    // 软链逃逸：在 tmpSub 下软链到 ~/.ssh
    const evilLink = path.join(tmpSub, 'evil-link');
    await symlink(path.join(os.homedir(), '.ssh'), evilLink);
    assert.throws(
      () => guardExportDirectory(evilLink, 'agent'),
      (e: Error & { code?: string }) => e.code === 'PATH_DENIED',
    );
    assert.throws(
      () => guardExportDirectory(evilLink, 'ui'),
      (e: Error & { code?: string }) => e.code === 'PATH_DENIED',
    );

    // 悬空软链逃逸：目标必然不存在的 ~/.ssh/nonexistent-dangling-sub（含不存在子目录后缀）
    const danglingLink = path.join(tmpSub, 'dangling-link');
    await symlink(path.join(os.homedir(), '.ssh', 'nonexistent-dangling-sub'), danglingLink);
    assert.throws(
      () => guardExportDirectory(danglingLink, 'agent'),
      (e: Error & { code?: string }) => e.code === 'PATH_DENIED',
    );
    assert.throws(
      () => guardExportDirectory(danglingLink, 'ui'),
      (e: Error & { code?: string }) => e.code === 'PATH_DENIED',
    );
    assert.throws(
      () => guardExportDirectory(path.join(danglingLink, 'nested'), 'agent'),
      (e: Error & { code?: string }) => e.code === 'PATH_DENIED',
    );
    assert.throws(
      () => guardExportDirectory(path.join(danglingLink, 'nested'), 'ui'),
      (e: Error & { code?: string }) => e.code === 'PATH_DENIED',
    );

    // 多级嵌套悬空软链：link1 -> link2 -> ~/.ssh/nonexist
    const nestedDangling2 = path.join(tmpSub, 'nested-dangling-2');
    const nestedDangling1 = path.join(tmpSub, 'nested-dangling-1');
    await symlink(path.join(os.homedir(), '.ssh', 'nonexist'), nestedDangling2);
    await symlink(nestedDangling2, nestedDangling1);
    assert.throws(
      () => guardExportDirectory(nestedDangling1, 'agent'),
      (e: Error & { code?: string }) => e.code === 'PATH_DENIED',
    );
    assert.throws(
      () => guardExportDirectory(nestedDangling1, 'ui'),
      (e: Error & { code?: string }) => e.code === 'PATH_DENIED',
    );

    // 经符号链接父目录访问相对悬空软链与相对自循环软链（P1-1）
    const safeDir = path.join(tmpSub, 'safe');
    const whSubDir = path.join(fakeWarrenHome, 'sub');
    await mkdir(safeDir, { recursive: true });
    await mkdir(whSubDir, { recursive: true });
    const aliasLink = path.join(safeDir, 'alias');
    await symlink(whSubDir, aliasLink);
    await symlink('../core/nonexist', path.join(whSubDir, 'rel-dangling'));
    await symlink('../sub/rel-self', path.join(whSubDir, 'rel-self'));
    for (const relTarget of [
      path.join(aliasLink, 'rel-dangling'),
      path.join(aliasLink, 'rel-dangling', 'child'),
      path.join(aliasLink, 'rel-self'),
    ]) {
      assert.throws(
        () => guardExportDirectory(relTarget, 'agent'),
        (e: Error & { code?: string }) => e.code === 'PATH_DENIED',
      );
      assert.throws(
        () => guardExportDirectory(relTarget, 'ui'),
        (e: Error & { code?: string }) => e.code === 'PATH_DENIED',
      );
    }

    // 循环软链防护：loopA <-> loopB 及 self -> self（含中间路径段，P1-2）
    const loopA = path.join(tmpSub, 'loop-a');
    const loopB = path.join(tmpSub, 'loop-b');
    const selfLoop = path.join(tmpSub, 'self-loop');
    await symlink(loopB, loopA);
    await symlink(loopA, loopB);
    await symlink(selfLoop, selfLoop);
    for (const loopTarget of [loopA, path.join(loopA, 'child'), selfLoop, path.join(selfLoop, 'child')]) {
      assert.throws(
        () => guardExportDirectory(loopTarget, 'agent'),
        (e: Error & { code?: string }) => e.code === 'PATH_DENIED',
      );
      assert.throws(
        () => guardExportDirectory(loopTarget, 'ui'),
        (e: Error & { code?: string }) => e.code === 'PATH_DENIED',
      );
    }

    // 中间路径段为普通文件（P2-1）：抛 PATH_DENIED 而非原生 ENOTDIR
    const regularFile = path.join(tmpSub, 'regular-file');
    await writeFile(regularFile, 'not a dir');
    assert.throws(
      () => guardExportDirectory(path.join(regularFile, 'child'), 'agent'),
      (e: Error & { code?: string }) => e.code === 'PATH_DENIED',
    );
    assert.throws(
      () => guardExportDirectory(path.join(regularFile, 'child'), 'ui'),
      (e: Error & { code?: string }) => e.code === 'PATH_DENIED',
    );

    // resolveSafeExportFile 拒绝悬空符号链接目标文件、循环软链目录与无扩展名自动补 .har 命中悬空软链
    const danglingFile = path.join(tmpSub, 'dangling-export.har');
    const danglingNoExtFile = path.join(tmpSub, 'dangling-no-ext.har');
    await symlink(path.join(os.homedir(), '.ssh', 'nonexistent-target.har'), danglingFile);
    await symlink(path.join(os.homedir(), '.ssh', 'nonexistent-no-ext.har'), danglingNoExtFile);
    assert.throws(
      () => resolveSafeExportFile(tmpSub, 'dangling-export.har', 'st', 'har', 'har'),
      (e: Error & { code?: string }) => e.code === 'PATH_DENIED',
    );
    assert.throws(
      () => resolveSafeExportFile(tmpSub, 'dangling-no-ext', 'st', 'har', 'har'),
      (e: Error & { code?: string }) => e.code === 'PATH_DENIED',
    );
    assert.throws(
      () => resolveSafeExportFile(loopA, 'out.har', 'st', 'har', 'har'),
      (e: Error & { code?: string }) => e.code === 'PATH_DENIED',
    );

    // UI 黑名单：硬拒 artifacts/whistle、core、当前代码仓、.ssh
    assert.throws(
      () => guardExportDirectory(artifactsWhistle, 'ui'),
      (e: Error & { code?: string }) => e.code === 'PATH_DENIED',
    );
    assert.throws(
      () => guardExportDirectory(coreDir, 'ui'),
      (e: Error & { code?: string }) => e.code === 'PATH_DENIED',
    );
    assert.throws(
      () => guardExportDirectory(process.cwd(), 'ui'),
      (e: Error & { code?: string }) => e.code === 'PATH_DENIED',
    );
    assert.throws(
      () => guardExportDirectory(path.join(os.homedir(), '.ssh'), 'ui'),
      (e: Error & { code?: string }) => e.code === 'PATH_DENIED',
    );
    // UI 允许非仓非受保护的用户目录（如临时子目录）
    assert.ok(guardExportDirectory(tmpSub, 'ui'));
  } finally {
    if (prevHome === undefined) delete process.env.WARREN_HOME;
    else process.env.WARREN_HOME = prevHome;
    await rm(tmpSub, { recursive: true, force: true });
  }
});

void test('W-03: 冻结 w2 stop 且先删 .startingAppData 后，Watchdog 在 <=1200ms 内 SIGKILL 至 ESRCH + unbind 清 CA + bundled 零子进程', async () => {
  // 启动一个忽略 SIGTERM 的真实子进程，模拟僵死 whistle 进程
  const child = spawn(
    process.execPath,
    ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 10000); // whistle-stub -S stuck-inst"],
    { stdio: 'ignore' },
  );
  const childPid = child.pid!;
  assert.ok(childPid > 1);
  const startMs = Date.now();
  try {
    const res = await stopInstanceWithWatchdog({
      instance: { storage: 'stuck-inst', port: 19988, pid: childPid },
      whistleRootDir: path.join(os.tmpdir(), 'non-existent-starting-dir'),
      runStop: async () => new Promise(() => undefined), // 永不返回
      probeAlive: async () => false,
      totalBudgetMs: 1200,
      stopTimeoutMs: 450,
      termWaitMs: 250,
      verifyCommand: false,
    });
    const elapsed = Date.now() - startMs;
    assert.equal(res.stopped, true);
    assert.equal(res.escalatedToKill, true);
    assert.deepEqual(res.remainingPids, []);
    assert.ok(elapsed <= 1200, `Watchdog 耗时超出 1200ms 上限: ${elapsed}ms`);
    assert.throws(
      () => process.kill(childPid, 0),
      (err: NodeJS.ErrnoException) => err.code === 'ESRCH',
    );
  } finally {
    try {
      process.kill(childPid, 'SIGKILL');
    } catch (err) {
      assert.equal((err as NodeJS.ErrnoException).code, 'ESRCH');
    }
  }

  // unbindEnvironment 清理 trusted-ca.pem
  const envDir = await mkdtemp(path.join(os.tmpdir(), 'warren-w2b-ca-'));
  try {
    const caPath = path.join(envDir, 'trusted-ca.pem');
    await writeFile(caPath, '-----BEGIN CERTIFICATE-----\nSTUB\n-----END CERTIFICATE-----\n');
    await unbindEnvironment(
      {
        environment: {
          get: async () => ({ id: 'e-ca', name: 'CA Test', storagePath: envDir }),
          update: async () => undefined,
          list: async () => [],
        },
        settings: { get: async () => ({}) },
        storage: { kv: { get: async () => [] } },
        log: { info: async () => undefined },
      },
      { environmentId: 'e-ca' },
    );
    assert.equal(existsSync(caPath), false, 'unbind 应清理 trusted-ca.pem');
  } finally {
    await rm(envDir, { recursive: true, force: true });
  }

  // bundled agent-api 零子进程 / 零 /tmp 目录创建
  const w2 = await resolveW2({ settings: { get: async () => ({}) }, log: { warn: async () => undefined } });
  assert.equal(w2.source, 'bundled');
  const bundledApi = agentApiFor({ storage: 'bundled-zero', port: 19987, pid: process.pid }, w2);
  await assert.rejects(() => bundledApi.network.getStatus());
  assert.equal(existsSync(path.join(os.tmpdir(), `warren-whistle-api-bundled-zero-${process.pid}`)), false);
  cleanupIsolatedAgentHomes();
});

void test('W-04 & W-05: 离线 ruleCompose 零触碰 .whistle_client.pid；trafficSummary < 4KB；Agent payloadLimit=0 被强钳位', async () => {
  const prevHome = process.env.HOME;
  const fakeHome = await mkdtemp(path.join(os.tmpdir(), 'warren-w2b-pid-check-'));
  process.env.HOME = fakeHome;
  try {
    const builder = loadOfficialRuleBuilder(null);
    assert.equal(typeof builder.createRule, 'function');
    const composed = await ruleCompose(
      { settings: { get: async () => ({}) }, log: { warn: async () => undefined } },
      {
        patterns: [
          { name: 'url', value: 'api.example.com/v1' },
          { name: 'm', value: 'POST' },
        ],
        operations: [{ name: 'resBody', value: { ok: true, mode: 'offline' }, inline: true }, 'statusCode://200'],
      },
    );
    assert.equal(composed.offline, true);
    assert.match(composed.rules, /api\.example\.com\/v1/);
    assert.match(composed.rules, /includeFilter:\/\/m:POST/);
    assert.match(composed.rules, /statusCode:\/\/200/);
    assert.equal(Object.keys(composed.values).length, 1);
    assert.equal(
      existsSync(path.join(fakeHome, '.whistle_client.pid')),
      false,
      '离线 ruleCompose 严禁写入 .whistle_client.pid',
    );
  } finally {
    process.env.HOME = prevHome;
    await rm(fakeHome, { recursive: true, force: true });
  }

  // payloadLimit 强钳位
  assert.equal(clampAgentTrafficInput({ payloadLimit: 0, count: 999 }, { caller: 'agent' }).payloadLimit, 256);
  assert.equal(clampAgentTrafficInput({ payloadLimit: -10, count: 999 }, { caller: 'agent' }).payloadLimit, 256);
  assert.equal(clampAgentTrafficInput({ payloadLimit: 999999, count: 999 }, { caller: 'agent' }).count, 50);
  assert.equal(clampAgentTrafficInput({ payloadLimit: 999999 }, { caller: 'agent' }).payloadLimit, 32768);
  assert.equal(clampAgentTrafficInput({}, { caller: 'agent' }).payloadLimit, 4096);

  // 100 条 50KB 流量 -> trafficSummary 严格 < 4096 bytes
  const bigBody = 'x'.repeat(50_000);
  const rows: Record<string, unknown> = {};
  for (let i = 0; i < 100; i += 1) {
    rows[`req-${i}`] = {
      id: `req-${i}`,
      url: `https://svc-${i % 5}.example.com/api/v1/items/${i}?token=${SECRET_JWT}`,
      startTime: 1000 + i * 10,
      endTime: 1000 + i * 10 + (i % 7 === 0 ? 1500 : 120),
      req: { method: i % 2 === 0 ? 'GET' : 'POST', headers: { authorization: `Bearer ${SECRET_JWT}` }, body: bigBody },
      res: {
        statusCode: i % 10 === 0 ? 500 : i % 5 === 0 ? 404 : 200,
        headers: { 'set-cookie': SECRET_COOKIE },
        body: bigBody,
        size: bigBody.length,
      },
    };
  }
  const server = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/cgi-bin/status') {
      res.end(JSON.stringify({ name: 'whistle', version: '2.10.16', storage: 'sum-test' }));
      return;
    }
    if (req.url?.startsWith('/cgi-bin/get-data')) {
      res.end(JSON.stringify({ ec: 0, data: { data: rows } }));
      return;
    }
    res.end(JSON.stringify({ ec: 0 }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as { port: number }).port;
  const fakeHost = {
    settings: { get: async () => ({}) },
    storage: { kv: { get: async () => [{ storage: 'sum-test', port }] } },
  };
  try {
    const summary = await trafficSummary(fakeHost, { storage: 'sum-test' }, { caller: 'agent' });
    const bytes = Buffer.byteLength(JSON.stringify(summary), 'utf8');
    assert.ok(bytes < 4096, `trafficSummary 字节数必须 < 4096，实际 ${bytes}`);
    assert.equal(summary.total, 100);
    assertNoSecrets(summary, 'trafficSummary');

    const detail = await trafficDetail(
      fakeHost,
      { storage: 'sum-test', reqId: 'req-0', payloadLimit: 0 },
      { caller: 'agent' },
    );
    assert.equal(detail.requestBodyTruncated, true);
    assert.equal(String(detail.requestBody).length, 256);
    assertNoSecrets(detail, 'trafficDetail');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address() as { port: number };
      s.close(() => resolve(addr.port));
    });
  });
}

function getNonLoopbackIpv4(): string | null {
  const ifaces = os.networkInterfaces();
  for (const list of Object.values(ifaces)) {
    if (!list) continue;
    for (const info of list) {
      if (info && info.family === 'IPv4' && !info.internal && info.address) {
        return info.address;
      }
    }
  }
  return null;
}

void test('R1 对抗-1: 真机 Whistle 2.10.16 LAN 模式隐藏凭据、401/200 门控、免疫 XFF/IP 变体与 disable://abort', async () => {
  const lanGuardMw = requireCjs('../plugins/whistle/lib/lan-ssrf-middleware.cjs') as {
    isLoopbackRemoteAddress: (addr: string) => boolean;
    checkBlockedTargetSync: (target: string, ownIps: Set<string>) => { blocked: boolean; reason: string };
    wrapServerEvents: (
      server: http.Server,
      port: number,
      creds: { username: string; password: string; specialAuth: string },
    ) => void;
    collectHostLanIps: () => Set<string>;
  };

  // 1) remoteAddress 精确判定：127.0.0.2 / ::ffff:127.0.0.2 绝不算回环
  assert.equal(lanGuardMw.isLoopbackRemoteAddress('127.0.0.1'), true);
  assert.equal(lanGuardMw.isLoopbackRemoteAddress('::1'), true);
  assert.equal(lanGuardMw.isLoopbackRemoteAddress('::ffff:127.0.0.1'), true);
  assert.equal(lanGuardMw.isLoopbackRemoteAddress('127.0.0.2'), false);
  assert.equal(lanGuardMw.isLoopbackRemoteAddress('::ffff:127.0.0.2'), false);
  assert.equal(lanGuardMw.isLoopbackRemoteAddress('192.168.1.50'), false);

  const ownIps = lanGuardMw.collectHostLanIps();
  for (const target of [
    'http://127.0.0.1:8080/x',
    'http://127.0.0.2:8080/x',
    'http://[::1]:8080/x',
    'tunnel://[::1]:8080',
    'http://[::ffff:127.0.0.1]:8080/x',
    'http://[fd00:ec2::254]/latest/meta-data/',
    'http://169.254.169.254/latest/meta-data/',
    'http://100.100.100.200/latest/meta-data/',
    'http://2130706433:8080/x',
    'http://0x7f000001:8080/x',
    'http://0177.0.0.1:8080/x',
    'http://localhost.:8080/x',
    'http://metadata.google.internal.:80/',
    'http://whistlejs.com/',
    'http://wproxy.org/',
    'http://sub.rootca.pro/',
  ]) {
    const res = lanGuardMw.checkBlockedTargetSync(target, ownIps);
    assert.equal(res.blocked, true, `LAN SSRF 拦截器必须阻断 ${target}`);
  }

  // 2) 中间件层直接模拟非回环 TCP socket + 伪造 X-Forwarded-For: 127.0.0.2
  const stubServer = http.createServer((_req, res) => {
    res.writeHead(200);
    res.end('SHOULD_NOT_REACH');
  });
  lanGuardMw.wrapServerEvents(stubServer, 18999, { username: 'u', password: 'p', specialAuth: 's' });
  for (const url of [
    'http://127.0.0.1:8080/secret',
    'http://169.254.169.254/latest/meta-data/',
    'http://[::1]:8080/',
    'http://2130706433:8080/',
    'http://localhost.:8080/',
    'http://whistlejs.com/',
  ]) {
    let statusCode = 0;
    let body = '';
    const fakeReq = {
      method: 'GET',
      url,
      headers: { 'x-forwarded-for': '127.0.0.2', host: 'target' },
      socket: { remoteAddress: '192.168.1.50' },
      pause: () => undefined,
      resume: () => undefined,
    };
    const fakeRes = {
      headersSent: false,
      writableEnded: false,
      writeHead: (code: number) => {
        statusCode = code;
      },
      end: (chunk: string) => {
        body = String(chunk || '');
      },
      destroy: () => undefined,
    };
    stubServer.emit('request', fakeReq, fakeRes);
    assert.equal(statusCode, 403, `非回环 + XFF 伪造访问 ${url} 必须返 403`);
    assert.match(body, /WARREN_LAN_SSRF_BLOCKED/);
  }
  // CONNECT 隧道非回环 + XFF 伪造同样 403
  let connectOut = '';
  let connectDestroyed = false;
  stubServer.emit(
    'connect',
    {
      method: 'CONNECT',
      url: '127.0.0.1:8080',
      headers: { 'x-forwarded-for': '::ffff:127.0.0.2', host: '127.0.0.1:8080' },
    },
    {
      remoteAddress: '192.168.1.50',
      destroyed: false,
      write: (s: string) => {
        connectOut += s;
      },
      destroy: () => {
        connectDestroyed = true;
      },
      pause: () => undefined,
      resume: () => undefined,
    },
    Buffer.alloc(0),
  );
  assert.match(connectOut, /^HTTP\/1\.1 403 Forbidden/);
  assert.equal(connectDestroyed, true);

  // 3) Agent 写 * disable://abort 在 setRule 和 ruleCompose 均被硬拒
  const fakeHost = {
    settings: { get: async () => ({ allowLanListen: true }) },
    storage: { kv: { get: async () => [{ storage: 'r1-forbid', port: 19989 }] } },
    log: { info: async () => undefined, warn: async () => undefined },
  };
  await assert.rejects(
    () => ruleCompose(fakeHost, { pattern: '*', operations: ['disable://abort'] }, { caller: 'agent' }),
    (e: Error & { code?: string }) => e.code === 'WHISTLE_RULE_FORBIDDEN',
  );
  const statusStub = http.createServer((_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ ec: 0, name: 'whistle', storage: 'r1-forbid', allowMultipleChoice: true, list: [] }));
  });
  await new Promise<void>((resolve) => statusStub.listen(0, '127.0.0.1', () => resolve()));
  const stubPort = (statusStub.address() as { port: number }).port;
  try {
    await assert.rejects(
      () =>
        setRule(
          {
            ...fakeHost,
            storage: { kv: { get: async () => [{ storage: 'r1-forbid', port: stubPort }] } },
          },
          { storage: 'r1-forbid', rules: '* disable://abort' },
          { caller: 'agent' },
        ),
      (e: Error & { code?: string }) => e.code === 'WHISTLE_RULE_FORBIDDEN',
    );
  } finally {
    await new Promise<void>((resolve) => statusStub.close(() => resolve()));
  }

  // 4) 真机启动 Whistle 2.10.16 LAN 实例，校验 ps 无明文 -w、无凭证 /cgi-bin/status 返 401、内部 doctor/rules 返 200
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'warren-r1-whistle-'));
  const port = await getFreePort();
  const storage = `r1lan-${Date.now().toString(36)}`;
  const creds = generateLanCredentials();
  const w2 = await resolveW2({ settings: { get: async () => ({}) }, log: { warn: async () => undefined } });
  const env: NodeJS.ProcessEnv = { ...process.env, WHISTLE_PATH: rootDir, STARTING_DATA_DIR: rootDir, ...w2.env };
  if (w2.isScript) {
    env.STARTING_EXEC_PATH = process.execPath;
    env.ELECTRON_RUN_AS_NODE = '1';
  }
  try {
    const { shadowRulesFile, configFile } = writeLanGuardFiles(rootDir, storage, port, creds);
    const args = buildStartArgs({ storage, port, allowLan: true, creds, shadowRulesFile, configFile });
    execFileSync(w2.file, [...w2.prefixArgs, ...args], { env, timeout: 12000, stdio: 'pipe' });

    const realHost = {
      settings: { get: async () => ({ whistlePath: rootDir, allowLanListen: true }) },
      storage: { kv: { get: async () => [{ storage, port }] } },
      log: { info: async () => undefined, warn: async () => undefined },
    };

    // 等待启动完成
    let ready = false;
    for (let i = 0; i < 30; i += 1) {
      try {
        const res = await call(port, '/cgi-bin/status', {
          timeoutMs: 500,
          settings: { whistlePath: rootDir },
          storageHint: storage,
          whistleRootDir: rootDir,
        });
        if (res.status === 200) {
          ready = true;
          break;
        }
      } catch {
        // retry
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    assert.equal(ready, true, '真机 Whistle LAN 实例应在限时内就绪');

    // ps 参数（含 Whistle 主进程与 pfork 子进程）绝不包含 -w、明文密码、用户名或 specialAuth
    const psOut = execFileSync('/bin/ps', ['-axo', 'command='], { encoding: 'utf8' });
    const whistleLines = psOut.split('\n').filter((line) => line.includes(storage));
    assert.ok(whistleLines.length > 0, '应能看到运行中的 Whistle 实例进程');
    for (const line of whistleLines) {
      assert.equal(line.includes(creds.password), false, 'ps 命令行严禁暴露明文密码');
      assert.equal(line.includes(creds.specialAuth), false, 'ps 命令行严禁暴露 specialAuth');
      assert.equal(/\s-w\s/.test(line), false, 'ps 命令行严禁包含 -w 参数');
    }

    // 无凭证访问 /cgi-bin/status 必须返回 401
    const unauthStatus = await fetch(`http://127.0.0.1:${port}/cgi-bin/status`, {
      signal: AbortSignal.timeout(2000),
    });
    assert.equal(unauthStatus.status, 401, '无凭证访问 LAN 实例 /cgi-bin/status 必须返回 401');

    // 内部 doctor 与 rules 返回正常
    const docRes = await doctor(realHost, { storage });
    assert.equal(docRes.alive, true);
    assert.equal(docRes.lanProtected, true);
    const rulesRes = await hostPlugin.rules({ host: realHost, caller: 'agent', input: { storage } });
    assert.equal(rulesRes.alive, true);

    // 若本机存在非回环 IPv4，从真实非回环网卡发送带伪造 XFF: 127.0.0.2 的代理请求验证实机 403
    const lanIp = getNonLoopbackIpv4();
    if (lanIp) {
      const proxyTargets = [
        `http://127.0.0.1:${port}/cgi-bin/status`,
        `http://169.254.169.254/latest/meta-data/`,
        `http://[::1]:${port}/`,
        `http://2130706433:${port}/`,
        `http://localhost.:${port}/`,
        `http://whistlejs.com/`,
      ];
      for (const target of proxyTargets) {
        const res = await new Promise<{ status: number; body: string }>((resolve, reject) => {
          const req = http.request(
            {
              host: lanIp,
              port,
              localAddress: lanIp,
              path: target,
              method: 'GET',
              headers: {
                host: new URL(target).host,
                'x-forwarded-for': '127.0.0.2',
              },
              timeout: 2000,
            },
            (r) => {
              let data = '';
              r.on('data', (c) => {
                data += c;
              });
              r.on('end', () => resolve({ status: r.statusCode ?? 0, body: data }));
            },
          );
          req.on('error', reject);
          req.end();
        });
        assert.equal(res.status, 403, `真实非回环请求(${lanIp}) + XFF 伪造访问 ${target} 必须返回 403`);
      }
    }
  } finally {
    await stopInstanceWithWatchdog({
      instance: { storage, port },
      whistleRootDir: rootDir,
      runStop: () =>
        new Promise((resolve) => {
          const child = spawn(w2.file, [...w2.prefixArgs, 'stop', '-S', storage], { env, stdio: 'ignore' });
          child.on('exit', () => resolve({ output: '' }));
          child.on('error', () => resolve({ output: '' }));
        }),
      totalBudgetMs: 1200,
    });
    cleanupLanGuardFiles(rootDir, storage);
    await rm(rootDir, { recursive: true, force: true });
  }
});

void test('R1 对抗-2: dispose() 全局 <=1200ms 强杀、死锁端口 stopInstance、whistleEnv 空 settings 与单字符 storage 校验', async () => {
  // S2-P2-1: whistleEnv 无 settings 不抛 TypeError
  const safeEnv = await whistleEnv({});
  assert.ok(typeof safeEnv.WHISTLE_PATH === 'string');

  // S2-P2-2: 单字符 storage "a" 不会误匹配无关进程
  assert.equal(isWhistleProcessCommand('/usr/bin/safari --flag', { storage: 'a', port: 8900 }), false);
  assert.equal(isWhistleProcessCommand('/usr/bin/node bootstrap.js #a#', { storage: 'a', port: 8900 }), true);

  // 黑洞 TCP 端口（accept 但永远不响应 HTTP）
  const sockets = new Set<net.Socket>();
  const blackhole = net.createServer((sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
  });
  await new Promise<void>((resolve) => blackhole.listen(0, '127.0.0.1', () => resolve()));
  const bhPort = (blackhole.address() as { port: number }).port;

  // 忽略 SIGTERM 的子进程
  const child = spawn(
    process.execPath,
    ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 10000); // whistle-stub -S bh-inst"],
    { stdio: 'ignore' },
  );
  const childPid = child.pid!;
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'warren-r1-dispose-'));
  try {
    const startMs = Date.now();
    await hostPlugin.dispose({
      reason: 'shutdown',
      host: {
        settings: { get: async () => ({ whistlePath: rootDir }) },
        storage: { kv: { get: async () => [{ storage: 'bh-inst', port: bhPort, pid: childPid }] } },
        log: { info: async () => undefined, warn: async () => undefined },
      },
    });
    const elapsed = Date.now() - startMs;
    assert.ok(elapsed <= 1200, `host.mjs#dispose() 在黑洞端口+忽略 SIGTERM 下耗时超 1200ms: ${elapsed}ms`);
    assert.throws(
      () => process.kill(childPid, 0),
      (err: NodeJS.ErrnoException) => err.code === 'ESRCH',
    );
  } finally {
    try {
      process.kill(childPid, 'SIGKILL');
    } catch {
      // already gone
    }
    for (const s of sockets) s.destroy();
    await new Promise<void>((resolve) => blackhole.close(() => resolve()));
    await rm(rootDir, { recursive: true, force: true });
  }

  // stopInstance 在端口无响应 (statusOf === null) 时仍强杀存活预锁 PID
  const child2 = spawn(
    process.execPath,
    ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 10000); // whistle-stub -S dead-port"],
    { stdio: 'ignore' },
  );
  const child2Pid = child2.pid!;
  const deadPort = await getFreePort();
  const rootDir2 = await mkdtemp(path.join(os.tmpdir(), 'warren-r1-stop-'));
  try {
    await stopInstance(
      {
        settings: { get: async () => ({ whistlePath: rootDir2 }) },
        environment: { list: async () => [] },
        storage: { kv: { get: async () => [{ storage: 'dead-port', port: deadPort, pid: child2Pid }] } },
        log: { info: async () => undefined, warn: async () => undefined },
      },
      { storage: 'dead-port' },
      { caller: 'agent' },
    );
    assert.throws(
      () => process.kill(child2Pid, 0),
      (err: NodeJS.ErrnoException) => err.code === 'ESRCH',
    );
  } finally {
    try {
      process.kill(child2Pid, 'SIGKILL');
    } catch {
      // already gone
    }
    await rm(rootDir2, { recursive: true, force: true });
  }
});

void test('R1 对抗-3: replay jsonDiff 零明文、软链子目录逃逸拦截、规则内联与 preset 脱敏、tmp 下 WARREN_HOME 边界', async () => {
  // 1) SENSITIVE_KEY_PATTERN 扩充 + 白名单不误杀
  for (const key of [
    'my_token',
    'user_jwt',
    'x_auth',
    'auth_header',
    'cookie_val',
    'sessionKey',
    'oauth_code',
    'my_api_token',
  ]) {
    assert.equal(isSensitiveJsonKey(key), true, `应识别敏感键 ${key}`);
  }
  for (const safe of ['token_type', 'total_tokens', 'prompt_tokens', 'completion_tokens', 'token_count']) {
    assert.equal(isSensitiveJsonKey(safe), false, `不应误杀安全键 ${safe}`);
  }

  // 2) reqCookies:// / resCookies:// / reqHeaders:// / auth:// / proxy:// 脱敏
  assertNoSecrets(redactStringSecrets(`example.com reqCookies://sid=ultra_secret_cookie_val_999`), 'reqCookies');
  assertNoSecrets(redactStringSecrets(`example.com resCookies://(sid=ultra_secret_cookie_val_999)`), 'resCookies');
  assertNoSecrets(redactStringSecrets(`example.com auth://alice:${SECRET_PWD}`), 'authRule');
  assertNoSecrets(redactStringSecrets(`example.com proxy://alice:${SECRET_PWD}@1.2.3.4:8080`), 'proxyRule');

  // 3) replay diff.jsonDiff（删数组项 / 非敏感键 Bearer / depth > 6）
  const origDeep = { a: { b: { c: { d: { e: { f: { g: { access_token: SECRET_API_KEY } } } } } } } };
  const nextDeep = { a: { b: { c: { d: { e: { f: { g: { access_token: 'other-secret-val' } } } } } } } };
  const replayServer = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/cgi-bin/status') {
      res.end(JSON.stringify({ name: 'whistle', version: '2.10.16', storage: 'replay-sec' }));
      return;
    }
    if (req.url?.startsWith('/cgi-bin/get-data')) {
      res.end(
        JSON.stringify({
          ec: 0,
          data: {
            data: {
              'r-1': {
                id: 'r-1',
                url: 'https://api.test/data',
                req: { method: 'GET', headers: {} },
                res: {
                  statusCode: 200,
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({
                    items: [{ id: 1, access_token: SECRET_API_KEY }],
                    note: `Authorization: Bearer ${SECRET_JWT}`,
                    deep: origDeep,
                  }),
                },
              },
            },
          },
        }),
      );
      return;
    }
    if (req.url?.startsWith('/cgi-bin/composer')) {
      res.end(
        JSON.stringify({
          ec: 0,
          res: {
            statusCode: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              items: [],
              note: 'clean',
              deep: nextDeep,
            }),
          },
        }),
      );
      return;
    }
    res.end(JSON.stringify({ ec: 0 }));
  });
  await new Promise<void>((resolve) => replayServer.listen(0, '127.0.0.1', () => resolve()));
  const rPort = (replayServer.address() as { port: number }).port;
  try {
    const rep = await replay(
      {
        settings: { get: async () => ({}) },
        storage: { kv: { get: async () => [{ storage: 'replay-sec', port: rPort }] } },
      },
      { storage: 'replay-sec', reqId: 'r-1', diff: true, includeSensitive: false },
    );
    assertNoSecrets(rep.diff, 'replay.diff');
    assertNoSecrets(rep.original, 'replay.original');
  } finally {
    await new Promise<void>((resolve) => replayServer.close(() => resolve()));
  }

  // 4) presetGet / presetPreview / presetExport Agent 通道脱敏
  const presetRow = {
    id: 'p-sec',
    revision: 1,
    definitionJson: JSON.stringify({
      id: 'p-sec',
      name: 'Secret Preset',
      layers: [
        {
          id: 'base',
          name: 'Base',
          rules: `api.test reqCookies://sid=ultra_secret_cookie_val_999 reqHeaders://(Authorization: Bearer ${SECRET_JWT})`,
        },
      ],
    }),
    hash: 'abc',
    createdAt: '2026-01-01T00:00:00.000Z',
  };
  const presetHost = {
    settings: { get: async () => ({}) },
    environment: { list: async () => [] },
    storage: {
      sql: { query: async () => [presetRow] },
      kv: { get: async () => [] },
    },
  };
  assertNoSecrets(
    await hostPlugin.presetGet({ host: presetHost, caller: 'agent', input: { id: 'p-sec' } }),
    'presetGet',
  );
  assertNoSecrets(
    await hostPlugin.presetPreview({ host: presetHost, caller: 'agent', input: { id: 'p-sec' } }),
    'presetPreview',
  );
  assertNoSecrets(
    await hostPlugin.presetExport({ host: presetHost, caller: 'agent', input: { id: 'p-sec' } }),
    'presetExport',
  );

  // 5) resolveSafeExportFile 禁止子目录与软链逃逸 + WARREN_HOME 在 tmp 下仅放行 artifacts/whistle
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'warren-r1-exp-'));
  const prevHome = process.env.WARREN_HOME;
  const fakeHome = path.join(tmpRoot, 'wh');
  process.env.WARREN_HOME = fakeHome;
  const evilSub = path.join(fakeHome, 'artifacts', 'whistle-evil');
  const goodSub = path.join(fakeHome, 'artifacts', 'whistle');
  await mkdir(evilSub, { recursive: true });
  await mkdir(goodSub, { recursive: true });
  const outsideDir = await mkdtemp(path.join(os.tmpdir(), 'warren-r1-outside-'));
  try {
    await symlink(outsideDir, path.join(goodSub, 'symdir'));
    assert.throws(
      () => resolveSafeExportFile(goodSub, 'sub/a.har', 'st', 'har', 'har'),
      (e: Error & { code?: string }) => e.code === 'PATH_DENIED',
    );
    assert.throws(
      () => resolveSafeExportFile(goodSub, 'symdir/pwn.har', 'st', 'har', 'har'),
      (e: Error & { code?: string }) => e.code === 'PATH_DENIED',
    );
    assert.throws(
      () => guardExportDirectory(evilSub, 'agent'),
      (e: Error & { code?: string }) => e.code === 'PATH_DENIED',
    );
    assert.throws(
      () => guardExportDirectory(path.join(fakeHome, 'artifacts'), 'agent'),
      (e: Error & { code?: string }) => e.code === 'PATH_DENIED',
    );
    assert.ok(guardExportDirectory(goodSub, 'agent'));
  } finally {
    if (prevHome === undefined) delete process.env.WARREN_HOME;
    else process.env.WARREN_HOME = prevHome;
    await rm(tmpRoot, { recursive: true, force: true });
    await rm(outsideDir, { recursive: true, force: true });
  }
});

void test('W5-R1 回归: pfork URL 编码识别防误伤、runW2 execPath 注入与 redactErrorText 方括号后缀清零', async () => {
  // 1) pfork/lib/main URL 编码 JSON 精确匹配，且未匹配 storage/port 时绝不兜底 return true
  const encodedOwn = 'node /x/pfork/lib/main %7B%22storage%22%3A%22e2e-od3%22%2C%22port%22%3A8900%7D';
  const encodedOther = 'node /x/pfork/lib/main %7B%22storage%22%3A%22other-inst%22%2C%22port%22%3A8901%7D';
  const unrelatedWhistle = 'node /x/starting/lib/bootstrap.js run /x/whistle/index.js --data other';
  assert.equal(isWhistleProcessCommand(encodedOwn, { storage: 'e2e-od3', port: 8900 }), true);
  assert.equal(isWhistleProcessCommand(encodedOther, { storage: 'e2e-od3', port: 8900 }), false);
  assert.equal(isWhistleProcessCommand(unrelatedWhistle, { storage: 'e2e-od3', port: 8900 }), false);
  assert.equal(isWhistleProcessCommand(unrelatedWhistle, { storage: 'e2e-od3' }), false);

  // 2) runW2 脚本模式注入 WHISTLE_PLUGIN_EXEC_PATH / PFORK_EXEC_PATH / STARTING_EXEC_PATH，且不设 PFORK_MODE
  const probeScript = [
    'console.log(JSON.stringify({',
    '  STARTING_EXEC_PATH: process.env.STARTING_EXEC_PATH,',
    '  WHISTLE_PLUGIN_EXEC_PATH: process.env.WHISTLE_PLUGIN_EXEC_PATH,',
    '  PFORK_EXEC_PATH: process.env.PFORK_EXEC_PATH,',
    '  ELECTRON_RUN_AS_NODE: process.env.ELECTRON_RUN_AS_NODE,',
    '  PFORK_MODE: process.env.PFORK_MODE ?? null,',
    '}));',
  ].join('\n');
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'warren-r1-runw2-'));
  const probeFile = path.join(tmpDir, 'probe.cjs');
  try {
    await writeFile(probeFile, probeScript, 'utf8');
    const res = await runW2(
      {
        file: process.execPath,
        scriptFile: probeFile,
        isScript: true,
        prefixArgs: [probeFile],
        env: { ELECTRON_RUN_AS_NODE: '1' },
      },
      [],
      { PATH: '/usr/bin:/bin' },
      5_000,
    );
    assert.equal(res.error, null, `runW2 探测脚本应成功: ${res.output}`);
    const envJson = JSON.parse(res.output) as Record<string, string | null>;
    assert.equal(envJson.STARTING_EXEC_PATH, process.execPath);
    assert.equal(envJson.WHISTLE_PLUGIN_EXEC_PATH, process.execPath);
    assert.equal(envJson.PFORK_EXEC_PATH, process.execPath);
    assert.equal(envJson.ELECTRON_RUN_AS_NODE, '1');
    assert.equal(envJson.PFORK_MODE, null);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }

  // 3) redactErrorText / redactStringSecrets 不遗留 [REDACTED]-suffix 尾巴
  const errSample =
    'failed token=[REDACTED]-val-raw Authorization: Bearer [REDACTED]-bearer-raw Basic [REDACTED]-basic-raw';
  const cleanedErr = redactErrorText(errSample);
  assert.equal(cleanedErr.includes('-val-raw'), false, `不应残留 -val-raw: ${cleanedErr}`);
  assert.equal(cleanedErr.includes('-bearer-raw'), false, `不应残留 -bearer-raw: ${cleanedErr}`);
  assert.equal(cleanedErr.includes('-basic-raw'), false, `不应残留 -basic-raw: ${cleanedErr}`);
  assert.equal(redactStringSecrets('Authorization: Bearer [REDACTED]-bearer-raw').includes('-bearer-raw'), false);
  assert.equal(redactStringSecrets('token=[REDACTED]-val-raw').includes('-val-raw'), false);
});
