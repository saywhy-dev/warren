/**
 * PW2 §6.2 #4 & #5 真实 Electron 45 运行时会话网络探针（固化回归脚本）。
 *
 * 使用方法：
 *   perl -e 'alarm 45; exec @ARGV' ./node_modules/.bin/electron scripts/verify/pw2-electron-net-probe.mjs
 *
 * 验证项：
 * 1. `ses.fetch(..., { redirect: 'manual' })` 实测抛 `Redirect was cancelled`；
 * 2. 改用 `net.request({ session: ses, credentials: 'omit', useSessionCookies: false, cache: 'no-store', redirect: 'manual', bypassCustomProtocolHandlers: true })`：
 *    - 302 重定向返回真实 302 + Location；
 *    - `HttpOnly` Cookie 双向零泄露、零污染 `ses.cookies`；
 *    - 认证代理无凭据触发 `login` 并返回 407，有凭据返回 200；
 *    - 开启 `ses.protocol.handle` 网络规则 + 环境代理时，流量严格走环境代理出口（`proxyHitsDelta === 1, interceptorHitsDelta === 0`）；
 * 3. 记录并验证独立发现：`src/main/net/interceptor.ts` 内部调用全局 `net.fetch` 时会漂移至 `defaultSession`（供基线风险记录）。
 */
import assert from 'node:assert/strict';
import { app, net, session } from 'electron';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { EnvSessionFactory } from '../../src/main/env/session-factory.ts';
import { Store } from '../../src/main/store.ts';

const watchdog = setTimeout(() => {
  console.error('PW2_ELECTRON_NET_PROBE_TIMEOUT');
  try {
    app.exit(1);
  } catch (err) {
    console.warn('PW2_ELECTRON_NET_PROBE_EXIT_ERR:', err);
  }
  process.exit(1);
}, 30_000);
watchdog.unref();

function startServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        throw new Error('server.address() missing TCP port');
      }
      resolve({ server, port: addr.port, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function sendViaNetRequest(ses, url, opts = {}) {
  return new Promise((resolve, reject) => {
    let loginFired = false;
    let settled = false;
    const req = net.request({
      session: ses,
      url,
      method: opts.method ?? 'GET',
      credentials: 'omit',
      useSessionCookies: false,
      cache: 'no-store',
      redirect: 'manual',
      bypassCustomProtocolHandlers: true,
    });
    req.on('login', (_authInfo, callback) => {
      loginFired = true;
      if (opts.proxyCreds) callback(opts.proxyCreds.user, opts.proxyCreds.pass);
      else callback();
    });
    req.on('redirect', (statusCode, _method, redirectUrl, responseHeaders) => {
      if (settled) return;
      settled = true;
      req.abort();
      resolve({
        status: statusCode,
        isRedirect: true,
        location: redirectUrl,
        headers: responseHeaders,
        body: '',
        loginFired,
      });
    });
    req.on('response', (res) => {
      if (settled) return;
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        if (settled) return;
        settled = true;
        resolve({
          status: res.statusCode,
          isRedirect: false,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
          loginFired,
        });
      });
      res.on('error', reject);
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
    req.end();
  });
}

app.whenReady().then(async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'warren-pw2-e45-'));
  let targetSrv;
  let proxySrv;
  let authProxySrv;
  let exitCode = 0;
  try {
    targetSrv = await startServer((req, res) => {
      if (req.url === '/redirect') {
        res.writeHead(302, { Location: `${targetSrv.url}/final`, 'Set-Cookie': 'leak=1; HttpOnly' });
        res.end('redir');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Set-Cookie': 'fromServer=secret; HttpOnly' });
      res.end(`ok:${req.headers.cookie ?? 'NO_COOKIE'}`);
    });

    let proxyHits = 0;
    proxySrv = await startServer((req, res) => {
      proxyHits += 1;
      const u = new URL(req.url);
      const fwd = http.request(
        { host: u.hostname, port: u.port, path: u.pathname + u.search, method: req.method, headers: req.headers },
        (upRes) => {
          res.writeHead(upRes.statusCode ?? 200, { ...upRes.headers, 'x-via-env-proxy': 'yes' });
          upRes.pipe(res);
        },
      );
      fwd.on('error', (e) => {
        res.writeHead(502);
        res.end(String(e));
      });
      req.pipe(fwd);
    });

    let authProxyHits = 0;
    authProxySrv = await startServer((req, res) => {
      authProxyHits += 1;
      if (!req.headers['proxy-authorization']) {
        res.writeHead(407, { 'Proxy-Authenticate': 'Basic realm="test"' });
        res.end('auth required');
        return;
      }
      res.writeHead(200, { 'x-via-auth-proxy': 'yes' });
      res.end(`authed:${req.headers.cookie ?? 'NO_COOKIE'}`);
    });

    const ses = session.fromPath(path.join(tmpDir, 'ses-proxy'));
    await ses.setProxy({ proxyRules: `http://127.0.0.1:${proxySrv.port}`, proxyBypassRules: '<-loopback>' });
    await ses.cookies.set({
      url: targetSrv.url,
      name: 'session_secret',
      value: 'TOPSECRET_HTTPONLY',
      httpOnly: true,
    });

    // ① 实证 ses.fetch({ redirect: 'manual' }) 抛错（解释为何切到 net.request）
    let sesFetchRedirectError = '';
    try {
      await ses.fetch(`${targetSrv.url}/redirect`, {
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'manual',
        bypassCustomProtocolHandlers: true,
      });
    } catch (err) {
      sesFetchRedirectError = err instanceof Error ? err.message : String(err);
    }
    assert.match(sesFetchRedirectError, /Redirect was cancelled/i);

    // ② net.request 手动重定向返回真实 302 + Location
    const redir = await sendViaNetRequest(ses, `${targetSrv.url}/redirect`);
    assert.equal(redir.isRedirect, true);
    assert.equal(redir.status, 302);
    assert.equal(redir.location, `${targetSrv.url}/final`);

    // ③ HttpOnly Cookie 双向零泄露与零污染
    const echo = await sendViaNetRequest(ses, `${targetSrv.url}/echo`);
    assert.equal(echo.status, 200);
    assert.equal(echo.body, 'ok:NO_COOKIE');
    const cookiesAfter = await ses.cookies.get({ url: targetSrv.url });
    assert.deepEqual(
      cookiesAfter.map((c) => `${c.name}=${c.value}`),
      ['session_secret=TOPSECRET_HTTPONLY'],
    );

    // ④ 开启 interceptor (ses.protocol.handle) + 代理时，bypassCustomProtocolHandlers 严格走环境代理
    let interceptorHits = 0;
    ses.protocol.handle('http', async (req) => {
      interceptorHits += 1;
      return net.fetch(req, { bypassCustomProtocolHandlers: true });
    });
    const proxyBeforePlugin = proxyHits;
    const pluginThroughInterceptor = await sendViaNetRequest(ses, `${targetSrv.url}/plugin-check`);
    assert.equal(pluginThroughInterceptor.status, 200);
    assert.equal(proxyHits - proxyBeforePlugin, 1, '插件流量必须严格走环境代理出口');
    assert.equal(interceptorHits, 0, '插件流量不得被 interceptor.ts 劫持');
    assert.equal(pluginThroughInterceptor.headers['x-via-env-proxy'], 'yes');

    // 记录独立发现：interceptor.ts 内调全局 net.fetch 时页面流量会漂移至 defaultSession
    const proxyBeforePage = proxyHits;
    await ses.fetch(`${targetSrv.url}/page-check`, { credentials: 'omit' });
    const pageProxyHitsDelta = proxyHits - proxyBeforePage;
    ses.protocol.unhandle('http');

    // ⑤ 认证代理：缺凭据触发 login 并拒返 407；带凭据返回 200 且零 Cookie 泄露
    const sesAuth = session.fromPath(path.join(tmpDir, 'ses-auth'));
    await sesAuth.setProxy({ proxyRules: `http://127.0.0.1:${authProxySrv.port}`, proxyBypassRules: '<-loopback>' });
    const auth407 = await sendViaNetRequest(sesAuth, `${targetSrv.url}/auth-deny`);
    assert.equal(auth407.loginFired, true);
    assert.equal(auth407.status, 407);
    const auth200 = await sendViaNetRequest(sesAuth, `${targetSrv.url}/auth-ok`, {
      proxyCreds: { user: 'u', pass: 'p' },
    });
    assert.equal(auth200.loginFired, true);
    assert.equal(auth200.status, 200);
    assert.equal(auth200.body, 'authed:NO_COOKIE');

    // ⑥ 真实 EnvSessionFactory.pluginFetchInProxySession：离线（stopped）冷环境绝不在裸 Session 上直连
    const storeDir = path.join(tmpDir, 'offline-store');
    fs.mkdirSync(storeDir, { recursive: true });
    const store = new Store(storeDir);
    await store.load();
    const createdEnv = store.create({
      id: 'env-offline-proxy',
      name: 'offline-proxy-env',
      proxy: `http://127.0.0.1:${proxySrv.port}`,
    });
    const factory = new EnvSessionFactory({
      store,
      onChange: () => {},
    });
    // Chromium 默认绕过回环代理，测试中为底层 session 追加 <-loopback> 观察真实 proxyHits（验证 syncSessionNetwork 先行生效）
    const coldSes = factory.sessionOf(createdEnv.id);
    let setProxyOrder = [];
    const origSetProxy = coldSes.setProxy.bind(coldSes);
    coldSes.setProxy = async (cfg) => {
      setProxyOrder.push(cfg.proxyRules ?? cfg.mode ?? '');
      if (cfg.proxyRules) {
        return origSetProxy({ ...cfg, proxyBypassRules: '<-loopback>' });
      }
      return origSetProxy(cfg);
    };
    const proxyBeforeOffline = proxyHits;
    const acOffline = new AbortController();
    const offlineHop = await factory.pluginFetchInProxySession(createdEnv.id, {
      url: `${targetSrv.url}/offline-check`,
      method: 'GET',
      headers: {},
      signal: acOffline.signal,
    });
    assert.equal(setProxyOrder.length, 1, '离线环境首次发包前必须先同步 setProxy');
    assert.equal(setProxyOrder[0], `http://127.0.0.1:${proxySrv.port}`);
    assert.equal(offlineHop.response.status, 200);
    assert.equal(proxyHits - proxyBeforeOffline, 1, '离线环境代理流量必须走代理出口，严禁直连旁路');
    assert.equal(offlineHop.response.headers['content-encoding'], undefined);
    assert.equal(offlineHop.response.headers['content-length'], undefined);
    assert.ok(offlineHop.response.body);
    const offlineReader = offlineHop.response.body.getReader();
    while (!(await offlineReader.read()).done) {
      // drain
    }
    await offlineHop.cleanup?.();

    // ⑦ 真实 EnvSessionFactory.pluginFetchInProxySession：响应头到达后 cancel / abort 仅触发 res:close，流不得挂死
    const slowSrv = await startServer((req, res) => {
      // 加 nosniff 与 4KB 首块避免 Chromium 对小体积 text/plain 做 MIME sniffing 延迟触发 response 事件
      res.writeHead(200, { 'Content-Type': 'text/plain', 'X-Content-Type-Options': 'nosniff', 'X-Slow': '1' });
      res.flushHeaders();
      res.write('chunk-1-' + 'x'.repeat(4096));
      const iv = setInterval(() => {
        if (!res.writableEnded) res.write('more');
      }, 200);
      req.on('close', () => clearInterval(iv));
    });
    try {
      const slowAc = new AbortController();
      const slowHop = await factory.pluginFetchInProxySession(createdEnv.id, {
        url: `${slowSrv.url}/slow`,
        method: 'GET',
        headers: {},
        signal: slowAc.signal,
      });
      assert.equal(slowHop.response.status, 200);
      assert.ok(slowHop.response.body);
      const slowReader = slowHop.response.body.getReader();
      const firstChunk = await slowReader.read();
      assert.equal(firstChunk.done, false);
      const abortStart = Date.now();
      slowAc.abort(new Error('TEST_STREAM_ABORT'));
      let readRejected = false;
      try {
        while (true) {
          const next = await Promise.race([
            slowReader.read(),
            new Promise((_, rej) => setTimeout(() => rej(new Error('READ_HANG_TIMEOUT')), 2000)),
          ]);
          if (next.done) break;
        }
      } catch (err) {
        assert.notEqual(err instanceof Error ? err.message : String(err), 'READ_HANG_TIMEOUT');
        readRejected = true;
      }
      await slowHop.cleanup?.();
      assert.equal(readRejected, true, 'abort 响应流后必须在 2s 内终止并拒绝，严禁 res:close 永久挂死');
      assert.ok(Date.now() - abortStart < 2000);
    } finally {
      slowSrv.server.close();
      store.database.close();
    }

    process.stdout.write(
      JSON.stringify({
        ok: true,
        electronVersion: process.versions.electron,
        nodeVersion: process.versions.node,
        sesFetchRedirectError,
        netRequestRedirect: { status: redir.status, location: redir.location },
        cookieIsolation: { sent: echo.body, storeCount: cookiesAfter.length },
        interceptorBypass: { proxyHitsDelta: proxyHits - proxyBeforePlugin, interceptorHits: 0 },
        interceptorPageTrafficObservedProxyHitsDelta: pageProxyHitsDelta,
        authProxy: { deniedStatus: auth407.status, allowedStatus: auth200.status, authProxyHits },
        offlineColdEnvSync: {
          setProxyCalls: setProxyOrder.length,
          proxyHitsDelta: proxyHits - proxyBeforeOffline,
        },
        resCloseAbortNoHang: true,
      }) + '\n',
    );
  } catch (err) {
    exitCode = 1;
    console.error('PW2_ELECTRON_NET_PROBE_FAILED:', err);
  } finally {
    clearTimeout(watchdog);
    targetSrv?.server?.close();
    proxySrv?.server?.close();
    authProxySrv?.server?.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    app.exit(exitCode);
  }
});
