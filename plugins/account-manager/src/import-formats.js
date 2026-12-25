/**
 * 多密码管理器导入格式适配器。
 *
 * 支持格式：
 * - `auto`（自动识别）
 * - `json` / `csv` / `chrome-csv`
 * - `bitwarden-json`（含 `login.uris[].match` → Warren `matchMode` 映射）
 * - `bitwarden-csv`
 * - `1password-csv`
 * - `keepassxc-csv`
 */
import { accountError, extractUrlMeta } from './domain-policy.js';

export const IMPORT_FORMATS = [
  'auto',
  'json',
  'csv',
  'chrome-csv',
  'bitwarden-json',
  'bitwarden-csv',
  '1password-csv',
  'keepassxc-csv',
];

const BITWARDEN_MATCH_MODE_MAP = new Map([
  [0, 'baseDomain'],
  [1, 'host'],
  [2, 'startsWith'],
  [3, 'exact'],
  [4, 'never'],
]);

function ifMapBitwardenMatchMode(rawMatch) {
  if (rawMatch === null || rawMatch === undefined) return { mode: 'auto', warnedRegex: false };
  const num = Number(rawMatch);
  // Bitwarden Regex(match=5) 出于 ReDoS 防护不支持，安全收敛为更严格的 host
  if (num === 5) return { mode: 'host', warnedRegex: true };
  return { mode: BITWARDEN_MATCH_MODE_MAP.get(num) || 'auto', warnedRegex: false };
}

function ifParseBooleanFlag(rawVal) {
  const s = String(rawVal || '')
    .trim()
    .toLowerCase();
  return s === '1' || s === 'true' || s === 'yes';
}

function ifParseBitwardenFieldsText(rawFields) {
  const out = {};
  const lines = String(rawFields || '').split(/\r?\n/);
  for (const line of lines) {
    const colonIdx = line.indexOf(':');
    if (colonIdx <= 0) continue;
    const key = line.slice(0, colonIdx).trim();
    const val = line.slice(colonIdx + 1).trim();
    if (key) out[key] = val;
  }
  return out;
}

function ifParseCsvRows(textContent) {
  const src = String(textContent || '').replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let cell = '';
  let inQuotes = false;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && src[i + 1] === '\n') i += 1;
      row.push(cell);
      if (row.some((v) => v.length > 0)) rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    if (row.some((v) => v.length > 0)) rows.push(row);
  }
  return rows;
}

function ifParseJsonPayload(content) {
  if (typeof content !== 'string') return content;
  try {
    return JSON.parse(content);
  } catch (err) {
    throw accountError('ACCOUNT_IMPORT_INVALID', `JSON 解析失败: ${err && err.message ? err.message : String(err)}`);
  }
}

function ifBuildFolderMap(folders) {
  const folderMap = new Map();
  if (!Array.isArray(folders)) return folderMap;
  for (const folder of folders) {
    if (folder && typeof folder.id === 'string' && typeof folder.name === 'string' && folder.name.trim()) {
      folderMap.set(folder.id, folder.name.trim());
    }
  }
  return folderMap;
}

function ifExtractBitwardenFields(rawFields) {
  const extraFields = {};
  if (!Array.isArray(rawFields)) return extraFields;
  for (const f of rawFields) {
    if (!f || typeof f !== 'object') continue;
    const fieldName = String(f.name || '').trim();
    if (!fieldName) continue;
    extraFields[fieldName] = f.value === null || f.value === undefined ? '' : String(f.value);
  }
  return extraFields;
}

