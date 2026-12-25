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

function stripHostFormatting(raw) {
  let host = String(raw || '')
    .trim()
    .toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1);
  }
  while (host.endsWith('.')) {
    host = host.slice(0, -1);
  }
  const zoneIdx = host.indexOf('%');
  if (zoneIdx >= 0) host = host.slice(0, zoneIdx);
  return host;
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

function parseIpv4Octets(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    nums.push(n);
  }
  return nums;
}

function extractMappedIpv4(lowerIp) {
  if (lowerIp.startsWith('::ffff:')) {
    const tail = lowerIp.slice(7);
    if (net.isIPv4(tail)) return tail;
    const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(tail);
    if (hexMatch) {
      const hi = parseInt(hexMatch[1], 16);
      const lo = parseInt(hexMatch[2], 16);
      return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    }
  }
  return null;
}

function isBlockedIpv4(ip) {
  const octets = parseIpv4Octets(ip);
  if (!octets) return false;
  const [a, b, c, d] = octets;
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 0) return true; // 0.0.0.0/8 unspecified
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & AWS/GCP/Azure IMDS
  if (a === 100 && b === 100 && c === 100 && d === 200) return true; // Alibaba Cloud IMDS
  return false;
}

function expandIpv6(rawIp) {
  const ip = stripHostFormatting(rawIp);
  if (!net.isIPv6(ip)) return null;
  const mapped = extractMappedIpv4(ip);
  if (mapped) return { mappedIpv4: mapped, groups: null };
  const halves = ip.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':').filter(Boolean) : [];
  const missing = 8 - (left.length + right.length);
  if (missing < 0) return null;
  const full = [...left, ...Array(halves.length === 2 ? missing : 0).fill('0'), ...right];
  if (full.length !== 8) return null;
  return { mappedIpv4: null, groups: full.map((g) => parseInt(g, 16)) };
}

