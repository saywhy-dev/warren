/**
 * 账号填充与智能匹配编排模块（从 app-service.js 拆出）。
 *
 * 独占职责：
 * - `matchAccounts` / `detectFields` / `fill` / `autoFill` 编排；
 * - 跨源 OOPIF / `sandbox` iframe / 协议降级 / 端口隔离参数透传与 Agent fail-closed；
 * - `unrestrictedBatchId` 同批单次审批绑定；
 * - TOTP 临界翻页前置等待（在首次 `host.browser.fillSecret` 与 OD-2 审批之前）；
 * - `hasCaptcha` 提交抑制与非登录 `formKind`（`signup` / `change-password`）阻断；
 * - 修复显式单字段 `fill` 越界探测多填。
 */
import {
  RESERVED_FIELD_KEYS,
  accountError,
  evaluateDomainPolicy,
  evaluateDomainRestriction,
  expandEquivalentDomains,
  extractUrlMeta,
  idOf,
  isHttpDowngradeForPolicy,
  isPlainObject,
  text,
} from './domain-policy.js';
import { canonicalOriginOf } from './host-parser.js';
import { allowAutoField, computeTotp, pickTarget, scoreAccountForTarget } from './matching.js';
import { isFullAccessOf, toPublicAccount, trustedCallerOf } from './projection.js';
import {
  listAccountRowsByDeleted,
  loadEquivalentDomains,
  recordAccountUseRow,
  rowOf,
  toAccount,
  updateAccountRow,
} from './store.js';
import { doesUrlSatisfyMatchMode } from './uri-match.js';

const FR_FILL_FIELDS = ['username', 'password'];
const FR_TOTP_ROLLOVER_THRESHOLD_SEC = 2;
const FR_TOTP_ROLLOVER_BUFFER_MS = 150;

export function projectAccountRow(host, row, caller) {
  return toPublicAccount(toAccount(row), caller, {
    host,
    domainState: evaluateDomainRestriction(row),
  });
}

export async function safePublishChanged(host, payload) {
  if (!host || !host.signal || typeof host.signal.publish !== 'function') return;
  try {
    await host.signal.publish('changed', payload);
  } catch (err) {
    console.warn('[account-manager] signal.publish failed', err);
  }
}

export async function pruneDeletedEnvIds(host, rows) {
  if (!host || !host.environment || typeof host.environment.list !== 'function') return rows;
  if (!Array.isArray(rows) || rows.length === 0) return rows;
  const hasAnyEnvIds = rows.some((row) => {
    try {
      const parsed = JSON.parse(String((row && row.env_ids) || '[]'));
      return Array.isArray(parsed) && parsed.length > 0;
    } catch (err) {
      console.warn('[account-manager] invalid env_ids JSON on row', err);
      return false;
    }
  });
  if (!hasAnyEnvIds) return rows;
  let envs;
  try {
    envs = await host.environment.list();
  } catch {
    return rows;
  }
  if (!Array.isArray(envs)) return rows;
  const alive = new Set(envs.map((env) => env && env.id).filter((id) => typeof id === 'string' && id.length > 0));
  const now = new Date().toISOString();
  const nextRows = [];
  for (const row of rows) {
    let ids;
    try {
      const parsed = JSON.parse(String((row && row.env_ids) || '[]'));
      ids = Array.isArray(parsed) ? parsed.map(String) : [];
    } catch {
      ids = [];
    }
    if (ids.length === 0) {
      nextRows.push(row);
      continue;
    }
    const filtered = ids.filter((id) => alive.has(id));
    if (filtered.length !== ids.length) {
      const serialized = JSON.stringify(filtered);
      await updateAccountRow(host, row.id, { env_ids: serialized }, now);
      nextRows.push({ ...row, env_ids: serialized });
    } else {
      nextRows.push(row);
    }
  }
  return nextRows;
}

export function resolveSpaceOption(ctx, input) {
  if (!input || input.space === undefined || input.space === null || input.space === '') return undefined;
  const space = String(input.space);
  if (space !== 'person' && space !== 'agent') {
    throw accountError('ACCOUNT_FIELD_INVALID', 'space 只能是 person 或 agent');
  }
  if (trustedCallerOf(ctx) !== 'ui' && !isFullAccessOf(ctx) && space === 'person') {
    throw accountError('SPACE_FORBIDDEN', 'agent 通道禁止操作 Person Space');
  }
  return space;
}

