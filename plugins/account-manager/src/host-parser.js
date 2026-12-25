/**
 * 主机与 URL 解析辅助层（集成紧凑全量 PSL：ICANN + Private Domains）。
 *
 * 零宿主 ctx、零 SQLite、零 Node 内置依赖（纯 JS，可在受限 VM sandbox 中直接执行）。
 */
import {
  PSL_EDGE_CHILD_B64,
  PSL_EDGE_LENGTH_B64,
  PSL_EDGE_START_B64,
  PSL_EXCEPTIONS_ROOT,
  PSL_LABEL_TEXT,
  PSL_NODE_FLAGS_B64,
  PSL_RULES_ROOT,
} from './psl-data.js';

const HP_IPV4_PART_RE = /^\d{1,3}$/;
const HP_DOMAIN_LABEL_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/i;
const HP_RESERVED_BARE_SUFFIXES = new Set(['local', 'internal', 'test', 'invalid', 'example', 'onion']);
const HP_B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const HP_B64_TABLE = new Int16Array(128).fill(-1);
for (let idx = 0; idx < HP_B64_CHARS.length; idx += 1) {
  HP_B64_TABLE[HP_B64_CHARS.charCodeAt(idx)] = idx;
}

const HP_RULE_ICANN = 1;
const HP_RULE_PRIVATE = 2;
const HP_ALLOWED_MASK = HP_RULE_ICANN | HP_RULE_PRIVATE;

/** @type {{ nodeFlags: Uint8Array, edgeStart: Uint16Array, edgeLength: Uint8Array, edgeChild: Uint16Array, edgeOffset: Uint32Array, edgeHash: Uint32Array, wildcardEdge: Int32Array } | null} */
let hpTrieState = null;

function hpDecodeBase64Bytes(b64) {
  const len = b64.length;
  let pad = 0;
  if (len >= 1 && b64.charCodeAt(len - 1) === 61) pad += 1;
  if (len >= 2 && b64.charCodeAt(len - 2) === 61) pad += 1;
  const out = new Uint8Array(((len * 3) >> 2) - pad);
  let pos = 0;
  for (let i = 0; i < len; i += 4) {
    const c0 = HP_B64_TABLE[b64.charCodeAt(i)];
    const c1 = HP_B64_TABLE[b64.charCodeAt(i + 1)];
    const c2 = i + 2 < len ? HP_B64_TABLE[b64.charCodeAt(i + 2)] : -1;
    const c3 = i + 3 < len ? HP_B64_TABLE[b64.charCodeAt(i + 3)] : -1;
    const triple = (c0 << 18) | (c1 << 12) | ((c2 < 0 ? 0 : c2) << 6) | (c3 < 0 ? 0 : c3);
    if (pos < out.length) out[pos++] = (triple >>> 16) & 0xff;
    if (c2 >= 0 && pos < out.length) out[pos++] = (triple >>> 8) & 0xff;
    if (c3 >= 0 && pos < out.length) out[pos++] = triple & 0xff;
  }
  return out;
}

function hpBytesToUint16LE(bytes) {
  const count = bytes.length >>> 1;
  const out = new Uint16Array(count);
  for (let i = 0; i < count; i += 1) {
    out[i] = bytes[i * 2] | (bytes[i * 2 + 1] << 8);
  }
  return out;
}

function hpEnsureTrie() {
  if (hpTrieState) return hpTrieState;
  const nodeFlags = hpDecodeBase64Bytes(PSL_NODE_FLAGS_B64);
  const edgeStart = hpBytesToUint16LE(hpDecodeBase64Bytes(PSL_EDGE_START_B64));
  const edgeLength = hpDecodeBase64Bytes(PSL_EDGE_LENGTH_B64);
  const edgeChild = hpBytesToUint16LE(hpDecodeBase64Bytes(PSL_EDGE_CHILD_B64));
  const numberOfNodes = nodeFlags.length;
  const numberOfEdges = edgeLength.length;
  const edgeOffset = new Uint32Array(numberOfEdges);
  const edgeHash = new Uint32Array(numberOfEdges);
  const wildcardEdge = new Int32Array(numberOfNodes).fill(-1);

  for (let node = 0, offset = 0; node < numberOfNodes; node += 1) {
    const start = edgeStart[node];
    const stop = edgeStart[node + 1];
    for (let edge = start; edge < stop; edge += 1) {
      edgeOffset[edge] = offset;
      const edgeLen = edgeLength[edge];
      const end = offset + edgeLen;
      let hash = 5381;
      for (let i = end - 1; i >= offset; i -= 1) {
        hash = (hash * 33) ^ PSL_LABEL_TEXT.charCodeAt(i);
      }
      edgeHash[edge] = hash >>> 0;
      if (edgeLen === 1 && PSL_LABEL_TEXT.charCodeAt(offset) === 42) {
        wildcardEdge[node] = edge;
      }
      offset = end;
    }
  }

  hpTrieState = { nodeFlags, edgeStart, edgeLength, edgeChild, edgeOffset, edgeHash, wildcardEdge };
  return hpTrieState;
}

