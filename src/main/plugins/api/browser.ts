/**
 * 插件浏览器域 host API（PB1：统一双 Space、权威 PageKey、`withInputContext` 与固定参数位）。
 *
 * 34 项全集盘点：
 * - 页面级 31 项（A 组 8 + B 组 2 + C 组 4 + D 组 17）
 * - 环境级 2 项（`browser.console` + `net.ts#browser.network`）
 * - 永拒 1 项（`browser.waitForFunction`，归入 denied 层 `browser.evaluate`）
 */
import type { PageKey, SpaceId } from '../../../shared/types.ts';
import type { BrowserController } from '../../browser/controller.ts';
import {
  assertSecretDomain,
  fillSecretInto,
  resolveAuthoritativeSecretTarget,
  type AuthoritativeSecretFrame,
} from '../../browser/fill-secret.ts';
import { approvalError } from '../approval-gate.ts';
import {
  asClickOptions,
  asFillOptions,
  asFocusOptions,
  asLoadState,
  asNavigateOptions,
  asOptionalTargetInput,
  asScreenshotOptions,
  asSelectValue,
  asStringOrList,
  asTargetInput,
  asUrlMatcher,
  asWaitEventKind,
  asWaitOptions,
  asWaitPredicate,
} from '../../browser/parse-params.ts';
import {
  matchesExpectedPageKey,
  pageKeyOf,
  resolveSpaceTarget,
  type TargetEnvSnapshot,
} from '../../env/target-resolver.ts';
import type { CapabilityContext, CapabilitySpec } from './types.ts';

interface ParsedTargetOptions {
  environmentId?: string;
  space?: SpaceId;
  tabId?: string;
  expectedKey?: Partial<PageKey>;
}

export interface ResolvedPluginBrowserTarget {
  envId: string;
  space: SpaceId;
  tabRef?: string;
  pageKey?: PageKey;
  expectedKey?: Partial<PageKey>;
}

function targetChanged(message = 'TARGET_CHANGED: 页面代际或目标已变化'): never {
  throw Object.assign(new Error(message), { code: 'TARGET_CHANGED' });
}

function spaceForbidden(): never {
  throw Object.assign(new Error('agent 通道禁止操作 Person Space'), { code: 'SPACE_FORBIDDEN' });
}

function envNotRunning(envId: string, reason?: string): never {
  const detail = reason ? ` (${reason})` : '';
  throw Object.assign(new Error(`ENV_NOT_RUNNING: environment ${envId} is not running${detail}`), {
    code: 'ENV_NOT_RUNNING',
  });
}

function parseTargetOptions(raw: unknown): ParsedTargetOptions {
  if (!raw || typeof raw !== 'object') return {};
  const obj = raw as Record<string, unknown>;
  const space = obj.space === 'person' || obj.space === 'agent' ? obj.space : undefined;
  const environmentId =
    typeof obj.environmentId === 'string' && obj.environmentId.trim() ? obj.environmentId.trim() : undefined;
  const tabId = typeof obj.tabId === 'string' && obj.tabId.trim() ? obj.tabId.trim() : undefined;
  let expectedKey: Partial<PageKey> | undefined;
  if (obj.expectedKey && typeof obj.expectedKey === 'object') {
    const k = obj.expectedKey as Record<string, unknown>;
    const parsed: {
      envId?: string;
      runId?: string;
      spaceId?: SpaceId;
      tabId?: string;
      documentVersion?: number;
      frameScope?: string;
    } = {};
    if (typeof k.envId === 'string') parsed.envId = k.envId;
    if (typeof k.runId === 'string') parsed.runId = k.runId;
    if (k.spaceId === 'person' || k.spaceId === 'agent') parsed.spaceId = k.spaceId;
    if (typeof k.tabId === 'string') parsed.tabId = k.tabId;
    if (typeof k.documentVersion === 'number' && Number.isFinite(k.documentVersion)) {
      parsed.documentVersion = k.documentVersion;
    }
    if (typeof k.frameScope === 'string') parsed.frameScope = k.frameScope;
    expectedKey = parsed;
  }
  return {
    ...(environmentId ? { environmentId } : {}),
    ...(space ? { space } : {}),
    ...(tabId ? { tabId } : {}),
    ...(expectedKey ? { expectedKey } : {}),
  };
}

function envSnapshotOf(ctx: CapabilityContext, envId: string): TargetEnvSnapshot | undefined {
  const env = ctx.deps.manager.get?.(envId);
  if (!env) return undefined;
  if (!Array.isArray(env.spaces)) return undefined;
  return {
    envId: env.id,
    runId: env.runtime?.runId ?? undefined,
    status: env.status,
    spaces: env.spaces,
    activeSpaceId: env.activeSpaceId,
    agentSession: env.agentSession,
    owner: env.owner,
  };
}

function resolveSpaceForCall(ctx: CapabilityContext, envId: string, parsed: ParsedTargetOptions): SpaceId {
  const expectedSpace = parsed.expectedKey?.spaceId;
  if (ctx.caller() !== 'ui') {
    if (parsed.space === 'person' || expectedSpace === 'person') spaceForbidden();
    return 'agent';
  }
  if (parsed.space && expectedSpace && parsed.space !== expectedSpace) {
    targetChanged('TARGET_CHANGED: space 与 expectedKey.spaceId 不一致');
  }
  if (parsed.space) return parsed.space;
  if (expectedSpace) return expectedSpace;
  const current = ctx.deps.manager.get?.(envId)?.activeSpaceId;
  return current === 'agent' ? 'agent' : 'person';
}

