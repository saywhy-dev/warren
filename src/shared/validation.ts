/**
 * 跨进程共享校验深模块（纯 TS、零 Electron 依赖、兼容 `node --test` strip-only 与 `.ts` 扩展名）。
 *
 * 主进程写路径（domain / store / IPC / RPC / plugin API / session-factory）与渲染层表单统一复用此单源。
 */
import { redactProxyUrl, redactUrl } from './redact.ts';

export { redactProxyUrl };

/** 新建手动环境标识最大长度（ASCII 字符；存量历史 ID 查询/修改不追杀）。 */
export const ENVIRONMENT_ID_MAX = 64;

/** 环境显示名最大长度（UTF-16 码元）。 */
export const ENVIRONMENT_NAME_MAX = 40;

/** 环境分组名最大长度（UTF-16 码元）。 */
export const GROUP_NAME_MAX = 40;

/** 代理 URL 最大长度（字符）。 */
export const PROXY_URL_MAX = 2048;

/** 启动 URL 最大长度（字符）。 */
export const START_URL_MAX = 8192;

/** 跨环境地址历史保留上限。 */
export const URL_HISTORY_LIMIT = 5000;

/** 环境 id 会进 `sessions/<id>`、`warren-downloads/<id>` 这些路径；仅允许路径安全 ASCII 语法。 */
export const ENVIRONMENT_ID_RE = /^[a-z0-9][a-z0-9._-]*$/;

const ALLOWED_PROXY_PROTOCOLS = new Set(['http:', 'https:', 'socks4:', 'socks5:']);
const ALLOWED_NAV_PROTOCOLS = new Set(['http:', 'https:']);
const ALLOWED_WARREN_HOSTS = new Set(['newtab', 'demo']);
const PROXY_SCHEME_RE = /^([a-z][a-z0-9+.-]*):\/\//i;

/** 将代理 URL 报错回显样本中最后一个 `@` 之前的整段凭据脱敏为 `[REDACTED]`（含空白/`/?#@` 均零泄漏）。 */
function redactProxyForError(raw: string): string {
  const schemeMatch = PROXY_SCHEME_RE.exec(raw);
  let masked = raw;
  if (schemeMatch) {
    const prefix = schemeMatch[0];
    const rest = raw.slice(prefix.length);
    const lastAt = rest.lastIndexOf('@');
    if (lastAt >= 0) {
      masked = `${prefix}[REDACTED]@${rest.slice(lastAt + 1)}`;
    }
  } else {
    const lastAt = raw.lastIndexOf('@');
    if (lastAt >= 0) {
      masked = `[REDACTED]@${raw.slice(lastAt + 1)}`;
    }
  }
  return masked.length > 96 ? `${masked.slice(0, 96)}…` : masked;
}

/** 报错回显用的 URL 脱敏：先遮蔽最后一个 `@` 前的整段 userinfo，再脱敏敏感 query 并截断。 */
function redactUrlForError(raw: string): string {
  let masked = raw;
  const schemeMatch = PROXY_SCHEME_RE.exec(raw);
  if (schemeMatch) {
    const prefix = schemeMatch[0];
    const rest = raw.slice(prefix.length);
    const lastAt = rest.lastIndexOf('@');
    if (lastAt >= 0) {
      masked = `${prefix}[REDACTED]@${rest.slice(lastAt + 1)}`;
    }
  } else {
    const lastAt = raw.lastIndexOf('@');
    if (lastAt >= 0) {
      masked = `[REDACTED]@${raw.slice(lastAt + 1)}`;
    }
  }
  masked = redactUrl(masked).replace(/%5BREDACTED%5D/gi, '[REDACTED]');
  return masked.length > 96 ? `${masked.slice(0, 96)}…` : masked;
}

