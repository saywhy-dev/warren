/**
 * Electron 主进程绑定目标 `Session` 的请求转发适配器（薄壳绑定 `electron.net.request`）。
 */
import electron, { type Session } from 'electron';
import {
  executeNetRequestStreamWith,
  fetchRequestInSessionWith,
  parseProxyCredentials,
  type NetClientRequestLike,
  type NetRequestFactory,
  type NetRequestStreamOptions,
  type NetRequestStreamResult,
  type ProxyCredentials,
} from './session-net-fetch-core.ts';

export { parseProxyCredentials, type ProxyCredentials };

const electronNetRequestFactory: NetRequestFactory = (options) => {
  const raw: unknown = electron;
  const el = typeof raw === 'object' && raw !== null ? (raw as typeof import('electron')) : undefined;
  if (!el) throw new Error('electron.net unavailable outside Electron runtime');
  return el.net.request(
    options as Electron.ClientRequestConstructorOptions & {
      credentials?: string;
      cache?: string;
      bypassCustomProtocolHandlers?: boolean;
    },
  ) as unknown as NetClientRequestLike;
};

/** 严格绑定指定 `Session` 发起请求，杜绝全局 `net.fetch` 漂移至 `defaultSession`。 */
export function fetchRequestInSession(
  ses: Session,
  request: Request,
  resolveProxyCreds?: () => ProxyCredentials | undefined,
): Promise<Response> {
  return fetchRequestInSessionWith(electronNetRequestFactory, ses, request, resolveProxyCreds);
}

/** 绑定指定 `Session` 的底层 `net.request` 流式转发（供 `pluginFetchInProxySession` 共用核心）。 */
export function executeNetRequestStream(options: NetRequestStreamOptions): Promise<NetRequestStreamResult> {
  return executeNetRequestStreamWith(electronNetRequestFactory, options);
}