function resolveCurrentPageKey(
  ctx: CapabilityContext,
  envId: string,
  space: SpaceId,
  explicitTabRef?: string,
  mode: 'read' | 'write' = 'read',
  allowAbsent = false,
): PageKey | undefined {
  const snapshot = envSnapshotOf(ctx, envId);
  if (!snapshot) return undefined;
  if (snapshot.status !== 'running') {
    envNotRunning(envId, snapshot.status);
  }
  if (explicitTabRef) {
    const spaceState = snapshot.spaces?.find((item) => item.id === space);
    const tab = spaceState?.tabs.find((item) => item.id === explicitTabRef || item.shortRef === explicitTabRef);
    if (!tab) {
      if (allowAbsent) return undefined;
      throw Object.assign(new Error(`TAB_NOT_FOUND: 找不到标签 ${explicitTabRef}`), { code: 'TAB_NOT_FOUND' });
    }
    if (tab.sleeping && mode === 'read') {
      throw Object.assign(new Error(`TAB_SLEEPING: 标签 ${tab.id} 已休眠，纯读探测不自动唤醒`), {
        code: 'TAB_SLEEPING',
      });
    }
    return pageKeyOf(envId, space, tab, snapshot.runId);
  }
  const resolved = resolveSpaceTarget(snapshot, space);
  if (resolved.status === 'present') return resolved.key;
  if (allowAbsent) return undefined;
  if (resolved.reason === 'tab-sleeping') {
    if (mode === 'read') {
      throw Object.assign(new Error(`TAB_SLEEPING: ${space} 当前标签已休眠，纯读探测不自动唤醒`), {
        code: 'TAB_SLEEPING',
      });
    }
    const spaceState = snapshot.spaces?.find((item) => item.id === space);
    const activeTab = spaceState?.activeTabId
      ? spaceState.tabs.find((tab) => tab.id === spaceState.activeTabId)
      : spaceState?.tabs[0];
    return activeTab ? pageKeyOf(envId, space, activeTab, snapshot.runId) : undefined;
  }
  if (
    resolved.reason === 'env-stopped' ||
    resolved.reason === 'env-dormant' ||
    resolved.reason === 'env-starting' ||
    resolved.reason === 'env-error'
  ) {
    envNotRunning(envId, resolved.reason);
  }
  // space-has-no-tab / target-destroyed
  if (mode === 'read') {
    throw Object.assign(new Error(`TAB_NOT_ACTIVE: ${space} 空间暂无活动标签`), { code: 'TAB_NOT_ACTIVE' });
  }
  return undefined;
}

/**
 * 统一解析插件浏览器调用（PB1）：
 * - 对接 W1 `TargetResolver` 获取含 `runId` 的权威 `PageKey`；
 * - 纯读探测绝不唤醒休眠标签；
 * - 校验 `caller` × `space` 边界及 `expectedKey`。
 */
export function resolvePluginBrowserCall(
  ctx: CapabilityContext,
  rawOpts: unknown,
  mode: 'read' | 'write',
  options: { explicitEnvId?: string; allowAbsentTab?: boolean } = {},
): ResolvedPluginBrowserTarget {
  const parsed = parseTargetOptions(rawOpts);
  const envId = options.explicitEnvId || parsed.environmentId || ctx.env();
  const space = resolveSpaceForCall(ctx, envId, parsed);
  const expectedKey = parsed.expectedKey;
  if (expectedKey?.envId !== undefined && expectedKey.envId !== envId) {
    targetChanged('TARGET_CHANGED: expectedKey.envId 与目标环境不匹配');
  }
  const tabRef = parsed.tabId ?? expectedKey?.tabId;
  const allowAbsent = options.allowAbsentTab === true || (mode === 'write' && !expectedKey && !tabRef);
  const pageKey = resolveCurrentPageKey(ctx, envId, space, tabRef, mode, allowAbsent);
  if (expectedKey) {
    if (!pageKey) {
      targetChanged('TARGET_CHANGED: 无法确认目标页面代际');
    }
    if (!matchesExpectedPageKey(pageKey, expectedKey)) {
      targetChanged();
    }
  }
  return {
    envId,
    space,
    ...(tabRef ? { tabRef } : pageKey ? { tabRef: pageKey.tabId } : {}),
    ...(pageKey ? { pageKey } : {}),
    ...(expectedKey ? { expectedKey } : {}),
  };
}

function assertExpectedKeyStillMatches(
  ctx: CapabilityContext,
  resolved: ResolvedPluginBrowserTarget,
  mode: 'read' | 'write',
): void {
  if (!resolved.expectedKey) return;
  const latest = resolveCurrentPageKey(ctx, resolved.envId, resolved.space, resolved.tabRef, mode, false);
  if (!latest || !matchesExpectedPageKey(latest, resolved.expectedKey)) {
    targetChanged();
  }
}

function needsLeaseForTarget(ctx: CapabilityContext, rawOpts: unknown, explicitEnvId?: string): string | false {
  const parsed = parseTargetOptions(rawOpts);
  const envId = explicitEnvId || parsed.environmentId || ctx.env();
  const space = resolveSpaceForCall(ctx, envId, parsed);
  if (parsed.expectedKey?.envId !== undefined && parsed.expectedKey.envId !== envId) {
    targetChanged('TARGET_CHANGED: expectedKey.envId 与目标环境不匹配');
  }
  return ctx.caller() === 'ui' && space === 'person' ? false : envId;
}

type SecretFieldKind = 'username' | 'password' | 'totp' | 'extra' | `extra:${string}`;

const VALID_SECRET_FIELD_KINDS = new Set<string>(['username', 'password', 'totp', 'extra']);
const EXTRA_SECRET_FIELD_KIND_RE = /^extra:[A-Za-z0-9_.:-]{1,64}$/;

