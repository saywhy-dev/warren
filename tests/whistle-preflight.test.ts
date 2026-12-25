import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { checkRootCa, checkW2, combine, interpreterOf, isVolatilePath } from '../plugins/whistle/preflight.mjs';
import { resolveW2 } from '../plugins/whistle/lib/w2-client.mjs';

const ROOT = path.join(import.meta.dirname, '..');

const nodeW2 = {
  file: '/opt/homebrew/bin/w2',
  label: '/opt/homebrew/bin/w2',
  exists: true,
  executable: true,
  runsWithExecPath: false,
  head: '#!/usr/bin/env node\nrequire("./bin");\n',
  nodeOnPath: '/opt/homebrew/bin/node',
  pathEnv: '/opt/homebrew/bin:/usr/bin:/bin',
  fileExists: () => true,
};

const codes = (result: { errors: Array<{ code: string }> }) => result.errors.map((item) => item.code);
const warningCodes = (result: { warnings: Array<{ code: string }> }) => result.warnings.map((item) => item.code);

test('w2 是 node 壳脚本但 PATH 里没有 node → WHISTLE_NODE_NOT_FOUND', () => {
  const result = checkW2({ ...nodeW2, nodeOnPath: null });
  assert.equal(result.ok, false);
  assert.deepEqual(codes(result), ['WHISTLE_NODE_NOT_FOUND']);
  assert.match(result.errors[0].hint, /w2Path|whistle\.js/);

  const healthy = checkW2(nodeW2);
  assert.equal(healthy.ok, true, JSON.stringify(healthy.errors));
});

test('w2 不存在 / 没有执行位各自有错误码', () => {
  assert.deepEqual(codes(checkW2({ ...nodeW2, exists: false })), ['WHISTLE_W2_NOT_FOUND']);
  assert.deepEqual(codes(checkW2({ ...nodeW2, executable: false })), ['WHISTLE_W2_NOT_EXECUTABLE']);
});

test('内置 whistle.js 用 app 自带 node 执行，不要求执行位也不查 PATH 里的 node', () => {
  const result = checkW2({
    ...nodeW2,
    file: '/plugins/whistle/node_modules/whistle/bin/whistle.js',
    head: '',
    executable: false,
    runsWithExecPath: true,
    nodeOnPath: null,
  });
  assert.equal(result.ok, true, JSON.stringify(result.errors));
});

test('shebang 指到不存在的绝对 node 路径也算 node 缺失', () => {
  const result = checkW2({
    ...nodeW2,
    head: '#!/usr/local/bin/node\n',
    fileExists: (file: string) => file !== '/usr/local/bin/node',
  });
  assert.deepEqual(codes(result), ['WHISTLE_NODE_NOT_FOUND']);
});

test('/tmp 下的 w2Path 只发 WHISTLE_W2_PATH_VOLATILE 警告，不阻止启动', () => {
  const result = checkW2({ ...nodeW2, file: '/tmp/w2-snapshot/w2', label: '/tmp/w2-snapshot/w2' });
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.deepEqual(warningCodes(result), ['WHISTLE_W2_PATH_VOLATILE']);
  assert.equal(isVolatilePath('/tmp/w2'), true);
  assert.equal(isVolatilePath('/private/tmp/w2'), true);
  assert.equal(isVolatilePath('/var/folders/x/y/w2'), true);
  assert.equal(isVolatilePath('/opt/homebrew/bin/w2'), false);
});

test('shebang 解析区分 env node / 绝对 node / 其他解释器', () => {
  assert.equal(interpreterOf('#!/usr/bin/env node\n').kind, 'node-from-path');
  assert.equal(interpreterOf('#!/usr/local/bin/node\n').kind, 'node-absolute');
  assert.equal(interpreterOf('#!/bin/sh\n').kind, 'other');
  assert.equal(interpreterOf('\x7fELF').kind, 'none');
});

test('根证书：缺失只提示，存在但解析不了是硬错误', () => {
  const pending = checkRootCa({ file: '/root/.whistle/certs/root.crt', exists: false });
  assert.equal(pending.ok, true);
  assert.deepEqual(warningCodes(pending), ['WHISTLE_ROOT_CA_PENDING']);

  const notPem = checkRootCa({
    file: '/root/root.crt',
    exists: true,
    readFile: () => 'garbage',
    parse: () => {},
  });
  assert.deepEqual(codes(notPem), ['WHISTLE_ROOT_CA_INVALID']);

  const unparsable = checkRootCa({
    file: '/root/root.crt',
    exists: true,
    readFile: () => '-----BEGIN CERTIFICATE-----\nAAA\n-----END CERTIFICATE-----',
    parse: () => {
      throw new Error('bad asn1');
    },
  });
  assert.deepEqual(codes(unparsable), ['WHISTLE_ROOT_CA_INVALID']);
  assert.match(unparsable.errors[0].message, /bad asn1/);

  const ok = checkRootCa({
    file: '/root/root.crt',
    exists: true,
    readFile: () => '-----BEGIN CERTIFICATE-----\nAAA\n-----END CERTIFICATE-----',
    parse: () => {},
  });
  assert.equal(ok.ok, true);
});

