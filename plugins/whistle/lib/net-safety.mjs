/**
 * Whistle 独立 SSRF 守卫（W-06）。
 *
 * 纯插件自有 ESM 模块，零跨导 `src/main/**`，零吞错 catch。
 * 同时接入 `compose` 与 `replay`：
 * 1) 全通道永久硬拒 Whistle 管理域、云元数据 IMDS（含十进制/八进制/十六进制/IPv4-mapped IPv6/FQDN 尾点）与实例自身管理端口；
 * 2) `replay` 仅在改写目标主机名/端口（或覆写 Host 头）指向回环/内网私有地址时拦截，不误杀原本就是 127.0.0.1 的本地开发请求重放；
 * 3) `compose` 在 Agent 通道禁止向未绑定到当前实例/环境的任意回环或私有地址端口发起探测。
 */
import net from 'node:net';
import { fail } from './shared.mjs';

const ADMIN_EXACT_HOSTS = new Set(['whistlejs.com', 'wproxy.org', 'rootca.pro', 'local.whistlejs.com']);
const ADMIN_HOST_SUFFIXES = ['.whistlejs.com', '.wproxy.org', '.rootca.pro'];
const IMDS_EXACT_HOSTS = new Set(['metadata.google.internal', 'metadata']);

function stripHostFormatting(raw) {
  let host = String(raw || '')
    .trim()
    .toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  while (host.endsWith('.')) host = host.slice(0, -1);
  const zoneIdx = host.indexOf('%');
  if (zoneIdx >= 0) host = host.slice(0, zoneIdx);
  return host;
}

