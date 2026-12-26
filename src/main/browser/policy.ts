/**
 * CDP 白名单 / 路径护栏 / fetch 凭据默认。纯函数，可单测。
 *
 * `page.cdp` 选的是发送会话，不缩小作用域（Ego clearing-state 同款警告）——
 * 所以整 profile 级的方法一律禁掉，只给单 origin 版。
 */
import { lstatSync, readlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse as parseTld } from 'tldts';
import { warrenHome } from '../paths.ts';

/** 允许的 CDP 域。域外一切方法直接 CDP_BLOCKED。 */
const ALLOWED_DOMAINS = new Set(['Page', 'Runtime', 'DOM', 'Accessibility', 'Input', 'Emulation', 'Overlay']);

/** 域内也要禁的方法。 */
const DENIED_METHODS = new Set([
  'Network.clearBrowserCookies',
  'Network.clearBrowserCache',
  'Storage.clearCookies', // 无 scope 版会清整 profile；单 origin 版走 clearDataForOrigin
  'Storage.clearDataForOrigin', // 必须走 RPC（带 origin 校验），不许 raw cdp
  'DOM.setFileInputFiles', // 绕过路径护栏读任意本地文件，必须走 browser.setInputFiles
  'Page.setDownloadBehavior', // 绕过下载路径护栏改写下载目录
  'Page.addScriptToEvaluateOnNewDocument', // 持久注入任意脚本到后续导航文档
  'Runtime.addBinding', // 暴露主世界全局回调桥
]);

export function checkCdpAllowed(method: string): void {
  if (typeof method !== 'string' || !/^[A-Za-z]+\.[A-Za-z]+$/.test(method)) {
    throw Object.assign(new Error(`CDP_BLOCKED 非法方法名: ${method}`), { code: 'CDP_BLOCKED' });
  }
  const [domain] = method.split('.');
  // Browser.* / Target.* 全体禁掉：先紧后松（连 getVersion 这种只读也不放）
  if (domain === 'Browser' || domain === 'Target') {
    throw Object.assign(new Error(`CDP_BLOCKED ${method}（Browser/Target 域不开放）`), {
      code: 'CDP_BLOCKED',
    });
  }
  if (!ALLOWED_DOMAINS.has(domain)) {
    throw Object.assign(new Error(`CDP_BLOCKED ${method}（域未开放）`), { code: 'CDP_BLOCKED' });
  }
  if (DENIED_METHODS.has(method)) {
    throw Object.assign(new Error(`CDP_BLOCKED ${method}（整 profile 级操作不开放）`), {
      code: 'CDP_BLOCKED',
    });
  }
  // Network.* / Storage.* 不在 ALLOWED 里，上面的域检查已拦；这里兜底防以后放宽域时漏网
}

function pathDenied(message: string): Error {
  return Object.assign(new Error(`PATH_DENIED ${message}`), { code: 'PATH_DENIED' });
}

function splitRawSegments(rawPath: string): string[] {
  return rawPath.split(/[\\/]+/).filter((seg) => seg !== '' && seg !== '.');
}

/**
 * 逐段 POSIX `namei` 符号链接解析（严禁前置 `path.normalize()`）：
 * - 原样保留 `'..'` 入队逐段 `lstatSync` / `readlinkSync`，防止 `/tmp/link_to_etc/../bin/sh` 被词法折叠绕过；
 * - 跟进悬空软链并标记 `finalIsSymlink`（允许父目录系统软链如 macOS `/tmp -> /private/tmp`）；
 * - 遇到 `ENOENT` 后若剩余队列仍含 `'..'`，直接抛 `PATH_DENIED`；
 * - 超过 `maxSymlinks` 抛 `PATH_DENIED` 阻断软链环。
 */
