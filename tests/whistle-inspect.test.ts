import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import hostPlugin from '../plugins/whistle/host.mjs';
import {
  compose,
  exportData,
  harEntry,
  normalizeTrafficEntry,
  replay,
  restoreRedactedJsonFields,
  traffic,
} from '../plugins/whistle/lib/traffic.mjs';

const ROOT = path.join(import.meta.dirname, '..');
const manifestPath = path.join(ROOT, 'plugins', 'whistle', 'package.json');

function makeMockHost(instances: Array<{ storage: string; port: number }> = []) {
  return {
    storage: {
      kv: {
        get: async () => instances,
        set: async () => undefined,
      },
      sql: {
        query: async () => [],
        migrate: async () => 0,
      },
    },
    environment: { list: async () => [] },
    events: { publish: async () => undefined },
    log: { info: async () => undefined, warn: async () => undefined },
  };
}

test('Whistle 插件暴露全量观测、Values、Intent 与 Preset 能力，且 CLI 与 RPC 完全对称', async () => {
  const pkg = JSON.parse(await readFile(manifestPath, 'utf8'));
  const warren = pkg.warren;
  assert.equal(pkg.dependencies.whistle, '2.10.16');
  assert.ok(pkg.files.includes('intents.mjs'));
  assert.ok(pkg.files.includes('SKILL.md'));
  assert.ok(pkg.files.includes('lib/'));
  assert.equal(warren.skill?.entry, 'SKILL.md');
  assert.ok(Array.isArray(warren.skill?.triggers) && warren.skill.triggers.length > 0);

  const commands = new Set(warren.contributes.commands.map((item: { name: string }) => item.name));
  const rpc = new Set(warren.contributes.rpc);
  const pluginObj = hostPlugin as Record<string, unknown>;
  const rpcObj = hostPlugin.rpc as Record<string, unknown>;

  for (const name of commands) {
    assert.equal(typeof pluginObj[name as string], 'function', `host 缺命令 ${String(name)}`);
    assert.equal(rpc.has(name), true, `manifest 缺 rpc ${String(name)}`);
    assert.equal(typeof rpcObj[name as string], 'function', `host.rpc 缺方法 ${String(name)}`);
  }
});

test('所有新能力只操作已登记并存活的实例，未知或离线实例明确拒绝（不回落 8899）', async () => {
  await assert.rejects(
    () => traffic(makeMockHost([]), { storage: 'missing-inst' }),
    (err: Error & { code?: string }) => err.code === 'WHISTLE_INSTANCE_UNKNOWN',
  );
  await assert.rejects(
    () => compose(makeMockHost([]), { storage: 'missing-inst', url: 'https://example.com' }),
    (err: Error & { code?: string }) => err.code === 'WHISTLE_INSTANCE_UNKNOWN',
  );
});

test('traffic 条目归一化默认脱敏敏感请求/响应头，并保留 ReqId 与编码元数据', () => {
  const item = {
    req: {
      method: 'POST',
      headers: {
        authorization: 'Bearer [REDACTED]',
        cookie: 'session=[REDACTED]',
        'x-req': 'ok',
      },
      body: '{"password":"[REDACTED]","ok":true}',
    },
    res: {
      statusCode: 200,
      headers: { 'set-cookie': 'sid=[REDACTED]', 'content-type': 'application/json' },
      body: '{"token":"[REDACTED]"}',
    },
  };
  const redacted = normalizeTrafficEntry('req-1', item, {}) as Record<string, unknown>;
  assert.equal(redacted.entryId, 'req-1');
  const reqHeaders = redacted.requestHeaders as Record<string, unknown>;
  const resHeaders = redacted.responseHeaders as Record<string, unknown>;
  assert.equal(reqHeaders.authorization, '[REDACTED]');
  assert.equal(reqHeaders.cookie, '[REDACTED]');
  assert.equal(reqHeaders['x-req'], 'ok');
  assert.equal(resHeaders['set-cookie'], '[REDACTED]');
  assert.equal(redacted.requestBodyEncoding, 'text');
  assert.equal(redacted.responseBodyEncoding, 'text');

  const unredacted = normalizeTrafficEntry('req-2', item, { includeSensitive: true }) as Record<string, unknown>;
  assert.equal((unredacted.requestHeaders as Record<string, unknown>)['x-req'], 'ok');
});