function frGenerateBatchId() {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function frCloneJson(val) {
  return val === undefined ? undefined : JSON.parse(JSON.stringify(val));
}

function frAttachExpectedOrigin(opts, rawUrl) {
  const origin = canonicalOriginOf(rawUrl);
  if (!origin) return;
  opts.expectedOrigin = origin;
  opts.expectedUrl = String(rawUrl).trim();
}

export function frAssertAgentNoCrossOriginOverride(caller, input, fullAccess = false) {
  if (caller === 'ui' || fullAccess || !input) return;
  if (input.allowCrossOrigin || input.allowCrossOriginPage || input.allowCrossOriginFrame) {
    throw accountError('PATH_DENIED', 'Agent 通道禁止使用跨源填充豁免参数');
  }
}

export async function matchAccounts(ctx, input) {
  const host = ctx.host;
  const caller = trustedCallerOf(ctx);
  const space = resolveSpaceOption(ctx, input);
  const environmentId = String((input && input.environmentId) || ctx.environmentId || '').trim();
  const query = text(input, 'query', 200);
  const includeDeleted = Boolean(input && input.includeDeleted === true);
  const includeUnmatched = Boolean(input && input.includeUnmatched === true);
  const limitRaw = Number((input && input.limit) || 20);
  const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(Math.floor(limitRaw), 100)) : 20;

  let targetUrl = text(input, 'url', 2000);
  const targetHostInput = text(input, 'host', 255);
  if (!targetUrl && !targetHostInput && environmentId && host.browser && typeof host.browser.info === 'function') {
    try {
      const info = await host.browser.info(environmentId, space ? { space } : undefined);
      if (info && typeof info.url === 'string') targetUrl = info.url;
    } catch (err) {
      console.warn('[account-manager] browser.info unavailable in matchAccounts', err);
    }
  }

  const targetMeta = extractUrlMeta(targetUrl || targetHostInput);
  const equivalentGroups = await loadEquivalentDomains(host);
  const rawRows = await listAccountRowsByDeleted(host, includeDeleted);
  const rows = await pruneDeletedEnvIds(host, rawRows);

  const scored = [];
  for (const row of rows) {
    const account = toAccount(row);
    const { score, reasons, protocolDowngrade } = scoreAccountForTarget(
      account,
      targetMeta,
      environmentId,
      query,
      caller,
      { equivalentGroups },
    );
    if (score <= 0 && !includeUnmatched) continue;
    scored.push({
      account: projectAccountRow(host, row, caller),
      score,
      reasons,
      protocolDowngrade: Boolean(protocolDowngrade),
      _pinned: account.pinned ? 1 : 0,
      _useCount: account.useCount,
      _lastUsedAt: account.lastUsedAt,
      _updatedAt: account.updatedAt,
      _id: account.id,
    });
  }

  scored.sort(
    (a, b) =>
      Number(a.protocolDowngrade) - Number(b.protocolDowngrade) ||
      b.score - a.score ||
      b._pinned - a._pinned ||
      b._useCount - a._useCount ||
      b._lastUsedAt.localeCompare(a._lastUsedAt) ||
      b._updatedAt.localeCompare(a._updatedAt) ||
      b._id - a._id,
  );

  return {
    url: targetUrl,
    host: targetMeta.host,
    matches: scored.slice(0, limit).map(({ account, score, reasons, protocolDowngrade }) => ({
      account,
      score,
      reasons,
      ...(protocolDowngrade ? { protocolDowngrade: true } : {}),
    })),
  };
}

function frOptionalString(obj, key) {
  return obj && typeof obj[key] === 'string' ? obj[key] : undefined;
}

async function frResolveDetectedTitle(host, environmentId, space, detected) {
  const existing = frOptionalString(detected, 'title');
  if (existing) return existing;
  if (!host.browser || typeof host.browser.info !== 'function') return '';
  try {
    const info = await host.browser.info(environmentId, space ? { space } : undefined);
    return frOptionalString(info, 'title') || '';
  } catch (err) {
    console.warn('[account-manager] browser.info unavailable in detectFields', err);
    return '';
  }
}