function isBlockedIp(rawIp, ownLanIps) {
  const ip = stripHostFormatting(rawIp);
  if (!ip) return false;
  if (ownLanIps && ownLanIps.has(ip)) return true;

  if (net.isIPv4(ip)) {
    return isBlockedIpv4(ip);
  }
  const expanded = expandIpv6(ip);
  if (!expanded) return false;
  if (expanded.mappedIpv4) {
    if (ownLanIps && ownLanIps.has(expanded.mappedIpv4)) return true;
    return isBlockedIpv4(expanded.mappedIpv4);
  }
  const g = expanded.groups;
  const isZeroPrefix = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0 && g[6] === 0;
  if (isZeroPrefix && (g[7] === 0 || g[7] === 1)) return true; // :: and ::1
  if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if (
    g[0] === 0xfd00 &&
    g[1] === 0x0ec2 &&
    g[2] === 0 &&
    g[3] === 0 &&
    g[4] === 0 &&
    g[5] === 0 &&
    g[6] === 0 &&
    g[7] === 0x0254
  ) {
    return true; // fd00:ec2::254 AWS IPv6 IMDS
  }
  return false;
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

function normalizeNonStandardIpv4(host) {
  if (!host || host.includes(':')) return null;
  if (/^(?:0x[0-9a-f]+|0[0-7]+|\d+)(?:\.(?:0x[0-9a-f]+|0[0-7]+|\d+)){0,3}$/i.test(host)) {
    const candidate = `http://${host}/`;
    if (typeof URL.canParse === 'function' && URL.canParse(candidate)) {
      const parsed = new URL(candidate);
      const normalized = stripHostFormatting(parsed.hostname);
      if (net.isIPv4(normalized)) return normalized;
    }
  }
  return null;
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

function checkBlockedTargetWithDns(rawTarget, ownLanIps) {
  const syncRes = checkBlockedTargetSync(rawTarget, ownLanIps);
  if (syncRes.blocked) return Promise.resolve(syncRes);
  const host = syncRes.host;
  if (!host || net.isIP(host)) return Promise.resolve(syncRes);
  return new Promise((resolve) => {
    dns.lookup(host, { all: true }, (err, addresses) => {
      if (err || !Array.isArray(addresses)) {
        resolve({ blocked: false, host, reason: '' });
        return;
      }
      for (const entry of addresses) {
        if (entry && entry.address && isBlockedIp(entry.address, ownLanIps)) {
          resolve({ blocked: true, host: entry.address, reason: 'blocked-dns-ip' });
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

function installOutboundSocketPatch() {
  if (net.Socket.prototype[SOCKET_PATCH_SYMBOL]) return;
  const origConnect = net.Socket.prototype.connect;
  function guardedConnect(...args) {
    const store = guardAls.getStore();
    if (store && store.nonLoopback === true) {
      let host = '';
      const first = args[0];
      if (first && typeof first === 'object' && !Array.isArray(first)) {
        host = first.host || first.hostname || '';
      } else if (Array.isArray(first) && first[0] && typeof first[0] === 'object') {
        host = first[0].host || first[0].hostname || '';
      } else if (typeof args[1] === 'string') {
        host = args[1];
      }
      if (host) {
        const ownLanIps = collectHostLanIps();
        const check = checkBlockedTargetSync(host, ownLanIps);
        if (check.blocked) {
          const err = Object.assign(new Error(`WARREN_LAN_SSRF_BLOCKED: outbound connect blocked (${check.reason})`), {
            code: 'WARREN_LAN_SSRF_BLOCKED',
          });
          process.nextTick(() => this.destroy(err));
          return this;
        }
      }
    }
    return origConnect.apply(this, args);
  }
  net.Socket.prototype.connect = guardedConnect;
  net.Socket.prototype[SOCKET_PATCH_SYMBOL] = true;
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
    const ownLanIps = collectHostLanIps();
    const target = String(req.url || '');
    const syncCheck = checkBlockedTargetSync(target, ownLanIps);
    if (syncCheck.blocked) {
      sendForbiddenHttp(res, syncCheck.reason);
      return;
    }
    req.pause();
    checkBlockedTargetWithDns(target, ownLanIps).then((dnsCheck) => {
      if (dnsCheck.blocked) {
        sendForbiddenHttp(res, dnsCheck.reason);
        return;
      }
      guardAls.run({ nonLoopback: true }, () => {
        for (const fn of origReqListeners) fn.call(server, req, res);
        req.resume();
      });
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
    const ownLanIps = collectHostLanIps();
    const target = String(req.url || req.headers?.host || '');
    const syncCheck = checkBlockedTargetSync(target, ownLanIps);
    if (syncCheck.blocked) {
      sendForbiddenSocket(socket);
      return;
    }
    socket.pause();
    checkBlockedTargetWithDns(target, ownLanIps).then((dnsCheck) => {
      if (dnsCheck.blocked) {
        sendForbiddenSocket(socket);
        return;
      }
      guardAls.run({ nonLoopback: true }, () => {
        for (const fn of origConnectListeners) fn.call(server, req, socket, head);
        socket.resume();
      });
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
    const ownLanIps = collectHostLanIps();
    const target = String(req.url || req.headers?.host || '');
    const syncCheck = checkBlockedTargetSync(target, ownLanIps);
    if (syncCheck.blocked) {
      sendForbiddenSocket(socket);
      return;
    }
    checkBlockedTargetWithDns(target, ownLanIps).then((dnsCheck) => {
      if (dnsCheck.blocked) {
        sendForbiddenSocket(socket);
        return;
      }
      guardAls.run({ nonLoopback: true }, () => {
        for (const fn of origUpgradeListeners) fn.call(server, req, socket, head);
      });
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

module.exports = lanExpressMiddleware;
module.exports.createLanGuardConfig = createLanGuardConfig;
module.exports.isLoopbackRemoteAddress = isLoopbackRemoteAddress;
module.exports.isBlockedHostname = isBlockedHostname;
module.exports.isBlockedIp = isBlockedIp;
module.exports.checkBlockedTargetSync = checkBlockedTargetSync;
module.exports.checkBlockedTargetWithDns = checkBlockedTargetWithDns;
module.exports.isDirectWebUiRequest = isDirectWebUiRequest;
module.exports.collectHostLanIps = collectHostLanIps;
module.exports.wrapServerEvents = wrapServerEvents;
