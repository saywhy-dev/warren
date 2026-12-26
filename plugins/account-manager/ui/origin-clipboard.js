/**
 * 完整 Origin 解析、跨源/降级/sandbox 风险分类、domainRestriction 三态元数据与
 * 持久 30s 敏感剪贴板自动清零控制器。
 * 无构建纯浏览器 ESM：严禁 JSX、TS 语法、CSS import 或裸 npm 包。
 */

const DEFAULT_SENSITIVE_CLEAR_MS = 30_000;
const CLIPBOARD_GUARD_KEY = '__warrenAccountClipboardGuard';

function stripSingleTrailingDotUi(host) {
  if (!host || host.includes('..')) return '';
  return host.endsWith('.') ? host.slice(0, -1) : host;
}

/** 返回完整规范化 `scheme://host[:port]`（例如 `http://demo.test`、`http://127.0.0.1:18902`），失败返回空串。 */
export function originOf(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (!trimmed || !/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return '';
  if (!URL.canParse(trimmed)) return '';
  const parsed = new URL(trimmed);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
  if (!parsed.origin || parsed.origin === 'null') return '';
  const normHost = stripSingleTrailingDotUi(parsed.hostname.toLowerCase());
  if (!normHost) return '';
  return `${parsed.protocol.toLowerCase()}//${normHost}${parsed.port ? `:${parsed.port}` : ''}`;
}

export function isPlainHttpOrigin(rawUrl) {
  return originOf(rawUrl).startsWith('http://');
}

export function domainRestrictionMeta(accountOrStatus) {
  const status =
    typeof accountOrStatus === 'string'
      ? accountOrStatus
      : accountOrStatus && typeof accountOrStatus.domainRestriction === 'string'
        ? accountOrStatus.domainRestriction
        : 'unrestricted';
  if (status === 'restricted') {
    return {
      status: 'restricted',
      label: '已绑定域名',
      cls: 'border-success/25 bg-success-soft text-success-text',
    };
  }
  if (status === 'invalid') {
    return {
      status: 'invalid',
      label: '域名配置异常',
      cls: 'border-danger-border/40 bg-danger-soft text-danger-text',
    };
  }
  return {
    status: 'unrestricted',
    label: '未限域·需审批',
    cls: 'border-warning/30 bg-warning-soft text-warning-text',
  };
}

function extractOriginsFromMessage(msg) {
  const frameMatch = /顶层\s*(https?:\/\/[^\s，,）)]+).*?子帧\s*(https?:\/\/[^\s，,）)]+)/i.exec(msg);
  if (frameMatch) {
    return {
      topOrigin: originOf(frameMatch[1]) || frameMatch[1],
      frameOrigin: originOf(frameMatch[2]) || frameMatch[2],
    };
  }
  return { topOrigin: '', frameOrigin: '' };
}

export function classifyCrossOriginError(err) {
  const code = String((err && err.code) || '').toUpperCase();
  const msg = String((err && err.message) || err || '');
  if (code === 'ACCOUNT_INVALID_DOMAIN') {
    return { kind: 'invalid', canOverride: false, topOrigin: '', frameOrigin: '', message: msg };
  }
  if (code === 'SANDBOX_FRAME_DENIED' || /sandbox\s*iframe|sandboxed/i.test(msg)) {
    return { kind: 'sandbox', canOverride: false, topOrigin: '', frameOrigin: '', message: msg };
  }
  if (/跨源子帧|cross-origin\s*frame/i.test(msg)) {
    const extracted = extractOriginsFromMessage(msg);
    return {
      kind: 'frame',
      canOverride: true,
      topOrigin: extracted.topOrigin,
      frameOrigin: (err && err.frameOrigin) || extracted.frameOrigin,
      message: msg,
    };
  }
  if (/协议降级|降级填入\s*http|http\s*downgrade/i.test(msg)) {
    return { kind: 'downgrade', canOverride: true, topOrigin: '', frameOrigin: '', message: msg };
  }
  if (
    code.includes('DOMAIN') ||
    code.includes('ORIGIN') ||
    code.includes('HOST') ||
    code === 'PATH_DENIED' ||
    /跨站|白名单|allowedDomains|域名不匹配|domain/i.test(msg)
  ) {
    return { kind: 'page', canOverride: true, topOrigin: '', frameOrigin: '', message: msg };
  }
  return null;
}