test('harEntry 与 restoreRedactedJsonFields 行为契约完整', () => {
  const entry = harEntry({
    id: '1',
    startTime: Date.now(),
    url: 'https://example.com/api?a=1',
    req: { method: 'GET', headers: { host: 'example.com' } },
    res: { statusCode: 200, headers: { 'content-type': 'text/plain' }, body: 'hi' },
  });
  assert.ok(typeof entry.startedDateTime === 'string');
  assert.equal(entry.request.method, 'GET');
  assert.equal(entry.response.status, 200);

  const restored = restoreRedactedJsonFields(
    { password: '[REDACTED]', nested: { secret: '[REDACTED]' }, note: 'edited' },
    { password: 'orig-pw', nested: { secret: 'orig-sec' }, note: 'orig' },
  ) as Record<string, unknown>;
  assert.equal(restored.note, 'edited');
});

test('仓库不内置真实预设，preset 命令与表结构全部面向用户导入预设', async () => {
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')).warren;
  const presetCommands = manifest.contributes.commands
    .map((item: { name: string }) => item.name)
    .filter((name: string) => name.startsWith('preset'));
  assert.ok(presetCommands.includes('presetImport'));
  assert.ok(presetCommands.includes('presetPreview'));
  assert.ok(presetCommands.includes('presetApply'));
  const listed = await (hostPlugin.presetList as (c: unknown) => Promise<{ presets: unknown[] }>)({
    host: makeMockHost([]),
    input: {},
  });
  assert.deepEqual(listed.presets, []);
});

test('whistle host.mjs：compose 走 Agent 强制脱敏、长耗时命令声明 timeoutMs，且 reload/update 不误杀运行中实例', async () => {
  const hostSource = await readFile(path.join(ROOT, 'plugins', 'whistle', 'host.mjs'), 'utf8');
  assert.match(
    hostSource,
    /compose:\s*\(host,\s*input,\s*ctx\)\s*=>\s*compose\(host,\s*sanitizeTrafficInput\(ctx,\s*input\),\s*ctx\)/,
  );
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')).warren;
  const cmdTimeout = new Map(
    manifest.contributes.commands.map((item: { name: string; timeoutMs?: number }) => [item.name, item.timeoutMs]),
  );
  for (const name of ['fork', 'start', 'bind', 'presetApply']) {
    assert.equal(cmdTimeout.get(name), 90_000, `${name} 应声明 90000ms 超时`);
  }
  // reload / update 路径直接返回，不会尝试调 w2 stop
  await (hostPlugin.dispose as (ctx?: unknown) => Promise<void>)({ reason: 'reload', host: makeMockHost([]) });
  await (hostPlugin.dispose as (ctx?: unknown) => Promise<void>)({ reason: 'update', host: makeMockHost([]) });
});