function parseSecretFieldKind(raw: unknown): SecretFieldKind | undefined {
  if (typeof raw !== 'string') return undefined;
  if (VALID_SECRET_FIELD_KINDS.has(raw) || EXTRA_SECRET_FIELD_KIND_RE.test(raw)) {
    return raw as SecretFieldKind;
  }
  return undefined;
}
const UNRESTRICTED_APPROVAL_TTL_MS = 30_000;
const UNRESTRICTED_BATCH_TTL_MS = 10_000;

interface UnrestrictedBatchTicket {
  origin: string;
  frameId: string;
  frameOrigin: string;
  accountId: string;
  tabId: string;
  documentVersion: number;
  space: SpaceId;
  expiryMs: number;
  consumedKinds: Set<SecretFieldKind>;
}

/** 宿主模块私有短命票据表（插件无法读取或伪造）：同批多字段单次核准 + 每槽严格一次一密防重放。 */
const unrestrictedBatchTickets = new Map<string, UnrestrictedBatchTicket>();

function pruneExpiredUnrestrictedTickets(now: number): void {
  for (const [key, ticket] of unrestrictedBatchTickets.entries()) {
    if (now > ticket.expiryMs) unrestrictedBatchTickets.delete(key);
  }
}

function parseTopOrigin(rawUrl: string): string {
  if (!rawUrl || !URL.canParse(rawUrl)) return '';
  const parsed = new URL(rawUrl);
  return parsed.origin === 'null' ? '' : parsed.origin;
}

interface ParsedSecretFillOptions {
  allowedDomains?: string[];
  allowedOrigins?: string[];
  strictOriginOnly: boolean;
  requireDomains: boolean;
  expectedOrigin?: string;
  expectedUrl?: string;
  expectedFrameId?: string;
  expectedFrameOrigin?: string;
  expectedLoaderId?: string;
  allowCrossOriginPage: boolean;
  allowCrossOriginFrame: boolean;
  blockHttpDowngrade: boolean;
  forbidSandboxFrame: boolean;
  readOnlyAntiAutofill: boolean;
  segmentedTargets?: unknown[];
  accountId?: string;
  accountName?: string;
  unrestrictedBatchId?: string;
  secretFieldKind?: SecretFieldKind;
  fieldKinds?: string[];
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function cleanStringList(obj: Record<string, unknown>, key: string): { present: boolean; list: string[] } {
  const present = Object.hasOwn(obj, key) && Array.isArray(obj[key]);
  const list = present
    ? (obj[key] as unknown[]).filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : [];
  return { present, list };
}

function parseExpectedOriginField(
  obj: Record<string, unknown>,
  key: 'expectedOrigin' | 'expectedUrl',
): string | undefined {
  if (!Object.hasOwn(obj, key) || obj[key] === undefined) return undefined;
  return nonEmptyString(obj[key]) ?? '__INVALID_EXPECTED_ORIGIN__';
}

function parseAccountMeta(
  obj: Record<string, unknown>,
): Pick<
  ParsedSecretFillOptions,
  'accountId' | 'accountName' | 'unrestrictedBatchId' | 'secretFieldKind' | 'fieldKinds'
> {
  const rawBatchId = nonEmptyString(obj.unrestrictedBatchId) ?? '';
  const unrestrictedBatchId = rawBatchId.length >= 8 && rawBatchId.length <= 128 ? rawBatchId : undefined;
  const secretFieldKind = parseSecretFieldKind(obj.secretFieldKind);
  const fieldKinds = cleanStringList(obj, 'fieldKinds').list.slice(0, 32);
  const accountId =
    nonEmptyString(obj.accountId) ??
    (typeof obj.accountId === 'number' && Number.isFinite(obj.accountId) ? String(obj.accountId) : undefined);
  const accountName = nonEmptyString(obj.accountName)?.slice(0, 120);
  return {
    ...(accountId ? { accountId } : {}),
    ...(accountName ? { accountName } : {}),
    ...(unrestrictedBatchId ? { unrestrictedBatchId } : {}),
    ...(secretFieldKind ? { secretFieldKind } : {}),
    ...(fieldKinds.length ? { fieldKinds } : {}),
  };
}

function parseStrictExpectedFrameField(
  obj: Record<string, unknown>,
  key: 'expectedFrameId' | 'expectedFrameOrigin' | 'expectedLoaderId',
  record: (type: string, message: string) => void,
): string | undefined {
  if (!Object.hasOwn(obj, key) || obj[key] === undefined) return undefined;
  const val = nonEmptyString(obj[key]);
  if (!val) {
    record('plugin.fillDenied', `凭据填充被拒：非法 ${key} 参数`);
    throw Object.assign(new Error(`PATH_DENIED: ${key} 必须为非空字符串`), { code: 'PATH_DENIED' });
  }
  return val;
}

function secretFillOptionsOf(
  raw: unknown,
  caller: 'ui' | 'agent',
  record: (type: string, message: string) => void,
): ParsedSecretFillOptions {
  if (!raw || typeof raw !== 'object') {
    return {
      strictOriginOnly: false,
      requireDomains: false,
      allowCrossOriginPage: false,
      allowCrossOriginFrame: false,
      blockHttpDowngrade: false,
      forbidSandboxFrame: true,
      readOnlyAntiAutofill: false,
    };
  }
  const obj = raw as Record<string, unknown>;
  const rawAllowPage = Boolean(obj.allowCrossOriginPage || obj.allowCrossOrigin);
  const rawAllowFrame = Boolean(obj.allowCrossOriginFrame);
  // A-01：Agent 通道传入任何跨源填充豁免参数一律 fail-closed 拒绝（绝不静默忽略）
  if (caller !== 'ui' && (rawAllowPage || rawAllowFrame)) {
    record('plugin.fillDenied', 'Agent 通道尝试使用跨源填充豁免参数，已 fail-closed 拒绝');
    throw Object.assign(new Error('PATH_DENIED: Agent 通道禁止使用跨源填充豁免参数'), { code: 'PATH_DENIED' });
  }
  const domains = cleanStringList(obj, 'allowedDomains');
  const origins = cleanStringList(obj, 'allowedOrigins');
  const expectedFrameId = parseStrictExpectedFrameField(obj, 'expectedFrameId', record);
  const expectedFrameOrigin = parseStrictExpectedFrameField(obj, 'expectedFrameOrigin', record);
  const expectedLoaderId = parseStrictExpectedFrameField(obj, 'expectedLoaderId', record);
  return {
    allowedDomains: domains.list.length ? domains.list : undefined,
    allowedOrigins: origins.list.length ? origins.list : undefined,
    strictOriginOnly: obj.strictOriginOnly === true,
    requireDomains: Boolean(
      obj.requireDomains === true || (domains.present && !domains.list.length && !origins.list.length),
    ),
    expectedOrigin: parseExpectedOriginField(obj, 'expectedOrigin'),
    expectedUrl: parseExpectedOriginField(obj, 'expectedUrl'),
    ...(expectedFrameId ? { expectedFrameId } : {}),
    ...(expectedFrameOrigin ? { expectedFrameOrigin } : {}),
    ...(expectedLoaderId ? { expectedLoaderId } : {}),
    allowCrossOriginPage: caller === 'ui' && rawAllowPage,
    allowCrossOriginFrame: caller === 'ui' && rawAllowFrame,
    blockHttpDowngrade: obj.blockHttpDowngrade === true,
    forbidSandboxFrame: true,
    readOnlyAntiAutofill: obj.readOnlyAntiAutofill === true,
    ...(Array.isArray(obj.segmentedTargets) ? { segmentedTargets: obj.segmentedTargets } : {}),
    ...parseAccountMeta(obj),
  };
}

function targetFrameIdFromUnknown(raw: unknown): string | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const frameId = (raw as { frameId?: unknown }).frameId;
  return typeof frameId === 'string' && frameId.trim() ? frameId.trim() : undefined;
}

