/**
 * 插件 `host.net.fetch` 受控网络守卫（PB2 / H5 / M6 / M7）。
 *
 * 设计红线：
 * - 零静态 `electron` 导入，可直接被 `node --test` 加载；
 * - 基于 `ipaddr.js` 双层规范化 IP 阻断（含 IPv4-compatible `::/96`、Discard `100::/64`、
 *   IPv4-translated `::ffff:0:0:0/96`、NAT64、6to4、Teredo 与云 IMDS）；
 * - 全路径（含代理模式）硬拒本地抓包代理管理域名（Whistle / wproxy / rootca.pro）；
 * - 直连与纯 `trustedCa` 环境一律走 `undici` v7 `Agent` 连接级 DNS Pinning（禁传已废弃的 `maxRedirections`）；
 * - 统一解压流 `2 MiB` 字节熔断，防 gzip/br 压缩炸弹 OOM。
 */
import { lookup as nodeDnsLookup } from 'node:dns/promises';
import ipaddr from 'ipaddr.js';
import { Agent, fetch as undiciFetch } from 'undici';
import { ignoreExpectedCleanupError } from '../../shared/expected-error.ts';

export const PLUGIN_FETCH_MAX_BODY_BYTES = 2 * 1024 * 1024;
export const PLUGIN_FETCH_MAX_REDIRECTS = 5;
export const PLUGIN_FETCH_DEFAULT_TIMEOUT_MS = 15_000;
export const PLUGIN_FETCH_CONNECT_TIMEOUT_MS = 10_000;
export const PLUGIN_FETCH_HEADERS_TIMEOUT_MS = 15_000;
export const PLUGIN_FETCH_BODY_TIMEOUT_MS = 30_000;

export const FORBIDDEN_PROXY_ADMIN_SUFFIXES = ['whistlejs.com', 'wproxy.org', 'rootca.pro'] as const;
const FORBIDDEN_HOSTNAMES = ['metadata.google.internal'] as const;

const PERMANENT_FORBIDDEN_RANGES = new Set(['linkLocal', 'unspecified', '6to4', 'teredo']);

const IPV4_COMPAT_CIDR = ipaddr.parseCIDR('::/96');
const DISCARD_ONLY_CIDR = ipaddr.parseCIDR('100::/64');
const IPV4_TRANSLATED_CIDR = ipaddr.parseCIDR('::ffff:0:0:0/96');
const NAT64_WELL_KNOWN_CIDR = ipaddr.parseCIDR('64:ff9b::/96');
const NAT64_LOCAL_CIDR = ipaddr.parseCIDR('64:ff9b:1::/48');
const ALIYUN_IMDS_CIDR = ipaddr.parseCIDR('100.100.100.200/32');
const AWS_IPV6_IMDS_CIDR = ipaddr.parseCIDR('fd00:ec2::254/128');

const STRIPPED_REQUEST_HEADERS = new Set(['cookie', 'cookie2', 'proxy-authorization', 'host']);
const STRIPPED_CROSS_ORIGIN_HEADERS = new Set(['authorization', 'proxy-authorization', 'cookie', 'cookie2']);
const STRIPPED_RESPONSE_HEADERS = new Set(['set-cookie', 'set-cookie2']);
const STRIPPED_BODY_HEADERS = new Set([
  'content-length',
  'content-type',
  'content-encoding',
  'content-language',
  'content-location',
]);

export interface DnsLookupEntry {
  address: string;
  family: number;
}

export type DnsLookupFn = (hostname: string) => Promise<DnsLookupEntry[]>;

export interface NetGuardOptions {
  /** 仅限 `PluginHost` 构造器纯代码级测试参数放行指定回环夹具端口；严禁接入环境变量。 */
  allowLoopbackPortsForTests?: ReadonlyArray<number>;
  /** 可选自定义 DNS 解析（供 DNS Rebinding 自动化测试注入）。 */
  dnsLookup?: DnsLookupFn;
}

export interface ProxyRuleEntry {
  host: string;
  port: number;
  isLoopback: boolean;
  isIpLiteral: boolean;
}

