/**
 * Whistle 多格式正文与有界压缩载荷脱敏辅助（零外部依赖，仅使用 `node:zlib`）。
 *
 * 覆盖：
 * - 有界 2MB gzip / deflate / br 解压 -> 脱敏 -> 重编码（失败或非文本二进制回退 `[BINARY_REDACTED:<bytes>B]`）；
 * - 截断或嵌入文本中的 JSON 键值对兜底脱敏；
 * - `multipart/form-data` 敏感分段掩码；
 * - GraphQL 内联参数掩码；
 * - SSE (`text/event-stream`) `data:` 行脱敏；
 * - Socket.IO 帧（含命名空间与 ack ID，如 `42/admin,[...]`、`430[...]`）脱敏；
 * - 表单方括号键（如 `user[pwd]`）与全参数值多层 `try/catch` URL/秘密递归脱敏；
 * - URL 路径矩阵参数（如 `;jsessionid=`）脱敏。
 */
import {
  brotliCompressSync,
  brotliDecompressSync,
  deflateSync,
  gunzipSync,
  inflateRawSync,
  inflateSync,
  gzipSync,
} from 'node:zlib';

const REDACTED = '[REDACTED]';
const MAX_DECOMPRESS_BYTES = 2 * 1024 * 1024;
const MAX_DECODE_DEPTH = 3;

