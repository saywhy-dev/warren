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
 * 3. 验证真 `NetInterceptor` 绑定目标 `Session`（零 `defaultSession` 漂移、`directTargetHits === 0`）、
 *    `fetchRequestInSession` 的 `POST + credentials: 'omit'` / `redirect: 'manual'`、以及冷环境 `fetchInSession` / `openOffscreenReaderPage` 同步屏障。
 */
import assert from 'node:assert/strict';
import { app, net, session } from 'electron';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { EnvSessionFactory } from '../../src/main/env/session-factory.ts';
import { fetchRequestInSession } from '../../src/main/env/session-net-fetch.ts';
import { NetInterceptor } from '../../src/main/net/interceptor.ts';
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

// ⑥c 中途会创建并销毁离屏 BrowserWindow；阻止 Electron 默认 window-all-closed 自动退出，确保探针完整跑完并打印结果
app.on('window-all-closed', () => {});

app.whenReady().then(async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'warren-pw2-e45-'));
  let targetSrv;
  let proxySrv;
  let authProxySrv;
  let exitCode = 0;
  try {
    let directTargetHits = 0;
    targetSrv = await startServer(async (req, res) => {
      if (req.headers['x-from-env-proxy'] !== '1') {
        directTargetHits += 1;
      }
      if (req.url === '/redirect') {
        res.writeHead(302, { Location: `${targetSrv.url}/final`, 'Set-Cookie': 'leak=1; HttpOnly' });
        res.end('redir');
        return;
      }
      if (req.url === '/post-echo') {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            method: req.method,
            cookie: req.headers.cookie ?? 'NO_COOKIE',
            customHeader: req.headers['x-post-custom'] ?? '',
            injectedHeader: req.headers['x-net-rule-req'] ?? '',
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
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
        {
          host: u.hostname,
          port: u.port,
          path: u.pathname + u.search,
          method: req.method,
          headers: { ...req.headers, 'x-from-env-proxy': '1' },
        },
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

    // ④ 开启真 NetInterceptor（含 setRequestHeaders / setResponseHeaders / delay / HAR 录制）+ 代理，断言零逃逸
    const netEvents = [];
    const realInterceptor = new NetInterceptor(
      (type, msg) => netEvents.push({ type, msg }),
      undefined,
      (targetSes, req) => fetchRequestInSession(targetSes, req),
    );
    realInterceptor.attach(ses);
    const rReq = realInterceptor.addRule({
      match: { url: '*/post-echo' },
      action: { type: 'setRequestHeaders', headers: { 'x-net-rule-req': 'via-interceptor' } },
    });
    const rRes = realInterceptor.addRule({
      match: { url: '*/page-check-res' },
      action: { type: 'setResponseHeaders', headers: { 'x-net-rule-res': 'added' } },
    });
    const rDelay = realInterceptor.addRule({
      match: { url: '*/page-check-delay' },
      action: { type: 'delay', ms: 15 },
    });
    realInterceptor.startRecording();

    // 4a. 插件流量携带 bypassCustomProtocolHandlers 严格走代理
    const proxyBeforePlugin = proxyHits;
    const directBeforePlugin = directTargetHits;
    const pluginThroughInterceptor = await sendViaNetRequest(ses, `${targetSrv.url}/plugin-check`);
    assert.equal(pluginThroughInterceptor.status, 200);
    assert.equal(proxyHits - proxyBeforePlugin, 1, '插件流量必须严格走环境代理出口');
    assert.equal(directTargetHits - directBeforePlugin, 0, '插件流量严禁直连 target');
    assert.equal(pluginThroughInterceptor.headers['x-via-env-proxy'], 'yes');

    // 4b. 常规页面请求 (credentials: include) 经过 NetInterceptor 仍走环境代理并携带 Cookie
    const proxyBeforePage = proxyHits;
    const directBeforePage = directTargetHits;
    const pageIncludeRes = await ses.fetch(`${targetSrv.url}/page-check`, { credentials: 'include' });
    assert.equal(pageIncludeRes.status, 200);
    assert.equal(await pageIncludeRes.text(), 'ok:session_secret=TOPSECRET_HTTPONLY');
    const pageProxyHitsDelta = proxyHits - proxyBeforePage;
    assert.equal(pageProxyHitsDelta, 1, '开启 NetInterceptor 后页面流量必须仍走环境代理');
    assert.equal(directTargetHits - directBeforePage, 0, '开启 NetInterceptor 后严禁直连 target');

    // 4c. setResponseHeaders / delay 分支
    const resHdrResp = await ses.fetch(`${targetSrv.url}/page-check-res`, { credentials: 'include' });
    assert.equal(resHdrResp.headers.get('x-net-rule-res'), 'added');
    assert.equal(resHdrResp.headers.get('x-via-env-proxy'), 'yes');
    const delayResp = await ses.fetch(`${targetSrv.url}/page-check-delay`, { credentials: 'include' });
    assert.equal(delayResp.status, 200);
    assert.equal(delayResp.headers.get('x-via-env-proxy'), 'yes');

    // 4d. POST + credentials: 'omit'（通过 fetchRequestInSession 实证：Electron 45 protocol.handle 会把
    // ses.fetch 的 credentials 拍平为 same-origin、redirect 拍平为 follow，故直接检验 fetchRequestInSession 分支）
    const proxyBeforePostOmit = proxyHits;
    const directBeforePostOmit = directTargetHits;
    const postPayload = JSON.stringify({ msg: 'hello-post-omit' });
    const postOmitResp = await fetchRequestInSession(
      ses,
      new Request(`${targetSrv.url}/post-echo`, {
        method: 'POST',
        credentials: 'omit',
        headers: {
          'content-type': 'application/json',
          'x-post-custom': 'keep-me',
          'x-net-rule-req': 'via-interceptor',
        },
        body: postPayload,
      }),
    );
    assert.equal(postOmitResp.status, 200);
    assert.equal(postOmitResp.headers.get('x-via-env-proxy'), 'yes');
    assert.equal(proxyHits - proxyBeforePostOmit, 1, 'POST omit 请求必须严格走环境代理');
    assert.equal(directTargetHits - directBeforePostOmit, 0, 'POST omit 请求严禁直连 target');
    const postEcho =
      /** @type {{ method: string; cookie: string; customHeader: string; injectedHeader: string; body: string }} */ (
        await postOmitResp.json()
      );
    assert.equal(postEcho.method, 'POST');
    assert.equal(postEcho.cookie, 'NO_COOKIE');
    assert.equal(postEcho.customHeader, 'keep-me');
    assert.equal(postEcho.injectedHeader, 'via-interceptor');
    assert.equal(postEcho.body, postPayload);

    // 4e. redirect: 'manual' 通过 fetchRequestInSession 正常返回 302 + Location 且严守代理出口
    const proxyBeforeManual = proxyHits;
    const directBeforeManual = directTargetHits;
    const manualRedirResp = await fetchRequestInSession(
      ses,
      new Request(`${targetSrv.url}/redirect`, {
        credentials: 'omit',
        redirect: 'manual',
      }),
    );
    assert.equal(manualRedirResp.status, 302);
    assert.equal(manualRedirResp.headers.get('location'), `${targetSrv.url}/final`);
    assert.equal(proxyHits - proxyBeforeManual, 1, 'redirect manual 请求必须严格走环境代理');
    assert.equal(directTargetHits - directBeforeManual, 0, 'redirect manual 请求严禁直连 target');

    // 4f. 经过真 NetInterceptor 的 setRequestHeaders POST（验证规则改头 + 完整请求体走环境代理）
    const proxyBeforeIntPost = proxyHits;
    const directBeforeIntPost = directTargetHits;
    const intPostResp = await ses.fetch(`${targetSrv.url}/post-echo`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'content-type': 'application/json', 'x-post-custom': 'through-rule' },
      body: postPayload,
    });
    assert.equal(intPostResp.status, 200);
    assert.equal(proxyHits - proxyBeforeIntPost, 1, 'NetInterceptor POST 必须走环境代理');
    assert.equal(directTargetHits - directBeforeIntPost, 0, 'NetInterceptor POST 严禁直连 target');
    const intPostEcho =
      /** @type {{ method: string; cookie: string; customHeader: string; injectedHeader: string; body: string }} */ (
        await intPostResp.json()
      );
    assert.equal(intPostEcho.method, 'POST');
    assert.equal(intPostEcho.customHeader, 'through-rule');
    assert.equal(intPostEcho.injectedHeader, 'via-interceptor');
    assert.equal(intPostEcho.body, postPayload);

    const harEntries = await realInterceptor.stopRecording();
    assert.ok(harEntries.length >= 3, `HAR 应至少录制 3 条文本响应，实际 ${harEntries.length}`);
    realInterceptor.removeRule(rReq.id);
    realInterceptor.removeRule(rRes.id);
    realInterceptor.removeRule(rDelay.id);
    realInterceptor.detach();
    assert.equal(netEvents.length, 0, `NetInterceptor 不应出现异常事件: ${JSON.stringify(netEvents)}`);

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

    // ⑥b 冷环境 fetchInSession 同步屏障：新建未 start 的冷环境调 fetchInSession 亦必须先 setProxy 且零直连
    const coldFetchEnv = store.create({
      id: 'env-cold-fetch',
      name: 'cold-fetch-env',
      proxy: `http://127.0.0.1:${proxySrv.port}`,
    });
    const coldFetchSes = factory.sessionOf(coldFetchEnv.id);
    const coldFetchSetProxyCalls = [];
    const origColdFetchSetProxy = coldFetchSes.setProxy.bind(coldFetchSes);
    coldFetchSes.setProxy = async (cfg) => {
      coldFetchSetProxyCalls.push(cfg.proxyRules ?? cfg.mode ?? '');
      if (cfg.proxyRules) return origColdFetchSetProxy({ ...cfg, proxyBypassRules: '<-loopback>' });
      return origColdFetchSetProxy(cfg);
    };
    const proxyBeforeColdFetch = proxyHits;
    const directBeforeColdFetch = directTargetHits;
    const coldFetchRes = await factory.fetchInSession(coldFetchEnv.id, `${targetSrv.url}/cold-fetch-check`);
    assert.equal(coldFetchSetProxyCalls.length, 1, '冷环境 fetchInSession 前必须先同步 setProxy');
    assert.equal(coldFetchRes.status, 200);
    assert.equal(proxyHits - proxyBeforeColdFetch, 1, '冷环境 fetchInSession 必须走环境代理');
    assert.equal(directTargetHits - directBeforeColdFetch, 0, '冷环境 fetchInSession 严禁直连 target');

    // ⑥c 冷环境 openOffscreenReaderPage 同步屏障：新建未 start 的冷环境调离屏读页也必须先 setProxy 且零直连
    const coldReaderEnv = store.create({
      id: 'env-cold-reader',
      name: 'cold-reader-env',
      proxy: `http://127.0.0.1:${proxySrv.port}`,
    });
    const coldReaderSes = factory.sessionOf(coldReaderEnv.id);
    const coldReaderSetProxyCalls = [];
    const origColdReaderSetProxy = coldReaderSes.setProxy.bind(coldReaderSes);
    coldReaderSes.setProxy = async (cfg) => {
      coldReaderSetProxyCalls.push(cfg.proxyRules ?? cfg.mode ?? '');
      if (cfg.proxyRules) return origColdReaderSetProxy({ ...cfg, proxyBypassRules: '<-loopback>' });
      return origColdReaderSetProxy(cfg);
    };
    const proxyBeforeColdReader = proxyHits;
    const directBeforeColdReader = directTargetHits;
    const readerHandle = await factory.openOffscreenReaderPage(coldReaderEnv.id);
    try {
      await readerHandle.load(`${targetSrv.url}/cold-reader-check`, 8000);
    } finally {
      readerHandle.close();
    }
    assert.equal(coldReaderSetProxyCalls.length, 1, '冷环境 openOffscreenReaderPage 前必须先同步 setProxy');
    assert.equal(proxyHits - proxyBeforeColdReader, 1, '冷环境离屏读页必须走环境代理');
    assert.equal(directTargetHits - directBeforeColdReader, 0, '冷环境离屏读页严禁直连 target');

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
        interceptorBypass: { proxyHitsDelta: proxyHits - proxyBeforePlugin, directTargetHits: directTargetHits },
        interceptorPageTrafficObservedProxyHitsDelta: pageProxyHitsDelta,
        interceptorPostOmit: { method: postEcho.method, cookie: postEcho.cookie, customHeader: postEcho.customHeader },
        authProxy: { deniedStatus: auth407.status, allowedStatus: auth200.status, authProxyHits },
        offlineColdEnvSync: {
          setProxyCalls: setProxyOrder.length,
          proxyHitsDelta: proxyHits - proxyBeforeOffline,
          coldFetchSetProxyCalls: coldFetchSetProxyCalls.length,
          coldFetchProxyHitsDelta: proxyHits - proxyBeforeColdFetch,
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
