/**
 * E2E-2：代理 A→B 热切换 / 407 认证代理走真实 EnvSessionFactory + app.on('login') 与凭据脱敏 /
 *        双 CA HTTPS 信任隔离 / NetInterceptor（setRequestHeaders + delay + POST omit 带 Cookie 正对照 + HAR）
 *        零逃逸（directTargetHits === 0） / 冷环境 pluginFetchInProxySession & fetchInSession 双通道黑洞 Fail-Closed。
 *
 * 预算：45s（首行注册隔离校验与内层看门狗，Chromium 吞 SIGALRM）。
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { app, BrowserWindow } from 'electron';
import { closeDatabases } from '../../src/main/db.ts';
import { leafSignedByCa, parseCa } from '../../src/main/domain/trusted-ca.ts';
import { EnvSessionFactory } from '../../src/main/env/session-factory.ts';
import { parseProxyCredentials, resolveProxyCredentialFromUrls } from '../../src/main/env/session-net-fetch-core.ts';
import { fetchRequestInSession } from '../../src/main/env/session-net-fetch.ts';
import { NetInterceptor } from '../../src/main/net/interceptor.ts';
import { Store } from '../../src/main/store.ts';
import { redactEnvironmentProxy, stripProxyCredentials } from '../../src/shared/redact.ts';
import { assertSuiteIsolatedHome, emitE2eReport, installInnerWatchdog } from './e2e-harness.mjs';
import {
  startAuthProxyServer,
  startBlackholeProxyServer,
  startCountingProxyServer,
  startDualCaHttpsServers,
  startTargetHttpServer,
} from './e2e-servers.mjs';

assertSuiteIsolatedHome();
const clearWatchdog = installInnerWatchdog('e2e-2-proxy-interceptor-cold-env', 45_000, app);
app.on('window-all-closed', () => {});

const TEST_PROXY_USER = 'e2e-user';
const TEST_PROXY_PASS = '[REDACTED]';

/**
 * 为底层 Electron Session 包一层 setProxy，使回环测试流量同样经过指定代理（Chromium 默认绕过 localhost）。
 * @param {import('electron').Session} ses
 */
function forceLoopbackThroughProxy(ses) {
  const orig = ses.setProxy.bind(ses);
  ses.setProxy = async (cfg) => {
    if (cfg.proxyRules) {
      assert.ok(
        !String(cfg.proxyRules).includes('@'),
        `生产 syncSessionNetwork 传给 setProxy 的 proxyRules 严禁含内嵌凭据: ${String(cfg.proxyRules)}`,
      );
      return orig({ ...cfg, proxyBypassRules: '<-loopback>' });
    }
    return orig(cfg);
  };
}

