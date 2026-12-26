'use strict';

/**
 * Whistle LAN 模式进程内物理级防 SSRF 与凭据隐藏守卫（CJS，运行于 Whistle 子进程内）。
 *
 * 彻底免疫：
 * - X-Forwarded-For / X-Real-IP 伪造（只认 req.socket.remoteAddress 真实 TCP 地址）；
 * - 用户或 Agent 规则 `* disable://abort`（在 Express 与 Whistle server 事件之前硬拒）；
 * - 非标 IP（十进制 / 十六进制 / 八进制 / IPv4-mapped IPv6 / DNS 重绑定指向回环或 IMDS）；
 * - 宿主机自身网卡 IP 横向穿透（仅放行带 Basic Auth / specialAuth 的直接 Web UI 请求）；
 * - CLI argv `-n`/`-w` 凭据泄露（通过 0o600 auth.json + config.cjs 在进程内注入）。
 */
const { AsyncLocalStorage } = require('node:async_hooks');
const crypto = require('node:crypto');
const dns = require('node:dns');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const { isBlockedIp, normalizeNonStandardIpv4, stripHostFormatting } = require('./ip-cidr-guard.cjs');

const LOOPBACK_ADDRS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const BLOCKED_HOST_EXACT = new Set([
  'localhost',
  'metadata.google.internal',
  'metadata',
  'whistlejs.com',
  'wproxy.org',
  'rootca.pro',
]);
const BLOCKED_HOST_SUFFIXES = ['.localhost', '.whistlejs.com', '.wproxy.org', '.rootca.pro'];
const SOCKET_PATCH_SYMBOL = Symbol.for('warren.whistle.lanGuardSocketPatched');
const SERVER_HOOK_SYMBOL = Symbol.for('warren.whistle.lanGuardServerHooked');
const ALS_SYMBOL = Symbol.for('warren.whistle.lanGuardAls');

const guardAls = globalThis[ALS_SYMBOL] || (globalThis[ALS_SYMBOL] = new AsyncLocalStorage());