function hasWhitespaceOrControl(value: string): boolean {
  if (/\s/.test(value)) return true;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function badRequest(message: string): Error & { code: 'BAD_REQUEST' } {
  return Object.assign(new Error(message), { code: 'BAD_REQUEST' as const });
}

/** 路径安全的环境 ID 语法检查（不限制历史老库 ID 长度）。 */
export function isEnvironmentId(id: string): boolean {
  return typeof id === 'string' && ENVIRONMENT_ID_RE.test(id) && id !== '.' && id !== '..';
}

/** 新建环境的手动 ID 校验：保持路径安全字符集不变，并强限长度 <= 64 ASCII 字符。 */
export function validateNewEnvironmentId(raw: string): string {
  if (typeof raw !== 'string' || !raw) {
    throw badRequest(`invalid environment id: ${JSON.stringify(raw)}`);
  }
  if (raw.length > ENVIRONMENT_ID_MAX) {
    throw badRequest(`环境标识不能超过 ${ENVIRONMENT_ID_MAX} 个字符（当前 ${raw.length} 个）`);
  }
  if (!isEnvironmentId(raw)) {
    throw badRequest(`invalid environment id: ${JSON.stringify(raw)}`);
  }
  return raw;
}

export interface ValidateNavigationUrlOptions {
  /** 仅供浏览器内部 `newTab` / `Tab.loadURL` 使用，放行 `view-source:http(s)://...`。 */
  allowViewSource?: boolean;
}

/** 校验并规整启动 URL（长度上限 8192，非空时复用导航协议白名单，超限或危险协议明确报错）。 */
export function validateStartUrl(raw: string | null | undefined): string | undefined {
  if (raw === null || raw === undefined) return undefined;
  if (typeof raw !== 'string') {
    throw badRequest('启动地址必须是字符串');
  }
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > START_URL_MAX) {
    throw badRequest(`启动地址不能超过 ${START_URL_MAX} 个字符（当前 ${trimmed.length} 个）`);
  }
  return validateNavigationUrl(trimmed);
}

/**
 * 校验导航目标 URL 协议白名单（纯函数，主进程导航入口与 `will-navigate` 复用此单源）：
 * 仅允许 `http:`、`https:`、`about:blank`、以及只读内置页 `warren://newtab` 与 `warren://demo`（允许 query/hash）。
 * 当 `options.allowViewSource === true` 时额外放行内部为 `http:`/`https:` 的 `view-source:` URL。
 */
export function validateNavigationUrl(rawUrl: string, options: ValidateNavigationUrlOptions = {}): string {
  if (typeof rawUrl !== 'string') {
    throw badRequest('导航地址必须是字符串');
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw badRequest('导航地址不能为空');
  }
  if (options.allowViewSource && trimmed.toLowerCase().startsWith('view-source:')) {
    const inner = trimmed.slice('view-source:'.length).trim();
    if (!inner) {
      throw badRequest(`无效的源码查看地址：${redactUrlForError(trimmed)}`);
    }
    const normalizedInner = validateNavigationUrl(inner);
    const innerParsed = new URL(normalizedInner);
    if (!ALLOWED_NAV_PROTOCOLS.has(innerParsed.protocol)) {
      throw badRequest(
        `不允许查看不安全协议的源码（${redactUrlForError(trimmed)}），仅支持 view-source:http:// 或 view-source:https://`,
      );
    }
    return `view-source:${normalizedInner}`;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw badRequest(`无效的导航地址：${redactUrlForError(trimmed)}`);
  }
  if (ALLOWED_NAV_PROTOCOLS.has(parsed.protocol)) {
    return trimmed;
  }
  if (parsed.protocol === 'about:' && parsed.pathname === 'blank' && !parsed.search && !parsed.hash) {
    return 'about:blank';
  }
  if (parsed.protocol === 'warren:') {
    if (ALLOWED_WARREN_HOSTS.has(parsed.hostname.toLowerCase())) {
      return trimmed;
    }
    throw badRequest(`不支持的内置页面地址：${redactUrlForError(trimmed)}`);
  }
  throw badRequest(
    `不允许导航到不安全的协议 ${parsed.protocol}（${redactUrlForError(trimmed)}），仅支持 http://、https://、about:blank、warren://newtab 或 warren://demo`,
  );
}

/** 布尔版导航 URL 协议白名单判定（供 `will-navigate` 等无需抛出详情的边界复用）。 */
export function isSafeNavigationUrl(rawUrl: string, options: ValidateNavigationUrlOptions = {}): boolean {
  try {
    validateNavigationUrl(rawUrl, options);
    return true;
  } catch {
    return false;
  }
}

export interface ValidateEnvironmentNameOptions {
  /** 为 true 时，空串或未提供将回退到 `id`（回退值同样校验长度上限）。 */
  fallbackToId?: boolean;
  /** 当 `fallbackToId` 为 true 时作为兜底的环境 ID。 */
  id?: string;
}

/**
 * 校验并规整环境显示名（去除首尾空白；UTF-16 长度上限 40；绝不静默截断）。
 *
 * 旧库读取路径不调用本函数，允许历史超长名字原样展示；仅新建与编辑写路径强制校验。
 */
