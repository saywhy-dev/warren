/**
 * 跨进程共享凭据脱敏模块（纯 TS 叶子模块，零外部依赖）。
 *
 * 词表保守：宁可多脱，也不能把凭据/令牌写入日志、界面或搜索索引。
 * 主进程（含 node --test）与渲染层（@shared/redact）统一复用此单源。
 */
const SENSITIVE_KEY = /password|passwd|secret|token|api[_-]?key|cookie|session|authorization/i;
const SENSITIVE_HEADER_RE =
  /^(cookie|set-cookie|authorization|proxy-authorization|x-api-key|api-key|x-auth-token|x-access-token|x-csrf-token|x-xsrf-token)$/i;

/** 这个 key 是不是敏感词。 */
export function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY.test(key);
}

/** 是否为必须脱敏/剥离的认证或会话类 HTTP 头。 */
export function isSensitiveHeader(key: string): boolean {
  return SENSITIVE_HEADER_RE.test(key.trim()) || isSensitiveKey(key);
}

/** 将 HTTP Headers 或头映射对象原地复制并脱敏所有敏感请求/响应头。 */
export function redactHeaders(headers: Headers | Record<string, string>): Record<string, string> {
  const plain: Record<string, string> = {};
  if (typeof (headers as Headers).forEach === 'function') {
    (headers as Headers).forEach((value, key) => {
      plain[key] = value;
    });
  } else {
    for (const [key, value] of Object.entries(headers as Record<string, string>)) {
      plain[key] = value;
    }
  }
  const redacted: Record<string, string> = {};
  for (const [key, value] of Object.entries(plain)) {
    redacted[key] = isSensitiveHeader(key) ? '[REDACTED]' : value;
  }
  return redacted;
}

/**
 * 将 URL 的 userinfo（包含单用户名令牌如 `https://ghp_xxx@host` 与 `user:pass@host`）
 * 及敏感 query 参数值替换为 `[REDACTED]`。
 */
export function redactUrl(rawUrl: string): string {
  try {
    const url = new URL(rawUrl);
    let hit = false;
    if (url.password) {
      url.password = '[REDACTED]';
      hit = true;
    } else if (url.username) {
      url.username = '[REDACTED]';
      hit = true;
    }
    for (const [key] of [...url.searchParams]) {
      if (isSensitiveKey(key) || isSensitiveHeader(key)) {
        url.searchParams.set(key, '[REDACTED]');
        hit = true;
      }
    }
    return hit ? url.toString() : rawUrl;
  } catch {
    return rawUrl;
  }
}

/**
 * 脱敏代理字符串用于展示与搜索匹配：彻底剥离 `user:pass@` 或 `token@` 凭据，仅保留 `host[:port]`。
 */
export function redactProxyUrl(proxy?: string): string {
  const trimmed = proxy?.trim();
  if (!trimmed) return '';
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.host) return parsed.host;
    } catch {
      // 走下方无 scheme / 非标准串兜底剥离
    }
  }
  const withoutScheme = trimmed.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
  const withoutPath = withoutScheme.split(/[/?#]/, 1)[0] ?? '';
  const atIndex = withoutPath.lastIndexOf('@');
  const hostOnly = atIndex >= 0 ? withoutPath.slice(atIndex + 1) : withoutPath;
  return hostOnly ? redactUrl(hostOnly) : '';
}

export function redactSecrets<T>(value: T): { value: T; redacted: boolean } {
  const hit = SENSITIVE_KEY;
  let redacted = false;
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
        if (hit.test(k)) {
          redacted = true;
          out[k] = '[REDACTED]';
        } else {
          out[k] = walk(val);
        }
      }
      return out;
    }
    return v;
  };
  return { value: walk(value) as T, redacted };
}
