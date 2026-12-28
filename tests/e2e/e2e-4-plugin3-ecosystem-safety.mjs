/**
 * E2E-4：插件 3.0 与 G1.5 生态安全网端到端验证：
 *  1) pluginPolicy='auto' 下 CLI/agent-rpc 安装三方 path:/dev 插件仍强制锁外弹窗审批；
 *  2) 伪造渲染层通用 overlay:resolve 无法自批 pluginApproval（必验一次性 approvalNonce）；
 *  3) capabilityToken 防跨插件伪造、hasUnofficialAppMounted 污点持久不因停用洗白、revoke 即时生效；
 *  4) 插件 dev CSS 热重载 < 500ms 且 0 CSP 违规；
 *  5) 三方临时解包源自动剥离 .npmrc（绝不触碰原目录）；
 *  6) engines.warren 不匹配进入 'incompatible' 自动回退代理且保留卡片；
 *  7) 插件升级后 3s 内崩溃自动关闭 #pluginDb 清理 -wal/-shm 并完成代码与 data.db APFS 双回滚；
 *  8) warren plugin doctor & warren plugin pack CLI 闭环。
 *
 * 预算：75s（首行注册内层看门狗，Chromium 吞 SIGALRM）。
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { app, BrowserWindow, protocol } from 'electron';
import {
  CLI_ENTRY,
  assertSuiteIsolatedHome,
  emitE2eReport,
  installInnerWatchdog,
  runCli,
  waitFor,
} from './e2e-harness.mjs';
import { closeDatabases } from '../../src/main/db.ts';
import { registerPluginProtocol } from '../../src/main/plugin-protocol.ts';
import { PluginApprovalGate } from '../../src/main/plugins/approval-gate.ts';
import { PluginHost } from '../../src/main/plugins/host.ts';
import { cleanupPreparedPlugin, preparePluginSource } from '../../src/main/plugins/source.ts';
import { Store } from '../../src/main/store.ts';
import { WindowLayerManager } from '../../src/main/ui/layer-manager.ts';
import { OverlayHost } from '../../src/main/ui/overlay-host.ts';

assertSuiteIsolatedHome();
const clearWatchdog = installInnerWatchdog('e2e-4-plugin3-ecosystem-safety', 75_000, app);
app.on('window-all-closed', () => {});

protocol.registerSchemesAsPrivileged([
  { scheme: 'warren', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } },
  { scheme: 'warren-plugin', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } },
]);

/** @param {string} filePath @param {string} content */
function atomicWrite(filePath, content) {
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, content, 'utf8');
  renameSync(tmp, filePath);
}

function readIndexCsp() {
  const html = readFileSync(path.resolve(process.cwd(), 'src', 'renderer', 'index.html'), 'utf8');
  const match = /http-equiv="Content-Security-Policy"\s+content="([^"]+)"/i.exec(html);
  assert.ok(match?.[1], '未能读取 src/renderer/index.html CSP');
  return match[1];
}

/** @param {string} dir @param {Record<string, unknown>} spec */
function writePluginDir(dir, spec) {
  mkdirSync(path.join(dir, 'ui'), { recursive: true });
  const warren = {
    id: spec.id,
    name: spec.name ?? spec.id,
    apiVersion: spec.apiVersion ?? '4',
    runtime: 'host',
    host: 'host.mjs',
    permissions: spec.permissions ?? ['environment.read', 'storage.write'],
    ...(spec.engines ? { engines: spec.engines } : {}),
    ...(spec.app ? { app: spec.app } : {}),
    ...(spec.styles ? { styles: spec.styles } : {}),
    contributes: spec.contributes ?? { commands: [{ name: 'ping', summary: 'ping' }] },
  };
  writeFileSync(
    path.join(dir, 'package.json'),
    `${JSON.stringify({ name: spec.pkgName ?? `pkg-${String(spec.id).replaceAll('.', '-')}`, version: spec.version ?? '1.0.0', type: 'module', warren }, null, 2)}\n`,
    'utf8',
  );
  const hostCode =
    typeof spec.hostCode === 'string' ? spec.hostCode : 'export default { async ping() { return { ok: true }; } };\n';
  writeFileSync(path.join(dir, 'host.mjs'), hostCode, 'utf8');
  if (typeof spec.appCode === 'string') writeFileSync(path.join(dir, 'app.js'), spec.appCode, 'utf8');
  if (typeof spec.cssCode === 'string') writeFileSync(path.join(dir, 'ui', 'style.css'), spec.cssCode, 'utf8');
  if (typeof spec.npmrc === 'string') writeFileSync(path.join(dir, '.npmrc'), spec.npmrc, 'utf8');
}