export function resolvePathNamei(inputPath: string, maxSymlinks = 40): { resolved: string; finalIsSymlink: boolean } {
  if (typeof inputPath !== 'string' || !inputPath || inputPath.includes('\0')) {
    throw pathDenied(`非法路径: ${String(inputPath)}`);
  }
  if (!path.isAbsolute(inputPath)) {
    throw pathDenied(`须绝对路径: ${inputPath}`);
  }
  const root = path.parse(inputPath).root;
  const rawRest = inputPath.slice(root.length);
  const queue = splitRawSegments(rawRest);
  let current = root;
  let hops = 0;
  let finalIsSymlink = false;
  let missing = false;

  while (queue.length > 0) {
    const seg = queue.shift()!;
    if (seg === '..') {
      if (missing) {
        throw pathDenied(`禁止对不存在目录使用 .. 穿越: ${inputPath}`);
      }
      current = path.dirname(current);
      continue;
    }
    if (missing) {
      current = path.join(current, seg);
      continue;
    }
    const next = path.join(current, seg);
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(next);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        if (queue.includes('..')) {
          throw pathDenied(`禁止对不存在目录使用 .. 穿越: ${inputPath}`);
        }
        missing = true;
        current = next;
        continue;
      }
      throw pathDenied(`无法解析路径 (${code ?? 'ERR'}): ${inputPath}`);
    }
    if (!st.isSymbolicLink()) {
      current = next;
      continue;
    }
    hops += 1;
    if (hops > maxSymlinks) {
      throw pathDenied(`符号链接层数超过上限 (${maxSymlinks}): ${inputPath}`);
    }
    if (queue.length === 0) {
      finalIsSymlink = true;
    }
    let linkTarget: string;
    try {
      linkTarget = readlinkSync(next);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      throw pathDenied(`无法读取符号链接 (${code ?? 'ERR'}): ${inputPath}`);
    }
    if (linkTarget.includes('\0')) {
      throw pathDenied(`符号链接目标含空字节: ${inputPath}`);
    }
    if (path.isAbsolute(linkTarget)) {
      const targetRoot = path.parse(linkTarget).root;
      current = targetRoot;
      queue.unshift(...splitRawSegments(linkTarget.slice(targetRoot.length)));
    } else {
      queue.unshift(...splitRawSegments(linkTarget));
    }
  }
  return { resolved: current, finalIsSymlink };
}

function resolveTrustedRootBestEffort(target: string): string {
  try {
    return resolvePathNamei(target).resolved;
  } catch {
    return path.resolve(target);
  }
}

function isWithinRoot(candidate: string, root: string): boolean {
  const caseInsensitive = process.platform === 'darwin' || process.platform === 'win32';
  const cleanRoot = root.endsWith(path.sep) && root.length > 1 ? root.slice(0, -1) : root;
  const normCandidate = caseInsensitive ? candidate.toLowerCase() : candidate;
  const normRoot = caseInsensitive ? cleanRoot.toLowerCase() : cleanRoot;
  return normCandidate === normRoot || normCandidate.startsWith(normRoot + path.sep);
}

