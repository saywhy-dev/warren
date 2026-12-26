/**
 * Whistle 插件统一全链路脱敏引擎（W-02 / OD-5）。
 *
 * 零宿主依赖、纯函数：覆盖 URL、Headers、JSON、urlencoded 表单、Bearer/Basic/JWT、
 * Cookie、Base64/压缩请求响应体、multipart、GraphQL、SSE、Socket.IO、WebSocket Frames、Rules/Values 与错误消息。
 */
import {
  redactCompressedBase64,
  redactFormEncodedDeep,
  redactGraphqlInlineArgs,
  redactMatrixParams,
  redactMultipartFormData,
  redactPotentiallyEncodedValue,
  redactSocketIoFrame,
  redactSseText,
  redactTruncatedJsonKv,
} from './redact-formats.mjs';

const REDACTED = '[REDACTED]';
const REDACTED_DEPTH = '[REDACTED_DEPTH]';

const SAFE_KEYS_ALLOWLIST = new Set([
  'token_type',
  'tokentype',
  'token_count',
  'tokencount',
  'total_tokens',
  'totaltokens',
  'prompt_tokens',
  'prompttokens',
  'completion_tokens',
  'completiontokens',
  'max_tokens',
  'maxtokens',
  'input_tokens',
  'inputtokens',
  'output_tokens',
  'outputtokens',
  'content_type',
  'contenttype',
  'content_length',
  'contentlength',
  'content_encoding',
  'contentencoding',
  'accept',
  'accept_encoding',
  'acceptencoding',
  'accept_language',
  'acceptlanguage',
  'user_agent',
  'useragent',
  'cache_control',
  'cachecontrol',
  'session_count',
  'sessioncount',
  'session_state',
  'sessionstate',
  'cookie_enabled',
  'cookieenabled',
  'signature_algorithm',
  'signaturealgorithm',
  'csrf_header',
  'csrfheader',
]);

const EXACT_SENSITIVE_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'api-key',
  'apikey',
  'x-access-token',
  'x-auth-token',
  'x-session-token',
  'x-session-id',
  'x-csrf-token',
  'x-csrfcode',
  'x-xsrf-token',
  'private-token',
  'x-amz-security-token',
  'x-openai-api-key',
  'x-anthropic-api-key',
  'x-whistle-special-auth',
  'saas-token',
  'saas_token',
  'proxy-authenticate',
  'www-authenticate',
]);

const EXACT_SENSITIVE_KEYS = new Set([
  'authorization',
  'proxyauthorization',
  'cookie',
  'setcookie',
  'password',
  'passwd',
  'pwd',
  'secret',
  'clientsecret',
  'csrftoken',
  'csrf',
  'xsrftoken',
  'xsrf',
  'saastoken',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'privatetoken',
  'sessiontoken',
  'sessionid',
  'jsessionid',
  'phpsessid',
  'session',
  'ticket',
  'apikey',
  'token',
  'jwt',
  'credential',
  'credentials',
  'signature',
  'xwhistlespecialauth',
  'lanpassword',
  'lanusername',
  'specialauth',
  'passphrase',
  'privatekey',
]);

const SENSITIVE_KEY_PATTERN =
  /(?:passw(?:or)?d|^pwd$|secret|api[-_]?key|(?:^|[-_])token$|(?:^|[-_])jwt$|(?:^|[-_])auth$|auth[-_]?header|x[-_]?auth|^cookie$|cookie[-_]?val(?:ue)?|^set[-_]?cookie$|session[-_]?key|session[-_]?id|session[-_]?token|oauth[-_]?code|access[-_]?token|refresh[-_]?token|id[-_]?token|private[-_]?token|security[-_]?token|auth[-_]?token|api[-_]?token|csrf|xsrf|jsessionid|^authorization$|^proxy[-_]?authorization$|^credential(?:s)?$|^signature$|special[-_]?auth|^lan[-_]?(?:user(?:name)?|pass(?:word)?)$|[a-z0-9](?:Token|Jwt|Secret|Password|ApiKey|SessionKey|AuthHeader|CookieVal|OauthCode)$)/i;