function frBuildDetectResponse(detected, title) {
  const fields = isPlainObject(detected && detected.fields) ? detected.fields : {};
  const step = frOptionalString(detected, 'step') || 'none';
  const captchaKind = frOptionalString(detected, 'captchaKind');
  const formKind = frOptionalString(detected, 'formKind');
  return {
    url: frOptionalString(detected, 'url') || '',
    host: frOptionalString(detected, 'host') || '',
    title,
    step,
    fields: frCloneJson(fields),
    submit: fields.submit ? frCloneJson(fields.submit) : null,
    hasOtp: Boolean(fields.totp || step === 'totp-only'),
    hasCaptcha: Boolean(detected && detected.hasCaptcha),
    ...(captchaKind ? { captchaKind } : {}),
    ...(formKind ? { formKind } : {}),
    ...(detected && isPlainObject(detected.pageKey) ? { pageKey: frCloneJson(detected.pageKey) } : {}),
    ...(Array.isArray(detected && detected.candidates) ? { candidates: frCloneJson(detected.candidates) } : {}),
  };
}

export async function detectFields(ctx, input) {
  const host = ctx.host;
  const environmentId = String((input && input.environmentId) || ctx.environmentId || '').trim();
  if (!environmentId) {
    throw accountError('ACCOUNT_NO_ENVIRONMENT', 'detectFields 需要 environmentId');
  }
  const space = resolveSpaceOption(ctx, input);
  const detected = await host.browser.detectLoginFields(environmentId, space ? { space } : undefined);
  const title = await frResolveDetectedTitle(host, environmentId, space, detected);
  return frBuildDetectResponse(detected, title);
}

function frBuildFillBaseOptions(ctx, input, rawRow, equivalentGroups) {
  const caller = trustedCallerOf(ctx);
  const fullAccess = isFullAccessOf(ctx);
  frAssertAgentNoCrossOriginOverride(caller, input, fullAccess);
  const space = resolveSpaceOption(ctx, input);
  const account = toAccount(rawRow);
  const matchMode = account.matchMode || 'auto';
  const domainPolicy = evaluateDomainPolicy(rawRow);
  if (domainPolicy.domainRestriction === 'invalid') {
    throw accountError(
      'ACCOUNT_INVALID_DOMAIN',
      '该账号域名配置无效（历史脏数据），已阻断填充；请先修正 url / urls / allowedHosts',
    );
  }
  const canCrossOrigin = caller === 'ui' || fullAccess;
  const allowCrossOriginPage =
    canCrossOrigin && Boolean(input && (input.allowCrossOrigin === true || input.allowCrossOriginPage === true));
  const allowCrossOriginFrame = canCrossOrigin && Boolean(input && input.allowCrossOriginFrame === true);

  const opts = {};
  if (space) opts.space = space;
  if (allowCrossOriginPage) opts.allowCrossOriginPage = true;
  if (allowCrossOriginFrame) opts.allowCrossOriginFrame = true;
  if (!allowCrossOriginPage && domainPolicy.domainRestriction === 'restricted') {
    const allowsEquivalent = matchMode === 'auto' || matchMode === 'baseDomain';
    const isStrictMode = matchMode === 'host' || matchMode === 'exact' || matchMode === 'startsWith';
    const effectiveDomains = allowsEquivalent
      ? expandEquivalentDomains(domainPolicy.hostAllowedDomains, equivalentGroups)
      : domainPolicy.hostAllowedDomains;
    if (effectiveDomains.length > 0) {
      opts.allowedDomains = effectiveDomains;
    }
    if (isStrictMode) {
      opts.strictOriginOnly = true;
    }
    if (domainPolicy.allowedOrigins.length > 0) {
      const partnerDomains = allowsEquivalent
        ? effectiveDomains.filter((d) => !domainPolicy.hostAllowedDomains.includes(d))
        : [];
      const allHttps = domainPolicy.httpsEntries.length > 0 && domainPolicy.httpEntries.length === 0;
      if (allowsEquivalent && partnerDomains.length > 0 && allHttps) {
        opts.allowedOrigins = [
          ...new Set([...domainPolicy.allowedOrigins, ...partnerDomains.map((d) => `https://${d}`)]),
        ];
        opts.blockHttpDowngrade = true;
      } else {
        opts.allowedOrigins = domainPolicy.allowedOrigins;
      }
    }
  }
  return { opts, space, domainPolicy, matchMode, allowCrossOriginPage, allowCrossOriginFrame };
}

