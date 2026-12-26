import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { BrowserWindow, Session } from 'electron';
import { EnvSessionFactory } from '../src/main/env/session-factory.ts';
import {
  executeNetRequestStreamWith,
  type NetClientRequestLike,
  type NetRequestFactory,
} from '../src/main/env/session-net-fetch-core.ts';
import { Store } from '../src/main/store.ts';
import { X509Certificate } from 'node:crypto';

const FIXTURES_DIR = path.resolve(import.meta.dirname, 'fixtures');
const LEAF_PEM = readFileSync(path.join(FIXTURES_DIR, 'leaf.pem'), 'utf8');
const CA_PEM_PATH = path.join(FIXTURES_DIR, 'ca.pem');
const OTHER_CA_PEM_PATH = path.join(FIXTURES_DIR, 'other-ca.pem');

interface FakeSessionRecord {
  proxyCalls: Array<Record<string, unknown>>;
  verifyProc: ((request: { certificate: { data: string } }, callback: (code: number) => void) => void) | null;
  protocolHandlers: Map<string, (req: Request) => Promise<Response>>;
  closeAllConnectionsCalls: number;
  clearCacheCalls: number;
  clearStorageCalls: number;
  fetchCalls: Array<{ url: string; method: string; credentials?: string }>;
  session: Session;
}

function createFakeSession(opts: {
  failSetProxyWhen?: (cfg: Record<string, unknown>) => Error | undefined;
  fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>;
}): FakeSessionRecord {
  const proxyCalls: Array<Record<string, unknown>> = [];
  const protocolHandlers = new Map<string, (req: Request) => Promise<Response>>();
  const fetchCalls: Array<{ url: string; method: string; credentials?: string }> = [];
  const rec: FakeSessionRecord = {
    proxyCalls,
    verifyProc: null,
    protocolHandlers,
    closeAllConnectionsCalls: 0,
    clearCacheCalls: 0,
    clearStorageCalls: 0,
    fetchCalls,
    session: {} as Session,
  };
  const emitter = new EventEmitter();
  const ses = {
    on: emitter.on.bind(emitter),
    off: emitter.off.bind(emitter),
    once: emitter.once.bind(emitter),
    removeListener: emitter.removeListener.bind(emitter),
    getUserAgent: () => 'Mozilla/5.0 Electron/45.5.0 Chrome/134.0.0.0 Safari/537.36',
    setUserAgent: () => undefined,
    setPermissionRequestHandler: () => undefined,
    protocol: {
      handle(scheme: string, handler: (req: Request) => Promise<Response>) {
        protocolHandlers.set(scheme, handler);
      },
      unhandle(scheme: string) {
        protocolHandlers.delete(scheme);
      },
    },
    async setProxy(cfg: Record<string, unknown>) {
      proxyCalls.push(cfg);
      const err = opts.failSetProxyWhen?.(cfg);
      if (err) throw err;
    },
    setCertificateVerifyProc(
      proc: ((request: { certificate: { data: string } }, callback: (code: number) => void) => void) | null,
    ) {
      rec.verifyProc = proc;
    },
    async closeAllConnections() {
      rec.closeAllConnectionsCalls += 1;
    },
    async clearCache() {
      rec.clearCacheCalls += 1;
    },
    async clearStorageData() {
      rec.clearStorageCalls += 1;
    },
    async loadExtension() {
      return undefined;
    },
    async fetch(url: string, init?: RequestInit) {
      fetchCalls.push({ url, method: init?.method ?? 'GET', credentials: init?.credentials });
      if (opts.fetchImpl) return opts.fetchImpl(url, init);
      return globalThis.fetch(url, init);
    },
    cookies: {
      get: async () => [],
      set: async () => undefined,
      remove: async () => undefined,
    },
  };
  rec.session = ses as unknown as Session;
  return rec;
}

