import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { builtinModules, createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { build } from 'esbuild';
import { resolveCurrentCliScriptPath } from '../src/main/cli-launcher.ts';
import { resolveOfficialCatalogDir } from '../src/main/plugins/official-catalog.ts';
import { dispatchRpc, type DispatchDeps } from '../src/main/rpc/registry.ts';
import { resolveRepoPath, resolveRepoRoot } from '../src/main/runtime-path.ts';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const SIMULATED_CJS_BUILD_DIR = path.join(REPO_ROOT, '.vite', 'build');
const ROOT_PKG = JSON.parse(readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as { version: string };
const CJS_EXTERNALS = [
  'electron',
  'electron/common',
  'electron/main',
  ...builtinModules.flatMap((m) => [m, `node:${m}`]),
];

function makeHandshakeDeps(): DispatchDeps {
  return {
    manager: {
      list: () => [],
      isDormant: () => false,
    } as never,
    store: { record: () => {}, get: () => undefined } as never,
    plugins: { list: async () => [] } as never,
    skillSourceDir: path.join(REPO_ROOT, 'skills'),
    isPackaged: false,
    quit: () => {},
  };
}

async function loadBundledCjsModule<T>(entryRelPath: string, fakeDirname: string): Promise<T> {
  const result = await build({
    entryPoints: [path.join(REPO_ROOT, entryRelPath)],
    bundle: true,
    format: 'cjs',
    platform: 'node',
    write: false,
    external: CJS_EXTERNALS,
    logLevel: 'silent',
    // 复刻 Vite CJS 打包产物行为：import.meta.dirname 被擦除为 undefined，仅保留 __dirname
    define: {
      'import.meta.dirname': 'undefined',
    },
  });
  const outputFile = result.outputFiles[0];
  assert.ok(outputFile, `esbuild 未输出产物: ${entryRelPath}`);
  const cjsRequire = createRequire(import.meta.url);
  const mod = { exports: {} as T };
  const filename = path.join(fakeDirname, 'main.cjs');
  const wrapped = `(function (exports, require, module, __filename, __dirname) {\n${outputFile.text}\n});`;
  const fn = vm.runInThisContext(wrapped, { filename }) as (
    exports: T,
    require: NodeRequire,
    module: { exports: T },
    __filename: string,
    __dirname: string,
  ) => void;
  fn(mod.exports, cjsRequire, mod, filename, fakeDirname);
  return mod.exports;
}

void test('runtime-path: 2 层/3 层目录探测及缺失 package.json 回退', () => {
  assert.equal(resolveRepoRoot(path.join(REPO_ROOT, '.vite', 'build')), REPO_ROOT);
  assert.equal(resolveRepoRoot(path.join(REPO_ROOT, 'src', 'main')), REPO_ROOT);
  assert.equal(resolveRepoRoot(path.join(REPO_ROOT, 'src', 'main', 'plugins')), REPO_ROOT);
  assert.equal(resolveRepoRoot(path.join(REPO_ROOT, '.vite', 'build', 'chunks')), REPO_ROOT);
  assert.equal(
    resolveRepoPath(['build', 'official-plugins'], path.join(REPO_ROOT, '.vite', 'build')),
    path.join(REPO_ROOT, 'build', 'official-plugins'),
  );

  // 2 层仓根已存在 package.json 时不得越界上探到父目录；缺失时才回退 3 层，均缺失则返回 2 层
  const tempParent = mkdtempSync(path.join(os.tmpdir(), 'warren-rtpath-'));
  try {
    const fakeRoot = path.join(tempParent, 'repo');
    const nestedBuild = path.join(fakeRoot, '.vite', 'build');
    writeFileSync(path.join(tempParent, 'package.json'), '{"name":"outer"}\n', 'utf8');
    // 仅父目录（3 层）有 package.json -> 命中 3 层
    assert.equal(resolveRepoRoot(nestedBuild), tempParent);
    // 2 层与 3 层同时有 package.json -> 严格锁定在 2 层，不越界上探
    const innerRoot = path.join(tempParent, 'inner');
    const innerBuild = path.join(innerRoot, '.vite', 'build');
    rmSync(innerRoot, { recursive: true, force: true });
    assert.equal(resolveRepoRoot(innerBuild), tempParent);
    mkdirSync(innerRoot, { recursive: true });
    writeFileSync(path.join(innerRoot, 'package.json'), '{"name":"inner"}\n', 'utf8');
    assert.equal(resolveRepoRoot(innerBuild), innerRoot);
    assert.equal(
      resolveRepoPath(['build', 'official-plugins'], innerBuild),
      path.join(innerRoot, 'build', 'official-plugins'),
    );
  } finally {
    rmSync(tempParent, { recursive: true, force: true });
  }
  const emptyParent = mkdtempSync(path.join(os.tmpdir(), 'warren-rtpath-empty-'));
  try {
    const innerRepo = path.join(emptyParent, 'repo');
    assert.equal(resolveRepoRoot(path.join(innerRepo, '.vite', 'build')), innerRepo);
  } finally {
    rmSync(emptyParent, { recursive: true, force: true });
  }
});

void test('ESM 源码直导：3 处路径均准确命中实存目标', async () => {
  const catalogDir = resolveOfficialCatalogDir();
  assert.equal(catalogDir, path.join(REPO_ROOT, 'build', 'official-plugins'));
  assert.equal(existsSync(path.join(catalogDir, 'official-catalog.json')), true);

  const cliPath = resolveCurrentCliScriptPath();
  assert.equal(cliPath, path.join(REPO_ROOT, 'bin', 'warren.mjs'));
  assert.equal(existsSync(cliPath), true);

  const hs = (await dispatchRpc(makeHandshakeDeps(), 'system.handshake', {})) as { appVersion: string };
  assert.equal(hs.appVersion, ROOT_PKG.version);
});

void test('CJS 打包语义（无 import.meta.dirname、仅 __dirname 指向 .vite/build）：3 处路径均准确命中实存目标', async () => {
  const origResourcesPath = (process as { resourcesPath?: string }).resourcesPath;
  delete (process as { resourcesPath?: string }).resourcesPath;
  try {
    const catalogMod = await loadBundledCjsModule<{ resolveOfficialCatalogDir: () => string }>(
      'src/main/plugins/official-catalog.ts',
      SIMULATED_CJS_BUILD_DIR,
    );
    const catalogDir = catalogMod.resolveOfficialCatalogDir();
    assert.equal(catalogDir, path.join(REPO_ROOT, 'build', 'official-plugins'));
    assert.equal(existsSync(path.join(catalogDir, 'official-catalog.json')), true);

    const cliMod = await loadBundledCjsModule<{ resolveCurrentCliScriptPath: () => string }>(
      'src/main/cli-launcher.ts',
      SIMULATED_CJS_BUILD_DIR,
    );
    const cliPath = cliMod.resolveCurrentCliScriptPath();
    assert.equal(cliPath, path.join(REPO_ROOT, 'bin', 'warren.mjs'));
    assert.equal(existsSync(cliPath), true);

    const rpcMod = await loadBundledCjsModule<{
      dispatchRpc: (deps: DispatchDeps, method: string, params: Record<string, unknown>) => Promise<unknown>;
    }>('src/main/rpc/registry.ts', SIMULATED_CJS_BUILD_DIR);
    const hs = (await rpcMod.dispatchRpc(makeHandshakeDeps(), 'system.handshake', {})) as { appVersion: string };
    assert.equal(hs.appVersion, ROOT_PKG.version);
  } finally {
    if (origResourcesPath !== undefined) {
      (process as { resourcesPath?: string }).resourcesPath = origResourcesPath;
    }
  }
});