function ifConvertBitwardenItem(item, folderMap) {
  if (!item || typeof item !== 'object') return null;
  // Bitwarden type === 1 表示 Login 条目（过滤安全笔记/卡片/身份）
  if (item.type !== undefined && Number(item.type) !== 1) return null;
  const login = item.login && typeof item.login === 'object' ? item.login : {};
  const uris = Array.isArray(login.uris)
    ? login.uris.filter((u) => u && typeof u.uri === 'string' && u.uri.trim())
    : [];
  const primaryUri = uris[0];
  const primaryMatch = primaryUri ? ifMapBitwardenMatchMode(primaryUri.match) : { mode: 'auto', warnedRegex: false };
  let skippedNeverCount = 0;
  let hasRegexUri = primaryMatch.warnedRegex;
  const extraUrls = [];
  for (const u of uris.slice(1)) {
    const matchNum = u.match === null || u.match === undefined ? NaN : Number(u.match);
    if (matchNum === 4) {
      skippedNeverCount += 1;
      continue;
    }
    if (matchNum === 5) hasRegexUri = true;
    extraUrls.push(u.uri.trim());
  }
  const importWarnings = [];
  if (hasRegexUri) importWarnings.push('Bitwarden Regex(match=5) 已安全收敛为 host');
  if (skippedNeverCount > 0) importWarnings.push(`已跳过 ${skippedNeverCount} 条 match=never 非主 URI`);
  const extraFields = ifExtractBitwardenFields(item.fields);
  const folderTag = typeof item.folderId === 'string' ? folderMap.get(item.folderId) || '' : '';
  const rawUrl = primaryUri ? primaryUri.uri.trim() : '';
  const hostFallback = extractUrlMeta(rawUrl).host;
  return {
    name: String(item.name || hostFallback || '').trim(),
    url: rawUrl,
    ...(extraUrls.length > 0 ? { urls: extraUrls } : {}),
    matchMode: primaryMatch.mode,
    username: String(login.username || '').trim(),
    password: login.password === null || login.password === undefined ? '' : String(login.password),
    totpSecret: String(login.totp || '').trim(),
    note: String(item.notes || '').trim(),
    pinned: Boolean(item.favorite === true),
    ...(folderTag ? { tags: folderTag } : {}),
    ...(Object.keys(extraFields).length > 0 ? { extraFields } : {}),
    ...(importWarnings.length > 0 ? { _importWarning: importWarnings.join('；') } : {}),
  };
}

function ifParseBitwardenJsonItems(data) {
  if (!data || typeof data !== 'object' || !Array.isArray(data.items)) {
    throw accountError('ACCOUNT_IMPORT_INVALID', 'Bitwarden JSON 必须包含 items 数组');
  }
  const folderMap = ifBuildFolderMap(data.folders);
  const out = [];
  for (const item of data.items) {
    const converted = ifConvertBitwardenItem(item, folderMap);
    if (converted) out.push(converted);
  }
  return out;
}

function ifDetectCsvFormat(headers) {
  const has = (name) => headers.includes(name);
  if (has('login_uri') && (has('login_username') || has('login_password'))) {
    return 'bitwarden-csv';
  }
  if (has('group') && has('title') && has('url') && (has('totp') || has('last modified') || has('icon'))) {
    return 'keepassxc-csv';
  }
  if (
    has('otpauth') ||
    has('one-time password') ||
    (has('title') && (has('website') || has('url')) && has('archived'))
  ) {
    return '1password-csv';
  }
  return 'csv';
}

function ifColGetter(headers) {
  const mapCol = (aliases) => headers.findIndex((h) => aliases.includes(h));
  return (cols, aliases) => {
    const pos = mapCol(aliases);
    return pos >= 0 && pos < cols.length ? cols[pos] : '';
  };
}

function ifParseBitwardenCsvRows(headers, dataRows) {
  const get = ifColGetter(headers);
  const out = [];
  for (const cols of dataRows) {
    const typeVal = get(cols, ['type']).trim().toLowerCase();
    if (typeVal && typeVal !== 'login') continue;
    const url = get(cols, ['login_uri']).trim();
    const rawName = get(cols, ['name']).trim();
    const extraFields = ifParseBitwardenFieldsText(get(cols, ['fields']));
    out.push({
      name: rawName || extractUrlMeta(url).host,
      url,
      username: get(cols, ['login_username']).trim(),
      password: get(cols, ['login_password']),
      totpSecret: get(cols, ['login_totp']).trim(),
      note: get(cols, ['notes', 'note']).trim(),
      tags: get(cols, ['folder']).trim(),
      pinned: ifParseBooleanFlag(get(cols, ['favorite'])),
      ...(Object.keys(extraFields).length > 0 ? { extraFields } : {}),
    });
  }
  return out;
}

