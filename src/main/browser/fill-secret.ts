/**
 * 「把秘密填进页面字段」的共用实现。
 *
 * 值只在这一层流动：不回传、不打日志、不进事件。
 */
import type { SpaceId, TabRef, TargetInput } from '../../shared/types.ts';
import type { BrowserController } from './controller.ts';
import type { PageContext } from './ctx.ts';
import type { EnvironmentManager } from '../environments';
import {
  inspectAuthoritativeFrame,
  isNodeInSandboxedFrame,
  resolveNodeFrameId,
  sandboxDeniedError,
} from './frame-security.ts';
import { nodeIdFor, resolveTarget } from './page-helpers.ts';
import { asTargetInput } from './parse-params.ts';
import { findInvalidSecretDomain, hostAllowed, isHttpDowngrade } from './policy.ts';

export interface SecretFillContext {
  manager: EnvironmentManager;
  environmentId: string;
  space: SpaceId;
  controller: BrowserController;
  /** 目标标签；不传就是该 Space 当前激活标签 */
  tab?: TabRef;
}

export interface SecretFillOptions {
  /** 域名名单（抄 Browser Use secret_bindings）：不在名单的 origin 拒绝填充 */
  allowedDomains?: string[];
  /** 完整 Origin 白名单（`scheme://host[:port]`，严格匹配协议与端口） */
  allowedOrigins?: string[];
  /** 严格 Origin/精确主机匹配：开启时若 `allowedOrigins` 非空则绝不回退子域继承或 HTTP 降级 */
  strictOriginOnly?: boolean;
  /** 是否要求必须提供非空域名名单；由调用方按需开启 */
  requireDomains?: boolean;
  /** 期望的完整 origin（防校验后到真正输入之间跨源跳转 TOCTOU） */
  expectedOrigin?: string;
  /** 期望的页面 URL（按 origin 核验来源未发生跨源跳变） */
  expectedUrl?: string;
  /** 锁定目标帧 ID（防跨源/多 iframe 同名 label 漂移） */
  expectedFrameId?: string;
  /** 锁定目标帧权威 `securityOrigin`（审批/确认后防子帧导航 TOCTOU） */
  expectedFrameOrigin?: string;
  /** 锁定目标帧文档 `loaderId`（防审批等待期间同源/跨源子帧导航 TOCTOU） */
  expectedLoaderId?: string;
  /** 顶层跨源页面豁免（仅 UI 通道允许） */
  allowCrossOriginPage?: boolean;
  /** 向后兼容别名：等价于 `allowCrossOriginPage` */
  allowCrossOrigin?: boolean;
  /** 跨源子帧豁免（仅 UI 通道允许；永不豁免 `sandbox` iframe） */
  allowCrossOriginFrame?: boolean;
  /** 禁止 HTTPS 凭据降级填入 HTTP 明文页面 */
  blockHttpDowngrade?: boolean;
  /** 禁止向 sandbox iframe 填密（始终强制开启） */
  forbidSandboxFrame?: boolean;
  /** 标记目标为可见防自动填充 readonly 框（聚焦后短等页面自行解锁） */
  readOnlyAntiAutofill?: boolean;
  /** 分段 OTP/TOTP 逐格目标列表 */
  segmentedTargets?: TargetInput[];
  /** 可选目标代际与八元组校验回调（PB1 / OD-2：失配抛 TARGET_CHANGED / PATH_DENIED）。 */
  assertTarget?: () => void;
  /** 名单外的域或 TOCTOU 来源漂移；调用方用它记事件（谁被拒、拒在哪） */
  onDenied?: (host: string) => void;
}

export interface AuthoritativeSecretFrame {
  frameId: string;
  frameOrigin: string;
  loaderId: string;
  isSubframe: boolean;
  isCrossOriginFrame: boolean;
  topOrigin: string;
}

function parseUrlSafely(raw: string): URL | null {
  return URL.canParse(raw) ? new URL(raw) : null;
}

function normalizeFqdnOrigin(raw: string): string {
  const parsed = parseUrlSafely(raw);
  if (!parsed || parsed.origin === 'null') return '';
  if (parsed.hostname.endsWith('.') && !parsed.hostname.endsWith('..')) {
    const normalized = new URL(parsed.href);
    normalized.hostname = normalized.hostname.slice(0, -1);
    return normalized.origin === 'null' ? '' : normalized.origin;
  }
  return parsed.origin;
}