async function frResolveFillRequestContext(ctx, input) {
  const host = ctx.host;
  const caller = trustedCallerOf(ctx);
  frAssertAgentNoCrossOriginOverride(caller, input, isFullAccessOf(ctx));
  const id = idOf(input);
  const environmentId = String((input && input.environmentId) || ctx.environmentId || '').trim();
  if (!environmentId) {
    throw accountError('ACCOUNT_NO_ENVIRONMENT', 'fill 需要 environmentId');
  }
  const hasExplicitFields = Boolean(input && input.fields !== undefined);
  const requested = (input && isPlainObject(input.fields) ? input.fields : {}) || {};
  const explicitKeys = Object.keys(requested);
  const autoDetectRequested = Boolean(input && input.autoDetect === true);

  if (hasExplicitFields && explicitKeys.length === 0 && !autoDetectRequested) {
    throw accountError('ACCOUNT_NO_FIELDS', 'fill 需要 fields: { username?: target, password?: target }');
  }

  const row = await rowOf(host, id);
  const account = toAccount(row);
  const equivalentGroups = await loadEquivalentDomains(host);
  const {
    opts: fillOpts,
    space,
    domainPolicy,
    matchMode,
    allowCrossOriginPage,
  } = frBuildFillBaseOptions(ctx, input, row, equivalentGroups);
  const submitRequested = Boolean(input && input.submit === true);
  const isExplicitOnly = hasExplicitFields && explicitKeys.length > 0 && !autoDetectRequested;
  return {
    host,
    id,
    environmentId,
    account,
    equivalentGroups,
    matchMode,
    fillOpts,
    space,
    domainPolicy,
    allowCrossOriginPage,
    requested,
    hasExplicitFields,
    autoDetectRequested,
    isExplicitOnly,
    submitRequested,
    batchId: frGenerateBatchId(),
    waitFreshTotp: !(input && input.waitFreshTotp === false),
  };
}

function frShouldAutoDetectLoginFields(fillCtx) {
  const { account, requested, isExplicitOnly, autoDetectRequested, submitRequested } = fillCtx;
  if (autoDetectRequested) return true;
  if (isExplicitOnly) {
    // 修复 A-05 #4：显式传了非空 fields 且未请求 autoDetect 时，绝不越界探测其他凭据字段
    return Boolean(submitRequested && !requested.submit && !account.selectors.submit);
  }
  return true;
}

async function frRunFieldDetectionForFill(fillCtx) {
  const { host, environmentId, space, hasExplicitFields, autoDetectRequested, submitRequested } = fillCtx;
  if (!frShouldAutoDetectLoginFields(fillCtx)) return undefined;
  if (!host.browser || typeof host.browser.detectLoginFields !== 'function') return undefined;
  const detectOpts = space ? { space } : undefined;
  if (!hasExplicitFields || autoDetectRequested || submitRequested) {
    return host.browser.detectLoginFields(environmentId, detectOpts);
  }
  try {
    return await host.browser.detectLoginFields(environmentId, detectOpts);
  } catch (err) {
    console.warn('[account-manager] optional detectLoginFields failed', err);
    return undefined;
  }
}

async function frResolveOriginAndPageKeyForFill(fillCtx, detected, lockedPageKey) {
  const { host, environmentId, fillOpts, space } = fillCtx;
  if (detected && typeof detected.url === 'string' && detected.url) {
    frAttachExpectedOrigin(fillOpts, detected.url);
    return lockedPageKey;
  }
  if (!host.browser || typeof host.browser.info !== 'function') return lockedPageKey;
  try {
    const info = await host.browser.info(environmentId, space ? { space } : undefined);
    if (info && typeof info.url === 'string') frAttachExpectedOrigin(fillOpts, info.url);
    if (!lockedPageKey && info && isPlainObject(info.pageKey)) {
      const nextKey = { ...info.pageKey };
      fillOpts.expectedKey = nextKey;
      return nextKey;
    }
  } catch (err) {
    console.warn('[account-manager] optional browser.info failed in fill', err);
  }
  return lockedPageKey;
}

function frAssertOrAdoptPageKey(lockedPageKey, nextPageKey, fillOpts) {
  if (!isPlainObject(nextPageKey)) return lockedPageKey;
  if (!lockedPageKey) {
    const adopted = { ...nextPageKey };
    fillOpts.expectedKey = adopted;
    return adopted;
  }
  for (const field of ['envId', 'runId', 'spaceId', 'tabId', 'documentVersion', 'frameScope']) {
    if (lockedPageKey[field] !== undefined && nextPageKey[field] !== lockedPageKey[field]) {
      throw accountError('TARGET_CHANGED', 'TARGET_CHANGED: 登录页面代际已变化，请重新 detectFields');
    }
  }
  return lockedPageKey;
}

