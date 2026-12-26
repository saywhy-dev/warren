/**
 * 账号管理插件纯领域策略层（零宿主 ctx、零 SQLite、零 UI 框架依赖）。
 *
 * 独占职责：
 * - 统一错误构造与基础字段/数组/选择器校验；
 * - 域名绑定校验与三态推导（unrestricted | restricted | invalid）；
 * - 协议降级与本地/内网主机端口隔离策略聚合（`evaluateDomainPolicy`）。
 */
import {
  defaultPortForProtocol,
  hasControlChar,
  hpExtractUrlMeta,
  isBarePublicSuffix,
  isBoundaryLocalHost,
  parseStrictDomainEntry,
  parseStrictDomainHost,
  registrableDomainOf,
} from './host-parser.js';

export const extractUrlMeta = hpExtractUrlMeta;

export const RESERVED_FIELD_KEYS = new Set(['username', 'password', 'totp', 'submit', 'extra']);

export const MATCH_MODES = ['auto', 'baseDomain', 'host', 'startsWith', 'exact', 'never'];
export const MATCH_MODE_SET = new Set(MATCH_MODES);
export const EQUIVALENT_DOMAINS_KV_KEY = 'settings:equivalentDomains';

export function validateMatchMode(value, defaultValue = 'auto') {
  if (value === undefined || value === null || value === '') return defaultValue;
  if (typeof value !== 'string') {
    throw accountError('ACCOUNT_INVALID_MATCH_MODE', 'matchMode 必须是字符串');
  }
  const trimmed = value.trim();
  if (!MATCH_MODE_SET.has(trimmed)) {
    throw accountError('ACCOUNT_INVALID_MATCH_MODE', `非法 matchMode: ${trimmed}（仅支持 ${MATCH_MODES.join(' / ')}）`);
  }
  return trimmed;
}

export function normalizeEquivalentDomainsInput(rawGroups) {
  if (!Array.isArray(rawGroups)) {
    throw accountError('ACCOUNT_INVALID_DOMAIN', 'groups 必须是二维域名数组');
  }
  if (rawGroups.length > 50) {
    throw accountError('ACCOUNT_INVALID_DOMAIN', '等价域名组最多 50 组');
  }
  const normalizedGroups = [];
  for (let i = 0; i < rawGroups.length; i += 1) {
    const group = rawGroups[i];
    if (!Array.isArray(group)) {
      throw accountError('ACCOUNT_INVALID_DOMAIN', `等价域名组 #${i + 1} 必须是域名数组`);
    }
    const seen = new Set();
    const cleaned = [];
    for (const rawDomain of group) {
      if (typeof rawDomain !== 'string' || hasControlChar(rawDomain)) {
        throw accountError('ACCOUNT_INVALID_DOMAIN', `等价域名组 #${i + 1} 包含非法域名值`);
      }
      const trimmed = rawDomain.trim().toLowerCase();
      if (!trimmed || trimmed.includes('*') || trimmed.includes('://') || trimmed.includes('/')) {
        throw accountError('ACCOUNT_INVALID_DOMAIN', `等价域名组 #${i + 1} 禁止空值、通配符或 URL 路径: ${rawDomain}`);
      }
      const host = parseStrictDomainHost(trimmed, 'host');
      if (!host || isBarePublicSuffix(host)) {
        throw accountError('ACCOUNT_INVALID_DOMAIN', `等价域名组 #${i + 1} 包含非法域名或裸公共后缀: ${rawDomain}`);
      }
      if (isBoundaryLocalHost(host)) {
        throw accountError('ACCOUNT_INVALID_DOMAIN', `等价域名组 #${i + 1} 禁止包含本地/IP/内网边界主机: ${rawDomain}`);
      }
      const canonical = registrableDomainOf(host);
      if (!canonical || isBarePublicSuffix(canonical)) {
        throw accountError('ACCOUNT_INVALID_DOMAIN', `等价域名组 #${i + 1} 包含非法域名或裸公共后缀: ${rawDomain}`);
      }
      if (host !== canonical) {
        throw accountError(
          'ACCOUNT_INVALID_DOMAIN',
          `等价域名组 #${i + 1} 请填写主域名 ${canonical}（禁止传入子域名 ${host} 以避免静默扩大匹配范围）`,
        );
      }
      if (!seen.has(canonical)) {
        seen.add(canonical);
        cleaned.push(canonical);
      }
    }
    if (cleaned.length < 2) {
      throw accountError('ACCOUNT_INVALID_DOMAIN', `等价域名组 #${i + 1} 至少需要 2 个不同的合法域名`);
    }
    normalizedGroups.push(cleaned);
  }
  return normalizedGroups;
}