export interface ProxyInfo {
  isLoopback: boolean;
  host: string;
  port: number;
  entries: ProxyRuleEntry[];
}

export interface NormalizedFetchResult {
  ok: boolean;
  status: number;
  statusText: string;
  url: string;
  headers: Record<string, string>;
  body: string;
  byteLength: number;
}

export interface RawTransportRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
  signal: AbortSignal;
}

export interface RawTransportResponse {
  status: number;
  statusText: string;
  url?: string;
  headers: Record<string, string>;
  /** 流式解压响应体（用于 2 MiB 实时字节熔断）。 */
  body: ReadableStream<Uint8Array> | null;
  /** 可选取消回调（如 `net.request` 提前中止）。 */
  cancel?: () => void;
}

function guardError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

function stripTrailingDots(host: string): string {
  return host.toLowerCase().replace(/\.+$/, '');
}

function stripBrackets(host: string): string {
  if (host.startsWith('[') && host.endsWith(']')) return host.slice(1, -1);
  return host;
}

function stripZoneId(ip: string): string {
  const idx = ip.indexOf('%');
  return idx >= 0 ? ip.slice(0, idx) : ip;
}

function isSubdomainOrExact(hostname: string, suffix: string): boolean {
  return hostname === suffix || hostname.endsWith(`.${suffix}`);
}

export function isForbiddenProxyAdminHost(hostname: string): boolean {
  const clean = stripTrailingDots(stripBrackets(hostname));
  if (!clean) return false;
  return FORBIDDEN_PROXY_ADMIN_SUFFIXES.some((suffix) => isSubdomainOrExact(clean, suffix));
}

function effectivePort(parsed: URL): number {
  if (parsed.port) {
    const n = Number(parsed.port);
    return Number.isInteger(n) && n > 0 && n <= 65535 ? n : 0;
  }
  return parsed.protocol === 'https:' ? 443 : 80;
}

function isPortAllowedForLoopbackTests(port: number, allowPorts?: ReadonlyArray<number>): boolean {
  return Boolean(allowPorts && allowPorts.length > 0 && allowPorts.includes(port));
}

function isExactLoopbackIpv6(addr: ipaddr.IPv4 | ipaddr.IPv6): boolean {
  return addr.kind() === 'ipv6' && addr.toNormalizedString() === '0:0:0:0:0:0:0:1';
}

function matchCidrSafe(addr: ipaddr.IPv4 | ipaddr.IPv6, cidr: [ipaddr.IPv4 | ipaddr.IPv6, number]): boolean {
  if (addr.kind() !== cidr[0].kind()) return false;
  return (addr as ipaddr.IPv6).match(cidr as [ipaddr.IPv6, number]);
}

function tryParseIp(raw: string): ipaddr.IPv4 | ipaddr.IPv6 | null {
  const clean = stripZoneId(stripBrackets(raw.trim()));
  if (!clean || !ipaddr.isValid(clean)) return null;
  try {
    return ipaddr.parse(clean);
  } catch {
    return null;
  }
}

/**
 * 对单个 IP 执行双层规范化判定（M6）：
 * - 第一层：永久不可覆盖禁区（linkLocal / unspecified / 6to4 / teredo / ::/96（非回环 ::1）/ 100::/64 / ::ffff:0:0:0/96 / NAT64 / 云 IMDS）；
 * - 第二层：非公网单播（`range() !== 'unicast'`）默认全阻断；仅测试白名单端口允许回环 `loopback`。
 */
function unwrapMappedIp(addr: ipaddr.IPv4 | ipaddr.IPv6): ipaddr.IPv4 | ipaddr.IPv6 {
  if (addr.kind() === 'ipv6') {
    const v6 = addr as ipaddr.IPv6;
    if (v6.isIPv4MappedAddress()) {
      return v6.toIPv4Address();
    }
  }
  return addr;
}

