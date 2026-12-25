/**
 * 站点目标解析与 URI 智能打分模块（从 matching.js 拆出）。
 *
 * 铁律：
 * - 严禁 `displayAliases` 双向子串包含（仅接受精确域名匹配或长度 >= 3 的精确主域标签）；
 * - 本地 / IP / 内网主机带显式端口时严格按 `host:port` 隔离匹配；
 * - HTTPS 存录面对 `http://` 目标标出 `protocolDowngrade: true`，供 `autoFill` 排除。
 */
import { evaluateDomainPolicy, extractUrlMeta, hostMatchesRule, isHttpDowngradeForPolicy } from './domain-policy.js';
import {
  defaultPortForProtocol,
  isBoundaryLocalHost,
  parseStrictDomainEntry,
  registrableDomainOf,
} from './host-parser.js';

function umExtractDomainCandidate(rawItem, strictDomain) {
  const s = String(rawItem || '').trim();
  if (!s) return '';
  if (/^https?:\/\//i.test(s)) {
    return extractUrlMeta(s).host;
  }
  if (strictDomain) {
    if (/\s/.test(s)) return '';
    if (s.toLowerCase() === 'localhost') return 'localhost';
    if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i.test(s)) {
      return '';
    }
  }
  return extractUrlMeta(s.replace(/^\*\./, '')).host;
}

function umPortMatches(entry, targetMeta) {
  if (!entry.hasExplicitPort && !entry.protocol) return true;
  if (!isBoundaryLocalHost(entry.host)) return true;
  const entryPort = entry.port || defaultPortForProtocol(entry.protocol);
  if (!entryPort) return true;
  const targetPort = targetMeta.port || defaultPortForProtocol(targetMeta.protocol);
  return targetPort === entryPort;
}

function umPrimaryLabelOf(host) {
  if (!host || isBoundaryLocalHost(host)) return '';
  const reg = registrableDomainOf(host);
  if (!reg) return '';
  const dotIdx = reg.indexOf('.');
  return dotIdx > 0 ? reg.slice(0, dotIdx).toLowerCase() : reg.toLowerCase();
}

function umScoreUrlEntry(rawUrl, targetMeta, isPrimary, pushReason) {
  if (!rawUrl) return 0;
  const m = extractUrlMeta(rawUrl);
  if (!m.host) return 0;
  const entry = parseStrictDomainEntry(rawUrl, 'url');
  if (entry && !umPortMatches(entry, targetMeta)) return 0;

  if (targetMeta.origin && m.origin && targetMeta.origin === m.origin) {
    pushReason(isPrimary ? 'exact-origin' : 'extra-url-origin');
    return isPrimary ? 120 : 100;
  }
  if (m.hostWithPort && targetMeta.hostWithPort === m.hostWithPort) {
    pushReason('exact-host-port');
    return isPrimary ? 105 : 92;
  }
  if (m.host === targetMeta.host) {
    pushReason(isPrimary ? 'exact-host' : 'extra-url-host');
    return isPrimary ? 95 : 90;
  }
  if (!isBoundaryLocalHost(m.host) && m.registrableDomain && m.registrableDomain === targetMeta.registrableDomain) {
    pushReason('same-domain');
    return 60;
  }
  return 0;
}

function umScoreAllowedHost(allowed, targetMeta, pushReason) {
  const entry = parseStrictDomainEntry(allowed, 'host');
  if (!entry || !umPortMatches(entry, targetMeta)) return 0;
  if (!hostMatchesRule(targetMeta.host, entry.host)) return 0;
  pushReason('allowed-host');
  return targetMeta.host === entry.host ? 88 : 75;
}