function ticketMatchesTuple(
  ticket: UnrestrictedBatchTicket,
  tuple: {
    origin: string;
    frameId: string;
    frameOrigin: string;
    accountId: string;
    tabId: string;
    documentVersion: number;
    space: SpaceId;
  },
): boolean {
  return (
    ticket.origin === tuple.origin &&
    ticket.frameId === tuple.frameId &&
    ticket.frameOrigin === tuple.frameOrigin &&
    ticket.accountId === tuple.accountId &&
    ticket.tabId === tuple.tabId &&
    ticket.documentVersion === tuple.documentVersion &&
    ticket.space === tuple.space
  );
}

/**
 * 页面级读操作工厂（固定 `optsArgIndex`，严禁靠运行时猜对象形状）。
 */
function cdpRead(
  permission: 'browser.dom.read' | 'browser.screenshot',
  optsArgIndex: number,
  run: (c: BrowserController, args: unknown[], resolved: ResolvedPluginBrowserTarget) => Promise<unknown> | unknown,
  options?: {
    validate?: CapabilitySpec['validate'];
    recheckAfter?: boolean;
  },
): CapabilitySpec {
  return {
    permission,
    validate: options?.validate,
    handler: async (ctx, ...args) => {
      const resolved = resolvePluginBrowserCall(ctx, args[optsArgIndex], 'read');
      const controller = ctx.deps.manager.controllerFor(resolved.envId, resolved.tabRef, resolved.space);
      const result = await run(controller, args, resolved);
      if (options?.recheckAfter) {
        assertExpectedKeyStillMatches(ctx, resolved, 'read');
      }
      return result;
    },
  };
}

/**
 * 页面级写操作工厂（固定 `optsArgIndex`；`useInputContext` 为真时统一包裹 `manager.withInputContext`）。
 */
function cdpWrite(
  permission: 'browser.navigate' | 'browser.input',
  optsArgIndex: number,
  run: (c: BrowserController, args: unknown[], resolved: ResolvedPluginBrowserTarget) => Promise<unknown> | unknown,
  options?: {
    useInputContext?: boolean;
    envArgIndex?: number;
  },
): CapabilitySpec {
  return {
    permission,
    needsLease: (ctx, args) => {
      const explicitEnvId =
        options?.envArgIndex !== undefined ? ctx.text(args[options.envArgIndex]) || undefined : undefined;
      return needsLeaseForTarget(ctx, args[optsArgIndex], explicitEnvId);
    },
    handler: async (ctx, ...args) => {
      const explicitEnvId =
        options?.envArgIndex !== undefined ? ctx.text(args[options.envArgIndex]) || undefined : undefined;
      const resolved = resolvePluginBrowserCall(ctx, args[optsArgIndex], 'write', { explicitEnvId });
      const controller = ctx.deps.manager.controllerFor(resolved.envId, resolved.tabRef, resolved.space);
      const invoke = async () => {
        assertExpectedKeyStillMatches(ctx, resolved, 'write');
        return run(controller, args, resolved);
      };
      if (options?.useInputContext && typeof ctx.deps.manager.withInputContext === 'function') {
        return ctx.deps.manager.withInputContext(resolved.envId, resolved.space, resolved.tabRef, invoke);
      }
      return invoke();
    },
  };
}

function maskUsernameHint(username: string): string {
  if (!username) return '';
  const [local, domain] = username.split('@');
  if (domain) return `${(local ?? '').slice(0, 1)}***@${domain}`;
  return `${username.slice(0, 1)}***`;
}

function optEnvId(raw: unknown): string {
  if (!raw || typeof raw !== 'object') return '';
  const id = (raw as { environmentId?: unknown }).environmentId;
  return typeof id === 'string' && id.trim() ? id.trim() : '';
}

