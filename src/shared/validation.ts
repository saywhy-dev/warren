/**
 * 跨进程共享校验深模块（纯 TS、零 Electron 依赖、兼容 `node --test` strip-only 与 `.ts` 扩展名）。
 *
 * 主进程写路径（domain / store / IPC / RPC / plugin API / session-factory）与渲染层表单统一复用此单源。
 */
export { redactProxyUrl } from './redact.ts';

/** 环境显示名最大长度（UTF-16 码元）。 */
export const ENVIRONMENT_NAME_MAX = 40;

/** 环境分组名最大长度（UTF-16 码元）。 */
export const GROUP_NAME_MAX = 40;

/** 跨环境地址历史保留上限。 */
export const URL_HISTORY_LIMIT = 5000;

const ALLOWED_PROXY_PROTOCOLS = new Set(['http:', 'https:', 'socks4:', 'socks5:']);
const PROXY_SCHEME_RE = /^([a-z][a-z0-9+.-]*):\/\//i;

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

  if (hasWhitespaceOrControl(trimmed)) {
    throw badRequest('代理地址不能包含空白或控制字符');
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
    throw badRequest('代理地址格式无效，请检查主机名与端口（例如 http://127.0.0.1:8899）');
  }

  if (!ALLOWED_PROXY_PROTOCOLS.has(parsed.protocol)) {
    throw badRequest(`不支持的代理协议 ${parsed.protocol}//，仅支持 http://、https://、socks4://、socks5://`);
  }

  if (!parsed.hostname || /[;,=]/.test(parsed.hostname)) {
    throw badRequest('代理地址缺少有效主机名');
  }

  if (parsed.pathname && parsed.pathname !== '/') {
    throw badRequest('代理地址不能包含路径，请只填写协议、主机与端口');
  }
  if (parsed.search || parsed.hash) {
    throw badRequest('代理地址不能包含查询参数或片段');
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
