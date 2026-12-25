/**
 * 插件网络域 host API（PB2：`browser.network` + 受控 `net.fetch`）。
 *
 * 路由规则（H5 / M6 / M7）：
 * - 全路径（含代理模式）硬拒 Whistle / wproxy / rootca.pro 管理域名与云 IMDS；
 * - 未传 `environmentId`，或目标环境无 `proxy`（含仅配 `trustedCa` 的环境）：
 *   一律走主进程 `undici` v7 `Agent` 直连（注入 `[...tls.rootCertificates, envCaPem]`），100% 保留 DNS IP Pinning；
 * - 目标环境配置了非空 `proxy`：若代理指向回环地址，强制校验 `env.proxyOwnerPlugin === pluginId`
 *   （或纯代码级 `allowLoopbackPortsForTests` 白名单端口），否则抛 `PLUGIN_FETCH_PROXY_FORBIDDEN`；
 *   通过后走隔离 `Session` 受控 `net.request` 通道（`credentials: 'omit'`、`useSessionCookies: false`、
 *   `redirect: 'manual'`、`bypassCustomProtocolHandlers: true`），每跳重跑 `net-guard` 与 `2 MiB` 解压熔断。
 */
import { readFileSync } from 'node:fs';
import tls from 'node:tls';
import { redactProxyUrl } from '../../../shared/redact.ts';
import { currentSignal } from '../call-context.ts';
import {
  defaultDnsLookup,
  executeGuardedFetch,
  inspectProxyUrl,
  isLoopbackOrUnspecifiedIp,
  sanitizeResponseHeaders,
  sendPinnedUndiciRequest,
  validateFetchUrl,
  type RawTransportRequest,
  type RawTransportResponse,
} from '../net-guard.ts';
import type { CapabilitySpec } from './types.ts';

function optEnvId(raw: unknown): string {
  if (!raw || typeof raw !== 'object') return '';
  const id = (raw as { environmentId?: unknown }).environmentId;
  return typeof id === 'string' && id.trim() ? id.trim() : '';
}

function readCaPemIfConfigured(caPath: string | undefined): string[] | undefined {
  if (!caPath || !caPath.trim()) return undefined;
  try {
    const pem = readFileSync(caPath.trim(), 'utf8');
    if (!pem.includes('BEGIN CERTIFICATE')) {
      throw Object.assign(new Error(`环境 trustedCa 不是有效 PEM 证书: ${caPath}`), {
        code: 'PLUGIN_FETCH_CA_INVALID',
      });
    }
    return [...tls.rootCertificates, pem];
  } catch (error) {
    if ((error as { code?: string })?.code === 'PLUGIN_FETCH_CA_INVALID') throw error;
    throw Object.assign(new Error(`无法读取环境 trustedCa: ${caPath}`), { code: 'PLUGIN_FETCH_CA_INVALID' });
  }
}

