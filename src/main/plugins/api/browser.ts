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
import { assertSecretDomain, fillSecretInto } from '../../browser/fill-secret.ts';
import { authorizeUnrestrictedFill, secretFillOptionsOf, type UnrestrictedAuthBinding } from './browser-secret-auth.ts';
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
  const fullAccess = ctx.deps.getAppSettings?.()?.accessMode === 'full-access';
  if (ctx.caller() !== 'ui' && !fullAccess) {
    if (parsed.space === 'person' || expectedSpace === 'person') spaceForbidden();
    return 'agent';
  }
  if (parsed.space && expectedSpace && parsed.space !== expectedSpace) {
    targetChanged('TARGET_CHANGED: space 与 expectedKey.spaceId 不一致');
  }
  if (parsed.space) return parsed.space;
  if (expectedSpace) return expectedSpace;
  if (ctx.caller() !== 'ui') return 'agent';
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
      const allowAgentCrossOrigin = ctx.deps.getAppSettings?.()?.accessMode === 'full-access';
      const opts = secretFillOptionsOf(
        options,
        caller,
        (type, message) => ctx.deps.record(type, message),
        allowAgentCrossOrigin,
      );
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
        unrestrictedBinding = await authorizeUnrestrictedFill(
          ctx,
          resolved,
          controller,
          target,
          opts,
          caller,
          resolveCurrentPageKey,
        );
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