function parseExpectedOrigin(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const normalized = normalizeFqdnOrigin(trimmed);
  return normalized || null;
}

function denySecretFill(onDenied: SecretFillOptions['onDenied'], host: string, message: string): never {
  onDenied?.(host);
  throw Object.assign(new Error(message), { code: 'PATH_DENIED' });
}

function pageContextOf(controller: BrowserController): PageContext | undefined {
  const candidate = (controller as { page?: PageContext }).page;
  if (!candidate || typeof candidate.sendOn !== 'function') return undefined;
  return candidate;
}

function targetFrameIdOf(target: TargetInput): string | undefined {
  if (!target || typeof target !== 'object') return undefined;
  const raw = (target as { frameId?: unknown }).frameId;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
}

/** 域名名单、PSL、协议降级与来源一致性校验。单独导出，让调用方能在真正准备输入之前就拒掉。 */
export function assertSecretDomain(context: SecretFillContext, options: SecretFillOptions = {}): void {
  const rawUrl = context.controller.currentUrl();
  const current = parseUrlSafely(rawUrl);
  const host = current?.hostname ?? '';
  const currentOrigin = current ? normalizeFqdnOrigin(current.href) : '';
  const allowPageOverride = Boolean(options.allowCrossOriginPage ?? options.allowCrossOrigin);

  if (options.expectedOrigin !== undefined) {
    const requiredOrigin = parseExpectedOrigin(options.expectedOrigin);
    if (!requiredOrigin || !currentOrigin || currentOrigin !== requiredOrigin) {
      denySecretFill(
        options.onDenied,
        host,
        `页面来源已变化或期望来源非法（TOCTOU 拦截），已中止向 ${host || '当前页面'} 填充凭据`,
      );
    }
  }

  if (options.expectedUrl !== undefined) {
    const requiredOrigin = parseExpectedOrigin(options.expectedUrl);
    if (!requiredOrigin || !currentOrigin || currentOrigin !== requiredOrigin) {
      denySecretFill(
        options.onDenied,
        host,
        `页面地址来源已变化或期望地址非法（TOCTOU 拦截），已中止向 ${host || '当前页面'} 填充凭据`,
      );
    }
  }

  const domains = options.allowedDomains;
  const origins = options.allowedOrigins;
  const invalidDomain = findInvalidSecretDomain(domains);
  if (invalidDomain) {
    denySecretFill(
      options.onDenied,
      host,
      `ACCOUNT_INVALID_DOMAIN: 禁止使用裸公共后缀或非法通配域名 (${invalidDomain})`,
    );
  }

  if (!allowPageOverride && current && isHttpDowngrade(current.href, domains, origins, options.blockHttpDowngrade)) {
    denySecretFill(options.onDenied, host, `HTTPS 凭据禁止降级填入 HTTP 明文页面（${current.origin}）`);
  }

  const hasDomains = Boolean(domains && domains.length > 0);
  const hasOrigins = Boolean(origins && origins.length > 0);
  if (!hasDomains && !hasOrigins) {
    if (options.requireDomains) {
      denySecretFill(options.onDenied, host, 'Agent 通道凭据填充必须配置非空允许域名（allowedDomains）');
    }
    return;
  }
  const matchInput = current?.href || host;
  if (
    hostAllowed(matchInput, domains, {
      origin: currentOrigin || undefined,
      allowedOrigins: origins,
      strictOriginOnly: options.strictOriginOnly,
    })
  ) {
    return;
  }
  denySecretFill(options.onDenied, host, `不允许把凭据填到 ${host || '当前页面'}`);
}

async function probeNodeSandboxed(
  page: PageContext,
  backendNodeId: number,
  sessionId?: string,
): Promise<boolean | null> {
  try {
    const nodeId = await nodeIdFor(page, backendNodeId, sessionId);
    return await isNodeInSandboxedFrame(page, nodeId, sessionId);
  } catch (err) {
    console.warn('[browser:fillSecret] node sandbox check skipped:', err instanceof Error ? err.message : String(err));
    return null;
  }
}