export function assertAllowedIp(
  rawIp: string,
  port: number,
  options: { allowLoopbackPortsForTests?: ReadonlyArray<number> } = {},
): { address: string; family: 4 | 6 } {
  const rawAddr = tryParseIp(rawIp);
  if (!rawAddr) {
    throw guardError('PLUGIN_FETCH_TARGET_FORBIDDEN', `PLUGIN_FETCH_TARGET_FORBIDDEN: 非法目标 IP (${rawIp})`);
  }
  const processed = unwrapMappedIp(rawAddr);
  const rawRange = rawAddr.range();
  const procRange = processed.range();

  const allowLoopback = isPortAllowedForLoopbackTests(port, options.allowLoopbackPortsForTests);

  // 第一层永久禁区（先查原始 IPv6 特殊前缀，再查 process 还原后的 IPv4/IPv6）
  if (PERMANENT_FORBIDDEN_RANGES.has(rawRange) || PERMANENT_FORBIDDEN_RANGES.has(procRange)) {
    throw guardError('PLUGIN_FETCH_TARGET_FORBIDDEN', `PLUGIN_FETCH_TARGET_FORBIDDEN: 禁止访问受限地址 (${rawIp})`);
  }
  if (
    matchCidrSafe(rawAddr, DISCARD_ONLY_CIDR) ||
    matchCidrSafe(rawAddr, IPV4_TRANSLATED_CIDR) ||
    matchCidrSafe(rawAddr, NAT64_WELL_KNOWN_CIDR) ||
    matchCidrSafe(rawAddr, NAT64_LOCAL_CIDR) ||
    matchCidrSafe(rawAddr, AWS_IPV6_IMDS_CIDR) ||
    matchCidrSafe(processed, ALIYUN_IMDS_CIDR)
  ) {
    throw guardError(
      'PLUGIN_FETCH_TARGET_FORBIDDEN',
      `PLUGIN_FETCH_TARGET_FORBIDDEN: 禁止访问保留/云元数据地址 (${rawIp})`,
    );
  }
  // IPv4-compatible `::/96`（如 `::7f00:1`）永久拦截；仅 exact `::1` 按第二层 loopback 判定
  if (matchCidrSafe(rawAddr, IPV4_COMPAT_CIDR) && !isExactLoopbackIpv6(rawAddr)) {
    throw guardError(
      'PLUGIN_FETCH_TARGET_FORBIDDEN',
      `PLUGIN_FETCH_TARGET_FORBIDDEN: 禁止访问 IPv4 兼容地址 (${rawIp})`,
    );
  }

  // 第二层：非公网单播默认全阻断
  if (procRange !== 'unicast') {
    if (procRange === 'loopback' && allowLoopback) {
      return {
        address: processed.toString(),
        family: processed.kind() === 'ipv4' ? 4 : 6,
      };
    }
    throw guardError(
      'PLUGIN_FETCH_TARGET_FORBIDDEN',
      `PLUGIN_FETCH_TARGET_FORBIDDEN: 禁止访问非公网地址 (${rawIp}, ${procRange})`,
    );
  }

  return {
    address: processed.toString(),
    family: processed.kind() === 'ipv4' ? 4 : 6,
  };
}

/**
 * 校验目标 URL 协议、代理管理域硬黑名单与字面量 IP/localhost；返回规范化 `URL`。
 */
