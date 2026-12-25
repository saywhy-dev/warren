/**
 * 账号管理插件纯领域策略层（零宿主 ctx、零 SQLite、零 UI 框架依赖）。
 *
 * 独占职责：
 * - 统一错误构造与基础字段/数组/选择器校验；
 * - URL 与域名规范化、严格域名解析与白名单规则校验；
 * - F21 域名绑定三态推导（unrestricted | restricted | invalid，兼容既有契约与单测）。
 */

export const RESERVED_FIELD_KEYS = new Set(['username', 'password', 'totp', 'submit', 'extra']);

const TWO_PART_PUBLIC_SUFFIXES = new Set([
  'co.uk',
  'org.uk',
  'ac.uk',
  'gov.uk',
  'com.cn',
  'net.cn',
  'org.cn',
  'gov.cn',
  'edu.cn',
  'co.jp',
  'ne.jp',
  'or.jp',
  'com.au',
  'net.au',
  'org.au',
  'com.tw',
  'com.hk',
  'co.kr',
  'com.sg',
  'com.br',
]);

const IPV4_PART_RE = /^\d{1,3}$/;
const DOMAIN_LABEL_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/i;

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

export function registrableDomainOf(host) {
  if (!host) return '';
  if (host === 'localhost' || /^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(':')) {
    return host;
  }
  const parts = host.split('.').filter(Boolean);
  if (parts.length <= 2) return parts.join('.');
  const lastTwo = `${parts[parts.length - 2]}.${parts[parts.length - 1]}`;
  if (TWO_PART_PUBLIC_SUFFIXES.has(lastTwo) && parts.length >= 3) {
    return parts.slice(-3).join('.');
  }
  return lastTwo;
}

export function extractUrlMeta(rawInput) {
  const s = String(rawInput || '').trim();
  if (!s) return { origin: '', host: '', hostWithPort: '', registrableDomain: '' };
  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(s);
  const candidate = hasScheme ? s : `https://${s.replace(/^\.+/, '')}`;
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    return { origin: '', host: '', hostWithPort: '', registrableDomain: '' };
  }
  const host = parsed.hostname.toLowerCase();
  if (!host) return { origin: '', host: '', hostWithPort: '', registrableDomain: '' };
  const hostWithPort = parsed.host.toLowerCase();
  const origin = hasScheme ? parsed.origin.toLowerCase() : '';
  return {
    origin,
    host,
    hostWithPort,
    registrableDomain: registrableDomainOf(host),
  };
}

export function hostMatchesRule(host, ruleHost) {
  if (!host || !ruleHost) return false;
  const h = host.toLowerCase();
  const d = ruleHost.toLowerCase().replace(/^\*?\./, '');
  if (!d) return false;
  return h === d || h.endsWith(`.${d}`);
}