test('combine 汇总错误与警告', () => {
  const merged = combine([
    checkW2({ ...nodeW2, nodeOnPath: null }),
    checkRootCa({ file: '/tmp/root.crt', exists: false }),
  ]);
  assert.equal(merged.ok, false);
  assert.deepEqual(
    merged.errors.map((item: { code: string }) => item.code),
    ['WHISTLE_NODE_NOT_FOUND'],
  );
  assert.equal(merged.warnings.length, 1);
});

test('resolveW2 默认拒绝回退系统 PATH 上的假 w2，仅 allowSystemW2=true 才命中', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'warren-w2-isolation-'));
  const fakeW2 = path.join(dir, 'w2');
  const missingBundled = path.join(dir, 'missing-whistle.js');
  const prevPath = process.env.PATH;

  await writeFile(fakeW2, '#!/bin/sh\necho fake-w2\n');
  await chmod(fakeW2, 0o755);
  process.env.PATH = dir;

  const makeHost = (settings: Record<string, unknown>) => {
    const warnings: string[] = [];
    return {
      warnings,
      host: {
        settings: { get: async () => settings },
        log: {
          warn: async (msg: string) => {
            warnings.push(msg);
          },
        },
      },
    };
  };

  try {
    const defaultCase = makeHost({});
    await assert.rejects(
      () => resolveW2(defaultCase.host, { bundledPath: missingBundled }),
      (error: Error & { code?: string }) => {
        assert.equal(error.code, 'WHISTLE_W2_NOT_FOUND');
        assert.match(error.message, /bootstrap:all/);
        return true;
      },
    );

    const optInCase = makeHost({ allowSystemW2: true });
    const resolved = await resolveW2(optInCase.host, { bundledPath: missingBundled });
    assert.ok(resolved);
    assert.equal(resolved.source, 'path');
    assert.equal(resolved.scriptFile, fakeW2);
  } finally {
    if (prevPath === undefined) {
      delete process.env.PATH;
    } else {
      process.env.PATH = prevPath;
    }
    await rm(dir, { recursive: true, force: true });
  }
});

test('resolveW2 将 options.bundledPath: null 视为空路径，不误当作字符串 "null"', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'warren-w2-null-bundled-'));
  const literalNullFile = path.join(dir, 'null');
  const prevCwd = process.cwd();
  const prevPath = process.env.PATH;

  await writeFile(literalNullFile, '#!/bin/sh\necho fake-null\n');
  await chmod(literalNullFile, 0o755);
  process.env.PATH = dir;

  const host = {
    settings: { get: async () => ({}) },
    log: { warn: async () => {} },
  };

  try {
    process.chdir(dir);
    await assert.rejects(
      () => resolveW2(host, { bundledPath: null }),
      (error: Error & { code?: string }) => {
        assert.equal(error.code, 'WHISTLE_W2_NOT_FOUND');
        return true;
      },
    );
  } finally {
    process.chdir(prevCwd);
    if (prevPath === undefined) {
      delete process.env.PATH;
    } else {
      process.env.PATH = prevPath;
    }
    await rm(dir, { recursive: true, force: true });
  }
});

test('check-plugin-deps.mjs --root=<空目录> 必以退出码 1 失败并提示 bootstrap:all', async () => {
  const emptyDir = await mkdtemp(path.join(os.tmpdir(), 'warren-empty-deps-'));
  try {
    const result = spawnSync(
      process.execPath,
      [path.join(ROOT, 'scripts', 'check-plugin-deps.mjs'), `--root=${emptyDir}`],
      {
        encoding: 'utf8',
        timeout: 15_000,
      },
    );
    assert.equal(result.status, 1);
    const combined = `${result.stdout}${result.stderr}`;
    assert.match(combined, /bootstrap:all/);
    assert.match(combined, /whistle\.js/);
  } finally {
    await rm(emptyDir, { recursive: true, force: true });
  }
});

test('check-plugin-deps.mjs 与 bootstrap-all.mjs 拒绝未知 CLI 参数并返回退出码 1', () => {
  for (const scriptName of ['check-plugin-deps.mjs', 'bootstrap-all.mjs']) {
    const result = spawnSync(process.execPath, [path.join(ROOT, 'scripts', scriptName), '--unknown-flag'], {
      encoding: 'utf8',
      timeout: 15_000,
    });
    assert.equal(result.status, 1, `${scriptName} 遇到 --unknown-flag 应退出 1，实际 ${String(result.status)}`);
    assert.match(`${result.stdout}${result.stderr}`, /未知参数|--unknown-flag/);
  }
});