void test('exportData：type=fiddler 正确导出为 .saz 后缀并校验导出文件非空', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'warren-whistle-fiddler-'));
  let receivedExportType = '';
  const server = http.createServer((req, res) => {
    void (async () => {
      if (req.url === '/cgi-bin/status') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ name: 'whistle', version: '2.10.16', storage: 'fiddler-test' }));
        return;
      }
      if (req.url === '/cgi-bin/sessions/export') {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
        const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
        receivedExportType = form.get('exportFileType') ?? '';
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        res.end(Buffer.from('PK\x03\x04saz-stub'));
        return;
      }
      res.writeHead(404);
      res.end();
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  try {
    const out = await exportData(makeMockHost([{ storage: 'fiddler-test', port: addr.port }]), {
      storage: 'fiddler-test',
      type: 'fiddler',
      directory: dir,
      sessions: JSON.stringify([{ url: 'https://example.test/api', req: { method: 'GET' }, res: { statusCode: 200 } }]),
    });
    assert.equal(receivedExportType, 'fiddler');
    assert.ok(out.file.endsWith('.saz'), `期望 .saz 后缀，实际 ${out.file}`);
    assert.ok(out.bytes > 0);
    assert.equal((await readFile(out.file)).subarray(0, 4).toString('latin1'), 'PK\x03\x04');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

void test('exportData：guardExportDirectory 拒绝相对路径、受保护目录与文件名目录逃逸', async () => {
  await assert.rejects(
    () =>
      exportData(makeMockHost([{ storage: 'guard-test', port: 19999 }]), {
        storage: 'guard-test',
        type: 'rules',
        directory: 'relative/path',
      }),
    (err: Error & { code?: string }) => err.code === 'WHISTLE_INSTANCE_DOWN' || err.code === 'PATH_DENIED',
  );

  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    if (req.url === '/cgi-bin/status') {
      res.end(JSON.stringify({ name: 'whistle', version: '2.10.16', storage: 'guard-test' }));
      return;
    }
    if (req.url === '/cgi-bin/rules/list') {
      res.end(JSON.stringify({ ec: 0, list: [{ name: 'warren', data: 'a.test 127.0.0.1:1', selected: true }] }));
      return;
    }
    res.end(JSON.stringify({ ec: 0 }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'warren-whistle-guard-'));
  try {
    const host = makeMockHost([{ storage: 'guard-test', port: addr.port }]);
    await assert.rejects(
      () => exportData(host, { storage: 'guard-test', type: 'rules', directory: 'relative/dir' }),
      (err: Error & { code?: string }) => err.code === 'PATH_DENIED',
    );
    await assert.rejects(
      () => exportData(host, { storage: 'guard-test', type: 'rules', directory: path.join(os.homedir(), '.ssh') }),
      (err: Error & { code?: string }) => err.code === 'PATH_DENIED',
    );
    await assert.rejects(
      () => exportData(host, { storage: 'guard-test', type: 'rules', directory: dir, filename: '../escape.txt' }),
      (err: Error & { code?: string }) => err.code === 'PATH_DENIED',
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

void test('restoreRedactedJsonFields 还原数组/嵌套敏感字段且保留用户改动，replay 支持响应 diff 与敏感头防覆盖', async () => {
  const restored = restoreRedactedJsonFields(
    {
      password: '[REDACTED]',
      items: [{ token: '[REDACTED]', name: 'edited-item' }],
      extra: 'new-field',
    },
    {
      password: 'orig-password',
      items: [{ token: 'orig-tok', name: 'orig-item' }],
    },
  ) as { password: string; items: Array<{ token: string; name: string }>; extra: string };
  assert.equal(restored.password, 'orig-password');
  assert.equal(restored.items[0]?.token, 'orig-tok');
  assert.equal(restored.items[0]?.name, 'edited-item');
  assert.equal(restored.extra, 'new-field');

  let composedPayload: { headers?: Record<string, string>; body?: string } | null = null;
  const server = http.createServer((req, res) => {
    void (async () => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/cgi-bin/status') {
        res.end(JSON.stringify({ name: 'whistle', version: '2.10.16', storage: 'replay-test' }));
        return;
      }
      if (req.url?.startsWith('/cgi-bin/get-data?ids=r1')) {
        res.end(
          JSON.stringify({
            ec: 0,
            data: {
              data: {
                r1: {
                  url: 'https://api.example.test/v1/echo',
                  req: {
                    method: 'POST',
                    headers: {
                      authorization: 'Bearer real-secret-token',
                      'content-type': 'application/json',
                      'content-length': '999',
                      ':method': 'POST',
                    },
                    body: JSON.stringify({ password: 'orig-password', count: 1 }),
                  },
                  res: {
                    statusCode: 200,
                    headers: { 'content-type': 'application/json', 'set-cookie': 'sid=orig-cookie' },
                    body: JSON.stringify({ ok: true, count: 1, token: 'orig-res-token' }),
                  },
                },
              },
            },
          }),
        );
        return;
      }
      if (req.url?.startsWith('/cgi-bin/composer')) {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
        composedPayload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        res.end(
          JSON.stringify({
            ec: 0,
            res: {
              statusCode: 201,
              headers: { 'content-type': 'application/json', 'set-cookie': 'sid=new-cookie' },
              body: JSON.stringify({ ok: true, count: 2, token: 'new-res-token' }),
            },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  try {
    const out = await replay(makeMockHost([{ storage: 'replay-test', port: addr.port }]), {
      storage: 'replay-test',
      reqId: 'r1',
      headers: { authorization: '[REDACTED]', 'x-custom': 'yes' },
      body: { password: '[REDACTED]', count: 2 },
      diff: true,
    });
    assert.ok(composedPayload);
    const payload = composedPayload as { headers?: Record<string, string>; body?: string };
    // 敏感占位符不得覆盖原始 authorization 头；伪头与 content-length 应被剔除
    assert.equal(payload.headers?.authorization, 'Bearer real-secret-token');
    assert.equal(payload.headers?.['x-custom'], 'yes');
    assert.equal(payload.headers?.['content-length'], undefined);
    assert.equal(payload.headers?.[':method'], undefined);
    // 请求体中的敏感占位符应还原为原始值发送
    assert.deepEqual(JSON.parse(payload.body ?? '{}'), { password: 'orig-password', count: 2 });
    // 输出默认脱敏，且 diff 捕捉到状态码与响应变化
    assert.equal((out.request.headers as Record<string, string>).authorization, '[REDACTED]');
    assert.equal(out.original.headers['set-cookie'], '[REDACTED]');
    assert.equal(out.replayed.headers['set-cookie'], '[REDACTED]');
    assert.equal(out.ok, true);
    assert.ok(out.diff);
    assert.equal((out.diff as { statusChanged?: boolean }).statusChanged, true);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
