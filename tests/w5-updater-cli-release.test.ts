import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import test from 'node:test';
import { promisify } from 'node:util';
import { runCli } from '../bin/cli.mjs';
import {
  createRpcClient,
  evaluateRpcCompatibility as evaluateCliRpcCompatibility,
  isMutatingRpcMethod as isCliMutatingRpcMethod,
  MIN_COMPATIBLE_RPC_PROTOCOL as CLI_MIN_COMPATIBLE_RPC_PROTOCOL,
  RPC_PROTOCOL_VERSION as CLI_RPC_PROTOCOL_VERSION,
} from '../bin/rpc-client.mjs';
import {
  CLI_LAUNCHER_MARKER,
  inspectCliLauncher,
  installCliLauncher,
  uninstallCliLauncher,
} from '../src/main/cli-launcher.ts';
import { AppUpdate } from '../src/main/updates/app-update.ts';
import { pickDarwinArm64Release } from '../src/main/updates/compare.ts';
import {
  evaluateRpcCompatibility,
  isMutatingRpcMethod,
  MIN_COMPATIBLE_RPC_PROTOCOL,
  RPC_PROTOCOL_VERSION,
} from '../src/shared/rpc-protocol.ts';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const MIB = 1024 * 1024;
const STREAM_CHUNK_SIZE = 64 * 1024;

function makeTempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function listPartFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => name.includes('.part-'));
}

function collectMjsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectMjsFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.mjs')) out.push(full);
  }
  return out;
}

async function captureOutput<T>(fn: () => Promise<T>): Promise<{ result: T; stdout: string; stderr: string }> {
  await new Promise<void>((resolve) => setImmediate(resolve));
  const out: string[] = [];
  const err: string[] = [];
  const origWrite = process.stdout.write.bind(process.stdout);
  const origLog = console.log;
  const origErr = console.error;
  process.stdout.write = ((
    chunk: string | Uint8Array,
    encodingOrCb?: BufferEncoding | ((err?: Error | null) => void),
    cb?: (err?: Error | null) => void,
  ) => {
    // node:test 子进程报告协议经由 Uint8Array 写 stdout，仅捕获文本输出
    if (typeof chunk !== 'string') {
      return origWrite(chunk, encodingOrCb as BufferEncoding, cb);
    }
    out.push(chunk);
    if (typeof encodingOrCb === 'function') encodingOrCb();
    else if (typeof cb === 'function') cb();
    return true;
  }) as typeof process.stdout.write;
  console.log = (...args: unknown[]) => out.push(args.map(String).join(' ') + '\n');
  console.error = (...args: unknown[]) => err.push(args.map(String).join(' ') + '\n');
  try {
    const result = await fn();
    return { result, stdout: out.join(''), stderr: err.join('') };
  } finally {
    process.stdout.write = origWrite;
    console.log = origLog;
    console.error = origErr;
  }
}

async function withHttpServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
  fn: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    await fn(baseUrl);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function computeRepeatedPatternSha256(chunk: Buffer, totalBytes: number): string {
  const hash = createHash('sha256');
  let remaining = totalBytes;
  while (remaining > 0) {
    const take = Math.min(remaining, chunk.byteLength);
    hash.update(take === chunk.byteLength ? chunk : chunk.subarray(0, take));
    remaining -= take;
  }
  return hash.digest('hex');
}

function streamRepeatedPattern(res: http.ServerResponse, chunk: Buffer, totalBytes: number): void {
  res.writeHead(200, {
    'content-type': 'application/zip',
    'content-length': String(totalBytes),
  });
  let remaining = totalBytes;
  let closed = false;
  res.on('close', () => {
    closed = true;
  });
  const pump = () => {
    if (closed || remaining <= 0) {
      if (!closed && remaining === 0) res.end();
      return;
    }
    const take = Math.min(remaining, chunk.byteLength);
    const slice = take === chunk.byteLength ? chunk : chunk.subarray(0, take);
    remaining -= take;
    const canContinue = res.write(slice);
    if (!canContinue) res.once('drain', pump);
    else setImmediate(pump);
  };
  pump();
}