function hpLabelEquals(trie, edge, hostname, start, length) {
  if (trie.edgeLength[edge] !== length) return false;
  const offset = trie.edgeOffset[edge];
  for (let i = 0; i < length; i += 1) {
    if (PSL_LABEL_TEXT.charCodeAt(offset + i) !== hostname.charCodeAt(start + i)) return false;
  }
  return true;
}

function hpFindEdge(trie, node, hash, hostname, start, length) {
  let lo = trie.edgeStart[node];
  let hi = trie.edgeStart[node + 1];
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const value = trie.edgeHash[mid];
    if (value < hash) {
      lo = mid + 1;
    } else if (value > hash) {
      hi = mid;
    } else {
      for (let e = mid; e >= lo && trie.edgeHash[e] === hash; e -= 1) {
        if (hpLabelEquals(trie, e, hostname, start, length)) return e;
      }
      for (let e = mid + 1; e < hi && trie.edgeHash[e] === hash; e += 1) {
        if (hpLabelEquals(trie, e, hostname, start, length)) return e;
      }
      return -1;
    }
  }
  return -1;
}

function hpWalkTrie(trie, hostname, root) {
  let node = root;
  let end = hostname.length;
  let hash = 5381;
  let matchNode = -1;
  let matchStart = 0;
  let matchEnd = 0;

  for (let i = hostname.length - 1; i >= 0; i -= 1) {
    const code = hostname.charCodeAt(i);
    if (code === 46) {
      const start = i + 1;
      let edge = hpFindEdge(trie, node, hash >>> 0, hostname, start, end - start);
      if (edge === -1 && end !== start) {
        edge = trie.wildcardEdge[node];
      }
      if (edge === -1) {
        return matchNode === -1 ? null : { matchNode, matchStart, matchEnd };
      }
      node = trie.edgeChild[edge];
      if ((trie.nodeFlags[node] & HP_ALLOWED_MASK) !== 0) {
        matchNode = node;
        matchStart = start;
        matchEnd = end;
      }
      end = i;
      hash = 5381;
    } else {
      hash = (hash * 33) ^ code;
    }
  }

  let edge = hpFindEdge(trie, node, hash >>> 0, hostname, 0, end);
  if (edge === -1 && end !== 0) {
    edge = trie.wildcardEdge[node];
  }
  if (edge !== -1) {
    node = trie.edgeChild[edge];
    if ((trie.nodeFlags[node] & HP_ALLOWED_MASK) !== 0) {
      matchNode = node;
      matchStart = 0;
      matchEnd = end;
    }
  }
  return matchNode === -1 ? null : { matchNode, matchStart, matchEnd };
}