function timingSafeEquals(a, b) {
  const left = Buffer.from(String(a || ''), 'utf8');
  const right = Buffer.from(String(b || ''), 'utf8');
  if (!left.length || left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

function isLoopbackRemoteAddress(remoteAddress) {
  if (typeof remoteAddress !== 'string') return false;
  return LOOPBACK_ADDRS.has(remoteAddress.trim().toLowerCase());
}

function collectHostLanIps() {
  const ips = new Set();
  const ifaces = os.networkInterfaces();
  for (const list of Object.values(ifaces)) {
    if (!Array.isArray(list)) continue;
    for (const info of list) {
      if (!info || !info.address) continue;
      const addr = stripHostFormatting(info.address);
      if (addr) ips.add(addr);
    }
  }
  return ips;
}

function isBlockedHostname(rawHost) {
  const host = stripHostFormatting(rawHost);
  if (!host) return false;
  if (BLOCKED_HOST_EXACT.has(host)) return true;
  for (const suffix of BLOCKED_HOST_SUFFIXES) {
    if (host.endsWith(suffix)) return true;
  }
  return false;
}

function extractHostAndPortFromTarget(rawTarget) {
  const str = String(rawTarget || '').trim();
  if (!str) return { host: '', port: '' };
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(str) ? str : `http://${str}`;
  if (typeof URL.canParse === 'function' && URL.canParse(candidate)) {
    const parsed = new URL(candidate);
    return { host: stripHostFormatting(parsed.hostname), port: parsed.port || '' };
  }
  // Fallback for unusual authority forms like [::1]:8080 or host:port
  const ipv6Match = /^\[([^\]]+)\](?::(\d+))?$/.exec(str);
  if (ipv6Match) return { host: stripHostFormatting(ipv6Match[1]), port: ipv6Match[2] || '' };
  const colonIdx = str.lastIndexOf(':');
  if (colonIdx > 0 && str.indexOf(':') === colonIdx) {
    return { host: stripHostFormatting(str.slice(0, colonIdx)), port: str.slice(colonIdx + 1) };
  }
  return { host: stripHostFormatting(str), port: '' };
}

function checkBlockedTargetSync(rawTarget, ownLanIps) {
  const { host } = extractHostAndPortFromTarget(rawTarget);
  if (!host) return { blocked: false, host: '', reason: '' };
  if (isBlockedHostname(host)) {
    return { blocked: true, host, reason: 'blocked-hostname' };
  }
  const normalizedV4 = normalizeNonStandardIpv4(host);
  const ipCandidate = normalizedV4 || host;
  if (isBlockedIp(ipCandidate, ownLanIps)) {
    return { blocked: true, host: ipCandidate, reason: 'blocked-ip' };
  }
  return { blocked: false, host: ipCandidate, reason: '' };
}

function normalizeLookupEntries(results, family) {
  if (Array.isArray(results)) return results;
  if (!results) return [];
  return [{ address: results, family: family || net.isIP(results) || 0 }];
}

function checkBlockedTargetWithDns(rawTarget, ownLanIps) {
  const syncRes = checkBlockedTargetSync(rawTarget, ownLanIps);
  if (syncRes.blocked) return Promise.resolve(syncRes);
  const host = syncRes.host;
  if (!host || net.isIP(host)) return Promise.resolve(syncRes);
  return new Promise((resolve) => {
    dns.lookup(host, { all: true }, (err, results, family) => {
      if (err) {
        resolve({ blocked: true, host, reason: 'dns-lookup-failed' });
        return;
      }
      const entries = normalizeLookupEntries(results, family);
      if (!entries.length) {
        resolve({ blocked: true, host, reason: 'dns-lookup-empty' });
        return;
      }
      for (const entry of entries) {
        if (!entry || !entry.address || isBlockedIp(entry.address, ownLanIps)) {
          resolve({ blocked: true, host: entry?.address || host, reason: 'blocked-dns-ip' });
          return;
        }
      }
      resolve({ blocked: false, host, reason: '' });
    });
  });
}

function isDirectWebUiRequest(req, whistlePort) {
  if (!req || req.method === 'CONNECT') return false;
  const rawUrl = String(req.url || '');
  if (!rawUrl.startsWith('/')) return false;
  if (rawUrl.startsWith('//')) return false;
  const hostHeader = String(req.headers?.host || '').trim();
  if (!hostHeader) return true;
  const { port } = extractHostAndPortFromTarget(hostHeader);
  const effectivePort = port ? Number(port) : 80;
  return effectivePort === Number(whistlePort);
}

function parseBasicAuthHeader(header) {
  if (typeof header !== 'string' || !/^Basic\s+/i.test(header)) return null;
  const raw = header.replace(/^Basic\s+/i, '').trim();
  if (!raw || !/^[A-Za-z0-9+/=]+$/.test(raw)) return null;
  const decoded = Buffer.from(raw, 'base64').toString('utf8');
  const idx = decoded.indexOf(':');
  if (idx < 0) return null;
  return { username: decoded.slice(0, idx), password: decoded.slice(idx + 1) };
}

function isAuthorizedWebUiRequest(req, creds) {
  if (!creds) return true;
  const specialHeader = req.headers?.['x-whistle-special-auth'];
  if (creds.specialAuth && typeof specialHeader === 'string' && timingSafeEquals(specialHeader, creds.specialAuth)) {
    return true;
  }
  const auth = parseBasicAuthHeader(req.headers?.authorization || req.headers?.['proxy-authorization']);
  if (
    auth &&
    creds.username &&
    creds.password &&
    timingSafeEquals(auth.username, creds.username) &&
    timingSafeEquals(auth.password, creds.password)
  ) {
    return true;
  }
  return false;
}

/** 正向代理鉴权：仅认 proxy-authorization 与 x-whistle-special-auth，严禁读取上游 authorization。 */
function isAuthorizedProxyRequest(req, creds) {
  if (!creds) return true;
  const specialHeader = req.headers?.['x-whistle-special-auth'];
  if (creds.specialAuth && typeof specialHeader === 'string' && timingSafeEquals(specialHeader, creds.specialAuth)) {
    return true;
  }
  const auth = parseBasicAuthHeader(req.headers?.['proxy-authorization']);
  if (
    auth &&
    creds.username &&
    creds.password &&
    timingSafeEquals(auth.username, creds.username) &&
    timingSafeEquals(auth.password, creds.password)
  ) {
    return true;
  }
  return false;
}

function sendProxyAuthRequiredHttp(res) {
  if (res.headersSent || res.writableEnded) {
    res.destroy?.();
    return;
  }
  const body = 'Proxy Authentication Required';
  res.writeHead(407, {
    'proxy-authenticate': 'Basic realm="Warren Whistle Proxy"',
    'content-type': 'text/plain; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    connection: 'close',
  });
  res.end(body);
}

function sendProxyAuthRequiredSocket(socket) {
  if (!socket || socket.destroyed) return;
  try {
    socket.write(
      'HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="Warren Whistle Proxy"\r\nConnection: close\r\n\r\n',
    );
  } finally {
    socket.destroy();
  }
}

function sendForbiddenHttp(res, reason) {
  if (res.headersSent || res.writableEnded) {
    res.destroy?.();
    return;
  }
  const body = JSON.stringify({
    ec: 403,
    code: 'WARREN_LAN_SSRF_BLOCKED',
    message: `LAN proxy blocked request to restricted target (${reason})`,
  });
  res.writeHead(403, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    connection: 'close',
  });
  res.end(body);
}

