/**
 * E2E 本地回环靶场与网络夹具工厂（100% 绑定 `127.0.0.1:0`，零外网依赖）。
 *
 * 提供：
 * - HTTP 目标服：记录请求头 / Cookie / Body 与 `directTargetHits`（未经过代理标记头即计数）；
 * - 计数代理 A / B（支持 HTTP 转发与 CONNECT 隧道，注入 `x-from-env-proxy` / `x-via-env-proxy`）；
 * - 407 Basic Auth 代理（缺凭据返 407，错凭据返 407，正确凭据才转发）；
 * - 黑洞死代理（收到请求/隧道立即 destroy，确保 Fail-Closed）；
 * - 基于沙箱临时 `openssl` 签发的两套独立 CA + HTTPS 目标服（用于真实 TLS 双 CA 信任隔离实测，零私钥入库）。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { registerTrackedPort } from './e2e-harness.mjs';

/** @param {http.Server | https.Server} server */
function trackSockets(server) {
  /** @type {Set<import('node:stream').Duplex>} */
  const sockets = new Set();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  return async () => {
    for (const socket of sockets) {
      socket.destroy();
    }
    sockets.clear();
    await new Promise((resolve) => server.close(() => resolve(undefined)));
  };
}

/**
 * @param {http.Server | https.Server} server
 * @returns {Promise<number>}
 */
function listenLoopback(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('服务未分配有效的 TCP 端口'));
        return;
      }
      registerTrackedPort(addr.port);
      resolve(addr.port);
    });
  });
}

/** @param {http.IncomingMessage} req */
async function readBody(req) {
  /** @type {Buffer[]} */
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * @param {http.ServerResponse} res
 * @param {number} status
 * @param {unknown} payload
 * @param {Record<string, string>} [extraHeaders]
 */
function sendJson(res, status, payload, extraHeaders = {}) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...extraHeaders,
  });
  res.end(JSON.stringify(payload));
}

/**
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 * @param {string} baseUrl
 * @param {() => void} onSlowClose
 */
function handleTargetRoute(req, res, baseUrl, onSlowClose) {
  const reqUrl = new URL(req.url ?? '/', baseUrl);
  const pathName = reqUrl.pathname;

  if (pathName === '/redirect') {
    res.writeHead(302, {
      location: `${baseUrl}/final`,
      'set-cookie': 'leak=1; HttpOnly',
      'cache-control': 'no-store',
    });
    res.end('redirecting');
    return true;
  }

  if (pathName === '/set-cookie') {
    const key = reqUrl.searchParams.get('k') ?? 'e2e_cookie';
    const val = reqUrl.searchParams.get('v') ?? '1';
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'set-cookie': `${key}=${val}; Path=/; SameSite=Lax`,
      'cache-control': 'no-store',
    });
    res.end(JSON.stringify({ ok: true, set: `${key}=${val}` }));
    return true;
  }

  if (pathName === '/storage') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(
      '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>Storage Probe</title></head>' +
        '<body><h1>Storage Probe</h1><input id="dirty-input" type="text" placeholder="draft" /></body></html>',
    );
    return true;
  }

  if (pathName === '/dirty-form') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(
      '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>Dirty Form</title></head>' +
        '<body><form id="f"><input id="title" name="title" /><textarea id="body" name="body"></textarea>' +
        '<button id="save" type="submit">保存</button></form><div id="state">idle</div>' +
        '<script>document.getElementById("f").addEventListener("submit",e=>{e.preventDefault();' +
        'document.getElementById("state").textContent="submitted:"+document.getElementById("title").value;});</script>' +
        '</body></html>',
    );
    return true;
  }

  if (pathName === '/slow-stream') {
    res.writeHead(200, {
      'content-type': 'text/plain; charset=utf-8',
      'x-content-type-options': 'nosniff',
      'cache-control': 'no-store',
    });
    res.flushHeaders();
    res.write(`chunk-0-${'x'.repeat(4096)}`);
    const iv = setInterval(() => {
      if (!res.writableEnded && !res.destroyed) res.write('tick');
    }, 150);
    req.once('close', () => {
      clearInterval(iv);
      onSlowClose();
    });
    return true;
  }

  return false;
}