async function frDetectAndLockFillTarget(fillCtx, input) {
  const { account, fillOpts, domainPolicy, matchMode, equivalentGroups, allowCrossOriginPage } = fillCtx;
  const detected = await frRunFieldDetectionForFill(fillCtx);
  let lockedPageKey = input && isPlainObject(input.expectedKey) ? { ...input.expectedKey } : undefined;
  if (lockedPageKey) fillOpts.expectedKey = lockedPageKey;

  lockedPageKey = await frResolveOriginAndPageKeyForFill(fillCtx, detected, lockedPageKey);
  if (detected && isPlainObject(detected.pageKey)) {
    lockedPageKey = frAssertOrAdoptPageKey(lockedPageKey, detected.pageKey, fillOpts);
  }
  const targetUrlForPolicy = fillOpts.expectedUrl || fillOpts.expectedOrigin || '';
  if (
    !allowCrossOriginPage &&
    fillOpts.expectedOrigin &&
    isHttpDowngradeForPolicy(fillOpts.expectedOrigin, domainPolicy, equivalentGroups)
  ) {
    fillOpts.blockHttpDowngrade = true;
  }
  if (
    !allowCrossOriginPage &&
    domainPolicy.domainRestriction === 'restricted' &&
    (matchMode === 'host' || matchMode === 'exact' || matchMode === 'startsWith')
  ) {
    if (!targetUrlForPolicy) {
      throw accountError(
        'PATH_DENIED',
        `ACCOUNT_DOMAIN_MISMATCH: 无法获取当前页面 URL，已阻断严格 matchMode=${matchMode} 账号填充（fail-closed）`,
      );
    }
    if (!doesUrlSatisfyMatchMode(account, targetUrlForPolicy, matchMode, equivalentGroups)) {
      throw accountError(
        'PATH_DENIED',
        `ACCOUNT_DOMAIN_MISMATCH: 当前页面来源或路径不满足账号 matchMode=${matchMode} 严格匹配约束（${fillOpts.expectedOrigin || targetUrlForPolicy}）`,
      );
    }
  }
  const detectedFields = detected && isPlainObject(detected.fields) ? detected.fields : {};
  const detectedStep = detected && typeof detected.step === 'string' ? detected.step : '';
  return { detected, detectedFields, detectedStep, lockedPageKey };
}