export function isCrossOriginError(err) {
  return Boolean(classifyCrossOriginError(err)?.canOverride);
}

function getClipboardGuardSingleton() {
  const root = /** @type {Record<string, unknown>} */ (globalThis);
  if (!root[CLIPBOARD_GUARD_KEY]) {
    root[CLIPBOARD_GUARD_KEY] = {
      timerId: null,
      lastSensitiveText: null,
      clearAfterMs: DEFAULT_SENSITIVE_CLEAR_MS,
      token: 0,
    };
  }
  return /** @type {{ timerId: ReturnType<typeof setTimeout> | null, lastSensitiveText: string | null, clearAfterMs: number, token: number }} */ (
    root[CLIPBOARD_GUARD_KEY]
  );
}

export function cancelSensitiveClipboardClear() {
  const guard = getClipboardGuardSingleton();
  if (guard.timerId !== null) {
    clearTimeout(guard.timerId);
    guard.timerId = null;
  }
  guard.lastSensitiveText = null;
}

/**
 * 调度持久敏感剪贴板清零（挂于 globalThis 单例，不随 Popover/组件卸载取消）。
 * 到期时先回读剪贴板，仅当当前文本仍严格等于原复制内容时才清空，绝不误清用户新复制内容。
 */
export function scheduleSensitiveClipboardClear(text, options = {}) {
  const guard = getClipboardGuardSingleton();
  if (guard.timerId !== null) {
    clearTimeout(guard.timerId);
    guard.timerId = null;
  }
  const clearAfterMs =
    Number.isFinite(options.clearAfterMs) && options.clearAfterMs > 0
      ? Number(options.clearAfterMs)
      : DEFAULT_SENSITIVE_CLEAR_MS;
  const clipboard =
    options.clipboard ||
    (typeof navigator !== 'undefined' && 'clipboard' in navigator
      ? /** @type {{ clipboard?: { readText?: () => Promise<string>, writeText?: (text: string) => Promise<void> } }} */ (
          navigator
        ).clipboard
      : null);
  const myToken = guard.token + 1;
  guard.token = myToken;
  guard.lastSensitiveText = text;
  guard.clearAfterMs = clearAfterMs;

  guard.timerId = setTimeout(async () => {
    if (guard.token !== myToken) return;
    guard.timerId = null;
    const snapshot = guard.lastSensitiveText;
    guard.lastSensitiveText = null;
    if (!clipboard || typeof clipboard.readText !== 'function' || typeof clipboard.writeText !== 'function') {
      return;
    }
    try {
      const current = await clipboard.readText();
      if (guard.token === myToken && current === snapshot) {
        await clipboard.writeText('');
      }
    } catch (err) {
      console.warn('[account-manager] sensitive clipboard clear skipped', err);
    }
  }, clearAfterMs);
}

export function createCopyTextHelper(shell) {
  return async function copyText(text, label, options = {}) {
    if (!text) return false;
    const clipboard =
      options.clipboard ||
      (typeof navigator !== 'undefined' && 'clipboard' in navigator
        ? /** @type {{ clipboard?: { readText?: () => Promise<string>, writeText?: (text: string) => Promise<void> } }} */ (
            navigator
          ).clipboard
        : null);
    if (!clipboard || typeof clipboard.writeText !== 'function') {
      shell?.notify?.('error', `复制${label}失败`, '当前环境不支持剪贴板接口');
      return false;
    }
    try {
      await clipboard.writeText(text);
      if (options.sensitive === true) {
        scheduleSensitiveClipboardClear(text, {
          clearAfterMs: options.clearAfterMs,
          clipboard,
        });
        const sec =
          Math.round(
            ((Number.isFinite(options.clearAfterMs) && options.clearAfterMs > 0
              ? Number(options.clearAfterMs)
              : DEFAULT_SENSITIVE_CLEAR_MS) /
              1000) *
              10,
          ) / 10;
        shell?.notify?.('success', `已复制${label}`, `${sec}s 后自动清空（未覆盖时）`);
      } else {
        cancelSensitiveClipboardClear();
        shell?.notify?.('success', `已复制${label}`);
      }
      return true;
    } catch (err) {
      shell?.notify?.('error', `复制${label}失败`, String((err && err.message) || err));
      return false;
    }
  };
}