function attachPageKey(result: unknown, pageKey: PageKey | undefined): unknown {
  if (!pageKey || !result || typeof result !== 'object' || Array.isArray(result)) return result;
  return { ...(result as Record<string, unknown>), pageKey };
}

interface UnrestrictedAuthBinding {
  frameId: string;
  frameOrigin: string;
  loaderId?: string;
  assertTopAndPage: () => void;
}

async function resolvePreApprovalFrame(
  ctx: CapabilityContext,
  resolved: ResolvedPluginBrowserTarget,
  controller: BrowserController,
  target: unknown,
  opts: ParsedSecretFillOptions,
  topOrigin: string,
): Promise<{ frameId: string; frameOrigin: string; loaderId?: string }> {
  let authFrame: AuthoritativeSecretFrame | null = null;
  const pageCapable = (controller as { page?: { sendOn?: unknown } }).page;
  if (pageCapable && typeof pageCapable.sendOn === 'function') {
    authFrame = await resolveAuthoritativeSecretTarget(
      {
        manager: ctx.deps.manager,
        environmentId: resolved.envId,
        space: resolved.space,
        tab: resolved.tabRef,
        controller,
      },
      asTargetInput(target),
      {
        allowedDomains: opts.allowedDomains,
        allowedOrigins: opts.allowedOrigins,
        strictOriginOnly: opts.strictOriginOnly,
        requireDomains: opts.requireDomains,
        expectedOrigin: opts.expectedOrigin,
        expectedUrl: opts.expectedUrl,
        expectedFrameId: opts.expectedFrameId,
        expectedFrameOrigin: opts.expectedFrameOrigin,
        expectedLoaderId: opts.expectedLoaderId,
        allowCrossOriginPage: opts.allowCrossOriginPage,
        allowCrossOriginFrame: opts.allowCrossOriginFrame,
        blockHttpDowngrade: opts.blockHttpDowngrade,
        forbidSandboxFrame: true,
        onDenied: (host) => {
          ctx.deps.record('plugin.fillDenied', `凭据不允许填入 ${host || '当前页面'}`);
        },
      },
    );
  }
  if (authFrame) {
    return {
      frameId: authFrame.frameId,
      frameOrigin: authFrame.frameOrigin || topOrigin,
      ...(authFrame.loaderId ? { loaderId: authFrame.loaderId } : {}),
    };
  }
  const fallbackFrameId = opts.expectedFrameId ?? targetFrameIdFromUnknown(target) ?? 'main';
  const childSessions =
    (
      controller as { page?: { childSessions?: () => Array<{ frameId?: string; securityOrigin?: string }> } }
    ).page?.childSessions?.() ?? [];
  const matchedChild =
    fallbackFrameId !== 'main' ? childSessions.find((c) => c.frameId === fallbackFrameId) : undefined;
  return {
    frameId: fallbackFrameId,
    frameOrigin: matchedChild?.securityOrigin || opts.expectedFrameOrigin || topOrigin,
  };
}

function storeBatchTicket(
  ticketKey: string,
  tuple: Omit<UnrestrictedBatchTicket, 'consumedKinds'>,
  fieldKind: SecretFieldKind,
): void {
  const existing = unrestrictedBatchTickets.get(ticketKey);
  if (existing && Date.now() <= existing.expiryMs) {
    if (ticketMatchesTuple(existing, tuple)) {
      // 保留并合并已消费槽位，杜绝并发审批后完成者覆盖清空旧槽位（F-07 #3）
      existing.consumedKinds.add(fieldKind);
      existing.expiryMs = Math.max(existing.expiryMs, tuple.expiryMs);
      return;
    }
    unrestrictedBatchTickets.delete(ticketKey);
  }
  unrestrictedBatchTickets.set(ticketKey, {
    ...tuple,
    consumedKinds: new Set([fieldKind]),
  });
}

