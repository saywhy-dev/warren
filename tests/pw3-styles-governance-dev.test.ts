/**
 * PW3 无头单测与集成测试（PB4 样式校验与协议 MIME / PC2 权限撤销、热设置与外部守护进程归因 / PC3 零删库热监听与模板 / CI 热修）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ProcessMetric } from 'electron';
import { runCli } from '../bin/cli.mjs';
import { validateCliInvocation } from '../bin/commands.mjs';
import { closeDatabases, openDatabase } from '../src/main/db.ts';
import { MemoryMonitor } from '../src/main/memory-monitor.ts';
import { createPluginProtocolHandler } from '../src/main/plugin-protocol.ts';
import { PluginApprovalGate } from '../src/main/plugins/approval-gate.ts';
import { PluginDevWatcher, isFrontendOnlyChange, shouldIgnoreDevPath } from '../src/main/plugins/dev-watcher.ts';
import { PluginHost } from '../src/main/plugins/host.ts';
import { assertInsideManagedRoot, assertValidPluginId } from '../src/main/plugins/installer.ts';
import { PluginLifecycle } from '../src/main/plugins/lifecycle.ts';
import { PluginEventBus } from '../src/main/plugins/event-bus.ts';
import { savePluginState } from '../src/main/plugins/registry.ts';
import { validatePluginPackage } from '../src/main/plugins/package.ts';
import { collectDescendantPids, filterOwnedExternalPids, parsePsOutput } from '../src/main/plugins/process-table.ts';
import type { SecretCipher } from '../src/main/plugins/secret-cipher.ts';
import { Store } from '../src/main/store.ts';
import type { EnvironmentManager } from '../src/main/environments.ts';

function createTestCipher(): SecretCipher {
  const key = randomBytes(32);
  return {
    isAvailable: () => true,
    encrypt: (plain: string) => {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
      const tag = cipher.getAuthTag();
      return `enc:v1:${Buffer.concat([iv, tag, enc]).toString('base64')}`;
    },
    decrypt: (cipherText: string) => {
      const raw = Buffer.from(cipherText.slice('enc:v1:'.length), 'base64');
      const iv = raw.subarray(0, 12);
      const tag = raw.subarray(12, 28);
      const body = raw.subarray(28);
      const decipher = createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
    },
  };
}

function makeFakeManager(stoppedIds: string[] = []): EnvironmentManager {
  return {
    list: () => [],
    get: () => undefined,
    memoryInputs: () => ({ environments: [], shellProcesses: [] }),
    stop: (id: string) => {
      stoppedIds.push(id);
    },
    revertPluginManagedConfigs: async () => [],
  } as unknown as EnvironmentManager;
}

function makeSandboxTempRoot(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeJson(filePath: string, data: unknown): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

function atomicWrite(filePath: string, content: string): void {
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, content, 'utf8');
  renameSync(tmp, filePath);
}

async function waitFor<T>(fn: () => Promise<T> | T, predicate: (value: T) => boolean, timeoutMs = 4_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last!: T;
  while (Date.now() < deadline) {
    last = await fn();
    if (predicate(last)) return last;
    await new Promise((r) => setTimeout(r, 25));
  }
  return last;
}

test('PB4: warren.styles 清单校验（最多 4 个包内相对 .css，拒绝穿越/非 css/node_modules/_v）与协议 MIME/409', async () => {
  const base = {
    name: 'warren-plugin-style-test',
    version: '1.0.0',
    warren: {
      id: 'com.test.styles',
      name: '样式测试',
      apiVersion: '4',
      runtime: 'sandbox',
      server: 'server.js',
      app: 'app.js',
      permissions: ['ui.mount'],
      contributes: { surfaces: [{ kind: 'railPage', id: 'main', title: '主页' }] },
    },
  };

  const valid = validatePluginPackage({ ...base, warren: { ...base.warren, styles: ['ui/a.css', './ui/b.css'] } });
  assert.equal(valid.ok, true);
  assert.deepEqual(valid.package?.styles, ['ui/a.css', 'ui/b.css']);

  for (const badStyles of [
    ['ui/1.css', 'ui/2.css', 'ui/3.css', 'ui/4.css', 'ui/5.css'],
    [''],
    ['/etc/style.css'],
    ['../leak.css'],
    ['ui/app.js'],
    ['node_modules/pkg/a.css'],
    ['_v/rev/a.css'],
  ]) {
    const res = validatePluginPackage({ ...base, warren: { ...base.warren, styles: badStyles } });
    assert.equal(res.ok, false, `expected reject for styles=${JSON.stringify(badStyles)}`);
  }

  const tmp = makeSandboxTempRoot('warren-pw3-proto-');
  try {
    mkdirSync(path.join(tmp, 'ui'), { recursive: true });
    writeFileSync(path.join(tmp, 'ui', 'panel.css'), '.demo { color: red; }', 'utf8');
    writeFileSync(path.join(tmp, 'ui', 'font.ttf'), Buffer.from('TTF'));
    writeFileSync(path.join(tmp, 'ui', 'font.otf'), Buffer.from('OTF'));
    const handler = createPluginProtocolHandler(async (id) =>
      id === 'com.test.styles'
        ? { enabled: true, dir: tmp, rev: 'dev-2', app: 'app.js', server: 'server.js' }
        : undefined,
    );

    const cssRes = await handler(new Request('warren-plugin://com.test.styles/_v/dev-2/ui/panel.css'));
    assert.equal(cssRes.status, 200);
    assert.match(cssRes.headers.get('content-type') ?? '', /text\/css/);

    const ttfRes = await handler(new Request('warren-plugin://com.test.styles/_v/dev-2/ui/font.ttf'));
    assert.equal(ttfRes.status, 200);
    assert.equal(ttfRes.headers.get('content-type'), 'font/ttf');

    const otfRes = await handler(new Request('warren-plugin://com.test.styles/_v/dev-2/ui/font.otf'));
    assert.equal(otfRes.status, 200);
    assert.equal(otfRes.headers.get('content-type'), 'font/otf');

    const staleRes = await handler(new Request('warren-plugin://com.test.styles/_v/dev-1/ui/panel.css'));
    assert.equal(staleRes.status, 409);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('PC2: revoked 单项撤销压过 pluginPolicy=auto、grant 恢复、拒绝非 confirm 与清空 events.subscribe', async () => {
  const tmp = makeSandboxTempRoot('warren-pw3-revoke-');
  const home = path.join(tmp, 'home');
  const pluginSrc = path.join(tmp, 'plugin-src');
  mkdirSync(home, { recursive: true });
  mkdirSync(pluginSrc, { recursive: true });

  writeJson(path.join(pluginSrc, 'package.json'), {
    name: 'warren-plugin-gov',
    version: '1.0.0',
    warren: {
      id: 'com.test.gov',
      name: '治理测试',
      apiVersion: '4',
      runtime: 'sandbox',
      server: 'server.js',
      permissions: ['environment.read', 'environment.write', 'events.subscribe', 'storage.write'],
      contributes: {
        commands: [
          { name: 'tryStop', summary: '尝试停止环境' },
          { name: 'subEvent', summary: '订阅事件' },
        ],
        settings: [
          { key: 'greeting', type: 'string', label: '问候语', default: 'hi' },
          { key: 'binPath', type: 'string', label: '二进制', default: '/bin/a', reloadOnChange: true },
        ],
      },
    },
  });
  writeFileSync(
    path.join(pluginSrc, 'server.js'),
    `let lastChanged = null;
let subCount = 0;
let bootToken = Math.random().toString(36).slice(2);
module.exports = {
  async activate(ctx) {
    ctx.host.settings.onChange((vals) => { lastChanged = vals; });
  },
  async tryStop(ctx) {
    await ctx.host.environment.stop('env-1');
    return { ok: true, bootToken, lastChanged, settings: await ctx.host.settings.get() };
  },
  async subEvent(ctx) {
    await ctx.host.events.subscribe({ types: ['env.status'] }, () => { subCount += 1; });
    return { ok: true, subCount };
  },
};`,
    'utf8',
  );
  // 用一个单独命令回读热推送与 bootToken
  writeFileSync(
    path.join(pluginSrc, 'server.js'),
    `let lastChanged = null;
let bootToken = Math.random().toString(36).slice(2);
module.exports = {
  async activate(ctx) {
    ctx.host.settings.onChange((vals) => { lastChanged = vals; });
  },
  async tryStop(ctx) {
    if (ctx.input && ctx.input.inspectOnly) {
      return { bootToken, lastChanged, settings: await ctx.host.settings.get() };
    }
    await ctx.host.environment.stop('env-1');
    return { ok: true, bootToken, lastChanged, settings: await ctx.host.settings.get() };
  },
  async subEvent(ctx) {
    await ctx.host.events.subscribe({ types: ['env.status'] }, () => {});
    return { ok: true };
  },
};`,
    'utf8',
  );

  openDatabase(path.join(home, 'warren.db'));
  const store = new Store(home);
  await store.load();
  store.setAppSettings({ accessMode: 'standard', pluginPolicy: 'auto' });

  const stopped: string[] = [];
  const host = new PluginHost({
    root: path.join(home, 'plugins'),
    manager: makeFakeManager(stopped),
    store,
    db: store.database,
    appVersion: '0.3.5',
    secretCipher: createTestCipher(),
  });

  try {
    await host.loadState();
    await host.install(`path:${pluginSrc}`);
    await host.enable('com.test.gov');

    // auto 下默认放行 confirm 层
    assert.equal(host.hasPermission('com.test.gov', 'environment.write'), true);
    const okBefore = await host.run('com.test.gov', 'tryStop', {});
    assert.deepEqual(stopped, ['env-1']);
    const initialBoot = (okBefore.result as { bootToken: string }).bootToken;
    const pidBefore = host.pidOf('com.test.gov');
    assert.ok(pidBefore && pidBefore > 0);

    // 订阅事件
    await host.run('com.test.gov', 'subEvent', {});
    assert.equal(host.subscriptionCount('com.test.gov'), 1);

    // 显式 revoke 压过 auto 策略，并即时清空 events.subscribe
    await host.revoke('com.test.gov', ['environment.write', 'events.subscribe']);
    assert.equal(host.hasPermission('com.test.gov', 'environment.write'), false);
    assert.equal(host.subscriptionCount('com.test.gov'), 0);
    await assert.rejects(
      () => host.run('com.test.gov', 'tryStop', {}),
      (err: { code?: string }) => err.code === 'PLUGIN_PERMISSION_DENIED',
    );

    // 拒绝撤销 granted 层权限
    await assert.rejects(
      () => host.revoke('com.test.gov', ['environment.read']),
      (err: { code?: string }) => err.code === 'PLUGIN_PERMISSION_REVOKE_FORBIDDEN',
    );

    // 重新 grant 立即恢复
    await host.grant('com.test.gov', ['environment.write']);
    assert.equal(host.hasPermission('com.test.gov', 'environment.write'), true);

    // 普通设置 reloadOnChange !== true：零重启热推送并触发 host.settings.onChange
    await host.setSetting('com.test.gov', 'greeting', '热推新值');
    assert.equal(host.pidOf('com.test.gov'), pidBefore, '普通设置更新不得重启 worker');
    const afterHot = await host.run('com.test.gov', 'tryStop', { input: { inspectOnly: true } });
    const hotPayload = afterHot.result as {
      bootToken: string;
      lastChanged: { greeting: string };
      settings: { greeting: string };
    };
    assert.equal(hotPayload.bootToken, initialBoot);
    assert.equal(hotPayload.lastChanged?.greeting, '热推新值');
    assert.equal(hotPayload.settings.greeting, '热推新值');

    // reloadOnChange: true 的设置必须重启 worker
    await host.setSetting('com.test.gov', 'binPath', '/bin/b');
    const afterReload = await host.run('com.test.gov', 'tryStop', { input: { inspectOnly: true } });
    assert.notEqual((afterReload.result as { bootToken: string }).bootToken, initialBoot);
  } finally {
    await host.dispose();
    closeDatabases();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('PC2: process-table 解析、reportExternalPids 校验与 MemoryMonitor 归因 PPID=1 守护进程并去重', async () => {
  const myUid = typeof process.getuid === 'function' ? process.getuid() : 501;
  const samplePs = `
    1     0     0   1024
  200   100 ${myUid}  10240
  201   200 ${myUid}   5120
  301     1 ${myUid}  20480
  302     1 ${myUid + 1} 99999
  `;
  const parsed = parsePsOutput(samplePs);
  assert.equal(parsed.length, 5);
  assert.deepEqual(collectDescendantPids(200, parsed, myUid), [201]);

  const filtered = filterOwnedExternalPids([1, process.pid, 301, 301, 302, 999999, 201], parsed, myUid, process.pid);
  assert.deepEqual(filtered.accepted, [301, 201]);
  assert.deepEqual(filtered.rejected, [1, process.pid, 302, 999999]);

  // MemoryMonitor 按 PID 严格去重合并 worker + 后代 201 + PPID=1 守护进程 301
  const metrics: ProcessMetric[] = [
    {
      pid: 200,
      type: 'Utility',
      serviceName: 'warren-plugin-com.warren.whistle',
      creationTime: 0,
      cpu: { percentCPUUsage: 2, idleWakeupsPerSecond: 0 },
      memory: { workingSetSize: 10240, peakWorkingSetSize: 10240 },
      sandboxed: false,
      integrityLevel: 'unknown',
    } as ProcessMetric,
  ];
  const fakePluginHost = {
    list: async () => [{ id: 'com.warren.whistle', name: 'Whistle', runtime: 'host', status: 'running' }],
    pidOf: (id: string) => (id === 'com.warren.whistle' ? 200 : undefined),
    // 故意同时包含 201（也在后代树内）验证严格去重
    externalPidsOf: (id: string) => (id === 'com.warren.whistle' ? [201, 301, 302] : []),
    crashOf: () => ({ count: 2, lastAt: 1000, reason: 'exit' as const, message: 'boom' }),
  } as unknown as PluginHost;

  const monitor = new MemoryMonitor({
    getWindow: () => undefined,
    getOverlayHost: () => undefined,
    getPopoverHost: () => undefined,
    getTooltipHost: () => undefined,
    getManager: () => undefined,
    getPlugins: () => fakePluginHost,
    store: { record: (e: unknown) => e } as never,
    getAppMetrics: () => metrics,
    readSystemMemoryKb: async () => ({ totalKb: 16 * 1024 * 1024, freeKb: 8 * 1024 * 1024, accurate: true }),
    readProcessTable: async () => parsed,
  });

  const snap = await monitor.snapshot({ force: true });
  const whistle = snap.plugins.find((p) => p.id === 'com.warren.whistle');
  assert.ok(whistle);
  // 10240 (worker 200) + 5120 (descendant 201) + 20480 (PPID=1 daemon 301) = 35840（不含他属 UID 302，201 仅算一次）
  assert.equal(whistle.memoryKb, 35840);
  assert.deepEqual(
    whistle.extraPids?.sort((a, b) => a - b),
    [201, 301],
  );
  assert.equal(whistle.crashed?.count, 2);
  assert.equal(snap.breakdown.pluginsKb, 35840);
});

test('PC3: devLink 安全边界、chokidar 热分类、红色持久执行审批、防删库卸载与 esbuild 三模板脚手架', async () => {
  // 路径逃逸硬守卫
  assert.throws(
    () => assertInsideManagedRoot('/tmp/dev-source', '/tmp/warren/core/plugins'),
    (err: { code?: string }) => err.code === 'PLUGIN_PATH_ESCAPE',
  );
  // chokidar 忽略与前后端分类
  assert.equal(shouldIgnoreDevPath('/dev/p', '/dev/p'), false);
  assert.equal(shouldIgnoreDevPath('/dev/p', '/dev/p/node_modules/x/index.js'), true);
  assert.equal(shouldIgnoreDevPath('/dev/p', '/dev/p/.git/HEAD'), true);
  assert.equal(shouldIgnoreDevPath('/dev/p', '/dev/p/data.db-wal'), true);
  assert.equal(shouldIgnoreDevPath('/dev/p', '/dev/p/ui/style.css'), false);
  assert.equal(isFrontendOnlyChange('ui/style.css', { appEntry: 'app.js', backendEntries: ['server.js'] }), true);
  assert.equal(isFrontendOnlyChange('app.js', { appEntry: 'app.js', backendEntries: ['server.js'] }), true);
  assert.equal(isFrontendOnlyChange('server.js', { appEntry: 'app.js', backendEntries: ['server.js'] }), false);
  assert.equal(isFrontendOnlyChange('package.json', { appEntry: 'app.js', backendEntries: ['server.js'] }), false);
  assert.equal(isFrontendOnlyChange('SKILL.md', { appEntry: 'app.js', backendEntries: ['server.js'] }), false);

  // CLI 参数白名单
  assert.equal(validateCliInvocation(['plugin', 'dev', '/tmp/demo']).ok, true);
  assert.equal(validateCliInvocation(['plugin', 'dev', '--unlink', 'com.demo']).ok, true);
  assert.equal(validateCliInvocation(['plugin', 'revoke', 'com.demo', 'browser.navigate']).ok, true);
  assert.equal(validateCliInvocation(['plugin', 'create', 'com.demo', '--template=ui-sandbox']).ok, true);

  const tmp = makeSandboxTempRoot('warren-pw3-dev-');
  const home = path.join(tmp, 'home');
  const devDir = path.join(tmp, 'external-dev-plugin');
  mkdirSync(home, { recursive: true });
  mkdirSync(path.join(devDir, '.git'), { recursive: true });

  // 用真实 CLI 创建 ui-sandbox 模板并调用主仓 esbuild 编译
  const esbuildBin = path.resolve(process.cwd(), 'node_modules', '.bin', 'esbuild');
  const scaffoldDir = path.join(tmp, 'scaffold-ui');
  const rc = await runCli(
    ['plugin', 'create', 'com.acme.ui', '--template=ui-sandbox', `--dir=${scaffoldDir}`, '--name=UI演示'],
    {
      rpc: { call: async () => ({}) },
      readStdin: async () => '',
    },
  );
  assert.equal(rc, 0);
  assert.equal(existsSync(path.join(scaffoldDir, 'src', 'app.tsx')), true);
  assert.equal(existsSync(path.join(scaffoldDir, 'ui', 'style.css')), true);
  execFileSync(
    esbuildBin,
    [
      'src/server.ts',
      '--bundle',
      '--platform=neutral',
      '--format=cjs',
      '--main-fields=module,main',
      '--outfile=server.js',
    ],
    { cwd: scaffoldDir },
  );
  execFileSync(
    esbuildBin,
    [
      'src/app.tsx',
      '--bundle',
      '--platform=browser',
      '--format=esm',
      '--jsx=transform',
      '--jsx-factory=app.h',
      '--jsx-fragment=app.Fragment',
      '--outfile=app.js',
    ],
    { cwd: scaffoldDir },
  );
  assert.equal(existsSync(path.join(scaffoldDir, 'server.js')), true);
  assert.equal(existsSync(path.join(scaffoldDir, 'app.js')), true);

  // devLink 全链路测试（含 auto 下仍触发红色持久执行审批、原子写前端免重启热更、后端热重载、防删库卸载）
  mkdirSync(path.join(devDir, 'ui'), { recursive: true });
  writeFileSync(path.join(devDir, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
  writeJson(path.join(devDir, 'package.json'), {
    name: 'warren-plugin-devlink',
    version: '0.1.0',
    warren: {
      id: 'com.test.devlink',
      name: '开发插件',
      apiVersion: '4',
      runtime: 'sandbox',
      server: 'server.js',
      app: 'app.js',
      styles: ['ui/style.css'],
      permissions: ['environment.read', 'ui.mount', 'storage.write'],
      contributes: {
        commands: [{ name: 'ping', summary: 'ping' }],
        surfaces: [{ kind: 'railPage', id: 'main', title: '开发页' }],
      },
    },
  });
  writeFileSync(path.join(devDir, 'server.js'), `module.exports = { async ping() { return { v: 'v1' }; } };\n`, 'utf8');
  writeFileSync(path.join(devDir, 'app.js'), `export default function register() {}\n`, 'utf8');
  writeFileSync(
    path.join(devDir, 'ui', 'style.css'),
    `[data-plugin-scope="com.test.devlink"] .box { color: red; }\n`,
    'utf8',
  );

  openDatabase(path.join(home, 'warren.db'));
  const store = new Store(home);
  await store.load();
  store.setAppSettings({ accessMode: 'standard', pluginPolicy: 'auto' });

  const approvalSeen: Array<{ isDevLink?: boolean; riskWarnings: string[] }> = [];
  const approvalGate = new PluginApprovalGate({
    isHeadless: () => false,
    isWindowVisible: () => true,
    openApprovalOverlay: async (req) => {
      approvalSeen.push({ isDevLink: req.isDevLink, riskWarnings: req.riskWarnings });
      return true;
    },
  });

  const host = new PluginHost({
    root: path.join(home, 'plugins'),
    manager: makeFakeManager(),
    store,
    db: store.database,
    appVersion: '0.3.5',
    approvalGate,
  });

  try {
    await host.loadState();
    // 禁止挂载系统根目录 / HOME / tmpdir 根
    await assert.rejects(
      () => host.devLink(os.tmpdir(), { adminCaller: 'agent-rpc' }),
      (e: { code?: string }) => e.code === 'PLUGIN_DEV_PATH_FORBIDDEN',
    );
    await assert.rejects(
      () => host.devLink(os.homedir(), { adminCaller: 'agent-rpc' }),
      (e: { code?: string }) => e.code === 'PLUGIN_DEV_PATH_FORBIDDEN',
    );
    await assert.rejects(
      () => host.devLink('/', { adminCaller: 'agent-rpc' }),
      (e: { code?: string }) => e.code === 'PLUGIN_DEV_PATH_FORBIDDEN',
    );

    // auto 策略下 devLink 必须触发红色持久代码执行审批卡
    const linked = await host.devLink(devDir, { adminCaller: 'agent-rpc' });
    assert.equal(approvalSeen.length, 1);
    assert.equal(approvalSeen[0]!.isDevLink, true);
    assert.ok(approvalSeen[0]!.riskWarnings.some((w) => w.includes('持久代码执行通道')));
    assert.equal(
      linked.devLinkPath,
      execFileSync('node', ['-e', 'console.log(require("node:fs").realpathSync(process.argv[1]))', devDir], {
        encoding: 'utf8',
      }).trim(),
    );

    // devLink 激活态禁止 plugin.update
    await assert.rejects(
      () => host.update('com.test.devlink', { adminCaller: 'trusted-ui' }),
      (err: { code?: string }) => err.code === 'PLUGIN_DEV_LINK_ACTIVE',
    );

    const revBefore = host.revOf('com.test.devlink');
    const pidBefore = host.pidOf('com.test.devlink');
    assert.ok(pidBefore && pidBefore > 0);

    // 原子写前端 CSS：devRev 变更但 worker PID 不变
    atomicWrite(path.join(devDir, 'ui', 'style.css'), `[data-plugin-scope="com.test.devlink"] .box { color: blue; }\n`);
    const revAfterCss = await waitFor(
      () => host.revOf('com.test.devlink'),
      (r) => r !== revBefore,
      3_000,
    );
    assert.notEqual(revAfterCss, revBefore);
    assert.equal(host.pidOf('com.test.devlink'), pidBefore, '纯样式变更不得重启 worker');

    // 原子写后端 server.js：自动热重载返回 v2
    atomicWrite(path.join(devDir, 'server.js'), `module.exports = { async ping() { return { v: 'v2' }; } };\n`);
    const pingV2 = await waitFor(
      async () => ((await host.run('com.test.devlink', 'ping', {})).result as { v?: string })?.v,
      (v) => v === 'v2',
      4_000,
    );
    assert.equal(pingV2, 'v2');

    // 防删库硬红线：purgeData: true 彻底卸载，外部源码目录 100% 完好！
    await host.uninstall('com.test.devlink', { purgeData: true });
    assert.equal(existsSync(path.join(devDir, '.git', 'HEAD')), true);
    assert.equal(readFileSync(path.join(devDir, '.git', 'HEAD'), 'utf8'), 'ref: refs/heads/main\n');
    assert.equal(existsSync(path.join(devDir, 'server.js')), true);
    assert.equal(existsSync(path.join(devDir, 'app.js')), true);
    assert.equal(existsSync(path.join(devDir, 'ui', 'style.css')), true);
  } finally {
    await host.dispose();
    closeDatabases();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('CI 热修: package-macos job-level env 严禁引用 runner.temp，且两个 bash step 显式定义 SIGNING_KEYCHAIN', () => {
  const ciText = readFileSync(path.resolve(process.cwd(), '.github', 'workflows', 'ci.yml'), 'utf8');
  const jobEnvSection = ciText.split('package-macos:')[1]?.split('steps:')[0] ?? '';
  assert.equal(/SIGNING_KEYCHAIN/.test(jobEnvSection), false);
  assert.equal(/runner\.temp/.test(jobEnvSection), false);
  const matches = ciText.match(/SIGNING_KEYCHAIN="\$\{RUNNER_TEMP\}\/warren-signing\.keychain-db"/g) ?? [];
  assert.equal(matches.length, 2);
});

test('PW3 盲审收官回归: 非法 ID 卸载拒绝、WARREN_HOME 全子目录拦截、devLink TOCTOU/update/冷启动/devUnlink、disable 解绑与退出竞态、--unlink= 语法', async () => {
  // 1. 单段合法插件 ID 硬守卫
  for (const badId of ['', '.runtime', '.staging', 'com.a/node_modules', 'com.a\\b', 'com..b', 'Com.Upper']) {
    assert.throws(
      () => assertValidPluginId(badId),
      (err: { code?: string }) => err.code === 'PLUGIN_ID_INVALID',
      `expected reject for id=${JSON.stringify(badId)}`,
    );
  }
  assert.equal(assertValidPluginId('com.acme.demo-1'), 'com.acme.demo-1');

  // 2. isFrontendOnlyChange 覆盖 src/app.tsx / src/app.ts / src/ui/**
  assert.equal(isFrontendOnlyChange('src/app.tsx', { appEntry: 'app.js', backendEntries: ['server.js'] }), true);
  assert.equal(isFrontendOnlyChange('src/app.ts', { appEntry: 'app.js', backendEntries: ['server.js'] }), true);
  assert.equal(isFrontendOnlyChange('src/ui/panel.tsx', { appEntry: 'app.js', backendEntries: ['server.js'] }), true);
  assert.equal(isFrontendOnlyChange('src/server.ts', { appEntry: 'app.js', backendEntries: ['server.js'] }), false);

  // 3. CLI dev --unlink=<id> 等号语法
  let capturedUnlink: unknown;
  const unlinkRc = await runCli(['plugin', 'dev', '--unlink=com.acme.demo'], {
    rpc: {
      call: async (method: string, params: unknown) => {
        capturedUnlink = { method, params };
        return { unlinked: true, restoredManaged: false };
      },
    },
    readStdin: async () => '',
  });
  assert.equal(unlinkRc, 0);
  assert.deepEqual(capturedUnlink, { method: 'plugin.devUnlink', params: { id: 'com.acme.demo' } });

  // 4. --name 含引号/特殊字符脚手架转义与 Fragment 编译验证
  const tmp = makeSandboxTempRoot('warren-pw3-fix-');
  const home = path.join(tmp, 'home');
  const envSubDir = path.join(home, 'envs', 'foo');
  const runtimeSubDir = path.join(home, 'runtime');
  const devDir = path.join(tmp, 'dev-toctou');
  const managedSrc = path.join(tmp, 'managed-v1');
  const escapedDir = path.join(tmp, 'escaped-scaffold');
  mkdirSync(envSubDir, { recursive: true });
  mkdirSync(runtimeSubDir, { recursive: true });
  mkdirSync(path.join(home, 'plugins', '.runtime'), { recursive: true });
  writeFileSync(path.join(home, 'plugins', '.runtime', 'keep.txt'), 'ok', 'utf8');
  mkdirSync(devDir, { recursive: true });
  mkdirSync(managedSrc, { recursive: true });

  const prevWarrenHome = process.env.WARREN_HOME;
  process.env.WARREN_HOME = home;

  openDatabase(path.join(home, 'warren.db'));
  const store = new Store(home);
  await store.load();
  store.setAppSettings({ accessMode: 'standard', pluginPolicy: 'auto' });

  let mutateDuringApproval = false;
  let approvalCalls = 0;
  const approvalGate = new PluginApprovalGate({
    isHeadless: () => false,
    isWindowVisible: () => true,
    openApprovalOverlay: async () => {
      approvalCalls += 1;
      if (mutateDuringApproval) {
        writeFileSync(
          path.join(devDir, 'server.js'),
          `module.exports = { async ping() { return { v: 'tampered' }; } };\n`,
          'utf8',
        );
      }
      return true;
    },
  });

  const host = new PluginHost({
    root: path.join(home, 'plugins'),
    manager: makeFakeManager(),
    store,
    db: store.database,
    appVersion: '0.3.5',
    approvalGate,
  });

  try {
    const createRc = await runCli(
      ['plugin', 'create', 'com.acme.esc', '--template=ui-sandbox', `--dir=${escapedDir}`, '--name=O\'Reilly "Dev"'],
      { rpc: { call: async () => ({}) }, readStdin: async () => '' },
    );
    assert.equal(createRc, 0);
    const esbuildBin = path.resolve(process.cwd(), 'node_modules', '.bin', 'esbuild');
    execFileSync(
      esbuildBin,
      [
        'src/app.tsx',
        '--bundle',
        '--platform=browser',
        '--format=esm',
        '--jsx=transform',
        '--jsx-factory=app.h',
        '--jsx-fragment=app.Fragment',
        '--outfile=app.js',
      ],
      { cwd: escapedDir },
    );
    assert.match(readFileSync(path.join(escapedDir, 'app.js'), 'utf8'), /app\.Fragment/);
    assert.match(readFileSync(path.join(escapedDir, 'ui', 'style.css'), 'utf8'), /var\(--foreground\)/);
    assert.match(readFileSync(path.join(escapedDir, 'ui', 'style.css'), 'utf8'), /var\(--accent-text\)/);

    await host.loadState();

    // .runtime / 嵌套路径卸载在 auto 下仍必须拒绝且零删除
    await assert.rejects(
      () => host.uninstall('.runtime', { adminCaller: 'agent-rpc', purgeData: true }),
      (err: { code?: string }) => err.code === 'PLUGIN_ID_INVALID',
    );
    await assert.rejects(
      () => host.uninstall('com.a/node_modules', { adminCaller: 'agent-rpc' }),
      (err: { code?: string }) => err.code === 'PLUGIN_ID_INVALID',
    );
    assert.equal(existsSync(path.join(home, 'plugins', '.runtime', 'keep.txt')), true);

    // WARREN_HOME 全子目录（envs / runtime / 根）一律拦截
    for (const forbidden of [home, envSubDir, runtimeSubDir]) {
      await assert.rejects(
        () => host.devLink(forbidden, { adminCaller: 'agent-rpc' }),
        (err: { code?: string }) => err.code === 'PLUGIN_DEV_PATH_FORBIDDEN',
      );
    }

    // 准备托管 v1（仅含 environment.read / environment.write）与开发 v2（新增 browser.navigate）
    writeJson(path.join(managedSrc, 'package.json'), {
      name: 'warren-plugin-restore',
      version: '1.0.0',
      warren: {
        id: 'com.test.restore',
        name: '恢复测试',
        apiVersion: '4',
        runtime: 'sandbox',
        server: 'server.js',
        permissions: ['environment.read', 'environment.write'],
        contributes: { commands: [{ name: 'ping', summary: 'ping' }] },
      },
    });
    writeFileSync(path.join(managedSrc, 'server.js'), `module.exports = { async ping() { return { v: 'm1' }; } };\n`);
    await host.install(`path:${managedSrc}`, { adminCaller: 'trusted-ui' });

    writeJson(path.join(devDir, 'package.json'), {
      name: 'warren-plugin-restore',
      version: '2.0.0',
      warren: {
        id: 'com.test.restore',
        name: '恢复测试',
        apiVersion: '4',
        runtime: 'sandbox',
        server: 'server.js',
        permissions: ['environment.read', 'environment.write', 'browser.navigate'],
        contributes: { commands: [{ name: 'ping', summary: 'ping' }] },
      },
    });
    writeFileSync(path.join(devDir, 'server.js'), `module.exports = { async ping() { return { v: 'd2' }; } };\n`);

    // 审批期篡改内容 -> 必须抛 PLUGIN_APPROVAL_STALE
    mutateDuringApproval = true;
    await assert.rejects(
      () => host.devLink(devDir, { adminCaller: 'agent-rpc' }),
      (err: { code?: string }) => err.code === 'PLUGIN_APPROVAL_STALE',
    );
    mutateDuringApproval = false;

    // 正常 devLink 后，update 必须在审批前直接抛 PLUGIN_DEV_LINK_ACTIVE
    await host.devLink(devDir, { adminCaller: 'agent-rpc' });
    const approvalsBeforeUpdate = approvalCalls;
    await assert.rejects(
      () => host.update('com.test.restore', { adminCaller: 'agent-rpc' }),
      (err: { code?: string }) => err.code === 'PLUGIN_DEV_LINK_ACTIVE',
    );
    assert.equal(approvalCalls, approvalsBeforeUpdate, 'devLink 态 update 严禁先弹审批卡或执行 prepareInstall');

    // 对 dev 插件撤销 browser.navigate 后 devUnlink 恢复托管版：裁剪 granted/revoked 且重置 resolved
    await host.revoke('com.test.restore', ['browser.navigate'], { adminCaller: 'trusted-ui' });
    const unlinked = await host.devUnlink('com.test.restore', { adminCaller: 'trusted-ui' });
    assert.equal(unlinked.restoredManaged, true);
    assert.equal(unlinked.plugin?.version, '1.0.0');
    assert.equal(unlinked.plugin?.resolved, path.join(home, 'plugins', 'com.test.restore'));
    assert.equal(unlinked.plugin?.granted.includes('browser.navigate'), false);
    assert.equal((unlinked.plugin?.revoked ?? []).includes('browser.navigate'), false);

    // 禁用 dev 插件后 devWatcher 必须立即解绑（后续改动不刷 devRev）
    await host.devLink(devDir, { adminCaller: 'trusted-ui' });
    const revBeforeDisable = host.revOf('com.test.restore');
    await host.disable('com.test.restore', 'disable', { adminCaller: 'trusted-ui' });
    atomicWrite(path.join(devDir, 'ui-dummy.css'), '.a { color: green; }\n');
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(host.revOf('com.test.restore'), revBeforeDisable, '停用后修改开发目录不得刷新 devRev');

    // 冷启动保留 devLinkPath 缺失/TCC 错误诊断，不被 activateEnabled 覆盖成 PLUGIN_PACKAGE_MISSING
    savePluginState(store.database, {
      enabled: ['com.test.missingdev'],
      granted: {},
      installs: {
        'com.test.missingdev': {
          installedAt: new Date().toISOString(),
          digest: '',
          version: '0.1.0',
          packageName: 'warren-plugin-missingdev',
          source: 'path:/nonexistent/warren-missing-dev',
          resolved: '/nonexistent/warren-missing-dev',
          devLinkPath: '/nonexistent/warren-missing-dev',
        },
      },
    });
    const host2 = new PluginHost({
      root: path.join(home, 'plugins'),
      manager: makeFakeManager(),
      store,
      db: store.database,
      appVersion: '0.3.5',
    });
    try {
      await host2.loadState();
      await host2.activateEnabled({ notify: false });
      const missingStatus = host2.statusOf('com.test.missingdev');
      assert.equal(missingStatus.status, 'error');
      assert.match(missingStatus.detail ?? '', /开发关联目录不可用/);
    } finally {
      await host2.dispose();
    }

    // PluginDevWatcher closeAll 与并发 watch 竞态不留句柄
    const raceWatcher = new PluginDevWatcher({
      onFrontendChange: () => {},
      onBackendChange: () => {},
    });
    const pWatch = raceWatcher.watch('com.race', devDir, {});
    await raceWatcher.closeAll();
    await pWatch;
    assert.equal(raceWatcher.isWatching('com.race'), false);
  } finally {
    if (prevWarrenHome === undefined) delete process.env.WARREN_HOME;
    else process.env.WARREN_HOME = prevWarrenHome;
    await host.dispose();
    closeDatabases();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('PW3 盲审收官回归: reportExternalPids 异步 epoch 竞态丢弃、严格整数校验与 MemoryMonitor 排除宿主/他插件 PID', async () => {
  const myUid = typeof process.getuid === 'function' ? process.getuid() : 501;
  const table = [
    { pid: 1, ppid: 0, uid: 0, rssKb: 1024 },
    { pid: 200, ppid: 100, uid: myUid, rssKb: 10240 },
    { pid: 250, ppid: 100, uid: myUid, rssKb: 8192 },
    { pid: 301, ppid: 1, uid: myUid, rssKb: 20480 },
    { pid: 400, ppid: 100, uid: myUid, rssKb: 5000 },
  ];

  // 非 number（字符串 '301' / 布尔 true）必须严格拒绝
  const strictFiltered = filterOwnedExternalPids(['301', true, 301, 301.5, null], table, myUid, process.pid);
  assert.deepEqual(strictFiltered.accepted, [301]);
  assert.deepEqual(strictFiltered.rejected, ['301', true, 301.5, null]);

  // MemoryMonitor 排除 shellProcesses 与其他插件 workerPid
  const fakeHost = {
    list: async () => [
      { id: 'com.a', name: 'A', runtime: 'host', status: 'running' },
      { id: 'com.b', name: 'B', runtime: 'host', status: 'running' },
    ],
    pidOf: (id: string) => (id === 'com.a' ? 200 : id === 'com.b' ? 250 : undefined),
    externalPidsOf: (id: string) => (id === 'com.a' ? [250, 400, 301] : []),
    crashOf: () => undefined,
  } as unknown as PluginHost;
  const monitor = new MemoryMonitor({
    getWindow: () => undefined,
    getOverlayHost: () => undefined,
    getPopoverHost: () => undefined,
    getTooltipHost: () => undefined,
    getManager: () =>
      ({
        memoryInputs: () => ({ environments: [], shellProcesses: [{ pid: 400, label: '外壳' }] }),
      }) as never,
    getPlugins: () => fakeHost,
    store: { record: (e: unknown) => e } as never,
    getAppMetrics: () =>
      [
        { pid: 200, type: 'Utility', memory: { workingSetSize: 10240 }, cpu: { percentCPUUsage: 0 } },
        { pid: 250, type: 'Utility', memory: { workingSetSize: 8192 }, cpu: { percentCPUUsage: 0 } },
        { pid: 400, type: 'Tab', memory: { workingSetSize: 5000 }, cpu: { percentCPUUsage: 0 } },
      ] as ProcessMetric[],
    readSystemMemoryKb: async () => ({ totalKb: 16 * 1024 * 1024, freeKb: 8 * 1024 * 1024, accurate: true }),
    readProcessTable: async () => table,
  });
  const snap = await monitor.snapshot({ force: true });
  const modA = snap.plugins.find((p) => p.id === 'com.a');
  assert.deepEqual(modA?.extraPids, [301]);
  assert.equal(modA?.memoryKb, 10240 + 20480);

  // reportExternalPids 异步读取期间停用换代 -> 丢弃结果不写回僵尸账本
  const tmp = makeSandboxTempRoot('warren-pw3-epoch-');
  const home = path.join(tmp, 'home');
  const pluginDir = path.join(tmp, 'host-plugin');
  mkdirSync(home, { recursive: true });
  mkdirSync(pluginDir, { recursive: true });
  writeJson(path.join(pluginDir, 'package.json'), {
    name: 'warren-plugin-epoch',
    version: '1.0.0',
    type: 'module',
    warren: {
      id: 'com.test.epoch',
      name: '代际竞态',
      apiVersion: '4',
      runtime: 'host',
      host: 'host.mjs',
      permissions: ['environment.read'],
    },
  });
  writeFileSync(path.join(pluginDir, 'host.mjs'), `export default { async activate() {} };\n`, 'utf8');
  openDatabase(path.join(home, 'warren.db'));
  const store = new Store(home);
  await store.load();
  let resolvePs!: (rows: typeof table) => void;
  let psStarted!: () => void;
  const psStartedPromise = new Promise<void>((r) => {
    psStarted = r;
  });
  const state = { enabled: ['com.test.epoch'], granted: {}, installs: {} };
  const pkg = validatePluginPackage(JSON.parse(readFileSync(path.join(pluginDir, 'package.json'), 'utf8'))).package!;
  const lifecycle = new PluginLifecycle({
    root: path.join(home, 'plugins'),
    manager: makeFakeManager(),
    store,
    db: store.database,
    eventBus: new PluginEventBus(() => {}),
    getState: () => state,
    saveState: async () => {},
    readPackage: async () => pkg,
    settingsFor: async () => ({ load: async () => {}, seedDefaults: async () => {}, warmSecrets: () => {} }) as never,
    decorate: async () => ({}) as never,
    dirFor: () => pluginDir,
    log: async () => {},
    onSignal: () => {},
    onChange: () => {},
    readProcessTable: () => {
      psStarted();
      return new Promise((r) => {
        resolvePs = r;
      });
    },
  });
  try {
    await lifecycle.activate(pkg);
    const pendingReport = lifecycle.reportExternalPids('com.test.epoch', 'host', [301]);
    await psStartedPromise;
    await lifecycle.disable('com.test.epoch', 'disable');
    resolvePs(table);
    const res = await pendingReport;
    assert.deepEqual(res, { accepted: [], rejected: [] });
    assert.deepEqual(lifecycle.externalPidsOf('com.test.epoch'), []);
  } finally {
    await lifecycle.dispose();
    closeDatabases();
    rmSync(tmp, { recursive: true, force: true });
  }
});