export function validateFetchUrl(
  rawUrl: string,
  options: { allowLoopbackPortsForTests?: ReadonlyArray<number> } = {},
): URL {
  let parsed: URL;
  try {
    parsed = new URL(String(rawUrl ?? '').trim());
  } catch {
    throw guardError('PLUGIN_BAD_REQUEST', `非法 URL: ${String(rawUrl ?? '')}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw guardError(
      'PLUGIN_FETCH_TARGET_FORBIDDEN',
      `PLUGIN_FETCH_TARGET_FORBIDDEN: 仅允许 http/https 协议 (${parsed.protocol})`,
    );
  }
  if (parsed.username || parsed.password) {
    throw guardError('PLUGIN_FETCH_TARGET_FORBIDDEN', 'PLUGIN_FETCH_TARGET_FORBIDDEN: 禁止在 URL 中嵌入凭据');
  }
  const hostname = stripTrailingDots(stripBrackets(parsed.hostname));
  if (!hostname) {
    throw guardError('PLUGIN_BAD_REQUEST', 'URL 缺少主机名');
  }
  // H5：全路径代理管理域硬黑名单（无论直连或走环境代理均硬拒）
  if (isForbiddenProxyAdminHost(hostname)) {
    throw guardError(
      'PLUGIN_FETCH_TARGET_FORBIDDEN',
      `PLUGIN_FETCH_TARGET_FORBIDDEN: 禁止插件访问代理管理域 (${hostname})`,
    );
  }
  if (FORBIDDEN_HOSTNAMES.some((item) => isSubdomainOrExact(hostname, item))) {
    throw guardError(
      'PLUGIN_FETCH_TARGET_FORBIDDEN',
      `PLUGIN_FETCH_TARGET_FORBIDDEN: 禁止访问云元数据域名 (${hostname})`,
    );
  }
  const port = effectivePort(parsed);
  if (hostname === 'localhost' || hostname.endsWith('.localhost')) {
    if (!isPortAllowedForLoopbackTests(port, options.allowLoopbackPortsForTests)) {
      throw guardError(
        'PLUGIN_FETCH_TARGET_FORBIDDEN',
        `PLUGIN_FETCH_TARGET_FORBIDDEN: 禁止访问本地回环 (${hostname})`,
      );
    }
    return parsed;
  }
  // 字面量 IP 直接执行双层阻断（WHATWG URL 已将 0xa9fea9fe / 八进制 IPv4 规范化）
  const literal = tryParseIp(hostname);
  if (literal) {
    assertAllowedIp(hostname, port, options);
  }
  return parsed;
}

export function isLoopbackOrUnspecifiedIp(rawIp: string): boolean {
  const ip = tryParseIp(rawIp);
  if (!ip) return false;
  const processed = unwrapMappedIp(ip);
  const range = processed.range();
  const isCompat = matchCidrSafe(ip, IPV4_COMPAT_CIDR);
  const isTranslated = matchCidrSafe(ip, IPV4_TRANSLATED_CIDR);
  return range === 'loopback' || range === 'unspecified' || isCompat || isTranslated;
}

function inspectSingleProxySegment(segment: string): ProxyRuleEntry | null {
  let trimmed = segment.trim();
  if (!trimmed) return null;
  // 剥离 Chromium ProxyRules 协议段前缀（如 http=127.0.0.1:8899;https=proxy.example.com:8080）
  const eqMatch = /^(?:https?|socks[45]?)\s*=\s*(.+)$/i.exec(trimmed);
  if (eqMatch) trimmed = eqMatch[1]!.trim();
  if (/^direct:\/\//i.test(trimmed)) return null;
  const normalized = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    // Fail-Closed：任一分片解析失败一律按回环风险拦截
    return { host: trimmed, port: 0, isLoopback: true, isIpLiteral: false };
  }
  const host = stripTrailingDots(stripBrackets(parsed.hostname));
  if (!host) {
    return { host: trimmed, port: 0, isLoopback: true, isIpLiteral: false };
  }
  const port = effectivePort(parsed);
  if (host === 'localhost' || host.endsWith('.localhost')) {
    return { host, port, isLoopback: true, isIpLiteral: false };
  }
  const ip = tryParseIp(host);
  if (ip) {
    return {
      host,
      port,
      isLoopback: isLoopbackOrUnspecifiedIp(host),
      isIpLiteral: true,
    };
  }
  return { host, port, isLoopback: false, isIpLiteral: false };
}

/**
 * 判断环境代理规则（支持 Chromium 多段 `;` / `,` `ProxyRules`）是否指向本地回环（H5）：
 * 任一分片解析失败一律 Fail-Closed 视为回环（`isLoopback: true`）。
 */
export function inspectProxyUrl(rawProxy: string): ProxyInfo {
  const segments = String(rawProxy ?? '')
    .split(/[;,]/)
    .map((item) => item.trim())
    .filter(Boolean);
  if (segments.length === 0) {
    return { isLoopback: true, host: String(rawProxy ?? '').trim(), port: 0, entries: [] };
  }
  const entries: ProxyRuleEntry[] = [];
  for (const segment of segments) {
    const entry = inspectSingleProxySegment(segment);
    if (entry) entries.push(entry);
  }
  if (entries.length === 0) {
    // 纯 direct:// 等规则，无代理出口主机
    return { isLoopback: false, host: '', port: 0, entries: [] };
  }
  const firstHit = entries.find((item) => item.isLoopback) ?? entries[0]!;
  return {
    isLoopback: entries.some((item) => item.isLoopback),
    host: firstHit.host,
    port: firstHit.port,
    entries,
  };
}

export function sanitizeRequestHeaders(rawHeaders: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!rawHeaders || typeof rawHeaders !== 'object') return out;
  for (const [k, v] of Object.entries(rawHeaders as Record<string, unknown>)) {
    const lower = k.toLowerCase().trim();
    if (!lower || STRIPPED_REQUEST_HEADERS.has(lower)) continue;
    if (v === undefined || v === null) continue;
    out[lower] = String(v);
  }
  return out;
}

export function sanitizeResponseHeaders(
  rawHeaders: Headers | Record<string, string | string[] | undefined>,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (typeof (rawHeaders as Headers).forEach === 'function') {
    (rawHeaders as Headers).forEach((value, key) => {
      const lower = key.toLowerCase();
      if (STRIPPED_RESPONSE_HEADERS.has(lower)) return;
      out[lower] = value;
    });
    return out;
  }
  for (const [k, v] of Object.entries(rawHeaders as Record<string, string | string[] | undefined>)) {
    const lower = k.toLowerCase();
    if (STRIPPED_RESPONSE_HEADERS.has(lower) || v === undefined) continue;
    out[lower] = Array.isArray(v) ? v.join(', ') : String(v);
  }
  return out;
}

function stripHeadersForCrossOrigin(headers: Record<string, string>): Record<string, string> {
  const next: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (STRIPPED_CROSS_ORIGIN_HEADERS.has(k.toLowerCase())) continue;
    next[k] = v;
  }
  return next;
}

function stripBodyHeaders(headers: Record<string, string>): Record<string, string> {
  const next: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (STRIPPED_BODY_HEADERS.has(k.toLowerCase())) continue;
    next[k] = v;
  }
  return next;
}

export async function defaultDnsLookup(hostname: string): Promise<DnsLookupEntry[]> {
  const results = await nodeDnsLookup(hostname, { all: true, verbatim: true });
  return results.map((entry) => ({ address: entry.address, family: entry.family }));
}

/**
 * 解析并校验目标主机名的全部 DNS 返回 IP，返回首条已固定的连接地址（防 DNS Rebinding）。
 */
export async function resolveAndPinHost(
  parsed: URL,
  options: NetGuardOptions = {},
): Promise<{ address: string; family: 4 | 6 }> {
  const hostname = stripTrailingDots(stripBrackets(parsed.hostname));
  const port = effectivePort(parsed);
  const literal = tryParseIp(hostname);
  if (literal) {
    return assertAllowedIp(hostname, port, options);
  }
  const lookupFn = options.dnsLookup ?? defaultDnsLookup;
  const entries = await lookupFn(hostname);
  if (!Array.isArray(entries) || entries.length === 0) {
    throw guardError('PLUGIN_FETCH_DNS_FAILED', `无法解析目标域名: ${hostname}`);
  }
  let pinned: { address: string; family: 4 | 6 } | undefined;
  for (const entry of entries) {
    const validated = assertAllowedIp(entry.address, port, options);
    if (!pinned) pinned = validated;
  }
  return pinned!;
}

/**
 * 统一 WHATWG `ReadableStream` 解压流字节上限熔断（默认 `2 MiB`）。
 */
export async function readStreamWithByteCap(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number = PLUGIN_FETCH_MAX_BODY_BYTES,
  signal?: AbortSignal,
  onAbort?: () => void,
): Promise<Buffer> {
  if (!body) return Buffer.alloc(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  const handleAbort = () => {
    onAbort?.();
    void reader.cancel().catch((error) => {
      ignoreExpectedCleanupError(error, 'stream-aborted', { context: 'net-guard.reader.cancel' });
    });
  };
  if (signal?.aborted) {
    handleAbort();
    throw guardError('PLUGIN_CALL_CANCELLED', 'PLUGIN_CALL_CANCELLED: fetch 已被取消');
  }
  signal?.addEventListener('abort', handleAbort, { once: true });

  try {
    while (true) {
      if (signal?.aborted) {
        onAbort?.();
        await reader.cancel().catch((error) => {
          ignoreExpectedCleanupError(error, 'stream-aborted', { context: 'net-guard.reader.cancel' });
        });
        throw guardError('PLUGIN_CALL_CANCELLED', 'PLUGIN_CALL_CANCELLED: fetch 已被取消');
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        onAbort?.();
        await reader.cancel().catch((error) => {
          ignoreExpectedCleanupError(error, 'stream-aborted', { context: 'net-guard.reader.cancel' });
        });
        throw guardError(
          'PLUGIN_FETCH_BODY_TOO_LARGE',
          `PLUGIN_FETCH_BODY_TOO_LARGE: 响应体解压后超过 ${maxBytes} 字节上限`,
        );
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks, total);
  } finally {
    signal?.removeEventListener('abort', handleAbort);
    reader.releaseLock();
  }
}

/**
 * 使用 `undici` v7 `Agent` 执行单跳 DNS Pinning 请求（零 `maxRedirections` 参数，支持注入单环境 `ca`）。
 */
export async function sendPinnedUndiciRequest(
  req: RawTransportRequest,
  parsedUrl: URL,
  options: NetGuardOptions & { ca?: string[] } = {},
): Promise<{ response: RawTransportResponse; cleanup: () => Promise<void> }> {
  const pinned = await resolveAndPinHost(parsedUrl, options);
  const agent = new Agent({
    connect: {
      lookup: (_hostname, lookupOpts, callback) => {
        if (lookupOpts && typeof lookupOpts === 'object' && 'all' in lookupOpts && lookupOpts.all) {
          callback(null, [{ address: pinned.address, family: pinned.family }]);
          return;
        }
        callback(null, pinned.address, pinned.family);
      },
      timeout: PLUGIN_FETCH_CONNECT_TIMEOUT_MS,
      ...(options.ca && options.ca.length > 0 ? { ca: options.ca } : {}),
    },
    headersTimeout: PLUGIN_FETCH_HEADERS_TIMEOUT_MS,
    bodyTimeout: PLUGIN_FETCH_BODY_TIMEOUT_MS,
  });

  const controller = new AbortController();
  const forwardAbort = () => controller.abort(req.signal.reason);
  if (req.signal.aborted) {
    controller.abort(req.signal.reason);
  } else {
    req.signal.addEventListener('abort', forwardAbort, { once: true });
  }

  let closed = false;
  const cleanup = async (): Promise<void> => {
    req.signal.removeEventListener('abort', forwardAbort);
    if (closed) return;
    closed = true;
    await agent.close().catch((error) => {
      ignoreExpectedCleanupError(error, 'already-closed', { context: 'net-guard.agent.close' });
    });
  };

  try {
    const resp = await undiciFetch(parsedUrl.href, {
      method: req.method,
      headers: req.headers,
      ...(req.body !== undefined && req.method !== 'GET' && req.method !== 'HEAD' ? { body: req.body } : {}),
      redirect: 'manual',
      dispatcher: agent,
      signal: controller.signal,
    });
    return {
      response: {
        status: resp.status,
        statusText: resp.statusText,
        url: resp.url || parsedUrl.href,
        headers: sanitizeResponseHeaders(resp.headers as unknown as Headers),
        body: (resp.body as ReadableStream<Uint8Array> | null) ?? null,
        cancel: () => controller.abort(),
      },
      cleanup,
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

/**
 * 统一受控 fetch 循环（直连 `undici` 与代理 `Session` 共用）：
 * - 每跳重跑 `validateFetchUrl`；
 * - 最多 5 跳重定向；
 * - 跨源跳转强制剥离 `authorization / proxy-authorization / cookie`；
 * - `303` 或 `301/302 + POST` 转为 `GET` 并清空 `body` 与 `content-*` 头；
 * - 解压流实时 `2 MiB` 字节熔断。
 */
export async function executeGuardedFetch(
  rawUrl: string,
  init: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
  },
  sendOneHop: (
    req: RawTransportRequest,
    parsedUrl: URL,
  ) => Promise<{ response: RawTransportResponse; cleanup?: () => Promise<void> }>,
  options: NetGuardOptions = {},
): Promise<NormalizedFetchResult> {
  const timeoutMs =
    typeof init.timeoutMs === 'number' && Number.isFinite(init.timeoutMs) && init.timeoutMs > 0
      ? Math.min(init.timeoutMs, 60_000)
      : PLUGIN_FETCH_DEFAULT_TIMEOUT_MS;

  const deadlineController = new AbortController();
  const timer = setTimeout(() => {
    deadlineController.abort(guardError('PLUGIN_FETCH_TIMEOUT', `请求超过 ${timeoutMs}ms 未完成`));
  }, timeoutMs);
  timer.unref?.();

  const onExternalAbort = () => {
    deadlineController.abort(init.signal?.reason ?? guardError('PLUGIN_CALL_CANCELLED', '调用已取消'));
  };
  if (init.signal?.aborted) onExternalAbort();
  else init.signal?.addEventListener('abort', onExternalAbort, { once: true });

  let currentUrl = validateFetchUrl(rawUrl, options);
  let method = (init.method ?? 'GET').toUpperCase();
  let headers = sanitizeRequestHeaders(init.headers);
  let body = method === 'GET' || method === 'HEAD' ? undefined : init.body;

  try {
    for (let hop = 0; hop <= PLUGIN_FETCH_MAX_REDIRECTS; hop += 1) {
      if (deadlineController.signal.aborted) {
        throw deadlineController.signal.reason instanceof Error
          ? deadlineController.signal.reason
          : guardError('PLUGIN_CALL_CANCELLED', '请求已取消');
      }

      const { response, cleanup } = await sendOneHop(
        { url: currentUrl.href, method, headers, body, signal: deadlineController.signal },
        currentUrl,
      );

      try {
        const location = response.headers.location;
        if (isRedirectStatus(response.status) && location) {
          response.cancel?.();
          if (hop >= PLUGIN_FETCH_MAX_REDIRECTS) {
            throw guardError('PLUGIN_FETCH_TOO_MANY_REDIRECTS', `重定向次数超过上限 (${PLUGIN_FETCH_MAX_REDIRECTS})`);
          }
          let resolvedRedirect: URL;
          try {
            resolvedRedirect = new URL(location, currentUrl);
          } catch {
            throw guardError('PLUGIN_BAD_REQUEST', `非法重定向 Location: ${location}`);
          }
          const nextUrl = validateFetchUrl(resolvedRedirect.href, options);
          if (nextUrl.origin !== currentUrl.origin) {
            headers = stripHeadersForCrossOrigin(headers);
          }
          if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === 'POST')) {
            method = 'GET';
            body = undefined;
            headers = stripBodyHeaders(headers);
          }
          currentUrl = nextUrl;
          continue;
        }

        const buf = await readStreamWithByteCap(
          response.body,
          PLUGIN_FETCH_MAX_BODY_BYTES,
          deadlineController.signal,
          response.cancel,
        );
        return {
          ok: response.status >= 200 && response.status < 300,
          status: response.status,
          statusText: response.statusText,
          url: response.url || currentUrl.href,
          headers: sanitizeResponseHeaders(response.headers),
          body: buf.toString('utf8'),
          byteLength: buf.byteLength,
        };
      } finally {
        if (cleanup) await cleanup().catch(() => undefined);
      }
    }
    throw guardError('PLUGIN_FETCH_TOO_MANY_REDIRECTS', `重定向次数超过上限 (${PLUGIN_FETCH_MAX_REDIRECTS})`);
  } finally {
    clearTimeout(timer);
    init.signal?.removeEventListener('abort', onExternalAbort);
  }
}