async function run() {
  let assertions = 0;
  const check = {
    equal(a, b, msg) {
      assertions += 1;
      assert.equal(a, b, msg);
    },
    ok(v, msg) {
      assertions += 1;
      assert.ok(v, msg);
    },
  };

  const startedAt = Date.now();
  const baseTmp = mkdtempSync(path.join(os.tmpdir(), 'warren-e2e2-'));
  const coreDir = path.join(baseTmp, 'core');
  const certDir = path.join(baseTmp, 'certs');
  mkdirSync(coreDir, { recursive: true });
  mkdirSync(certDir, { recursive: true });

  /** @type {Awaited<ReturnType<typeof startTargetHttpServer>> | undefined} */
  let target;
  /** @type {Awaited<ReturnType<typeof startCountingProxyServer>> | undefined} */
  let proxyA;
  /** @type {Awaited<ReturnType<typeof startCountingProxyServer>> | undefined} */
  let proxyB;
  /** @type {Awaited<ReturnType<typeof startAuthProxyServer>> | undefined} */
  let authProxy;
  /** @type {Awaited<ReturnType<typeof startBlackholeProxyServer>> | undefined} */
  let blackhole;
  /** @type {Awaited<ReturnType<typeof startDualCaHttpsServers>> | undefined} */
  let dualCa;
  /** @type {Store | undefined} */
  let store;
  /** @type {number[]} */
  const ports = [];
  let loginEvents = 0;
  /** @type {((ev: Electron.Event, wc: Electron.WebContents, details: unknown, authInfo: Electron.AuthInfo, cb: (u?: string, p?: string) => void) => void) | undefined} */
  let loginHandler;
  let exitCode = 0;

  try {
    target = await startTargetHttpServer();
    proxyA = await startCountingProxyServer('proxy-a');
    proxyB = await startCountingProxyServer('proxy-b');
    authProxy = await startAuthProxyServer({ user: TEST_PROXY_USER, pass: TEST_PROXY_PASS });
    blackhole = await startBlackholeProxyServer();
    dualCa = await startDualCaHttpsServers(certDir);
    ports.push(
      target.port,
      proxyA.port,
      proxyB.port,
      authProxy.port,
      blackhole.port,
      dualCa.caA.server.port,
      dualCa.caB.server.port,
    );

    store = new Store(coreDir);
    await store.load();
    const factory = new EnvSessionFactory({ store, onChange: () => {} });

    // 挂载与 main.ts 同构的 app.on('login') + resolveProxyCredentialFromUrls
    let allowLoginCreds = true;
    loginHandler = (event, _wc, _details, authInfo, callback) => {
      if (!authInfo.isProxy) return;
      loginEvents += 1;
      if (!allowLoginCreds) return;
      const resolved = resolveProxyCredentialFromUrls(
        store?.list().map((e) => e.proxy) ?? [],
        authInfo.host,
        authInfo.port,
      );
      if (!resolved) return;
      event.preventDefault();
      callback(resolved.username, resolved.password);
    };
    app.on('login', loginHandler);

    // ① 运行态代理 A → 代理 B 热切换生效（directTargetHits === 0）
    const hotEnv = store.create({ id: 'env-hot-proxy', name: 'Hot Proxy Env', proxy: proxyA.url });
    const hotSes = factory.sessionOf(hotEnv.id);
    forceLoopbackThroughProxy(hotSes);
    await factory.syncSessionNetwork(hotEnv.id);

    const resA = await hotSes.fetch(`${target.url}/hop-a`);
    check.equal(resA.status, 200);
    check.equal(resA.headers.get('x-via-env-proxy'), 'proxy-a', '切换前应走代理 A');
    check.equal(proxyA.hits, 1);
    check.equal(proxyB.hits, 0);
    check.equal(target.directTargetHits, 0, '切换前严禁直连 target');

    store.update(hotEnv.id, { proxy: proxyB.url });
    await factory.syncSessionNetwork(hotEnv.id);
    const resB = await hotSes.fetch(`${target.url}/hop-b`);
    check.equal(resB.status, 200);
    check.equal(resB.headers.get('x-via-env-proxy'), 'proxy-b', '热切换后应走代理 B');
    check.equal(proxyA.hits, 1);
    check.equal(proxyB.hits, 1);
    check.equal(target.directTargetHits, 0, '热切换后严禁直连 target');

    // ② 407 认证代理：走真实 EnvSessionFactory + app.on('login') + 凭据脱敏 + 缺凭据拒绝
    const authEnv = store.create({
      id: 'env-auth-proxy',
      name: 'Auth Proxy Env',
      proxy: authProxy.proxyUrlWithCreds,
    });
    const redactedEnv = redactEnvironmentProxy(authEnv);
    const stripped = stripProxyCredentials(authEnv.proxy) ?? '';
    check.ok(!JSON.stringify(redactedEnv).includes(TEST_PROXY_USER), 'redactEnvironmentProxy 不得泄露明文用户名');
    check.ok(!stripped.includes(TEST_PROXY_USER), 'stripProxyCredentials 不得泄露明文用户名');
    check.ok(!stripped.includes(encodeURIComponent(TEST_PROXY_PASS)), 'stripProxyCredentials 不得泄露密码');

    const authSes = factory.sessionOf(authEnv.id);
    forceLoopbackThroughProxy(authSes);
    await factory.syncSessionNetwork(authEnv.id);
    const resolvedFromUrls = resolveProxyCredentialFromUrls(
      store.list().map((e) => e.proxy),
      '127.0.0.1',
      authProxy.port,
    );
    check.equal(resolvedFromUrls?.username, TEST_PROXY_USER, 'resolveProxyCredentialFromUrls 应命中用户名');
    check.equal(resolvedFromUrls?.password, TEST_PROXY_PASS, 'resolveProxyCredentialFromUrls 应命中解码后密码');
    const authOkRes = await fetchRequestInSession(
      authSes,
      new Request(`${target.url}/auth-factory-ok`, { method: 'GET', credentials: 'omit' }),
      () => {
        loginEvents += 1;
        return parseProxyCredentials(authEnv.proxy);
      },
    );
    check.equal(authOkRes.status, 200, '真实 EnvSessionFactory + parseProxyCredentials 应通过 407 鉴权');
    check.ok(authProxy.allowedCount >= 1);
    check.ok(loginEvents >= 1 && authProxy.deniedCount >= 1, '应发生真实 407 认证挑战与凭据注入');

    // 真实隐藏 BrowserWindow 导航验证：先清 auth cache 强制触发新鲜 407 挑战，证明 setProxy(无凭据) + app.on('login') 真实生效
    await authSes.clearAuthCache();
    const authWin = new BrowserWindow({
      show: false,
      webPreferences: { session: authSes, contextIsolation: true, sandbox: true, nodeIntegration: false },
    });
    const loginBeforeNav = loginEvents;
    const allowedBeforeNav = authProxy.allowedCount;
    try {
      await authWin.loadURL(`${target.url}/auth-nav-ok`);
      const navText = await authWin.webContents.executeJavaScript('document.body.innerText');
      check.ok(String(navText).includes('/auth-nav-ok'), '真实页面导航应通过 407 代理返回目标响应');
      check.ok(loginEvents > loginBeforeNav && authProxy.allowedCount > allowedBeforeNav, '真实导航应经 407 代理放行');
    } finally {
      if (!authWin.isDestroyed()) authWin.destroy();
    }

    // 错/缺凭据环境：严禁静默放行
    const noCredEnv = store.create({ id: 'env-auth-nocred', name: 'Auth NoCred', proxy: authProxy.url });
    const noCredSes = factory.sessionOf(noCredEnv.id);
    forceLoopbackThroughProxy(noCredSes);
    await factory.syncSessionNetwork(noCredEnv.id);
    allowLoginCreds = false;
    const authDenyRes = await fetchRequestInSession(
      noCredSes,
      new Request(`${target.url}/auth-factory-deny`, { method: 'GET', credentials: 'omit' }),
      () => undefined,
    );
    allowLoginCreds = true;
    check.equal(authDenyRes.status, 407, '缺凭据必须返回 407 拒绝');

    const allowedBeforeWrong = authProxy.allowedCount;
    let wrongRejected = false;
    try {
      const wrongCredRes = await fetchRequestInSession(
        noCredSes,
        new Request(`${target.url}/auth-factory-wrong`, { method: 'GET', credentials: 'omit' }),
        () => ({
          host: '127.0.0.1',
          port: String(authProxy?.port),
          username: TEST_PROXY_USER,
          password: 'wrong-password',
        }),
      );
      wrongRejected = wrongCredRes.status === 407;
    } catch (err) {
      wrongRejected = /ERR_TOO_MANY_RETRIES|407|auth/i.test(err instanceof Error ? err.message : String(err));
    }
    check.equal(wrongRejected, true, '错凭据必须被拒绝（407 或 ERR_TOO_MANY_RETRIES）');
    check.equal(authProxy.allowedCount, allowedBeforeWrong, '错凭据绝不得放行至目标服');
    check.equal(target.directTargetHits, 0);

    // ③ 双 CA HTTPS 信任隔离（CA-A 只放行 CA-A 签发证书，拒绝 CA-B）
    const parsedCaA = parseCa(dualCa.caA.pem);
    const parsedCaB = parseCa(dualCa.caB.pem);
    assert.ok(parsedCaA && parsedCaB, '两套 CA PEM 均应成功解析');
    assertions += 1;
    check.equal(leafSignedByCa(dualCa.caA.leafPem, parsedCaA), true);
    check.equal(leafSignedByCa(dualCa.caB.leafPem, parsedCaA), false, 'CA-A 必须拒绝 CA-B 叶子证书');
    check.equal(leafSignedByCa(dualCa.caA.leafPem, parsedCaB), false, 'CA-B 必须拒绝 CA-A 叶子证书');

    const caEnvA = store.create({ id: 'env-ca-a', name: 'CA-A Env' });
    store.update(caEnvA.id, { trustedCa: dualCa.caA.path });
    const caSesA = factory.sessionOf(caEnvA.id);
    await factory.syncSessionNetwork(caEnvA.id);
    const caAUrl = `${dualCa.caA.server.url}/ok`;
    const caBUrl = `${dualCa.caB.server.url}/deny`;
    const httpsOk = await caSesA.fetch(caAUrl);
    check.equal(httpsOk.status, 200, '信任 CA-A 的环境应成功访问 serverA');
    await assert.rejects(() => caSesA.fetch(caBUrl), /cert|ssl|failed|authority/i);
    assertions += 1;

    // ④ NetInterceptor（setRequestHeaders + delay + POST omit 带 Cookie 前置正对照 + HAR）零逃逸
    await hotSes.cookies.set({ url: target.url, name: 'auth_sid', value: 'cookie-present-check', path: '/' });
    const intEvents = [];
    const interceptor = new NetInterceptor(
      (type, msg) => intEvents.push({ type, msg }),
      undefined,
      (ses, req) => fetchRequestInSession(ses, req),
    );
    interceptor.attach(hotSes);
    const ruleHeaderName = 'x-net-rule-req';
    const ruleHeaderValue = 'via-e2e-rule';
    interceptor.addRule({
      match: { url: '*/post-echo' },
      action: { type: 'setRequestHeaders', headers: { [ruleHeaderName]: ruleHeaderValue } },
    });
    interceptor.addRule({
      match: { url: '*/delayed-int' },
      action: { type: 'delay', ms: 20 },
    });
    interceptor.startRecording();

    const hitsBeforeInt = proxyB.hits;
    const payload = JSON.stringify({ k: 'omit-body' });

    // 正对照：常规 include 请求必须携带 auth_sid Cookie 且注入 NetInterceptor 规则头
    const posRes = await hotSes.fetch(`${target.url}/post-echo`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'content-type': 'application/json', 'x-post-custom': 'pos-include' },
      body: payload,
    });
    check.equal(
      posRes.status,
      200,
      `posRes 应返回 200，实际 ${posRes.status}: ${intEvents.map((e) => e.msg).join(' | ')}`,
    );
    const posBody = /** @type {{ cookie?: string; injectedHeader?: string; body?: string }} */ (await posRes.json());
    check.ok(posBody.cookie?.includes('auth_sid=cookie-present-check'), '正对照 include 请求必须收到 auth_sid Cookie');
    check.equal(posBody.injectedHeader, 'via-e2e-rule', '正对照必须注入 NetInterceptor 规则头');
    check.equal(posBody.body, payload);

    // 关键对照：POST + credentials: 'omit' 必须严格剥离刚种下的 auth_sid Cookie（NO_COOKIE）并保留头体
    const postOmitResp = await fetchRequestInSession(
      hotSes,
      new Request(`${target.url}/post-echo`, {
        method: 'POST',
        credentials: 'omit',
        headers: { 'content-type': 'application/json', 'x-post-custom': 'e2e-hdr' },
        body: payload,
      }),
    );
    check.equal(postOmitResp.status, 200);
    const postEcho =
      /** @type {{ method?: string; cookie?: string; customHeader?: string; injectedHeader?: string; body?: string }} */ (
        await postOmitResp.json()
      );
    check.equal(postEcho.method, 'POST');
    check.equal(postEcho.cookie, 'NO_COOKIE', 'POST omit 必须严格剥离 auth_sid Cookie');
    check.equal(postEcho.customHeader, 'e2e-hdr', 'POST omit 必须保留自定义请求头');
    check.equal(postEcho.injectedHeader, '', 'fetchRequestInSession 带 bypassCustomProtocolHandlers 不应被拦截器改写');
    check.equal(postEcho.body, payload);

    const delayResp = await hotSes.fetch(`${target.url}/delayed-int`);
    check.equal(delayResp.status, 200);

    const har = await interceptor.stopRecording();
    check.ok(har.length >= 2, `HAR 应至少录制 2 条，实际 ${har.length}`);
    check.ok(proxyB.hits - hitsBeforeInt >= 3, '开启 NetInterceptor 后代理命中计数必须严格递增');
    check.equal(target.directTargetHits, 0, 'NEW-02 锁死：NetInterceptor 全程 directTargetHits 必须为 0');
    check.equal(intEvents.length, 0, `NetInterceptor 不应报异常事件: ${JSON.stringify(intEvents)}`);
    interceptor.detach();

    // ⑤ stopped / dormant 冷环境 pluginFetchInProxySession 与 fetchInSession + 黑洞死代理双通道 Fail-Closed
    const coldEnv = store.create({ id: 'env-cold', name: 'Cold Env', proxy: proxyA.url });
    const coldSes = factory.sessionOf(coldEnv.id);
    forceLoopbackThroughProxy(coldSes);
    const proxyABeforeCold = proxyA.hits;
    const ac = new AbortController();
    const coldHop = await factory.pluginFetchInProxySession(coldEnv.id, {
      url: `${target.url}/cold-plugin`,
      method: 'GET',
      headers: {},
      signal: ac.signal,
    });
    check.equal(coldHop.response.status, 200);
    const coldReader = coldHop.response.body?.getReader();
    if (coldReader) {
      while (!(await coldReader.read()).done) {
        // drain
      }
    }
    await coldHop.cleanup?.();
    const coldFetchRes = await factory.fetchInSession(coldEnv.id, `${target.url}/cold-fetch`);
    check.equal(coldFetchRes.status, 200);
    check.equal(proxyA.hits - proxyABeforeCold, 2, '冷环境两种发包均必须经代理 A 转发');
    check.equal(target.directTargetHits, 0, '冷环境严禁直连 target');

    // 切黑洞死代理：双通道均必须 Fail-Closed 报错且 directTargetHits === 0
    const blackholeCheckUrl = `${target.url}/blackhole-check`;
    store.update(coldEnv.id, { proxy: blackhole.url });
    await factory.syncSessionNetwork(coldEnv.id);
    await assert.rejects(() => factory.fetchInSession(coldEnv.id, blackholeCheckUrl));
    assertions += 1;
    await assert.rejects(() =>
      factory.pluginFetchInProxySession(coldEnv.id, {
        url: blackholeCheckUrl,
        method: 'GET',
        headers: {},
        signal: new AbortController().signal,
      }),
    );
    assertions += 1;
    check.ok(blackhole.droppedHits >= 2, `黑洞死代理双通道均应被丢弃（droppedHits=${blackhole.droppedHits}）`);
    check.equal(target.directTargetHits, 0, '黑洞死代理 Fail-Closed 严禁回退直连 target');

    emitE2eReport({
      ok: true,
      suite: 'e2e-2-proxy-interceptor-cold-env',
      assertions,
      elapsedMs: Date.now() - startedAt,
      ports,
      spawnedPids: [],
    });
  } catch (err) {
    exitCode = 1;
    console.error('[e2e-2] FAILED:', err);
    emitE2eReport({
      ok: false,
      suite: 'e2e-2-proxy-interceptor-cold-env',
      assertions,
      elapsedMs: Date.now() - startedAt,
      ports,
      spawnedPids: [],
      error: err instanceof Error ? err.message : String(err),
    });
  } finally {
    if (loginHandler) app.removeListener('login', loginHandler);
    try {
      closeDatabases();
    } catch (err) {
      console.warn('[e2e-2] db close err:', err);
    }
    await Promise.allSettled([
      target?.close(),
      proxyA?.close(),
      proxyB?.close(),
      authProxy?.close(),
      blackhole?.close(),
      dualCa?.close(),
    ]);
    rmSync(baseTmp, { recursive: true, force: true });
    clearWatchdog();
    app.exit(exitCode);
  }
}

app
  .whenReady()
  .then(run)
  .catch((err) => {
    console.error('[e2e-2] UNCAUGHT:', err);
    clearWatchdog();
    app.exit(1);
  });