/** 写下载/上传目标路径的护栏。返回净化后的绝对路径。 */
export function guardSavePath(input: string): string {
  if (typeof input !== 'string' || !input) {
    throw pathDenied('空路径');
  }
  if (!path.isAbsolute(input)) {
    throw pathDenied(`须绝对路径: ${input}`);
  }
  const { resolved: resolvedReal, finalIsSymlink } = resolvePathNamei(input);
  if (finalIsSymlink) {
    throw pathDenied(`禁止写入符号链接目标: ${input}`);
  }
  const normalized = path.normalize(input);
  const candidates = resolvedReal === normalized ? [normalized] : [normalized, resolvedReal];

  // 数据根（默认 ~/.warren，WARREN_HOME 可覆盖）：整个根与符号链接真实根都护住
  const dataRoot = warrenHome();
  const realDataRoot = resolveTrustedRootBestEffort(dataRoot);
  for (const candidate of candidates) {
    if (isWithinRoot(candidate, dataRoot) || isWithinRoot(candidate, realDataRoot)) {
      throw pathDenied(`禁止读写 ${dataRoot} 数据目录`);
    }
  }

  // 用户主目录下的高敏凭据/密钥目录
  const home = os.homedir();
  const sensitiveHomeRel = [
    '.ssh',
    '.aws',
    '.gnupg',
    '.kube',
    '.docker',
    '.npmrc',
    '.netrc',
    '.git-credentials',
    'Library/Keychains',
  ];
  for (const rel of sensitiveHomeRel) {
    const rawRoot = path.join(home, rel);
    const realRoot = resolveTrustedRootBestEffort(rawRoot);
    for (const candidate of candidates) {
      if (isWithinRoot(candidate, rawRoot) || isWithinRoot(candidate, realRoot)) {
        throw pathDenied(`禁止访问敏感凭据路径: ${input}`);
      }
    }
  }

  const SYS_DIRS = [
    '/etc/',
    '/bin/',
    '/sbin/',
    '/usr/bin/',
    '/usr/sbin/',
    '/System/',
    '/private/etc/',
    '/private/var/db/',
  ];
  if (process.platform !== 'win32') {
    for (const d of SYS_DIRS) {
      for (const candidate of candidates) {
        if (isWithinRoot(candidate, d)) {
          throw pathDenied(`禁止读写系统目录: ${input}`);
        }
      }
    }
  }
  return normalized;
}

/** 同站判断：fetch 缺省同站 include、跨站 omit。 */
export function isSameOrigin(pageUrl: string, target: string): boolean {
  if (!URL.canParse(pageUrl) || !URL.canParse(target, pageUrl)) return false;
  return new URL(pageUrl).origin === new URL(target, pageUrl).origin;
}

export function defaultCredentials(pageUrl: string, target: string, explicit?: 'omit' | 'include'): 'omit' | 'include' {
  if (explicit === 'omit' || explicit === 'include') return explicit;
  return isSameOrigin(pageUrl, target) ? 'include' : 'omit';
}

/** 上传文件必须存在、可读、非目录。调用方在 main 里做 fs 检查，这里只做形状校验。 */
export function checkInputFiles(paths: unknown): string[] {
  const list = Array.isArray(paths) ? paths : [paths];
  if (list.length === 0 || list.some((p) => typeof p !== 'string' || !p)) {
    throw Object.assign(new Error('PATH_DENIED 文件路径非法'), { code: 'PATH_DENIED' });
  }
  for (const p of list as string[]) guardSavePath(p);
  return list as string[];
}

/** 下载文件名消毒：只留 basename，去掉路径穿越。 */
export function sanitizeFilename(name: string): string {
  const base = path
    .basename(String(name || 'download'))
    .replace(/[^\w.\-()[\]{} ]+/g, '_')
    .slice(0, 128);
  return base || 'download';
}

function stripSingleTrailingDot(host: string): string | null {
  if (!host || host.includes('..')) return null;
  const cleaned = host.endsWith('.') ? host.slice(0, -1) : host;
  return cleaned || null;
}