async function runStreamingRssSuite(options: {
  baseUrl: string;
  updatesDir: string;
  size64: number;
  size512: number;
  sha64: string;
  sha512: string;
  exposeGc: boolean;
}): Promise<{
  p64: { base: number; peak: number; delta: number; endHeap: number };
  p512: { base: number; peak: number; delta: number; endHeap: number };
}> {
  const probeScript = [
    "import { statSync, rmSync } from 'node:fs';",
    "import path from 'node:path';",
    "import { AppUpdate } from './src/main/updates/app-update.ts';",
    'const cfg = JSON.parse(process.argv[1]);',
    'async function runOne(version, totalBytes, sha256) {',
    '  const updater = new AppUpdate({',
    "    currentVersion: '0.3.0',",
    '    updatesDir: cfg.updatesDir,',
    '    releaseApiUrl: `${cfg.baseUrl}/releases/${version}`,',
    "    expectedTeamId: 'TESTTEAM01',",
    "    verifySignature: async () => ({ ok: true, teamId: 'TESTTEAM01' }),",
    '  });',
    '  const checked = await updater.check();',
    "  if (!checked.available || checked.latest?.sha256 !== sha256) throw new Error('check failed');",
    '  globalThis.gc?.();',
    '  const base = process.memoryUsage().rss;',
    '  let peak = base;',
    '  const timer = setInterval(() => {',
    '    if (cfg.exposeGc) globalThis.gc?.();',
    '    const r = process.memoryUsage().rss;',
    '    if (r > peak) peak = r;',
    '  }, 10);',
    '  let downloaded;',
    '  try {',
    '    downloaded = await updater.download();',
    '    if (cfg.exposeGc) globalThis.gc?.();',
    '    const after = process.memoryUsage().rss;',
    '    if (after > peak) peak = after;',
    '  } finally { clearInterval(timer); }',
    '  if (downloaded.error) throw new Error(downloaded.error);',
    '  if (downloaded.downloaded?.bytes !== totalBytes) throw new Error(`size mismatch: ${downloaded.downloaded?.bytes}`);',
    "  if (downloaded.downloaded?.verifiedTeamId !== 'TESTTEAM01') throw new Error('teamId missing');",
    '  const destPath = path.join(cfg.updatesDir, checked.latest.zipName);',
    '  if (statSync(destPath).size !== totalBytes) throw new Error("dest size mismatch");',
    '  rmSync(destPath, { force: true });',
    '  return { base, peak, delta: peak - base, endHeap: process.memoryUsage().heapUsed };',
    '}',
    "const p64 = await runOne('0.4.0', cfg.size64, cfg.sha64);",
    "const p512 = await runOne('0.5.0', cfg.size512, cfg.sha512);",
    'console.log(JSON.stringify({ p64, p512 }));',
  ].join('\n');

  const args = [
    ...(options.exposeGc ? ['--expose-gc'] : []),
    '--input-type=module',
    '-e',
    probeScript,
    JSON.stringify(options),
  ];
  const { stdout } = await execFileAsync(process.execPath, args, {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  return JSON.parse(stdout.trim().split('\n').at(-1)!) as {
    p64: { base: number; peak: number; delta: number; endHeap: number };
    p512: { base: number; peak: number; delta: number; endHeap: number };
  };
}

test('F24.3：64 MiB vs 512 MiB 真流式下载校验峰值 RSS 差值 <= 32 MiB', { timeout: 120_000 }, async () => {
  const updatesDir = makeTempDir('warren-w5-rss-');
  const pattern = Buffer.alloc(STREAM_CHUNK_SIZE, 0x5a);
  const size64 = 64 * MIB;
  const size512 = 512 * MIB;
  const sha64 = computeRepeatedPatternSha256(pattern, size64);
  const sha512 = computeRepeatedPatternSha256(pattern, size512);

  try {
    await withHttpServer(
      (req, res) => {
        const url = req.url ?? '/';
        if (url === '/releases/0.4.0') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              tag_name: 'v0.4.0',
              assets: [
                { name: 'SHA256SUMS.txt', browser_download_url: `http://${req.headers.host}/sums/0.4.0` },
                {
                  name: 'Warren-darwin-arm64-0.4.0.zip',
                  browser_download_url: `http://${req.headers.host}/download/64`,
                },
              ],
            }),
          );
          return;
        }
        if (url === '/releases/0.5.0') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              tag_name: 'v0.5.0',
              assets: [
                { name: 'SHA256SUMS.txt', browser_download_url: `http://${req.headers.host}/sums/0.5.0` },
                {
                  name: 'Warren-darwin-arm64-0.5.0.zip',
                  browser_download_url: `http://${req.headers.host}/download/512`,
                },
              ],
            }),
          );
          return;
        }
        if (url === '/sums/0.4.0') {
          res.writeHead(200, { 'content-type': 'text/plain' });
          res.end(`${sha64}  Warren-darwin-arm64-0.4.0.zip\n`);
          return;
        }
        if (url === '/sums/0.5.0') {
          res.writeHead(200, { 'content-type': 'text/plain' });
          res.end(`${sha512}  Warren-darwin-arm64-0.5.0.zip\n`);
          return;
        }
        if (url === '/download/64') {
          streamRepeatedPattern(res, pattern, size64);
          return;
        }
        if (url === '/download/512') {
          streamRepeatedPattern(res, pattern, size512);
          return;
        }
        res.writeHead(404);
        res.end();
      },
      async (baseUrl) => {
        const toMiB = (bytes: number) => (bytes / MIB).toFixed(2);

        // 1. 零 --expose-gc 的真实默认运行：证明 512 MiB 下载校验绝对远小于整包 readFile 内存占用
        const defaultRun = await runStreamingRssSuite({
          baseUrl,
          updatesDir,
          size64,
          size512,
          sha64,
          sha512,
          exposeGc: false,
        });
        assert.deepEqual(listPartFiles(updatesDir), []);
        const defaultTotalGrowth = defaultRun.p512.peak - defaultRun.p64.base;
        console.log(
          `[RSS-PROOF:default] 64MiB: base=${toMiB(defaultRun.p64.base)}MiB peak=${toMiB(defaultRun.p64.peak)}MiB delta=${toMiB(defaultRun.p64.delta)}MiB | ` +
            `512MiB: base=${toMiB(defaultRun.p512.base)}MiB peak=${toMiB(defaultRun.p512.peak)}MiB delta=${toMiB(defaultRun.p512.delta)}MiB | ` +
            `totalGrowth=${toMiB(defaultTotalGrowth)}MiB endHeap=${toMiB(defaultRun.p512.endHeap)}MiB`,
        );
        assert.ok(
          defaultTotalGrowth <= 192 * MIB,
          `默认无 GC 模式下 512 MiB 峰值总增长过高（疑似整包缓冲）：${toMiB(defaultTotalGrowth)} MiB`,
        );
        assert.ok(defaultRun.p512.endHeap <= 32 * MIB, `JS 堆残留过高：${toMiB(defaultRun.p512.endHeap)} MiB`);

        // 2. 排除 V8 64MiB 外部 ArrayBuffer 懒惰回收波动后的真实存活集差值硬断言 <= 32 MiB
        // （若存在 readFile 整包读内存或分块数组累积，GC 无法释放存活对象，diff 必超 400+ MiB）
        const liveRun = await runStreamingRssSuite({
          baseUrl,
          updatesDir,
          size64,
          size512,
          sha64,
          sha512,
          exposeGc: true,
        });
        assert.deepEqual(listPartFiles(updatesDir), []);
        const liveDiffBytes = liveRun.p512.delta - liveRun.p64.delta;
        console.log(
          `[RSS-PROOF:live-set] 64MiB: base=${toMiB(liveRun.p64.base)}MiB peak=${toMiB(liveRun.p64.peak)}MiB delta=${toMiB(liveRun.p64.delta)}MiB | ` +
            `512MiB: base=${toMiB(liveRun.p512.base)}MiB peak=${toMiB(liveRun.p512.peak)}MiB delta=${toMiB(liveRun.p512.delta)}MiB | ` +
            `diff=${toMiB(liveDiffBytes)}MiB`,
        );
        assert.ok(
          liveDiffBytes <= 32 * MIB,
          `512 MiB 与 64 MiB 真实存活峰值额外 RSS 差值超限：${toMiB(liveDiffBytes)} MiB > 32.00 MiB`,
        );
      },
    );
  } finally {
    rmSync(updatesDir, { recursive: true, force: true });
  }
});