export function hasControlChar(value) {
  const str = String(value ?? '');
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function stripSingleTrailingDot(host) {
  if (!host || host.includes('..')) return null;
  const cleaned = host.endsWith('.') ? host.slice(0, -1) : host;
  return cleaned || null;
}

function unbracketIp(host) {
  const value = String(host || '');
  return value.startsWith('[') && value.endsWith(']') ? value.slice(1, -1) : value;
}

function isValidIpv4(host) {
  const parts = String(host || '').split('.');
  if (parts.length !== 4) return false;
  return parts.every((part) => {
    if (!HP_IPV4_PART_RE.test(part)) return false;
    const num = Number(part);
    return num >= 0 && num <= 255;
  });
}

function hpIsValidIpv6Inner(inner) {
  if (!inner || !inner.includes(':')) return false;
  const normalized = `[${inner}]`;
  return URL.canParse(`http://${normalized}`) && new URL(`http://${normalized}`).hostname.toLowerCase() === normalized;
}

function isIpHost(rawHost) {
  const inner = unbracketIp(
    String(rawHost || '')
      .trim()
      .toLowerCase(),
  );
  if (!inner) return false;
  if (isValidIpv4(inner)) return true;
  return hpIsValidIpv6Inner(inner);
}

function isValidHostname(rawHost) {
  const lowered = String(rawHost || '').toLowerCase();
  const host = stripSingleTrailingDot(lowered);
  if (!host || host.length > 253) return false;
  if (hasControlChar(host) || /\s/.test(host) || host.includes('*')) return false;
  if (host === 'localhost') return true;
  if (isValidIpv4(host)) return true;
  if (host.startsWith('[') && host.endsWith(']')) {
    return hpIsValidIpv6Inner(host.slice(1, -1));
  }
  if (host.includes(':')) {
    return hpIsValidIpv6Inner(host);
  }
  if (/^\d+(\.\d+)*$/.test(host)) return false;
  const labels = host.split('.');
  if (labels.length < 1) return false;
  return labels.every((label) => HP_DOMAIN_LABEL_RE.test(label));
}

export function isBoundaryLocalHost(rawHost) {
  const normalized = stripSingleTrailingDot(
    unbracketIp(
      String(rawHost || '')
        .trim()
        .toLowerCase(),
    ),
  );
  if (!normalized) return false;
  if (
    normalized === 'localhost' ||
    normalized.endsWith('.localhost') ||
    normalized.endsWith('.local') ||
    normalized.endsWith('.internal')
  ) {
    return true;
  }
  if (!normalized.includes('.')) return true;
  return isIpHost(normalized);
}

export function defaultPortForProtocol(protocol) {
  if (protocol === 'http:') return '80';
  if (protocol === 'https:') return '443';
  return '';
}

function hpNormalizeHostString(rawHost) {
  const lowered = unbracketIp(
    String(rawHost || '')
      .trim()
      .toLowerCase(),
  );
  return stripSingleTrailingDot(lowered) || '';
}

export function publicSuffixInfoOf(rawHost) {
  const host = hpNormalizeHostString(rawHost);
  if (!host || isIpHost(host)) {
    return { publicSuffix: null, domain: null, isIcann: false, isPrivate: false };
  }
  const trie = hpEnsureTrie();
  const excHit = hpWalkTrie(trie, host, PSL_EXCEPTIONS_ROOT);
  let publicSuffix = '';
  let isIcann = false;
  let isPrivate = false;

  if (excHit) {
    const flags = trie.nodeFlags[excHit.matchNode];
    isIcann = (flags & HP_RULE_ICANN) !== 0;
    isPrivate = (flags & HP_RULE_PRIVATE) !== 0;
    publicSuffix = host.slice(excHit.matchEnd + 1);
  } else {
    const ruleHit = hpWalkTrie(trie, host, PSL_RULES_ROOT);
    if (ruleHit) {
      const flags = trie.nodeFlags[ruleHit.matchNode];
      isIcann = (flags & HP_RULE_ICANN) !== 0;
      isPrivate = (flags & HP_RULE_PRIVATE) !== 0;
      publicSuffix = host.slice(ruleHit.matchStart);
    } else {
      const lastDot = host.lastIndexOf('.');
      publicSuffix = lastDot === -1 ? host : host.slice(lastDot + 1);
    }
  }

  let domain = null;
  if (publicSuffix && host.length > publicSuffix.length && host.endsWith(`.${publicSuffix}`)) {
    const prefixEnd = host.length - publicSuffix.length - 1;
    const prevDot = host.lastIndexOf('.', prefixEnd - 1);
    domain = host.slice(prevDot + 1);
  }

  return { publicSuffix: publicSuffix || null, domain, isIcann, isPrivate };
}

export function registrableDomainOf(rawHost) {
  const cleaned = stripSingleTrailingDot(
    String(rawHost || '')
      .trim()
      .toLowerCase(),
  );
  if (!cleaned) return '';
  if (cleaned === 'localhost' || isIpHost(cleaned) || cleaned.includes(':') || !cleaned.includes('.')) {
    return cleaned;
  }
  const info = publicSuffixInfoOf(cleaned);
  return info.domain || cleaned;
}

export function canonicalOriginOf(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s || !/^[a-z][a-z0-9+.-]*:\/\//i.test(s) || !URL.canParse(s)) return '';
  const parsed = new URL(s);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
  const host = stripSingleTrailingDot(parsed.hostname.toLowerCase());
  if (!host || parsed.origin === 'null') return '';
  const port = parsed.port || '';
  return `${parsed.protocol.toLowerCase()}//${host}${port ? `:${port}` : ''}`;
}

export function canonicalUrlNoHashOf(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s || !/^[a-z][a-z0-9+.-]*:\/\//i.test(s) || !URL.canParse(s)) return '';
  const parsed = new URL(s);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
  const host = stripSingleTrailingDot(parsed.hostname.toLowerCase());
  if (!host || parsed.origin === 'null') return '';
  const port = parsed.port || '';
  const origin = `${parsed.protocol.toLowerCase()}//${host}${port ? `:${port}` : ''}`;
  const pathAndSearch = `${parsed.pathname || '/'}${parsed.search || ''}`;
  return `${origin}${pathAndSearch}`;
}

function hpParseUrlEntry(trimmed) {
  if (!URL.canParse(trimmed)) return null;
  const u = new URL(trimmed);
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  const normHost = stripSingleTrailingDot(u.hostname.toLowerCase());
  if (!normHost || !isValidHostname(normHost)) return null;
  const port = u.port || '';
  const origin = u.origin === 'null' ? '' : `${u.protocol.toLowerCase()}//${normHost}${port ? `:${port}` : ''}`;
  return {
    host: normHost,
    port,
    hasExplicitPort: Boolean(port),
    protocol: u.protocol.toLowerCase(),
    origin,
    isWildcard: false,
  };
}

function hpParseBracketedIpv6HostPort(stripped, isWildcard) {
  const closeIdx = stripped.indexOf(']');
  if (closeIdx < 0) return null;
  const ipv6 = stripped.slice(0, closeIdx + 1);
  const rest = stripped.slice(closeIdx + 1);
  if (rest && !/^:\d{1,5}$/.test(rest)) return null;
  const port = rest ? rest.slice(1) : '';
  if (port && (Number(port) < 1 || Number(port) > 65535)) return null;
  return hpIsValidIpv6Inner(ipv6.slice(1, -1))
    ? { host: ipv6, port, hasExplicitPort: Boolean(port), protocol: '', origin: '', isWildcard }
    : null;
}

function parseHostPort(raw) {
  const trimmed = String(raw || '')
    .trim()
    .toLowerCase();
  if (!trimmed || hasControlChar(trimmed) || /\s/.test(trimmed)) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//.test(trimmed)) {
    return hpParseUrlEntry(trimmed);
  }
  const isWildcard = trimmed.startsWith('*.');
  const stripped = trimmed.replace(/^\*\./, '').replace(/^\./, '');
  if (!stripped || stripped.includes('*') || stripped.includes('/')) return null;
  if (stripped.startsWith('[')) {
    return hpParseBracketedIpv6HostPort(stripped, isWildcard);
  }
  const colonIdx = stripped.lastIndexOf(':');
  if (colonIdx > 0 && stripped.indexOf(':') === colonIdx) {
    const host = stripSingleTrailingDot(stripped.slice(0, colonIdx));
    const port = stripped.slice(colonIdx + 1);
    if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) return null;
    return host && isValidHostname(host)
      ? { host, port, hasExplicitPort: true, protocol: '', origin: '', isWildcard }
      : null;
  }
  const host = stripSingleTrailingDot(stripped);
  if (!host || !isValidHostname(host)) return null;
  const normalizedHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return { host: normalizedHost, port: '', hasExplicitPort: false, protocol: '', origin: '', isWildcard };
}

