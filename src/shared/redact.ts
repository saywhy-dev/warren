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

/** 判断代理字符串是否包含内嵌用户名或密码凭据（缺 scheme 或畸形但含 `@` 时保守视为含凭据）。 */
export function hasProxyCredentials(proxy: string | null | undefined): boolean {
  const trimmed = proxy?.trim();
  if (!trimmed) return false;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      return Boolean(parsed.username || parsed.password);
    } catch {
      return trimmed.includes('@');
    }
  }
  return trimmed.includes('@');
}

function stripMalformedProxyCredentials(trimmed: string, schemePrefix: string): string {
  const rest = schemePrefix ? trimmed.slice(schemePrefix.length) : trimmed;
  const withoutPath = rest.split(/[/?#]/, 1)[0] ?? '';
  const atIndex = withoutPath.lastIndexOf('@');
  if (atIndex < 0) return trimmed;
  const hostOnly = withoutPath.slice(atIndex + 1);
  return hostOnly ? `${schemePrefix.toLowerCase()}${hostOnly}` : '';
}

/**
 * 剥离代理 URL 中的 `user:pass@` 或 `user@` 凭据，同时保留协议与 `host[:port]`（无路径时剥离末尾 `/`）。
 * - 兼容 Whistle `new URL(proxy)` 解析（如 `http://127.0.0.1:8899`）；
 * - 对含 `@` 但缺 scheme 或畸形串执行 fail-closed 剥离，避免泄露账密。
 */
export function stripProxyCredentials(proxy: string | null | undefined): string | undefined {
  if (proxy === null || proxy === undefined) return undefined;
  const trimmed = proxy.trim();
  if (!trimmed) return '';
  const schemeMatch = /^[a-z][a-z0-9+.-]*:\/\//i.exec(trimmed);
  if (schemeMatch) {
    try {
      const parsed = new URL(trimmed);
      parsed.username = '';
      parsed.password = '';
      const serialized = parsed.toString();
      if (
        (parsed.pathname === '' || parsed.pathname === '/') &&
        !parsed.search &&
        !parsed.hash &&
        serialized.endsWith('/')
      ) {
        return serialized.slice(0, -1);
      }
      return serialized;
    } catch {
      return stripMalformedProxyCredentials(trimmed, schemeMatch[0]);
    }
  }
  return trimmed.includes('@') ? stripMalformedProxyCredentials(trimmed, '') : trimmed;
}

/** 返回代理字段已脱敏的环境副本（保留原对象不变；若原本含凭据则标记 `hasProxyCredentials: true`）。 */
export function redactEnvironmentProxy<T extends { proxy?: string; hasProxyCredentials?: boolean }>(env: T): T {
  if (env.proxy === undefined) return env;
  const safeProxy = stripProxyCredentials(env.proxy);
  const hadCreds = hasProxyCredentials(env.proxy) || Boolean(env.hasProxyCredentials);
  const next: T = { ...env };
  if (safeProxy) {
    next.proxy = safeProxy;
  } else {
    delete next.proxy;
  }
  if (hadCreds) {
    next.hasProxyCredentials = true;
  }
  return next;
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