function umScoreAlias(alias, targetMeta, pushReason) {
  const a = String(alias || '')
    .trim()
    .toLowerCase();
  if (!a) return 0;
  const aliasHost = umExtractDomainCandidate(a, true);
  if (aliasHost && hostMatchesRule(targetMeta.host, aliasHost)) {
    pushReason('alias-host');
    return 70;
  }
  // 清除双向子串包含：仅当规范化别名长度 >= 3 且与目标 host 或主域标签精确相等时计分
  if (a.length < 3) return 0;
  const primaryLabel = umPrimaryLabelOf(targetMeta.host);
  if (a === targetMeta.host || (primaryLabel && a === primaryLabel)) {
    pushReason('alias-match');
    return 45;
  }
  return 0;
}

function scoreSiteMatch(account, targetMeta, pushReason) {
  if (!targetMeta.host) return 0;
  let siteScore = umScoreUrlEntry(account.url, targetMeta, true, pushReason);

  for (const extraUrl of account.urls || []) {
    siteScore = Math.max(siteScore, umScoreUrlEntry(extraUrl, targetMeta, false, pushReason));
  }
  for (const allowed of account.allowedHosts || []) {
    siteScore = Math.max(siteScore, umScoreAllowedHost(allowed, targetMeta, pushReason));
  }
  for (const alias of account.displayAliases || []) {
    siteScore = Math.max(siteScore, umScoreAlias(alias, targetMeta, pushReason));
  }
  return siteScore;
}

function scoreQueryMatch(account, query, caller, pushReason) {
  if (!query) return 0;
  const q = query.toLowerCase();
  const hay = [
    account.name,
    account.url,
    ...(account.urls || []),
    // Agent 通道不把明文 username 纳入匹配打分，防侧信道枚举用户名
    ...(caller === 'ui' ? [account.username] : []),
    account.note,
    account.tags,
    ...(account.displayAliases || []),
    ...(account.appHints || []),
  ]
    .join(' ')
    .toLowerCase();
  if (!hay.includes(q)) return 0;
  pushReason('query-match');
  return 40;
}

function scorePreferenceBonus(account, pushReason) {
  let bonus = 0;
  if (account.pinned) {
    bonus += 15;
    pushReason('pinned');
  }
  if (account.useCount > 0) {
    bonus += Math.min(15, account.useCount);
    pushReason('frequent');
  }
  if (account.lastUsedAt) {
    const ageDays = (Date.now() - Date.parse(account.lastUsedAt)) / 86_400_000;
    if (Number.isFinite(ageDays) && ageDays >= 0 && ageDays <= 30) {
      bonus += Math.max(1, Math.round(10 - ageDays / 3));
      pushReason('recent');
    }
  }
  return bonus;
}

function isProtocolDowngradeForTarget(account, targetUrlOrMeta) {
  const urlOrOrigin =
    typeof targetUrlOrMeta === 'string'
      ? targetUrlOrMeta
      : targetUrlOrMeta && targetUrlOrMeta.origin
        ? targetUrlOrMeta.origin
        : '';
  if (!urlOrOrigin) return false;
  const policy = evaluateDomainPolicy(account);
  return isHttpDowngradeForPolicy(urlOrOrigin, policy);
}

export function umScoreAccountForTarget(account, targetMeta, environmentId, query, caller = 'agent') {
  const reasons = [];
  const pushReason = (r) => {
    if (!reasons.includes(r)) reasons.push(r);
  };

  const siteScore = scoreSiteMatch(account, targetMeta, pushReason);
  const queryScore = scoreQueryMatch(account, query, caller, pushReason);
  const hasContextSignal = targetMeta.host ? siteScore > 0 : query ? queryScore > 0 : true;
  if (!hasContextSignal) {
    return { score: 0, reasons: [], protocolDowngrade: false };
  }

  const protocolDowngrade = targetMeta.protocol === 'http:' && isProtocolDowngradeForTarget(account, targetMeta);
  if (protocolDowngrade) pushReason('protocol-downgrade');

  let score = siteScore + queryScore;
  if (environmentId && Array.isArray(account.envIds) && account.envIds.includes(environmentId)) {
    score += 25;
    pushReason('preferred-env');
  }
  if (score > 0 || (!targetMeta.host && !query)) {
    score += scorePreferenceBonus(account, pushReason);
  }
  return { score, reasons, protocolDowngrade };
}
