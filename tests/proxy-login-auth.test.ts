import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Session, WebContents } from 'electron';
import { closeDatabases } from '../src/main/db.ts';
import { EnvSessionFactory } from '../src/main/env/session-factory.ts';
import {
  executeNetRequestStreamWith,
  fetchRequestInSessionWith,
  registerSessionProxyResolver,
  unregisterSessionProxyResolver,
  type NetClientRequestLike,
} from '../src/main/env/session-net-fetch-core.ts';
import { createProxyLoginHandler } from '../src/main/proxy-login-auth.ts';
import { Store } from '../src/main/store.ts';

const FIXTURES_DIR = path.resolve(import.meta.dirname, 'fixtures');

void test('CF-P0-01 & CF-P2-10: proxy-login-auth 严格隔离环境归属并实施 3s 凭据指纹 407 熔断', () => {
  const sesA = {} as Session;
  const sesB = {} as Session;
  const sesUnknown = {} as Session;
  const wcA = { id: 1, session: sesA, isDestroyed: () => false } as unknown as WebContents;
  const wcB = { id: 2, session: sesB, isDestroyed: () => false } as unknown as WebContents;
  const wcUnknown = { id: 3, session: sesUnknown, isDestroyed: () => false } as unknown as WebContents;
  const wcDead = { id: 4, session: sesA, isDestroyed: () => true } as unknown as WebContents;

  const envMap = new Map<Session, string>([
    [sesA, 'env-a'],
    [sesB, 'env-b'],
  ]);
  const proxyMap = new Map<string, string | undefined>([
    ['env-a', 'http://userA:[REDACTED]@127.0.0.1:8899'],
    ['env-b', 'http://127.0.0.1:8899'],
  ]);
  let now = 1_000;
  const handler = createProxyLoginHandler({
    envIdForSession: (s) => envMap.get(s),
    effectiveProxyForEnv: (id) => proxyMap.get(id),
    now: () => now,
    windowMs: 3_000,
    maxRetriesPerChallenge: 1,
    maxEntries: 2,
  });

  const invoke = (
    wc: WebContents | undefined,
    authInfo: { isProxy?: boolean; host?: string; port?: number },
    url = 'http://target.test/',
  ) => {
    let prevented = false;
    let called = false;
    let creds: [string?, string?] = [];
    handler.handleLogin({ preventDefault: () => (prevented = true) }, wc, { url }, authInfo, (u, p) => {
      called = true;
      creds = [u, p];
    });
    return { prevented, called, creds };
  };

  // 非代理认证跳过
  assert.deepEqual(invoke(wcA, { isProxy: false, host: '127.0.0.1', port: 8899 }), {
    prevented: false,
    called: false,
    creds: [],
  });
  // 无 webContents / 已销毁 / 无归属环境：硬拒
  assert.deepEqual(invoke(undefined, { isProxy: true, host: '127.0.0.1', port: 8899 }), {
    prevented: true,
    called: true,
    creds: [undefined, undefined],
  });
  assert.deepEqual(invoke(wcDead, { isProxy: true, host: '127.0.0.1', port: 8899 }), {
    prevented: true,
    called: true,
    creds: [undefined, undefined],
  });
  assert.deepEqual(invoke(wcUnknown, { isProxy: true, host: '127.0.0.1', port: 8899 }), {
    prevented: true,
    called: true,
    creds: [undefined, undefined],
  });
  // 共享代理端口：env-b 无凭据绝不能盗用 env-a 凭据
  assert.deepEqual(invoke(wcB, { isProxy: true, host: '127.0.0.1', port: 8899 }), {
    prevented: true,
    called: true,
    creds: [undefined, undefined],
  });
  // env-a 首次允许，3s 内同挑战同凭据熔断
  assert.deepEqual(invoke(wcA, { isProxy: true, host: '127.0.0.1', port: 8899 }), {
    prevented: true,
    called: true,
    creds: ['userA', '[REDACTED]'],
  });
  assert.deepEqual(invoke(wcA, { isProxy: true, host: '127.0.0.1', port: 8899 }), {
    prevented: true,
    called: true,
    creds: [undefined, undefined],
  });
  // clearForEnv 重置熔断
  handler.clearForEnv('env-a');
  assert.deepEqual(invoke(wcA, { isProxy: true, host: '127.0.0.1', port: 8899 }).creds, ['userA', '[REDACTED]']);
  // 超过 windowMs 后重新允许
  now += 3_500;
  assert.deepEqual(invoke(wcA, { isProxy: true, host: '127.0.0.1', port: 8899 }).creds, ['userA', '[REDACTED]']);
  // maxEntries 淘汰分支覆盖
  invoke(wcA, { isProxy: true, host: '127.0.0.1', port: 8899 }, 'http://u2.test/');
  invoke(wcA, { isProxy: true, host: '127.0.0.1', port: 8899 }, 'http://u3.test/');
  handler.clearAll();
  assert.deepEqual(invoke(wcA, { isProxy: true, host: '127.0.0.1', port: 8899 }).creds, ['userA', '[REDACTED]']);
});