function assertResolvedFramePolicy(
  targetFrame: {
    frameId: string;
    securityOrigin: string;
    loaderId: string;
    isSandboxed: boolean;
    isSubframe: boolean;
    ownerChainVerified: boolean;
  },
  topOrigin: string,
  sessionId: string | undefined,
  nodeSandboxed: boolean | null,
  options: SecretFillOptions,
  host: string,
): boolean {
  if (targetFrame.isSandboxed) {
    options.onDenied?.(host);
    throw sandboxDeniedError();
  }
  if (
    targetFrame.isSubframe &&
    !targetFrame.ownerChainVerified &&
    (sessionId !== undefined || nodeSandboxed !== false)
  ) {
    denySecretFill(options.onDenied, host, '无法证实目标子帧 owner 链路不含 sandbox（fail-closed 拒绝填密）');
  }
  if (options.expectedFrameId && targetFrame.frameId !== options.expectedFrameId) {
    denySecretFill(
      options.onDenied,
      host,
      `目标帧 ID 已变化（期望 ${options.expectedFrameId}，实际 ${targetFrame.frameId}），已中止填密`,
    );
  }
  const frameOrigin = targetFrame.securityOrigin;
  if (options.expectedLoaderId && targetFrame.loaderId && targetFrame.loaderId !== options.expectedLoaderId) {
    denySecretFill(options.onDenied, host, '目标帧文档 loaderId 已变化（TOCTOU 拦截），已中止填密');
  }
  const allowPageOverride = Boolean(options.allowCrossOriginPage ?? options.allowCrossOrigin);
  if (
    !allowPageOverride &&
    frameOrigin.startsWith('http://') &&
    isHttpDowngrade(frameOrigin, options.allowedDomains, options.allowedOrigins, options.blockHttpDowngrade)
  ) {
    denySecretFill(options.onDenied, host, `HTTPS 凭据禁止降级填入 HTTP 明文子帧（${frameOrigin}）`);
  }
  const isCrossOriginFrame = Boolean(targetFrame.isSubframe && frameOrigin && topOrigin && frameOrigin !== topOrigin);
  if (isCrossOriginFrame && !options.allowCrossOriginFrame) {
    denySecretFill(options.onDenied, host, `跨源子帧凭据填充被拒绝（顶层 ${topOrigin}，子帧 ${frameOrigin}）`);
  }
  if (options.expectedFrameOrigin && frameOrigin !== options.expectedFrameOrigin) {
    denySecretFill(
      options.onDenied,
      host,
      `${isCrossOriginFrame ? '跨源子帧' : '目标帧'}来源已漂移（TOCTOU 拦截：期望 ${options.expectedFrameOrigin}，实际 ${frameOrigin}）`,
    );
  }
  return isCrossOriginFrame;
}

/**
 * 权威解析目标元素的真实帧元数据（供 `authorizeUnrestrictedFill` 审批前与 `fillSecretInto` 输入前共用）：
 * - fail-closed：`Page.getFrameTree` 失败、子帧 owner 链无法验证、同源/跨源 `sandbox` 命中均直接拒绝；
 * - 真实 `frameId` 从 `DOM.describeNode`/`frameOf` 获取，杜绝同源 `sandbox` iframe 与缺省 `frameId` 欺骗。
 */