function parseHostPort(raw: string): { host: string; port?: string; protocol?: string; origin?: string } | null {
  const trimmed = String(raw || '')
    .trim()
    .toLowerCase();
  if (!trimmed || /\s/.test(trimmed)) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//.test(trimmed)) {
    if (!URL.canParse(trimmed)) return null;
    const u = new URL(trimmed);
    const normHost = stripSingleTrailingDot(u.hostname.toLowerCase());
    if (!normHost) return null;
    const port = u.port || undefined;
    const origin =
      u.origin === 'null' ? undefined : `${u.protocol.toLowerCase()}//${normHost}${port ? `:${port}` : ''}`;
    return {
      host: normHost,
      port,
      protocol: u.protocol.toLowerCase(),
      origin,
    };
  }
  const stripped = trimmed.replace(/^\*\./, '').replace(/^\./, '');
  if (!stripped || stripped.includes('*') || stripped.includes('/')) return null;
  if (stripped.startsWith('[')) {
    const closeIdx = stripped.indexOf(']');
    if (closeIdx < 0) return null;
    const ipv6 = stripped.slice(0, closeIdx + 1);
    const rest = stripped.slice(closeIdx + 1);
    if (rest && !/^:\d{1,5}$/.test(rest)) return null;
    const port = rest ? rest.slice(1) : undefined;
    if (port && (Number(port) < 1 || Number(port) > 65535)) return null;
    return { host: ipv6, port };
  }
  const colonIdx = stripped.lastIndexOf(':');
  if (colonIdx > 0 && stripped.indexOf(':') === colonIdx) {
    const host = stripSingleTrailingDot(stripped.slice(0, colonIdx));
    const port = stripped.slice(colonIdx + 1);
    if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) return null;
    return host ? { host, port } : null;
  }
  const host = stripSingleTrailingDot(stripped);
  return host ? { host } : null;
}

const RESERVED_BARE_SUFFIXES = new Set(['local', 'internal', 'test', 'invalid', 'example', 'onion']);

function unbracketIp(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

/** 判定本地 / IP / 内网单标签主机（严禁按公共后缀误拒，且支持 `host:port` 严格端口隔离）。 */
function isBoundaryLocalHost(rawHost: string): boolean {
  const host = unbracketIp(
    String(rawHost || '')
      .trim()
      .toLowerCase(),
  );
  if (!host) return false;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    return true;
  }
  if (!host.includes('.')) return true;
  const parsed = parseTld(host, { allowPrivateDomains: true });
  return Boolean(parsed.isIp);
}

/**
 * 基于 `tldts`（含 ICANN 与 Private Domains）判定是否为裸公共后缀或公共后缀通配：
 * - `localhost` / `intranet` / `127.0.0.1` / `intranet.local` 返回 `false`；
 * - 裸保留伪顶级后缀（`local`/`internal`/`test` 等）及 ICANN TLD（`com`/`org`/`io`）返回 `true`；
 * - 多标签公共后缀（`co.uk`/`github.io`/`vercel.app`/`cloudfront.net`）返回 `true`。
 */
export function isBarePublicSuffix(rawDomain: string): boolean {
  const trimmed = String(rawDomain || '')
    .trim()
    .toLowerCase();
  if (!trimmed || trimmed === '*' || trimmed === '*.*') return true;
  const parsedInput = parseHostPort(trimmed);
  if (!parsedInput) return true;
  const host = unbracketIp(parsedInput.host);
  if (!host || host.includes('*')) return true;
  if (host === 'localhost') return false;
  if (RESERVED_BARE_SUFFIXES.has(host)) return true;
  const parsed = parseTld(host, { allowPrivateDomains: true });
  if (parsed.isIp) return false;
  if (!host.includes('.')) return Boolean(parsed.isIcann);
  return Boolean(parsed.publicSuffix && parsed.publicSuffix === host && !parsed.domain);
}

/** 检查 `allowedDomains` 是否包含任何裸公共后缀或非法通配项（如 `github.io`、`*.vercel.app`、`com`）。 */
export function findInvalidSecretDomain(domains?: string[]): string | null {
  if (!domains || domains.length === 0) return null;
  for (const raw of domains) {
    const trimmed = String(raw || '')
      .trim()
      .toLowerCase();
    if (!trimmed) continue;
    if (isBarePublicSuffix(trimmed)) return trimmed;
  }
  return null;
}

function defaultPortForProtocol(protocol?: string): string | undefined {
  if (protocol === 'http:') return '80';
  if (protocol === 'https:') return '443';
  return undefined;
}