export const netCapabilities: Record<string, CapabilitySpec> = {
  'browser.network': {
    permission: 'network.observe',
    handler: (ctx, options) => ctx.deps.manager.networkEntries(optEnvId(options) || ctx.env()),
  },
  'net.fetch': {
    permission: 'network.fetch',
    validate: ({ text }, [url, init]) => {
      if (!text(url)) {
        throw Object.assign(new Error('net.fetch 需要 url'), { code: 'PLUGIN_BAD_REQUEST' });
      }
      if (init !== undefined && init !== null && typeof init !== 'object') {
        throw Object.assign(new Error('net.fetch 的 init 必须是对象'), { code: 'PLUGIN_BAD_REQUEST' });
      }
    },
    handler: async (ctx, rawUrl, rawInit) => {
      const url = ctx.text(rawUrl);
      const init = (rawInit ?? {}) as {
        method?: unknown;
        headers?: unknown;
        body?: unknown;
        timeoutMs?: unknown;
        environmentId?: unknown;
      };
      let envId = '';
      if (init.environmentId !== undefined && init.environmentId !== null) {
        if (typeof init.environmentId !== 'string' || !init.environmentId.trim()) {
          throw Object.assign(new Error('net.fetch 的 environmentId 必须是非空字符串'), { code: 'PLUGIN_BAD_REQUEST' });
        }
        envId = init.environmentId.trim();
      }
      const method = typeof init.method === 'string' && init.method.trim() ? init.method.trim().toUpperCase() : 'GET';
      let headers: Record<string, string> | undefined;
      if (init.headers !== undefined && init.headers !== null) {
        if (init.headers instanceof Headers) {
          headers = {};
          init.headers.forEach((value, key) => {
            headers![key] = value;
          });
        } else if (typeof init.headers === 'object' && !Array.isArray(init.headers)) {
          headers = init.headers as Record<string, string>;
        } else {
          throw Object.assign(new Error('net.fetch 的 headers 必须是对象或 Headers 实例'), {
            code: 'PLUGIN_BAD_REQUEST',
          });
        }
      }
      let body: string | undefined;
      if (init.body !== undefined && init.body !== null) {
        if (typeof init.body !== 'string') {
          throw Object.assign(new Error('net.fetch 的 body 目前仅支持字符串'), { code: 'PLUGIN_BAD_REQUEST' });
        }
        body = init.body;
      }
      const timeoutMs =
        typeof init.timeoutMs === 'number' && Number.isFinite(init.timeoutMs) ? init.timeoutMs : undefined;
      const guardOpts = ctx.deps.netGuard ?? {};
      const signal = currentSignal();
      // 先执行 URL 协议与 Whistle/IMDS 黑名单硬阻断，再检查代理归属
      validateFetchUrl(url, guardOpts);

      let envProxy: string | undefined;
      let envCa: string[] | undefined;
      if (envId) {
        // 传 init.environmentId 额外要求 'environment.read'
        ctx.deps.require('environment.read');
        const env = ctx.deps.manager.get?.(envId);
        if (!env) {
          throw Object.assign(new Error(`ENV_NOT_FOUND: 找不到环境 ${envId}`), { code: 'ENV_NOT_FOUND' });
        }
        const trimmedProxy = typeof env.proxy === 'string' ? env.proxy.trim() : '';
        if (trimmedProxy) {
          const proxyInfo = inspectProxyUrl(trimmedProxy);
          const managerWithOwner = ctx.deps.manager as typeof ctx.deps.manager & {
            proxyOwnerOf?: (id: string) => string | undefined;
          };
          const ownerPlugin =
            typeof managerWithOwner.proxyOwnerOf === 'function'
              ? managerWithOwner.proxyOwnerOf(envId)
              : (env as { proxyOwnerPlugin?: string }).proxyOwnerPlugin;
          if (ownerPlugin !== ctx.deps.pluginId) {
            const allowPort = (port: number) =>
              Boolean(port > 0 && guardOpts.allowLoopbackPortsForTests?.includes(port));
            // ① 字面量 / localhost / 解析失败分片（Fail-Closed）直接拦
            if (proxyInfo.entries.some((entry) => entry.isLoopback && !allowPort(entry.port))) {
              throw Object.assign(
                new Error(
                  `PLUGIN_FETCH_PROXY_FORBIDDEN: 禁止插件 ${ctx.deps.pluginId} 借用非本插件归属的回环代理 (${redactProxyUrl(trimmedProxy) || 'redacted'})`,
                ),
                { code: 'PLUGIN_FETCH_PROXY_FORBIDDEN' },
              );
            }
            // ② 非字面量 IP 的代理域名执行 DNS 复验（防 localtest.me 等回环域名绕过）
            const lookupFn = guardOpts.dnsLookup ?? defaultDnsLookup;
            for (const entry of proxyInfo.entries) {
              if (entry.isIpLiteral || !entry.host || allowPort(entry.port)) continue;
              let resolvedIps: Array<{ address: string; family: number }>;
              try {
                resolvedIps = await lookupFn(entry.host);
              } catch {
                // 解析失败保持保守：Fail-Closed 拒绝跨插件代理借用
                throw Object.assign(
                  new Error(`PLUGIN_FETCH_PROXY_FORBIDDEN: 无法验证代理主机 ${entry.host} 是否指向回环地址`),
                  { code: 'PLUGIN_FETCH_PROXY_FORBIDDEN' },
                );
              }
              if (resolvedIps.some((ip) => isLoopbackOrUnspecifiedIp(ip.address))) {
                throw Object.assign(
                  new Error(
                    `PLUGIN_FETCH_PROXY_FORBIDDEN: 代理域名 ${entry.host} 解析到回环/未指定地址，禁止非归属插件借用`,
                  ),
                  { code: 'PLUGIN_FETCH_PROXY_FORBIDDEN' },
                );
              }
            }
          }
          envProxy = trimmedProxy;
        } else if (env.trustedCa) {
          // 仅配 trustedCa 未配 proxy 的环境：走 undici 直连并注入 CA，100% 保留 DNS IP Pinning（H5）
          envCa = readCaPemIfConfigured(env.trustedCa);
        }
      }

      const sendOneHop = async (
        req: RawTransportRequest,
        parsedUrl: URL,
      ): Promise<{ response: RawTransportResponse; cleanup?: () => Promise<void> }> => {
        if (envProxy && envId) {
          if (ctx.deps.proxyFetch) {
            return ctx.deps.proxyFetch(envId, req);
          }
          const managerWithProxyFetch = ctx.deps.manager as typeof ctx.deps.manager & {
            pluginFetchInProxySession?: (
              id: string,
              request: RawTransportRequest,
            ) => Promise<{ response: RawTransportResponse; cleanup?: () => Promise<void> }>;
          };
          if (typeof managerWithProxyFetch.pluginFetchInProxySession !== 'function') {
            throw Object.assign(new Error('PLUGIN_FETCH_PROXY_UNAVAILABLE: 当前运行时不支持代理会话 fetch'), {
              code: 'PLUGIN_FETCH_PROXY_UNAVAILABLE',
            });
          }
          const hop = await managerWithProxyFetch.pluginFetchInProxySession(envId, req);
          return {
            response: {
              ...hop.response,
              headers: sanitizeResponseHeaders(hop.response.headers),
            },
            cleanup: hop.cleanup,
          };
        }
        return sendPinnedUndiciRequest(req, parsedUrl, {
          ...guardOpts,
          ...(envCa ? { ca: envCa } : {}),
        });
      };

      return executeGuardedFetch(url, { method, headers, body, timeoutMs, signal }, sendOneHop, guardOpts);
    },
  },
};