test('F24.3：更新器 7 类异常注入、单飞去重与 -preview 渠道过滤', async () => {
  // 0. 稳定版自动过滤 prerelease / draft / -preview 文件名与标签
  const previewAssets = [
    { name: 'Warren-darwin-arm64-0.9.0-preview.zip', browser_download_url: 'https://example.test/p.zip' },
  ];
  assert.equal(pickDarwinArm64Release({ tag_name: 'v0.9.0', assets: previewAssets }), undefined);
  assert.equal(
    pickDarwinArm64Release({
      tag_name: 'v0.9.0-preview.1',
      assets: [{ name: 'Warren-darwin-arm64-0.9.0.zip', browser_download_url: 'https://example.test/a.zip' }],
    }),
    undefined,
  );
  assert.equal(
    pickDarwinArm64Release({
      tag_name: 'v0.9.0',
      prerelease: true,
      assets: [{ name: 'Warren-darwin-arm64-0.9.0.zip', browser_download_url: 'https://example.test/a.zip' }],
    }),
    undefined,
  );
  assert.equal(
    pickDarwinArm64Release({
      tag_name: 'v0.9.0',
      draft: true,
      assets: [{ name: 'Warren-darwin-arm64-0.9.0.zip', browser_download_url: 'https://example.test/a.zip' }],
    }),
    undefined,
  );
  assert.equal(
    pickDarwinArm64Release({ tag_name: 'v0.9.0-preview.1', assets: previewAssets }, undefined, { channel: 'preview' })
      ?.zipName,
    'Warren-darwin-arm64-0.9.0-preview.zip',
  );

  const updatesDir = makeTempDir('warren-w5-err-');
  const payload = Buffer.from('warren-release-payload-ok');
  const goodSha = createHash('sha256').update(payload).digest('hex');
  const badSha = 'f'.repeat(64);
  const zipName = 'Warren-darwin-arm64-0.4.0.zip';

  try {
    // 1. 检查超时
    const timeoutCheck = new AppUpdate({
      currentVersion: '0.3.0',
      updatesDir,
      checkTimeoutMs: 60,
      fetch: (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new Error('aborted')), {
            once: true,
          });
        }),
    });
    const tCheckRes = await timeoutCheck.check();
    assert.equal(tCheckRes.available, false);
    assert.match(tCheckRes.error ?? '', /超时/);

    // 2. 并发连点 check() 与 download() 单飞去重
    let releaseHits = 0;
    let downloadHits = 0;
    const singleFlight = new AppUpdate({
      currentVersion: '0.3.0',
      updatesDir,
      fetch: async (url) => {
        const u = String(url);
        if (u.includes('releases/latest')) {
          releaseHits += 1;
          await new Promise((r) => setTimeout(r, 30));
          return new Response(
            JSON.stringify({
              tag_name: 'v0.4.0',
              assets: [
                { name: 'SHA256SUMS.txt', browser_download_url: 'https://mock.test/SHA256SUMS.txt' },
                { name: zipName, browser_download_url: 'https://mock.test/pkg.zip' },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (u.endsWith('SHA256SUMS.txt')) {
          return new Response(`${goodSha.toUpperCase()}  ${zipName}\n`, { status: 200 });
        }
        downloadHits += 1;
        await new Promise((r) => setTimeout(r, 40));
        return new Response(payload, {
          status: 200,
          headers: { 'content-length': String(payload.byteLength) },
        });
      },
    });
    const [c1, c2] = await Promise.all([singleFlight.check(), singleFlight.check()]);
    assert.equal(releaseHits, 1, '并发 check() 必须单飞去重');
    assert.equal(c1.available, true);
    assert.equal(c2.latest?.zipName, zipName);

    const [d1, d2] = await Promise.all([singleFlight.download(), singleFlight.download()]);
    assert.equal(downloadHits, 1, '同版本并发 download() 必须单飞去重');
    assert.equal(d1.downloaded?.bytes, payload.byteLength);
    assert.equal(d2.downloaded?.bytes, payload.byteLength);
    assert.deepEqual(listPartFiles(updatesDir), []);
    rmSync(path.join(updatesDir, zipName), { force: true });

    // 3. 下载中途断流空闲超时
    const stallUpdater = new AppUpdate({
      currentVersion: '0.3.0',
      updatesDir,
      idleTimeoutMs: 80,
      fetch: async (url) => {
        const u = String(url);
        if (u.includes('releases/latest')) {
          return new Response(
            JSON.stringify({
              tag_name: 'v0.4.0',
              assets: [
                { name: 'SHA256SUMS.txt', browser_download_url: 'https://mock.test/sums' },
                { name: zipName, browser_download_url: 'https://mock.test/stall.zip' },
              ],
            }),
            { status: 200 },
          );
        }
        if (u.endsWith('/sums')) return new Response(`${goodSha}  ${zipName}\n`, { status: 200 });
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array([1, 2, 3, 4]));
          },
        });
        return new Response(stream, { status: 200, headers: { 'content-length': '1024' } });
      },
    });
    await stallUpdater.check();
    const stallRes = await stallUpdater.download();
    assert.equal(stallRes.downloading, false);
    assert.match(stallRes.error ?? '', /空闲超时/);
    assert.deepEqual(listPartFiles(updatesDir), []);
    assert.equal(existsSync(path.join(updatesDir, zipName)), false);

    // 4. 下载中途 cancelDownload() 中止且可恢复重新下载
    let emitChunk!: () => void;
    let attempt = 0;
    const cancelUpdater = new AppUpdate({
      currentVersion: '0.3.0',
      updatesDir,
      fetch: async (url) => {
        const u = String(url);
        if (u.includes('releases/latest')) {
          return new Response(
            JSON.stringify({
              tag_name: 'v0.4.0',
              assets: [
                { name: 'SHA256SUMS.txt', browser_download_url: 'https://mock.test/sums' },
                { name: zipName, browser_download_url: 'https://mock.test/slow.zip' },
              ],
            }),
            { status: 200 },
          );
        }
        if (u.endsWith('/sums')) return new Response(`${goodSha}  ${zipName}\n`, { status: 200 });
        attempt += 1;
        if (attempt === 1) {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              emitChunk = () => controller.enqueue(new Uint8Array([9, 8, 7]));
            },
          });
          return new Response(stream, { status: 200, headers: { 'content-length': String(payload.byteLength) } });
        }
        return new Response(payload, { status: 200, headers: { 'content-length': String(payload.byteLength) } });
      },
    });
    await cancelUpdater.check();
    const dlPromise = cancelUpdater.download();
    await new Promise((r) => setTimeout(r, 20));
    emitChunk();
    await new Promise((r) => setTimeout(r, 20));
    const cancelledSnap = cancelUpdater.cancelDownload();
    assert.equal(cancelledSnap.cancelled, true);
    assert.equal(cancelledSnap.downloading, false);
    const settledCancelled = await dlPromise;
    assert.equal(settledCancelled.cancelled, true);
    assert.equal(settledCancelled.error, undefined);
    assert.deepEqual(listPartFiles(updatesDir), []);
    const retryRes = await cancelUpdater.download();
    assert.equal(retryRes.error, undefined);
    assert.equal(retryRes.downloaded?.bytes, payload.byteLength);
    rmSync(path.join(updatesDir, zipName), { force: true });

    // 5. SHA-256 篡改
    const tamperUpdater = new AppUpdate({
      currentVersion: '0.3.0',
      updatesDir,
      fetch: async (url) => {
        const u = String(url);
        if (u.includes('releases/latest')) {
          return new Response(
            JSON.stringify({
              tag_name: 'v0.4.0',
              assets: [
                { name: 'SHA256SUMS.txt', browser_download_url: 'https://mock.test/sums' },
                { name: zipName, browser_download_url: 'https://mock.test/tamper.zip' },
              ],
            }),
            { status: 200 },
          );
        }
        if (u.endsWith('/sums')) return new Response(`${badSha}  ${zipName}\n`, { status: 200 });
        return new Response(payload, { status: 200, headers: { 'content-length': String(payload.byteLength) } });
      },
    });
    await tamperUpdater.check();
    const tamperRes = await tamperUpdater.download();
    assert.match(tamperRes.error ?? '', /SHA256/);
    assert.deepEqual(listPartFiles(updatesDir), []);
    assert.equal(existsSync(path.join(updatesDir, zipName)), false);

    // 6. 签名 Team ID 不符
    const sigUpdater = new AppUpdate({
      currentVersion: '0.3.0',
      updatesDir,
      expectedTeamId: 'GOODTEAM12',
      verifySignature: async () => ({ ok: true, teamId: 'EVILTEAM99' }),
      fetch: async (url) => {
        const u = String(url);
        if (u.includes('releases/latest')) {
          return new Response(
            JSON.stringify({
              tag_name: 'v0.4.0',
              assets: [
                { name: 'SHA256SUMS.txt', browser_download_url: 'https://mock.test/sums' },
                { name: zipName, browser_download_url: 'https://mock.test/sig.zip' },
              ],
            }),
            { status: 200 },
          );
        }
        if (u.endsWith('/sums')) return new Response(`${goodSha}  ${zipName}\n`, { status: 200 });
        return new Response(payload, { status: 200, headers: { 'content-length': String(payload.byteLength) } });
      },
    });
    await sigUpdater.check();
    const sigRes = await sigUpdater.download();
    assert.match(sigRes.error ?? '', /Team ID/);
    assert.deepEqual(listPartFiles(updatesDir), []);
    assert.equal(existsSync(path.join(updatesDir, zipName)), false);

    // 7. ENOSPC 写流失败
    const enospcUpdater = new AppUpdate({
      currentVersion: '0.3.0',
      updatesDir,
      createWriteStream: () =>
        new Writable({
          write(_chunk, _enc, cb) {
            cb(Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }));
          },
        }),
      fetch: async (url) => {
        const u = String(url);
        if (u.includes('releases/latest')) {
          return new Response(
            JSON.stringify({
              tag_name: 'v0.4.0',
              assets: [
                { name: 'SHA256SUMS.txt', browser_download_url: 'https://mock.test/sums' },
                { name: zipName, browser_download_url: 'https://mock.test/diskfull.zip' },
              ],
            }),
            { status: 200 },
          );
        }
        if (u.endsWith('/sums')) return new Response(`${goodSha}  ${zipName}\n`, { status: 200 });
        return new Response(payload, { status: 200, headers: { 'content-length': String(payload.byteLength) } });
      },
    });
    await enospcUpdater.check();
    const diskRes = await enospcUpdater.download();
    assert.match(diskRes.error ?? '', /ENOSPC/);
    assert.deepEqual(listPartFiles(updatesDir), []);
    assert.equal(existsSync(path.join(updatesDir, zipName)), false);

    // 8. Content-Length 不匹配
    const lenUpdater = new AppUpdate({
      currentVersion: '0.3.0',
      updatesDir,
      fetch: async (url) => {
        const u = String(url);
        if (u.includes('releases/latest')) {
          return new Response(
            JSON.stringify({
              tag_name: 'v0.4.0',
              assets: [
                { name: 'SHA256SUMS.txt', browser_download_url: 'https://mock.test/sums' },
                { name: zipName, browser_download_url: 'https://mock.test/short.zip' },
              ],
            }),
            { status: 200 },
          );
        }
        if (u.endsWith('/sums')) return new Response(`${goodSha}  ${zipName}\n`, { status: 200 });
        return new Response(payload, { status: 200, headers: { 'content-length': String(payload.byteLength + 10) } });
      },
    });
    await lenUpdater.check();
    const lenRes = await lenUpdater.download();
    assert.match(lenRes.error ?? '', /Content-Length/);
    assert.deepEqual(listPartFiles(updatesDir), []);

    // 9. 清理临时文件失败时在 error 消息中明示残留 .part-* 路径
    const lockedDir = makeTempDir('warren-w5-locked-');
    try {
      const residualUpdater = new AppUpdate({
        currentVersion: '0.3.0',
        updatesDir: lockedDir,
        expectedTeamId: 'GOODTEAM12',
        verifySignature: async () => {
          chmodSync(lockedDir, 0o555);
          return { ok: false, reason: 'bad sig' };
        },
        fetch: async (url) => {
          const u = String(url);
          if (u.includes('releases/latest')) {
            return new Response(
              JSON.stringify({
                tag_name: 'v0.4.0',
                assets: [
                  { name: 'SHA256SUMS.txt', browser_download_url: 'https://mock.test/sums' },
                  { name: zipName, browser_download_url: 'https://mock.test/lock.zip' },
                ],
              }),
              { status: 200 },
            );
          }
          if (u.endsWith('/sums')) return new Response(`${goodSha}  ${zipName}\n`, { status: 200 });
          return new Response(payload, { status: 200, headers: { 'content-length': String(payload.byteLength) } });
        },
      });
      await residualUpdater.check();
      const residualRes = await residualUpdater.download();
      if (process.getuid?.() !== 0) {
        assert.match(residualRes.error ?? '', /残留路径：.*\.part-/);
      }
    } finally {
      chmodSync(lockedDir, 0o755);
      rmSync(lockedDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(updatesDir, { recursive: true, force: true });
  }
});