void test('CF-P1-04 & CF-P2-10: 2 参 fetchRequestInSession 绑定代理走 net.request、407 指纹防重放、redirect 追踪末 URL', async () => {
  const ses = {
    fetch: async () => {
      throw new Error('should NOT call ses.fetch when proxy resolver is bound');
    },
  } as unknown as Session;
  registerSessionProxyResolver(ses, () => 'http://u1:[REDACTED]@127.0.0.1:9999');

  const loginResponses: Array<[string?, string?]> = [];
  const createMockReq = (): NetClientRequestLike => {
    const handlers = new Map<string, Array<(...args: unknown[]) => void>>();
    const emit = (ev: string, ...args: unknown[]) => {
      for (const fn of handlers.get(ev) ?? []) fn(...args);
    };
    return {
      setHeader() {},
      write() {},
      end() {
        queueMicrotask(() => {
          // 连续两次相同代理 407 挑战：第二次必须熔断返回 undefined
          emit('login', { isProxy: true, host: '127.0.0.1', port: 9999 }, (u?: string, p?: string) => {
            loginResponses.push([u, p]);
          });
          emit('login', { isProxy: true, host: '127.0.0.1', port: 9999 }, (u?: string, p?: string) => {
            loginResponses.push([u, p]);
          });
          emit('redirect', 302, 'GET', 'http://target.test/final', {});
          const resHandlers = new Map<string, Array<(...args: unknown[]) => void>>();
          emit('response', {
            statusCode: 200,
            statusMessage: 'OK',
            headers: { 'content-type': 'text/plain' },
            on(ev: string, fn: (...args: unknown[]) => void) {
              resHandlers.set(ev, [...(resHandlers.get(ev) ?? []), fn]);
            },
          });
          queueMicrotask(() => {
            for (const fn of resHandlers.get('data') ?? []) fn(Buffer.from('ok'));
            for (const fn of resHandlers.get('end') ?? []) fn();
          });
        });
      },
      abort() {},
      followRedirect() {},
      on(ev, fn) {
        handlers.set(ev, [...(handlers.get(ev) ?? []), fn]);
      },
      once(ev, fn) {
        handlers.set(ev, [...(handlers.get(ev) ?? []), fn]);
      },
      removeListener(ev, fn) {
        handlers.set(
          ev,
          (handlers.get(ev) ?? []).filter((item) => item !== fn),
        );
      },
    };
  };

  try {
    const resp = await fetchRequestInSessionWith(
      createMockReq,
      ses,
      new Request('http://target.test/start', { redirect: 'follow', credentials: 'include' }),
    );
    assert.equal(resp.status, 200);
    assert.equal(resp.url, 'http://target.test/final');
    assert.equal(await resp.text(), 'ok');
    assert.deepEqual(loginResponses, [
      ['u1', '[REDACTED]'],
      [undefined, undefined],
    ]);

    const streamRes = await executeNetRequestStreamWith(createMockReq, {
      session: ses,
      url: 'http://target.test/start',
      method: 'GET',
      headers: [],
      signal: new AbortController().signal,
      redirect: 'follow',
    });
    assert.equal(streamRes.url, 'http://target.test/final');
  } finally {
    unregisterSessionProxyResolver(ses);
  }
});

