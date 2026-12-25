import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import type { Session } from 'electron';
import {
  executeNetRequestStreamWith,
  fetchRequestInSessionWith,
  matchProxyCredential,
  normalizeProxyHost,
  parseProxyCredentials,
  resolveProxyCredentialFromUrls,
  type NetClientRequestLike,
  type NetRequestFactory,
} from '../src/main/env/session-net-fetch-core.ts';
import { NetInterceptor } from '../src/main/net/interceptor.ts';
import type { NetHit } from '../src/shared/types.ts';

function createFakeSession(tag: string) {
  const handled = new Map<string, (req: Request) => Promise<Response>>();
  const fetchCalls: Array<{
    tag: string;
    url: string;
    method: string;
    credentials: RequestCredentials;
    bypassCustomProtocolHandlers: boolean;
    headers: Record<string, string>;
    body: string;
  }> = [];

  const session = {
    protocol: {
      handle(scheme: string, handler: (req: Request) => Promise<Response>) {
        handled.set(scheme, handler);
      },
      unhandle(scheme: string) {
        handled.delete(scheme);
      },
    },
    async fetch(request: Request, options?: { bypassCustomProtocolHandlers?: boolean }) {
      const headers: Record<string, string> = {};
      request.headers.forEach((v, k) => {
        headers[k] = v;
      });
      const method = request.method.toUpperCase();
      const body = method === 'GET' || method === 'HEAD' ? '' : await request.clone().text();
      fetchCalls.push({
        tag,
        url: request.url,
        method,
        credentials: request.credentials,
        bypassCustomProtocolHandlers: Boolean(options?.bypassCustomProtocolHandlers),
        headers,
        body,
      });
      const upstream = await globalThis.fetch(request.url, {
        method,
        headers: request.headers,
        body: method === 'GET' || method === 'HEAD' ? undefined : body,
        redirect: request.redirect,
      });
      return new Response(upstream.body, {
        status: upstream.status,
        statusText: upstream.statusText,
        headers: new Headers([
          ...upstream.headers.entries(),
          ['x-session-tag', tag],
          ['x-bypass-custom', String(Boolean(options?.bypassCustomProtocolHandlers))],
        ]),
      });
    },
  };

  return {
    session: session as unknown as Session,
    handled,
    fetchCalls,
  };
}

