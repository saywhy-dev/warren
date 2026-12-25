/**
 * 站点目标解析与 URI 智能打分模块（从 matching.js 拆出）。
 *
 * 铁律：
 * - 严禁 `displayAliases` 双向子串包含（仅接受精确域名匹配或长度 >= 3 的精确主域标签）；
 * - 本地 / IP / 内网主机带显式端口时严格按 `host:port` 隔离匹配；
 * - HTTPS 存录面对 `http://` 目标标出 `protocolDowngrade: true`，供 `autoFill` 排除。
 */
import {
  equivalentPartnersForHost,
  evaluateDomainPolicy,
  extractUrlMeta,
  hostMatchesRule,
  isHttpDowngradeForPolicy,
} from './domain-policy.js';
import {
  canonicalUrlNoHashOf,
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

function umConfiguredUrls(account) {
  const list = [];
  if (account.url) list.push({ raw: account.url, isPrimary: true });
  for (const extraUrl of account.urls || []) {
    if (extraUrl) list.push({ raw: extraUrl, isPrimary: false });
  }
  return list;
}

function umScoreExact(account, targetMeta, pushReason) {
  const targetNoHash = targetMeta.urlNoHash || canonicalUrlNoHashOf(targetMeta.origin);
  if (!targetNoHash) return 0;
  let best = 0;
  for (const item of umConfiguredUrls(account)) {
    const entryNoHash = canonicalUrlNoHashOf(item.raw);
    if (entryNoHash && entryNoHash === targetNoHash) {
      pushReason('match-exact');
      best = Math.max(best, item.isPrimary ? 125 : 110);
    }
  }
  return best;
}

function umHasPrefixBoundary(targetPathSearch, entryPathSearch) {
  if (!targetPathSearch.startsWith(entryPathSearch)) return false;
  if (targetPathSearch.length === entryPathSearch.length) return true;
  const lastChar = entryPathSearch[entryPathSearch.length - 1];
  if (lastChar === '/' || lastChar === '?' || lastChar === '&' || lastChar === '=') return true;
  const nextChar = targetPathSearch[entryPathSearch.length];
  return nextChar === '/' || nextChar === '?' || nextChar === '&' || nextChar === '#';
}

function umStrictPortMatches(entry, targetMeta) {
  if (!entry.hasExplicitPort && !entry.protocol) return true;
  const entryPort = entry.port || defaultPortForProtocol(entry.protocol);
  if (!entryPort) return true;
  const targetPort = targetMeta.port || defaultPortForProtocol(targetMeta.protocol);
  if (!targetPort) return false;
  return targetPort === entryPort;
}

function umScoreStartsWith(account, targetMeta, pushReason) {
  if (!targetMeta.origin) return 0;
  const targetPathSearch = `${targetMeta.pathname || '/'}${targetMeta.search || ''}`;
  let best = 0;
  for (const item of umConfiguredUrls(account)) {
    const entryMeta = extractUrlMeta(item.raw);
    // 严格安全边界：origin（scheme://host[:port]）必须完全相等，严防 https://example.com 命中 https://example.com.evil.com
    if (!entryMeta.origin || entryMeta.origin !== targetMeta.origin) continue;
    const entryPathSearch = `${entryMeta.pathname || '/'}${entryMeta.search || ''}`;
    if (umHasPrefixBoundary(targetPathSearch, entryPathSearch)) {
      pushReason('match-starts-with');
      best = Math.max(best, item.isPrimary ? 115 : 102);
    }
  }
  return best;
}

function umScoreStrictHost(account, targetMeta, pushReason) {
  if (!targetMeta.host) return 0;
  let best = 0;
  const checkEntry = (rawValue, kind, primaryScore, reason) => {
    const entry = parseStrictDomainEntry(rawValue, kind);
    if (!entry) return;
    if (entry.host !== targetMeta.host) return;
    if (!umStrictPortMatches(entry, targetMeta)) return;
    pushReason(reason);
    best = Math.max(best, primaryScore);
  };
  if (account.url) checkEntry(account.url, 'url', 110, 'match-host');
  for (const extraUrl of account.urls || []) checkEntry(extraUrl, 'url', 98, 'match-host');
  for (const allowed of account.allowedHosts || []) checkEntry(allowed, 'host', 88, 'match-host');
  return best;
}

function umScoreEquivalentPartner(account, targetMeta, equivalentGroups, pushReason) {
  if (!targetMeta.host || isBoundaryLocalHost(targetMeta.host)) return 0;
  if (!Array.isArray(equivalentGroups) || equivalentGroups.length === 0) return 0;
  const targetReg = targetMeta.registrableDomain || registrableDomainOf(targetMeta.host);
  if (!targetReg) return 0;

  const accountHosts = [
    extractUrlMeta(account.url).host,
    ...(account.urls || []).map((u) => extractUrlMeta(u).host),
    ...(account.allowedHosts || []).map((h) => {
      const entry = parseStrictDomainEntry(h, 'host');
      return entry ? entry.host : '';
    }),
  ].filter(Boolean);

  for (const accHost of accountHosts) {
    if (isBoundaryLocalHost(accHost)) continue;
    const partners = equivalentPartnersForHost(accHost, equivalentGroups);
    if (partners.some((p) => p === targetReg || hostMatchesRule(targetMeta.host, p))) {
      pushReason('equivalent-domain');
      return 58;
    }
  }
  return 0;
}

function scoreSiteMatchByMode(account, targetMeta, matchMode, equivalentGroups, pushReason) {
  if (!targetMeta.host) return 0;
  if (matchMode === 'exact') {
    return umScoreExact(account, targetMeta, pushReason);
  }
  if (matchMode === 'startsWith') {
    return umScoreStartsWith(account, targetMeta, pushReason);
  }
  if (matchMode === 'host') {
    return umScoreStrictHost(account, targetMeta, pushReason);
  }
  if (matchMode === 'baseDomain') {
    let best = 0;
    const urlScore = Math.max(
      umScoreUrlEntry(account.url, targetMeta, true, pushReason),
      ...(account.urls || []).map((u) => umScoreUrlEntry(u, targetMeta, false, pushReason)),
    );
    best = Math.max(best, urlScore);
    for (const allowed of account.allowedHosts || []) {
      best = Math.max(best, umScoreAllowedHost(allowed, targetMeta, pushReason));
    }
    best = Math.max(best, umScoreEquivalentPartner(account, targetMeta, equivalentGroups, pushReason));
    return best;
  }
  // 'auto'（默认）：保留 W2 评分并叠加 equivalentDomains（边界/本地/IP 主机仍按精确 host[:port] 隔离）
  const baseScore = scoreSiteMatch(account, targetMeta, pushReason);
  const eqScore = umScoreEquivalentPartner(account, targetMeta, equivalentGroups, pushReason);
  return Math.max(baseScore, eqScore);
}

function isProtocolDowngradeForTarget(account, targetUrlOrMeta, equivalentGroups = []) {
  const urlOrOrigin =
    typeof targetUrlOrMeta === 'string'
      ? targetUrlOrMeta
      : targetUrlOrMeta && targetUrlOrMeta.origin
        ? targetUrlOrMeta.origin
        : '';
  if (!urlOrOrigin) return false;
  const policy = evaluateDomainPolicy(account);
  return isHttpDowngradeForPolicy(urlOrOrigin, policy, equivalentGroups);
}

export function doesUrlSatisfyMatchMode(account, targetUrl, matchMode = 'auto', equivalentGroups = []) {
  const mode = matchMode || account.matchMode || 'auto';
  if (mode === 'never') return false;
  const targetMeta = extractUrlMeta(targetUrl);
  if (!targetMeta.host) return false;
  const reasons = [];
  const score = scoreSiteMatchByMode(account, targetMeta, mode, equivalentGroups, (r) => reasons.push(r));
  return score > 0;
}

export function umScoreAccountForTarget(account, targetMeta, environmentId, query, caller = 'agent', options = {}) {
  const matchMode = account && typeof account.matchMode === 'string' ? account.matchMode : 'auto';
  const equivalentGroups = Array.isArray(options.equivalentGroups) ? options.equivalentGroups : [];

  if (matchMode === 'never') {
    return { score: 0, reasons: ['match-mode-never'], protocolDowngrade: false };
  }

  const reasons = [];
  const pushReason = (r) => {
    if (!reasons.includes(r)) reasons.push(r);
  };

  const siteScore = scoreSiteMatchByMode(account, targetMeta, matchMode, equivalentGroups, pushReason);
  const queryScore = scoreQueryMatch(account, query, caller, pushReason);
  const hasContextSignal = targetMeta.host ? siteScore > 0 : query ? queryScore > 0 : true;
  if (!hasContextSignal) {
    return { score: 0, reasons: [], protocolDowngrade: false };
  }

  const protocolDowngrade =
    targetMeta.protocol === 'http:' && isProtocolDowngradeForTarget(account, targetMeta, equivalentGroups);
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