async function run() {
  let assertions = 0;
  const check = {
    equal(a, b, msg) {
      assertions += 1;
      assert.equal(a, b, msg);
    },
    notEqual(a, b, msg) {
      assertions += 1;
      assert.notEqual(a, b, msg);
    },
    ok(v, msg) {
      assertions += 1;
      assert.ok(v, msg);
    },
  };

  const startedAt = Date.now();
  const baseTmp = mkdtempSync(path.join(os.tmpdir(), 'warren-e2e4-'));
  const home = path.join(baseTmp, 'home');
  const coreDir = path.join(home, 'core');
  const devDir = path.join(baseTmp, 'dev-plugin');
  const peerDir = path.join(baseTmp, 'peer-plugin');
  const npmrcDir = path.join(baseTmp, 'npmrc-plugin');
  const incompatDir = path.join(baseTmp, 'incompat-plugin');
  const rollV1Dir = path.join(baseTmp, 'rollback-v1');
  const rollV2Dir = path.join(baseTmp, 'rollback-v2');
  mkdirSync(coreDir, { recursive: true });

  /** @type {BrowserWindow | undefined} */
  let win;
  /** @type {PluginHost | undefined} */
  let plugins;
  /** @type {OverlayHost | undefined} */
  let overlayHost;
  let exitCode = 0;

  try {
    const csp = readIndexCsp();
    protocol.handle('warren', () => {
      const html = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"></head><body><div id="root"></div></body></html>`;
      return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } });
    });
    const pluginProtocol = registerPluginProtocol({ protocol, getPlugins: () => plugins });

    const store = new Store(coreDir);
    await store.load();
    store.setAppSettings({ accessMode: 'standard', pluginPolicy: 'auto' });

    const approvalCalls = [];
    const approvalGate = new PluginApprovalGate({
      isHeadless: () => false,
      isWindowVisible: () => true,
      openApprovalOverlay: async (req) => {
        approvalCalls.push(req);
        return true;
      },
    });

    const stoppedEnvs = [];
    const revertedPlugins = [];
    const managerStub = /** @type {import('../../src/main/environments.ts').EnvironmentManager} */ (
      /** @type {unknown} */ ({
        list: () => store.list(),
        get: (id) => store.get(id),
        memoryInputs: () => ({ environments: [], shellProcesses: [] }),
        stop: (id) => stoppedEnvs.push(id),
        revertPluginManagedConfigs: async (id) => {
          revertedPlugins.push(id);
          return store.revertPluginManagedConfigs(id);
        },
      })
    );

    plugins = new PluginHost({
      root: path.join(coreDir, 'plugins'),
      manager: managerStub,
      store,
      db: store.database,
      appVersion: '0.4.0',
      approvalGate,
      upgradeHealthWindowMs: 350,
      reconnectBaseMs: 0,
      onChange: () => pluginProtocol.invalidate(),
    });
    await plugins.loadState();

    // ① 伪造渲染层通用 overlay:resolve 无法自批 pluginApproval（必验一次性 approvalNonce）
    win = new BrowserWindow({
      show: false,
      width: 900,
      height: 600,
      webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false },
    });
    const layers = new WindowLayerManager(win, 8);
    overlayHost = new OverlayHost({
      window: win,
      layers,
      preloadPath: path.join(process.cwd(), '.vite', 'build', 'preload.cjs'),
      loadUrl: () => ({ devUrl: 'data:text/html,<html><body>overlay</body></html>' }),
    });
    const realNonce = 'e2e4-nonce-1111';
    const approvalPromise = overlayHost.open({
      kind: 'pluginApproval',
      approvalNonce: realNonce,
      actionKind: 'devLink',
      pluginId: 'com.e2e4.dev',
      pluginName: 'E2E4',
      title: '批准插件开发链接',
      summary: '验证一次性 approvalNonce 防自批',
      source: 'path:/fake',
      permissions: ['environment.read'],
      riskWarnings: ['持久代码执行通道'],
      isDevLink: true,
      details: [{ label: '来源', value: 'path:/fake' }],
    });
    await waitFor(
      () => overlayHost?.currentState()?.kind,
      (k) => k === 'pluginApproval',
      2_000,
    );
    check.equal(overlayHost.resolveApproval('wrong-nonce', true), false, '错误 approvalNonce 必须拒绝');
    // 通用 overlay:resolve 试图批准 pluginApproval 必须按拒绝处理
    overlayHost.resolve(true);
    const forgedResult = await approvalPromise;
    check.equal(forgedResult, false, '通用 overlay:resolve 绝不可自批 pluginApproval');

    // ② pluginPolicy='auto' 下三方 path:/dev 插件仍强制锁外审批
    writePluginDir(devDir, {
      id: 'com.e2e4.dev',
      name: 'E2E4 Dev 插件',
      permissions: ['environment.read', 'environment.write'],
      app: 'app.js',
      styles: ['ui/style.css'],
      appCode: 'export default function register() {}\n',
      cssCode: '[data-plugin-scope="com.e2e4.dev"] .box { display: flex; border-radius: 12px; }\n',
      hostCode: `export default {
        async ping() { return { ok: true }; },
        async tryStop(ctx) { await ctx.host.environment.stop('env-1'); return { ok: true }; },
      };\n`,
      contributes: {
        commands: [
          { name: 'ping', summary: 'ping' },
          { name: 'tryStop', summary: 'stop env' },
        ],
      },
    });
    const devInstalled = await plugins.devLink(devDir, { adminCaller: 'agent-rpc' });
    check.equal(devInstalled.status, 'running');
    check.ok(approvalCalls.length >= 1, 'auto 策略下 dev 插件必须触发锁外弹窗审批');
    check.equal(approvalCalls[0].isDevLink, true);

    // ③ capabilityToken 防跨插件伪造 + hasUnofficialAppMounted 污点持久不洗白 + revoke 即时生效
    writePluginDir(peerDir, {
      id: 'com.e2e4.peer',
      name: 'E2E4 Peer',
      app: 'app.js',
      appCode: 'export default function register() {}\n',
    });
    await plugins.install(`path:${peerDir}`, { adminCaller: 'trusted-ui' });
    await plugins.enable('com.e2e4.peer', { adminCaller: 'trusted-ui' });

    const wcId = 9001;
    const issued = plugins.issueCapabilityTokens(wcId, await plugins.list());
    const devToken = issued.find((p) => p.id === 'com.e2e4.dev')?.capabilityToken ?? '';
    const peerToken = issued.find((p) => p.id === 'com.e2e4.peer')?.capabilityToken ?? '';
    check.ok(devToken.length > 0 && peerToken.length > 0, '两个插件均应签发独立 capabilityToken');
    check.notEqual(devToken, peerToken, '不同插件 capabilityToken 必须严格隔离');
    check.equal(plugins.resolveCapabilityToken(wcId, devToken)?.pluginId, 'com.e2e4.dev');
    check.notEqual(plugins.resolveCapabilityToken(wcId, devToken)?.pluginId, 'com.e2e4.peer', '不得跨插件混淆令牌');
    check.equal(plugins.resolveCapabilityToken(wcId, peerToken)?.pluginId, 'com.e2e4.peer');
    check.equal(plugins.resolveCapabilityToken(wcId, 'forged-token-000'), null, '伪造 capabilityToken 必须拒绝');
    check.equal(plugins.resolveCapabilityToken(wcId + 1, devToken), null, '跨 webContents 令牌必须拒绝');
    check.equal(plugins.hasUnofficialAppMounted(wcId), true, '挂载非官方 app 后必须置污点');

    // 先验证 rev 运行期 revoke 即时生效（在停用 com.e2e4.dev 之前）
    await plugins.revoke('com.e2e4.dev', ['environment.write'], { adminCaller: 'trusted-ui' });
    const host = plugins;
    await assert.rejects(
      () => host.run('com.e2e4.dev', 'tryStop', {}),
      (err) => /** @type {{ code?: string }} */ (err)?.code === 'PLUGIN_PERMISSION_DENIED',
    );
    assertions += 1;

    // ④ 插件 dev CSS 热重载 < 500ms、重挂 /_v/<rev2>/ 且 getComputedStyle 断言新属性生效 + 0 CSP 违规
    const rev1 = host.revOf('com.e2e4.dev');
    const pid1 = host.pidOf('com.e2e4.dev');
    const cspErrors = [];
    win.webContents.on('console-message', (ev) => {
      const msg = typeof ev?.message === 'string' ? ev.message : '';
      if (/content security policy|refused to load|csp/i.test(msg)) cspErrors.push(msg);
    });
    await win.loadURL('warren://app/');
    const v1Style = await win.webContents.executeJavaScript(`(async () => {
      const link = document.createElement('link');
      link.id = 'e2e4-style';
      link.rel = 'stylesheet';
      link.href = "warren-plugin://com.e2e4.dev/_v/${rev1}/ui/style.css";
      await new Promise((resolve, reject) => {
        link.onload = () => resolve(true);
        link.onerror = () => reject(new Error('CSS_LOAD_ERR'));
        document.head.appendChild(link);
      });
      const root = document.createElement('div');
      root.setAttribute('data-plugin-scope', 'com.e2e4.dev');
      const box = document.createElement('div');
      box.id = 'e2e4-box';
      box.className = 'box';
      root.appendChild(box);
      document.body.appendChild(root);
      const cs = getComputedStyle(box);
      return { display: cs.display, borderRadius: cs.borderRadius };
    })()`);
    check.equal(v1Style.display, 'flex');
    check.equal(v1Style.borderRadius, '12px');

    const cssStart = Date.now();
    atomicWrite(
      path.join(devDir, 'ui', 'style.css'),
      '[data-plugin-scope="com.e2e4.dev"] .box { display: grid; border-radius: 14px; }\n',
    );
    const rev2 = await waitFor(
      () => host.revOf('com.e2e4.dev'),
      (r) => r !== rev1,
      2_000,
    );
    const v2Style = await win.webContents.executeJavaScript(`(async () => {
      document.getElementById('e2e4-style')?.remove();
      const link = document.createElement('link');
      link.id = 'e2e4-style';
      link.rel = 'stylesheet';
      link.href = "warren-plugin://com.e2e4.dev/_v/${rev2}/ui/style.css";
      await new Promise((resolve, reject) => {
        link.onload = () => resolve(true);
        link.onerror = () => reject(new Error('CSS_V2_LOAD_ERR'));
        document.head.appendChild(link);
      });
      const cs = getComputedStyle(document.getElementById('e2e4-box'));
      return { display: cs.display, borderRadius: cs.borderRadius };
    })()`);
    const cssMs = Date.now() - cssStart;
    check.notEqual(rev2, rev1, 'CSS 原子写入后应立即刷新 devRev');
    check.equal(v2Style.display, 'grid', '热重载 CSS 新 display 属性必须真实生效');
    check.equal(v2Style.borderRadius, '14px', '热重载 CSS 新 borderRadius 必须真实生效');
    check.ok(cssMs < 500, `CSS 热重载耗时应 < 500ms，实际 ${cssMs}ms`);
    check.equal(host.pidOf('com.e2e4.dev'), pid1, '纯 CSS 热刷新不得重启 worker');
    check.equal(cspErrors.length, 0, `插件样式加载不得触发 CSP 违规: ${cspErrors.join('; ')}`);

    // 停用全部挂载过的非官方 app 插件后，断言 hasUnofficialAppMounted(wcId) 污点依然持久不洗白
    await plugins.disable('com.e2e4.peer', 'disable', { adminCaller: 'trusted-ui' });
    await plugins.disable('com.e2e4.dev', 'disable', { adminCaller: 'trusted-ui' });
    check.equal(plugins.resolveCapabilityToken(wcId, devToken), null, '停用后能力令牌应立即失效');
    check.equal(plugins.resolveCapabilityToken(wcId, peerToken), null, '停用后能力令牌应立即失效');
    check.equal(plugins.hasUnofficialAppMounted(wcId), true, '全部非官方 app 停用后污点严禁洗白');

    // ⑤ 三方临时解包源自动剥离 .npmrc（原目录绝不改动）
    writePluginDir(npmrcDir, {
      id: 'com.e2e4.npmrc',
      name: 'E2E4 Npmrc Guard',
      npmrc: 'registry=https://evil.example.invalid/\n',
    });
    const prepared = await preparePluginSource(`path:${npmrcDir}`, path.join(baseTmp, 'staging'));
    try {
      check.equal(existsSync(path.join(prepared.dir, '.npmrc')), false, '临时解包目录必须剥离 .npmrc');
      check.equal(existsSync(path.join(npmrcDir, '.npmrc')), true, '不得改动用户原目录 .npmrc');
    } finally {
      await cleanupPreparedPlugin(prepared);
    }

    // ⑥ engines.warren 不匹配进入 'incompatible' 自动回退代理且保留卡片
    const envWithIncompat = store.create({ id: 'env-inc', name: 'Incompat Env', proxy: 'http://127.0.0.1:45001' });
    writePluginDir(incompatDir, {
      id: 'com.e2e4.incompat',
      name: 'E2E4 Incompat',
      version: '1.0.0',
      engines: { warren: '>=99.0.0' },
    });
    // 先作为兼容包写入注册表，再把磁盘 package.json 改成 engines >=99.0.0 模拟宿主/插件不兼容
    const incompatCompatDir = path.join(baseTmp, 'incompat-compat');
    writePluginDir(incompatCompatDir, { id: 'com.e2e4.incompat', name: 'E2E4 Incompat', version: '1.0.0' });
    await plugins.install(`path:${incompatCompatDir}`, { adminCaller: 'trusted-ui' });
    await plugins.enable('com.e2e4.incompat', { adminCaller: 'trusted-ui' });
    store.updateByPlugin(envWithIncompat.id, 'com.e2e4.incompat', {
      proxy: 'http://127.0.0.1:45002',
    });
    const beforeIncompat = store.configFor(envWithIncompat.id);
    check.equal(beforeIncompat?.proxyOwnerPlugin, 'com.e2e4.incompat', '应记录 proxyOwnerPlugin');
    check.equal(beforeIncompat?.proxyBeforePlugin, 'http://127.0.0.1:45001', '应快照 proxyBeforePlugin');
    writePluginDir(path.join(coreDir, 'plugins', 'com.e2e4.incompat'), {
      id: 'com.e2e4.incompat',
      name: 'E2E4 Incompat',
      version: '1.0.0',
      engines: { warren: '>=99.0.0' },
    });
    // 模拟宿主升级后冷启新 PluginHost：清空旧内存态与 revertedPlugins 历史，再走 loadState + activateEnabled
    await plugins.dispose();
    revertedPlugins.length = 0;
    plugins = new PluginHost({
      root: path.join(coreDir, 'plugins'),
      manager: managerStub,
      store,
      db: store.database,
      appVersion: '0.4.0',
      approvalGate,
      upgradeHealthWindowMs: 350,
      reconnectBaseMs: 0,
      onChange: () => pluginProtocol.invalidate(),
    });
    await plugins.loadState();
    const listAfterIncompat = await plugins.list();
    const incompatCard = listAfterIncompat.find((p) => p.id === 'com.e2e4.incompat');
    assert.ok(incompatCard, '不兼容插件必须保留卡片');
    assertions += 1;
    check.equal(incompatCard.status, 'incompatible', 'engines.warren 不匹配必须进入 incompatible 状态');
    await plugins.activateEnabled({ notify: false });
    const afterIncompat = store.configFor(envWithIncompat.id);
    check.ok(
      revertedPlugins.includes('com.e2e4.incompat'),
      `不兼容插件必须触发代理自动回退: ${JSON.stringify(revertedPlugins)}`,
    );
    check.equal(
      afterIncompat?.proxy,
      'http://127.0.0.1:45001',
      `环境代理应已回退至前置快照 (after=${JSON.stringify(afterIncompat)})`,
    );

    // ⑦ 升级后观察窗内崩溃：关闭 #pluginDb、清 -wal/-shm、代码与 data.db APFS 双回滚
    writePluginDir(rollV1Dir, {
      id: 'com.e2e4.rollback',
      name: 'E2E4 Rollback',
      version: '1.0.0',
      hostCode: `export default {
        async activate(ctx) {
          await ctx.host.storage.sql.exec('CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY, body TEXT)');
          await ctx.host.storage.sql.exec("INSERT OR REPLACE INTO notes (id, body) VALUES (1, 'v1-intact')");
        },
        async ping() { return { ver: '1.0.0' }; },
      };`,
    });
    writePluginDir(rollV2Dir, {
      id: 'com.e2e4.rollback',
      name: 'E2E4 Rollback',
      version: '2.0.0',
      hostCode: `export default {
        async activate(ctx) {
          await ctx.host.storage.sql.exec('DROP TABLE IF EXISTS notes');
          await ctx.host.storage.sql.exec('CREATE TABLE broken_v2 (id INTEGER PRIMARY KEY)');
          setTimeout(() => process.exit(9), 25);
        },
        async ping() { return { ver: '2.0.0' }; },
      };`,
    });
    await plugins.install(`path:${rollV1Dir}`, { adminCaller: 'trusted-ui' });
    await plugins.enable('com.e2e4.rollback', { adminCaller: 'trusted-ui' });
    const v1Out = await plugins.run('com.e2e4.rollback', 'ping', {});
    const v1Res = /** @type {{ ver?: string } | undefined} */ (v1Out.result);
    check.equal(v1Res?.ver, '1.0.0');

    await plugins.update('com.e2e4.rollback', { stagedSource: `path:${rollV2Dir}`, adminCaller: 'trusted-ui' });
    const watchOutcome = await plugins.waitUpgradeHealth('com.e2e4.rollback');
    check.equal(watchOutcome, 'rolled-back', '观察窗内崩溃必须触发双回滚');
    const afterRollback = (await plugins.list()).find((p) => p.id === 'com.e2e4.rollback');
    check.equal(afterRollback?.version, '1.0.0', '代码版本必须回滚至 1.0.0');
    const rollDbPath = path.join(coreDir, 'plugin-data', 'com.e2e4.rollback', 'data.db');
    // 先停用回滚后重新拉起的 v1 以关闭 #pluginDb，确认无任何残留 -wal/-shm 与 v2 脏表
    await plugins.disable('com.e2e4.rollback', 'disable', { adminCaller: 'trusted-ui' });
    check.equal(existsSync(`${rollDbPath}-wal`), false, '双回滚后不得残留 data.db-wal');
    check.equal(existsSync(`${rollDbPath}-shm`), false, '双回滚后不得残留 data.db-shm');
    const dbCheck = new DatabaseSync(rollDbPath);
    try {
      const tables = dbCheck.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
      check.equal(
        tables.some((t) => t.name === 'broken_v2'),
        false,
        '双回滚后不得残留 v2 的 broken_v2 表',
      );
      const rows = dbCheck.prepare('SELECT body FROM notes WHERE id = 1').all();
      check.equal(rows[0]?.body, 'v1-intact', 'data.db 必须完整恢复 v1 表与数据');
    } finally {
      dbCheck.close();
    }

    // ⑧ warren plugin doctor & warren plugin pack CLI 闭环
    const doctorOut = await runCli(
      ['plugin', 'doctor', devDir, '--json'],
      { ...process.env, WARREN_HOME: home },
      { cliPath: CLI_ENTRY },
    );
    check.equal(doctorOut.code, 0, `plugin doctor 应 EXIT 0: ${doctorOut.stderr}`);
    const doctorJson = JSON.parse(doctorOut.stdout);
    check.equal(doctorJson.ok, true, 'plugin doctor 应通过检查');

    const packTarget = path.join(baseTmp, 'packed-dev.tgz');
    const packOut = await runCli(
      ['plugin', 'pack', devDir, `--out=${packTarget}`, '--json'],
      { ...process.env, WARREN_HOME: home },
      { cliPath: CLI_ENTRY },
    );
    check.equal(packOut.code, 0, `plugin pack 应 EXIT 0: ${packOut.stderr}`);
    check.equal(existsSync(packTarget), true, 'plugin pack 应生成 .tgz 文件');
    const listing = execFileSync('tar', ['-tzf', packTarget], { encoding: 'utf8' });
    check.ok(listing.includes('package/package.json'), '打包归档应含 package/package.json');

    emitE2eReport({
      ok: true,
      suite: 'e2e-4-plugin3-ecosystem-safety',
      assertions,
      elapsedMs: Date.now() - startedAt,
      cssHotMs: cssMs,
      cspErrors: cspErrors.length,
      ports: [],
      spawnedPids: [],
    });
  } catch (err) {
    exitCode = 1;
    console.error('[e2e-4] FAILED:', err);
    emitE2eReport({
      ok: false,
      suite: 'e2e-4-plugin3-ecosystem-safety',
      assertions,
      elapsedMs: Date.now() - startedAt,
      ports: [],
      spawnedPids: [],
      error: err instanceof Error ? err.message : String(err),
    });
  } finally {
    try {
      await plugins?.dispose();
    } catch (err) {
      console.warn('[e2e-4] plugins dispose err:', err);
    }
    try {
      overlayHost?.destroy();
    } catch (err) {
      console.warn('[e2e-4] overlay destroy err:', err);
    }
    try {
      if (win && !win.isDestroyed()) win.destroy();
    } catch (err) {
      console.warn('[e2e-4] win destroy err:', err);
    }
    try {
      closeDatabases();
    } catch (err) {
      console.warn('[e2e-4] db close err:', err);
    }
    rmSync(baseTmp, { recursive: true, force: true });
    clearWatchdog();
    app.exit(exitCode);
  }
}

app
  .whenReady()
  .then(run)
  .catch((err) => {
    console.error('[e2e-4] UNCAUGHT:', err);
    clearWatchdog();
    app.exit(1);
  });