test('F24.2：bin/ 零第三方包依赖 & 独立 CLI 启动器（PATH="" 无系统 node、冲突保护、移位修复与卸载）', () => {
  // 1. 静态核查 bin/ 下全部 .mjs 零第三方依赖
  const mjsFiles = collectMjsFiles(path.join(REPO_ROOT, 'bin'));
  assert.ok(mjsFiles.length >= 10);
  for (const file of mjsFiles) {
    const src = readFileSync(file, 'utf8');
    for (const match of src.matchAll(/\b(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g)) {
      const spec = match[1]!;
      assert.ok(
        spec.startsWith('node:') || spec.startsWith('./') || spec.startsWith('../'),
        `${path.relative(REPO_ROOT, file)} 引用了非标准库依赖: ${spec}`,
      );
    }
  }

  // 2. 启动器安装、PATH="" 实跑、冲突保护、应用移位检测与一键修复、安全卸载
  const root = makeTempDir('warren-w5-cli-');
  const fakeHome = path.join(root, 'home with space');
  const launcherPath = path.join(fakeHome, '.local', 'bin', 'warren');
  const movedAppDir = path.join(root, "App's Location");
  const movedAppExec = path.join(movedAppDir, 'Warren');
  const cliScriptPath = path.join(REPO_ROOT, 'bin', 'warren.mjs');

  try {
    // 未安装状态与 PATH 提示
    const initial = inspectCliLauncher({
      launcherPath,
      appExecPath: process.execPath,
      cliScriptPath,
      homeDir: fakeHome,
      pathEnv: '/usr/bin:/bin',
    });
    assert.equal(initial.installed, false);
    assert.equal(initial.inPath, false);
    assert.equal(initial.pathSnippet, 'export PATH="$HOME/.local/bin:$PATH"');

    // 安装并验证 PATH="" 无外部 node 环境真实执行 --version --json
    const installed = installCliLauncher({
      launcherPath,
      appExecPath: process.execPath,
      cliScriptPath,
      homeDir: fakeHome,
      pathEnv: path.dirname(launcherPath),
    });
    assert.equal(installed.ok, true);
    assert.equal(installed.status.managedByWarren, true);
    assert.equal(installed.status.brokenTarget, false);
    assert.equal(installed.status.inPath, true);
    assert.equal(statSync(launcherPath).mode & 0o111, 0o111);
    assert.ok(readFileSync(launcherPath, 'utf8').includes(CLI_LAUNCHER_MARKER));

    const out = execFileSync('/bin/sh', [launcherPath, '--version', '--json'], {
      env: { PATH: '', WARREN_HOME: path.join(root, 'empty-warren-home') },
      encoding: 'utf8',
    });
    const parsed = JSON.parse(out) as { cliVersion: string; rpcProtocolVersion: number };
    assert.ok(parsed.cliVersion && parsed.cliVersion !== 'unknown');
    assert.equal(parsed.rpcProtocolVersion, RPC_PROTOCOL_VERSION);

    // 应用移位：先指向一个临时可执行副本，移走后验证 brokenTarget === true 与修复
    const tempExec = path.join(root, 'Warren-original');
    writeFileSync(tempExec, `#!/bin/sh\nexec '${process.execPath}' "$@"\n`, { mode: 0o755 });
    chmodSync(tempExec, 0o755);
    const installMoved = installCliLauncher({
      launcherPath,
      appExecPath: tempExec,
      cliScriptPath,
      homeDir: fakeHome,
      pathEnv: '',
    });
    assert.equal(installMoved.ok, true);
    mkdirSync(movedAppDir, { recursive: true });
    renameSync(tempExec, movedAppExec);
    const broken = inspectCliLauncher({
      launcherPath,
      appExecPath: movedAppExec,
      cliScriptPath,
      homeDir: fakeHome,
      pathEnv: '',
    });
    assert.equal(broken.brokenTarget, true);
    assert.throws(
      () => execFileSync('/bin/sh', [launcherPath, '--version'], { env: { PATH: '' }, encoding: 'utf8' }),
      /修复命令行链接/,
    );
    const repaired = installCliLauncher({
      launcherPath,
      appExecPath: movedAppExec,
      cliScriptPath,
      homeDir: fakeHome,
      pathEnv: '',
    });
    assert.equal(repaired.ok, true);
    assert.equal(repaired.status.brokenTarget, false);

    // 卸载受控启动器
    const uninstalled = uninstallCliLauncher({ launcherPath, homeDir: fakeHome, pathEnv: '' });
    assert.equal(uninstalled.ok, true);
    assert.equal(uninstalled.status.installed, false);

    // 冲突保护：用户自有同名文件
    writeFileSync(launcherPath, '#!/bin/sh\necho user-owned\n', { mode: 0o755 });
    const conflictStatus = inspectCliLauncher({ launcherPath, homeDir: fakeHome, pathEnv: '' });
    assert.equal(conflictStatus.conflictExistingFile, true);
    assert.equal(conflictStatus.managedByWarren, false);
    const refusedInstall = installCliLauncher({
      launcherPath,
      appExecPath: process.execPath,
      cliScriptPath,
      homeDir: fakeHome,
      pathEnv: '',
    });
    assert.equal(refusedInstall.ok, false);
    assert.equal(refusedInstall.conflict, true);
    assert.match(readFileSync(launcherPath, 'utf8'), /user-owned/);
    const refusedUninstall = uninstallCliLauncher({ launcherPath, homeDir: fakeHome, pathEnv: '' });
    assert.equal(refusedUninstall.ok, false);
    assert.equal(refusedUninstall.conflict, true);
    assert.equal(existsSync(launcherPath), true);

    // 冲突保护：悬空符号链接同样拒绝覆盖/删除
    const symlinkLauncher = path.join(fakeHome, '.local', 'bin', 'warren-link');
    symlinkSync(path.join(root, 'missing-target'), symlinkLauncher);
    assert.equal(inspectCliLauncher({ launcherPath: symlinkLauncher, homeDir: fakeHome }).conflictExistingFile, true);
    assert.equal(
      installCliLauncher({
        launcherPath: symlinkLauncher,
        appExecPath: process.execPath,
        cliScriptPath,
        homeDir: fakeHome,
      }).conflict,
      true,
    );
    assert.equal(uninstallCliLauncher({ launcherPath: symlinkLauncher, homeDir: fakeHome }).conflict, true);

    // 软链 appExecPath 与 cliScriptPath 指向真实可执行/脚本时必须允许安装并可运行
    const realExecLink = path.join(root, 'warren-exec-symlink');
    const realScriptLink = path.join(root, 'warren-cli-symlink.mjs');
    const symlinkTargetLauncher = path.join(fakeHome, '.local', 'bin', 'warren-via-links');
    symlinkSync(process.execPath, realExecLink);
    symlinkSync(cliScriptPath, realScriptLink);
    const symlinkTargetInstall = installCliLauncher({
      launcherPath: symlinkTargetLauncher,
      appExecPath: realExecLink,
      cliScriptPath: realScriptLink,
      homeDir: fakeHome,
      pathEnv: '',
    });
    assert.equal(symlinkTargetInstall.ok, true);
    assert.equal(symlinkTargetInstall.status.brokenTarget, false);
    const symlinkOut = execFileSync('/bin/sh', [symlinkTargetLauncher, '--version', '--json'], {
      env: { PATH: '', WARREN_HOME: path.join(root, 'empty-warren-home-link') },
      encoding: 'utf8',
    });
    assert.equal(JSON.parse(symlinkOut).rpcProtocolVersion, RPC_PROTOCOL_VERSION);

    // forceOverwriteWarren: false 拒绝覆盖受管启动器；true 允许修复受管启动器，但仍绝不覆盖非受控用户文件
    const managedPath = path.join(fakeHome, '.local', 'bin', 'warren-managed');
    assert.equal(
      installCliLauncher({
        launcherPath: managedPath,
        appExecPath: process.execPath,
        cliScriptPath,
        homeDir: fakeHome,
      }).ok,
      true,
    );
    const beforeManagedContent = readFileSync(managedPath, 'utf8');
    const refuseManagedOverwrite = installCliLauncher({
      launcherPath: managedPath,
      appExecPath: realExecLink,
      cliScriptPath: realScriptLink,
      homeDir: fakeHome,
      forceOverwriteWarren: false,
    });
    assert.equal(refuseManagedOverwrite.ok, false);
    assert.equal(readFileSync(managedPath, 'utf8'), beforeManagedContent);
    const allowManagedOverwrite = installCliLauncher({
      launcherPath: managedPath,
      appExecPath: realExecLink,
      cliScriptPath: realScriptLink,
      homeDir: fakeHome,
      forceOverwriteWarren: true,
    });
    assert.equal(allowManagedOverwrite.ok, true);
    assert.equal(allowManagedOverwrite.status.targetAppExecPath, realExecLink);

    const refuseUserOverwriteEvenForced = installCliLauncher({
      launcherPath,
      appExecPath: process.execPath,
      cliScriptPath,
      homeDir: fakeHome,
      forceOverwriteWarren: true,
    });
    assert.equal(refuseUserOverwriteEvenForced.ok, false);
    assert.equal(refuseUserOverwriteEvenForced.conflict, true);
    assert.match(readFileSync(launcherPath, 'utf8'), /user-owned/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('F24.2：RPC 协议版本双端一致性、双向兼容矩阵与不兼容写操作拦截', async () => {
  assert.equal(CLI_RPC_PROTOCOL_VERSION, RPC_PROTOCOL_VERSION);
  assert.equal(CLI_MIN_COMPATIBLE_RPC_PROTOCOL, MIN_COMPATIBLE_RPC_PROTOCOL);

  const cases = [
    { clientProtocol: 2, serverProtocol: undefined, minCompatibleServerProtocol: 1 },
    { clientProtocol: 2, serverProtocol: undefined, minCompatibleServerProtocol: 2 },
    { clientProtocol: 2, serverProtocol: 1, minCompatibleServerProtocol: 1 },
    { clientProtocol: 2, serverProtocol: 1, minCompatibleServerProtocol: 2 },
    { clientProtocol: 2, serverProtocol: 2, minCompatibleServerProtocol: 1 },
    { clientProtocol: 2, serverProtocol: 3, minCompatibleClientProtocol: 2 },
    { clientProtocol: 2, serverProtocol: 3, minCompatibleClientProtocol: 3 },
    { clientProtocol: 2, serverProtocol: 3, minCompatibleClientProtocol: undefined },
    { clientProtocol: 2, serverProtocol: 0, minCompatibleServerProtocol: 1 },
    { clientProtocol: 0, serverProtocol: 2, minCompatibleServerProtocol: 1 },
  ];
  for (const input of cases) {
    assert.deepEqual(evaluateCliRpcCompatibility(input), evaluateRpcCompatibility(input));
  }
  assert.equal(evaluateRpcCompatibility(cases[0]!).compatible, true);
  assert.equal(evaluateRpcCompatibility(cases[1]!).compatible, false);
  assert.equal(evaluateRpcCompatibility(cases[3]!).reason, 'server-too-old');
  assert.equal(evaluateRpcCompatibility(cases[5]!).compatible, true);
  assert.equal(evaluateRpcCompatibility(cases[6]!).reason, 'client-too-old');
  assert.equal(evaluateRpcCompatibility(cases[7]!).reason, 'client-too-old');
  assert.equal(evaluateRpcCompatibility(cases[8]!).reason, 'invalid-protocol');

  for (const method of ['env.list', 'system.handshake', 'browser.read', 'env.create', 'browser.click', 'unknown.op']) {
    assert.equal(isCliMutatingRpcMethod(method), isMutatingRpcMethod(method), `method=${method}`);
  }
  assert.equal(isMutatingRpcMethod('env.list'), false);
  assert.equal(isMutatingRpcMethod('system.handshake'), false);
  assert.equal(isMutatingRpcMethod('env.create'), true);
  assert.equal(isMutatingRpcMethod('unknown.op'), true);

  // Mock Unix socket：验证写操作预检拦截 + 正常握手
  const dir = makeTempDir('warren-w5-rpc-');
  const socketPath = path.join(dir, 'envd.sock');
  const runtimeFile = path.join(dir, 'runtime.json');
  const received: Array<{ method: string; protocolVersion?: number }> = [];
  const server = net.createServer((socket) => {
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const idx = buffer.indexOf('\n');
      if (idx < 0) return;
      const req = JSON.parse(buffer.slice(0, idx)) as {
        id: string;
        method: string;
        protocolVersion?: number;
      };
      received.push({ method: req.method, protocolVersion: req.protocolVersion });
      if (req.method === 'system.handshake') {
        socket.write(
          JSON.stringify({
            id: req.id,
            ok: true,
            protocolVersion: 99,
            minCompatibleClientProtocol: 90,
            result: { appVersion: '9.0.0', serverProtocolVersion: 99, minCompatibleClientProtocol: 90 },
          }) + '\n',
        );
        return;
      }
      if (req.method === 'env.list') {
        socket.write(JSON.stringify({ id: req.id, ok: true, protocolVersion: 99, result: [] }) + '\n');
        return;
      }
      socket.write(JSON.stringify({ id: req.id, ok: true, result: { ok: true } }) + '\n');
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, () => resolve()));
  writeFileSync(
    runtimeFile,
    JSON.stringify({ socketPath, token: 't', rpcProtocolVersion: 99, minCompatibleClientProtocol: 90 }),
  );
  try {
    const rpc = createRpcClient({ runtimeFile });
    await assert.rejects(
      () => rpc.call('env.create', { id: 'bad' }),
      (err: Error & { code?: string }) => {
        assert.equal(err.code, 'PROTOCOL_MISMATCH');
        return true;
      },
    );
    assert.equal(received.length, 0, '不兼容时破坏性写操作必须在发包前被拦截');

    const statusOut = await captureOutput(() => runCli(['env', 'status', '--json'], { rpc }));
    assert.equal(statusOut.result, 0);
    const statusJson = JSON.parse(statusOut.stdout) as { compatible: boolean; serverProtocolVersion: number };
    assert.equal(statusJson.compatible, false);
    assert.equal(statusJson.serverProtocolVersion, 99);

    const versionOut = await captureOutput(() => runCli(['--version', '--json'], { rpc }));
    assert.equal(versionOut.result, 0);
    const versionJson = JSON.parse(versionOut.stdout) as {
      rpcProtocolVersion: number;
      serverProtocolVersion: number;
      compatible: boolean;
    };
    assert.equal(versionJson.rpcProtocolVersion, RPC_PROTOCOL_VERSION);
    assert.equal(versionJson.serverProtocolVersion, 99);
    assert.equal(versionJson.compatible, false);

    // 读操作附带 protocolVersion 且不阻断排查
    const listRes = await rpc.call('env.list');
    assert.deepEqual(listRes, []);
    assert.equal(received.at(-1)?.protocolVersion, RPC_PROTOCOL_VERSION);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('F24.1：forge.config.cjs 签名硬门与 ci.yml 关键校验条款', () => {
  const cleanEnv = { PATH: process.env.PATH ?? '' };
  for (const extra of [
    { WARREN_REQUIRE_SIGNING: '1' },
    { WARREN_RELEASE_CHANNEL: 'stable' },
    { GITHUB_REF: 'refs/tags/v0.3.6' },
  ]) {
    assert.throws(
      () =>
        execFileSync(process.execPath, ['-e', "require('./forge.config.cjs')"], {
          cwd: REPO_ROOT,
          env: { ...cleanEnv, ...extra },
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        }),
      /正式发布签名硬门拒绝未签名出包/,
    );
  }

  const previewRaw = execFileSync(
    process.execPath,
    [
      '-e',
      "const c = require('./forge.config.cjs'); console.log(JSON.stringify({ extraResource: c.packagerConfig.extraResource, hasSign: Boolean(c.packagerConfig.osxSign), hasNotarize: Boolean(c.packagerConfig.osxNotarize) }));",
    ],
    {
      cwd: REPO_ROOT,
      env: { ...cleanEnv, WARREN_RELEASE_CHANNEL: 'preview' },
      encoding: 'utf8',
    },
  );
  const preview = JSON.parse(previewRaw) as { extraResource: string[]; hasSign: boolean; hasNotarize: boolean };
  assert.ok(preview.extraResource.includes('./build/official-plugins'));
  assert.equal(preview.hasSign, false);
  assert.equal(preview.hasNotarize, false);

  const credsWithoutFlagRaw = execFileSync(
    process.execPath,
    [
      '-e',
      "const c = require('./forge.config.cjs'); console.log(JSON.stringify({ hasSign: Boolean(c.packagerConfig.osxSign), hasNotarize: Boolean(c.packagerConfig.osxNotarize) }));",
    ],
    {
      cwd: REPO_ROOT,
      env: {
        ...cleanEnv,
        GITHUB_REF: 'refs/heads/main',
        APPLE_ID: '[REDACTED]',
        APPLE_APP_SPECIFIC_PASSWORD: '[REDACTED]',
        APPLE_TEAM_ID: 'TEAM000001',
      },
      encoding: 'utf8',
    },
  );
  const credsWithoutFlag = JSON.parse(credsWithoutFlagRaw) as { hasSign: boolean; hasNotarize: boolean };
  assert.equal(credsWithoutFlag.hasSign, false);
  assert.equal(credsWithoutFlag.hasNotarize, false);

  const signedRaw = execFileSync(
    process.execPath,
    [
      '-e',
      "const c = require('./forge.config.cjs'); console.log(JSON.stringify({ hardenedRuntime: c.packagerConfig.osxSign?.hardenedRuntime, hasNotarize: Boolean(c.packagerConfig.osxNotarize) }));",
    ],
    {
      cwd: REPO_ROOT,
      env: {
        ...cleanEnv,
        WARREN_REQUIRE_SIGNING: '1',
        WARREN_ENABLE_SIGNING: '1',
        APPLE_ID: '[REDACTED]',
        APPLE_APP_SPECIFIC_PASSWORD: '[REDACTED]',
        APPLE_TEAM_ID: 'TEAM000001',
      },
      encoding: 'utf8',
    },
  );
  const signed = JSON.parse(signedRaw) as { hardenedRuntime: boolean; hasNotarize: boolean };
  assert.equal(signed.hardenedRuntime, true);
  assert.equal(signed.hasNotarize, true);

  const ciYaml = readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  for (const needle of [
    'node ./scripts/pack-official-plugins.mjs',
    'npm run check:account-manager',
    '-preview',
    'Developer ID Application',
    'codesign --verify --deep --strict',
    'flags=0x10000(runtime)',
    'xcrun stapler validate',
    'spctl -a -t exec -vv',
    'if: always()',
    'security delete-keychain',
    'sha256sum -c SHA256SUMS.txt',
  ]) {
    assert.ok(ciYaml.includes(needle), `ci.yml 缺少关键条款: ${needle}`);
  }
});

test('F24.3：生产稳定版（isPackaged + stable）默认路径 fail-closed 强验签并清理 .part-*', async (t) => {
  if (process.platform !== 'darwin') {
    t.skip('codesign 生产验签默认路径仅适用于 macOS');
    return;
  }
  const updatesDir = makeTempDir('warren-w5-prodsig-');
  const appStageDir = makeTempDir('warren-w5-unsigned-app-');
  const zipPath = path.join(appStageDir, 'unsigned.zip');
  const zipName = 'Warren-darwin-arm64-0.4.0.zip';
  const origEnvTeamId = process.env.WARREN_EXPECTED_TEAM_ID;
  delete process.env.WARREN_EXPECTED_TEAM_ID;

  try {
    // 构造未签名的合成 Warren.app zip 归档
    const fakeAppExec = path.join(appStageDir, 'Warren.app', 'Contents', 'MacOS', 'Warren');
    mkdirSync(path.dirname(fakeAppExec), { recursive: true });
    writeFileSync(fakeAppExec, '#!/bin/sh\necho unsigned\n', { mode: 0o755 });
    writeFileSync(
      path.join(appStageDir, 'Warren.app', 'Contents', 'Info.plist'),
      '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>dev.saywhy.warren</string></dict></plist>',
    );
    execFileSync('/usr/bin/ditto', ['-c', '-k', '--keepParent', path.join(appStageDir, 'Warren.app'), zipPath]);
    const unsignedZip = readFileSync(zipPath);
    const unsignedSha = createHash('sha256').update(unsignedZip).digest('hex');

    const mockFetch: typeof fetch = async (url) => {
      const u = String(url);
      if (u.includes('releases/latest')) {
        return new Response(
          JSON.stringify({
            tag_name: 'v0.4.0',
            assets: [
              { name: 'SHA256SUMS.txt', browser_download_url: 'https://mock.test/sums' },
              { name: zipName, browser_download_url: 'https://mock.test/unsigned.zip' },
            ],
          }),
          { status: 200 },
        );
      }
      if (u.endsWith('/sums')) return new Response(`${unsignedSha}  ${zipName}\n`, { status: 200 });
      return new Response(unsignedZip, {
        status: 200,
        headers: { 'content-length': String(unsignedZip.byteLength) },
      });
    };

    // 1. 无 verifySignature、无 expectedTeamId、无有效运行包 TeamIdentifier -> 必 fail-closed
    const noTeamUpdater = new AppUpdate({
      currentVersion: '0.3.0',
      updatesDir,
      channel: 'stable',
      isPackaged: true,
      fetch: mockFetch,
    });
    await noTeamUpdater.check();
    const noTeamRes = await noTeamUpdater.download();
    assert.match(noTeamRes.error ?? '', /缺少预期 Apple Team ID/);
    assert.deepEqual(listPartFiles(updatesDir), []);
    assert.equal(existsSync(path.join(updatesDir, zipName)), false);

    // 2. 无 verifySignature、配置 expectedTeamId -> 走真实 verifyMacZipSignature 拒绝未签名合成 .zip
    const withTeamUpdater = new AppUpdate({
      currentVersion: '0.3.0',
      updatesDir,
      channel: 'stable',
      isPackaged: true,
      expectedTeamId: 'GOODTEAM12',
      fetch: mockFetch,
    });
    await withTeamUpdater.check();
    const withTeamRes = await withTeamUpdater.download();
    assert.match(withTeamRes.error ?? '', /安装包签名校验未通过/);
    assert.deepEqual(listPartFiles(updatesDir), []);
    assert.equal(existsSync(path.join(updatesDir, zipName)), false);

    // 3. 无 verifySignature、无 expectedTeamId、但运行包解析返回 Team ID -> 同样走真实 codesign 拒绝未签名 .zip
    const resolvedTeamUpdater = new AppUpdate({
      currentVersion: '0.3.0',
      updatesDir,
      channel: 'stable',
      isPackaged: true,
      resolveRunningTeamId: async () => 'SELFTEAM01',
      fetch: mockFetch,
    });
    await resolvedTeamUpdater.check();
    const resolvedTeamRes = await resolvedTeamUpdater.download();
    assert.match(resolvedTeamRes.error ?? '', /安装包签名校验未通过/);
    assert.deepEqual(listPartFiles(updatesDir), []);
    assert.equal(existsSync(path.join(updatesDir, zipName)), false);
  } finally {
    if (origEnvTeamId !== undefined) process.env.WARREN_EXPECTED_TEAM_ID = origEnvTeamId;
    else delete process.env.WARREN_EXPECTED_TEAM_ID;
    rmSync(updatesDir, { recursive: true, force: true });
    rmSync(appStageDir, { recursive: true, force: true });
  }
});

test('F24.1：forge.config.cjs hooks.prePackage 校验 build/official-plugins 正反路径', async () => {
  const forgeConfigPath = path.join(REPO_ROOT, 'forge.config.cjs');
  const script = `const cfg = require(${JSON.stringify(forgeConfigPath)}); cfg.hooks.prePackage().then(() => process.exit(0), (e) => { console.error(e.message); process.exit(1); });`;
  const cleanEnv = { PATH: process.env.PATH ?? '', WARREN_RELEASE_CHANNEL: 'preview' };

  // 正路径：当前仓库已有 build/official-plugins 及清单内 .tgz
  execFileSync(process.execPath, ['-e', script], {
    cwd: REPO_ROOT,
    env: cleanEnv,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  // 反路径 1：目录与 official-catalog.json 缺失
  const emptyDir = makeTempDir('warren-w5-forge-empty-');
  try {
    assert.throws(
      () =>
        execFileSync(process.execPath, ['-e', script], {
          cwd: emptyDir,
          env: cleanEnv,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        }),
      /Missing bundled official plugins under build\/official-plugins\/\. Run "npm run pack:official-plugins" \(or "npm run bootstrap:all"\) before packaging\./,
    );
  } finally {
    rmSync(emptyDir, { recursive: true, force: true });
  }

  // 反路径 2：official-catalog.json 存在但清单内 .tgz 缺失
  const missingTgzDir = makeTempDir('warren-w5-forge-missing-tgz-');
  try {
    const dir = path.join(missingTgzDir, 'build', 'official-plugins');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      path.join(dir, 'official-catalog.json'),
      JSON.stringify({ schemaVersion: 1, plugins: [{ archiveFileName: 'missing-plugin-1.0.0.tgz' }] }),
    );
    assert.throws(
      () =>
        execFileSync(process.execPath, ['-e', script], {
          cwd: missingTgzDir,
          env: cleanEnv,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        }),
      /missing-plugin-1\.0\.0\.tgz/,
    );
  } finally {
    rmSync(missingTgzDir, { recursive: true, force: true });
  }
});
