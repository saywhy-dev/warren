import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, mkdtemp, readFile, rm, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { exportData, guardExportDirectory, resolveSafeExportFile } from '../plugins/whistle/lib/traffic-export.mjs';

void test('CF-P2-03: 拒绝不存在段后含 .. 回跳软链并放行 report..v2.har 纯文件名', async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'warren-exp-w2-'));
  const prevHome = process.env.WARREN_HOME;
  const fakeHome = path.join(base, 'whome');
  const fakeArt = path.join(fakeHome, 'artifacts', 'whistle');
  const fakeCore = path.join(fakeHome, 'core');
  const outside = path.join(base, 'outside');
  process.env.WARREN_HOME = fakeHome;
  await mkdir(fakeArt, { recursive: true });
  await mkdir(fakeCore, { recursive: true });
  await mkdir(outside, { recursive: true });

  try {
    await symlink(outside, path.join(fakeArt, 'esc-out'));
    await symlink('nonexistent/../esc-out/sub', path.join(fakeArt, 'agent-dlink'));
    await symlink(fakeCore, path.join(fakeHome, 'core-link'));
    await symlink('nonexistent/../core-link/pwn', path.join(fakeHome, 'ui-dlink'));

    assert.throws(
      () => guardExportDirectory(path.join(fakeArt, 'agent-dlink'), 'agent'),
      (e: Error & { code?: string }) => e.code === 'PATH_DENIED',
    );
    assert.throws(
      () => guardExportDirectory(path.join(fakeHome, 'ui-dlink'), 'ui'),
      (e: Error & { code?: string }) => e.code === 'PATH_DENIED',
    );

    const safeFile = resolveSafeExportFile(fakeArt, 'report..v2.har', 'st', 'har', 'har');
    assert.equal(path.basename(safeFile), 'report..v2.har');

    for (const bad of ['.', '..', 'a/b.har', 'a\\b.har', 'a\0b.har']) {
      assert.throws(
        () => resolveSafeExportFile(fakeArt, bad, 'st', 'har', 'har'),
        (e: Error & { code?: string }) => e.code === 'PATH_DENIED',
      );
    }
  } finally {
    if (prevHome === undefined) delete process.env.WARREN_HOME;
    else process.env.WARREN_HOME = prevHome;
    await rm(base, { recursive: true, force: true });
  }
});

void test('CF-P1-11: exportData 剥离导出格式 type/format 后再查询会话列表', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'warren-exp-type-'));
  const prevHome = process.env.WARREN_HOME;
  process.env.WARREN_HOME = dir;
  const outDir = path.join(dir, 'artifacts', 'whistle', 'out');
  let sawTypeFilter: string | undefined;

  const srv = http.createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      if (req.url === '/cgi-bin/status') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ name: 'whistle', version: '2.10.16', storage: 'exp-type' }));
        return;
      }
      if (req.url?.startsWith('/cgi-bin/sessions/export')) {
        const form = new URLSearchParams(bodyStr);
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        res.end(form.get('sessions') || '');
        return;
      }
      if (req.url?.startsWith('/cgi-bin/sessions')) {
        const parsed = bodyStr ? (JSON.parse(bodyStr) as { type?: string }) : {};
        sawTypeFilter = parsed.type;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            ec: 0,
            sessions: parsed.type
              ? []
              : [{ id: 's1', url: 'https://a.test/ok', req: { method: 'GET' }, res: { statusCode: 200 } }],
          }),
        );
        return;
      }
      if (req.url?.startsWith('/cgi-bin/get-data')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            ec: 0,
            data: {
              data: { s1: { id: 's1', url: 'https://a.test/ok', req: { method: 'GET' }, res: { statusCode: 200 } } },
            },
          }),
        );
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ec: 0 }));
    })();
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
  const port = (srv.address() as { port: number }).port;
  try {
    const out = await exportData(
      {
        settings: { get: async () => ({}) },
        storage: { kv: { get: async () => [{ storage: 'exp-type', port }] } },
      },
      { storage: 'exp-type', type: 'har', directory: outDir, filename: 'out.har' },
      { caller: 'agent' },
    );
    assert.equal(sawTypeFilter, undefined);
    const har = JSON.parse(await readFile(out.file, 'utf8')) as { log: { entries: unknown[] } };
    assert.equal(har.log.entries.length, 1);
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    if (prevHome === undefined) delete process.env.WARREN_HOME;
    else process.env.WARREN_HOME = prevHome;
    await rm(dir, { recursive: true, force: true });
  }
});