const BEARER_RE = /\b(Bearer\s+)(?:\[REDACTED\][^\s&;,)"']{1,}|[A-Za-z0-9._~+/=-]{6,})/gi;
const BASIC_RE = /\b(Basic\s+)(?:\[REDACTED\][^\s&;,)"']{1,}|[A-Za-z0-9+/=]{6,})/gi;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const HEADER_LINE_RE = /^([ \t]*)([A-Za-z0-9_-]+)(:[ \t]*)(.+)$/gm;
const KV_INLINE_RE =
  /\b([A-Za-z][A-Za-z0-9_.-]{1,40})([ \t]*[=][ \t]*)(?:"([^"\r\n]*)"|'([^'\r\n]*)'|(\[REDACTED\][^\s&;,)"']*|[^\s&;,)\]}"']+))/g;
const COOKIE_PAIR_RE = /\b(cookie|set-cookie)([ \t]*:[ \t]*)(.+)$/gim;
const URL_IN_TEXT_RE = /https?:\/\/[^\s"'<>)]+/gi;
const REL_URL_IN_TEXT_RE = /(^|[\s"'<=(])(\/[^\s"'<>)]*\?[^\s"'<>)]+)/g;
const WHISTLE_AUTH_RULE_RE = /\b(auth:\/\/)(?!\{[^}\s]+\})([^\s]+)/gi;
const WHISTLE_INLINE_COOKIES_RE = /\b((?:req|res)Cookies:\/\/)(?!\{[^}\s]+\})(\([^)\r\n]*\)|[^\s]+)/gi;
const WHISTLE_INLINE_HEADERS_RE = /\b((?:req|res)Headers:\/\/)(?!\{[^}\s]+\})(\([^)\r\n]*\)|[^\s]+)/gi;
const PROXY_URL_CRED_RE = /\b((?:proxy|socks\d?|https?):\/\/[^:/?#\s@]+:)([^@/?#\s]+)(@)/gi;

function normalizeKeyCompact(key) {
  return String(key || '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

function normalizeKeySnake(key) {
  return String(key || '')
    .toLowerCase()
    .replace(/[-\s]+/g, '_');
}

function isAllowlistedKey(key) {
  const compact = normalizeKeyCompact(key);
  const snake = normalizeKeySnake(key);
  return SAFE_KEYS_ALLOWLIST.has(compact) || SAFE_KEYS_ALLOWLIST.has(snake);
}

export function isSensitiveHeader(name) {
  const lower = String(name || '')
    .trim()
    .toLowerCase();
  if (!lower || isAllowlistedKey(lower)) return false;
  if (EXACT_SENSITIVE_HEADERS.has(lower)) return true;
  if (isSensitiveJsonKey(lower)) return true;
  return /(?:cookie|auth|token|secret|api[-_]?key|csrf|xsrf|session[-_]?id|password|passwd|credential)/i.test(lower);
}

export function isSensitiveJsonKey(key) {
  const raw = String(key || '').trim();
  if (!raw || isAllowlistedKey(raw)) return false;
  const compact = normalizeKeyCompact(raw);
  if (EXACT_SENSITIVE_KEYS.has(compact)) return true;
  return SENSITIVE_KEY_PATTERN.test(raw);
}

function isValidUrl(input) {
  return typeof URL.canParse === 'function' ? URL.canParse(input) : /^https?:\/\//i.test(input);
}

const OAUTH_URL_PARAM_KEYS = new Set(['code', 'auth_code', 'authcode', 'authorization_code']);

function isSensitiveUrlParam(key) {
  const lower = String(key || '')
    .trim()
    .toLowerCase();
  return OAUTH_URL_PARAM_KEYS.has(lower) || isSensitiveJsonKey(key) || isSensitiveHeader(key);
}

export function redactUrl(rawUrl) {
  const input = String(rawUrl ?? '');
  if (!input) return '';
  if (!isValidUrl(input)) {
    return redactMatrixParams(input, isSensitiveUrlParam)
      .replace(/(\/\/[^:/?#\s]+:)[^@/?#\s]+(@)/g, `$1${REDACTED}$2`)
      .replace(/([?&#])([^=&#\s]+)=([^&#\s]+)/g, (match, sep, key, val) => {
        if (!val) return match;
        if (isSensitiveUrlParam(key)) return `${sep}${key}=${REDACTED}`;
        const nested = redactPotentiallyEncodedValue(val, redactStringSecrets, redactUrl);
        return nested.changed ? `${sep}${key}=${nested.value}` : match;
      })
      .replace(JWT_RE, REDACTED);
  }
  const parsed = new URL(input);
  let mutated = false;
  if (parsed.username) {
    parsed.username = REDACTED;
    mutated = true;
  }
  if (parsed.password) {
    parsed.password = REDACTED;
    mutated = true;
  }
  const cleanPathname = redactMatrixParams(parsed.pathname, isSensitiveUrlParam);
  if (cleanPathname !== parsed.pathname) {
    parsed.pathname = cleanPathname;
    mutated = true;
  }
  for (const [key, val] of [...parsed.searchParams.entries()]) {
    if (!val) continue;
    if (isSensitiveUrlParam(key)) {
      parsed.searchParams.set(key, REDACTED);
      mutated = true;
      continue;
    }
    const nested = redactPotentiallyEncodedValue(val, redactStringSecrets, redactUrl);
    if (nested.changed) {
      parsed.searchParams.set(key, nested.value);
      mutated = true;
    }
  }
  if (parsed.hash && parsed.hash.includes('=')) {
    const nextHash = redactInlineKv(parsed.hash);
    if (nextHash !== parsed.hash) {
      parsed.hash = nextHash;
      mutated = true;
    }
  }
  const output = (mutated ? parsed.toString() : input).replaceAll('%5BREDACTED%5D', REDACTED);
  return output.replace(JWT_RE, REDACTED);
}

function redactWhistleRuleInline(text) {
  return text
    .replace(WHISTLE_AUTH_RULE_RE, `$1${REDACTED}`)
    .replace(WHISTLE_INLINE_COOKIES_RE, (_m, proto, rawVal) => {
      if (rawVal.startsWith('(') && rawVal.endsWith(')')) {
        const inner = rawVal.slice(1, -1).trim();
        return inner ? `${proto}(${REDACTED})` : _m;
      }
      if (rawVal.includes('=')) {
        const replaced = rawVal.replace(/([^=&;,]+)=([^&;,)]+)/g, (_p, k) => `${k}=${REDACTED}`);
        return `${proto}${replaced}`;
      }
      return `${proto}${REDACTED}`;
    })
    .replace(WHISTLE_INLINE_HEADERS_RE, (_m, proto, rawVal) => {
      const hasParen = rawVal.startsWith('(') && rawVal.endsWith(')');
      const inner = hasParen ? rawVal.slice(1, -1) : rawVal;
      const cleaned = inner.replace(/([A-Za-z0-9_-]+)(:[ \t]*)([^,\r\n}]+)/g, (seg, hName, sep, hVal) => {
        if (isSensitiveHeader(hName) && hVal.trim() && hVal.trim() !== REDACTED) {
          return `${hName}${sep}${REDACTED}`;
        }
        return seg;
      });
      const withTokens = redactInlineTokens(cleaned);
      return hasParen ? `${proto}(${withTokens})` : `${proto}${withTokens}`;
    })
    .replace(PROXY_URL_CRED_RE, `$1${REDACTED}$3`);
}

function redactInlineTokens(text) {
  return text.replace(BEARER_RE, `$1${REDACTED}`).replace(BASIC_RE, `$1${REDACTED}`).replace(JWT_RE, REDACTED);
}

function redactInlineKv(text) {
  return text.replace(KV_INLINE_RE, (match, key, eq, dq, sq, bare) => {
    if (!isSensitiveJsonKey(key) && !isSensitiveHeader(key)) return match;
    if (dq !== undefined) return dq ? `${key}${eq}"${REDACTED}"` : match;
    if (sq !== undefined) return sq ? `${key}${eq}'${REDACTED}'` : match;
    if (bare !== undefined && bare !== REDACTED) return `${key}${eq}${REDACTED}`;
    return match;
  });
}

function redactCookieHeaderValue(raw) {
  const str = String(raw ?? '');
  if (!str) return str;
  return REDACTED;
}

function tryParseJsonObject(text) {
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (err) {
    if (err instanceof SyntaxError) return null;
    throw err;
  }
}

function isSensitiveKeyOrHeader(key) {
  return isSensitiveJsonKey(key) || isSensitiveHeader(key);
}

function redactFormEncoded(text) {
  return redactFormEncodedDeep(text, isSensitiveKeyOrHeader, redactStringSecrets, redactUrl);
}

function redactHeaderLines(text) {
  return text
    .split('\n')
    .map((line) => {
      if (/\b(?:req|res)Headers:\/\/\([^)\r\n]*\)/i.test(line)) {
        return line;
      }
      return line.replace(COOKIE_PAIR_RE, (_m, name, sep) => `${name}${sep}${REDACTED}`);
    })
    .join('\n')
    .replace(HEADER_LINE_RE, (match, indent, name, sep, val) => {
      if (isSensitiveHeader(name) && val.trim() && val.trim() !== REDACTED) {
        return `${indent}${name}${sep}${REDACTED}`;
      }
      return `${indent}${name}${sep}${redactInlineTokens(val)}`;
    });
}

function redactRelativeUrl(relUrl) {
  if (typeof URL.canParse !== 'function' || !URL.canParse(relUrl, 'http://redact.local')) {
    return relUrl.replace(/([?&#])([^=&#\s]+)=([^&#\s]+)/g, (match, sep, key, val) =>
      isSensitiveUrlParam(key) && val ? `${sep}${key}=${REDACTED}` : match,
    );
  }
  const parsed = new URL(relUrl, 'http://redact.local');
  let mutated = false;
  for (const [key, val] of [...parsed.searchParams.entries()]) {
    if (isSensitiveUrlParam(key) && val) {
      parsed.searchParams.set(key, REDACTED);
      mutated = true;
    }
  }
  if (parsed.hash && parsed.hash.includes('=')) {
    const nextHash = redactInlineKv(parsed.hash);
    if (nextHash !== parsed.hash) {
      parsed.hash = nextHash;
      mutated = true;
    }
  }
  if (!mutated) return relUrl;
  return `${parsed.pathname}${parsed.search}${parsed.hash}`.replaceAll('%5BREDACTED%5D', REDACTED);
}

export function redactStringSecrets(str, contentType = '') {
  if (typeof str !== 'string' || !str) return str;
  const ct = String(contentType || '').toLowerCase();
  const trimmed = str.trim();

  if (ct.includes('multipart/form-data')) {
    const mp = redactMultipartFormData(str, contentType, isSensitiveKeyOrHeader, redactStringSecrets);
    if (mp !== null) return mp;
  }

  if (ct.includes('text/event-stream') || /^data:[ \t]*/m.test(str)) {
    return redactSseText(str, (payload) => redactStringSecrets(payload, ''));
  }

  const socketIo = redactSocketIoFrame(str, redactJson, isSensitiveKeyOrHeader);
  if (socketIo !== null) return socketIo;

  if (ct.includes('json') || ((trimmed.startsWith('{') || trimmed.startsWith('[')) && trimmed.length >= 2)) {
    const parsed = tryParseJsonObject(str);
    if (parsed) {
      return JSON.stringify(redactJson(parsed));
    }
  }

  if (ct.includes('application/x-www-form-urlencoded')) {
    const formRedacted = redactFormEncoded(str);
    if (formRedacted !== null) return redactInlineTokens(formRedacted);
  }

  let out = redactInlineTokens(str);
  out = redactWhistleRuleInline(out);
  // Heuristic form body even when Content-Type is missing (skip absolute/relative URLs so query params go through redactUrl)
  if (
    !out.includes('\n') &&
    !/^(?:https?:\/\/|\/)/i.test(trimmed) &&
    /^[^\s=]+=[^&\s]*(?:&[^\s=]+=[^&\s]*)*$/.test(trimmed)
  ) {
    const formRedacted = redactFormEncoded(out);
    if (formRedacted !== null) out = formRedacted;
  }
  out = redactTruncatedJsonKv(out, isSensitiveKeyOrHeader);
  out = redactGraphqlInlineArgs(out, isSensitiveKeyOrHeader);
  out = redactHeaderLines(out);
  out = redactInlineKv(out);
  out = out.replace(URL_IN_TEXT_RE, (u) => redactUrl(u));
  out = out.replace(REL_URL_IN_TEXT_RE, (match, prefix, rel) => `${prefix}${redactRelativeUrl(rel)}`);
  return out;
}

export function redactJson(value, depth = 0) {
  if (depth > 16) return REDACTED_DEPTH;
  if (typeof value === 'string') return redactStringSecrets(value);
  if (Array.isArray(value)) return value.map((item) => redactJson(item, depth + 1));
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (isSensitiveJsonKey(key) || (isSensitiveHeader(key) && typeof item !== 'object')) {
      out[key] = item ? REDACTED : item;
      continue;
    }
    if (key.toLowerCase() === 'url' && typeof item === 'string') {
      out[key] = redactUrl(item);
      continue;
    }
    out[key] = redactJson(item, depth + 1);
  }
  return out;
}

export function redactHeaderMap(headers, redact = true) {
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) return {};
  const out = {};
  for (const [key, value] of Object.entries(headers)) {
    if (!redact) {
      out[key] = value;
      continue;
    }
    if (isSensitiveHeader(key)) {
      out[key] = /cookie/i.test(key) ? redactCookieHeaderValue(value) : value ? REDACTED : value;
    } else if (typeof value === 'string') {
      out[key] = redactInlineTokens(value);
    } else if (Array.isArray(value)) {
      out[key] = value.map((v) => (typeof v === 'string' ? redactInlineTokens(v) : v));
    } else {
      out[key] = value;
    }
  }
  return out;
}

function getHeaderValue(headers, targetName) {
  if (!headers || typeof headers !== 'object') return '';
  const target = targetName.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (String(key).toLowerCase() === target) {
      return Array.isArray(value) ? value.join('; ') : String(value ?? '');
    }
  }
  return '';
}

function isProbablyUtf8Text(buf, contentType) {
  if (!buf.length) return true;
  const ct = String(contentType || '').toLowerCase();
  if (/^(?:image|audio|video|font|application\/(?:octet-stream|zip|gzip|pdf|wasm))/.test(ct)) {
    return false;
  }
  const sample = buf.subarray(0, Math.min(buf.length, 4096));
  for (let i = 0; i < sample.length; i += 1) {
    if (sample[i] === 0) return false;
  }
  return true;
}

function redactPayloadPart(part) {
  if (!part || typeof part !== 'object') return part;
  const next = { ...part };
  const contentType = getHeaderValue(part.headers, 'content-type');
  const contentEncoding = getHeaderValue(part.headers, 'content-encoding');
  if (part.headers && typeof part.headers === 'object') {
    next.headers = redactHeaderMap(part.headers, true);
  }
  if (typeof part.body === 'string' && part.body) {
    next.body = redactStringSecrets(part.body, contentType);
    if (typeof next.size === 'number') {
      next.size = Buffer.byteLength(next.body, 'utf8');
    }
  } else if (part.body && typeof part.body === 'object') {
    next.body = redactJson(part.body);
  }
  if (typeof part.base64 === 'string' && part.base64) {
    const updated = redactCompressedBase64(
      part.base64,
      contentEncoding,
      contentType,
      redactStringSecrets,
      isProbablyUtf8Text,
    );
    if (updated) {
      next.base64 = updated.base64;
      next.size = updated.size;
    }
  }
  if (typeof part.rawHeaderNames === 'object' && part.rawHeaderNames !== null) {
    next.rawHeaderNames = { ...part.rawHeaderNames };
  }
  return next;
}

export function redactSessionObject(session) {
  if (!session || typeof session !== 'object') return session;
  const out = { ...session };
  if (typeof out.url === 'string') out.url = redactUrl(out.url);
  if (out.req && typeof out.req === 'object') out.req = redactPayloadPart(out.req);
  if (out.res && typeof out.res === 'object') out.res = redactPayloadPart(out.res);
  if (out.raw && typeof out.raw === 'object') {
    out.raw = {
      ...out.raw,
      ...(out.raw.req && typeof out.raw.req === 'object' ? { req: redactPayloadPart(out.raw.req) } : {}),
      ...(out.raw.res && typeof out.raw.res === 'object' ? { res: redactPayloadPart(out.raw.res) } : {}),
    };
  }
  if (out.requestHeaders && typeof out.requestHeaders === 'object') {
    out.requestHeaders = redactHeaderMap(out.requestHeaders, true);
  }
  if (out.responseHeaders && typeof out.responseHeaders === 'object') {
    out.responseHeaders = redactHeaderMap(out.responseHeaders, true);
  }
  if (typeof out.requestBody === 'string') {
    out.requestBody = redactStringSecrets(out.requestBody, getHeaderValue(out.requestHeaders, 'content-type'));
  } else if (out.requestBody && typeof out.requestBody === 'object') {
    out.requestBody = redactJson(out.requestBody);
  }
  if (typeof out.responseBody === 'string') {
    out.responseBody = redactStringSecrets(out.responseBody, getHeaderValue(out.responseHeaders, 'content-type'));
  } else if (out.responseBody && typeof out.responseBody === 'object') {
    out.responseBody = redactJson(out.responseBody);
  }
  if (Array.isArray(out.frames)) {
    out.frames = out.frames.map(redactFrameItem);
  }
  return out;
}

function redactBase64TextField(value) {
  if (typeof value !== 'string' || !value) return value;
  const updated = redactCompressedBase64(value, '', 'text/plain', redactStringSecrets, isProbablyUtf8Text);
  return updated ? updated.base64 : value;
}

export function redactFrameItem(frame) {
  if (!frame || typeof frame !== 'object') {
    return typeof frame === 'string' ? redactStringSecrets(frame) : frame;
  }
  const out = { ...frame };
  if (typeof out.text === 'string') out.text = redactStringSecrets(out.text);
  if (typeof out.data === 'string') out.data = redactStringSecrets(out.data);
  else if (out.data && typeof out.data === 'object') out.data = redactJson(out.data);
  if (typeof out.base64 === 'string') out.base64 = redactBase64TextField(out.base64);
  if (typeof out.bin === 'string') out.bin = redactBase64TextField(out.bin);
  if (typeof out.payload === 'string') out.payload = redactStringSecrets(out.payload);
  else if (out.payload && typeof out.payload === 'object') out.payload = redactJson(out.payload);
  if (Array.isArray(out.frames)) out.frames = out.frames.map(redactFrameItem);
  return out;
}

export function redactAgentResult(value, depth = 0) {
  if (depth > 16) return REDACTED_DEPTH;
  if (typeof value === 'string') return redactStringSecrets(value);
  if (Array.isArray(value)) return value.map((item) => redactAgentResult(item, depth + 1));
  if (!value || typeof value !== 'object') return value;

  // Detect Whistle session-like objects (has req/res or url+req)
  if ((value.req && typeof value.req === 'object') || (value.res && typeof value.res === 'object')) {
    return redactSessionObject(value);
  }
  // Detect frame-like objects
  if ('frameId' in value || ('bin' in value && typeof value.bin === 'string')) {
    return redactFrameItem(value);
  }

  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (key === 'url' && typeof item === 'string') {
      out[key] = redactUrl(item);
    } else if (key === 'headers' && item && typeof item === 'object' && !Array.isArray(item)) {
      out[key] = redactHeaderMap(item, true);
    } else if (key === 'base64' && typeof item === 'string') {
      out[key] = redactBase64TextField(item);
    } else if (key === 'bin' && typeof item === 'string') {
      out[key] = redactBase64TextField(item);
    } else if (key === 'frames' && Array.isArray(item)) {
      out[key] = item.map(redactFrameItem);
    } else if (isSensitiveJsonKey(key) || (isSensitiveHeader(key) && typeof item !== 'object')) {
      out[key] = item ? REDACTED : item;
    } else {
      out[key] = redactAgentResult(item, depth + 1);
    }
  }
  return out;
}

export function redactErrorText(msg) {
  const raw = String(msg ?? '');
  if (!raw) return '';
  return redactStringSecrets(raw).replace(URL_IN_TEXT_RE, (u) => redactUrl(u));
}