void test('CF-P0-02 & CF-P1-04: effectiveProxyFor 显式直连不回退旧代理；CA 指纹变更/撤销触发 closeAllConnections', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'w-ca-proxy-'));
  const prevHome = process.env.WARREN_HOME;
  process.env.WARREN_HOME = dir;
  const store = new Store(path.join(dir, 'core'));
  await store.load();
  try {
    let closeCalls = 0;
    let proxyUpdatedCount = 0;
    const fakeSession = {
      getUserAgent: () => 'Mozilla/5.0 Chrome/130.0.0.0',
      setUserAgent() {},
      setPermissionRequestHandler() {},
      setCertificateVerifyProc() {},
      setProxy: async () => {},
      closeAllConnections: async () => {
        closeCalls += 1;
      },
      protocol: { handle() {}, unhandle() {} },
    } as unknown as Session;

    let fetchRequestCalled = false;
    const factory = new EnvSessionFactory({
      store,
      onChange: () => {},
      sessionFromPath: () => fakeSession,
      onProxyUpdated: () => {
        proxyUpdatedCount += 1;
      },
      fetchRequest: async () => {
        fetchRequestCalled = true;
        return new Response('via-net-request', { status: 200 });
      },
    });

    const caPemPath = path.join(dir, 'ca.pem');
    writeFileSync(caPemPath, readFileSync(path.join(FIXTURES_DIR, 'ca.pem')));
    store.create({ id: 'e1', name: 'E1', proxy: 'http://u:[REDACTED]@127.0.0.1:8899' });
    store.update('e1', { trustedCa: caPemPath });

    const ses = factory.sessionOf('e1');
    assert.equal(factory.envIdForSession(ses), 'e1');
    await factory.syncSessionNetwork('e1', undefined, ses);
    assert.equal(factory.effectiveProxyFor('e1'), 'http://u:[REDACTED]@127.0.0.1:8899');
    assert.equal(closeCalls, 1, '首次装入 CA 应断开既有连接');

    // fetchInSession 必须经 #fetchRequest
    const fetchRes = await factory.fetchInSession('e1', 'http://target.test/');
    assert.equal(fetchRequestCalled, true);
    assert.equal(fetchRes.body, 'via-net-request');

    // 显式切直连 (null) 后 effectiveProxyFor 必须返回 undefined，不得回退旧代理
    store.update('e1', { proxy: null });
    await factory.syncSessionNetwork('e1', undefined, ses);
    assert.equal(factory.effectiveProxyFor('e1'), undefined);
    assert.equal(proxyUpdatedCount, 1);
    const closesAfterDirect = closeCalls;
    assert.ok(closesAfterDirect >= 2);

    // 撤销 CA 必须再次触发 closeAllConnections
    store.update('e1', { trustedCa: null });
    await factory.syncSessionNetwork('e1', undefined, ses);
    assert.equal(factory.trustedCaFor('e1'), undefined);
    assert.equal(closeCalls, closesAfterDirect + 1);
    factory.dispose();
  } finally {
    closeDatabases();
    process.env.WARREN_HOME = prevHome;
    rmSync(dir, { recursive: true, force: true });
  }
});

void test('fetchRequestInSessionWith: credentials=same-origin 无 origin 归一化为 include，有 origin 原样透传', async () => {
  const ses = {} as Session;
  registerSessionProxyResolver(ses, () => 'http://127.0.0.1:8899');
  const seen: Array<{ origin?: string; credentials?: string; useSessionCookies?: boolean }> = [];
  const createFakeReq = (opts: { origin?: string; credentials?: string; useSessionCookies?: boolean }) => {
    seen.push({ origin: opts.origin, credentials: opts.credentials, useSessionCookies: opts.useSessionCookies });
    const handlers = new Map<string, Array<(...args: unknown[]) => void>>();
    const req: NetClientRequestLike = {
      setHeader() {},
      write() {},
      end() {
        queueMicrotask(() => {
          const fakeRes = {
            statusCode: 200,
            statusMessage: 'OK',
            headers: {},
            on(ev: string, fn: (...args: unknown[]) => void) {
              if (ev === 'end') queueMicrotask(fn);
            },
            once() {},
            removeListener() {},
            pause() {},
            resume() {},
          };
          for (const fn of handlers.get('response') ?? []) fn(fakeRes);
        });
      },
      abort() {},
      followRedirect() {},
      on(ev, fn) {
        const list = handlers.get(ev) ?? [];
        list.push(fn);
        handlers.set(ev, list);
        return req;
      },
      once(ev, fn) {
        return req.on(ev, fn);
      },
      removeListener() {
        return req;
      },
    };
    return req;
  };
  try {
    const r1 = await fetchRequestInSessionWith(
      createFakeReq,
      ses,
      new Request('http://target.test/a', { credentials: 'same-origin' }),
    );
    assert.equal(r1.status, 200);
    const r2 = await fetchRequestInSessionWith(
      createFakeReq,
      ses,
      new Request('http://target.test/b', {
        credentials: 'same-origin',
        headers: { origin: 'http://target.test' },
      }),
    );
    assert.equal(r2.status, 200);
    assert.deepEqual(seen, [
      { origin: undefined, credentials: 'include', useSessionCookies: true },
      { origin: 'http://target.test', credentials: 'same-origin', useSessionCookies: true },
    ]);
  } finally {
    unregisterSessionProxyResolver(ses);
  }
});