function hasControlChar(value) {
  const str = String(value ?? '');
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function isValidIpv4(host) {
  const parts = host.split('.');
  if (parts.length !== 4) return false;
  return parts.every((part) => {
    if (!IPV4_PART_RE.test(part)) return false;
    const num = Number(part);
    return num >= 0 && num <= 255;
  });
}

function isValidHostname(rawHost) {
  const host = String(rawHost || '').toLowerCase();
  if (!host || host.length > 253) return false;
  if (hasControlChar(host) || /\s/.test(host) || host.includes('*')) return false;
  if (host === 'localhost') return true;
  if (isValidIpv4(host)) return true;
  if (host.startsWith('[') && host.endsWith(']')) {
    const inner = host.slice(1, -1);
    if (!inner || !inner.includes(':')) return false;
    try {
      return new URL(`http://${host}`).hostname.toLowerCase() === host;
    } catch {
      return false;
    }
  }
  if (host.includes(':')) {
    try {
      const normalized = `[${host}]`;
      return new URL(`http://${normalized}`).hostname.toLowerCase() === normalized;
    } catch {
      return false;
    }
  }
  if (/^\d+(\.\d+)*$/.test(host)) return false;
  const labels = host.split('.');
  if (labels.length < 2) return false;
  return labels.every((label) => DOMAIN_LABEL_RE.test(label));
}

export function parseStrictDomainHost(rawItem, kind) {
  if (typeof rawItem !== 'string') return '';
  if (hasControlChar(rawItem)) return '';
  const s = rawItem.trim();
  if (!s || /\s/.test(s)) return '';

  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(s);
  const hasDoubleSlashScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(s);
  if (hasDoubleSlashScheme) {
    let parsed;
    try {
      parsed = new URL(s);
    } catch {
      return '';
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    if (!isValidHostname(parsed.hostname)) return '';
    return parsed.hostname.toLowerCase();
  }

  if (kind === 'url') {
    if (hasScheme && !/^[a-z0-9.-]+:\d+([/?#]|$)/i.test(s) && !/^\[[0-9a-f:]+\]:\d+([/?#]|$)/i.test(s)) {
      return '';
    }
    if (s.startsWith('/') || s.includes('*')) return '';
    let parsed;
    try {
      parsed = new URL(`https://${s}`);
    } catch {
      return '';
    }
    if (!isValidHostname(parsed.hostname)) return '';
    return parsed.hostname.toLowerCase();
  }

  // kind === 'host' (allowedHosts)
  if (s.includes('/') || s.includes('?') || s.includes('#') || s.includes('@')) return '';
  if (hasScheme && !/^[a-z0-9.-]+:\d+$/i.test(s) && !/^\[[0-9a-f:]+\]:\d+$/i.test(s)) {
    if (!isValidHostname(s)) return '';
  }
  let candidate = s;
  if (candidate.startsWith('*.')) {
    candidate = candidate.slice(2);
    if (!candidate || candidate.includes('*')) return '';
    const hostWithoutPort = candidate.replace(/:\d+$/, '');
    if (hostWithoutPort === 'localhost' || isValidIpv4(hostWithoutPort) || hostWithoutPort.includes(':')) {
      return '';
    }
    if (!isValidHostname(hostWithoutPort)) return '';
    return hostWithoutPort.toLowerCase();
  }
  if (candidate.includes('*')) return '';
  if (candidate.includes(':') && !candidate.startsWith('[') && isValidHostname(candidate)) {
    return `[${candidate.toLowerCase()}]`;
  }
  let parsed;
  try {
    parsed = new URL(`https://${candidate}`);
  } catch {
    return '';
  }
  if (parsed.pathname !== '/' && parsed.pathname !== '') return '';
  if (!isValidHostname(parsed.hostname)) return '';
  return parsed.hostname.toLowerCase();
}

function invalidDomainError(fieldName, reason) {
  return accountError('ACCOUNT_INVALID_DOMAIN', `${fieldName} ${reason}`);
}

export function validateDomainFieldValue(input, key, max, kind) {
  if (!input || input[key] === undefined || input[key] === null) return '';
  if (typeof input[key] !== 'string') {
    throw invalidDomainError(key, '必须是字符串（合法域名或 http/https URL）');
  }
  const rawValue = input[key];
  if (rawValue.length > max) {
    throw accountError('ACCOUNT_FIELD_TOO_LONG', `${key} 不能超过 ${max} 个字符`);
  }
  if (hasControlChar(rawValue)) {
    throw invalidDomainError(key, '不能包含控制字符');
  }
  const trimmed = rawValue.trim();
  if (!trimmed) return '';
  if (!parseStrictDomainHost(trimmed, kind)) {
    throw invalidDomainError(key, '格式非法（禁止空白、裸通配符 * 或非 http/https 协议，请填合法域名或 URL）');
  }
  return trimmed;
}

export function validateDomainArrayInput(input, key, maxItems, maxLength, kind) {
  if (!input || input[key] === undefined) return undefined;
  const value = input[key];
  if (!Array.isArray(value) || value.length > maxItems) {
    throw invalidDomainError(key, `必须是字符串数组，最多 ${maxItems} 项`);
  }
  const normalized = value.map((item) => {
    if (typeof item !== 'string') {
      throw invalidDomainError(key, '每一项都必须是合法域名或 URL 字符串');
    }
    if (hasControlChar(item)) {
      throw invalidDomainError(key, '包含控制字符，已拒绝写入');
    }
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > maxLength) {
      throw invalidDomainError(key, `每一项必须为 1-${maxLength} 个字符且不能为空`);
    }
    if (!parseStrictDomainHost(trimmed, kind)) {
      throw invalidDomainError(key, '包含非法域名或 URL（禁止空白、裸通配符 * 或非 http/https 协议）');
    }
    return trimmed;
  });
  return JSON.stringify(normalized);
}

function parseRawDomainArray(rawValue) {
  if (Array.isArray(rawValue)) return { ok: true, items: rawValue };
  if (rawValue === undefined || rawValue === null) return { ok: true, items: [] };
  const str = String(rawValue);
  if (!str.trim()) return { ok: true, items: [] };
  try {
    const parsed = JSON.parse(str);
    if (!Array.isArray(parsed)) return { ok: false, items: [] };
    return { ok: true, items: parsed };
  } catch {
    return { ok: false, items: [] };
  }
}

/**
 * 推导账号域名绑定三态：
 * - unrestricted：url / urls / allowedHosts 均真未配置
 * - restricted：至少一项有效且无非法项
 * - invalid：存在非空但格式非法（或 JSON 损坏）的配置，填充时必须阻断
 */
export function evaluateDomainRestriction(source) {
  const isRawRow = Boolean(source && Object.prototype.hasOwnProperty.call(source, 'allowed_hosts'));
  const rawUrl = source && source.url !== undefined && source.url !== null ? String(source.url) : '';
  const urlsParsed = parseRawDomainArray(source ? source.urls : []);
  const hostsParsed = parseRawDomainArray(isRawRow ? source.allowed_hosts : source ? source.allowedHosts : []);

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

  if (hasCorruptArray) {
    const allowedSet = new Set();
    for (const entry of entries) {
      const host = parseStrictDomainHost(entry.value, entry.kind);
      if (host) allowedSet.add(host);
    }
    return { domainRestriction: 'invalid', allowedDomains: [...allowedSet], invalidCount: 1 };
  }

  if (entries.length === 0) {
    return { domainRestriction: 'unrestricted', allowedDomains: [], invalidCount: 0 };
  }

  const allowedSet = new Set();
  let invalidCount = 0;
  for (const entry of entries) {
    const host = parseStrictDomainHost(entry.value, entry.kind);
    if (host) allowedSet.add(host);
    else invalidCount += 1;
  }
  const allowedDomains = [...allowedSet];
  if (invalidCount > 0 || allowedDomains.length === 0) {
    return { domainRestriction: 'invalid', allowedDomains, invalidCount: Math.max(1, invalidCount) };
  }
  return { domainRestriction: 'restricted', allowedDomains, invalidCount: 0 };
}