function startTargetAndProxyServers(): Promise<{
  targetUrl: string;
  proxyUrl: string;
  proxyHits: () => number;
  receivedBodies: Array<{ method: string; url: string; body: string; cookie: string | undefined }>;
  close: () => Promise<void>;
}> {
  const receivedBodies: Array<{ method: string; url: string; body: string; cookie: string | undefined }> = [];
  let proxyHitCount = 0;

  const target = http.createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      receivedBodies.push({
        method: req.method ?? 'GET',
        url: req.url ?? '/',
        body: Buffer.concat(chunks).toString('utf8'),
        cookie: req.headers.cookie,
      });
      res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'secret=[REDACTED]' });
      res.end(JSON.stringify({ ok: true, echoed: Buffer.concat(chunks).toString('utf8') }));
    })();
  });

  const proxy = http.createServer((req, res) => {
    proxyHitCount += 1;
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const upstream = await globalThis.fetch(req.url ?? '', {
        method: req.method ?? 'GET',
        headers: {
          'content-type': String(req.headers['content-type'] ?? 'application/json'),
        },
        body: req.method === 'GET' || req.method === 'HEAD' ? undefined : Buffer.concat(chunks).toString('utf8'),
      });
      const text = await upstream.text();
      res.writeHead(upstream.status, {
        'content-type': upstream.headers.get('content-type') ?? 'application/json',
        'set-cookie': 'proxy-leak=[REDACTED]',
      });
      res.end(text);
    })();
  });

  return new Promise((resolve) => {
    target.listen(0, '127.0.0.1', () => {
      const tAddr = target.address();
      if (!tAddr || typeof tAddr === 'string') throw new Error('target listen failed');
      proxy.listen(0, '127.0.0.1', () => {
        const pAddr = proxy.address();
        if (!pAddr || typeof pAddr === 'string') throw new Error('proxy listen failed');
        resolve({
          targetUrl: `http://127.0.0.1:${tAddr.port}`,
          proxyUrl: `http://127.0.0.1:${pAddr.port}`,
          proxyHits: () => proxyHitCount,
          receivedBodies,
          close: () =>
            new Promise<void>((done) => {
              target.closeAllConnections?.();
              proxy.closeAllConnections?.();
              target.close(() => proxy.close(() => done()));
            }),
        });
      });
    });
  });
}

function makeFakeOffscreenWindow(opts: { loadFail?: Error } = {}) {
  const emitter = new EventEmitter();
  let destroyed = false;
  let currentUrl = '';
  const wc = Object.assign(new EventEmitter(), {
    stopPainting: () => undefined,
    getURL: () => currentUrl,
    getTitle: () => 'Offscreen Title',
    executeJavaScript: async (expr: string) => ({ ran: expr.slice(0, 40) }),
    isDestroyed: () => destroyed,
  });
  const win = {
    webContents: wc,
    isDestroyed: () => destroyed,
    destroy: () => {
      destroyed = true;
      emitter.emit('closed');
    },
    async loadURL(url: string) {
      if (opts.loadFail) {
        wc.emit('did-fail-load', {}, -105, opts.loadFail.message, url, true);
        throw opts.loadFail;
      }
      currentUrl = url;
      queueMicrotask(() => wc.emit('did-finish-load'));
    },
  };
  return { win: win as unknown as BrowserWindow, isDestroyed: () => destroyed };
}