function startLoopbackServer(): Promise<{ url: string; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      void (async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        const bodyText = Buffer.concat(chunks).toString('utf8');
        if (req.url?.startsWith('/large-text')) {
          res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
          res.end('A'.repeat(1024 * 1024));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json', 'x-server-seen': 'yes' });
        res.end(
          JSON.stringify({
            method: req.method,
            url: req.url,
            headers: req.headers,
            body: bodyText,
          }),
        );
      })();
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw new Error('missing loopback port');
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

void test('NetInterceptor 零 Electron 直载：全部 5 处透传分支均命中当前 Session 且带 bypassCustomProtocolHandlers: true', async () => {
  const srv = await startLoopbackServer();
  try {
    const events: Array<{ type: string; message: string }> = [];
    const hits: NetHit[] = [];
    const fake = createFakeSession('env-session-A');
    const interceptor = new NetInterceptor(
      (type, message) => events.push({ type, message }),
      (hit) => hits.push(hit),
    );
    interceptor.attach(fake.session);

    // 1. setRequestHeaders
    const r1 = interceptor.addRule({
      match: { url: '*/req-hdr' },
      action: { type: 'setRequestHeaders', headers: { 'x-injected-req': 'val-1' } },
    });
    // 2. setResponseHeaders
    const r2 = interceptor.addRule({
      match: { url: '*/res-hdr' },
      action: { type: 'setResponseHeaders', headers: { 'x-injected-res': 'val-2' } },
    });
    // 3. delay
    const r3 = interceptor.addRule({
      match: { url: '*/delay' },
      action: { type: 'delay', ms: 15 },
    });
    // 4. passthrough rule
    const r4 = interceptor.addRule({
      match: { url: '*/pass-rule' },
      action: { type: 'passthrough' },
    });

    const handler = fake.handled.get('http');
    assert.ok(handler, '启用规则后必须挂载 http handler');
    assert.ok(fake.handled.get('https'), '启用规则后必须挂载 https handler');

    // branch 1: setRequestHeaders
    const res1 = await handler(new Request(`${srv.url}/req-hdr`));
    assert.equal(res1.status, 200);
    assert.equal(res1.headers.get('x-session-tag'), 'env-session-A');
    const body1 = (await res1.json()) as { headers: Record<string, string> };
    assert.equal(body1.headers['x-injected-req'], 'val-1');

    // branch 2: setResponseHeaders
    const res2 = await handler(new Request(`${srv.url}/res-hdr`));
    assert.equal(res2.status, 200);
    assert.equal(res2.headers.get('x-injected-res'), 'val-2');
    assert.equal(res2.headers.get('x-session-tag'), 'env-session-A');

    // branch 3: delay
    const res3 = await handler(new Request(`${srv.url}/delay`));
    assert.equal(res3.status, 200);
    assert.equal(res3.headers.get('x-session-tag'), 'env-session-A');

    // branch 4: passthrough action
    const res4 = await handler(new Request(`${srv.url}/pass-rule`));
    assert.equal(res4.status, 200);
    assert.equal(res4.headers.get('x-session-tag'), 'env-session-A');

    // branch 5: default #passthrough (no matching rule) + POST credentials: 'omit' headers & body preserved
    const res5 = await handler(
      new Request(`${srv.url}/default-pass`, {
        method: 'POST',
        credentials: 'omit',
        headers: { 'content-type': 'application/json', 'x-post-trace': 'trace-xyz' },
        body: JSON.stringify({ hello: 'warren' }),
      }),
    );
    assert.equal(res5.status, 200);
    const body5 = (await res5.json()) as { method: string; headers: Record<string, string>; body: string };
    assert.equal(body5.method, 'POST');
    assert.equal(body5.headers['x-post-trace'], 'trace-xyz');
    assert.equal(body5.body, JSON.stringify({ hello: 'warren' }));

    assert.equal(fake.fetchCalls.length, 5);
    for (const call of fake.fetchCalls) {
      assert.equal(call.tag, 'env-session-A');
      assert.equal(call.bypassCustomProtocolHandlers, true);
    }

    // 摘除全部规则后必须 unhandle
    interceptor.removeRule(r1.id);
    interceptor.removeRule(r2.id);
    interceptor.removeRule(r3.id);
    interceptor.removeRule(r4.id);
    assert.equal(fake.handled.size, 0, '删光规则后必须 unhandle 恢复真浏览器 CORS 语义');
    assert.ok(hits.length >= 4);
    assert.equal(events.length, 0);
  } finally {
    await srv.close();
  }
});

void test('NetInterceptor：delay 期间 detach 返回 502 且仅记录 1 次 net.sessionDetached（Fail-Closed 零逃逸）', async () => {
  const srv = await startLoopbackServer();
  try {
    const events: Array<{ type: string; message: string }> = [];
    const fake = createFakeSession('env-session-B');
    let sessionFetchInvoked = 0;
    const interceptor = new NetInterceptor(
      (type, message) => events.push({ type, message }),
      undefined,
      async (ses, req) => {
        sessionFetchInvoked += 1;
        return ses.fetch(req, { bypassCustomProtocolHandlers: true });
      },
    );
    interceptor.attach(fake.session);
    interceptor.addRule({
      match: { url: '*/slow-detach' },
      action: { type: 'delay', ms: 60 },
    });
    const handler = fake.handled.get('http')!;
    const pending = handler(new Request(`${srv.url}/slow-detach`));
    setTimeout(() => interceptor.detach(), 15);
    const response = await pending;
    assert.equal(response.status, 502);
    assert.equal(sessionFetchInvoked, 0, 'detach 后严禁再发上游请求');
    assert.deepEqual(
      events.map((e) => e.type),
      ['net.sessionDetached'],
      '仅允许记录 1 条 net.sessionDetached，禁止双重记错',
    );
  } finally {
    await srv.close();
  }
});

void test('NetInterceptor：覆盖 mock/block/redirect、HAR 50MB FIFO 截断与到期自动 unhandle', async () => {
  const srv = await startLoopbackServer();
  try {
    const events: Array<{ type: string; message: string }> = [];
    const fake = createFakeSession('env-session-C');
    const interceptor = new NetInterceptor((type, message) => events.push({ type, message }));
    interceptor.attach(fake.session);

    // mock (204 bodyless)
    interceptor.addRule({
      match: { url: '*/mock-204' },
      action: { type: 'mock', status: 204, body: 'ignored' },
    });
    // block
    interceptor.addRule({
      match: { url: '*/block-me' },
      action: { type: 'block' },
    });
    // redirect
    interceptor.addRule({
      match: { url: '*/redir-me' },
      action: { type: 'redirect', to: '/target' },
    });
    const handler = fake.handled.get('http')!;
    assert.equal((await handler(new Request(`${srv.url}/mock-204`))).status, 204);
    assert.equal((await handler(new Request(`${srv.url}/block-me`))).status, 403);
    const redir = await handler(new Request(`${srv.url}/redir-me`));
    assert.equal(redir.status, 302);
    assert.equal(redir.headers.get('location'), `${srv.url}/target`);

    // HAR 50MB FIFO 截断：写入 52 条 1MB 文本响应，停录后总字节 <= 50MB
    interceptor.startRecording();
    for (let i = 0; i < 52; i += 1) {
      const res = await handler(new Request(`${srv.url}/large-text?i=${i}`));
      assert.equal(res.status, 200);
      await res.text();
    }
    const har = await interceptor.stopRecording();
    assert.ok(har.length <= 50, `HAR 50MB FIFO 应淘汰超限条目，实际保留 ${har.length} 条`);
    const totalBytes = har.reduce((acc, e) => acc + Buffer.byteLength(e.body ?? '', 'utf8'), 0);
    assert.ok(totalBytes <= 50 * 1024 * 1024, `HAR 总字节不得超过 50MB，实际 ${totalBytes}`);

    // 规则抛异常回退 #passthrough 失败返回 502（绝不抛回 Chromium）
    const brokenInterceptor = new NetInterceptor(
      (type, message) => events.push({ type, message }),
      undefined,
      async () => {
        throw new Error('BOOM_UPSTREAM');
      },
    );
    const fakeBroken = createFakeSession('env-broken');
    brokenInterceptor.attach(fakeBroken.session);
    brokenInterceptor.addRule({
      match: { url: '*/fail-rule' },
      action: { type: 'setRequestHeaders', headers: { 'x-a': '1' } },
    });
    const brokenHandler = fakeBroken.handled.get('http')!;
    const failRes = await brokenHandler(new Request(`${srv.url}/fail-rule`));
    assert.equal(failRes.status, 502);

    // 过期规则自动摘除并触发 unhandle
    const fakeExpiry = createFakeSession('env-expiry');
    const expiryInterceptor = new NetInterceptor((type, message) => events.push({ type, message }));
    expiryInterceptor.attach(fakeExpiry.session);
    expiryInterceptor.addRule({
      match: { url: '*/temp-pass' },
      action: { type: 'passthrough' },
      expiresAt: Date.now() + 80,
    });
    assert.equal(fakeExpiry.handled.size, 2);
    await new Promise((resolve) => setTimeout(resolve, 180));
    assert.equal(fakeExpiry.handled.size, 0, '过期规则到期后必须自动 unhandle');
    assert.ok(events.some((e) => e.type === 'net.rule.expired'));
  } finally {
    await srv.close();
  }
});

void test('fetchRequestInSessionWith：net.request 分支完整透传 POST 头体、剥离 cookie、响应前 abort 与响应后 error 收敛', async () => {
  // 1. parseProxyCredentials 支持单令牌
  assert.deepEqual(parseProxyCredentials('http://only-token@127.0.0.1:8080'), {
    host: '127.0.0.1',
    port: '8080',
    username: 'only-token',
    password: '',
  });
  assert.deepEqual(parseProxyCredentials('http://:only-pass@127.0.0.1:8080'), {
    host: '127.0.0.1',
    port: '8080',
    username: '',
    password: 'only-pass',
  });

  // 2. POST + credentials: 'omit' 完整透传自定义头与请求体，并剥离入站 cookie 头
  const captured: { headers: Record<string, string>; body: string[]; ended: boolean; aborted: boolean } = {
    headers: {},
    body: [],
    ended: false,
    aborted: false,
  };
  const postFactory: NetRequestFactory = () => {
    const ee = new EventEmitter();
    return Object.assign(ee, {
      setHeader(k: string, v: string) {
        captured.headers[k.toLowerCase()] = v;
      },
      write(chunk: Buffer | Uint8Array | string) {
        captured.body.push(Buffer.from(chunk).toString('utf8'));
      },
      end() {
        captured.ended = true;
        const res = new EventEmitter();
        ee.emit(
          'response',
          Object.assign(res, { statusCode: 200, statusMessage: 'OK', headers: { 'content-type': 'text/plain' } }),
        );
        res.emit('data', Buffer.from('ok'));
        res.emit('end');
      },
      abort() {
        captured.aborted = true;
      },
      followRedirect() {},
    }) as unknown as NetClientRequestLike;
  };
  const fake = createFakeSession('s-core');
  const postResp = await fetchRequestInSessionWith(
    postFactory,
    fake.session,
    new Request('http://example.test/submit', {
      method: 'POST',
      credentials: 'omit',
      headers: { 'x-trace': 't-1', cookie: 'leak=1' },
      body: '{"ok":true}',
    }),
  );
  assert.equal(await postResp.text(), 'ok');
  assert.equal(captured.ended, true);
  assert.equal(captured.headers['x-trace'], 't-1');
  assert.equal(captured.headers.cookie, undefined);
  assert.equal(captured.body.join(''), '{"ok":true}');

  // 3. 响应前 req:abort 必须拒绝 Promise（防永久悬挂）
  const abortFactory: NetRequestFactory = () => {
    const ee = new EventEmitter();
    return Object.assign(ee, {
      setHeader() {},
      write() {},
      end() {
        setTimeout(() => ee.emit('abort'), 5);
      },
      abort() {},
      followRedirect() {},
    }) as unknown as NetClientRequestLike;
  };
  await assert.rejects(
    () =>
      fetchRequestInSessionWith(
        abortFactory,
        fake.session,
        new Request('http://example.test/ab', { credentials: 'omit' }),
      ),
    /Request aborted/,
  );

  // 4. 响应后 req:error 必须中止响应流而不是永久挂起
  const postErrFactory: NetRequestFactory = () => {
    const ee = new EventEmitter();
    return Object.assign(ee, {
      setHeader() {},
      write() {},
      end() {
        const res = new EventEmitter();
        ee.emit('response', Object.assign(res, { statusCode: 200, headers: { 'content-type': 'text/plain' } }));
        res.emit('data', Buffer.from('part-1'));
        setTimeout(() => ee.emit('error', new Error('NET_RESET')), 5);
      },
      abort() {},
      followRedirect() {},
    }) as unknown as NetClientRequestLike;
  };
  const errResp = await fetchRequestInSessionWith(
    postErrFactory,
    fake.session,
    new Request('http://example.test/err', { credentials: 'omit' }),
  );
  await assert.rejects(() => errResp.text(), /NET_RESET/);
});

void test('normalizeProxyHost / matchProxyCredential / resolveProxyCredentialFromUrls 与 executeNetRequestStreamWith 共用核心', async () => {
  // 1. 大小写归一化与 IPv6 方括号剥离
  assert.equal(normalizeProxyHost('  [2001:DB8::1] '), '2001:db8::1');
  assert.equal(normalizeProxyHost('[::1]'), '::1');
  assert.equal(normalizeProxyHost('PROXY.EXAMPLE.COM'), 'proxy.example.com');

  const urls = [
    'http://u1:p1@[::1]:8080',
    'http://u2:p2@PROXY.EXAMPLE.COM',
    'http://single-token@10.0.0.2:3128',
    'https://u3:p3@Secure.Proxy.Local',
  ];

  // IPv6 [::1] 与 ::1 双向匹配
  assert.deepEqual(resolveProxyCredentialFromUrls(urls, '::1', 8080), { username: 'u1', password: 'p1' });
  assert.deepEqual(resolveProxyCredentialFromUrls(urls, '[::1]', 8080), { username: 'u1', password: 'p1' });
  assert.equal(resolveProxyCredentialFromUrls(urls, '::1', 9999), null);

  // 大写域名 + http 默认端口 80 回退匹配（并拒绝错误端口 8080）
  assert.deepEqual(resolveProxyCredentialFromUrls(urls, 'proxy.example.com', 80), { username: 'u2', password: 'p2' });
  assert.equal(resolveProxyCredentialFromUrls(urls, 'proxy.example.com', 8080), null);

  // https 默认端口 443 回退匹配
  assert.deepEqual(resolveProxyCredentialFromUrls(urls, 'SECURE.PROXY.LOCAL', 443), {
    username: 'u3',
    password: 'p3',
  });
  assert.equal(resolveProxyCredentialFromUrls(urls, 'secure.proxy.local', 80), null);

  // 单 token 凭据匹配
  assert.deepEqual(resolveProxyCredentialFromUrls(urls, '10.0.0.2', 3128), {
    username: 'single-token',
    password: '',
  });
  assert.equal(
    matchProxyCredential(parseProxyCredentials('http://u:p@host:8080'), { isProxy: false, host: 'host', port: 8080 }),
    false,
  );

  // 2. executeNetRequestStreamWith：pluginFetch 策略（string body + stripSetCookie + manual redirect + login IPv6 匹配）
  let loginReply: [string?, string?] | undefined;
  let capturedBody = '';
  const pluginCreds = parseProxyCredentials('http://u:p@[::1]:8080');
  const redirectFactory: NetRequestFactory = () => {
    const ee = new EventEmitter();
    return Object.assign(ee, {
      setHeader() {},
      write(chunk: Buffer | Uint8Array | string) {
        capturedBody += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
      },
      end() {
        ee.emit('login', { isProxy: true, host: '::1', port: 8080 }, (u?: string, p?: string) => {
          loginReply = [u, p];
        });
        ee.emit('redirect', 302, 'POST', 'https://next.test/target', {
          'set-cookie': ['secret=1'],
          'content-encoding': 'gzip',
          'x-keep': 'yes',
        });
      },
      abort() {},
      followRedirect() {},
    }) as unknown as NetClientRequestLike;
  };
  const fake = createFakeSession('s-plugin');
  const hop = await executeNetRequestStreamWith(redirectFactory, {
    session: fake.session,
    url: 'https://origin.test/post',
    method: 'POST',
    headers: [
      ['cookie', 'drop=me'],
      ['x-ok', '1'],
    ],
    body: 'hello=1',
    signal: new AbortController().signal,
    credentials: 'omit',
    useSessionCookies: false,
    cache: 'no-store',
    redirect: 'manual',
    stripSetCookie: true,
    resolveProxyCreds: () => pluginCreds,
    logContext: 'test-plugin',
  });
  assert.deepEqual(loginReply, ['u', 'p']);
  assert.equal(capturedBody, 'hello=1');
  assert.equal(hop.isRedirect, true);
  assert.equal(hop.status, 302);
  assert.equal(hop.redirectUrl, 'https://next.test/target');
  assert.equal(hop.body, null);
  assert.deepEqual(hop.headers, [['x-keep', 'yes']]);
  await hop.cleanup();
});
