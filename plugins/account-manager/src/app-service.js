/**
 * 账号管理插件应用服务编排层。
 *
 * 独占职责：
 * - CRUD、回收站、置顶、选择器保存、智能匹配、字段探测、fill/autoFill、reveal、totpCode、导入导出用例编排；
 * - 跨站 expectedOrigin / expectedUrl 防 TOCTOU 掉包；
 * - 无秘密审计事件、日志与 changed 信号广播。
 */
import {
  RESERVED_FIELD_KEYS,
  accountError,
  evaluateDomainRestriction,
  extractUrlMeta,
  idOf,
  isPlainObject,
  normalizeExtraFieldsInput,
  normalizeSelectorTarget,
  normalizeSelectorsInput,
  raw,
  required,
  stringArray,
  text,
  validateDomainArrayInput,
  validateDomainFieldValue,
} from './domain-policy.js';
import {
  allowAutoField,
  computeTotp,
  dedupeKeyFor,
  parseImportItems,
  parseTotpConfig,
  pickTarget,
  scoreAccountForTarget,
} from './matching.js';
import { toPublicAccount, trustedCallerOf } from './projection.js';
import {
  deleteAccountRow,
  insertAccountRow,
  listAccountRowsByDeleted,
  overwriteAccountRow,
  parseSelectors,
  purgeDeletedAccountRows,
  queryAccountRows,
  recordAccountUseRow,
  restoreAccountRow,
  rowOf,
  saveSelectorsRow,
  setPinnedRow,
  toAccount,
  trashAccountRow,
  updateAccountRow,
  withImportTransaction,
} from './store.js';

const FILL_FIELDS = ['username', 'password'];

function projectAccountRow(host, row, caller) {
  return toPublicAccount(toAccount(row), caller, {
    host,
    domainState: evaluateDomainRestriction(row),
  });
}

async function safePublishChanged(host, payload) {
  if (!host || !host.signal || typeof host.signal.publish !== 'function') return;
  try {
    await host.signal.publish('changed', payload);
  } catch (err) {
    console.warn('[account-manager] signal.publish failed', err);
  }
}

async function safeEmitEvent(host, type, message) {
  if (!host || !host.events || typeof host.events.emit !== 'function') return;
  try {
    await host.events.emit(type, message);
  } catch (err) {
    console.warn('[account-manager] events.emit failed', err);
  }
}

async function safeLogInfo(host, message) {
  if (!host || !host.log || typeof host.log.info !== 'function') return;
  try {
    await host.log.info(message);
  } catch (err) {
    console.warn('[account-manager] log.info failed', err);
  }
}

function buildValidatedRecord(input) {
  const totpSecret = text(input, 'totpSecret', 1000);
  if (totpSecret) parseTotpConfig(totpSecret);
  return {
    name: required(input, 'name', 200),
    url: validateDomainFieldValue(input, 'url', 2000, 'url'),
    urls: validateDomainArrayInput(input, 'urls', 50, 2000, 'url') || '[]',
    username: text(input, 'username', 500),
    // 密码不能 trim：首尾空格也是密码的一部分
    password: raw(input, 'password', 4096),
    totp_secret: totpSecret,
    extra_fields: normalizeExtraFieldsInput(input && input.extraFields) || '{}',
    note: text(input, 'note', 20000),
    tags: text(input, 'tags', 500),
    display_aliases: stringArray(input, 'displayAliases', 50, 200) || '[]',
    app_hints: stringArray(input, 'appHints', 50, 500) || '[]',
    manual_verification_hint: text(input, 'manualVerificationHint', 1000),
    selectors: normalizeSelectorsInput(input && input.selectors) || '{}',
    allowed_hosts: validateDomainArrayInput(input, 'allowedHosts', 50, 255, 'host') || '[]',
    env_ids: stringArray(input, 'envIds', 50, 128) || '[]',
    pinned: input && input.pinned === true ? 1 : 0,
  };
}