export function equivalentPartnersForHost(rawHost, equivalentGroups) {
  if (!rawHost || !Array.isArray(equivalentGroups) || equivalentGroups.length === 0) return [];
  const host = String(rawHost).trim().toLowerCase().replace(/\.$/, '');
  if (!host || isBoundaryLocalHost(host)) return [];
  const reg = registrableDomainOf(host);
  if (!reg) return [];
  const partners = new Set();
  for (const group of equivalentGroups) {
    if (!Array.isArray(group)) continue;
    const lowerGroup = group
      .map((d) =>
        String(d || '')
          .trim()
          .toLowerCase()
          .replace(/\.$/, ''),
      )
      .filter(Boolean);
    if (!lowerGroup.some((d) => d === host || d === reg || registrableDomainOf(d) === reg)) continue;
    for (const d of lowerGroup) {
      if (d !== host && d !== reg) partners.add(d);
    }
  }
  return [...partners];
}

export function expandEquivalentDomains(hosts, equivalentGroups) {
  const out = new Set();
  for (const h of hosts || []) {
    if (h) out.add(h);
    for (const partner of equivalentPartnersForHost(h, equivalentGroups)) {
      out.add(partner);
    }
  }
  return [...out];
}

export function accountError(code, message, extra) {
  const err = /** @type {Error & { code?: string, [key: string]: unknown }} */ (new Error(message));
  err.code = code;
  if (extra && typeof extra === 'object') {
    for (const [key, value] of Object.entries(extra)) {
      err[key] = value;
    }
  }
  return err;
}

export function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function raw(input, key, max) {
  const value = String((input && input[key]) || '');
  if (value.length > max) {
    throw accountError('ACCOUNT_FIELD_TOO_LONG', `${key} 不能超过 ${max} 个字符`);
  }
  return value;
}

export function text(input, key, max) {
  return raw(input, key, max).trim();
}

export function required(input, key, max) {
  const value = text(input, key, max);
  if (!value) throw accountError('ACCOUNT_FIELD_REQUIRED', `${key} 不能为空`);
  return value;
}

export function stringArray(input, key, maxItems, maxLength) {
  if (!input || input[key] === undefined) return undefined;
  const value = input[key];
  if (!Array.isArray(value) || value.length > maxItems) {
    throw accountError('ACCOUNT_FIELD_INVALID', `${key} 必须是字符串数组，最多 ${maxItems} 项`);
  }
  return JSON.stringify(
    value.map((item) => {
      const textValue = String(item || '').trim();
      if (!textValue || textValue.length > maxLength) {
        throw accountError('ACCOUNT_FIELD_INVALID', `${key} 的每项必须为 1-${maxLength} 个字符`);
      }
      return textValue;
    }),
  );
}

export function normalizeExtraFieldsInput(value, key = 'extraFields') {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) {
    throw accountError('ACCOUNT_FIELD_INVALID', `${key} 必须是键值对象`);
  }
  const entries = Object.entries(value);
  if (entries.length > 30) {
    throw accountError('ACCOUNT_FIELD_INVALID', `${key} 最多 30 个字段`);
  }
  const out = {};
  for (const [k, v] of entries) {
    const fieldKey = String(k || '').trim();
    if (!fieldKey || fieldKey.length > 100 || RESERVED_FIELD_KEYS.has(fieldKey)) {
      throw accountError('ACCOUNT_FIELD_INVALID', `${key} 包含非法字段名: ${fieldKey}`);
    }
    const fieldVal = v === null || v === undefined ? '' : String(v);
    if (fieldVal.length > 4096) {
      throw accountError('ACCOUNT_FIELD_TOO_LONG', `${key}.${fieldKey} 不能超过 4096 个字符`);
    }
    out[fieldKey] = fieldVal;
  }
  return JSON.stringify(out);
}

export function normalizeSelectorTarget(value, key) {
  if (typeof value === 'string') {
    const s = value.trim();
    if (!s || s.length > 500) {
      throw accountError('ACCOUNT_FIELD_INVALID', `selectors.${key} 必须为 1-500 字符`);
    }
    return s;
  }
  if (isPlainObject(value)) {
    const json = JSON.stringify(value);
    if (json.length > 500) {
      throw accountError('ACCOUNT_FIELD_TOO_LONG', `selectors.${key} 过大`);
    }
    return value;
  }
  throw accountError('ACCOUNT_FIELD_INVALID', `selectors.${key} 必须是选择器字符串或目标对象`);
}