export function validateEnvironmentName(raw: string | undefined, options: ValidateEnvironmentNameOptions = {}): string {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  const resolved = trimmed || (options.fallbackToId ? (options.id ?? '').trim() : '');
  if (!resolved) {
    throw badRequest('环境名称不能为空');
  }
  if (resolved.length > ENVIRONMENT_NAME_MAX) {
    throw badRequest(`环境名称不能超过 ${ENVIRONMENT_NAME_MAX} 个字符（当前 ${resolved.length} 个）`);
  }
  return resolved;
}

/** 校验分组名称；合法返回 `undefined`，非法返回中文错误说明。 */
export function validateGroupName(name: string): string | undefined {
  const trimmed = name.trim();
  if (!trimmed) return '分组名不能为空';
  if (trimmed.length > GROUP_NAME_MAX) return `分组名不能超过 ${GROUP_NAME_MAX} 个字符`;
  return undefined;
}

/**
 * 校验并规整 Chromium `ProxyRules` 兼容的代理 URL。
 *
 * - `""` / 纯空白 / `'none'` / `null` / `undefined` 统一归一为 `null`（清空代理回直连）；
 * - 长度上限 2048 字符，报错回显自动脱敏 `user:pass@` 中的密码为 `[REDACTED]`；
 * - 仅允许 Chromium 支持的 `http://`、`https://`、`socks4://`、`socks5://`；
 * - 遇 `socks5h://` 显式报错提示改用 `socks5://`；无协议前缀报错提示补全 `http://`；
 * - 仅在 `parsed.port !== ''` 时校验 `1..65535`，不误杀 `:80`/`:443` 被 `new URL()` 置空端口的合法代理；
 * - `socks4://` 与 `socks5://` 必须显式指定端口。
 */
export function validateProxyUrl(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'string') {
    throw badRequest('代理地址必须是字符串');
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === 'none') return null;

  if (trimmed.length > PROXY_URL_MAX) {
    throw badRequest(
      `代理地址不能超过 ${PROXY_URL_MAX} 个字符（当前 ${trimmed.length} 个：${redactProxyForError(trimmed)}）`,
    );
  }

  if (hasWhitespaceOrControl(trimmed)) {
    throw badRequest(`代理地址不能包含空白或控制字符：${redactProxyForError(trimmed)}`);
  }

  const schemeMatch = PROXY_SCHEME_RE.exec(trimmed);
  if (!schemeMatch) {
    throw badRequest(
      '代理地址缺少协议前缀，请补全 http://、https://、socks4:// 或 socks5://（例如 http://127.0.0.1:8899）',
    );
  }

  const rawScheme = schemeMatch[1]!.toLowerCase();
  if (rawScheme === 'socks5h') {
    throw badRequest('Chromium 不支持 socks5h://，请改用 socks5://（已默认远程解析 DNS）');
  }
  if (!ALLOWED_PROXY_PROTOCOLS.has(`${rawScheme}:`)) {
    throw badRequest(`不支持的代理协议 ${rawScheme}://，仅支持 http://、https://、socks4://、socks5://`);
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw badRequest(
      `代理地址格式无效（${redactProxyForError(trimmed)}），请检查主机名与端口（例如 http://127.0.0.1:8899）`,
    );
  }

  if (!ALLOWED_PROXY_PROTOCOLS.has(parsed.protocol)) {
    throw badRequest(`不支持的代理协议 ${parsed.protocol}//，仅支持 http://、https://、socks4://、socks5://`);
  }

  if (!parsed.hostname || /[;,=]/.test(parsed.hostname)) {
    throw badRequest(`代理地址缺少有效主机名：${redactProxyForError(trimmed)}`);
  }

  if (parsed.pathname && parsed.pathname !== '/') {
    throw badRequest(`代理地址不能包含路径，请只填写协议、主机与端口：${redactProxyForError(trimmed)}`);
  }
  if (parsed.search || parsed.hash) {
    throw badRequest(`代理地址不能包含查询参数或片段：${redactProxyForError(trimmed)}`);
  }

  if (parsed.port !== '') {
    const portNum = Number(parsed.port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      throw badRequest(`代理端口必须在 1–65535 之间（收到 ${parsed.port}）`);
    }
  } else if (parsed.protocol === 'socks4:' || parsed.protocol === 'socks5:') {
    throw badRequest(`${parsed.protocol}// 代理必须显式指定端口（1–65535），例如 ${parsed.protocol}//127.0.0.1:1080`);
  }

  const normalized = `${parsed.protocol}//${trimmed.slice(schemeMatch[0].length)}`;
  return normalized.endsWith('/') ? normalized.slice(0, -1) : normalized;
}
