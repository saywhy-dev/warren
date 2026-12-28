/**
 * OD-2 未限域账号凭据填充批票据鉴权模块（自 `browser.ts` 拆出，严守 1,000 行与单测覆盖率硬顶）。
 *
 * 票据绑定 10 元组：`envId`、`runId`、`origin`、`frameId`、`frameOrigin`、`frameLoaderId`、
 * `accountId`、`tabId`、`documentVersion`、`space`，外加审批卡展示的 `approvedFieldKinds`
 * 与 `consumedFieldKinds`（同批每个 `fieldKind` 严格最多消费 1 次）。
 * 若当前环境缺失权威 `runId`，仅放行当次审批且禁止写入/复用批票据缓存。
 */
import type { PageKey, SpaceId } from '../../../shared/types.ts';
import type { BrowserController } from '../../browser/controller.ts';
import { resolveAuthoritativeSecretTarget, type AuthoritativeSecretFrame } from '../../browser/fill-secret.ts';
import { asTargetInput } from '../../browser/parse-params.ts';
import { approvalError } from '../approval-gate.ts';
import type { CapabilityContext } from './types.ts';

type SecretFieldKind = 'username' | 'password' | 'totp' | 'extra' | `extra:${string}`;

const VALID_SECRET_FIELD_KINDS = new Set<string>(['username', 'password', 'totp', 'extra']);
const EXTRA_SECRET_FIELD_KIND_RE = /^extra:[A-Za-z0-9_.:-]{1,64}$/;
const UNRESTRICTED_APPROVAL_TTL_MS = 30_000;
const UNRESTRICTED_BATCH_TTL_MS = 10_000;

interface SecretFillTargetRef {
  envId: string;
  space: SpaceId;
  tabRef?: string;
  pageKey?: PageKey;
}

interface UnrestrictedBatchTuple {
  envId: string;
  runId: string;
  origin: string;
  frameId: string;
  frameOrigin: string;
  frameLoaderId: string;
  accountId: string;
  tabId: string;
  documentVersion: number;
  space: SpaceId;
}

interface UnrestrictedBatchTicket extends UnrestrictedBatchTuple {
  expiryMs: number;
  approvedFieldKinds: ReadonlySet<SecretFieldKind>;
  consumedFieldKinds: Set<SecretFieldKind>;
}

/** 宿主模块私有短命票据表（插件无法读取或伪造）：同批多字段单次核准 + 每槽严格一次一密防重放。 */
const unrestrictedBatchTickets = new Map<string, UnrestrictedBatchTicket>();

function parseSecretFieldKind(raw: unknown): SecretFieldKind | undefined {
  if (typeof raw !== 'string') return undefined;
  if (VALID_SECRET_FIELD_KINDS.has(raw) || EXTRA_SECRET_FIELD_KIND_RE.test(raw)) {
    return raw as SecretFieldKind;
  }
  return undefined;
}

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
  fieldKinds?: SecretFieldKind[];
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