/**
 * 判定是否为裸公共后缀或公共后缀通配（与宿主 `src/main/browser/policy.ts` 100% 对齐）：
 * - `localhost` / `intranet` / `127.0.0.1` / `intranet.local` 返回 `false`；
 * - 裸保留伪顶级后缀（`local`/`internal`/`test` 等）及 ICANN TLD（`com`/`org`/`io`）返回 `true`；
 * - 多标签公共后缀（`co.uk`/`github.io`/`vercel.app`/`cloudfront.net`/`pages.dev`）返回 `true`。
 */
export function isBarePublicSuffix(rawDomain) {
  const trimmed = String(rawDomain || '')
    .trim()
    .toLowerCase();
  if (!trimmed || trimmed === '*' || trimmed === '*.*') return true;
  const parsedInput = parseHostPort(trimmed);
  if (!parsedInput) return true;
  const host = unbracketIp(parsedInput.host);
  if (!host || host.includes('*')) return true;
  if (host === 'localhost') return false;
  if (HP_RESERVED_BARE_SUFFIXES.has(host)) return true;
  if (isIpHost(host)) return false;
  const info = publicSuffixInfoOf(host);
  if (!host.includes('.')) return Boolean(info.isIcann);
  return Boolean(info.publicSuffix && info.publicSuffix === host && !info.domain);
}