function sendForbiddenSocket(socket) {
  if (!socket || socket.destroyed) return;
  try {
    socket.write(
      'HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain; charset=utf-8\r\nConnection: close\r\n\r\nWARREN_LAN_SSRF_BLOCKED\n',
    );
  } finally {
    socket.destroy();
  }
}

function sendUnauthorizedHttp(res) {
  if (res.headersSent || res.writableEnded) {
    res.destroy?.();
    return;
  }
  const body = 'Authentication required';
  res.writeHead(401, {
    'www-authenticate': 'Basic realm="Warren Whistle Proxy"',
    'content-type': 'text/plain; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function normalizeSocketConnectArgs(args) {
  const first = args[0];
  if (Array.isArray(first)) {
    if (!first[0] || typeof first[0] !== 'object') return { isIpc: false, opts: null, cb: undefined, isArray: true };
    return { isIpc: Boolean(first[0].path), opts: { ...first[0] }, cb: first[1], isArray: true };
  }
  if (first && typeof first === 'object') {
    return { isIpc: Boolean(first.path), opts: { ...first }, cb: args[1], isArray: false };
  }
  if (typeof first === 'string' && !/^\d+$/.test(first)) {
    return { isIpc: true, opts: null, cb: undefined, isArray: false };
  }
  const port = Number(first);
  if (!Number.isFinite(port)) return { isIpc: false, opts: null, cb: undefined, isArray: false };
  const second = args[1];
  const cb = typeof second === 'function' ? second : typeof args[2] === 'function' ? args[2] : undefined;
  const host = typeof second === 'string' && second.trim() ? second : '127.0.0.1';
  return { isIpc: false, opts: { port, host }, cb, isArray: false };
}

function createGuardedLookup(origLookup) {
  return function guardedLookup(hostname, lookupOpts, cb) {
    let normOpts = lookupOpts;
    let callback = cb;
    if (typeof normOpts === 'function') {
      callback = normOpts;
      normOpts = {};
    }
    const wantAll = Boolean(normOpts && typeof normOpts === 'object' && normOpts.all);
    const safeOpts = normOpts && typeof normOpts === 'object' ? { ...normOpts, all: true } : { all: true };
    // 动态读取 dns.lookup，确保运行期替换（DNS 重绑定测试或代理层 hook）实时生效
    const baseLookup = typeof origLookup === 'function' ? origLookup : dns.lookup;
    const currentOwnIps = collectHostLanIps();
    return baseLookup.call(dns, hostname, safeOpts, (err, results, family) => {
      if (err) {
        callback(err);
        return;
      }
      const entries = normalizeLookupEntries(results, family);
      if (!entries.length) {
        callback(
          Object.assign(new Error('WARREN_LAN_SSRF_BLOCKED: outbound DNS resolved no addresses'), {
            code: 'WARREN_LAN_SSRF_BLOCKED',
          }),
        );
        return;
      }
      for (const entry of entries) {
        if (!entry || !entry.address || isBlockedIp(entry.address, currentOwnIps)) {
          callback(
            Object.assign(
              new Error(`WARREN_LAN_SSRF_BLOCKED: outbound DNS resolved blocked IP (${entry?.address || 'empty'})`),
              { code: 'WARREN_LAN_SSRF_BLOCKED' },
            ),
          );
          return;
        }
      }
      if (wantAll) {
        callback(null, entries);
        return;
      }
      callback(null, entries[0].address, entries[0].family);
    });
  };
}

function installOutboundSocketPatch() {
  if (net.Socket.prototype[SOCKET_PATCH_SYMBOL]) return;
  const origConnect = net.Socket.prototype.connect;
  function guardedConnect(...args) {
    const store = guardAls.getStore();
    if (store && store.nonLoopback === true) {
      const normalized = normalizeSocketConnectArgs(args);
      if (!normalized.isIpc && normalized.opts) {
        const opts = normalized.opts;
        const effectiveHost =
          typeof opts.host === 'string' && opts.host.trim()
            ? opts.host
            : typeof opts.hostname === 'string' && opts.hostname.trim()
              ? opts.hostname
              : '127.0.0.1';
        opts.host = effectiveHost;
        const ownLanIps = collectHostLanIps();
        const check = checkBlockedTargetSync(effectiveHost, ownLanIps);
        if (check.blocked) {
          const err = Object.assign(new Error(`WARREN_LAN_SSRF_BLOCKED: outbound connect blocked (${check.reason})`), {
            code: 'WARREN_LAN_SSRF_BLOCKED',
          });
          process.nextTick(() => this.destroy(err));
          return this;
        }
        if (!net.isIP(stripHostFormatting(effectiveHost))) {
          opts.lookup = createGuardedLookup(opts.lookup);
        }
        const nextArgs = normalized.isArray
          ? [normalized.cb ? [opts, normalized.cb] : [opts]]
          : normalized.cb
            ? [opts, normalized.cb]
            : [opts];
        return origConnect.apply(this, nextArgs);
      }
    }
    return origConnect.apply(this, args);
  }
  net.Socket.prototype.connect = guardedConnect;
  net.Socket.prototype[SOCKET_PATCH_SYMBOL] = true;
}

function runNonLoopbackGuarded({ server, listeners, args, req, res, socket, target, creds, isSocket }) {
  const ownLanIps = collectHostLanIps();
  const syncCheck = checkBlockedTargetSync(target, ownLanIps);
  if (syncCheck.blocked) {
    if (isSocket) sendForbiddenSocket(socket);
    else sendForbiddenHttp(res, syncCheck.reason);
    return;
  }
  if (!isAuthorizedProxyRequest(req, creds)) {
    if (isSocket) sendProxyAuthRequiredSocket(socket);
    else sendProxyAuthRequiredHttp(res);
    return;
  }
  const pausable = isSocket ? socket : req;
  if (pausable && typeof pausable.pause === 'function') pausable.pause();
  checkBlockedTargetWithDns(target, ownLanIps).then((dnsCheck) => {
    if (dnsCheck.blocked) {
      if (isSocket) sendForbiddenSocket(socket);
      else sendForbiddenHttp(res, dnsCheck.reason);
      return;
    }
    guardAls.run({ nonLoopback: true }, () => {
      for (const fn of listeners) fn.apply(server, args);
      if (pausable && typeof pausable.resume === 'function') pausable.resume();
    });
  });
}

function wrapServerEvents(server, whistlePort, creds) {
  if (!server || server[SERVER_HOOK_SYMBOL]) return;
  server[SERVER_HOOK_SYMBOL] = true;

  const origReqListeners = server.listeners('request');
  server.removeAllListeners('request');
  server.on('request', function lanGuardedRequest(req, res) {
    // 严格只认物理 TCP remoteAddress，完全忽略 X-Forwarded-For / X-Real-IP 等任何 HTTP 头
    if (isLoopbackRemoteAddress(req.socket && req.socket.remoteAddress)) {
      guardAls.run({ nonLoopback: false }, () => {
        for (const fn of origReqListeners) fn.call(server, req, res);
      });
      return;
    }
    if (isDirectWebUiRequest(req, whistlePort)) {
      if (!isAuthorizedWebUiRequest(req, creds)) {
        sendUnauthorizedHttp(res);
        return;
      }
      guardAls.run({ nonLoopback: false }, () => {
        for (const fn of origReqListeners) fn.call(server, req, res);
      });
      return;
    }
    runNonLoopbackGuarded({
      server,
      listeners: origReqListeners,
      args: [req, res],
      req,
      res,
      socket: null,
      target: String(req.url || ''),
      creds,
      isSocket: false,
    });
  });

  const origConnectListeners = server.listeners('connect');
  server.removeAllListeners('connect');
  server.on('connect', function lanGuardedConnect(req, socket, head) {
    if (isLoopbackRemoteAddress(socket && socket.remoteAddress)) {
      guardAls.run({ nonLoopback: false }, () => {
        for (const fn of origConnectListeners) fn.call(server, req, socket, head);
      });
      return;
    }
    runNonLoopbackGuarded({
      server,
      listeners: origConnectListeners,
      args: [req, socket, head],
      req,
      res: null,
      socket,
      target: String(req.url || req.headers?.host || ''),
      creds,
      isSocket: true,
    });
  });

  const origUpgradeListeners = server.listeners('upgrade');
  server.removeAllListeners('upgrade');
  server.on('upgrade', function lanGuardedUpgrade(req, socket, head) {
    if (isLoopbackRemoteAddress(socket && socket.remoteAddress)) {
      guardAls.run({ nonLoopback: false }, () => {
        for (const fn of origUpgradeListeners) fn.call(server, req, socket, head);
      });
      return;
    }
    if (isDirectWebUiRequest(req, whistlePort)) {
      if (!isAuthorizedWebUiRequest(req, creds)) {
        socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      guardAls.run({ nonLoopback: false }, () => {
        for (const fn of origUpgradeListeners) fn.call(server, req, socket, head);
      });
      return;
    }
    runNonLoopbackGuarded({
      server,
      listeners: origUpgradeListeners,
      args: [req, socket, head],
      req,
      res: null,
      socket,
      target: String(req.url || req.headers?.host || ''),
      creds,
      isSocket: true,
    });
  });
}

function lanExpressMiddleware(req, res, next) {
  if (isLoopbackRemoteAddress(req.socket && req.socket.remoteAddress)) {
    next();
    return;
  }
  const port = this && this.config ? this.config.port : 0;
  if (isDirectWebUiRequest(req, port)) {
    next();
    return;
  }
  const ownLanIps = collectHostLanIps();
  const check = checkBlockedTargetSync(req.url || req.headers?.host || '', ownLanIps);
  if (check.blocked) {
    sendForbiddenHttp(res, check.reason);
    return;
  }
  next();
}

function createLanGuardConfig(opts) {
  const authFile = opts && opts.authFile ? String(opts.authFile) : '';
  const port = Number(opts && opts.port) || 0;
  const middlewarePath = opts && opts.middlewarePath ? String(opts.middlewarePath) : __filename;
  let creds = { username: '', password: '', specialAuth: '' };
  if (authFile && fs.existsSync(authFile)) {
    const parsed = JSON.parse(fs.readFileSync(authFile, 'utf8'));
    creds = {
      username: typeof parsed.username === 'string' ? parsed.username : '',
      password: typeof parsed.password === 'string' ? parsed.password : '',
      specialAuth: typeof parsed.specialAuth === 'string' ? parsed.specialAuth : '',
    };
  }

  installOutboundSocketPatch();
  process.once('whistleStarted', (proxyEvents) => {
    const activePort = port || Number(proxyEvents?.config?.port) || 0;
    wrapServerEvents(proxyEvents && proxyEvents.server, activePort, creds);
    if (proxyEvents && proxyEvents.httpServer) {
      wrapServerEvents(proxyEvents.httpServer, activePort, creds);
    }
    if (proxyEvents && proxyEvents.httpsServer) {
      wrapServerEvents(proxyEvents.httpsServer, activePort, creds);
    }
  });

  return {
    // 凭据仅驻留父进程闭包内存，绝不挂到 Whistle config 上，防止 pfork 序列化进子进程 ps argv
    // Whistle config.js:904 要求 middlewares 为字符串路径
    middlewares: middlewarePath,
    uiMiddleware(req, res, next) {
      if (!isAuthorizedWebUiRequest(req, creds)) {
        sendUnauthorizedHttp(res);
        return;
      }
      next();
    },
  };
}

Object.assign(lanExpressMiddleware, {
  createLanGuardConfig,
  isLoopbackRemoteAddress,
  isBlockedHostname,
  isBlockedIp,
  checkBlockedTargetSync,
  checkBlockedTargetWithDns,
  isDirectWebUiRequest,
  isAuthorizedProxyRequest,
  collectHostLanIps,
  wrapServerEvents,
});

module.exports = lanExpressMiddleware;
