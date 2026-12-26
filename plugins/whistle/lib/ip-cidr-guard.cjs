'use strict';

/**
 * Whistle LAN 防 SSRF 纯 Node 内置 IP/CIDR 判定器（零外部依赖）。
 *
 * 覆盖：
 * - IPv4 保留与私网段：0/8、10/8、100.64/10（含阿里云 IMDS 100.100.100.200）、
 *   127/8、169.254/16、172.16/12、192.0.0/24、192.0.2/24、192.168/16、198.18/15、224/4、240/4；
 * - IPv6 保留段：::/128、::1/128、fc00::/7（含 fd00:ec2::254）、fe80::/10、ff00::/8；
 * - 完整 8×16-bit 展开态（含末尾点分 IPv4 如 0:0:0:0:0:ffff:127.0.0.1）：
 *   递归复检 IPv4-mapped (::ffff:0:0/96)、IPv4-compatible (::/96)、NAT64 (64:ff9b::/96)、6to4 (2002::/16)。
 */
const net = require('node:net');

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

function groupsToIpv4(hi, lo) {
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

function expandIpv6PartGroups(part) {
  if (!part) return [];
  const rawTokens = part.split(':').filter(Boolean);
  const out = [];
  for (let i = 0; i < rawTokens.length; i += 1) {
    const token = rawTokens[i];
    if (token.includes('.')) {
      if (i !== rawTokens.length - 1) return null;
      const octets = parseIpv4Octets(token);
      if (!octets) return null;
      out.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      continue;
    }
    if (!/^[0-9a-f]{1,4}$/i.test(token)) return null;
    out.push(parseInt(token, 16));
  }
  return out;
}

function extractEmbeddedIpv4(g) {
  const firstFourZero = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0;
  // IPv4-mapped (::ffff:0:0/96)
  if (firstFourZero && g[4] === 0 && g[5] === 0xffff) {
    return groupsToIpv4(g[6], g[7]);
  }
  // IPv4-compatible (::/96，排除 :: 与 ::1)
  if (firstFourZero && g[4] === 0 && g[5] === 0 && !(g[6] === 0 && (g[7] === 0 || g[7] === 1))) {
    return groupsToIpv4(g[6], g[7]);
  }
  // NAT64 well-known prefix (64:ff9b::/96)
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
    return groupsToIpv4(g[6], g[7]);
  }
  // 6to4 (2002::/16)
  if (g[0] === 0x2002) {
    return groupsToIpv4(g[1], g[2]);
  }
  return null;
}

function expandIpv6(rawIp) {
  const ip = stripHostFormatting(rawIp);
  if (!net.isIPv6(ip)) return null;
  const halves = ip.split('::');
  if (halves.length > 2) return null;
  const left = expandIpv6PartGroups(halves[0]);
  const right = halves.length === 2 ? expandIpv6PartGroups(halves[1]) : [];
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 0 || (halves.length === 1 && missing !== 0)) return null;
  const groups = [...left, ...Array(halves.length === 2 ? missing : 0).fill(0), ...right];
  if (groups.length !== 8) return null;
  return { groups, embeddedIpv4: extractEmbeddedIpv4(groups) };
}

function isBlockedIpv4(ip) {
  const octets = parseIpv4Octets(ip);
  if (!octets) return false;
  const [a, b, c] = octets;
  if (a === 0 || a === 10 || a === 127) return true; // 0/8, 10/8, 127/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64/10 CGNAT + 阿里云 IMDS 100.100.100.200
  if (a === 169 && b === 254) return true; // 169.254/16 Link-Local & IMDS
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16/12 RFC1918
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // 192.0.0/24, TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168/16 RFC1918
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18/15 benchmarking
  if (a >= 224) return true; // 224/4 multicast + 240/4 reserved
  return false;
}

function isBlockedIpv6Groups(g) {
  const isZeroPrefix = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0 && g[6] === 0;
  if (isZeroPrefix && (g[7] === 0 || g[7] === 1)) return true; // :: / ::1
  if ((g[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA (含 fd00:ec2::254)
  if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((g[0] & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  return false;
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
  if (expanded.embeddedIpv4) {
    if (ownLanIps && ownLanIps.has(expanded.embeddedIpv4)) return true;
    if (isBlockedIpv4(expanded.embeddedIpv4)) return true;
  }
  return isBlockedIpv6Groups(expanded.groups);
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

module.exports = {
  stripHostFormatting,
  expandIpv6,
  isBlockedIpv4,
  isBlockedIp,
  normalizeNonStandardIpv4,
};