/**
 * 启动本地 HTTP 目标服，记录全部请求头/Cookie/Body 与未经过代理的直连计数 `directTargetHits`。
 */
export async function startTargetHttpServer() {
  /** @type {Array<{ method: string; path: string; headers: Record<string, string | string[] | undefined>; cookie: string; body: string; viaProxy: string }>} */
  const requests = [];
  let directTargetHits = 0;
  let slowStreamCloses = 0;
  let baseUrl = '';

  const server = http.createServer((req, res) => {
    void (async () => {
      try {
        const viaProxy = String(req.headers['x-from-env-proxy'] ?? '');
        if (!viaProxy) directTargetHits += 1;

        if (handleTargetRoute(req, res, baseUrl, () => (slowStreamCloses += 1))) {
          requests.push({
            method: req.method ?? 'GET',
            path: req.url ?? '/',
            headers: { ...req.headers },
            cookie: String(req.headers.cookie ?? ''),
            body: '',
            viaProxy,
          });
          return;
        }

        const body = await readBody(req);
        const record = {
          method: req.method ?? 'GET',
          path: req.url ?? '/',
          headers: { ...req.headers },
          cookie: String(req.headers.cookie ?? ''),
          body,
          viaProxy,
        };
        requests.push(record);

        if ((req.url ?? '').startsWith('/post-echo')) {
          sendJson(res, 200, {
            method: record.method,
            cookie: record.cookie || 'NO_COOKIE',
            customHeader: String(req.headers['x-post-custom'] ?? ''),
            injectedHeader: String(req.headers['x-net-rule-req'] ?? ''),
            viaProxy,
            body,
          });
          return;
        }

        sendJson(res, 200, {
          ok: true,
          path: record.path,
          cookie: record.cookie || 'NO_COOKIE',
          viaProxy,
          injectedHeader: String(req.headers['x-net-rule-req'] ?? ''),
        });
      } catch (err) {
        sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    })();
  });

  const closeServer = trackSockets(server);
  const port = await listenLoopback(server);
  baseUrl = `http://127.0.0.1:${port}`;

  return {
    server,
    port,
    url: baseUrl,
    get directTargetHits() {
      return directTargetHits;
    },
    get slowStreamCloses() {
      return slowStreamCloses;
    },
    requests,
    reset() {
      directTargetHits = 0;
      requests.length = 0;
    },
    close: closeServer,
  };
}

/**
 * 启动转发代理（支持 HTTP 请求转发 + HTTPS CONNECT 隧道），用于验证多代理切换与零直连。
 * @param {string} label
 */
export async function startCountingProxyServer(label) {
  let hits = 0;
  let connectHits = 0;
  /** @type {Set<net.Socket>} */
  const tunnels = new Set();

  const server = http.createServer((req, res) => {
    hits += 1;
    let target;
    try {
      target = new URL(req.url ?? '');
    } catch {
      res.writeHead(400);
      res.end('invalid proxy target');
      return;
    }
    const upstream = http.request(
      {
        host: target.hostname,
        port: target.port || 80,
        path: `${target.pathname}${target.search}`,
        method: req.method,
        headers: { ...req.headers, 'x-from-env-proxy': label },
      },
      (upRes) => {
        res.writeHead(upRes.statusCode ?? 200, { ...upRes.headers, 'x-via-env-proxy': label });
        upRes.pipe(res);
      },
    );
    upstream.on('error', (err) => {
      if (!res.headersSent) res.writeHead(502);
      res.end(err.message);
    });
    req.pipe(upstream);
  });

  server.on('connect', (req, clientSocket, head) => {
    connectHits += 1;
    const [host = '127.0.0.1', portRaw = '443'] = String(req.url ?? '').split(':');
    const port = Number(portRaw);
    const upstream = net.connect(port, host, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    tunnels.add(upstream);
    const drop = () => {
      tunnels.delete(upstream);
      upstream.destroy();
      clientSocket.destroy();
    };
    upstream.on('error', drop);
    clientSocket.on('error', drop);
    upstream.once('close', () => tunnels.delete(upstream));
  });

  const closeServer = trackSockets(server);
  const port = await listenLoopback(server);

  return {
    label,
    server,
    port,
    url: `http://127.0.0.1:${port}`,
    get hits() {
      return hits;
    },
    get connectHits() {
      return connectHits;
    },
    reset() {
      hits = 0;
      connectHits = 0;
    },
    async close() {
      for (const s of tunnels) s.destroy();
      tunnels.clear();
      await closeServer();
    },
  };
}

/**
 * 启动 407 Basic Auth 代理。
 * @param {{ user: string; pass: string }} creds
 */
export async function startAuthProxyServer(creds) {
  let hits = 0;
  let deniedCount = 0;
  let allowedCount = 0;
  const expected = `Basic ${Buffer.from(`${creds.user}:${creds.pass}`, 'utf8').toString('base64')}`;

  const server = http.createServer((req, res) => {
    hits += 1;
    const authHeader = String(req.headers['proxy-authorization'] ?? '');
    if (authHeader !== expected) {
      deniedCount += 1;
      res.writeHead(407, { 'proxy-authenticate': 'Basic realm="warren-e2e"' });
      res.end('proxy authentication required');
      return;
    }
    allowedCount += 1;
    let target;
    try {
      target = new URL(req.url ?? '');
    } catch {
      res.writeHead(400);
      res.end('invalid target');
      return;
    }
    const headers = { ...req.headers, 'x-from-env-proxy': 'auth-proxy' };
    delete headers['proxy-authorization'];
    const upstream = http.request(
      {
        host: target.hostname,
        port: target.port || 80,
        path: `${target.pathname}${target.search}`,
        method: req.method,
        headers,
      },
      (upRes) => {
        res.writeHead(upRes.statusCode ?? 200, { ...upRes.headers, 'x-via-auth-proxy': 'yes' });
        upRes.pipe(res);
      },
    );
    upstream.on('error', (err) => {
      if (!res.headersSent) res.writeHead(502);
      res.end(err.message);
    });
    req.pipe(upstream);
  });

  const closeServer = trackSockets(server);
  const port = await listenLoopback(server);

  return {
    server,
    port,
    url: `http://127.0.0.1:${port}`,
    proxyUrlWithCreds: `http://${encodeURIComponent(creds.user)}:${encodeURIComponent(creds.pass)}@127.0.0.1:${port}`,
    get hits() {
      return hits;
    },
    get deniedCount() {
      return deniedCount;
    },
    get allowedCount() {
      return allowedCount;
    },
    close: closeServer,
  };
}

/**
 * 启动黑洞死代理：接受请求/隧道后立即断开，确保 Fail-Closed 且零转发到目标服。
 */
export async function startBlackholeProxyServer() {
  let droppedHits = 0;
  const server = http.createServer((req, res) => {
    droppedHits += 1;
    res.destroy();
    req.destroy();
  });
  server.on('connect', (_req, socket) => {
    droppedHits += 1;
    socket.destroy();
  });
  const closeServer = trackSockets(server);
  const port = await listenLoopback(server);
  return {
    server,
    port,
    url: `http://127.0.0.1:${port}`,
    get droppedHits() {
      return droppedHits;
    },
    close: closeServer,
  };
}

function resolveOpensslBin() {
  if (process.env.OPENSSL_BIN) return process.env.OPENSSL_BIN;
  for (const candidate of ['/opt/homebrew/bin/openssl', '/usr/local/bin/openssl', '/usr/bin/openssl']) {
    if (existsSync(candidate)) return candidate;
  }
  return 'openssl';
}

/**
 * 在隔离临时目录中通过 `openssl` 生成 CA + 叶子证书（带 SAN `IP:127.0.0.1,DNS:localhost`），
 * 不向仓库提交任何私钥文件。
 * @param {string} outDir
 * @param {string} label
 */
function generateCaAndLeaf(outDir, label) {
  const dir = path.join(outDir, label);
  mkdirSync(dir, { recursive: true });
  const opensslBin = resolveOpensslBin();
  const caKey = path.join(dir, 'ca-key.pem');
  const caCert = path.join(dir, 'ca.pem');
  const leafKey = path.join(dir, 'leaf-key.pem');
  const leafCsr = path.join(dir, 'leaf.csr');
  const leafCert = path.join(dir, 'leaf.pem');
  const extFile = path.join(dir, 'leaf.ext');

  execFileSync(opensslBin, ['genrsa', '-out', caKey, '2048'], { stdio: 'ignore' });
  execFileSync(
    opensslBin,
    [
      'req',
      '-x509',
      '-new',
      '-nodes',
      '-key',
      caKey,
      '-sha256',
      '-days',
      '7',
      '-subj',
      `/CN=warren-e2e-${label}`,
      '-out',
      caCert,
    ],
    { stdio: 'ignore' },
  );
  execFileSync(opensslBin, ['genrsa', '-out', leafKey, '2048'], { stdio: 'ignore' });
  execFileSync(opensslBin, ['req', '-new', '-key', leafKey, '-subj', `/CN=127.0.0.1`, '-out', leafCsr], {
    stdio: 'ignore',
  });
  writeFileSync(extFile, 'subjectAltName=IP:127.0.0.1,DNS:localhost\nbasicConstraints=CA:FALSE\n', 'utf8');
  execFileSync(
    opensslBin,
    [
      'x509',
      '-req',
      '-in',
      leafCsr,
      '-CA',
      caCert,
      '-CAkey',
      caKey,
      '-CAcreateserial',
      '-out',
      leafCert,
      '-days',
      '7',
      '-sha256',
      '-extfile',
      extFile,
    ],
    { stdio: 'ignore' },
  );

  return {
    caPem: readFileSync(caCert, 'utf8'),
    leafPem: readFileSync(leafCert, 'utf8'),
    leafKeyPem: readFileSync(leafKey, 'utf8'),
    caPath: caCert,
  };
}

/**
 * 启动基于两套独立自签 CA 的本地 HTTPS 目标服，用于验证单环境 `trustedCa` 隔离。
 * @param {string} certTmpDir
 */
export async function startDualCaHttpsServers(certTmpDir) {
  const caA = generateCaAndLeaf(certTmpDir, 'ca-a');
  const caB = generateCaAndLeaf(certTmpDir, 'ca-b');

  /**
   * @param {string} label
   * @param {{ leafKeyPem: string; leafPem: string }} pair
   */
  const startOne = async (label, pair) => {
    const server = https.createServer({ key: pair.leafKeyPem, cert: pair.leafPem }, (req, res) => {
      sendJson(res, 200, { ok: true, server: label, path: req.url ?? '/' });
    });
    const closeServer = trackSockets(server);
    const port = await listenLoopback(server);
    return { port, url: `https://127.0.0.1:${port}`, close: closeServer };
  };

  const serverA = await startOne('ca-a', caA);
  const serverB = await startOne('ca-b', caB);

  return {
    caA: { pem: caA.caPem, leafPem: caA.leafPem, path: caA.caPath, server: serverA },
    caB: { pem: caB.caPem, leafPem: caB.leafPem, path: caB.caPath, server: serverB },
    async close() {
      await Promise.all([serverA.close(), serverB.close()]);
    },
  };
}
