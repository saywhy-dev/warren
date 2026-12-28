/**
 * 账号管理插件安全脱敏投影层。
 *
 * 统一执行 F21 披露边界：
 * - 所有入口只认主进程注入的 `ctx.caller`（`trustedCallerOf(ctx)`），严禁采信请求体字段；
 * - 对外账号对象永远不包含 password / totpSecret / extraFields 明文；
 * - `caller !== 'ui'`（agent / CLI / 缺省）时省略明文 `username`，仅返回 `usernameHint`；
 * - 显式输出 `domainRestriction` 与规范化 `allowedDomains`。
 */
import { accountError, evaluateDomainRestriction } from './domain-policy.js';

export function trustedCallerOf(ctx) {
  return ctx && ctx.caller === 'ui' ? 'ui' : 'agent';
}

/** 判定宿主是否以权威方式启用 Full Access（仅认宿主注入的 ctx.accessMode，绝不认请求参数）。 */
export function isFullAccessOf(ctx) {
  return Boolean(ctx && ctx.accessMode === 'full-access');
}

export function localMaskHint(username) {
  const value = typeof username === 'string' ? username : String(username ?? '');
  if (!value) return '';
  const atIndex = value.indexOf('@');
  if (atIndex > 0) {
    return `${value.slice(0, 1)}***@${value.slice(atIndex + 1)}`;
  }
  return `${value.slice(0, 1)}***`;
}

export function resolveUsernameHint(host, username) {
  if (host && host.vault && typeof host.vault.maskHint === 'function') {
    const hint = host.vault.maskHint(username);
    if (hint && typeof hint.then === 'function') {
      throw accountError('ACCOUNT_HINT_UNAVAILABLE', 'host.vault.maskHint 没同步返回字符串（运行时可能换成了 host）');
    }
    if (typeof hint === 'string') return hint;
  }
  return localMaskHint(username);
}

/**
 * 对外账号投影（纯映射，支持无 host 单测直调 `toPublicAccount(account, caller)`）。
 * 调用方传入原始 SQLite 行解析前的 `options.domainState` 可保留损坏 JSON 的 `invalid` 诊断态。
 */
export function toPublicAccount(account, caller = 'agent', options = {}) {
  const effectiveCaller = caller === 'ui' ? 'ui' : 'agent';
  const domainState = options.domainState ?? evaluateDomainRestriction(account);
  const hint = resolveUsernameHint(options.host, account.username);
  const extraFieldKeys = Object.keys(account.extraFields || {});
  const hasTotp = Boolean(account.totpSecret && account.totpSecret.length > 0);
  const hasPassword = Boolean(account.password && account.password.length > 0);
  return {
    id: account.id,
    name: account.name,
    url: account.url,
    urls: account.urls,
    ...(effectiveCaller === 'ui' ? { username: account.username } : {}),
    usernameHint: hint,
    hasPassword,
    hasTotp,
    extraFieldKeys,
    note: account.note,
    tags: account.tags,
    displayAliases: account.displayAliases,
    appHints: account.appHints,
    manualVerificationHint: account.manualVerificationHint,
    selectors: account.selectors,
    allowedHosts: account.allowedHosts,
    allowedDomains: domainState.allowedDomains,
    domainRestriction: domainState.domainRestriction,
    envIds: account.envIds,
    matchMode: account.matchMode || 'auto',
    pinned: account.pinned,
    useCount: account.useCount,
    lastUsedAt: account.lastUsedAt,
    deletedAt: account.deletedAt,
    createdAt: account.createdAt,
    updatedAt: account.updatedAt,
  };
}