const TRUNCATED_JSON_KV_RE = /"([^"\\]{1,64})"(\s*:\s*)"((?:\\.|[^"\\])*)"/g;
const TRUNCATED_JSON_TAIL_RE = /"([^"\\]{1,64})"(\s*:\s*)"((?:\\.|[^"\\])+)$/;
const GRAPHQL_DQ_ARG_RE = /\b([A-Za-z_][A-Za-z0-9_]*)\s*:\s*"((?:\\.|[^"\\])*)"/g;
const GRAPHQL_SQ_ARG_RE = /\b([A-Za-z_][A-Za-z0-9_]*)\s*:\s*'((?:\\.|[^'\\])*)'/g;
const SOCKET_IO_FRAME_RE = /^(\d+(?:\/[^,[]+,)?)(.*)$/s;
const MATRIX_PARAM_RE = /(;[^;/=?&#]+)=([^;/?&#]+)/g;
const BRACKET_KEY_RE = /\[([^\]]+)\]/g;

function hasGzipMagic(buf) {
  return Boolean(buf && buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b);
}

function detectCompressionKind(buf, contentEncoding = '') {
  const enc = String(contentEncoding || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  if (enc === 'gzip' || enc === 'x-gzip') return 'gzip';
  if (enc === 'br') return 'br';
  if (enc === 'deflate') return 'deflate';
  if (hasGzipMagic(buf)) return 'gzip';
  return '';
}

function decompressBounded(buf, kind) {
  const opts = { maxOutputLength: MAX_DECOMPRESS_BYTES };
  if (kind === 'gzip') return gunzipSync(buf, opts);
  if (kind === 'br') return brotliDecompressSync(buf, opts);
  if (kind === 'deflate') {
    try {
      return inflateSync(buf, opts);
    } catch (err) {
      if (err && typeof err === 'object' && 'code' in err && err.code === 'Z_DATA_ERROR') {
        return inflateRawSync(buf, opts);
      }
      throw err;
    }
  }
  return buf;
}

function recompressBounded(buf, kind) {
  if (kind === 'gzip') return gzipSync(buf);
  if (kind === 'br') return brotliCompressSync(buf);
  if (kind === 'deflate') return deflateSync(buf);
  return buf;
}

export function redactCompressedBase64(base64, contentEncoding, contentType, redactText, isProbablyText) {
  const buf = Buffer.from(base64, 'base64');
  const kind = detectCompressionKind(buf, contentEncoding);
  if (!kind) {
    if (!isProbablyText(buf, contentType)) return null;
    const text = buf.toString('utf8');
    const cleaned = redactText(text, contentType);
    if (cleaned === text) return null;
    const encoded = Buffer.from(cleaned, 'utf8');
    return { base64: encoded.toString('base64'), size: encoded.length };
  }
  let inflated;
  try {
    inflated = decompressBounded(buf, kind);
  } catch (err) {
    console.warn(`[whistle:redact] ${kind} decompress failed, redacting as binary:`, err?.message || err);
    return { base64: `[BINARY_REDACTED:${buf.length}B]`, size: buf.length };
  }
  if (!isProbablyText(inflated, contentType)) {
    return { base64: `[BINARY_REDACTED:${buf.length}B]`, size: buf.length };
  }
  const text = inflated.toString('utf8');
  const cleaned = redactText(text, contentType);
  if (cleaned === text) return null;
  try {
    const recompressed = recompressBounded(Buffer.from(cleaned, 'utf8'), kind);
    return { base64: recompressed.toString('base64'), size: recompressed.length };
  } catch (err) {
    console.warn(`[whistle:redact] ${kind} recompress failed, redacting as binary:`, err?.message || err);
    return { base64: `[BINARY_REDACTED:${buf.length}B]`, size: buf.length };
  }
}

export function isProbablyUtf8Text(buf, contentType) {
  if (!buf.length) return true;
  const ct = String(contentType || '').toLowerCase();
  if (/^(?:image|audio|video|font|application\/(?:octet-stream|zip|gzip|pdf|wasm))/.test(ct)) {
    return false;
  }
  const sample = buf.subarray(0, Math.min(buf.length, 4096));
  for (let i = 0; i < sample.length; i += 1) {
    const byte = sample[i];
    if (byte === 0 || byte < 0x09 || (byte >= 0x0e && byte <= 0x1f)) return false;
  }
  return true;
}

export function decodeBase64MaybeCompressed(base64, contentEncoding = '', contentType = '') {
  const buf = Buffer.from(base64, 'base64');
  const kind = detectCompressionKind(buf, contentEncoding);
  if (!kind) {
    if (!isProbablyUtf8Text(buf, contentType)) {
      return `[BINARY_REDACTED:${buf.length}B]`;
    }
    return buf.toString('utf8');
  }
  try {
    const inflated = decompressBounded(buf, kind);
    if (!isProbablyUtf8Text(inflated, contentType)) {
      return `[BINARY_REDACTED:${buf.length}B]`;
    }
    return inflated.toString('utf8');
  } catch (err) {
    console.warn(`[whistle:traffic-normalize] ${kind} decompress failed:`, err?.message || err);
    return `[BINARY_REDACTED:${buf.length}B]`;
  }
}

function isSensitiveBracketKey(key, isSensitiveKey) {
  if (isSensitiveKey(key)) return true;
  for (const match of String(key || '').matchAll(BRACKET_KEY_RE)) {
    if (isSensitiveKey(match[1])) return true;
  }
  return false;
}

function safeDecodeOnce(input) {
  try {
    return decodeURIComponent(input);
  } catch (err) {
    if (err instanceof URIError) return input;
    throw err;
  }
}

export function redactPotentiallyEncodedValue(rawVal, redactText, redactUrl) {
  const initial = String(rawVal ?? '');
  if (!initial || initial === REDACTED) return { value: initial, changed: false };
  let candidate = initial;
  let mutated = false;
  for (let depth = 0; depth <= MAX_DECODE_DEPTH; depth += 1) {
    const cleaned =
      /^https?:\/\//i.test(candidate) || candidate.startsWith('/') ? redactUrl(candidate) : redactText(candidate);
    if (cleaned !== candidate) {
      candidate = cleaned;
      mutated = true;
      break;
    }
    if (depth === MAX_DECODE_DEPTH || !candidate.includes('%')) break;
    const decoded = safeDecodeOnce(candidate);
    if (!decoded || decoded === candidate) break;
    candidate = decoded;
  }
  return mutated
    ? { value: candidate.replaceAll('%5BREDACTED%5D', REDACTED), changed: true }
    : { value: initial, changed: false };
}

export function redactMatrixParams(text, isSensitiveParam) {
  if (!text || !text.includes(';')) return text;
  return String(text).replace(MATRIX_PARAM_RE, (match, keyPart, val) => {
    const key = keyPart.slice(1);
    return isSensitiveParam(key) && val && val !== REDACTED ? `${keyPart}=${REDACTED}` : match;
  });
}

export function redactTruncatedJsonKv(text, isSensitiveKey) {
  if (!text || !text.includes('"') || !text.includes(':')) return text;
  let out = text.replace(TRUNCATED_JSON_KV_RE, (match, key, sep, val) => {
    if (!isSensitiveKey(key) || !val || val === REDACTED) return match;
    return `"${key}"${sep}"${REDACTED}"`;
  });
  out = out.replace(TRUNCATED_JSON_TAIL_RE, (match, key, sep, val) => {
    if (!isSensitiveKey(key) || !val || val === REDACTED) return match;
    return `"${key}"${sep}"${REDACTED}`;
  });
  return out;
}

export function redactGraphqlInlineArgs(text, isSensitiveKey) {
  if (!text || !text.includes(':')) return text;
  const replaceFn = (quote) => (match, key, val) => {
    if (!isSensitiveKey(key) || !val || val === REDACTED) return match;
    return `${key}: ${quote}${REDACTED}${quote}`;
  };
  return text.replace(GRAPHQL_DQ_ARG_RE, replaceFn('"')).replace(GRAPHQL_SQ_ARG_RE, replaceFn("'"));
}

export function redactMultipartFormData(text, contentType, isSensitiveKey, redactText) {
  const ct = String(contentType || '');
  const boundaryMatch = /boundary=(?:"([^"]+)"|([^\s;]+))/i.exec(ct);
  let boundary = boundaryMatch ? boundaryMatch[1] || boundaryMatch[2] : '';
  if (!boundary) {
    const firstLine = /^--([^\r\n]+)/.exec(text);
    boundary = firstLine ? firstLine[1].replace(/--$/, '') : '';
  }
  if (!boundary) return null;
  const marker = `--${boundary}`;
  const segments = text.split(marker);
  if (segments.length < 3) return null;
  let changed = false;
  const nextSegments = segments.map((seg) => {
    if (!seg || seg === '--' || seg.startsWith('--\r') || seg.startsWith('--\n')) return seg;
    const sepMatch = /\r?\n\r?\n/.exec(seg);
    if (!sepMatch) return seg;
    const headerEnd = sepMatch.index;
    const sep = sepMatch[0];
    const headers = seg.slice(0, headerEnd);
    const bodyWithTail = seg.slice(headerEnd + sep.length);
    const tailMatch = /(\r?\n)$/.exec(bodyWithTail);
    const tail = tailMatch ? tailMatch[1] : '';
    const body = tail ? bodyWithTail.slice(0, -tail.length) : bodyWithTail;
    const nameMatch = /Content-Disposition:[^\r\n]*\bname=(?:"([^"]*)"|([^\s;]+))/i.exec(headers);
    const fieldName = nameMatch ? (nameMatch[1] ?? nameMatch[2] ?? '') : '';
    if (fieldName && isSensitiveKey(fieldName) && body && body !== REDACTED) {
      changed = true;
      return `${headers}${sep}${REDACTED}${tail}`;
    }
    const cleaned = redactText(body, '');
    if (cleaned !== body) {
      changed = true;
      return `${headers}${sep}${cleaned}${tail}`;
    }
    return seg;
  });
  return changed ? nextSegments.join(marker) : text;
}

export function redactSseText(text, redactLinePayload) {
  const lines = text.split(/\r?\n/);
  let changed = false;
  const out = lines.map((line) => {
    const match = /^(data:[ \t]*)(.*)$/i.exec(line);
    if (!match) return line;
    const cleaned = redactLinePayload(match[2]);
    if (cleaned !== match[2]) changed = true;
    return `${match[1]}${cleaned}`;
  });
  return changed ? out.join('\n') : text;
}

export function redactSocketIoFrame(text, redactJson, isSensitiveKey) {
  const trimmed = text.trim();
  const match = SOCKET_IO_FRAME_RE.exec(trimmed);
  if (!match) return null;
  const prefix = match[1];
  const payload = match[2];
  if (!payload || (payload[0] !== '[' && payload[0] !== '{')) return null;
  try {
    const parsed = JSON.parse(payload);
    if (parsed && typeof parsed === 'object') {
      return `${prefix}${JSON.stringify(redactJson(parsed))}`;
    }
  } catch (err) {
    if (err instanceof SyntaxError) {
      return `${prefix}${redactTruncatedJsonKv(payload, isSensitiveKey)}`;
    }
    throw err;
  }
  return null;
}

export function redactFormEncodedDeep(text, isSensitiveKey, redactText, redactUrl) {
  if (!text || !text.includes('=')) return null;
  const trimmed = text.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[') || trimmed.startsWith('<')) return null;
  const params = new URLSearchParams(text);
  const entries = [...params.entries()];
  if (entries.length === 0) return null;
  let mutated = false;
  const nextParams = new URLSearchParams();
  for (const [key, val] of entries) {
    if (isSensitiveBracketKey(key, isSensitiveKey) && val && val !== REDACTED) {
      nextParams.append(key, REDACTED);
      mutated = true;
      continue;
    }
    const nested = redactPotentiallyEncodedValue(val, redactText, redactUrl);
    if (nested.changed) {
      nextParams.append(key, nested.value);
      mutated = true;
    } else {
      nextParams.append(key, val);
    }
  }
  return mutated ? nextParams.toString().replaceAll('%5BREDACTED%5D', REDACTED) : null;
}
