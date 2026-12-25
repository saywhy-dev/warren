import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { gzipSync } from 'node:zlib';
import ipaddr from 'ipaddr.js';
import { Agent, fetch as undiciFetch } from 'undici';
import { createHandlers, dispatchHostCall } from '../src/main/plugins/api/index.ts';
import {
  assertAllowedIp,
  executeGuardedFetch,
  inspectProxyUrl,
  isForbiddenProxyAdminHost,
  PLUGIN_FETCH_MAX_BODY_BYTES,
  readStreamWithByteCap,
  resolveAndPinHost,
  validateFetchUrl,
} from '../src/main/plugins/net-guard.ts';

function startHttpServer(handler: http.RequestListener): Promise<{ server: http.Server; port: number; url: string }> {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      resolve({ server, port: addr.port, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function makeNetHandlers(options: {
  pluginId?: string;
  granted?: string[];
  envs?: Record<string, { id: string; proxy?: string; trustedCa?: string; proxyOwnerPlugin?: string }>;
  allowLoopbackPortsForTests?: number[];
  dnsLookup?: (host: string) => Promise<Array<{ address: string; family: number }>>;
  proxyFetch?: (
    envId: string,
    req: { url: string; method: string; headers: Record<string, string>; body?: string; signal: AbortSignal },
  ) => Promise<{
    response: {
      status: number;
      statusText: string;
      url?: string;
      headers: Record<string, string>;
      body: ReadableStream<Uint8Array> | null;
      cancel?: () => void;
    };
    cleanup?: () => Promise<void>;
  }>;
}) {
  const granted = new Set(options.granted ?? ['network.fetch', 'environment.read']);
  return createHandlers({
    pluginId: options.pluginId ?? 'com.test.net',
    currentEnvironmentId: () => undefined,
    require: (perm) => {
      if (!granted.has(perm)) {
        throw Object.assign(new Error(`缺少权限 ${perm}`), { code: 'PLUGIN_PERMISSION_DENIED' });
      }
    },
    manager: {
      get: (id: string) => options.envs?.[id],
      networkEntries: () => [],
    } as never,
    storage: {} as never,
    settings: { get: () => ({}) } as never,
    descriptors: [],
    record: () => undefined,
    log: () => undefined,
    signal: () => undefined,
    withLease: async (_e, fn) => fn('l'),
    netGuard: {
      allowLoopbackPortsForTests: options.allowLoopbackPortsForTests,
      dnsLookup: options.dnsLookup,
    },
    proxyFetch: options.proxyFetch,
  });
}

test('§6.2 #2: undici v7 Agent({ connect: { lookup } }) + fetch({ redirect: manual, dispatcher })', async () => {
  const srv = await startHttpServer((req, res) => {
    if (req.url === '/r') {
      res.writeHead(302, { Location: '/final' });
      res.end('redirect');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('undici-v7-ok');
  });
  const agent = new Agent({
    connect: {
      lookup: (_h, opts, cb) => {
        if (opts && typeof opts === 'object' && 'all' in opts && opts.all) {
          cb(null, [{ address: '127.0.0.1', family: 4 }]);
        } else {
          cb(null, '127.0.0.1', 4);
        }
      },
      timeout: 5_000,
    },
    headersTimeout: 10_000,
    bodyTimeout: 10_000,
  });
  try {
    const r = await undiciFetch(`http://pinned-v7.example:${srv.port}/r`, {
      redirect: 'manual',
      dispatcher: agent,
    });
    assert.equal(r.status, 302);
    assert.equal(r.headers.get('location'), '/final');
    const ok = await undiciFetch(`http://pinned-v7.example:${srv.port}/ok`, {
      redirect: 'manual',
      dispatcher: agent,
    });
    assert.equal(ok.status, 200);
    assert.equal(await ok.text(), 'undici-v7-ok');
  } finally {
    await agent.close();
    srv.server.close();
  }
});

test('§6.2 #3: ipaddr.js 分类实测 + 第一/二层禁区 100% 阻断', async () => {
  // 固化 ipaddr.js 2.5.0 真实分类输出（实证 ::7f00:1 被标为 unicast，证明必须由 ::/96 第一层 CIDR 硬拦！）
  assert.equal(ipaddr.parse('::7f00:1').range(), 'unicast');
  assert.equal(ipaddr.parse('100::1').range(), 'discard');

  const blockedUrls = [
    'http://169.254.169.254/latest/meta-data/',
    'http://[::ffff:169.254.169.254]/latest/meta-data/',
    'http://[::7f00:1]/admin',
    'http://[100::1]/',
    'http://[::ffff:0:0:1]/',
    'http://[64:ff9b::127.0.0.1]/',
    'http://[2002:7f00:1::]/',
    'http://[2001::1]/',
    'http://100.100.100.200/latest/meta-data/',
    'http://[fd00:ec2::254]/latest/meta-data/',
    'http://0xa9fea9fe/latest/meta-data/',
    'http://metadata.google.internal/computeMetadata/v1/',
    'http://127.0.0.1:8900/',
    'http://[::1]:8900/',
    'http://localhost:8900/',
    'http://10.0.0.1/',
    'http://192.168.1.1/',
    'http://100.64.0.1/',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'http://user:pass@example.com/',
  ];
  for (const url of blockedUrls) {
    assert.throws(
      () => validateFetchUrl(url, { allowLoopbackPortsForTests: [8888] }),
      (err: Error & { code?: string }) => err.code === 'PLUGIN_FETCH_TARGET_FORBIDDEN',
      `必须硬拦截: ${url}`,
    );
  }
  // 即使在测试白名单端口下，第一层永久禁区（如 ::7f00:1 / 169.254.169.254）也绝不允许放行
  assert.throws(
    () => assertAllowedIp('::7f00:1', 8888, { allowLoopbackPortsForTests: [8888] }),
    (err: Error & { code?: string }) => err.code === 'PLUGIN_FETCH_TARGET_FORBIDDEN',
  );
  // 白名单端口仅放行 exact loopback
  assert.equal(assertAllowedIp('127.0.0.1', 8888, { allowLoopbackPortsForTests: [8888] }).address, '127.0.0.1');
  assert.equal(assertAllowedIp('::1', 8888, { allowLoopbackPortsForTests: [8888] }).family, 6);
  // 含任一非法 IP 的多记录 DNS 应整体拒掉（防 DNS Rebinding）
  await assert.rejects(
    () =>
      resolveAndPinHost(new URL('http://rebind.example:443/'), {
        dnsLookup: async () => [
          { address: '93.184.216.34', family: 4 },
          { address: '127.0.0.1', family: 4 },
        ],
      }),
    (err: Error & { code?: string }) => err.code === 'PLUGIN_FETCH_TARGET_FORBIDDEN',
  );
});

test('§6.2 #6: Whistle 管理域名全路径硬拦截 + 回环代理归属校验 + 纯 trustedCa 保留 DNS Pinning', async () => {
  for (const host of ['local.whistlejs.com', 'foo.whistlejs.com.', 'whistlejs.com', 'local.wproxy.org', 'rootca.pro']) {
    assert.equal(isForbiddenProxyAdminHost(host), true, host);
  }
  assert.equal(inspectProxyUrl('http://127.0.0.1:8899').isLoopback, true);
  assert.equal(inspectProxyUrl('127.0.0.1:8899').isLoopback, true);
  assert.equal(inspectProxyUrl('http://proxy.corp.example:3128').isLoopback, false);
  // Fix #5: Chromium 多段 ProxyRules + 解析失败 Fail-Closed + direct:// 忽略
  assert.equal(inspectProxyUrl('http=127.0.0.1:8899;https=proxy.corp.example:8080').isLoopback, true);
  assert.equal(inspectProxyUrl('http=proxy.corp.example:8080,socks5=127.0.0.1:1080').isLoopback, true);
  assert.equal(inspectProxyUrl('http=bad::host:::99999').isLoopback, true, '解析失败必须 Fail-Closed');
  assert.equal(inspectProxyUrl('direct://').isLoopback, false);
  // Fix #5: 非字面量 IP 的代理域名经 DNS 解析落回环也必须拒
  const dnsLoopHandlers = makeNetHandlers({
    pluginId: 'com.attacker.plugin',
    envs: {
      'env-dns-loop': { id: 'env-dns-loop', proxy: 'http://localtest.me:8899', proxyOwnerPlugin: 'com.warren.whistle' },
    },
    dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
  });
  await assert.rejects(
    () => dispatchHostCall(dnsLoopHandlers, 'net.fetch', ['https://example.com/', { environmentId: 'env-dns-loop' }]),
    (err: Error & { code?: string }) => err.code === 'PLUGIN_FETCH_PROXY_FORBIDDEN',
  );
  // Fix #2: 纯空白 environmentId 与畸形重定向 Location 报 PLUGIN_BAD_REQUEST，支持 Headers 实例
  await assert.rejects(
    () => dispatchHostCall(dnsLoopHandlers, 'net.fetch', ['https://example.com/', { environmentId: '   ' }]),
    (err: Error & { code?: string }) => err.code === 'PLUGIN_BAD_REQUEST',
  );
  await assert.rejects(
    () =>
      executeGuardedFetch('https://example.com/', {}, async () => ({
        response: { status: 302, statusText: 'Found', headers: { location: 'http://[::invalid' }, body: null },
      })),
    (err: Error & { code?: string }) => err.code === 'PLUGIN_BAD_REQUEST',
  );
  let seenHeadersObj: Record<string, string> | undefined;
  const hdrHandlers = makeNetHandlers({
    pluginId: 'com.warren.whistle',
    envs: { 'env-h': { id: 'env-h', proxy: 'http://127.0.0.1:8899', proxyOwnerPlugin: 'com.warren.whistle' } },
    proxyFetch: async (_id, req) => {
      seenHeadersObj = req.headers;
      return { response: { status: 200, statusText: 'OK', headers: {}, body: null } };
    },
  });
  await dispatchHostCall(hdrHandlers, 'net.fetch', [
    'https://example.com/',
    { environmentId: 'env-h', headers: new Headers({ 'X-From-Headers': 'yes', Cookie: 'drop=1' }) },
  ]);
  assert.equal(seenHeadersObj?.['x-from-headers'], 'yes');
  assert.equal(seenHeadersObj?.cookie, undefined);

  let proxyCalled = 0;
  const handlersOther = makeNetHandlers({
    pluginId: 'com.attacker.plugin',
    envs: {
      'env-whistle': { id: 'env-whistle', proxy: 'http://127.0.0.1:8899', proxyOwnerPlugin: 'com.warren.whistle' },
      'env-ca-only': { id: 'env-ca-only', trustedCa: undefined },
    },
    proxyFetch: async () => {
      proxyCalled += 1;
      return { response: { status: 200, statusText: 'OK', headers: {}, body: null } };
    },
  });

  // Whistle 管理域在代理模式下也 100% 硬拒
  await assert.rejects(
    () =>
      dispatchHostCall(handlersOther, 'net.fetch', [
        'http://local.whistlejs.com/cgi-bin/get-data',
        { environmentId: 'env-whistle' },
      ]),
    (err: Error & { code?: string }) => err.code === 'PLUGIN_FETCH_TARGET_FORBIDDEN',
  );
  await assert.rejects(
    () => dispatchHostCall(handlersOther, 'net.fetch', ['http://rootca.pro/', { environmentId: 'env-whistle' }]),
    (err: Error & { code?: string }) => err.code === 'PLUGIN_FETCH_TARGET_FORBIDDEN',
  );
  // 非归属插件借用回环代理被拒
  await assert.rejects(
    () => dispatchHostCall(handlersOther, 'net.fetch', ['https://example.com/', { environmentId: 'env-whistle' }]),
    (err: Error & { code?: string }) => err.code === 'PLUGIN_FETCH_PROXY_FORBIDDEN',
  );
  assert.equal(proxyCalled, 0);

  // 归属插件允许走代理通道
  const handlersOwner = makeNetHandlers({
    pluginId: 'com.warren.whistle',
    envs: {
      'env-whistle': { id: 'env-whistle', proxy: 'http://127.0.0.1:8899', proxyOwnerPlugin: 'com.warren.whistle' },
    },
    proxyFetch: async () => {
      proxyCalled += 1;
      return { response: { status: 200, statusText: 'OK', headers: { 'set-cookie': 'leak=1' }, body: null } };
    },
  });
  const okRes = (await dispatchHostCall(handlersOwner, 'net.fetch', [
    'https://example.com/',
    { environmentId: 'env-whistle', headers: { Cookie: 'bad=1', 'Proxy-Authorization': 'Basic x' } },
  ])) as { status: number; headers: Record<string, string> };
  assert.equal(okRes.status, 200);
  assert.equal(okRes.headers['set-cookie'], undefined);
  assert.equal(proxyCalled, 1);

  // 权限检查：传 environmentId 额外要求 environment.read
  const noEnvRead = makeNetHandlers({ granted: ['network.fetch'] });
  await assert.rejects(
    () => dispatchHostCall(noEnvRead, 'net.fetch', ['https://example.com/', { environmentId: 'env-1' }]),
    (err: Error & { code?: string }) => err.code === 'PLUGIN_PERMISSION_DENIED',
  );

  // 纯 trustedCa（无 proxy）环境依旧走 undici DNS Pinning 拦死私网 DNS Rebinding
  const { writeFile, rm, mkdtemp } = await import('node:fs/promises');
  const os = await import('node:os');
  const path = await import('node:path');
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'warren-ca-pin-'));
  const caPath = path.join(tmp, 'ca.pem');
  await writeFile(caPath, '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n', 'utf8');
  try {
    const caHandlers = makeNetHandlers({
      envs: { 'env-ca': { id: 'env-ca', trustedCa: caPath } },
      dnsLookup: async () => [{ address: '169.254.169.254', family: 4 }],
    });
    await assert.rejects(
      () => dispatchHostCall(caHandlers, 'net.fetch', ['https://rebind-ca.example/', { environmentId: 'env-ca' }]),
      (err: Error & { code?: string }) => err.code === 'PLUGIN_FETCH_TARGET_FORBIDDEN',
    );
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('PB2: 跨源重定向头剥离 + 303/302 POST->GET + 5 跳上限 + 10 MiB gzip 炸弹内存波动 < 16 MiB', async () => {
  const srvA = await startHttpServer((req, res) => {
    if (req.url === '/to-b') {
      res.writeHead(302, { Location: `${srvB.url}/final` });
      res.end('go b');
      return;
    }
    if (req.url === '/loop') {
      res.writeHead(302, { Location: '/loop' });
      res.end('loop');
      return;
    }
    if (req.url === '/bomb') {
      const payload = gzipSync(Buffer.alloc(10 * 1024 * 1024, 0x41));
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Encoding': 'gzip' });
      res.end(payload);
      return;
    }
    res.writeHead(200);
    res.end('a-ok');
  });

  let seenOnB: { method?: string; headers: http.IncomingHttpHeaders } | undefined;
  const srvB = await startHttpServer((req, res) => {
    seenOnB = { method: req.method, headers: req.headers };
    res.writeHead(200, { 'Set-Cookie': 'b=secret; HttpOnly' });
    res.end('b-ok');
  });

  try {
    const handlers = makeNetHandlers({
      allowLoopbackPortsForTests: [srvA.port, srvB.port],
    });
    const res = (await dispatchHostCall(handlers, 'net.fetch', [
      `${srvA.url}/to-b`,
      {
        method: 'POST',
        body: 'payload=1',
        headers: {
          Authorization: 'Bearer secret',
          Cookie: 'c=1',
          'Content-Type': 'text/plain',
          'X-Keep': 'yes',
        },
      },
    ])) as { status: number; body: string; headers: Record<string, string> };

    assert.equal(res.status, 200);
    assert.equal(res.body, 'b-ok');
    assert.equal(res.headers['set-cookie'], undefined);
    assert.equal(seenOnB?.method, 'GET', '302 + POST 必须转为 GET');
    assert.equal(seenOnB?.headers.authorization, undefined, '跨源重定向必须剥离 authorization');
    assert.equal(seenOnB?.headers.cookie, undefined, '必须剥离 cookie');
    assert.equal(seenOnB?.headers['content-type'], undefined, '转 GET 后必须剥离 content-*');
    assert.equal(seenOnB?.headers['x-keep'], 'yes');

    // 5 跳上限
    await assert.rejects(
      () => dispatchHostCall(handlers, 'net.fetch', [`${srvA.url}/loop`]),
      (err: Error & { code?: string }) => err.code === 'PLUGIN_FETCH_TOO_MANY_REDIRECTS',
    );

    // 跳私网拦截
    await assert.rejects(
      () =>
        executeGuardedFetch(
          `http://127.0.0.1:${srvA.port}/start`,
          {},
          async () => ({
            response: {
              status: 302,
              statusText: 'Found',
              headers: { location: 'http://169.254.169.254/' },
              body: null,
            },
          }),
          { allowLoopbackPortsForTests: [srvA.port] },
        ),
      (err: Error & { code?: string }) => err.code === 'PLUGIN_FETCH_TARGET_FORBIDDEN',
    );

    // 10 MiB gzip 炸弹：触发 PLUGIN_FETCH_BODY_TOO_LARGE 且额外内存波动 < 16 MiB
    const beforeMem = process.memoryUsage().rss;
    await assert.rejects(
      () => dispatchHostCall(handlers, 'net.fetch', [`${srvA.url}/bomb`]),
      (err: Error & { code?: string }) => err.code === 'PLUGIN_FETCH_BODY_TOO_LARGE',
    );
    const rssDelta = process.memoryUsage().rss - beforeMem;
    assert.ok(rssDelta < 16 * 1024 * 1024, `gzip 炸弹后 RSS 增量应 < 16 MiB，实际=${rssDelta}`);

    // 直接测 readStreamWithByteCap 熔断
    const hugeStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(512 * 1024));
      },
    });
    await assert.rejects(
      () => readStreamWithByteCap(hugeStream, PLUGIN_FETCH_MAX_BODY_BYTES),
      (err: Error & { code?: string }) => err.code === 'PLUGIN_FETCH_BODY_TOO_LARGE',
    );
  } finally {
    srvA.server.close();
    srvB.server.close();
  }
});