function hostMatchesOriginEntry(targetHost: string, entryHost: string): boolean {
  if (targetHost === entryHost) return true;
  if (!entryHost.includes('.') || isBoundaryLocalHost(entryHost)) return false;
  return targetHost.endsWith(`.${entryHost}`);
}

/** 判定当前 HTTP 目标是否构成 HTTPS → HTTP 协议降级（支持 FQDN 尾点归一化与常规域名子域继承）。 */
export function isHttpDowngrade(
  targetUrlOrOrigin: string,
  _allowedDomains?: string[],
  allowedOrigins?: string[],
  blockHttpDowngrade?: boolean,
): boolean {
  const target = parseHostPort(targetUrlOrOrigin);
  if (!target || target.protocol !== 'http:') return false;
  if (blockHttpDowngrade === true) return true;
  if (allowedOrigins && allowedOrigins.length > 0) {
    const targetPort = target.port ?? defaultPortForProtocol(target.protocol);
    const hasHttpMatch = allowedOrigins.some((raw) => {
      const entry = parseHostPort(raw);
      if (!entry || entry.protocol !== 'http:') return false;
      const entryPort = entry.port ?? defaultPortForProtocol(entry.protocol);
      return entry.host === target.host && entryPort === targetPort;
    });
    if (hasHttpMatch) return false;
    const hasHttpsMatch = allowedOrigins.some((raw) => {
      const entry = parseHostPort(raw);
      if (!entry || entry.protocol !== 'https:' || isBarePublicSuffix(entry.host)) return false;
      return hostMatchesOriginEntry(target.host, entry.host);
    });
    if (hasHttpsMatch) return true;
  }
  return false;
}

/**
 * `vault.fill` / `browser.fillSecret` 的域名名单校验：
 * - 基于 `tldts`（含 Private Domains）硬拒裸公共后缀、尾点绕过与公共后缀通配；
 * - 本地 / IP / 内网单标签主机及显式 `host:port` / `allowedOrigins` 执行严格隔离；
 * - 普通可注册域名支持子域继承（`example.com` 放行 `a.example.com`，`alice.github.io` 不放行 `bob.github.io`）。
 */
export function hostAllowed(
  hostOrUrl: string,
  domains?: string[],
  opts?: { port?: string; origin?: string; allowedOrigins?: string[]; strictOriginOnly?: boolean },
): boolean {
  const hasDomains = Boolean(domains && domains.length > 0);
  const hasOrigins = Boolean(opts?.allowedOrigins && opts.allowedOrigins.length > 0);
  if (!hasDomains && !hasOrigins) return true;

  const target = parseHostPort(opts?.origin || hostOrUrl);
  if (!target?.host) return false;
  const h = target.host;
  const targetPort = opts?.port ?? target.port ?? defaultPortForProtocol(target.protocol);

  if (hasOrigins) {
    const originMatched = (opts!.allowedOrigins ?? []).some((raw) => {
      const entry = parseHostPort(raw);
      if (!entry || !entry.origin || isBarePublicSuffix(entry.host)) return false;
      if (target.origin) return target.origin === entry.origin;
      const entryPort = entry.port ?? defaultPortForProtocol(entry.protocol);
      return entry.host === h && entryPort === targetPort;
    });
    if (originMatched) return true;
    if (opts?.strictOriginOnly === true || !hasDomains) return false;
  }

  return (domains ?? []).some((raw) => {
    const trimmed = String(raw || '')
      .trim()
      .toLowerCase();
    if (!trimmed || trimmed === '*' || trimmed === '*.*' || /\s/.test(trimmed)) return false;
    const entry = parseHostPort(trimmed);
    if (!entry || isBarePublicSuffix(entry.host)) return false;
    const d = entry.host;
    if (entry.port !== undefined) {
      return h === d && targetPort === entry.port;
    }
    if (opts?.strictOriginOnly === true || !d.includes('.') || isBoundaryLocalHost(d)) {
      return h === d;
    }
    return h === d || h.endsWith(`.${d}`);
  });
}
