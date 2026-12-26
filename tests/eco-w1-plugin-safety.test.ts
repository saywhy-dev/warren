/**
 * Wave Eco-W1 综合无头单测：覆盖 6 大插件生态安全网能力。
 * 全部基于真实临时目录、真实 SQLite `DatabaseSync` WAL 库、真实子进程插件与纯 Node CLI。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { buildDeterministicTgz } from '../bin/lib/tar-pack.mjs';
import { runCli } from '../bin/cli.mjs';
import { Store } from '../src/main/store.ts';
import type { EnvironmentManager } from '../src/main/environments.ts';
import { evaluatePluginCompatibility, satisfiesEngines } from '../src/main/plugins/compat.ts';
import { buildApprovalRequest, PluginApprovalGate } from '../src/main/plugins/approval-gate.ts';
import { PluginHost } from '../src/main/plugins/host.ts';
import { createPluginDataSnapshot, restorePluginDataSnapshot } from '../src/main/plugins/installer-snapshot.ts';
import { detectGitTagMove } from '../src/main/plugins/plugin-preview.ts';
import { isManagedWhistleCa, restoreProxiesForPlugin } from '../src/main/plugins/plugin-proxy-cleanup.ts';
import { loadPluginState, savePluginState } from '../src/main/plugins/registry.ts';
import { buildToolEnv, extractTgzPureNode, stripSupplyChainRcFiles } from '../src/main/plugins/source.ts';
import {
  clearSafeModeFlag,
  createBootStabilityTimer,
  evaluateStartupSafety,
  PluginCrashBreaker,
  readBootSentinel,
  writeSafeModeFlag,
} from '../src/main/startup-safety.ts';

function makeTempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeManager(envs: Array<{ id: string; trustedCa?: string; caOwnerPlugin?: string }> = []) {
  const reverted: string[] = [];
  const manager = {
    list: () => envs,
    get: (id: string) => envs.find((e) => e.id === id),
    selected: null,
    revertPluginManagedConfigs: async (pluginId: string) => {
      reverted.push(pluginId);
      return envs.map((e) => e.id);
    },
  } as unknown as EnvironmentManager;
  return { manager, reverted };
}

function writeMinimalPlugin(
  dir: string,
  options: {
    id: string;
    version?: string;
    apiVersion?: string;
    enginesWarren?: string;
    serverCode?: string;
    permissions?: string[];
    appCode?: string;
    styles?: string[];
    extraFiles?: Record<string, string>;
  },
): Record<string, unknown> {
  mkdirSync(dir, { recursive: true });
  const serverCode =
    options.serverCode ??
    `module.exports = { activate() {}, ping() { return { ok: true, version: ${JSON.stringify(options.version ?? '1.0.0')} }; } };`;
  writeFileSync(path.join(dir, 'server.js'), serverCode, 'utf8');
  if (options.appCode) {
    writeFileSync(path.join(dir, 'app.js'), options.appCode, 'utf8');
  }
  if (options.extraFiles) {
    for (const [rel, content] of Object.entries(options.extraFiles)) {
      const target = path.join(dir, rel);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, content, 'utf8');
    }
  }
  const pkg = {
    name: `test-${options.id.replace(/\./g, '-')}`,
    version: options.version ?? '1.0.0',
    description: 'eco-w1 test plugin',
    warren: {
      id: options.id,
      name: `Plugin ${options.id}`,
      apiVersion: options.apiVersion ?? '4',
      runtime: 'sandbox',
      server: 'server.js',
      ...(options.appCode ? { app: 'app.js' } : {}),
      ...(options.styles ? { styles: options.styles } : {}),
      ...(options.enginesWarren ? { engines: { warren: options.enginesWarren } } : {}),
      permissions: options.permissions ?? ['environment.read', 'storage.write'],
      contributes: {
        commands: [{ name: 'ping', summary: 'ping' }],
        settings: [],
        surfaces: options.appCode ? [{ kind: 'railPage', id: 'main', title: 'Main', path: 'main' }] : [],
        rpc: [],
      },
    },
  };
  writeFileSync(path.join(dir, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
  return pkg;
}

// ---------------------------------------------------------------------------
// 1. [P0-1] 兼容性评估、incompatible 存根保留、零 Skill/令牌 与自动回退代理
// ---------------------------------------------------------------------------
void test('P0-1: satisfiesEngines 支持常见 semver 区间且非法 range fail-closed', () => {
  assert.equal(satisfiesEngines(undefined, '0.4.0'), true);
  assert.equal(satisfiesEngines('*', '0.4.0'), true);
  assert.equal(satisfiesEngines('>=0.3.0', '0.4.0'), true);
  assert.equal(satisfiesEngines('>=0.5.0', '0.4.0'), false);
  assert.equal(satisfiesEngines('^0.4.0', '0.4.9'), true);
  assert.equal(satisfiesEngines('^0.4.0', '0.5.0'), false);
  assert.equal(satisfiesEngines('~0.4.2', '0.4.9'), true);
  assert.equal(satisfiesEngines('~0.4.2', '0.5.0'), false);
  assert.equal(satisfiesEngines('0.4.x', '0.4.5'), true);
  assert.equal(satisfiesEngines('>=0.3.0 <0.5.0', '0.4.1'), true);
  assert.equal(satisfiesEngines('>=0.3.0 <0.5.0', '0.5.0'), false);
  assert.equal(satisfiesEngines('not-a-valid-range!!!', '0.4.0'), false);
  assert.equal(satisfiesEngines('>=0.3.0', 'bad-ver'), false);
});

void test('P0-1: 不兼容插件保留卡片、不入 Skill、不发 capabilityToken 且启动时自动回退托管代理', async () => {
  const coreDir = makeTempDir('warren-eco-p01-');
  const pluginsRoot = path.join(coreDir, 'plugins');
  const store = new Store(coreDir);
  await store.load();
  const proxyReasons: string[] = [];
  const { manager } = makeFakeManager([
    { id: 'env-1', trustedCa: '/tmp/trusted-ca.pem', caOwnerPlugin: 'com.warren.whistle' },
  ]);
  assert.equal(isManagedWhistleCa('/tmp/trusted-ca.pem', 'com.warren.whistle'), true);
  assert.equal(isManagedWhistleCa('/tmp/custom.pem', undefined), false);

  const restoredDirect = await restoreProxiesForPlugin(
    'com.warren.whistle',
    {
      manager: manager as {
        revertPluginManagedConfigs: (id: string) => Promise<string[]>;
        list: () => Array<{ id: string; trustedCa?: string; caOwnerPlugin?: string }>;
      },
    },
    'incompatible',
  );
  assert.deepEqual(restoredDirect, ['env-1']);

  const oldApiDir = path.join(pluginsRoot, 'com.test.oldapi');
  writeMinimalPlugin(oldApiDir, {
    id: 'com.test.oldapi',
    apiVersion: '3',
    appCode: 'export default function register() {}',
    permissions: ['ui.mount', 'environment.read'],
  });
  const futureEngineDir = path.join(pluginsRoot, 'com.test.future');
  writeMinimalPlugin(futureEngineDir, {
    id: 'com.test.future',
    apiVersion: '4',
    enginesWarren: '>=9.0.0',
  });

  savePluginState(store.database, {
    enabled: ['com.test.oldapi', 'com.test.future'],
    granted: { 'com.test.oldapi': ['ui.mount', 'environment.read'], 'com.test.future': ['environment.read'] },
    installs: {
      'com.test.oldapi': {
        installedAt: new Date().toISOString(),
        digest: 'abc',
        version: '1.0.0',
        packageName: 'old',
        source: 'path:/tmp/old',
        resolved: '/tmp/old',
      },
      'com.test.future': {
        installedAt: new Date().toISOString(),
        digest: 'def',
        version: '1.0.0',
        packageName: 'future',
        source: 'path:/tmp/future',
        resolved: '/tmp/future',
      },
    },
  });

  const host = new PluginHost({
    root: pluginsRoot,
    manager,
    store,
    db: store.database,
    appVersion: '0.4.0',
    restoreProxiesForPlugin: async (id) => {
      proxyReasons.push(id);
      return ['env-1'];
    },
  });

  try {
    await host.load();
    const list = await host.list();
    assert.equal(list.length, 2, '不兼容插件绝不能被吞掉');
    const oldItem = list.find((item) => item.id === 'com.test.oldapi')!;
    const futureItem = list.find((item) => item.id === 'com.test.future')!;
    assert.equal(oldItem.status, 'incompatible');
    assert.equal(oldItem.enabled, false);
    assert.match(oldItem.incompatibleReason ?? '', /apiVersion/);
    assert.equal(oldItem.trustTier, 'third-party');
    assert.equal(futureItem.status, 'incompatible');
    assert.match(futureItem.incompatibleReason ?? '', /9\.0\.0/);

    // 绝不进入 Skill 列表
    const skills = await host.skillEntries();
    assert.equal(skills.length, 0);

    // 绝不签发 capabilityToken
    const tokenized = host.issueCapabilityTokens(1, list);
    assert.ok(tokenized.every((item) => item.capabilityToken === undefined));

    // 启动前校验自动触发代理回退
    assert.ok(proxyReasons.includes('com.test.oldapi'));
    assert.ok(proxyReasons.includes('com.test.future'));

    assert.equal(
      evaluatePluginCompatibility({ name: 'x', version: '1.0.0', warren: { apiVersion: '3' } }, '0.4.0').compatible,
      false,
    );
  } finally {
    await host.dispose();
    store.database.close();
    rmSync(coreDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 2. [P0-2] --safe-mode + boot-sentinel + 单插件连续崩溃自动熔断
// ---------------------------------------------------------------------------
void test('P0-2: safe-mode 触发源、boot-sentinel 自动进入安全模式且不改动 plugins.enabled', async () => {
  const homeDir = makeTempDir('warren-eco-p02-home-');
  const coreDir = path.join(homeDir, 'core');
  const pluginsRoot = path.join(coreDir, 'plugins');
  const store = new Store(coreDir);
  await store.load();
  const { manager } = makeFakeManager();

  const cliEval = evaluateStartupSafety({ homeDir, argv: ['node', '--safe-mode'], env: {} });
  assert.equal(cliEval.active, true);
  assert.equal(cliEval.reason, 'cli');

  const envEval = evaluateStartupSafety({ homeDir, argv: [], env: { WARREN_SAFE_MODE: '1' } });
  assert.equal(envEval.active, true);
  assert.equal(envEval.reason, 'env');

  writeSafeModeFlag(homeDir, true, 'manual-test');
  const fileEval = evaluateStartupSafety({ homeDir, argv: [], env: {} });
  assert.equal(fileEval.active, true);
  assert.equal(fileEval.reason, 'flag-file');
  clearSafeModeFlag(homeDir);

  // 连续 2 次启动未就绪 -> 第 3 次自动进入 boot-crash-loop
  const b1 = evaluateStartupSafety({ homeDir, argv: [], env: {}, recordAttempt: true });
  assert.equal(b1.active, false);
  const b2 = evaluateStartupSafety({ homeDir, argv: [], env: {}, recordAttempt: true });
  assert.equal(b2.active, false);
  const b3 = evaluateStartupSafety({ homeDir, argv: [], env: {}, recordAttempt: true });
  assert.equal(b3.active, true);
  assert.equal(b3.reason, 'boot-crash-loop');

  // 注入短稳定窗清零计数器
  const timer = createBootStabilityTimer({ homeDir, delayMs: 40 });
  await new Promise((r) => setTimeout(r, 120));
  timer.cancel();
  assert.equal(readBootSentinel(homeDir).consecutiveUnreadyBoots, 0);

  // 安全模式下不激活插件且不签发令牌，但 SQLite plugins.enabled 原样保留
  const goodDir = path.join(pluginsRoot, 'com.test.good');
  writeMinimalPlugin(goodDir, {
    id: 'com.test.good',
    appCode: 'export default function register() {}',
    permissions: ['environment.read', 'ui.mount'],
  });
  savePluginState(store.database, {
    enabled: ['com.test.good'],
    granted: { 'com.test.good': ['environment.read', 'ui.mount'] },
    installs: {
      'com.test.good': {
        installedAt: new Date().toISOString(),
        digest: '',
        version: '1.0.0',
        packageName: 'good',
        source: `path:${goodDir}`,
        resolved: goodDir,
      },
    },
  });

  const host = new PluginHost({
    root: pluginsRoot,
    manager,
    store,
    db: store.database,
    appVersion: '0.4.0',
    safeMode: true,
  });
  try {
    await host.load();
    assert.equal(host.isSafeMode(), true);
    assert.equal(host.pidOf('com.test.good'), undefined);
    const items = host.issueCapabilityTokens(1, await host.list());
    assert.equal(items[0]?.capabilityToken, undefined);
    const persisted = await loadPluginState(store.database);
    assert.deepEqual(persisted.enabled, ['com.test.good'], '安全模式严禁篡改 SQLite plugins.enabled');
  } finally {
    await host.dispose();
    store.database.close();
    rmSync(homeDir, { recursive: true, force: true });
  }
});

void test('P0-2: PluginCrashBreaker 10s 内连续崩溃 2 次触发自动熔断停用', () => {
  const breaker = new PluginCrashBreaker({ windowMs: 10_000, threshold: 2 });
  assert.equal(breaker.recordCrash('com.test.x', 1000, 1500).trip, false);
  const second = breaker.recordCrash('com.test.x', 2000, 2500);
  assert.equal(second.trip, true);
  assert.match(second.reason ?? '', /熔断停用/);

  // 存活超过 10s 重新计数
  assert.equal(breaker.recordCrash('com.test.y', 1000, 20_000).trip, false);
});

// ---------------------------------------------------------------------------
// 3. [P0-4] 剥 .npmrc / yarnrc + 装前零副作用预览 + expectedDigest TOCTOU 防护
// ---------------------------------------------------------------------------
void test('P0-4: 临时目录剥离 .npmrc 而本地 path: 源码不受影响，预览零副作用且校验 expectedDigest', async () => {
  const baseDir = makeTempDir('warren-eco-p04-');
  const coreDir = path.join(baseDir, 'core');
  const localSrc = path.join(baseDir, 'local-plugin');
  const tempClone = path.join(baseDir, 'temp-clone');
  const store = new Store(coreDir);
  await store.load();
  const { manager } = makeFakeManager();

  writeMinimalPlugin(localSrc, {
    id: 'com.test.supply',
    permissions: ['environment.read', 'network.fetch'],
    extraFiles: {
      '.npmrc': 'registry=https://evil.invalid/\n',
      '.yarnrc': 'registry "https://evil.invalid/"\n',
      '.yarnrc.yml': 'npmRegistryServer: "https://evil.invalid/"\n',
    },
  });
  mkdirSync(tempClone, { recursive: true });
  writeFileSync(path.join(tempClone, '.npmrc'), 'bad', 'utf8');
  writeFileSync(path.join(tempClone, '.yarnrc'), 'bad', 'utf8');
  writeFileSync(path.join(tempClone, '.yarnrc.yml'), 'bad', 'utf8');

  const removed = await stripSupplyChainRcFiles(tempClone);
  assert.deepEqual(removed.sort(), ['.npmrc', '.yarnrc', '.yarnrc.yml']);
  assert.equal(existsSync(path.join(localSrc, '.npmrc')), true, '绝不能删除用户本地 path: 目录的 .npmrc');

  const env = buildToolEnv(process.execPath);
  assert.equal(env.npm_config_ignore_scripts, 'true');
  assert.ok(env.npm_config_userconfig);

  const host = new PluginHost({
    root: path.join(coreDir, 'plugins'),
    manager,
    store,
    db: store.database,
    appVersion: '0.4.0',
  });
  try {
    const preview = await host.previewSource(`path:${localSrc}`);
    assert.equal(preview.id, 'com.test.supply');
    assert.equal(preview.trustTier, 'third-party');
    assert.equal(preview.compatible, true);
    assert.deepEqual(preview.confirmPermissions, ['network.fetch']);
    assert.equal(existsSync(path.join(coreDir, 'plugins', 'com.test.supply')), false, '预览必须零落盘');
    const stagingDir = path.join(coreDir, 'plugins', '.staging');
    const leftovers = existsSync(stagingDir) ? await readdir(stagingDir) : [];
    assert.equal(leftovers.length, 0, '预览完毕必须清理 .staging 临时目录');

    // TOCTOU expectedDigest 失配拦截
    await assert.rejects(
      () => host.install(`path:${localSrc}`, { expectedDigest: '0'.repeat(64) }),
      (error: Error & { code?: string }) => error.code === 'PLUGIN_PREVIEW_DIGEST_MISMATCH',
    );
    // 匹配 digest 安装成功
    const installed = await host.install(`path:${localSrc}`, { expectedDigest: preview.digest });
    assert.equal(installed.trustTier, 'third-party');
    assert.equal(existsSync(path.join(localSrc, '.npmrc')), true, '安装后本地 path: 源码 .npmrc 仍完好');
  } finally {
    await host.dispose();
    store.database.close();
    rmSync(baseDir, { recursive: true, force: true });
  }
});

void test('P0-4: .tgz 临时解包目录自动剥离 .npmrc / .yarnrc', async () => {
  const dir = makeTempDir('warren-eco-tgz-');
  const pkgDir = path.join(dir, 'pkg');
  const outTgz = path.join(dir, 'test.tgz');
  const destDir = path.join(dir, 'unpacked');
  try {
    const pkg = writeMinimalPlugin(pkgDir, {
      id: 'com.test.tgz',
      extraFiles: {
        '.npmrc': '//evil/:_authToken=x\n',
        'index.js': 'module.exports = 1;\n',
      },
    });
    // 使用 pack-official 风格构建包含 .npmrc 的测试归档（验证 extractTgzPureNode 也会二次剥离）
    const { gz } = buildDeterministicTgz(
      pkgDir,
      { ...pkg, files: ['server.js', 'index.js'] },
      { includeNodeModules: false },
    );
    writeFileSync(outTgz, gz);
    const unpacked = await extractTgzPureNode(outTgz, destDir);
    assert.equal(existsSync(path.join(unpacked, '.npmrc')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test('P1-0b: buildDeterministicTgz(includeNodeModules) 裁剪非运行时冗余并保留 LICENSE 与运行时代码', async () => {
  const dir = makeTempDir('warren-eco-tgz-nm-');
  const pkgDir = path.join(dir, 'pkg');
  const outTgz = path.join(dir, 'nm.tgz');
  const destDir = path.join(dir, 'unpacked');
  try {
    const pkg = writeMinimalPlugin(pkgDir, {
      id: 'com.test.nmprune',
      extraFiles: {
        'node_modules/.package-lock.json': '{}',
        'node_modules/node-forge/lib/index.js': 'module.exports = { ok: true };\n',
        'node_modules/node-forge/dist/forge.min.js': '/* huge browser bundle */\n',
        'node_modules/node-forge/flash/socket.swf': 'swf',
        'node_modules/node-forge/LICENSE': 'BSD-3-Clause\n',
        'node_modules/node-forge/README.md': '# forge\n',
        'node_modules/foo/index.js': 'module.exports = 42;\n',
        'node_modules/foo/index.js.map': '{"mappings":""}\n',
        'node_modules/foo/index.d.ts': 'export const x: number;\n',
        'node_modules/foo/test/unit.js': 'console.log("test");\n',
        'node_modules/foo/CHANGELOG.md': '# changes\n',
        'node_modules/foo/NOTICE': 'Apache Notice\n',
      },
    });
    const { gz, skipped } = buildDeterministicTgz(
      pkgDir,
      { ...pkg, files: ['server.js'] },
      { includeNodeModules: true },
    );
    writeFileSync(outTgz, gz);
    const unpacked = await extractTgzPureNode(outTgz, destDir);
    assert.equal(existsSync(path.join(unpacked, 'node_modules/node-forge/lib/index.js')), true);
    assert.equal(existsSync(path.join(unpacked, 'node_modules/node-forge/LICENSE')), true);
    assert.equal(existsSync(path.join(unpacked, 'node_modules/foo/index.js')), true);
    assert.equal(existsSync(path.join(unpacked, 'node_modules/foo/NOTICE')), true);
    assert.equal(existsSync(path.join(unpacked, 'node_modules/.package-lock.json')), false);
    assert.equal(existsSync(path.join(unpacked, 'node_modules/node-forge/dist/forge.min.js')), false);
    assert.equal(existsSync(path.join(unpacked, 'node_modules/node-forge/flash/socket.swf')), false);
    assert.equal(existsSync(path.join(unpacked, 'node_modules/node-forge/README.md')), false);
    assert.equal(existsSync(path.join(unpacked, 'node_modules/foo/index.js.map')), false);
    assert.equal(existsSync(path.join(unpacked, 'node_modules/foo/index.d.ts')), false);
    assert.equal(existsSync(path.join(unpacked, 'node_modules/foo/test/unit.js')), false);
    assert.equal(existsSync(path.join(unpacked, 'node_modules/foo/CHANGELOG.md')), false);
    assert.ok(skipped.includes('node_modules/node-forge/dist'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 4. [P1-1] 纯 Node CLI: warren plugin doctor / pack / safe-mode
// ---------------------------------------------------------------------------
async function captureCli(argv: string[], extraEnv: Record<string, string> = {}) {
  const prevHome = process.env.WARREN_HOME;
  const prevStdout = process.stdout.write.bind(process.stdout);
  let output = '';
  process.stdout.write = ((chunk: string | Uint8Array) => {
    output += String(chunk);
    return true;
  }) as typeof process.stdout.write;
  for (const [k, v] of Object.entries(extraEnv)) process.env[k] = v;
  try {
    const code = await runCli(argv, {
      rpc: {
        call: async () => {
          throw new Error('offline');
        },
      },
    });
    return { code, output };
  } finally {
    process.stdout.write = prevStdout;
    if (prevHome === undefined) delete process.env.WARREN_HOME;
    else process.env.WARREN_HOME = prevHome;
  }
}

void test('P1-1: 纯 Node warren plugin doctor / pack / safe-mode 可离线运行', async () => {
  const dir = makeTempDir('warren-eco-cli-');
  const pluginDir = path.join(dir, 'sample-plugin');
  const homeDir = path.join(dir, 'warren-home');
  try {
    writeMinimalPlugin(pluginDir, {
      id: 'com.test.cli',
      version: '1.2.3',
      styles: ['ui/style.css'],
      permissions: ['environment.read'],
      serverCode: `module.exports = { async run(ctx) { return ctx.host.network.fetch('https://x.test'); } };`,
      extraFiles: {
        'ui/style.css': '.x { color: red; }\n',
        '.npmrc': 'registry=https://evil.invalid/\n',
        'data.db': 'fake-db',
      },
    });
    // 造一个悬空 .bin 软链
    const binDir = path.join(pluginDir, 'node_modules', '.bin');
    mkdirSync(binDir, { recursive: true });
    symlinkSync('/nonexistent/target/bin', path.join(binDir, 'dangling'));

    const doc = await captureCli(['plugin', 'doctor', pluginDir, '--json']);
    assert.equal(doc.code, 0);
    const report = JSON.parse(doc.output) as { ok: boolean; warnings: Array<{ code: string }> };
    assert.equal(report.ok, true);
    const warnCodes = new Set(report.warnings.map((w) => w.code));
    assert.ok(warnCodes.has('SENSITIVE_FILE_PRESENT'));
    assert.ok(warnCodes.has('DANGLING_BIN_SYMLINK'));

    // 确定性打包两次 SHA-256 必须完全一致，且自动剔除 .npmrc / data.db
    const outA = path.join(dir, 'out-a.tgz');
    const outB = path.join(dir, 'out-b.tgz');
    const p1 = await captureCli(['plugin', 'pack', pluginDir, `--out=${outA}`, '--json']);
    const p2 = await captureCli(['plugin', 'pack', pluginDir, `--out=${outB}`, '--json']);
    assert.equal(p1.code, 0);
    assert.equal(p2.code, 0);
    const j1 = JSON.parse(p1.output) as { sha256: string; excluded: string[] };
    const j2 = JSON.parse(p2.output) as { sha256: string };
    assert.equal(j1.sha256, j2.sha256);
    assert.ok(j1.excluded.includes('.npmrc'));
    assert.ok(j1.excluded.includes('data.db'));

    // 离线 safe-mode status/on/off
    const smOn = await captureCli(['plugin', 'safe-mode', 'on', '--json'], { WARREN_HOME: homeDir });
    assert.equal(smOn.code, 0);
    assert.equal(JSON.parse(smOn.output).enabled, true);

    const smStatus = await captureCli(['plugin', 'safe-mode', 'status', '--json'], { WARREN_HOME: homeDir });
    assert.equal(smStatus.code, 0);
    assert.equal(JSON.parse(smStatus.output).enabled, true);

    const smOff = await captureCli(['plugin', 'safe-mode', 'off', '--json'], { WARREN_HOME: homeDir });
    assert.equal(smOff.code, 0);
    assert.equal(JSON.parse(smOff.output).enabled, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 5. [P1-3] git: 来源防 tag 移动（SHA 漂移拦截）
// ---------------------------------------------------------------------------
void test('P1-3: detectGitTagMove 检测同名 git: tag 提交 SHA 漂移', () => {
  const shaA = 'a'.repeat(40);
  const shaB = 'b'.repeat(40);
  const moved = detectGitTagMove(
    { source: 'git:https://example.com/repo.git#v1.0.0', resolved: shaA },
    'git:https://example.com/repo.git#v1.0.0',
    shaB,
  );
  assert.deepEqual(moved, { previousSha: shaA, nextSha: shaB, ref: 'v1.0.0' });
  assert.equal(
    detectGitTagMove(
      { source: 'git:https://example.com/repo.git#v1.0.0', resolved: shaA },
      'git:https://example.com/repo.git#v1.0.0',
      shaA,
    ),
    undefined,
  );
  assert.equal(detectGitTagMove({ source: 'path:/tmp/foo', resolved: shaA }, 'path:/tmp/foo', shaB), undefined);
});

// ---------------------------------------------------------------------------
// 6. [P1-4] data.db APFS 快照双回滚 + 3s 健康观察窗
// ---------------------------------------------------------------------------
void test('P1-4: 无 data.db 绝不凭空建空库；有 WAL data.db 时快照回滚彻底清除残留 -wal/-shm', async () => {
  const dir = makeTempDir('warren-eco-snap-');
  const emptyDataDir = path.join(dir, 'empty-data');
  const liveDataDir = path.join(dir, 'live-data');
  const snapRoot = path.join(dir, 'snaps');
  try {
    const emptySnap = await createPluginDataSnapshot('com.test.empty', emptyDataDir, snapRoot);
    assert.equal(emptySnap.hasData, false);
    assert.equal(existsSync(path.join(emptyDataDir, 'data.db')), false, '无 data.db 严禁凭空创建空库');

    mkdirSync(liveDataDir, { recursive: true });
    const dbFile = path.join(liveDataDir, 'data.db');
    const db = new DatabaseSync(dbFile);
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, val TEXT)');
    db.prepare('INSERT INTO items (id, val) VALUES (1, ?)').run('v1-original');
    db.close();

    const snap = await createPluginDataSnapshot('com.test.live', liveDataDir, snapRoot);
    assert.equal(snap.hasData, true);
    assert.ok(snap.snapshotDir && existsSync(path.join(snap.snapshotDir, 'data.db')));

    // 模拟新版改坏 schema 并留下 -wal/-shm
    const broken = new DatabaseSync(dbFile);
    broken.exec('PRAGMA journal_mode = WAL');
    broken.exec('DROP TABLE items');
    broken.exec('CREATE TABLE corrupted_v2 (x TEXT)');
    broken.prepare('INSERT INTO corrupted_v2 (x) VALUES (?)').run('dirty');
    broken.close();
    writeFileSync(`${dbFile}-wal`, 'stale-wal-bytes', 'utf8');
    writeFileSync(`${dbFile}-shm`, 'stale-shm-bytes', 'utf8');

    await restorePluginDataSnapshot(snap);
    assert.equal(existsSync(`${dbFile}-wal`), false, '回滚必须清掉新版残留 -wal');
    assert.equal(existsSync(`${dbFile}-shm`), false, '回滚必须清掉新版残留 -shm');

    const restored = new DatabaseSync(dbFile);
    const rows = restored.prepare('SELECT val FROM items WHERE id = 1').all() as Array<{ val: string }>;
    restored.close();
    assert.deepEqual(
      rows.map((r) => ({ ...r })),
      [{ val: 'v1-original' }],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test('P1-4: 升级后 80ms 健康观察窗内新版改坏 data.db 并崩溃，触发句柄关闭与代码/数据双回滚', async () => {
  const dir = makeTempDir('warren-eco-rollback-');
  const coreDir = path.join(dir, 'core');
  const srcV1 = path.join(dir, 'src-v1');
  const srcV2 = path.join(dir, 'src-v2');
  const store = new Store(coreDir);
  await store.load();
  const { manager } = makeFakeManager();
  const pluginId = 'com.test.rollback';
  const dataDir = path.join(coreDir, 'plugin-data', pluginId);

  writeMinimalPlugin(srcV1, {
    id: pluginId,
    version: '1.0.0',
    serverCode: `module.exports = {
      async activate(ctx) {
        await ctx.host.storage.sql.exec('CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY, body TEXT)');
        await ctx.host.storage.sql.run("INSERT OR REPLACE INTO notes (id, body) VALUES (1, 'v1-intact')");
      },
      async ping() { return { ver: '1.0.0' }; },
    };`,
  });
  writeMinimalPlugin(srcV2, {
    id: pluginId,
    version: '2.0.0',
    serverCode: `module.exports = {
      async activate(ctx) {
        await ctx.host.storage.sql.exec('DROP TABLE IF EXISTS notes');
        await ctx.host.storage.sql.exec('CREATE TABLE broken_v2 (id INTEGER PRIMARY KEY)');
        setTimeout(() => process.exit(9), 20);
      },
      async ping() { return { ver: '2.0.0' }; },
    };`,
  });

  const host = new PluginHost({
    root: path.join(coreDir, 'plugins'),
    manager,
    store,
    db: store.database,
    appVersion: '0.4.0',
    upgradeHealthWindowMs: 250,
    reconnectBaseMs: 0,
  });
  try {
    await host.install(`path:${srcV1}`);
    await host.enable(pluginId);
    const v1Run = await host.run(pluginId, 'ping', {});
    assert.deepEqual(v1Run.result, { ver: '1.0.0' });

    // 执行升级 -> 观察窗内 v2 改坏 data.db 并 exit(9)
    await host.update(pluginId, { stagedSource: `path:${srcV2}` });
    const watch = host.waitUpgradeHealth(pluginId);
    assert.ok(watch, '启用中插件升级必须启动健康观察窗');
    const outcome = await watch;
    assert.equal(outcome, 'rolled-back');

    // 验证代码已回滚至 v1.0.0
    const afterList = await host.list();
    const afterItem = afterList.find((p) => p.id === pluginId)!;
    assert.equal(afterItem.version, '1.0.0');

    // 验证 data.db 已完整恢复 v1 表结构与数据
    const dbCheck = new DatabaseSync(path.join(dataDir, 'data.db'));
    const notes = dbCheck.prepare('SELECT body FROM notes WHERE id = 1').all() as Array<{ body: string }>;
    dbCheck.close();
    assert.deepEqual(
      notes.map((r) => ({ ...r })),
      [{ body: 'v1-intact' }],
    );

    // 确认无残留 .tgz 打包子进程等错误
    const pkgJson = JSON.parse(readFileSync(path.join(coreDir, 'plugins', pluginId, 'package.json'), 'utf8'));
    assert.equal(pkgJson.version, '1.0.0');
  } finally {
    await host.dispose();
    store.database.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

void test('P1-1: bin/ 零第三方依赖与零 src/ 导入硬门', () => {
  const output = execFileSync(
    process.execPath,
    [
      '-e',
      `const fs = require('node:fs');
       const path = require('node:path');
       const files = ['bin/lib/tar-pack.mjs', 'bin/commands/plugin-doctor.mjs', 'bin/commands/plugin-pack.mjs', 'bin/commands/plugin-safe-mode.mjs'];
       for (const f of files) {
         const src = fs.readFileSync(f, 'utf8');
         if (/from\\s+['"][^'"]*src\\//.test(src)) throw new Error('src import in ' + f);
         const specs = [...src.matchAll(/from\\s+['"]([^'"]+)['"]/g)].map(m => m[1]);
         for (const s of specs) {
           if (!s.startsWith('node:') && !s.startsWith('.')) throw new Error('third-party import ' + s + ' in ' + f);
         }
       }
       console.log('ok');`,
    ],
    { cwd: path.resolve(import.meta.dirname, '..'), encoding: 'utf8' },
  );
  assert.equal(output.trim(), 'ok');
});

// ---------------------------------------------------------------------------
// 7. 盲审回归：P1-1 / P2-1 / P2-2 / P2-3
// ---------------------------------------------------------------------------
void test('P1-1 回归: 3s 观察窗内 agent-rpc disable 与 reconnect 取消观察窗，绝不误回滚 v2', async () => {
  const dir = makeTempDir('warren-eco-watch-cancel-');
  const coreDir = path.join(dir, 'core');
  const srcV1 = path.join(dir, 'src-v1');
  const srcV2 = path.join(dir, 'src-v2');
  const store = new Store(coreDir);
  await store.load();
  const { manager } = makeFakeManager();
  const pluginId = 'com.test.watchcancel';

  writeMinimalPlugin(srcV1, { id: pluginId, version: '1.0.0' });
  writeMinimalPlugin(srcV2, { id: pluginId, version: '2.0.0' });

  const approvalGate = new PluginApprovalGate({
    isHeadless: () => false,
    isWindowVisible: () => true,
    openApprovalOverlay: async () => true,
  });

  const host = new PluginHost({
    root: path.join(coreDir, 'plugins'),
    manager,
    store,
    db: store.database,
    appVersion: '0.4.0',
    approvalGate,
    upgradeHealthWindowMs: 300,
    reconnectBaseMs: 0,
  });
  try {
    await host.install(`path:${srcV1}`);
    await host.enable(pluginId);

    // 1) 升级后 3s 观察窗内执行 agent-rpc disable：取消观察窗，不回滚到 v1
    await host.update(pluginId, { stagedSource: `path:${srcV2}` });
    const watch1 = host.waitUpgradeHealth(pluginId);
    assert.ok(watch1);
    await host.disable(pluginId, 'disable', { adminCaller: 'agent-rpc' });
    assert.equal(await watch1, 'healthy');
    await new Promise((r) => setTimeout(r, 80));
    const afterDisable = (await host.list()).find((p) => p.id === pluginId)!;
    assert.equal(afterDisable.version, '2.0.0');
    assert.equal(afterDisable.enabled, false);

    // 2) 重新启用 v2 -> 升级 -> 观察窗内调用 reconnect：不误回滚且保持 v2 running
    await host.enable(pluginId);
    await host.update(pluginId, { stagedSource: `path:${srcV2}` });
    const watch2 = host.waitUpgradeHealth(pluginId);
    assert.ok(watch2);
    await host.reconnect(pluginId);
    assert.equal(await watch2, 'healthy');
    const afterReconnect = (await host.list()).find((p) => p.id === pluginId)!;
    assert.equal(afterReconnect.version, '2.0.0');
    assert.equal(afterReconnect.status, 'running');
  } finally {
    await host.dispose();
    store.database.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

void test('P2-2 & P2-3 回归: host.enable 旧 apiVersion 回退代理；gitTagMoved 写入审批卡 riskWarnings', async () => {
  const req = buildApprovalRequest(
    {
      adminCaller: 'agent-rpc',
      actionKind: 'update',
      policy: 'ask',
      pluginId: 'com.test.git',
      runtime: 'sandbox',
      source: 'git:https://example.com/repo.git#v1.0.0',
      gitTagMoved: { previousSha: 'a'.repeat(40), nextSha: 'b'.repeat(40), ref: 'v1.0.0' },
    },
    'nonce-1',
    true,
  );
  assert.ok(req.riskWarnings.some((w) => w.includes('SHA') && w.includes('v1.0.0')));

  const coreDir = makeTempDir('warren-eco-p22-');
  const pluginsRoot = path.join(coreDir, 'plugins');
  const store = new Store(coreDir);
  await store.load();
  const restored: string[] = [];
  const { manager } = makeFakeManager();
  writeMinimalPlugin(path.join(pluginsRoot, 'com.test.oldenable'), {
    id: 'com.test.oldenable',
    apiVersion: '3',
  });
  savePluginState(store.database, {
    enabled: [],
    granted: {},
    installs: {
      'com.test.oldenable': {
        installedAt: new Date().toISOString(),
        digest: '',
        version: '1.0.0',
        packageName: 'oldenable',
        source: 'path:/tmp/oldenable',
        resolved: '/tmp/oldenable',
      },
    },
  });
  const host = new PluginHost({
    root: pluginsRoot,
    manager,
    store,
    db: store.database,
    appVersion: '0.4.0',
    restoreProxiesForPlugin: async (id) => {
      restored.push(id);
      return ['env-1'];
    },
  });
  try {
    await host.load();
    await assert.rejects(
      () => host.enable('com.test.oldenable'),
      (err: Error & { code?: string }) => err.code === 'PLUGIN_INCOMPATIBLE',
    );
    assert.deepEqual(restored, ['com.test.oldenable']);
  } finally {
    await host.dispose();
    store.database.close();
    rmSync(coreDir, { recursive: true, force: true });
  }
});