export function normalizeSelectorsInput(value, key = 'selectors') {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) {
    throw accountError('ACCOUNT_FIELD_INVALID', `${key} 必须是对象`);
  }
  const entries = Object.entries(value);
  if (entries.length > 20) {
    throw accountError('ACCOUNT_FIELD_INVALID', `${key} 最多 20 项`);
  }
  const out = {};
  for (const [k, v] of entries) {
    const selKey = String(k || '').trim();
    if (!selKey || selKey.length > 100) {
      throw accountError('ACCOUNT_FIELD_INVALID', `${key} 键名非法`);
    }
    if (v === null || v === undefined || v === '') continue;
    out[selKey] = normalizeSelectorTarget(v, selKey);
  }
  return JSON.stringify(out);
}

export function idOf(input) {
  const id = Number(input && input.id);
  if (!Number.isInteger(id) || id <= 0) throw accountError('ACCOUNT_NO_ID', '需要有效的 id');
  return id;
}

export function hostMatchesRule(host, ruleHost) {
  if (!host || !ruleHost) return false;
  const h = host.toLowerCase();
  const d = ruleHost.toLowerCase().replace(/^\*?\./, '');
  if (!d) return false;
  if (!d.includes('.') || isBoundaryLocalHost(d)) return h === d;
  return h === d || h.endsWith(`.${d}`);
}

function dpInvalidDomainError(fieldName, reason) {
  return accountError('ACCOUNT_INVALID_DOMAIN', `${fieldName} ${reason}`);
}

export function validateDomainFieldValue(input, key, max, kind) {
  if (!input || input[key] === undefined || input[key] === null) return '';
  if (typeof input[key] !== 'string') {
    throw dpInvalidDomainError(key, '必须是字符串（合法域名或 http/https URL）');
  }
  const rawValue = input[key];
  if (rawValue.length > max) {
    throw accountError('ACCOUNT_FIELD_TOO_LONG', `${key} 不能超过 ${max} 个字符`);
  }
  if (hasControlChar(rawValue)) {
    throw dpInvalidDomainError(key, '不能包含控制字符');
  }
  const trimmed = rawValue.trim();
  if (!trimmed) return '';
  if (!parseStrictDomainHost(trimmed, kind)) {
    throw dpInvalidDomainError(key, '格式非法（禁止裸公共后缀、公共后缀通配、空白、裸 * 或非 http/https 协议）');
  }
  return trimmed;
}

export function validateDomainArrayInput(input, key, maxItems, maxLength, kind) {
  if (!input || input[key] === undefined) return undefined;
  const value = input[key];
  if (!Array.isArray(value) || value.length > maxItems) {
    throw dpInvalidDomainError(key, `必须是字符串数组，最多 ${maxItems} 项`);
  }
  const normalized = value.map((item) => {
    if (typeof item !== 'string') {
      throw dpInvalidDomainError(key, '每一项都必须是合法域名或 URL 字符串');
    }
    if (hasControlChar(item)) {
      throw dpInvalidDomainError(key, '包含控制字符，已拒绝写入');
    }
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > maxLength) {
      throw dpInvalidDomainError(key, `每一项必须为 1-${maxLength} 个字符且不能为空`);
    }
    if (!parseStrictDomainHost(trimmed, kind)) {
      throw dpInvalidDomainError(key, '包含非法域名、裸公共后缀或公共后缀通配（禁止空白、裸 * 或非 http/https 协议）');
    }
    return trimmed;
  });
  return JSON.stringify(normalized);
}

function dpParseRawDomainArray(rawValue) {
  if (Array.isArray(rawValue)) return { ok: true, items: rawValue };
  if (rawValue === undefined || rawValue === null) return { ok: true, items: [] };
  const str = String(rawValue);
  if (!str.trim()) return { ok: true, items: [] };
  try {
    const parsed = JSON.parse(str);
    if (!Array.isArray(parsed)) return { ok: false, items: [] };
    return { ok: true, items: parsed };
  } catch (err) {
    console.warn('[account-manager:domain-policy] domain array JSON parse failed:', err);
    return { ok: false, items: [] };
  }
}

function dpCollectDomainEntries(source) {
  const isRawRow = Boolean(source && Object.prototype.hasOwnProperty.call(source, 'allowed_hosts'));
  const rawUrl = source && source.url !== undefined && source.url !== null ? String(source.url) : '';
  const urlsParsed = dpParseRawDomainArray(source ? source.urls : []);
  const hostsParsed = dpParseRawDomainArray(isRawRow ? source.allowed_hosts : source ? source.allowedHosts : []);
  const hasCorruptArray = !urlsParsed.ok || !hostsParsed.ok;
  const entries = [];
  if (hasControlChar(rawUrl) || rawUrl.trim().length > 0) {
    entries.push({ value: rawUrl, kind: 'url', field: 'url' });
  }
  for (const item of urlsParsed.items) {
    entries.push({ value: item, kind: 'url', field: 'urls' });
  }
  for (const item of hostsParsed.items) {
    entries.push({ value: item, kind: 'host', field: 'allowedHosts' });
  }
  return { entries, hasCorruptArray };
}

