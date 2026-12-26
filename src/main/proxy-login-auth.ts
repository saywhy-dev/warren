/**
 * 主进程 `app.on('login')` 代理认证归属隔离与 407 凭据指纹熔断器（纯 TS，零运行时 `electron` 依赖）。
 *
 * - 严格按 `webContents.session -> envIdForSession(ses)` 唯一归属查找目标环境的有效代理凭据；
 * - 无 `webContents`、已销毁、无归属环境或无匹配凭据时，一律 `event.preventDefault(); callback()` 硬拒，
 *   绝不遍历全局 `store.list()` 借用其他环境凭据；
 * - 在 TTL 窗口内对同挑战（envId + webContentsId + url + host:port）同凭据指纹重复索要 407 时立即熔断。
 */
import { createHash } from 'node:crypto';
import type { Session, WebContents } from 'electron';
import { normalizeProxyHost, resolveProxyCredentialFromUrls } from './env/session-net-fetch-core.ts';

export interface ProxyLoginAuthInfo {
  isProxy?: boolean;
  host?: string;
  port?: number;
}

export interface ProxyLoginDetails {
  url?: string;
}

export interface ProxyLoginEventLike {
  preventDefault(): void;
}

export interface ProxyLoginDeps {
  envIdForSession: (ses: Session) => string | undefined;
  effectiveProxyForEnv: (envId: string) => string | undefined;
  now?: () => number;
  windowMs?: number;
  maxRetriesPerChallenge?: number;
  maxEntries?: number;
}

interface BreakerEntry {
  credHash: string;
  attempts: number;
  updatedAt: number;
}

const DEFAULT_WINDOW_MS = 3_000;
const DEFAULT_MAX_RETRIES = 1;
const DEFAULT_MAX_ENTRIES = 256;

export function fingerprintProxyCredential(username: string, password: string): string {
  return createHash('sha256').update(`${username}\0${password}`).digest('hex');
}

export function createProxyLoginHandler(deps: ProxyLoginDeps): {
  handleLogin: (
    event: ProxyLoginEventLike,
    webContents: WebContents | undefined,
    details: ProxyLoginDetails | undefined,
    authInfo: ProxyLoginAuthInfo,
    callback: (username?: string, password?: string) => void,
  ) => void;
  clearForEnv: (envId: string) => void;
  clearAll: () => void;
} {
  const nowFn = deps.now ?? (() => Date.now());
  const windowMs = deps.windowMs ?? DEFAULT_WINDOW_MS;
  const maxRetries = deps.maxRetriesPerChallenge ?? DEFAULT_MAX_RETRIES;
  const maxEntries = deps.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const attemptsMap = new Map<string, BreakerEntry>();

  const pruneExpired = (now: number): void => {
    for (const [key, entry] of attemptsMap) {
      if (now - entry.updatedAt >= windowMs) {
        attemptsMap.delete(key);
      }
    }
    while (attemptsMap.size >= maxEntries) {
      const oldestKey = attemptsMap.keys().next().value;
      if (oldestKey === undefined) break;
      attemptsMap.delete(oldestKey);
    }
  };

  const handleLogin = (
    event: ProxyLoginEventLike,
    webContents: WebContents | undefined,
    details: ProxyLoginDetails | undefined,
    authInfo: ProxyLoginAuthInfo,
    callback: (username?: string, password?: string) => void,
  ): void => {
    if (!authInfo?.isProxy) return;
    event.preventDefault();
    if (!webContents || webContents.isDestroyed()) {
      callback();
      return;
    }
    const envId = deps.envIdForSession(webContents.session);
    if (!envId) {
      callback();
      return;
    }
    const proxyUrl = deps.effectiveProxyForEnv(envId);
    const cred = resolveProxyCredentialFromUrls([proxyUrl], authInfo.host ?? '', authInfo.port);
    if (!cred) {
      callback();
      return;
    }

    const now = nowFn();
    const credHash = fingerprintProxyCredential(cred.username, cred.password);
    const hostKey = normalizeProxyHost(authInfo.host ?? '');
    const portKey = authInfo.port ?? '';
    const challengeKey = `${envId}\0${webContents.id}\0${details?.url ?? ''}\0${hostKey}:${portKey}`;
    const existing = attemptsMap.get(challengeKey);
    const withinWindow = Boolean(existing && now - existing.updatedAt < windowMs);
    const sameCred = Boolean(withinWindow && existing && existing.credHash === credHash);
    if (sameCred && existing && existing.attempts >= maxRetries) {
      callback();
      return;
    }

    if (!existing && attemptsMap.size >= maxEntries) {
      pruneExpired(now);
    }
    attemptsMap.set(challengeKey, {
      credHash,
      attempts: sameCred && existing ? existing.attempts + 1 : 1,
      updatedAt: now,
    });
    callback(cred.username, cred.password);
  };

  const clearForEnv = (envId: string): void => {
    const prefix = `${envId}\0`;
    for (const key of attemptsMap.keys()) {
      if (key.startsWith(prefix)) {
        attemptsMap.delete(key);
      }
    }
  };

  const clearAll = (): void => {
    attemptsMap.clear();
  };

  return { handleLogin, clearForEnv, clearAll };
}