async function authorizeUnrestrictedFill(
  ctx: CapabilityContext,
  resolved: ResolvedPluginBrowserTarget,
  controller: BrowserController,
  target: unknown,
  opts: ParsedSecretFillOptions,
  caller: 'ui' | 'agent',
): Promise<UnrestrictedAuthBinding> {
  if (!ctx.deps.approvalGate) {
    throw approvalError('PLUGIN_APPROVAL_REQUIRED_HEADLESS', '缺少审批门实例，已拒绝未限域账号凭据填充');
  }
  const now = Date.now();
  pruneExpiredUnrestrictedTickets(now);
  const topOrigin = parseTopOrigin(controller.currentUrl());
  if (!topOrigin) {
    ctx.deps.record('plugin.fillDenied', '未限域账号凭据填充被拒：无法解析合法顶层 Origin');
    throw Object.assign(new Error('PATH_DENIED: 无法解析当前页面合法 Origin'), { code: 'PATH_DENIED' });
  }
  // F-01：先解析权威目标帧，杜绝不传 frameId 的跨源子帧欺骗弹窗与同批偷渡
  const authFrame = await resolvePreApprovalFrame(ctx, resolved, controller, target, opts, topOrigin);
  const tuple = {
    origin: topOrigin,
    frameId: authFrame.frameId,
    frameOrigin: authFrame.frameOrigin,
    accountId: opts.accountId ?? '<anonymous>',
    tabId: resolved.pageKey?.tabId ?? resolved.tabRef ?? '',
    documentVersion: resolved.pageKey?.documentVersion ?? -1,
    space: resolved.space,
    expiryMs: now + UNRESTRICTED_APPROVAL_TTL_MS,
  };
  // F-07 #2：缺省 accountId 时严禁写入或复用批票据
  const ticketKey =
    opts.accountId && opts.unrestrictedBatchId && opts.secretFieldKind
      ? `${ctx.deps.pluginId}\0${caller}\0${opts.unrestrictedBatchId}`
      : undefined;
  const existingTicket = ticketKey ? unrestrictedBatchTickets.get(ticketKey) : undefined;
  const canReuse = Boolean(
    ticketKey &&
    opts.secretFieldKind &&
    existingTicket &&
    now <= existingTicket.expiryMs &&
    ticketMatchesTuple(existingTicket, tuple) &&
    !existingTicket.consumedKinds.has(opts.secretFieldKind),
  );
  if (canReuse && existingTicket && opts.secretFieldKind) {
    existingTicket.consumedKinds.add(opts.secretFieldKind);
  } else {
    const fieldKinds = opts.fieldKinds?.length
      ? opts.fieldKinds
      : opts.secretFieldKind
        ? [opts.secretFieldKind]
        : undefined;
    await ctx.deps.approvalGate.request({
      actionKind: 'account.unrestrictedFill',
      adminCaller: caller === 'ui' ? 'trusted-ui' : 'agent-rpc',
      policy: 'ask',
      pluginId: ctx.deps.pluginId,
      unrestrictedFillMeta: {
        origin: tuple.origin,
        frameOrigin: tuple.frameOrigin,
        frameId: tuple.frameId,
        ...(opts.accountId ? { accountId: opts.accountId } : {}),
        ...(opts.accountName ? { accountName: opts.accountName } : {}),
        space: tuple.space,
        ...(tuple.tabId ? { tabId: tuple.tabId } : {}),
        ...(tuple.documentVersion >= 0 ? { documentVersion: tuple.documentVersion } : {}),
        ...(fieldKinds ? { fieldKinds } : {}),
      },
      canonicalArgs: {
        ...tuple,
        loaderId: authFrame.loaderId ?? '',
        expiryMs: undefined,
        secretFieldKind: opts.secretFieldKind ?? '',
      },
    });
    if (ticketKey && opts.secretFieldKind) {
      storeBatchTicket(
        ticketKey,
        {
          origin: tuple.origin,
          frameId: tuple.frameId,
          frameOrigin: tuple.frameOrigin,
          accountId: tuple.accountId,
          tabId: tuple.tabId,
          documentVersion: tuple.documentVersion,
          space: tuple.space,
          expiryMs: Math.min(Date.now() + UNRESTRICTED_BATCH_TTL_MS, tuple.expiryMs),
        },
        opts.secretFieldKind,
      );
    }
  }
  return {
    frameId: authFrame.frameId,
    frameOrigin: authFrame.frameOrigin,
    ...(authFrame.loaderId ? { loaderId: authFrame.loaderId } : {}),
    assertTopAndPage: () => {
      if (Date.now() > tuple.expiryMs) {
        if (ticketKey) unrestrictedBatchTickets.delete(ticketKey);
        throw Object.assign(new Error('TARGET_CHANGED: 未限域填密批准已过期，请重新确认'), { code: 'TARGET_CHANGED' });
      }
      const latestKey = resolveCurrentPageKey(ctx, resolved.envId, resolved.space, resolved.tabRef, 'write', true);
      if (tuple.tabId && !latestKey) {
        if (ticketKey) unrestrictedBatchTickets.delete(ticketKey);
        throw Object.assign(new Error('TARGET_CHANGED: 无法确认目标标签状态（fail-closed）'), {
          code: 'TARGET_CHANGED',
        });
      }
      if (
        latestKey &&
        ((tuple.tabId && latestKey.tabId !== tuple.tabId) ||
          (tuple.documentVersion >= 0 && latestKey.documentVersion !== tuple.documentVersion) ||
          latestKey.spaceId !== tuple.space)
      ) {
        if (ticketKey) unrestrictedBatchTickets.delete(ticketKey);
        throw Object.assign(new Error('TARGET_CHANGED: 未限域填密目标页面已变化'), { code: 'TARGET_CHANGED' });
      }
      const latestOrigin = parseTopOrigin(controller.currentUrl());
      if (!latestOrigin || latestOrigin !== tuple.origin) {
        if (ticketKey) unrestrictedBatchTickets.delete(ticketKey);
        ctx.deps.record('plugin.fillDenied', '未限域填密审批后页面 Origin 漂移');
        throw Object.assign(new Error('PATH_DENIED: 未限域填密审批后页面来源已变化（TOCTOU）'), {
          code: 'PATH_DENIED',
        });
      }
    },
  };
}

