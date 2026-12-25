/**
 * PG4 真实 Electron 45 + 仓库外全链路端到端冒烟探针（PW3 收官必验）。
 *
 * 运行方式：
 *   python3 -c 'import subprocess,sys; sys.exit(subprocess.run(sys.argv[1:], timeout=60).returncode)' ./node_modules/.bin/electron scripts/verify/pw3-pg4-e2e-smoke.mjs
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { app, BrowserWindow, protocol } from 'electron';

// 双保险防死锁自杀器（必须在文件顶部第一行注册，避免 Chromium 屏蔽 SIGALRM）
const watchdog = setTimeout(() => {
  console.error('PW3_PG4_E2E_SMOKE_TIMEOUT');
  try {
    app.exit(1);
  } catch (err) {
    console.warn('PW3_PG4_E2E_SMOKE_EXIT_ERR:', err);
  }
  process.exit(1);
}, 45_000);
watchdog.unref();

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'warren',
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
  },
  {
    scheme: 'warren-plugin',
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
  },
]);

import { runCli } from '../../bin/cli.mjs';
import { closeDatabases } from '../../src/main/db.ts';
import { MemoryMonitor } from '../../src/main/memory-monitor.ts';
import { registerPluginProtocol } from '../../src/main/plugin-protocol.ts';
import { PluginApprovalGate } from '../../src/main/plugins/approval-gate.ts';
import { PluginHost } from '../../src/main/plugins/host.ts';
import { Store } from '../../src/main/store.ts';
import { BUILTIN_SKINS, resolveSkinPalette } from '../../src/shared/skin.ts';

function createTestCipher() {
  const key = randomBytes(32);
  return {
    isAvailable: () => true,
    encrypt: (plain) => {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
      const tag = cipher.getAuthTag();
      return `enc:v1:${Buffer.concat([iv, tag, enc]).toString('base64')}`;
    },
    decrypt: (cipherText) => {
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

function atomicWrite(filePath, content) {
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, content, 'utf8');
  renameSync(tmp, filePath);
}

async function waitFor(fn, predicate, timeoutMs = 4_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await fn();
    if (predicate(last)) return last;
    await new Promise((r) => setTimeout(r, 15));
  }
  return last;
}

function readIndexCsp() {
  const html = readFileSync(path.resolve(process.cwd(), 'src', 'renderer', 'index.html'), 'utf8');
  const match = /http-equiv="Content-Security-Policy"\s+content="([^"]+)"/i.exec(html);
  assert.ok(match?.[1], '未能读取 src/renderer/index.html 中的 CSP');
  return match[1];
}

function countCanaryInDb(dir, canary) {
  let count = 0;
  for (const name of ['warren.db', 'warren.db-wal', 'warren.db-shm']) {
    const file = path.join(dir, name);
    if (!existsSync(file)) continue;
    const buf = readFileSync(file);
    if (buf.includes(Buffer.from(canary, 'utf8'))) count += 1;
  }
  return count;
}

app.whenReady().then(async () => {
  const repoRoot = process.cwd();
  const esbuildBin = path.join(repoRoot, 'node_modules', '.bin', 'esbuild');
  const baseTmp = mkdtempSync(path.join(os.tmpdir(), 'warren-pg4-e2e-'));
  const home = path.join(baseTmp, 'home');
  const pluginDir = path.join(baseTmp, 'my-ui-plugin');
  const daemonPluginDir = path.join(baseTmp, 'my-host-daemon');
  const pluginId = 'com.pg4.demo';
  const daemonPluginId = 'com.pg4.daemon';
  const prevWarrenHome = process.env.WARREN_HOME;
  process.env.WARREN_HOME = home;
  mkdirSync(home, { recursive: true });

  let win;
  let plugins;
  let store;
  let detachedPid;
  let exitCode = 0;

  try {
    const csp = readIndexCsp();
    assert.match(csp, /style-src[^;]*warren-plugin:/);
    assert.match(csp, /font-src[^;]*warren-plugin:/);
    assert.doesNotMatch(csp, /script-src[^;]*unsafe-inline/);
    assert.doesNotMatch(csp, /script-src[^;]*unsafe-eval/);

    let pluginProtocol;
    protocol.handle('warren', () => {
      const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"/><meta http-equiv="Content-Security-Policy" content="${csp}"/><title>PG4</title></head><body><div id="root"></div></body></html>`;
      return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } });
    });
    pluginProtocol = registerPluginProtocol({
      protocol,
      getPlugins: () => plugins,
    });

    // ① 生成仓库外 ui-sandbox TSX 插件并调用主仓 esbuild 构建
    const createCode = await runCli(
      ['plugin', 'create', pluginId, '--template=ui-sandbox', `--dir=${pluginDir}`, '--name=PG4测试插件'],
      { rpc: { call: async () => ({}) }, readStdin: async () => '' },
    );
    assert.equal(createCode, 0);
    mkdirSync(path.join(pluginDir, '.git'), { recursive: true });
    writeFileSync(path.join(pluginDir, '.git', 'HEAD'), 'ref: refs/heads/pg4\n', 'utf8');

    // 扩充测试用权限与 secret 设置项（保留模板原生 UI 与 CSS 契约）
    const pkgPath = path.join(pluginDir, 'package.json');
    const pkgObj = JSON.parse(readFileSync(pkgPath, 'utf8'));
    pkgObj.warren.permissions = ['environment.read', 'environment.write', 'storage.write', 'ui.mount', 'rpc.serve'];
    pkgObj.warren.contributes.settings.push({
      key: 'apiKey',
      type: 'secret',
      label: 'API 密钥',
    });
    pkgObj.warren.contributes.commands.push({ name: 'tryStop', summary: '验证撤销权限' });
    writeFileSync(pkgPath, `${JSON.stringify(pkgObj, null, 2)}\n`, 'utf8');

    writeFileSync(
      path.join(pluginDir, 'src', 'server.ts'),
      `let lastHot: Record<string, unknown> | null = null;
const boot = Math.random().toString(36).slice(2);
export async function activate(ctx: any) {
  ctx.host.settings.onChange((vals: Record<string, unknown>) => {
    lastHot = vals;
  });
}
export async function hello(ctx: any) {
  const settings = await ctx.host.settings.get();
  return { marker: 'V1', boot, greeting: settings.greeting, hasSecret: Boolean(settings.apiKey), lastHot };
}
export async function tryStop(ctx: any) {
  await ctx.host.environment.stop('env-1');
  return { ok: true };
}
export const rpc = {
  async status(_input: unknown, ctx: any) {
    return hello(ctx);
  },
};
`,
      'utf8',
    );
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
      { cwd: pluginDir },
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
      { cwd: pluginDir },
    );

    // 启动存储、审批门与插件宿主（pluginPolicy = 'auto'）
    store = new Store(home);
    await store.load();
    store.setAppSettings({ pluginPolicy: 'auto' });

    const approvalRequests = [];
    const approvalGate = new PluginApprovalGate({
      isHeadless: () => false,
      isWindowVisible: () => true,
      openApprovalOverlay: async (req) => {
        approvalRequests.push(req);
        return true;
      },
    });

    const stoppedEnvs = [];
    const fakeManager = {
      list: () => [],
      get: () => undefined,
      memoryInputs: () => ({ environments: [], shellProcesses: [] }),
      stop: (id) => stoppedEnvs.push(id),
      revertPluginManagedConfigs: async () => [],
    };

    plugins = new PluginHost({
      root: path.join(home, 'plugins'),
      manager: /** @type {import('../../src/main/environments.ts').EnvironmentManager} */ (
        /** @type {unknown} */ (fakeManager)
      ),
      store,
      db: store.database,
      appVersion: app.getVersion(),
      secretCipher: createTestCipher(),
      approvalGate,
      onChange: () => {
        pluginProtocol.invalidate();
      },
    });
    await plugins.loadState();

    // ② auto 策略下 devLink 必须触发红色持久执行审批卡
    const linked = await plugins.devLink(pluginDir, { adminCaller: 'agent-rpc' });
    assert.equal(approvalRequests.length, 1);
    assert.equal(approvalRequests[0].isDevLink, true);
    assert.ok(approvalRequests[0].riskWarnings.some((w) => w.includes('持久代码执行通道')));
    assert.equal(linked.status, 'running');
    const devRev1 = plugins.revOf(pluginId);
    const workerPid1 = plugins.pidOf(pluginId);
    assert.match(devRev1, /^dev-\d+$/);
    assert.ok(workerPid1 && workerPid1 > 0);

    // ③ 真实 Electron BrowserWindow（同 src/renderer/index.html CSP）验证样式加载、0 CSP violation 与 8 套色板
    win = new BrowserWindow({
      show: false,
      width: 900,
      height: 600,
      webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false },
    });
    const cspErrors = [];
    win.webContents.on('console-message', (ev, _level, legacyMessage) => {
      const text = typeof ev?.message === 'string' ? ev.message : String(legacyMessage ?? '');
      if (/content security policy|refused to load|csp/i.test(text)) {
        cspErrors.push(text);
      }
    });
    await win.loadURL('warren://app/');

    const paletteSamples = [];
    for (const skin of BUILTIN_SKINS) {
      for (const mode of /** @type {Array<'dark' | 'light'>} */ (['dark', 'light'])) {
        const pal = resolveSkinPalette(skin.id, mode);
        paletteSamples.push({
          id: `${skin.id}:${mode}`,
          surface: pal.surface,
          text: pal.text,
          accent: pal.accent,
          border: pal.border,
        });
      }
    }
    assert.equal(paletteSamples.length, 8);

    const styleCheck = await win.webContents.executeJavaScript(`(async () => {
      const mod = await import("warren-plugin://${pluginId}/_v/${devRev1}/app.js");
      let registeredSurface = null;
      const fakeFragment = Symbol('Fragment');
      const fakeH = (type, props, ...children) => ({ type, props, children: children.flat() });
      const fakeReact = {
        Fragment: fakeFragment,
        useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
        useEffect: () => {},
      };
      mod.default({
        pluginId: "${pluginId}",
        React: fakeReact,
        h: fakeH,
        Fragment: fakeFragment,
        ui: { Button: 'button', Badge: 'span' },
        rpc: { call: async () => ({ greeting: 'Hi', environments: 1 }) },
        surfaces: { railPage: (s) => { registeredSurface = s; } },
      });
      const rendered = registeredSurface && typeof registeredSurface.component === 'function'
        ? registeredSurface.component()
        : null;
      const fragmentRendered = Boolean(rendered && rendered.type === fakeFragment);

      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = "warren-plugin://${pluginId}/_v/${devRev1}/ui/style.css";
      link.setAttribute('data-warren-plugin-style', "${pluginId}");
      await new Promise((resolve, reject) => {
        link.onload = () => resolve();
        link.onerror = () => reject(new Error('CSS_LOAD_FAILED'));
        document.head.appendChild(link);
      });
      const root = document.createElement('div');
      root.setAttribute('data-plugin-scope', "${pluginId}");
      const shell = document.createElement('div');
      shell.className = 'plugin-card-shell';
      const title = document.createElement('h2');
      title.className = 'plugin-title';
      title.textContent = 'PG4';
      const greeting = document.createElement('p');
      greeting.className = 'plugin-greeting';
      greeting.textContent = 'Hello';
      shell.append(title, greeting);
      root.appendChild(shell);
      document.body.appendChild(root);

      const results = [];
      const palettes = ${JSON.stringify(paletteSamples)};
      for (const p of palettes) {
        document.documentElement.style.setProperty('--bg-surface', p.surface);
        document.documentElement.style.setProperty('--foreground', p.text);
        document.documentElement.style.setProperty('--accent-text', p.accent);
        document.documentElement.style.setProperty('--border', p.border);
        const csShell = getComputedStyle(shell);
        const csGreet = getComputedStyle(greeting);
        results.push({ id: p.id, display: csShell.display, radius: csShell.borderRadius, bg: csShell.backgroundColor, fg: csShell.color, accent: csGreet.color });
      }
      return {
        hasRegister: typeof mod.default === 'function',
        fragmentRendered,
        count: results.length,
        first: results[0],
        last: results[7],
        distinctBgs: new Set(results.map(r => r.bg)).size,
        distinctAccents: new Set(results.map(r => r.accent)).size,
      };
    })()`);
    assert.equal(styleCheck.hasRegister, true);
    assert.equal(styleCheck.fragmentRendered, true, 'ui-sandbox 模板 <>...</> Fragment 必须经 app.Fragment 正确渲染');
    assert.equal(styleCheck.first.display, 'flex');
    assert.equal(styleCheck.first.radius, '12px');
    assert.ok(styleCheck.distinctBgs >= 2);
    assert.ok(styleCheck.distinctAccents >= 2);
    assert.equal(cspErrors.length, 0, `意外触发 CSP 错误: ${cspErrors.join('; ')}`);

    // ④ 原子写 CSS (< 500ms, worker PID 不变) & 原子写 server.js (< 1000ms 热重载)
    const cssStart = Date.now();
    atomicWrite(
      path.join(pluginDir, 'ui', 'style.css'),
      `[data-plugin-scope="${pluginId}"] .plugin-card-shell { display: grid; padding: 24px; border-radius: 14px; }\n`,
    );
    const devRev2 = await waitFor(
      () => plugins.revOf(pluginId),
      (r) => r !== devRev1,
      2_000,
    );
    const cssHotMs = Date.now() - cssStart;
    assert.notEqual(devRev2, devRev1);
    assert.ok(cssHotMs < 500, `前端热刷新耗时超 500ms: ${cssHotMs}ms`);
    assert.equal(plugins.pidOf(pluginId), workerPid1, '纯样式变更不得重启 worker');

    const srvStart = Date.now();
    const nextServer = readFileSync(path.join(pluginDir, 'server.js'), 'utf8').replace('"V1"', '"V2"');
    atomicWrite(path.join(pluginDir, 'server.js'), nextServer);
    const v2Run = await waitFor(
      async () => (await plugins.run(pluginId, 'hello', {})).result?.marker,
      (m) => m === 'V2',
      3_000,
    );
    const srvHotMs = Date.now() - srvStart;
    assert.equal(v2Run, 'V2');
    assert.ok(srvHotMs < 1000, `后端热重载耗时超 1000ms: ${srvHotMs}ms`);

    // ⑤ --stdin 写加密 secret (warren.db* 零明文) + reloadOnChange:false 热推送触发 host.settings.onChange
    const canary = 'pg4-secret-canary-9876543210';
    const stdinCode = await runCli(['plugin', 'config', pluginId, 'set', 'apiKey', '--stdin'], {
      readStdin: async () => `${canary}\n`,
      rpc: {
        call: async (method, params) => {
          if (method === 'plugin.config.set') {
            return plugins.setSetting(params.id, params.key, params.value, { adminCaller: 'trusted-ui' });
          }
          return plugins.list();
        },
      },
    });
    assert.equal(stdinCode, 0);
    assert.equal(countCanaryInDb(home, canary), 0, 'warren.db* 严禁出现明文 secret');

    const pidBeforeHotSet = plugins.pidOf(pluginId);
    await plugins.setSetting(pluginId, 'greeting', 'PG4热推送', { adminCaller: 'trusted-ui' });
    assert.equal(plugins.pidOf(pluginId), pidBeforeHotSet, '普通设置更新不得重启 worker');
    const afterHot = (await plugins.run(pluginId, 'hello', {})).result;
    assert.equal(afterHot.greeting, 'PG4热推送');
    assert.equal(afterHot.hasSecret, true);
    assert.equal(afterHot.lastHot?.greeting, 'PG4热推送');

    // ⑥ auto 策略下 revoke 立即拒，grant 立即恢复
    await plugins.revoke(pluginId, ['environment.write'], { adminCaller: 'trusted-ui' });
    await assert.rejects(
      () => plugins.run(pluginId, 'tryStop', {}),
      (err) => /** @type {{ code?: string }} */ (err)?.code === 'PLUGIN_PERMISSION_DENIED',
    );
    await plugins.grant(pluginId, ['environment.write'], { adminCaller: 'trusted-ui' });
    await plugins.run(pluginId, 'tryStop', {});
    assert.deepEqual(stoppedEnvs, ['env-1']);

    // ⑦ 真实脱离父进程守护子进程经 reportExternalPids 上报 -> MemoryMonitor 准确归因 -> 停用归零
    mkdirSync(daemonPluginDir, { recursive: true });
    writeFileSync(
      path.join(daemonPluginDir, 'package.json'),
      JSON.stringify({
        name: 'warren-plugin-pg4-daemon',
        version: '0.1.0',
        type: 'module',
        warren: {
          id: daemonPluginId,
          name: 'PG4守护测试',
          apiVersion: '4',
          runtime: 'host',
          host: 'host.mjs',
          permissions: ['environment.read'],
          contributes: { commands: [{ name: 'spawnDaemon', summary: '启动脱离守护进程' }] },
        },
      }),
      'utf8',
    );
    writeFileSync(
      path.join(daemonPluginDir, 'host.mjs'),
      `import { spawn } from 'node:child_process';
export default {
  async spawnDaemon(ctx) {
    const child = spawn(
      process.execPath,
      ['-e', 'globalThis.__buf = Buffer.alloc(16 * 1024 * 1024, 1); setInterval(() => {}, 1000);'],
      { detached: true, stdio: 'ignore', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } },
    );
    child.unref();
    const report = await ctx.host.process.reportExternalPids([child.pid]);
    return { pid: child.pid, report };
  },
};
`,
      'utf8',
    );
    await plugins.install(`path:${daemonPluginDir}`, { adminCaller: 'trusted-ui' });
    await plugins.enable(daemonPluginId, { adminCaller: 'trusted-ui' });
    const daemonRes = await plugins.run(daemonPluginId, 'spawnDaemon', {});
    detachedPid = daemonRes.result.pid;
    assert.ok(daemonRes.result.report.accepted.includes(detachedPid));

    const monitor = new MemoryMonitor({
      getWindow: () => win,
      getOverlayHost: () => undefined,
      getPopoverHost: () => undefined,
      getTooltipHost: () => undefined,
      getManager: () =>
        /** @type {import('../../src/main/environments.ts').EnvironmentManager} */ (
          /** @type {unknown} */ (fakeManager)
        ),
      getPlugins: () => plugins,
      store,
    });
    const snapOn = await monitor.snapshot({ force: true });
    const daemonAttr = snapOn.plugins.find((p) => p.id === daemonPluginId);
    assert.ok(daemonAttr && daemonAttr.memoryKb > 0);
    assert.ok(daemonAttr.extraPids?.includes(detachedPid));

    await plugins.disable(daemonPluginId, 'disable', { adminCaller: 'trusted-ui' });
    assert.equal(plugins.externalPidsOf(daemonPluginId).length, 0);
    const snapOff = await monitor.snapshot({ force: true });
    const daemonAttrOff = snapOff.plugins.find((p) => p.id === daemonPluginId);
    assert.equal(daemonAttrOff?.memoryKb ?? 0, 0);

    // ⑧ 防删库红线：对 devLink 插件执行 purgeData:true 彻底卸载，源码目录 100% 完好
    await plugins.uninstall(pluginId, { purgeData: true, adminCaller: 'trusted-ui' });
    assert.equal(existsSync(path.join(pluginDir, '.git', 'HEAD')), true);
    assert.equal(readFileSync(path.join(pluginDir, '.git', 'HEAD'), 'utf8'), 'ref: refs/heads/pg4\n');
    for (const rel of ['package.json', 'src/server.ts', 'src/app.tsx', 'ui/style.css', 'server.js', 'app.js']) {
      assert.equal(existsSync(path.join(pluginDir, rel)), true, `防删库红线失败，文件丢失: ${rel}`);
    }

    // ⑨ 打包为 .tgz 正式安装运行闭环
    const packOut = execFileSync('npm', ['pack', '--json', '--pack-destination', home], {
      cwd: pluginDir,
      encoding: 'utf8',
    });
    const packed = JSON.parse(packOut);
    const tgzPath = path.join(home, packed[0].filename);
    assert.equal(existsSync(tgzPath), true);
    await plugins.install(`path:${tgzPath}`, { adminCaller: 'trusted-ui' });
    await plugins.enable(pluginId, { adminCaller: 'trusted-ui' });
    const finalRun = await plugins.run(pluginId, 'hello', {});
    assert.equal(finalRun.result.marker, 'V2');

    process.stdout.write(
      JSON.stringify({
        ok: true,
        electronVersion: process.versions.electron,
        nodeVersion: process.versions.node,
        cspErrors: cspErrors.length,
        skinPalettesChecked: styleCheck.count,
        fragmentRendered: styleCheck.fragmentRendered,
        cssHotMs,
        srvHotMs,
        workerPidPreservedOnCssAndHotSettings: true,
        secretCanaryMatchesInDb: 0,
        detachedPidAttributedKb: daemonAttr.memoryKb,
        detachedPidAfterDisableKb: daemonAttrOff?.memoryKb ?? 0,
        devSourceFilesIntactAfterPurgeUninstall: true,
        tgzFormalInstallRunOk: true,
      }) + '\n',
    );
  } catch (err) {
    exitCode = 1;
    console.error('PW3_PG4_E2E_SMOKE_FAILED:', err);
  } finally {
    clearTimeout(watchdog);
    if (detachedPid) {
      try {
        process.kill(detachedPid, 'SIGKILL');
      } catch (err) {
        console.warn('PW3_PG4_E2E_SMOKE_KILL_ERR:', err);
      }
    }
    try {
      await plugins?.dispose();
    } catch (err) {
      console.warn('PW3_PG4_E2E_SMOKE_DISPOSE_ERR:', err);
    }
    try {
      if (win && !win.isDestroyed()) win.destroy();
    } catch (err) {
      console.warn('PW3_PG4_E2E_SMOKE_WIN_DESTROY_ERR:', err);
    }
    try {
      closeDatabases();
    } catch (err) {
      console.warn('PW3_PG4_E2E_SMOKE_DB_CLOSE_ERR:', err);
    }
    if (prevWarrenHome === undefined) delete process.env.WARREN_HOME;
    else process.env.WARREN_HOME = prevWarrenHome;
    rmSync(baseTmp, { recursive: true, force: true });
    app.exit(exitCode);
  }
});