function frFormatExtraSecretFieldKind(extraKey) {
  if (/^[A-Za-z0-9_.:-]{1,64}$/.test(extraKey)) {
    return `extra:${extraKey}`;
  }
  let hash = 2166136261;
  for (let i = 0; i < extraKey.length; i += 1) {
    hash ^= extraKey.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const slug =
    extraKey
      .replace(/[^A-Za-z0-9_.-]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 48) || 'field';
  return `extra:${slug}-${(hash >>> 0).toString(16)}`;
}

function frBuildPlannedFields(fillCtx, targetCtx) {
  const { id, account, requested, isExplicitOnly } = fillCtx;
  const { detectedFields, detectedStep } = targetCtx;
  const extraReq = isPlainObject(requested.extra) ? requested.extra : {};
  const extraSelectors = isPlainObject(account.selectors.extra) ? account.selectors.extra : {};
  const plans = [];

  const pushPlan = (
    fieldName,
    secretFieldKind,
    explicitTarget,
    savedOrDetectedTarget,
    detectedField,
    value,
    rawDetected,
  ) => {
    const isExplicit = Boolean(explicitTarget);
    const target = isExplicitOnly ? explicitTarget : explicitTarget || savedOrDetectedTarget;
    if (!target) return;
    if (detectedField && detectedField.isSandboxed === true && !isExplicit) {
      throw accountError('SANDBOX_FRAME_DENIED', '禁止向 sandbox iframe 填充凭据');
    }
    if (detectedField && detectedField.isSandboxed === true && isExplicit && detectedField.target === explicitTarget) {
      throw accountError('SANDBOX_FRAME_DENIED', '禁止向 sandbox iframe 填充凭据');
    }
    if (!value && secretFieldKind !== 'totp') {
      if (isExplicit) throw accountError('ACCOUNT_FIELD_MISSING', `账号 ${id} 没有 ${fieldName}`);
      return;
    }
    if (secretFieldKind === 'totp' && !account.totpSecret) {
      if (isExplicit) throw accountError('ACCOUNT_FIELD_MISSING', `账号 ${id} 没有 totpSecret`);
      return;
    }
    plans.push({
      fieldName,
      secretFieldKind,
      target,
      value,
      detectedField: !isExplicit && !savedOrDetectedTarget ? detectedField : undefined,
      rawDetectedField: !isExplicit ? (rawDetected ?? detectedField) : undefined,
      usedSavedSelector: Boolean(!isExplicit && account.selectors[fieldName]),
    });
  };

  for (const field of FR_FILL_FIELDS) {
    const explicitTarget = requested[field];
    const autoTarget =
      !isExplicitOnly && allowAutoField(detectedStep, field)
        ? pickTarget(undefined, account.selectors[field], detectedFields[field])
        : undefined;
    const usedDetected = !explicitTarget && !account.selectors[field] ? detectedFields[field] : undefined;
    if (usedDetected && usedDetected.isSandboxed === true) {
      throw accountError('SANDBOX_FRAME_DENIED', '禁止向 sandbox iframe 填充凭据');
    }
    pushPlan(
      field,
      field,
      explicitTarget,
      autoTarget,
      usedDetected,
      account[field],
      !explicitTarget ? detectedFields[field] : undefined,
    );
  }

  for (const [extraKey, extraVal] of Object.entries(account.extraFields)) {
    if (RESERVED_FIELD_KEYS.has(extraKey)) continue;
    const explicitTarget = requested[extraKey] ?? requested[`extra:${extraKey}`] ?? extraReq[extraKey];
    const savedTarget =
      !isExplicitOnly && allowAutoField(detectedStep, 'extra')
        ? (account.selectors[extraKey] ?? account.selectors[`extra:${extraKey}`] ?? extraSelectors[extraKey])
        : undefined;
    pushPlan(
      extraKey,
      frFormatExtraSecretFieldKind(extraKey),
      explicitTarget,
      savedTarget,
      undefined,
      extraVal,
      undefined,
    );
  }

  const explicitTotpTarget = requested.totp;
  const autoTotpTarget =
    !isExplicitOnly && allowAutoField(detectedStep, 'totp')
      ? pickTarget(undefined, account.selectors.totp, detectedFields.totp)
      : undefined;
  const usedTotpDetected = !explicitTotpTarget && !account.selectors.totp ? detectedFields.totp : undefined;
  if (usedTotpDetected && usedTotpDetected.isSandboxed === true) {
    throw accountError('SANDBOX_FRAME_DENIED', '禁止向 sandbox iframe 填充凭据');
  }
  pushPlan(
    'totp',
    'totp',
    explicitTotpTarget,
    autoTotpTarget,
    usedTotpDetected,
    '',
    !explicitTotpTarget ? detectedFields.totp : undefined,
  );

  return plans;
}

async function frWaitFreshTotpIfNeeded(fillCtx, targetCtx, plans) {
  const { host, environmentId, space, account, fillOpts, waitFreshTotp } = fillCtx;
  if (!waitFreshTotp || !account.totpSecret) return null;
  const hasTotpPlan = plans.some((p) => p.secretFieldKind === 'totp');
  if (!hasTotpPlan) return null;

  const initial = computeTotp(account.totpSecret, Date.now());
  if (initial.remainingSeconds > FR_TOTP_ROLLOVER_THRESHOLD_SEC) {
    return initial.code;
  }

  const waitMs = initial.remainingSeconds * 1000 + FR_TOTP_ROLLOVER_BUFFER_MS;
  await new Promise((resolve) => {
    setTimeout(resolve, waitMs);
  });

  // 等待新周期后、首次 fillSecret / OD-2 审批前强制复核 origin 与 pageKey
  const opts = space ? { space } : undefined;
  if (host.browser && typeof host.browser.info === 'function') {
    const info = await host.browser.info(environmentId, opts);
    if (fillOpts.expectedOrigin && info && typeof info.url === 'string') {
      const latestOrigin = canonicalOriginOf(info.url);
      if (!latestOrigin || latestOrigin !== fillOpts.expectedOrigin) {
        throw accountError('PATH_DENIED', '等待新 TOTP 周期期间页面来源已变化（TOCTOU）');
      }
    }
    if (targetCtx.lockedPageKey && info && isPlainObject(info.pageKey)) {
      frAssertOrAdoptPageKey(targetCtx.lockedPageKey, info.pageKey, fillOpts);
    }
  } else if (host.browser && typeof host.browser.detectLoginFields === 'function') {
    const latestDetected = await host.browser.detectLoginFields(environmentId, opts);
    if (fillOpts.expectedOrigin && latestDetected && typeof latestDetected.url === 'string') {
      const latestOrigin = canonicalOriginOf(latestDetected.url);
      if (!latestOrigin || latestOrigin !== fillOpts.expectedOrigin) {
        throw accountError('PATH_DENIED', '等待新 TOTP 周期期间页面来源已变化（TOCTOU）');
      }
    }
    if (targetCtx.lockedPageKey && latestDetected && isPlainObject(latestDetected.pageKey)) {
      frAssertOrAdoptPageKey(targetCtx.lockedPageKey, latestDetected.pageKey, fillOpts);
    }
  }

  return computeTotp(account.totpSecret, Date.now()).code;
}

function frBuildPerFieldOptions(fillCtx, plan, fieldKinds) {
  const { account, fillOpts, batchId } = fillCtx;
  const perFieldOpts = {
    ...fillOpts,
    accountId: String(account.id),
    accountName: account.name,
    unrestrictedBatchId: batchId,
    secretFieldKind: plan.secretFieldKind,
    fieldKinds,
  };
  const df = plan.rawDetectedField;
  if (df) {
    const selectorMatches = !plan.usedSavedSelector || df.target === plan.target || df.selector === plan.target;
    if (selectorMatches) {
      if (typeof df.frameId === 'string' && df.frameId) perFieldOpts.expectedFrameId = df.frameId;
      if (typeof df.frameOrigin === 'string' && df.frameOrigin) perFieldOpts.expectedFrameOrigin = df.frameOrigin;
      if (Array.isArray(df.segmentedTargets) && df.segmentedTargets.length >= 4) {
        perFieldOpts.segmentedTargets = df.segmentedTargets;
      }
    }
    if (df.readOnlyAntiAutofill === true) perFieldOpts.readOnlyAntiAutofill = true;
  }
  return perFieldOpts;
}

async function frExecutePlannedFills(fillCtx, targetCtx, plans, freshTotpCode) {
  const { host, id, environmentId } = fillCtx;
  const { detected } = targetCtx;
  const hasCaptcha = Boolean(detected && detected.hasCaptcha);
  if (!plans.length) {
    if (hasCaptcha) return [];
    throw accountError('ACCOUNT_NO_FIELDS', 'fill 需要 fields: { username?: target, password?: target }');
  }

  const fieldKinds = [...new Set(plans.map((p) => p.secretFieldKind))];
  const filled = [];
  for (const plan of plans) {
    const value =
      plan.secretFieldKind === 'totp'
        ? freshTotpCode || computeTotp(fillCtx.account.totpSecret, Date.now()).code
        : plan.value;
    const perFieldOpts = frBuildPerFieldOptions(fillCtx, plan, fieldKinds);
    await host.browser.fillSecret(environmentId, plan.target, value, perFieldOpts);
    filled.push(plan.fieldName);
  }
  if (!filled.length && !hasCaptcha) {
    throw accountError('ACCOUNT_NO_FIELDS', `账号 ${id} 没有可填充字段`);
  }
  return filled;
}

async function frSubmitAndFinalizeFill(fillCtx, targetCtx, filled, input) {
  const { host, id, environmentId, account, space, requested, submitRequested } = fillCtx;
  const { detected, detectedFields, lockedPageKey } = targetCtx;
  const hasCaptcha = Boolean(detected && detected.hasCaptcha);
  const captchaKind = typeof (detected && detected.captchaKind) === 'string' ? detected.captchaKind : undefined;

  let submitted;
  if (submitRequested) {
    if (hasCaptcha) {
      submitted = false;
    } else {
      const submitTarget = pickTarget(requested.submit, account.selectors.submit, detectedFields.submit);
      if (submitTarget && host.browser && typeof host.browser.click === 'function') {
        const clickOpts = {
          environmentId,
          ...(space ? { space } : {}),
          ...(lockedPageKey ? { expectedKey: lockedPageKey } : {}),
          ...(input && input.noWaitAfter !== undefined ? { noWaitAfter: Boolean(input.noWaitAfter) } : {}),
        };
        await host.browser.click(submitTarget, clickOpts);
        submitted = true;
      } else {
        submitted = false;
      }
    }
  }

  if (filled.length > 0) {
    await recordAccountUseRow(host, id, new Date().toISOString());
    await safePublishChanged(host, { action: 'fill', id });
  }

  return {
    filled,
    id,
    ...(submitted !== undefined ? { submitted } : {}),
    ...(detected && detected.step ? { step: String(detected.step) } : {}),
    ...(hasCaptcha ? { hasCaptcha: true, pausedReason: 'captcha' } : {}),
    ...(hasCaptcha && captchaKind ? { captchaKind } : {}),
    ...(account.manualVerificationHint ? { manualVerificationHint: account.manualVerificationHint } : {}),
  };
}

export async function fill(ctx, input) {
  const fillCtx = await frResolveFillRequestContext(ctx, input);
  const targetCtx = await frDetectAndLockFillTarget(fillCtx, input);
  const plans = frBuildPlannedFields(fillCtx, targetCtx);
  const freshTotpCode = await frWaitFreshTotpIfNeeded(fillCtx, targetCtx, plans);
  const filled = await frExecutePlannedFills(fillCtx, targetCtx, plans, freshTotpCode);
  return frSubmitAndFinalizeFill(fillCtx, targetCtx, filled, input);
}

async function frAssertAutoFillLoginForm(host, environmentId, space) {
  if (!host.browser || typeof host.browser.detectLoginFields !== 'function') return;
  try {
    const preDetect = await host.browser.detectLoginFields(environmentId, space ? { space } : undefined);
    if (preDetect && (preDetect.formKind === 'signup' || preDetect.formKind === 'change-password')) {
      throw accountError(
        'ACCOUNT_FORM_NOT_LOGIN',
        `当前页面为「${preDetect.formKind === 'signup' ? '注册' : '修改密码'}」表单，已阻断自动填充`,
      );
    }
  } catch (err) {
    if (err && err.code === 'ACCOUNT_FORM_NOT_LOGIN') throw err;
    console.warn('[account-manager] autoFill pre-detect skipped', err);
  }
}

export async function autoFill(ctx, input) {
  const caller = trustedCallerOf(ctx);
  frAssertAgentNoCrossOriginOverride(caller, input, isFullAccessOf(ctx));
  const environmentId = String((input && input.environmentId) || ctx.environmentId || '').trim();
  if (!environmentId) {
    throw accountError('ACCOUNT_NO_ENVIRONMENT', 'autoFill 需要 environmentId');
  }
  const space = resolveSpaceOption(ctx, input);
  await frAssertAutoFillLoginForm(ctx.host, environmentId, space);

  let targetId = input && input.id !== undefined ? idOf(input) : undefined;
  let matchedSummary;

  if (!targetId) {
    const matchRes = await matchAccounts(ctx, { environmentId, space, limit: 20 });
    // 安全铁律：unrestricted 账号、matchMode=never 与 HTTPS→HTTP 降级账号绝不得在未指定 id 的 autoFill 中被自动选中
    const eligible = matchRes.matches.filter(
      (m) =>
        m.score > 0 &&
        m.account.domainRestriction === 'restricted' &&
        !m.protocolDowngrade &&
        m.account.matchMode !== 'never',
    );
    if (!eligible.length) {
      const hasDowngrade = matchRes.matches.some((m) => m.protocolDowngrade);
      throw accountError(
        'ACCOUNT_NO_MATCH',
        hasDowngrade
          ? `当前 HTTP 明文页面（${matchRes.host || matchRes.url || environmentId}）存在仅绑定 HTTPS 的账号，已阻断降级自动填充`
          : `当前页面（${matchRes.host || matchRes.url || environmentId}）没有匹配的受限账号`,
      );
    }
    const top = eligible[0];
    const pickBest = Boolean(input && input.pickBest === true);
    if (!pickBest && eligible.length > 1) {
      const competing = eligible.filter((m) => m.score >= Math.max(60, top.score - 30));
      if (competing.length > 1) {
        const desc = competing
          .slice(0, 5)
          .map((m) => `id=${m.account.id}(${m.account.name}, ${m.account.usernameHint || '-'})`)
          .join(', ');
        throw accountError('ACCOUNT_AMBIGUOUS', `当前页面匹配到多个候选账号，请指定 id 或传 pickBest=true：${desc}`, {
          candidates: competing.map((m) => ({
            id: m.account.id,
            name: m.account.name,
            usernameHint: m.account.usernameHint,
            score: m.score,
          })),
        });
      }
    }
    targetId = top.account.id;
    matchedSummary = {
      matchedAccount: top.account,
      matchScore: top.score,
    };
  }

  const fillResult = await fill(ctx, {
    ...input,
    id: targetId,
    environmentId,
    autoDetect: true,
  });
  return {
    ...fillResult,
    ...matchedSummary,
  };
}