function parseIpv4Octets(ip) {
  const parts = String(ip).split('.');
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

function extractMappedIpv4(lowerIp) {
  if (!lowerIp.startsWith('::ffff:')) return null;
  const tail = lowerIp.slice(7);
  if (net.isIPv4(tail)) return tail;
  const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(tail);
  if (hexMatch) {
    const hi = parseInt(hexMatch[1], 16);
    const lo = parseInt(hexMatch[2], 16);
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }
  return null;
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

function defaultPortForProtocol(protocol) {
  if (protocol === 'https:' || protocol === 'wss:') return 443;
  return 80;
}

function parseAuthority(rawHostHeader, protocolHint = 'http:') {
  let raw = String(rawHostHeader || '').trim();
  if (!raw) return null;
  let proto = protocolHint;
  const schemeMatch = /^([a-z][a-z0-9+.-]*):\/\//i.exec(raw);
  if (schemeMatch) {
    proto = `${schemeMatch[1].toLowerCase()}:`;
    raw = raw.slice(schemeMatch[0].length);
  }
  const slashIdx = raw.search(/[/?#]/);
  const authorityPart = slashIdx >= 0 ? raw.slice(0, slashIdx) : raw;
  const atIdx = authorityPart.lastIndexOf('@');
  const hostPort = atIdx >= 0 ? authorityPart.slice(atIdx + 1) : authorityPart;
  if (!hostPort) return null;
  const candidate = `${proto}//${hostPort}`;
  if (!URL.canParse(candidate)) return null;
  const parsed = new URL(candidate);
  const host = stripHostFormatting(parsed.hostname);
  if (!host) return null;
  const normalizedHost = normalizeNonStandardIpv4(host) || host;
  const port = parsed.port ? Number(parsed.port) : defaultPortForProtocol(parsed.protocol);
  return { host: normalizedHost, port, protocol: parsed.protocol };
}

export function parseTargetEndpoint(rawUrl) {
  const raw = String(rawUrl || '').trim();
  if (!raw) return null;
  const isProtoRel = raw.startsWith('//');
  if (!isProtoRel && !/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) return null;
  const candidate = isProtoRel ? `http:${raw}` : raw;
  if (!URL.canParse(candidate)) return null;
  const parsed = new URL(candidate);
  const host = stripHostFormatting(parsed.hostname);
  if (!host) return null;
  const normalizedHost = normalizeNonStandardIpv4(host) || host;
  const port = parsed.port ? Number(parsed.port) : defaultPortForProtocol(parsed.protocol);
  return { host: normalizedHost, port, protocol: parsed.protocol, origin: parsed.origin };
}

function readHostHeader(headers) {
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) return '';
  const values = [];
  for (const [k, v] of Object.entries(headers)) {
    if (String(k).toLowerCase() !== 'host') continue;
    if (Array.isArray(v)) {
      for (const item of v) {
        const s = String(item ?? '').trim();
        if (s) values.push(s);
      }
    } else {
      const s = String(v ?? '').trim();
      if (s) values.push(s);
    }
  }
  if (values.length > 1) {
    fail('WHISTLE_SSRF_DENIED', '禁止携带重复或多个 Host 请求头以防请求走私');
  }
  return values[0] || '';
}

function isAdminDomain(rawHost) {
  const host = stripHostFormatting(rawHost);
  if (!host) return false;
  if (ADMIN_EXACT_HOSTS.has(host)) return true;
  return ADMIN_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

function isImdsTarget(rawHost) {
  const host = stripHostFormatting(rawHost);
  if (!host) return false;
  if (IMDS_EXACT_HOSTS.has(host)) return true;
  const ip = normalizeNonStandardIpv4(host) || host;
  if (net.isIPv4(ip)) {
    const octets = parseIpv4Octets(ip);
    if (!octets) return false;
    const [a, b, c, d] = octets;
    if (a === 169 && b === 254) return true;
    if (a === 100 && b === 100 && c === 100 && d === 200) return true;
    return false;
  }
  const expanded = expandIpv6(ip);
  if (!expanded) return false;
  if (expanded.mappedIpv4) return isImdsTarget(expanded.mappedIpv4);
  const g = expanded.groups;
  if (!g) return false;
  if ((g[0] & 0xffc0) === 0xfe80) return true;
  return (
    g[0] === 0xfd00 &&
    g[1] === 0x0ec2 &&
    g[2] === 0 &&
    g[3] === 0 &&
    g[4] === 0 &&
    g[5] === 0 &&
    g[6] === 0 &&
    g[7] === 0x0254
  );
}

function isLoopbackHost(rawHost) {
  const host = stripHostFormatting(rawHost);
  if (!host) return false;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  const ip = normalizeNonStandardIpv4(host) || host;
  if (net.isIPv4(ip)) {
    const octets = parseIpv4Octets(ip);
    return Boolean(octets && (octets[0] === 127 || octets[0] === 0));
  }
  const expanded = expandIpv6(ip);
  if (!expanded) return false;
  if (expanded.mappedIpv4) return isLoopbackHost(expanded.mappedIpv4);
  const g = expanded.groups;
  if (!g) return false;
  const zeroPrefix = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0 && g[6] === 0;
  return zeroPrefix && (g[7] === 0 || g[7] === 1);
}

function isPrivateHost(rawHost) {
  const host = stripHostFormatting(rawHost);
  if (!host) return false;
  const ip = normalizeNonStandardIpv4(host) || host;
  if (net.isIPv4(ip)) {
    const octets = parseIpv4Octets(ip);
    if (!octets) return false;
    const [a, b] = octets;
    if (a === 10) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    return false;
  }
  const expanded = expandIpv6(ip);
  if (!expanded) return false;
  if (expanded.mappedIpv4) return isPrivateHost(expanded.mappedIpv4);
  if (!expanded.groups) return false;
  return (expanded.groups[0] & 0xfe00) === 0xfc00;
}

export function isLoopbackOrPrivateHost(rawHost) {
  return isLoopbackHost(rawHost) || isPrivateHost(rawHost);
}

function assertNotPermanentlyBlocked(endpoint, instance, label) {
  if (!endpoint) return;
  if (isAdminDomain(endpoint.host)) {
    fail('WHISTLE_SSRF_DENIED', `${label} 禁止访问 Whistle 管理域: ${endpoint.host}`);
  }
  if (isImdsTarget(endpoint.host)) {
    fail('WHISTLE_SSRF_DENIED', `${label} 禁止访问云元数据 / link-local 地址: ${endpoint.host}`);
  }
  if (instance?.port && isLoopbackHost(endpoint.host) && Number(endpoint.port) === Number(instance.port)) {
    fail('WHISTLE_SSRF_DENIED', `${label} 禁止访问当前 Whistle 实例自身管理端口: ${endpoint.port}`);
  }
}

function hostKey(endpoint) {
  if (!endpoint) return '';
  return `${endpoint.host}:${endpoint.port}`;
}

function buildAllowedLocalSet(instance, allowedLocalOrigins) {
  const allowed = new Set();
  if (instance?.targetPort && Number(instance.targetPort) > 0) {
    const tp = Number(instance.targetPort);
    allowed.add(`127.0.0.1:${tp}`);
    allowed.add(`localhost:${tp}`);
    allowed.add(`::1:${tp}`);
  }
  if (instance?.hostPattern) {
    const ep = parseAuthority(instance.hostPattern);
    if (ep && isLoopbackOrPrivateHost(ep.host)) {
      allowed.add(hostKey(ep));
    }
  }
  if (allowedLocalOrigins) {
    for (const raw of allowedLocalOrigins) {
      const ep = parseTargetEndpoint(raw) || parseAuthority(raw);
      if (ep) allowed.add(hostKey(ep));
    }
  }
  return allowed;
}

/**
 * 校验 `compose` 目标安全性（全通道拦截管理域/IMDS/实例自身端口；Agent 拦截未绑定回环/内网探测）。
 *
 * @param {{
 *   url: string,
 *   headers?: Record<string, unknown>,
 *   instance?: { storage?: string, port?: number, targetPort?: number | null, hostPattern?: string } | null,
 *   caller?: string,
 *   allowedLocalOrigins?: Iterable<string> | null,
 * }} options
 */
export function assertComposeTargetSafe({
  url,
  headers = undefined,
  instance,
  caller = 'agent',
  allowedLocalOrigins = null,
}) {
  const endpoint = parseTargetEndpoint(url);
  if (!endpoint) {
    fail('BAD_REQUEST', 'compose 需要合法的 http(s) url');
  }
  assertNotPermanentlyBlocked(endpoint, instance, 'compose');

  const hostHdr = readHostHeader(headers);
  const hostEndpoint = hostHdr ? parseAuthority(hostHdr, endpoint.protocol) : null;
  if (hostEndpoint) {
    assertNotPermanentlyBlocked(hostEndpoint, instance, 'compose Host');
  }

  if (caller === 'ui') return;

  const allowed = buildAllowedLocalSet(instance, allowedLocalOrigins);
  if (isLoopbackOrPrivateHost(endpoint.host) && !allowed.has(hostKey(endpoint))) {
    fail(
      'WHISTLE_SSRF_DENIED',
      `Agent compose 禁止向未绑定到当前实例的回环/私有地址发起请求: ${endpoint.host}:${endpoint.port}`,
    );
  }
  if (hostEndpoint && isLoopbackOrPrivateHost(hostEndpoint.host) && !allowed.has(hostKey(hostEndpoint))) {
    fail(
      'WHISTLE_SSRF_DENIED',
      `Agent compose 禁止通过 Host 头探测未绑定回环/私有地址: ${hostEndpoint.host}:${hostEndpoint.port}`,
    );
  }
}

/**
 * 校验 `replay` 目标安全性：
 * - 永远拦截管理域、IMDS 与 Whistle 自身端口；
 * - 若未改写主机名/端口（且 Host 头未指向新主机/端口），原样放行（兼容 127.0.0.1 本地开发调试）；
 * - 若改写到新的回环/内网私有地址，在非 UI 通道抛 `WHISTLE_SSRF_DENIED`。
 *
 * @param {{
 *   origUrl: string,
 *   finalUrl: string,
 *   headers?: Record<string, unknown>,
 *   instance?: { storage?: string, port?: number } | null,
 *   caller?: string,
 * }} options
 */
export function assertReplayTargetSafe({ origUrl, finalUrl, headers = undefined, instance, caller = 'agent' }) {
  const finalEp = parseTargetEndpoint(finalUrl);
  if (!finalEp) {
    fail('BAD_REQUEST', 'replay 目标 URL 非法');
  }
  assertNotPermanentlyBlocked(finalEp, instance, 'replay');

  const origEp = parseTargetEndpoint(origUrl);
  const hostHdr = readHostHeader(headers);
  const hostEp = hostHdr ? parseAuthority(hostHdr, finalEp.protocol) : null;
  if (hostEp) {
    assertNotPermanentlyBlocked(hostEp, instance, 'replay Host');
  }

  if (caller === 'ui') return;

  const targetChanged = !origEp || origEp.host !== finalEp.host || origEp.port !== finalEp.port;
  if (targetChanged && isLoopbackOrPrivateHost(finalEp.host)) {
    fail('WHISTLE_SSRF_DENIED', `replay 禁止将目标主机改写至回环/内网私有地址: ${finalEp.host}:${finalEp.port}`);
  }

  const hostHdrChanged = Boolean(hostEp && (!origEp || hostEp.host !== origEp.host || hostEp.port !== origEp.port));
  if (hostHdrChanged && hostEp && isLoopbackOrPrivateHost(hostEp.host)) {
    fail('WHISTLE_SSRF_DENIED', `replay 禁止通过覆写 Host 头指向回环/内网私有地址: ${hostEp.host}:${hostEp.port}`);
  }
}

const LOCAL_FILE_PROTO_RE = /^(?:x?file|x?tpl|x?rawfile):\/\//i;
const INDIRECTION_PROTO_RE =
  /\b(?:x?host|x?proxy|x?socks\d?|http-proxy|https-proxy|tunnel|reqHeaders|headerReplace|disable):\/\/(?:\{[^}]*\}|`)/i;
const HEADER_REPLACE_OP_RE = /^headerReplace:\/\/(.*)$/i;
const TARGET_ROUTE_PROTO_RE =
  /^(?:x?host|x?proxy|x?socks\d?|pac|https?|https?-proxy|tunnel|wss?|redirect|location|locationHref):\/\/(.*)$/i;
const SAFE_RULE_DIRECTIVE_RE =
  /^(?:includeFilter|excludeFilter|lineProps|enable|disable|resBody|statusCode|resDelay|reqDelay|resSpeed|resCors|reqHeaders|resHeaders|reqMerge|resMerge|urlParams|resReplace|cache|resType|charset|method|ignore|resCookies|reqCookies|referer|ua|style|log|weinre|htmlBody|cssBody|jsBody|reqBody|reqPrepend|resPrepend|reqAppend|resAppend|jsPrepend|jsAppend|htmlPrepend|htmlAppend|cssPrepend|cssAppend|attachment|accept):\/\//i;
const INLINE_REQ_HEADERS_ALL_RE = /\breqHeaders:\/\/(\([^)]*\)|[^\s#]+)/gi;
const REQ_HEADERS_QUOTED_HOST_RE = /["']?host["']?\s*[:=]\s*["']([^"'\r\n]+)["']/gi;
const REQ_HEADERS_BARE_HOST_RE = /(?:^|[&,;\s{(])host\s*[:=]\s*([^&,;\s})"'`]+)/gi;
const PATTERN_FORBIDDEN_SUBSTR_RE =
  /(?:whistlejs\.com|wproxy\.org|rootca\.pro|169\.254\.169\.254|100\.100\.100\.200|metadata\.google\.internal|fd00:ec2::254)/i;

/** 全通道拒绝 pattern 指向或匹配 Whistle 管理域 / 云 IMDS。 */
export function assertPatternNotAdminOrImds(pattern, instance, label = 'rule') {
  const raw = String(pattern || '').trim();
  if (!raw) return;
  const candidate = raw.replace(/^\*+\.?/, '').replace(/^\^/, '');
  const ep = parseTargetEndpoint(candidate) || parseAuthority(candidate);
  if (ep) {
    if (isAdminDomain(ep.host)) {
      fail('WHISTLE_SSRF_DENIED', `${label} 禁止篡改 Whistle 管理域: ${ep.host}`);
    }
    if (isImdsTarget(ep.host)) {
      fail('WHISTLE_SSRF_DENIED', `${label} 禁止篡改云元数据 / link-local 地址: ${ep.host}`);
    }
    if (instance?.port && isLoopbackHost(ep.host) && Number(ep.port) === Number(instance.port)) {
      fail('WHISTLE_SSRF_DENIED', `${label} 禁止篡改 Whistle 实例自身管理端口: ${ep.port}`);
    }
  }
  const normalized = raw.toLowerCase().replace(/\\\./g, '.');
  if (PATTERN_FORBIDDEN_SUBSTR_RE.test(normalized)) {
    fail('WHISTLE_SSRF_DENIED', `${label} 禁止匹配 Whistle 管理域或云元数据地址: ${raw}`);
  }
}

/** 全通道拒绝目标指向 Whistle 管理域、云 IMDS 或当前实例自身管理端口（保留合法本地开发端口映射）。 */
export function assertNotAdminImdsOrSelfPort(rawTarget, instance, label = 'mapLocal') {
  const raw = String(rawTarget || '').trim();
  if (!raw) return;
  const ep = parseTargetEndpoint(raw) || parseAuthority(raw);
  if (!ep) return;
  assertNotPermanentlyBlocked(ep, instance, label);
}

/**
 * 校验 `patchTraffic` 的 `reqHeaders`（防重复 Host 头、管理域/IMDS/自身端口及非 UI 回环注入）。
 * @param {Record<string, unknown> | undefined} reqHeaders
 * @param {{ instance?: { storage?: string, port?: number, targetPort?: number | null, hostPattern?: string } | null, caller?: string }} [options]
 */
export function assertPatchHeadersSafe(reqHeaders, { instance, caller = 'agent' } = {}) {
  const hostHdr = readHostHeader(reqHeaders);
  if (!hostHdr) return;
  const hostEp = parseAuthority(hostHdr);
  if (!hostEp) {
    if (caller !== 'ui') fail('WHISTLE_SSRF_DENIED', `patchTraffic 非法 Host 头: ${hostHdr}`);
    return;
  }
  assertNotPermanentlyBlocked(hostEp, instance, 'patchTraffic Host');
  if (caller === 'ui') return;
  const allowed = buildAllowedLocalSet(instance, null);
  if (isLoopbackOrPrivateHost(hostEp.host) && !allowed.has(hostKey(hostEp))) {
    fail(
      'WHISTLE_SSRF_DENIED',
      `Agent patchTraffic 禁止通过 Host 头指向未绑定的回环/私有地址: ${hostEp.host}:${hostEp.port}`,
    );
  }
}

function safeDecodePercent(raw) {
  return String(raw || '').replace(/%([0-9a-fA-F]{2})/g, (_m, hex) => String.fromCharCode(parseInt(hex, 16)));
}

function assertReqHeaderHostTarget(rawVal, instance, caller) {
  const val = String(rawVal || '').trim();
  if (!val) return;
  const ep = parseAuthority(val);
  if (!ep) {
    if (caller !== 'ui') fail('WHISTLE_SSRF_DENIED', `临时规则 reqHeaders 含非法 Host 目标: ${val}`);
    return;
  }
  assertNotPermanentlyBlocked(ep, instance, 'rules reqHeaders Host');
  if (caller !== 'ui' && isLoopbackOrPrivateHost(ep.host)) {
    fail('WHISTLE_SSRF_DENIED', `Agent 临时规则禁止通过 reqHeaders Host 转发至回环/私有地址: ${ep.host}`);
  }
}

function checkInlineRuleHostHeaders(line, instance, caller) {
  for (const match of line.matchAll(INLINE_REQ_HEADERS_ALL_RE)) {
    const rawPayload = String(match[1] || '').replace(/^\((.*)\)$/, '$1');
    const decoded = safeDecodePercent(rawPayload);
    if (/^\{[^{}:]+\}$/.test(decoded.trim()) || decoded.includes('`')) {
      fail('WHISTLE_SSRF_DENIED', `临时规则 reqHeaders 禁止引用动态 Value 或模板: ${match[0]}`);
    }
    const candidates = new Set();
    for (const m of decoded.matchAll(REQ_HEADERS_QUOTED_HOST_RE)) candidates.add(m[1]);
    for (const m of decoded.matchAll(REQ_HEADERS_BARE_HOST_RE)) candidates.add(m[1]);
    for (const val of candidates) {
      assertReqHeaderHostTarget(val, instance, caller);
    }
  }
}

function assertRuleEndpointSafe(ep, token, instance, caller) {
  assertNotPermanentlyBlocked(ep, instance, 'rules');
  if (caller !== 'ui' && isLoopbackOrPrivateHost(ep.host)) {
    fail('WHISTLE_SSRF_DENIED', `Agent 临时规则禁止转发至回环/私有地址: ${ep.host}:${ep.port} (${token})`);
  }
}

function checkSingleRuleToken(rawToken, instance, caller) {
  const token = rawToken.trim();
  if (!token) return;
  if (!token.startsWith('//') && token.startsWith('/') && token.endsWith('/') && token.length > 2) return;

  if (token.startsWith('//')) {
    const protoRelEp = parseTargetEndpoint(token);
    if (!protoRelEp) {
      if (caller !== 'ui') fail('WHISTLE_SSRF_DENIED', `Agent 临时规则包含无法校验的协议相对目标: ${token}`);
      return;
    }
    assertRuleEndpointSafe(protoRelEp, token, instance, caller);
    return;
  }

  const hdrReplaceMatch = HEADER_REPLACE_OP_RE.exec(token);
  if (hdrReplaceMatch) {
    const payload = hdrReplaceMatch[1] || '';
    if (/host/i.test(payload) || (caller !== 'ui' && /\breq\./i.test(payload))) {
      fail('WHISTLE_SSRF_DENIED', `临时规则禁止通过 headerReplace 篡改 Host 或请求头: ${token}`);
    }
    return;
  }

  if (LOCAL_FILE_PROTO_RE.test(token)) {
    if (caller !== 'ui') {
      fail('WHISTLE_SSRF_DENIED', `Agent compose/replay 临时规则禁止使用本地文件协议: ${token}`);
    }
    return;
  }

  const routeMatch = TARGET_ROUTE_PROTO_RE.exec(token);
  if (routeMatch) {
    const targetRaw = routeMatch[1] || '';
    const isHttpDirect = /^(?:https?|wss?):\/\//i.test(token);
    const ep = parseTargetEndpoint(isHttpDirect ? token : targetRaw) || parseAuthority(targetRaw);
    if (!ep) {
      if (caller !== 'ui') {
        fail('WHISTLE_SSRF_DENIED', `Agent 临时规则包含无法校验的转发目标: ${token}`);
      }
      return;
    }
    assertRuleEndpointSafe(ep, token, instance, caller);
    return;
  }

  if (SAFE_RULE_DIRECTIVE_RE.test(token)) return;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(token)) {
    if (caller !== 'ui') {
      fail('WHISTLE_SSRF_DENIED', `Agent compose/replay 临时规则禁止未知协议目标: ${token}`);
    }
    return;
  }

  const bare = token.replace(/^\*+\.?/, '').replace(/^\^/, '');
  const ep = parseTargetEndpoint(`http://${bare}`) || parseAuthority(bare);
  if (!ep || !ep.host) return;
  assertRuleEndpointSafe(ep, token, instance, caller);
}

/**
 * 扫描 `compose` / `replay` 透传的临时 `input.rules`，阻断 SSRF 与本地文件读取。
 * @param {string} rulesText
 * @param {{ instance?: { storage?: string, port?: number, targetPort?: number | null, hostPattern?: string } | null, caller?: string }} [options]
 */
export function assertTemporaryRulesSafe(rulesText, { instance, caller = 'agent' } = {}) {
  const lines = String(rulesText || '').split(/\r?\n/);
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (caller !== 'ui' && (/\{[^}]*\}/.test(trimmed) || trimmed.includes('`'))) {
      fail('WHISTLE_SSRF_DENIED', 'Agent compose/replay 临时规则禁止使用值引用 {value} 或模板字符串');
    }
    if (INDIRECTION_PROTO_RE.test(trimmed)) {
      fail('WHISTLE_SSRF_DENIED', '临时规则的转发/头改写/禁用协议禁止引用动态 Value 或模板');
    }
    checkInlineRuleHostHeaders(trimmed, instance, caller);
    const tokens = trimmed.replace(INLINE_REQ_HEADERS_ALL_RE, ' ').split(/\s+/);
    for (const token of tokens) {
      checkSingleRuleToken(token, instance, caller);
    }
  }
}