async function pruneDeletedEnvIds(host, rows) {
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

export async function listAccounts(ctx, input) {
  const host = ctx.host;
  const caller = trustedCallerOf(ctx);
  const query = text(input, 'query', 200);
  const tag = text(input, 'tag', 100);
  const rawRows = await queryAccountRows(host, {
    query,
    tag,
    onlyDeleted: Boolean(input && input.onlyDeleted === true),
    includeDeleted: Boolean(input && input.includeDeleted === true),
    pinnedFirst: !(input && input.pinnedFirst === false),
    sortBy: String((input && input.sortBy) || 'updated'),
    // Agent 通道不把明文 username 纳入搜索条件，防侧信道探测用户名
    includeUsernameInSearch: caller === 'ui',
  });
  const rows = await pruneDeletedEnvIds(host, rawRows);
  return { accounts: rows.map((row) => projectAccountRow(host, row, caller)) };
}

export async function create(ctx, input) {
  const host = ctx.host;
  const now = new Date().toISOString();
  const account = buildValidatedRecord(input);
  const createdId = await insertAccountRow(host, account, now);
  await safePublishChanged(host, { action: 'create', ...(createdId ? { id: createdId } : {}) });
  return {
    ...(await listAccounts(ctx, {})),
    created: account.name,
    ...(createdId ? { id: createdId } : {}),
  };
}

export async function update(ctx, input) {
  const host = ctx.host;
  const caller = trustedCallerOf(ctx);
  const id = idOf(input);
  const existingRow = await rowOf(host, id);
  const beforeDomainState = evaluateDomainRestriction(existingRow);
  const domainFieldTouched = Boolean(
    input && (input.url !== undefined || input.urls !== undefined || input.allowedHosts !== undefined),
  );
  // Agent-first：域名绑定（url / urls / allowedHosts）允许 Agent 自行维护，但必须通过严格校验并记录无秘密审计摘要。
  const columnValues = {};
  let validatedUrl;
  for (const [key, max] of [
    ['name', 200],
    ['url', 2000],
    ['username', 500],
    ['password', 4096],
    ['note', 20000],
    ['tags', 500],
  ]) {
    if (!input || input[key] === undefined) continue;
    let value;
    if (key === 'name') {
      value = required(input, key, max);
    } else if (key === 'password') {
      value = raw(input, key, max);
    } else if (key === 'url') {
      validatedUrl = validateDomainFieldValue(input, key, max, 'url');
      value = validatedUrl;
    } else {
      value = text(input, key, max);
    }
    columnValues[key] = value;
  }
  if (input && input.totpSecret !== undefined) {
    const totpSecret = text(input, 'totpSecret', 1000);
    if (totpSecret) parseTotpConfig(totpSecret);
    columnValues.totp_secret = totpSecret;
  }
  const validatedUrls = validateDomainArrayInput(input, 'urls', 50, 2000, 'url');
  const validatedAllowedHosts = validateDomainArrayInput(input, 'allowedHosts', 50, 255, 'host');
  const columnFor = {
    urls: ['urls', validatedUrls],
    extraFields: ['extra_fields', normalizeExtraFieldsInput(input && input.extraFields)],
    displayAliases: ['display_aliases', stringArray(input, 'displayAliases', 50, 200)],
    appHints: ['app_hints', stringArray(input, 'appHints', 50, 500)],
    manualVerificationHint: ['manual_verification_hint', text(input, 'manualVerificationHint', 1000)],
    selectors: ['selectors', normalizeSelectorsInput(input && input.selectors)],
    allowedHosts: ['allowed_hosts', validatedAllowedHosts],
    envIds: ['env_ids', stringArray(input, 'envIds', 50, 128)],
    pinned: ['pinned', input && input.pinned === undefined ? undefined : input.pinned === true ? 1 : 0],
  };
  for (const [key, [column, value]] of Object.entries(columnFor)) {
    if (!input || input[key] === undefined) continue;
    columnValues[column] = value;
  }
  await updateAccountRow(host, id, columnValues, new Date().toISOString());

  let nextDomainState;
  if (domainFieldTouched) {
    const nextRow = {
      url: input.url !== undefined ? validatedUrl : existingRow.url,
      urls: validatedUrls !== undefined ? validatedUrls : existingRow.urls,
      allowed_hosts: validatedAllowedHosts !== undefined ? validatedAllowedHosts : existingRow.allowed_hosts,
    };
    nextDomainState = evaluateDomainRestriction(nextRow);
    if (caller !== 'ui') {
      const auditSummary = {
        id,
        caller,
        beforeRestriction: beforeDomainState.domainRestriction,
        afterRestriction: nextDomainState.domainRestriction,
        beforeAllowedDomains: beforeDomainState.allowedDomains,
        afterAllowedDomains: nextDomainState.allowedDomains,
      };
      await safeEmitEvent(host, 'account.domainUpdated', JSON.stringify(auditSummary));
      await safeLogInfo(host, `[account.domainUpdated] ${JSON.stringify(auditSummary)}`);
    }
  }
  await safePublishChanged(host, {
    action: 'update',
    id,
    ...(nextDomainState ? { domainRestriction: nextDomainState.domainRestriction } : {}),
  });
  return listAccounts(ctx, {});
}

export async function trash(ctx, input) {
  const host = ctx.host;
  const id = idOf(input);
  await rowOf(host, id);
  await trashAccountRow(host, id, new Date().toISOString());
  await safePublishChanged(host, { action: 'trash', id });
  return { ...(await listAccounts(ctx, {})), trashed: id };
}

export async function remove(ctx, input) {
  const host = ctx.host;
  const id = idOf(input);
  if (input && input.soft === true) {
    return trash(ctx, input);
  }
  await deleteAccountRow(host, id);
  await safePublishChanged(host, { action: 'remove', id });
  return listAccounts(ctx, {});
}

export async function restore(ctx, input) {
  const host = ctx.host;
  const id = idOf(input);
  await rowOf(host, id);
  await restoreAccountRow(host, id, new Date().toISOString());
  await safePublishChanged(host, { action: 'restore', id });
  return { ...(await listAccounts(ctx, {})), restored: id };
}

export async function purge(ctx, input) {
  const host = ctx.host;
  if (input && input.all === true) {
    const purgedCount = await purgeDeletedAccountRows(host);
    await safePublishChanged(host, { action: 'purge', all: true });
    return { ...(await listAccounts(ctx, { includeDeleted: true })), purgedCount };
  }
  const id = idOf(input);
  await rowOf(host, id);
  await deleteAccountRow(host, id);
  await safePublishChanged(host, { action: 'purge', id });
  return { ...(await listAccounts(ctx, {})), purged: id };
}

export async function togglePin(ctx, input) {
  const host = ctx.host;
  const id = idOf(input);
  const row = await rowOf(host, id);
  const next = input && typeof input.pinned === 'boolean' ? (input.pinned ? 1 : 0) : row.pinned ? 0 : 1;
  await setPinnedRow(host, id, next, new Date().toISOString());
  await safePublishChanged(host, { action: 'togglePin', id, pinned: Boolean(next) });
  return { ...(await listAccounts(ctx, {})), id, pinned: Boolean(next) };
}

export async function saveSelectors(ctx, input) {
  const host = ctx.host;
  const id = idOf(input);
  const row = await rowOf(host, id);
  if (!input || !isPlainObject(input.selectors)) {
    throw accountError('ACCOUNT_FIELD_INVALID', 'saveSelectors 需要 selectors 对象');
  }
  const existing = input.replace === true ? {} : parseSelectors(row.selectors);
  const merged = { ...existing };
  for (const [k, v] of Object.entries(input.selectors)) {
    const key = String(k || '').trim();
    if (!key || key.length > 100) throw accountError('ACCOUNT_FIELD_INVALID', '选择器键名非法');
    if (v === null || v === undefined || v === '') {
      delete merged[key];
    } else {
      merged[key] = normalizeSelectorTarget(v, key);
    }
  }
  const serialized = normalizeSelectorsInput(merged);
  await saveSelectorsRow(host, id, serialized, new Date().toISOString());
  await safePublishChanged(host, { action: 'saveSelectors', id });
  const updatedRow = await rowOf(host, id);
  return { account: projectAccountRow(host, updatedRow, trustedCallerOf(ctx)) };
}

export async function get(ctx, input) {
  const rawRow = await rowOf(ctx.host, idOf(input));
  const [row] = await pruneDeletedEnvIds(ctx.host, [rawRow]);
  return { account: projectAccountRow(ctx.host, row, trustedCallerOf(ctx)) };
}

/** 明文导出必须由调用方显式确认（人工备份场景），避免 agent 顺手把全库打进上下文。 */
function requirePlaintextConfirm(input) {
  if (String((input && input.confirm) || '') === 'plaintext') return;
  throw accountError(
    'ACCOUNT_EXPORT_CONFIRM_REQUIRED',
    `导出明文需要 --input='{"confirm":"plaintext"}'（仅供人工备份）`,
  );
}

export async function exportAccounts(ctx, input) {
  if (trustedCallerOf(ctx) !== 'ui') {
    throw accountError('ACCOUNT_EXPORT_UI_ONLY', 'export 只对插件界面开放（禁止 agent 通道导出明文凭据）');
  }
  requirePlaintextConfirm(input);
  const includeDeleted = Boolean(input && input.includeDeleted === true);
  const rows = await listAccountRowsByDeleted(ctx.host, includeDeleted, 'id');
  return {
    version: 2,
    exportedAt: new Date().toISOString(),
    accounts: rows.map(toAccount),
  };
}

function resolveSpaceOption(ctx, input) {
  if (!input || input.space === undefined || input.space === null || input.space === '') return undefined;
  const space = String(input.space);
  if (space !== 'person' && space !== 'agent') {
    throw accountError('ACCOUNT_FIELD_INVALID', 'space 只能是 person 或 agent');
  }
  if (trustedCallerOf(ctx) !== 'ui' && space === 'person') {
    throw accountError('SPACE_FORBIDDEN', 'agent 通道禁止操作 Person Space');
  }
  return space;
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
  const rawRows = await listAccountRowsByDeleted(host, includeDeleted);
  const rows = await pruneDeletedEnvIds(host, rawRows);

  const scored = [];
  for (const row of rows) {
    const account = toAccount(row);
    const { score, reasons } = scoreAccountForTarget(account, targetMeta, environmentId, query, caller);
    if (score <= 0 && !includeUnmatched) continue;
    scored.push({
      account: projectAccountRow(host, row, caller),
      score,
      reasons,
      _pinned: account.pinned ? 1 : 0,
      _useCount: account.useCount,
      _lastUsedAt: account.lastUsedAt,
      _updatedAt: account.updatedAt,
      _id: account.id,
    });
  }

  scored.sort(
    (a, b) =>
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
    matches: scored.slice(0, limit).map(({ account, score, reasons }) => ({ account, score, reasons })),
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
  const fields = isPlainObject(detected && detected.fields) ? detected.fields : {};
  let title = typeof (detected && detected.title) === 'string' ? detected.title : '';
  if (!title && host.browser && typeof host.browser.info === 'function') {
    try {
      const info = await host.browser.info(environmentId, space ? { space } : undefined);
      if (info && typeof info.title === 'string') title = info.title;
    } catch (err) {
      console.warn('[account-manager] browser.info unavailable in detectFields', err);
    }
  }
  const step = String((detected && detected.step) || 'none');
  const cloneJson = (val) => (val === undefined ? undefined : JSON.parse(JSON.stringify(val)));
  const submit = fields.submit ? cloneJson(fields.submit) : null;
  const hasOtp = Boolean(fields.totp || step === 'totp-only');
  const hasCaptcha = Boolean(detected && detected.hasCaptcha);
  return {
    url: String((detected && detected.url) || ''),
    host: String((detected && detected.host) || ''),
    title,
    step,
    fields: cloneJson(fields),
    submit,
    hasOtp,
    hasCaptcha,
    ...(detected && isPlainObject(detected.pageKey) ? { pageKey: cloneJson(detected.pageKey) } : {}),
    ...(Array.isArray(detected && detected.candidates) ? { candidates: cloneJson(detected.candidates) } : {}),
  };
}

function buildFillOptions(ctx, input, rawRow) {
  const caller = trustedCallerOf(ctx);
  const space = resolveSpaceOption(ctx, input);
  const domainState = evaluateDomainRestriction(rawRow);
  if (domainState.domainRestriction === 'invalid') {
    throw accountError(
      'ACCOUNT_INVALID_DOMAIN',
      '该账号域名配置无效（历史脏数据），已阻断填充；请先修正 url / urls / allowedHosts',
    );
  }
  // 只有插件界面可以显式跨站二次确认；Agent 不能绕过已配置的域名白名单。
  const allowCrossOrigin = caller === 'ui' && Boolean(input && input.allowCrossOrigin === true);
  const opts = {};
  if (space) opts.space = space;
  // Agent-first：配了域名就按白名单校验（防跨站），未配域名不再强制拒绝填充。
  if (!allowCrossOrigin && domainState.domainRestriction === 'restricted' && domainState.allowedDomains.length > 0) {
    opts.allowedDomains = domainState.allowedDomains;
  }
  return { opts, space };
}

function attachExpectedOrigin(opts, rawUrl) {
  if (typeof rawUrl !== 'string') return;
  const trimmed = rawUrl.trim();
  if (!trimmed || !URL.canParse(trimmed)) return;
  const parsed = new URL(trimmed);
  if (parsed.origin && parsed.origin !== 'null') {
    opts.expectedOrigin = parsed.origin;
    opts.expectedUrl = parsed.href;
  }
}

/** 阶段 1：解析 fill 请求参数、加载账号与安全选项。 */
async function resolveFillRequestContext(ctx, input) {
  const host = ctx.host;
  const id = idOf(input);
  const environmentId = String((input && input.environmentId) || ctx.environmentId || '').trim();
  if (!environmentId) {
    throw accountError('ACCOUNT_NO_ENVIRONMENT', 'fill 需要 environmentId');
  }
  const hasExplicitFields = input && input.fields !== undefined;
  const requested = (input && isPlainObject(input.fields) ? input.fields : {}) || {};
  const explicitKeys = Object.keys(requested);
  const autoDetectRequested = Boolean(input && input.autoDetect === true);

  // 兼容既有契约：显式传了空对象 fields: {} 且未要求 autoDetect 时直接报 ACCOUNT_NO_FIELDS
  if (hasExplicitFields && explicitKeys.length === 0 && !autoDetectRequested) {
    throw accountError('ACCOUNT_NO_FIELDS', 'fill 需要 fields: { username?: target, password?: target }');
  }

  const row = await rowOf(host, id);
  const account = toAccount(row);
  const { opts: fillOpts, space } = buildFillOptions(ctx, input, row);
  const submitRequested = Boolean(input && input.submit === true);
  return {
    host,
    id,
    environmentId,
    account,
    fillOpts,
    space,
    requested,
    explicitKeys,
    hasExplicitFields,
    autoDetectRequested,
    submitRequested,
  };
}

function shouldAutoDetectLoginFields(fillCtx) {
  const { account, requested, explicitKeys, hasExplicitFields, autoDetectRequested, submitRequested } = fillCtx;
  if (autoDetectRequested || !hasExplicitFields) return true;
  if (explicitKeys.length > 0) {
    if (account.username && !requested.username && !account.selectors.username) return true;
    if (account.password && !requested.password && !account.selectors.password) return true;
  }
  if (account.totpSecret && !requested.totp && !account.selectors.totp) return true;
  return Boolean(submitRequested && !requested.submit && !account.selectors.submit);
}

async function runFieldDetectionForFill(fillCtx) {
  const { host, environmentId, space, hasExplicitFields, autoDetectRequested, submitRequested } = fillCtx;
  if (!shouldAutoDetectLoginFields(fillCtx)) return undefined;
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

async function resolveOriginAndPageKeyForFill(fillCtx, detected, lockedPageKey) {
  const { host, environmentId, fillOpts, space } = fillCtx;
  if (detected && typeof detected.url === 'string' && detected.url) {
    attachExpectedOrigin(fillOpts, detected.url);
    return lockedPageKey;
  }
  if (!host.browser || typeof host.browser.info !== 'function') return lockedPageKey;
  try {
    const info = await host.browser.info(environmentId, space ? { space } : undefined);
    if (info && typeof info.url === 'string') attachExpectedOrigin(fillOpts, info.url);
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

/** 阶段 2：按需探测登录字段并锁定 expectedOrigin / expectedKey。 */
async function detectAndLockFillTarget(fillCtx, input) {
  const { fillOpts } = fillCtx;
  const detected = await runFieldDetectionForFill(fillCtx);
  let lockedPageKey = input && isPlainObject(input.expectedKey) ? { ...input.expectedKey } : undefined;
  if (lockedPageKey) fillOpts.expectedKey = lockedPageKey;

  lockedPageKey = await resolveOriginAndPageKeyForFill(fillCtx, detected, lockedPageKey);
  lockedPageKey = assertOrAdoptDetectedPageKey(lockedPageKey, detected, fillOpts);
  const detectedFields = detected && isPlainObject(detected.fields) ? detected.fields : {};
  const detectedStep = detected && typeof detected.step === 'string' ? detected.step : '';
  return { detected, detectedFields, detectedStep, lockedPageKey };
}

function assertOrAdoptDetectedPageKey(lockedPageKey, detected, fillOpts) {
  if (!detected || !isPlainObject(detected.pageKey)) return lockedPageKey;
  if (!lockedPageKey) {
    const adopted = { ...detected.pageKey };
    fillOpts.expectedKey = adopted;
    return adopted;
  }
  for (const field of ['envId', 'runId', 'spaceId', 'tabId', 'documentVersion', 'frameScope']) {
    if (lockedPageKey[field] !== undefined && detected.pageKey[field] !== lockedPageKey[field]) {
      throw accountError('TARGET_CHANGED', 'TARGET_CHANGED: 登录页面代际已变化，请重新 detectFields');
    }
  }
  return lockedPageKey;
}

/** 阶段 3：执行 username/password/extraFields/totp 注入填充。 */
async function executeFillFields(fillCtx, targetCtx) {
  const { host, id, environmentId, account, fillOpts, requested } = fillCtx;
  const { detectedFields, detectedStep } = targetCtx;
  const extraReq = isPlainObject(requested.extra) ? requested.extra : {};
  const extraSelectors = isPlainObject(account.selectors.extra) ? account.selectors.extra : {};
  const hasFillOpts = Object.keys(fillOpts).length > 0;
  const filled = [];

  const fillOne = async (fieldName, target, value, isExplicitRequest) => {
    if (!target) return;
    if (!value) {
      if (isExplicitRequest) {
        throw accountError('ACCOUNT_FIELD_MISSING', `账号 ${id} 没有 ${fieldName}`);
      }
      return;
    }
    if (hasFillOpts) {
      await host.browser.fillSecret(environmentId, target, value, fillOpts);
    } else {
      await host.browser.fillSecret(environmentId, target, value);
    }
    filled.push(fieldName);
  };

  for (const field of FILL_FIELDS) {
    const explicitTarget = requested[field];
    const target =
      explicitTarget ||
      (allowAutoField(detectedStep, field)
        ? pickTarget(undefined, account.selectors[field], detectedFields[field])
        : undefined);
    await fillOne(field, target, account[field], Boolean(explicitTarget));
  }

  for (const [extraKey, extraVal] of Object.entries(account.extraFields)) {
    if (RESERVED_FIELD_KEYS.has(extraKey)) continue;
    const explicitTarget = requested[extraKey] ?? requested[`extra:${extraKey}`] ?? extraReq[extraKey];
    const savedTarget = allowAutoField(detectedStep, 'extra')
      ? (account.selectors[extraKey] ?? account.selectors[`extra:${extraKey}`] ?? extraSelectors[extraKey])
      : undefined;
    await fillOne(extraKey, explicitTarget || savedTarget, extraVal, Boolean(explicitTarget));
  }

  const explicitTotpTarget = requested.totp;
  const totpTarget =
    explicitTotpTarget ||
    (allowAutoField(detectedStep, 'totp')
      ? pickTarget(undefined, account.selectors.totp, detectedFields.totp)
      : undefined);
  if (totpTarget) {
    if (!account.totpSecret) {
      if (explicitTotpTarget) {
        throw accountError('ACCOUNT_FIELD_MISSING', `账号 ${id} 没有 totpSecret`);
      }
    } else {
      const { code } = computeTotp(account.totpSecret, Date.now());
      await fillOne('totp', totpTarget, code, Boolean(explicitTotpTarget));
    }
  }

  if (!filled.length) {
    throw accountError('ACCOUNT_NO_FIELDS', 'fill 需要 fields: { username?: target, password?: target }');
  }
  return filled;
}

/** 阶段 4：可选 submit、记录使用次数、广播 changed 并组装回执。 */
async function submitAndFinalizeFill(fillCtx, targetCtx, filled, input) {
  const { host, id, environmentId, account, space, requested, submitRequested } = fillCtx;
  const { detected, detectedFields, lockedPageKey } = targetCtx;
  let submitted;
  if (submitRequested) {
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

  await recordAccountUseRow(host, id, new Date().toISOString());
  await safePublishChanged(host, { action: 'fill', id });

  return {
    filled,
    id,
    ...(submitted !== undefined ? { submitted } : {}),
    ...(detected && detected.step ? { step: String(detected.step) } : {}),
    ...(account.manualVerificationHint ? { manualVerificationHint: account.manualVerificationHint } : {}),
  };
}

export async function fill(ctx, input) {
  const fillCtx = await resolveFillRequestContext(ctx, input);
  const targetCtx = await detectAndLockFillTarget(fillCtx, input);
  const filled = await executeFillFields(fillCtx, targetCtx);
  return submitAndFinalizeFill(fillCtx, targetCtx, filled, input);
}

export async function autoFill(ctx, input) {
  const environmentId = String((input && input.environmentId) || ctx.environmentId || '').trim();
  if (!environmentId) {
    throw accountError('ACCOUNT_NO_ENVIRONMENT', 'autoFill 需要 environmentId');
  }
  const space = resolveSpaceOption(ctx, input);
  let targetId = input && input.id !== undefined ? idOf(input) : undefined;
  let matchedSummary;

  if (!targetId) {
    const matchRes = await matchAccounts(ctx, { environmentId, space, limit: 10 });
    const matches = matchRes.matches;
    if (!matches.length) {
      throw accountError(
        'ACCOUNT_NO_MATCH',
        `当前页面（${matchRes.host || matchRes.url || environmentId}）没有匹配的账号`,
      );
    }
    const top = matches[0];
    const pickBest = Boolean(input && input.pickBest === true);
    if (!pickBest && matches.length > 1) {
      const competing = matches.filter((m) => m.score >= Math.max(60, top.score - 30));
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

export async function reveal(ctx, input) {
  if (trustedCallerOf(ctx) !== 'ui') {
    throw accountError('ACCOUNT_REVEAL_UI_ONLY', 'reveal 只对插件界面开放；agent 通道请用 fill');
  }
  const id = idOf(input);
  const field = String((input && input.field) || 'password');
  const row = await rowOf(ctx.host, id);
  const account = toAccount(row);

  if (field === 'password' || field === 'username' || field === 'totpSecret') {
    return { id, field, value: account[field] };
  }
  if (field.startsWith('extra:')) {
    const extraKey = field.slice(6);
    if (!extraKey || !Object.prototype.hasOwnProperty.call(account.extraFields, extraKey)) {
      throw accountError('ACCOUNT_FIELD_UNKNOWN', `账号 ${id} 没有扩展字段 ${extraKey || '(空)'}`);
    }
    return { id, field, value: account.extraFields[extraKey] };
  }
  throw accountError('ACCOUNT_FIELD_UNKNOWN', `reveal 只支持 username / password / totpSecret / extra:<key>`);
}

export async function totpCode(ctx, input) {
  if (trustedCallerOf(ctx) !== 'ui') {
    throw accountError('ACCOUNT_TOTP_UI_ONLY', 'totpCode 只对插件界面开放；agent 通道请用 fill / autoFill 自动填入');
  }
  const id = idOf(input);
  const row = await rowOf(ctx.host, id);
  const secret = String(row.totp_secret ?? '');
  if (!secret) {
    throw accountError('ACCOUNT_TOTP_MISSING', `账号 ${id} 未配置 TOTP`);
  }
  const timestampMs = input && input.timestampMs !== undefined ? Number(input.timestampMs) : Date.now();
  const computed = computeTotp(secret, timestampMs);
  return { id, ...computed };
}

export async function importAccounts(ctx, input) {
  const host = ctx.host;
  const format = String((input && input.format) || 'auto');
  const strategy = String((input && input.strategy) || 'skip');
  if (!['auto', 'json', 'csv', 'chrome-csv'].includes(format)) {
    throw accountError('ACCOUNT_FIELD_INVALID', `不支持的导入格式: ${format}`);
  }
  if (!['skip', 'overwrite', 'duplicate'].includes(strategy)) {
    throw accountError('ACCOUNT_FIELD_INVALID', `不支持的去重策略: ${strategy}`);
  }
  if (!input || input.content === undefined || input.content === null || input.content === '') {
    throw accountError('ACCOUNT_IMPORT_INVALID', 'importAccounts 需要 content');
  }

  let items;
  try {
    items = parseImportItems(format, input.content);
  } catch (err) {
    if (err && err.code) throw err;
    throw accountError('ACCOUNT_IMPORT_INVALID', `解析导入内容失败: ${err && err.message ? err.message : String(err)}`);
  }

  const existingRows = await listAccountRowsByDeleted(host, false, 'id');
  const existingMap = new Map();
  for (const row of existingRows) {
    existingMap.set(dedupeKeyFor(row), Number(row.id));
  }

  let imported = 0;
  let updated = 0;
  let skipped = 0;
  let failed = 0;
  const errors = [];

  await withImportTransaction(host, async ({ withSavepoint }) => {
    for (let i = 0; i < items.length; i += 1) {
      const rawItem = items[i];
      if (!isPlainObject(rawItem)) {
        failed += 1;
        errors.push({ index: i, message: '记录不是对象' });
        continue;
      }
      const fallbackName = extractUrlMeta(rawItem.url).host;
      const item = {
        ...rawItem,
        name: String(rawItem.name || fallbackName || '').trim(),
      };
      if (!item.name) {
        failed += 1;
        errors.push({ index: i, message: '缺少 name 且无法从 url 推导站点名' });
        continue;
      }
      const key = dedupeKeyFor(item);
      const existingId = existingMap.get(key);
      if (existingId && strategy === 'skip') {
        skipped += 1;
        continue;
      }

      const savepoint = `am_import_${i}`;
      const outcome = await withSavepoint(savepoint, async () => {
        const now = new Date().toISOString();
        const record = buildValidatedRecord(item);
        if (existingId && strategy === 'overwrite') {
          await overwriteAccountRow(host, existingId, record, now);
          return { action: 'overwrite' };
        }
        const insertedId = await insertAccountRow(host, record, now);
        return { action: 'insert', insertedId };
      });

      if (!outcome.ok) {
        const err = outcome.error;
        failed += 1;
        errors.push({
          index: i,
          name: item.name,
          ...(err && err.code ? { code: String(err.code) } : {}),
          message: err && err.message ? err.message : String(err),
        });
        continue;
      }

      if (outcome.result.action === 'overwrite') {
        updated += 1;
      } else {
        if (strategy !== 'duplicate' && outcome.result.insertedId) {
          existingMap.set(key, outcome.result.insertedId);
        }
        imported += 1;
      }
    }
  });

  if (imported > 0 || updated > 0) {
    await safePublishChanged(host, { action: 'import', imported, updated });
  }
  return { imported, updated, skipped, failed, errors };
}