export function hpExtractUrlMeta(rawInput) {
  const s = String(rawInput || '').trim();
  if (!s) {
    return {
      origin: '',
      protocol: '',
      host: '',
      port: '',
      hostWithPort: '',
      registrableDomain: '',
      pathname: '',
      search: '',
      urlNoHash: '',
    };
  }
  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(s);
  const candidate = hasScheme ? s : `https://${s.replace(/^\.+/, '')}`;
  if (!URL.canParse(candidate)) {
    return {
      origin: '',
      protocol: '',
      host: '',
      port: '',
      hostWithPort: '',
      registrableDomain: '',
      pathname: '',
      search: '',
      urlNoHash: '',
    };
  }
  const parsed = new URL(candidate);
  const host = stripSingleTrailingDot(parsed.hostname.toLowerCase());
  if (!host) {
    return {
      origin: '',
      protocol: '',
      host: '',
      port: '',
      hostWithPort: '',
      registrableDomain: '',
      pathname: '',
      search: '',
      urlNoHash: '',
    };
  }
  const protocol = hasScheme ? parsed.protocol.toLowerCase() : '';
  const port = parsed.port || '';
  const hostWithPort = `${host}${port ? `:${port}` : ''}`;
  const origin = hasScheme && parsed.origin !== 'null' ? `${protocol}//${hostWithPort}` : '';
  const pathname = hasScheme ? parsed.pathname || '/' : '';
  const search = hasScheme ? parsed.search || '' : '';
  const urlNoHash = origin ? `${origin}${pathname}${search}` : '';
  return {
    origin,
    protocol,
    host,
    port,
    hostWithPort,
    registrableDomain: registrableDomainOf(host),
    pathname,
    search,
    urlNoHash,
  };
}

function hpParseUrlHostStrict(s, hasScheme) {
  if (hasScheme && !/^[a-z0-9.-]+:\d+([/?#]|$)/i.test(s) && !/^\[[0-9a-f:]+\]:\d+([/?#]|$)/i.test(s)) {
    return '';
  }
  if (s.startsWith('/') || s.includes('*')) return '';
  if (!URL.canParse(`https://${s}`)) return '';
  const parsed = new URL(`https://${s}`);
  const host = stripSingleTrailingDot(parsed.hostname.toLowerCase());
  if (!host || !isValidHostname(host) || isBarePublicSuffix(host)) return '';
  return host;
}

function hpParseAllowedHostStrict(s, hasScheme) {
  if (s.includes('/') || s.includes('?') || s.includes('#') || s.includes('@')) return '';
  if (hasScheme && !/^[a-z0-9.-]+:\d+$/i.test(s) && !/^\[[0-9a-f:]+\]:\d+$/i.test(s) && !isValidHostname(s)) {
    return '';
  }
  const parsed = parseHostPort(s);
  if (!parsed) return '';
  if (parsed.isWildcard) {
    if (
      parsed.host === 'localhost' ||
      isIpHost(parsed.host) ||
      !parsed.host.includes('.') ||
      isBarePublicSuffix(parsed.host)
    ) {
      return '';
    }
    return parsed.host;
  }
  if (s.includes('*') || isBarePublicSuffix(parsed.host)) return '';
  return parsed.host;
}

export function parseStrictDomainHost(rawItem, kind) {
  if (typeof rawItem !== 'string' || hasControlChar(rawItem)) return '';
  const s = rawItem.trim();
  if (!s || /\s/.test(s)) return '';

  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(s);
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(s)) {
    const parsed = hpParseUrlEntry(s);
    if (!parsed || isBarePublicSuffix(parsed.host)) return '';
    return parsed.host;
  }
  return kind === 'url' ? hpParseUrlHostStrict(s, hasScheme) : hpParseAllowedHostStrict(s, hasScheme);
}

export function parseStrictDomainEntry(rawItem, kind) {
  const host = parseStrictDomainHost(rawItem, kind);
  if (!host) return null;
  const trimmed = String(rawItem || '').trim();
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    return hpParseUrlEntry(trimmed);
  }
  const parsed = parseHostPort(trimmed);
  if (!parsed) return null;
  return { ...parsed, host };
}