function ifParse1PasswordCsvRows(headers, dataRows) {
  const get = ifColGetter(headers);
  return dataRows.map((cols) => {
    const url = get(cols, ['url', 'website']).trim();
    const rawName = get(cols, ['title', 'name']).trim();
    return {
      name: rawName || extractUrlMeta(url).host,
      url,
      username: get(cols, ['username', 'user', 'email']).trim(),
      password: get(cols, ['password']),
      totpSecret: get(cols, ['otpauth', 'one-time password', 'totp']).trim(),
      note: get(cols, ['notes', 'note']).trim(),
      tags: get(cols, ['tags', 'tag']).trim(),
      pinned: ifParseBooleanFlag(get(cols, ['favorite'])),
    };
  });
}

function ifParseKeePassXCCsvRows(headers, dataRows) {
  const get = ifColGetter(headers);
  return dataRows.map((cols) => {
    const url = get(cols, ['url', 'website']).trim();
    const rawName = get(cols, ['title', 'name']).trim();
    const rawGroup = get(cols, ['group']).trim();
    const tags = rawGroup
      ? rawGroup
          .split('/')
          .map((s) => s.trim())
          .filter(Boolean)
          .join(', ')
      : '';
    return {
      name: rawName || extractUrlMeta(url).host,
      url,
      username: get(cols, ['username', 'user']).trim(),
      password: get(cols, ['password']),
      totpSecret: get(cols, ['totp', 'otp']).trim(),
      note: get(cols, ['notes', 'note']).trim(),
      tags,
    };
  });
}

function ifParseGenericCsvRows(headers, dataRows) {
  const get = ifColGetter(headers);
  return dataRows.map((cols) => {
    const url = get(cols, ['url', 'origin', 'website']).trim();
    const rawName = get(cols, ['name', 'title', 'site']).trim();
    return {
      name: rawName || extractUrlMeta(url).host,
      url,
      username: get(cols, ['username', 'user', 'login', 'email']).trim(),
      password: get(cols, ['password', 'pass']),
      note: get(cols, ['note', 'notes', 'comment']).trim(),
      tags: get(cols, ['tags', 'tag']).trim(),
      totpSecret: get(cols, ['totp', 'totp_secret', 'totpsecret', 'otp']).trim(),
    };
  });
}

export function ifParseImportItems(format, content) {
  let effectiveFormat = format || 'auto';
  if (effectiveFormat === 'auto') {
    if (typeof content === 'object' && content !== null) {
      effectiveFormat = Array.isArray(content.items) ? 'bitwarden-json' : 'json';
    } else {
      const trimmed = String(content || '').trim();
      if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        const parsed = ifParseJsonPayload(trimmed);
        return !Array.isArray(parsed) && parsed && Array.isArray(parsed.items)
          ? ifParseBitwardenJsonItems(parsed)
          : (() => {
              const list = Array.isArray(parsed)
                ? parsed
                : parsed && Array.isArray(parsed.accounts)
                  ? parsed.accounts
                  : null;
              if (!list)
                throw accountError('ACCOUNT_IMPORT_INVALID', 'JSON 导入内容必须是数组或包含 accounts / items 数组');
              return list;
            })();
      }
      effectiveFormat = 'csv-auto';
    }
  }

  if (effectiveFormat === 'bitwarden-json') {
    return ifParseBitwardenJsonItems(ifParseJsonPayload(content));
  }
  if (effectiveFormat === 'json') {
    const data = ifParseJsonPayload(content);
    const list = Array.isArray(data) ? data : data && Array.isArray(data.accounts) ? data.accounts : null;
    if (!list) throw accountError('ACCOUNT_IMPORT_INVALID', 'JSON 导入内容必须是数组或包含 accounts 数组');
    return list;
  }

  const rows = ifParseCsvRows(String(content || ''));
  if (rows.length < 2) {
    throw accountError('ACCOUNT_IMPORT_INVALID', 'CSV 至少需要表头行和一行数据');
  }
  const headers = rows[0].map((h) => h.trim().toLowerCase());
  const dataRows = rows.slice(1);
  const resolvedCsv = effectiveFormat === 'csv-auto' ? ifDetectCsvFormat(headers) : effectiveFormat;

  if (resolvedCsv === 'bitwarden-csv') return ifParseBitwardenCsvRows(headers, dataRows);
  if (resolvedCsv === '1password-csv') return ifParse1PasswordCsvRows(headers, dataRows);
  if (resolvedCsv === 'keepassxc-csv') return ifParseKeePassXCCsvRows(headers, dataRows);
  return ifParseGenericCsvRows(headers, dataRows);
}