function parseFieldKinds(obj: Record<string, unknown>): SecretFieldKind[] {
  const rawList = cleanStringList(obj, 'fieldKinds').list.slice(0, 32);
  const kinds: SecretFieldKind[] = [];
  const seen = new Set<SecretFieldKind>();
  for (const item of rawList) {
    const parsed = parseSecretFieldKind(item);
    if (parsed && !seen.has(parsed)) {
      seen.add(parsed);
      kinds.push(parsed);
    }
  }
  return kinds;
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
  const fieldKinds = parseFieldKinds(obj);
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

export function secretFillOptionsOf(
  raw: unknown,
  caller: 'ui' | 'agent',
  record: (type: string, message: string) => void,
  allowAgentCrossOrigin = false,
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
  const canCrossOrigin = caller === 'ui' || allowAgentCrossOrigin;
  // A-01：标准模式下 Agent 通道传入任何跨源填充豁免参数一律 fail-closed 拒绝（Full Access 下按宿主权威模式放行）
  if (!canCrossOrigin && (rawAllowPage || rawAllowFrame)) {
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
    allowCrossOriginPage: canCrossOrigin && rawAllowPage,
    allowCrossOriginFrame: canCrossOrigin && rawAllowFrame,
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

function ticketMatchesTuple(ticket: UnrestrictedBatchTicket, tuple: UnrestrictedBatchTuple): boolean {
  return (
    ticket.envId === tuple.envId &&
    ticket.runId === tuple.runId &&
    ticket.origin === tuple.origin &&
    ticket.frameId === tuple.frameId &&
    ticket.frameOrigin === tuple.frameOrigin &&
    ticket.frameLoaderId === tuple.frameLoaderId &&
    ticket.accountId === tuple.accountId &&
    ticket.tabId === tuple.tabId &&
    ticket.documentVersion === tuple.documentVersion &&
    ticket.space === tuple.space
  );
}

function sameFieldKindSet(a: ReadonlySet<SecretFieldKind>, b: ReadonlySet<SecretFieldKind>): boolean {
  if (a.size !== b.size) return false;
  for (const kind of a) {
    if (!b.has(kind)) return false;
  }
  return true;
}

function makeTicketKey(
  pluginId: string,
  caller: 'ui' | 'agent',
  envId: string,
  runId: string,
  batchId: string,
): string {
  return `${pluginId}\0${caller}\0${envId}\0${runId}\0${batchId}`;
}

function authoritativeRunIdOf(ctx: CapabilityContext, envId: string): string {
  const raw = ctx.deps.manager.get?.(envId)?.runtime?.runId;
  return typeof raw === 'string' ? raw.trim() : '';
}

function resolveApprovedFieldKinds(opts: ParsedSecretFillOptions): SecretFieldKind[] {
  if (opts.fieldKinds?.length) {
    if (opts.secretFieldKind && !opts.fieldKinds.includes(opts.secretFieldKind)) {
      throw Object.assign(new Error('PATH_DENIED: secretFieldKind 未包含在审批申报的 fieldKinds 中'), {
        code: 'PATH_DENIED',
      });
    }
    return [...opts.fieldKinds];
  }
  return opts.secretFieldKind ? [opts.secretFieldKind] : [];
}

export interface UnrestrictedAuthBinding {
  frameId: string;
  frameOrigin: string;
  loaderId?: string;
  assertTopAndPage: () => void;
}

async function resolvePreApprovalFrame(
  ctx: CapabilityContext,
  resolved: SecretFillTargetRef,
  controller: BrowserController,
  target: unknown,
  opts: ParsedSecretFillOptions,
  topOrigin: string,
): Promise<{ frameId: string; frameOrigin: string; loaderId: string }> {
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
      loaderId: authFrame.loaderId || '',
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
    loaderId: opts.expectedLoaderId ?? '',
  };
}

function storeBatchTicket(
  ticketKey: string,
  tuple: UnrestrictedBatchTuple,
  expiryMs: number,
  approvedFieldKinds: ReadonlySet<SecretFieldKind>,
  fieldKind: SecretFieldKind,
): void {
  const existing = unrestrictedBatchTickets.get(ticketKey);
  if (existing && Date.now() <= existing.expiryMs) {
    if (ticketMatchesTuple(existing, tuple) && sameFieldKindSet(existing.approvedFieldKinds, approvedFieldKinds)) {
      // 保留并合并已消费槽位，杜绝并发审批后完成者覆盖清空旧槽位
      existing.consumedFieldKinds.add(fieldKind);
      existing.expiryMs = Math.max(existing.expiryMs, expiryMs);
      return;
    }
    unrestrictedBatchTickets.delete(ticketKey);
  }
  unrestrictedBatchTickets.set(ticketKey, {
    ...tuple,
    expiryMs,
    approvedFieldKinds: new Set(approvedFieldKinds),
    consumedFieldKinds: new Set([fieldKind]),
  });
}

function createTopAndPageAssertion(
  ctx: CapabilityContext,
  resolved: SecretFillTargetRef,
  controller: BrowserController,
  tuple: UnrestrictedBatchTuple,
  expiryMs: number,
  ticketKey: string | undefined,
  resolveCurrentPageKey: (
    ctx: CapabilityContext,
    envId: string,
    space: SpaceId,
    explicitTabRef?: string,
    mode?: 'read' | 'write',
    allowAbsent?: boolean,
  ) => PageKey | undefined,
): () => void {
  return () => {
    if (Date.now() > expiryMs) {
      if (ticketKey) unrestrictedBatchTickets.delete(ticketKey);
      throw Object.assign(new Error('TARGET_CHANGED: 未限域填密批准已过期，请重新确认'), { code: 'TARGET_CHANGED' });
    }
    if (tuple.runId && authoritativeRunIdOf(ctx, resolved.envId) !== tuple.runId) {
      if (ticketKey) unrestrictedBatchTickets.delete(ticketKey);
      throw Object.assign(new Error('TARGET_CHANGED: 未限域填密运行代际 runId 已变化'), { code: 'TARGET_CHANGED' });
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
  };
}

export async function authorizeUnrestrictedFill(
  ctx: CapabilityContext,
  resolved: SecretFillTargetRef,
  controller: BrowserController,
  target: unknown,
  opts: ParsedSecretFillOptions,
  caller: 'ui' | 'agent',
  resolveCurrentPageKey: (
    ctx: CapabilityContext,
    envId: string,
    space: SpaceId,
    explicitTabRef?: string,
    mode?: 'read' | 'write',
    allowAbsent?: boolean,
  ) => PageKey | undefined,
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
  const authFrame = await resolvePreApprovalFrame(ctx, resolved, controller, target, opts, topOrigin);
  const runId = authoritativeRunIdOf(ctx, resolved.envId);
  const tuple: UnrestrictedBatchTuple = {
    envId: resolved.envId,
    runId,
    origin: topOrigin,
    frameId: authFrame.frameId,
    frameOrigin: authFrame.frameOrigin,
    frameLoaderId: authFrame.loaderId,
    accountId: opts.accountId ?? '<anonymous>',
    tabId: resolved.pageKey?.tabId ?? resolved.tabRef ?? '',
    documentVersion: resolved.pageKey?.documentVersion ?? -1,
    space: resolved.space,
  };
  const expiryMs = now + UNRESTRICTED_APPROVAL_TTL_MS;
  // 空 runId 或缺省 accountId/batchId/fieldKind 严禁写入或复用批票据缓存
  const ticketKey =
    runId && opts.accountId && opts.unrestrictedBatchId && opts.secretFieldKind
      ? makeTicketKey(ctx.deps.pluginId, caller, resolved.envId, runId, opts.unrestrictedBatchId)
      : undefined;
  const existingTicket = ticketKey ? unrestrictedBatchTickets.get(ticketKey) : undefined;
  const canReuse = Boolean(
    ticketKey &&
    opts.secretFieldKind &&
    existingTicket &&
    now <= existingTicket.expiryMs &&
    ticketMatchesTuple(existingTicket, tuple) &&
    existingTicket.approvedFieldKinds.has(opts.secretFieldKind) &&
    !existingTicket.consumedFieldKinds.has(opts.secretFieldKind),
  );
  if (canReuse && existingTicket && opts.secretFieldKind) {
    existingTicket.consumedFieldKinds.add(opts.secretFieldKind);
  } else {
    const approvedList = resolveApprovedFieldKinds(opts);
    const appSettings = ctx.deps.getAppSettings?.();
    await ctx.deps.approvalGate.request({
      actionKind: 'account.unrestrictedFill',
      adminCaller: caller === 'ui' ? 'trusted-ui' : 'agent-rpc',
      policy: appSettings?.pluginPolicy ?? 'ask',
      accessMode: appSettings?.accessMode ?? 'standard',
      ...(appSettings?.fullAccessOptions ? { fullAccessOptions: appSettings.fullAccessOptions } : {}),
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
        ...(approvedList.length ? { fieldKinds: approvedList } : {}),
      },
      canonicalArgs: {
        ...tuple,
        loaderId: tuple.frameLoaderId,
        secretFieldKind: opts.secretFieldKind ?? '',
      },
    });
    if (ticketKey && opts.secretFieldKind) {
      storeBatchTicket(
        ticketKey,
        tuple,
        Math.min(Date.now() + UNRESTRICTED_BATCH_TTL_MS, expiryMs),
        new Set(approvedList),
        opts.secretFieldKind,
      );
    }
  }
  return {
    frameId: authFrame.frameId,
    frameOrigin: authFrame.frameOrigin,
    ...(authFrame.loaderId ? { loaderId: authFrame.loaderId } : {}),
    assertTopAndPage: createTopAndPageAssertion(
      ctx,
      resolved,
      controller,
      tuple,
      expiryMs,
      ticketKey,
      resolveCurrentPageKey,
    ),
  };
}