export async function resolveAuthoritativeSecretTarget(
  context: SecretFillContext,
  resolvedTarget: TargetInput,
  options: SecretFillOptions,
): Promise<AuthoritativeSecretFrame | null> {
  const page = pageContextOf(context.controller);
  if (!page) return null;

  const currentParsed = parseUrlSafely(context.controller.currentUrl());
  const host = currentParsed?.hostname ?? '';
  const topInfo = await inspectAuthoritativeFrame(page, undefined);
  if (!topInfo) {
    denySecretFill(options.onDenied, host, '无法获取顶层页面权威帧信息（fail-closed 拒绝填密）');
  }
  const topOrigin = topInfo.securityOrigin || (currentParsed?.origin !== 'null' ? (currentParsed?.origin ?? '') : '');
  const requestedFrameId = options.expectedFrameId ?? targetFrameIdOf(resolvedTarget);

  let resolved: { backendNodeId: number; sessionId?: string };
  try {
    resolved = await resolveTarget(page, resolvedTarget);
  } catch (err) {
    if (requestedFrameId) {
      denySecretFill(
        options.onDenied,
        host,
        `目标帧 ${requestedFrameId} 内无法解析输入框（${err instanceof Error ? err.message : String(err)}）`,
      );
    }
    throw err;
  }

  const nodeFrameId = await resolveNodeFrameId(page, resolved.backendNodeId, resolved.sessionId);
  const nodeSandboxed = await probeNodeSandboxed(page, resolved.backendNodeId, resolved.sessionId);
  if (nodeSandboxed === true) {
    options.onDenied?.(host);
    throw sandboxDeniedError();
  }

  const targetFrame = await inspectAuthoritativeFrame(page, resolved.sessionId, nodeFrameId ?? requestedFrameId);
  if (!targetFrame) {
    denySecretFill(options.onDenied, host, '无法获取目标帧权威元数据（fail-closed 拒绝填密）');
  }

  const isCrossOriginFrame = assertResolvedFramePolicy(
    targetFrame,
    topOrigin,
    resolved.sessionId,
    nodeSandboxed,
    options,
    host,
  );
  return {
    frameId: targetFrame.frameId,
    frameOrigin: targetFrame.securityOrigin,
    loaderId: targetFrame.loaderId,
    isSubframe: targetFrame.isSubframe,
    isCrossOriginFrame,
    topOrigin,
  };
}

/**
 * 填充一次。调用方负责 `assertWritable`（拿 lease 是调用方的事，这一层只碰页面）。
 * 在入口、进入输入上下文后、以及真正派发 fill 前多次核验顶层来源、目标帧权威 `securityOrigin`/`loaderId` 与 `!isSandboxed`。
 */
export async function fillSecretInto(
  context: SecretFillContext,
  target: unknown,
  value: string,
  options: SecretFillOptions = {},
): Promise<void> {
  options.assertTarget?.();
  assertSecretDomain(context, options);
  const initialParsed = parseUrlSafely(context.controller.currentUrl());
  const pinnedOptions: SecretFillOptions =
    options.expectedOrigin === undefined && initialParsed && initialParsed.origin !== 'null'
      ? { ...options, expectedOrigin: initialParsed.origin }
      : options;

  const { manager, environmentId, space, controller, tab } = context;
  const resolvedTarget = asTargetInput(target);
  const segmentedTargets = options.segmentedTargets?.map((item) => asTargetInput(item));
  await manager.withInputContext(environmentId, space, tab, async () => {
    options.assertTarget?.();
    assertSecretDomain(context, pinnedOptions);
    await controller.handleAutoDialogIfNeeded?.();
    controller.assertNoDialog?.();
    options.assertTarget?.();
    assertSecretDomain(context, pinnedOptions);
    const frameMeta = await resolveAuthoritativeSecretTarget(context, resolvedTarget, pinnedOptions);
    const effectiveFrameId = frameMeta?.frameId ?? options.expectedFrameId ?? targetFrameIdOf(resolvedTarget);
    const effectiveFrameOrigin = frameMeta?.frameOrigin ?? options.expectedFrameOrigin;
    const effectiveLoaderId = frameMeta?.loaderId || options.expectedLoaderId;
    await controller.fill(resolvedTarget, value, {
      isSecret: true,
      forbidSandboxFrame: true,
      ...(effectiveFrameId ? { expectedFrameId: effectiveFrameId } : {}),
      ...(effectiveFrameOrigin ? { expectedFrameOrigin: effectiveFrameOrigin } : {}),
      ...(effectiveLoaderId ? { expectedLoaderId: effectiveLoaderId } : {}),
      ...(options.readOnlyAntiAutofill ? { readOnlyAntiAutofill: true } : {}),
      ...(segmentedTargets && segmentedTargets.length >= 4 ? { segmentedTargets } : {}),
    });
    if (
      typeof (manager as { markTabEdited?: (id: string, space: SpaceId, ref?: TabRef) => boolean }).markTabEdited ===
      'function'
    ) {
      (manager as { markTabEdited: (id: string, space: SpaceId, ref?: TabRef) => boolean }).markTabEdited(
        environmentId,
        space,
        tab,
      );
    }
  });
}