void test('EnvSessionFactory: 冷环境 ensureNetworkSynced、fetchInSession 与 openOffscreenReaderPage 全链路', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'warren-sf-'));
  const srv = await startTargetAndProxyServers();
  const store = new Store(tmpDir);
  await store.load();
  try {
    store.create({ id: 'env-a', name: 'Env A', proxy: srv.proxyUrl });
    const fakeSes = createFakeSession({});
    let offscreenDestroyed: (() => boolean) | undefined;
    const factory = new EnvSessionFactory({
      store,
      onChange: () => undefined,
      sessionFromPath: () => fakeSes.session,
      fetchRequest: async (ses, req) =>
        ses.fetch(req.url, {
          method: req.method,
          headers: Object.fromEntries(req.headers.entries()),
          credentials: req.credentials,
        }),
      createOffscreenWindow: () => {
        const handle = makeFakeOffscreenWindow();
        offscreenDestroyed = handle.isDestroyed;
        return handle.win;
      },
    });

    assert.equal(factory.isNetworkSynced('env-a'), false);
    const resp = await factory.fetchInSession('env-a', `${srv.targetUrl}/hello`, { method: 'GET' });
    assert.equal(resp.ok, true);
    assert.equal(resp.status, 200);
    assert.equal(factory.isNetworkSynced('env-a'), true);
    assert.equal(fakeSes.proxyCalls.length, 1);
    assert.deepEqual(fakeSes.proxyCalls[0], { proxyRules: srv.proxyUrl });
    assert.equal(fakeSes.fetchCalls[0]?.credentials, 'include');

    // 内置 warren://newtab 和 warren://demo 协议注册在 env session 上
    const warrenHandler = fakeSes.protocolHandlers.get('warren');
    assert.ok(warrenHandler);
    const ntRes = await warrenHandler(new Request('warren://newtab/?env=env-a'));
    assert.equal(ntRes.status, 200);
    assert.match(await ntRes.text(), /Env A/);
    const demoRes = await warrenHandler(new Request('warren://demo?role=agent&done=1'));
    assert.equal(demoRes.status, 200);
    const nfRes = await warrenHandler(new Request('warren://unknown'));
    assert.equal(nfRes.status, 404);

    const reader = await factory.openOffscreenReaderPage('env-a');
    await reader.load(`${srv.targetUrl}/page`, 2_000);
    assert.equal(reader.client.currentUrl(), `${srv.targetUrl}/page`);
    assert.equal(await reader.client.title(), 'Offscreen Title');
    const evRes = (await reader.client.evaluate('(x) => x', { ok: 1 })) as { ran: string };
    assert.match(evRes.ran, /x/);
    await reader.close();
    assert.equal(offscreenDestroyed?.(), true);

    assert.equal(await factory.clearCache('env-a'), true);
    assert.equal(fakeSes.clearCacheCalls, 1);
    await factory.clearStorageData('env-a');
    assert.equal(fakeSes.clearStorageCalls, 1);
    factory.dispose();
  } finally {
    await srv.close();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

void test('EnvSessionFactory: applyTrustedCa 使用真实 X509 证书放行匹配 CA、拒绝 other-ca 与损坏 PEM 回退默认', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'warren-sf-ca-'));
  const store = new Store(tmpDir);
  await store.load();
  try {
    store.create({ id: 'ca-env', name: 'CA Env' });
    const fakeSes = createFakeSession({});
    const factory = new EnvSessionFactory({
      store,
      onChange: () => undefined,
      sessionFromPath: () => fakeSes.session,
    });
    const ses = factory.sessionOf('ca-env');
    const leafCert = new X509Certificate(LEAF_PEM);
    assert.ok(leafCert.subject);

    const callVerify = (): number => {
      assert.ok(fakeSes.verifyProc, '应已安装证书校验钩子');
      let result = -999;
      fakeSes.verifyProc({ certificate: { data: LEAF_PEM } }, (code) => {
        result = code;
      });
      return result;
    };

    const ca = factory.applyTrustedCa('ca-env', ses, CA_PEM_PATH);
    assert.ok(ca);
    assert.equal(callVerify(), 0, 'ca.pem 签发的 leaf.pem 必须返回 0');

    const otherCa = factory.applyTrustedCa('ca-env', ses, OTHER_CA_PEM_PATH);
    assert.ok(otherCa);
    assert.equal(callVerify(), -2, 'other-ca.pem 必须拒绝 leaf.pem 返回 -2');

    // 不可读 PEM 不装钩子，回到 Chromium 默认校验并写事件
    const missing = factory.applyTrustedCa('ca-env', ses, path.join(tmpDir, 'missing-ca.pem'));
    assert.equal(missing, undefined);
    assert.equal(fakeSes.verifyProc, null);
    assert.ok(store.events('ca-env').some((ev) => ev.type === 'environment.trustedCaUnreadable'));
    factory.dispose();
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

void test('EnvSessionFactory: syncSessionNetwork 代理变更关闭连接、同步失败挂 127.0.0.1:1 黑洞且标记脏态', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'warren-sf-bh-'));
  const store = new Store(tmpDir);
  await store.load();
  try {
    store.create({ id: 'bh-env', name: 'BH Env', proxy: 'http://127.0.0.1:9001' });
    let shouldFailPrimary = false;
    let activeDownload = true;
    const fakeSes = createFakeSession({
      failSetProxyWhen: (cfg) => {
        if (shouldFailPrimary && cfg.proxyRules === 'http://127.0.0.1:9002') {
          return new Error('proxy rejected');
        }
        return undefined;
      },
    });
    const factory = new EnvSessionFactory({
      store,
      onChange: () => undefined,
      hasActiveDownload: () => activeDownload,
      sessionFromPath: () => fakeSes.session,
    });
    const ses = factory.sessionOf('bh-env');
    await factory.syncSessionNetwork('bh-env', undefined, ses);
    assert.equal(factory.isNetworkSynced('bh-env'), true);

    // 有活跃下载时变更代理延后关闭连接
    store.update('bh-env', { proxy: 'http://127.0.0.1:9003' });
    await factory.syncSessionNetwork('bh-env', undefined, ses);
    assert.equal(fakeSes.closeAllConnectionsCalls, 0);
    assert.ok(store.events('bh-env').some((ev) => ev.type === 'environment.proxyCloseDeferred'));

    // 无活跃下载时变更代理触发 closeAllConnections
    activeDownload = false;
    store.update('bh-env', { proxy: 'http://127.0.0.1:9004' });
    await factory.syncSessionNetwork('bh-env', undefined, ses);
    assert.equal(fakeSes.closeAllConnectionsCalls, 1);

    // 同步失败时清除已同步状态并尽力挂死代理黑洞 127.0.0.1:1
    shouldFailPrimary = true;
    store.update('bh-env', { proxy: 'http://127.0.0.1:9002' });
    await assert.rejects(() => factory.syncSessionNetwork('bh-env', undefined, ses), /proxy rejected/);
    assert.equal(factory.isNetworkSynced('bh-env'), false);
    const lastProxy = fakeSes.proxyCalls.at(-1);
    assert.deepEqual(lastProxy, { mode: 'fixed_servers', proxyRules: 'http://127.0.0.1:1' });
    factory.dispose();
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

void test('EnvSessionFactory: pluginFetchInProxySession POST + credentials omit + 剥离 set-cookie + 未设代理拒发', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'warren-sf-pf-'));
  const srv = await startTargetAndProxyServers();
  const store = new Store(tmpDir);
  await store.load();
  try {
    store.create({ id: 'direct-env', name: 'Direct' });
    store.create({ id: 'proxy-env', name: 'Proxy', proxy: srv.proxyUrl });
    const fakeSessions = new Map<string, ReturnType<typeof createFakeSession>>();
    const observed: Array<{
      credentials?: string;
      useSessionCookies?: boolean;
      redirect?: string;
      cache?: string;
      stripSetCookie?: boolean;
      method: string;
    }> = [];

    const factory = new EnvSessionFactory({
      store,
      onChange: () => undefined,
      sessionFromPath: (storagePath) => {
        let fake = fakeSessions.get(storagePath);
        if (!fake) {
          fake = createFakeSession({});
          fakeSessions.set(storagePath, fake);
        }
        return fake.session;
      },
      executeNetRequest: async (opts) => {
        observed.push({
          credentials: opts.credentials,
          useSessionCookies: opts.useSessionCookies,
          redirect: opts.redirect,
          cache: opts.cache,
          stripSetCookie: opts.stripSetCookie,
          method: opts.method,
        });
        // 模拟真实代理链路：通过 srv.proxyUrl 发起请求转发到目标回环
        const reqUrl = new URL(opts.url);
        const upstream = await new Promise<{
          status: number;
          statusText: string;
          headers: http.IncomingHttpHeaders;
          body: string;
        }>((resolve, reject) => {
          const pUrl = new URL(srv.proxyUrl);
          const pReq = http.request(
            {
              hostname: pUrl.hostname,
              port: pUrl.port,
              method: opts.method,
              path: opts.url,
              headers: {
                ...Object.fromEntries([...opts.headers]),
                host: reqUrl.host,
              },
            },
            (pRes) => {
              const chunks: Buffer[] = [];
              pRes.on('data', (c: Buffer) => chunks.push(c));
              pRes.on('end', () =>
                resolve({
                  status: pRes.statusCode ?? 200,
                  statusText: pRes.statusMessage ?? 'OK',
                  headers: pRes.headers,
                  body: Buffer.concat(chunks).toString('utf8'),
                }),
              );
            },
          );
          pReq.on('error', reject);
          if (typeof opts.body === 'string') pReq.write(opts.body);
          pReq.end();
        });
        const rawHeaders: Array<[string, string]> = [];
        for (const [k, v] of Object.entries(upstream.headers)) {
          if (v === undefined) continue;
          if (opts.stripSetCookie && k.toLowerCase() === 'set-cookie') continue;
          rawHeaders.push([k, Array.isArray(v) ? v.join(', ') : v]);
        }
        const bodyText = upstream.body;
        return {
          status: upstream.status,
          statusText: upstream.statusText,
          url: opts.url,
          headers: rawHeaders,
          isRedirect: false,
          body: new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(new TextEncoder().encode(bodyText));
              c.close();
            },
          }),
          cancel: () => undefined,
          cleanup: async () => undefined,
        };
      },
    });

    // 未配置代理必须拒发 PLUGIN_FETCH_PROXY_UNAVAILABLE
    await assert.rejects(
      () =>
        factory.pluginFetchInProxySession('direct-env', {
          url: `${srv.targetUrl}/api`,
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{"k":"v"}',
          signal: new AbortController().signal,
        }),
      (err: { code?: string }) => err.code === 'PLUGIN_FETCH_PROXY_UNAVAILABLE',
    );

    const payload = JSON.stringify({ action: 'ping', token: '[REDACTED]' });
    const res = await factory.pluginFetchInProxySession('proxy-env', {
      url: `${srv.targetUrl}/echo`,
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: 'leaked=[REDACTED]' },
      body: payload,
      signal: new AbortController().signal,
    });
    assert.equal(observed[0]?.credentials, 'omit');
    assert.equal(observed[0]?.useSessionCookies, false);
    assert.equal(observed[0]?.redirect, 'manual');
    assert.equal(observed[0]?.cache, 'no-store');
    assert.equal(observed[0]?.stripSetCookie, true);
    assert.equal(observed[0]?.method, 'POST');
    assert.equal(res.response.headers['set-cookie'], undefined);
    assert.ok(srv.proxyHits() >= 1);
    const reader = res.response.body!.getReader();
    const first = await reader.read();
    assert.match(new TextDecoder().decode(first.value), /ping/);
    factory.dispose();
  } finally {
    await srv.close();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

void test('executeNetRequestStreamWith: 流式响应 abort 在 50ms 内收敛并触发 req.abort', async () => {
  let aborted = false;
  const reqEmitter = new EventEmitter();
  const resEmitter = new EventEmitter();
  const fakeReq: NetClientRequestLike = {
    setHeader: () => undefined,
    write: () => undefined,
    end: () => {
      queueMicrotask(() => {
        reqEmitter.emit('response', {
          statusCode: 200,
          statusMessage: 'OK',
          headers: { 'content-type': 'text/plain' },
          on: resEmitter.on.bind(resEmitter),
        });
      });
    },
    abort: () => {
      aborted = true;
      reqEmitter.emit('abort');
    },
    followRedirect: () => undefined,
    on: reqEmitter.on.bind(reqEmitter),
    once: reqEmitter.once.bind(reqEmitter),
    removeListener: reqEmitter.removeListener.bind(reqEmitter),
  };
  const createRequest: NetRequestFactory = () => fakeReq;
  const ac = new AbortController();
  const streamRes = await executeNetRequestStreamWith(createRequest, {
    session: {} as Session,
    url: 'http://127.0.0.1:9999/stream',
    method: 'GET',
    headers: [],
    signal: ac.signal,
    redirect: 'manual',
  });
  assert.ok(streamRes.body);
  const start = Date.now();
  const reader = streamRes.body.getReader();
  const readPromise = reader.read();
  ac.abort(new Error('USER_CANCEL'));
  await assert.rejects(() => readPromise, /USER_CANCEL/);
  const elapsedMs = Date.now() - start;
  assert.equal(aborted, true);
  assert.ok(elapsedMs < 50, `abort 收敛耗时 ${elapsedMs}ms 超过 50ms 阈值`);
});

void test('EnvSessionFactory: syncSessionNetwork 剥离 proxyRules 内嵌凭据且同主机轮换凭据仍关闭旧连接', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'warren-sf-cred-'));
  const store = new Store(tmpDir);
  await store.load();
  try {
    store.create({
      id: 'cred-env',
      name: 'Cred Env',
      proxy: 'http://proxy-user:[REDACTED]@127.0.0.1:8080',
    });
    const fakeSes = createFakeSession({});
    const factory = new EnvSessionFactory({
      store,
      onChange: () => undefined,
      sessionFromPath: () => fakeSes.session,
    });
    const ses = factory.sessionOf('cred-env');

    await factory.syncSessionNetwork('cred-env', undefined, ses);
    assert.deepEqual(fakeSes.proxyCalls.at(-1), { proxyRules: 'http://127.0.0.1:8080' });
    assert.equal(fakeSes.closeAllConnectionsCalls, 0);

    // 同主机轮换账密：proxyRules 仍剥离凭据，但 #lastEffectiveProxy 对比完整 validatedProxy 必须触发 closeAllConnections
    store.update('cred-env', { proxy: 'http://proxy-user:next-[REDACTED]@127.0.0.1:8080' });
    await factory.syncSessionNetwork('cred-env', undefined, ses);
    assert.deepEqual(fakeSes.proxyCalls.at(-1), { proxyRules: 'http://127.0.0.1:8080' });
    assert.equal(fakeSes.closeAllConnectionsCalls, 1);

    factory.dispose();
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