export const browserCapabilities: Record<string, CapabilitySpec> = {
  /** 纯函数用户名打码辅助（兼容 com.warren.accounts），不访问任何存储。 */
  'vault.maskHint': {
    handler: ({ text }, username) => maskUsernameHint(text(username)),
  },

  // ── A 组：零前置参数（8 项，opts 固定在第 0 参） ─────────────────
  'browser.url': cdpRead('browser.dom.read', 0, (c) => c.currentUrl()),
  'browser.title': cdpRead('browser.dom.read', 0, (c) => c.title()),
  'browser.events': cdpRead('browser.dom.read', 0, (c) => c.events()),
  'browser.snapshot': cdpRead(
    'browser.dom.read',
    0,
    async (c, _args, resolved) => ({
      url: c.currentUrl(),
      title: await c.title(),
      nodes: await c.snapshot(),
      ...(resolved.pageKey ? { pageKey: resolved.pageKey } : {}),
    }),
    { recheckAfter: true },
  ),
  'browser.screenshot': {
    permission: 'browser.screenshot',
    handler: async (ctx, options) => {
      const resolved = resolvePluginBrowserCall(ctx, options, 'read');
      const controller = ctx.deps.manager.controllerFor(resolved.envId, resolved.tabRef, resolved.space);
      const capture = () => controller.screenshot(asScreenshotOptions(options));
      const result =
        typeof ctx.deps.manager.withScreenshotContext === 'function'
          ? await ctx.deps.manager.withScreenshotContext(resolved.envId, resolved.space, capture, resolved.tabRef)
          : await capture();
      assertExpectedKeyStillMatches(ctx, resolved, 'read');
      return result;
    },
  },
  'browser.goBack': cdpWrite('browser.navigate', 0, (c) => {
    c.goBack();
    return c.navigationState();
  }),
  'browser.goForward': cdpWrite('browser.navigate', 0, (c) => {
    c.goForward();
    return c.navigationState();
  }),
  'browser.dismissDialog': cdpWrite('browser.input', 0, (c) => c.dismissDialog(), { useInputContext: true }),

  // ── B 组：首参 envId（2 项，opts 固定在第 1 参，返回增补 pageKey） ─
  'browser.info': {
    permission: 'browser.dom.read',
    handler: async (ctx, environmentId, options) => {
      const resolved = resolvePluginBrowserCall(ctx, options, 'read', {
        explicitEnvId: ctx.text(environmentId) || undefined,
      });
      const info = await ctx.deps.manager.controllerFor(resolved.envId, resolved.tabRef, resolved.space).info();
      assertExpectedKeyStillMatches(ctx, resolved, 'read');
      return attachPageKey(info, resolved.pageKey);
    },
  },
  'browser.detectLoginFields': {
    permission: 'browser.dom.read',
    handler: async (ctx, environmentId, options) => {
      const resolved = resolvePluginBrowserCall(ctx, options, 'read', {
        explicitEnvId: ctx.text(environmentId) || undefined,
      });
      const detected = await ctx.deps.manager
        .controllerFor(resolved.envId, resolved.tabRef, resolved.space)
        .detectLoginFields();
      assertExpectedKeyStillMatches(ctx, resolved, 'read');
      return attachPageKey(detected, resolved.pageKey);
    },
  },

  // ── C 组：首参可选值（4 项；前三项 opts 严格固定在第 1 参，reload 在第 0 参） ─
  'browser.highlight': cdpRead('browser.dom.read', 1, (c, [target]) => c.highlight(asOptionalTargetInput(target))),
  'browser.waitForLoadState': cdpRead('browser.dom.read', 1, (c, [state, o]) =>
    c.waitForLoadState(asLoadState(state), asWaitOptions(o)),
  ),
  'browser.acceptDialog': cdpWrite(
    'browser.input',
    1,
    (c, [promptText]) => c.acceptDialog(promptText === undefined ? undefined : String(promptText)),
    { useInputContext: true },
  ),
  'browser.reload': cdpWrite('browser.navigate', 0, (c, [o]) => c.reload(asNavigateOptions(o))),

  // ── D 组：固定必填前参（17 项，TargetOpts 合并末尾 options 对象位） ─
  'browser.waitFor': cdpRead('browser.dom.read', 1, (c, [p, o]) => c.waitFor(asWaitPredicate(p), asWaitOptions(o))),
  'browser.waitForSelector': cdpRead('browser.dom.read', 1, (c, [t, o]) =>
    c.waitForSelector(asTargetInput(t), asWaitOptions(o)),
  ),
  'browser.waitForURL': cdpRead('browser.dom.read', 1, (c, [m, o]) => c.waitForURL(asUrlMatcher(m), asWaitOptions(o))),
  'browser.waitForTimeout': cdpRead('browser.dom.read', 1, (c, [ms]) => c.waitForTimeout(Number(ms)), {
    validate: (_ctx, [ms]) => {
      const value = Number(ms);
      if (!Number.isFinite(value) || value < 0) {
        throw Object.assign(new Error('browser.waitForTimeout 需要非负毫秒数'), { code: 'PLUGIN_BAD_REQUEST' });
      }
    },
  }),
  'browser.waitForEvent': cdpRead('browser.dom.read', 1, (c, [kind, o]) =>
    c.waitForEvent(asWaitEventKind(kind), asWaitOptions(o)),
  ),
  'browser.navigate': cdpWrite('browser.navigate', 1, (c, [url, o]) =>
    c.navigate(String(url ?? ''), asNavigateOptions(o)),
  ),
  'browser.click': cdpWrite('browser.input', 1, (c, [t, o]) => c.click(asTargetInput(t), asClickOptions(o)), {
    useInputContext: true,
  }),
  'browser.dblclick': cdpWrite('browser.input', 1, (c, [t, o]) => c.dblclick(asTargetInput(t), asClickOptions(o)), {
    useInputContext: true,
  }),
  'browser.hover': cdpWrite('browser.input', 1, (c, [t, o]) => c.hover(asTargetInput(t), asClickOptions(o)), {
    useInputContext: true,
  }),
  'browser.drag': cdpWrite(
    'browser.input',
    2,
    (c, [s, t, o]) => c.drag(asTargetInput(s), asTargetInput(t), asClickOptions(o)),
    { useInputContext: true },
  ),
  'browser.fill': cdpWrite(
    'browser.input',
    2,
    (c, [t, v, o]) => c.fill(asTargetInput(t), String(v ?? ''), asFillOptions(o)),
    { useInputContext: true },
  ),
  'browser.selectOption': cdpWrite(
    'browser.input',
    2,
    (c, [t, v, o]) =>
      c.selectOption(
        asTargetInput(t),
        asSelectValue(v),
        o && typeof o === 'object' ? (o as { timeoutMs?: number }) : {},
      ),
    { useInputContext: true },
  ),
  'browser.focus': cdpWrite('browser.input', 1, (c, [t, o]) => c.focus(asTargetInput(t), asFocusOptions(o)), {
    useInputContext: true,
  }),
  'browser.press': cdpWrite('browser.input', 1, (c, [k]) => c.press(String(k ?? '')), { useInputContext: true }),
  'browser.setInputFiles': cdpWrite(
    'browser.input',
    2,
    (c, [t, paths]) => c.setInputFiles(asTargetInput(t), asStringOrList(paths)),
    { useInputContext: true },
  ),
  'browser.openTab': {
    permission: 'browser.navigate',
    needsLease: (ctx, [_url, options]) => needsLeaseForTarget(ctx, options),
    validate: ({ text }, [url]) => {
      if (!text(url)) throw Object.assign(new Error('openTab 需要 url'), { code: 'BAD_REQUEST' });
    },
    handler: (ctx, url, options) => {
      const opts = options && typeof options === 'object' ? (options as { activate?: unknown }) : {};
      const resolved = resolvePluginBrowserCall(ctx, options, 'write', { allowAbsentTab: true });
      return ctx.deps.manager.newTab(
        resolved.envId,
        ctx.text(url),
        { activate: opts.activate !== false },
        resolved.space,
      );
    },
  },
  'browser.fillSecret': {
    permission: 'vault.fill',
    needsLease: (ctx, [environmentId, _target, _value, options]) =>
      needsLeaseForTarget(ctx, options, ctx.text(environmentId) || undefined),
    validate: ({ text }, [_environmentId, _target, value]) => {
      if (!text(value)) throw Object.assign(new Error('fillSecret 需要非空的 value'), { code: 'PLUGIN_BAD_REQUEST' });
    },
    handler: async (ctx, environmentId, target, value, options) => {
      const resolved = resolvePluginBrowserCall(ctx, options, 'write', {
        explicitEnvId: ctx.text(environmentId) || undefined,
      });
      const secret = ctx.text(value);
      const caller = ctx.caller();
      const opts = secretFillOptionsOf(options, caller, (type, message) => ctx.deps.record(type, message));
      const controller = ctx.deps.manager.controllerFor(resolved.envId, resolved.tabRef, resolved.space);
      const isUnrestricted = !opts.requireDomains && !opts.allowedDomains?.length && !opts.allowedOrigins?.length;

      let unrestrictedBinding: UnrestrictedAuthBinding | undefined;
      if (isUnrestricted) {
        // 先校验 expectedOrigin/expectedUrl/降级等静态约束，避免为注定被拒的请求弹窗打扰用户
        assertSecretDomain(
          {
            manager: ctx.deps.manager,
            environmentId: resolved.envId,
            space: resolved.space,
            tab: resolved.tabRef,
            controller,
          },
          {
            allowedDomains: opts.allowedDomains,
            allowedOrigins: opts.allowedOrigins,
            strictOriginOnly: opts.strictOriginOnly,
            requireDomains: opts.requireDomains,
            expectedOrigin: opts.expectedOrigin,
            expectedUrl: opts.expectedUrl,
            allowCrossOriginPage: opts.allowCrossOriginPage,
            blockHttpDowngrade: opts.blockHttpDowngrade,
            onDenied: (host) => {
              ctx.deps.record('plugin.fillDenied', `凭据不允许填入 ${host || '当前页面'}`);
            },
          },
        );
        unrestrictedBinding = await authorizeUnrestrictedFill(ctx, resolved, controller, target, opts, caller);
      }

      await fillSecretInto(
        {
          manager: ctx.deps.manager,
          environmentId: resolved.envId,
          space: resolved.space,
          tab: resolved.tabRef,
          controller,
        },
        target,
        secret,
        {
          allowedDomains: opts.allowedDomains,
          allowedOrigins: opts.allowedOrigins,
          strictOriginOnly: opts.strictOriginOnly,
          requireDomains: opts.requireDomains,
          expectedOrigin: opts.expectedOrigin,
          expectedUrl: opts.expectedUrl,
          expectedFrameId: unrestrictedBinding?.frameId ?? opts.expectedFrameId,
          expectedFrameOrigin: unrestrictedBinding?.frameOrigin ?? opts.expectedFrameOrigin,
          expectedLoaderId: unrestrictedBinding?.loaderId ?? opts.expectedLoaderId,
          allowCrossOriginPage: opts.allowCrossOriginPage,
          allowCrossOriginFrame: opts.allowCrossOriginFrame,
          blockHttpDowngrade: opts.blockHttpDowngrade,
          forbidSandboxFrame: opts.forbidSandboxFrame,
          readOnlyAntiAutofill: opts.readOnlyAntiAutofill,
          segmentedTargets: opts.segmentedTargets as Parameters<typeof fillSecretInto>[3] extends infer O
            ? O extends { segmentedTargets?: infer S }
              ? S
              : never
            : never,
          assertTarget: () => {
            assertExpectedKeyStillMatches(ctx, resolved, 'write');
            unrestrictedBinding?.assertTopAndPage();
          },
          onDenied: (host) => {
            ctx.deps.record('plugin.fillDenied', `凭据不允许填入 ${host || '当前页面'}`);
          },
        },
      );
      return { filled: true, space: resolved.space };
    },
  },

  // ── 环境级只读遥测（1/2，另一项 `browser.network` 在 api/net.ts） ───
  'browser.console': {
    permission: 'browser.dom.read',
    handler: (ctx, options) => ctx.deps.manager.consoleEntries(optEnvId(options) || ctx.env()),
  },

  // ── 永久拒绝（1 项：归入 denied 层 browser.evaluate） ────────────
  'browser.waitForFunction': {
    permission: 'browser.evaluate',
    needsLease: (ctx, [_fn, _arg, o]) => needsLeaseForTarget(ctx, o),
    handler: (ctx, fn, arg, o) => {
      const resolved = resolvePluginBrowserCall(ctx, o, 'read');
      return ctx.deps.manager
        .controllerFor(resolved.envId, resolved.tabRef, resolved.space)
        .waitForFunction(ctx.text(fn), arg, asWaitOptions(o));
    },
  },
};