/**
 * 推导账号域名绑定三态（保持既有 `{ domainRestriction, allowedDomains, invalidCount }` 契约）：
 * - unrestricted：url / urls / allowedHosts 均真未配置
 * - restricted：至少一项有效且无非法项
 * - invalid：存在非空但格式非法（含裸公共后缀 / JSON 损坏）的配置，填充时必须阻断
 */
export function evaluateDomainRestriction(source) {
  const { entries, hasCorruptArray } = dpCollectDomainEntries(source);
  const allowedSet = new Set();
  let invalidCount = hasCorruptArray ? 1 : 0;

  for (const entry of entries) {
    const host = parseStrictDomainHost(entry.value, entry.kind);
    if (host) allowedSet.add(host);
    else invalidCount += 1;
  }
  const allowedDomains = [...allowedSet];
  if (hasCorruptArray || invalidCount > 0 || (entries.length > 0 && allowedDomains.length === 0)) {
    return { domainRestriction: 'invalid', allowedDomains, invalidCount: Math.max(1, invalidCount) };
  }
  if (entries.length === 0) {
    return { domainRestriction: 'unrestricted', allowedDomains: [], invalidCount: 0 };
  }
  return { domainRestriction: 'restricted', allowedDomains, invalidCount: 0 };
}

/**
 * 推导面向宿主 `fillSecret` 与 `match` 的完整域名/来源策略：
 * - `hostAllowedDomains`：对显式带端口的本地/IP/内网主机保留 `host:port` 以严格隔离端口；
 * - `allowedOrigins`：规范化 `scheme://host[:port]` 列表；
 * - `httpsOrigins` / `httpOrigins`：用于判定 HTTPS → HTTP 协议降级阻断。
 */
export function evaluateDomainPolicy(source) {
  const { entries, hasCorruptArray } = dpCollectDomainEntries(source);
  const allowedSet = new Set();
  const hostAllowedSet = new Set();
  const allowedOriginsSet = new Set();
  const httpsEntries = [];
  const httpEntries = [];
  let invalidCount = hasCorruptArray ? 1 : 0;

  for (const entry of entries) {
    const parsed = parseStrictDomainEntry(entry.value, entry.kind);
    if (!parsed) {
      invalidCount += 1;
      continue;
    }
    allowedSet.add(parsed.host);
    const keepPort = isBoundaryLocalHost(parsed.host) && (parsed.hasExplicitPort || Boolean(parsed.protocol));
    const effectivePort = parsed.port || defaultPortForProtocol(parsed.protocol);
    hostAllowedSet.add(keepPort && effectivePort ? `${parsed.host}:${effectivePort}` : parsed.host);
    if (parsed.origin) {
      allowedOriginsSet.add(parsed.origin);
      if (parsed.protocol === 'https:') httpsEntries.push(parsed);
      else if (parsed.protocol === 'http:') httpEntries.push(parsed);
    }
  }

  const allowedDomains = [...allowedSet];
  let domainRestriction = 'restricted';
  if (hasCorruptArray || invalidCount > 0 || (entries.length > 0 && allowedDomains.length === 0)) {
    domainRestriction = 'invalid';
    invalidCount = Math.max(1, invalidCount);
  } else if (entries.length === 0) {
    domainRestriction = 'unrestricted';
  }

  return {
    domainRestriction,
    allowedDomains,
    hostAllowedDomains: [...hostAllowedSet],
    allowedOrigins: [...allowedOriginsSet],
    httpsEntries,
    httpEntries,
    invalidCount,
  };
}

/** 判定目标 URL 对给定账号策略是否构成 HTTPS → HTTP 协议降级（可选含等价域名组）。 */
export function isHttpDowngradeForPolicy(targetUrlOrOrigin, policy, equivalentGroups = []) {
  if (!policy || !policy.httpsEntries || policy.httpsEntries.length === 0) return false;
  const target = extractUrlMeta(targetUrlOrOrigin);
  if (!target.host || target.protocol !== 'http:') return false;
  const targetPort = target.port || defaultPortForProtocol(target.protocol);
  const hasHttpMatch = (policy.httpEntries || []).some((entry) => {
    const entryPort = entry.port || defaultPortForProtocol(entry.protocol);
    return entry.host === target.host && entryPort === targetPort;
  });
  if (hasHttpMatch) return false;
  return policy.httpsEntries.some((entry) => {
    if (isBarePublicSuffix(entry.host)) return false;
    if (hostMatchesRule(target.host, entry.host)) return true;
    const partners = equivalentPartnersForHost(entry.host, equivalentGroups);
    return partners.some((partner) => hostMatchesRule(target.host, partner));
  });
}
