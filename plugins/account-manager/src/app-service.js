/**
 * 账号管理插件应用服务编排层（CRUD、回收站、置顶、选择器、reveal、totpCode、导入导出）。
 * 匹配/探测/填充编排已拆至 `./fill-runner.js`。
 */
import {
  MATCH_MODES,
  accountError,
  evaluateDomainRestriction,
  extractUrlMeta,
  idOf,
  isPlainObject,
  normalizeEquivalentDomainsInput,
  normalizeExtraFieldsInput,
  normalizeSelectorTarget,
  normalizeSelectorsInput,
  raw,
  required,
  stringArray,
  text,
  validateDomainArrayInput,
  validateDomainFieldValue,
  validateMatchMode,
} from './domain-policy.js';
import { projectAccountRow, pruneDeletedEnvIds, safePublishChanged } from './fill-runner.js';
import { IMPORT_FORMATS } from './import-formats.js';
import { computeTotp, dedupeKeyFor, parseImportItems, parseTotpConfig } from './matching.js';
import { isFullAccessOf, trustedCallerOf } from './projection.js';
import {
  deleteAccountRow,
  insertAccountRow,
  listAccountRowsByDeleted,
  loadEquivalentDomains,
  overwriteAccountRow,
  parseSelectors,
  purgeDeletedAccountRows,
  queryAccountRows,
  restoreAccountRow,
  rowOf,
  saveEquivalentDomains,
  saveSelectorsRow,
  setPinnedRow,
  toAccount,
  trashAccountRow,
  updateAccountRow,
  withImportTransaction,
} from './store.js';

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
    match_mode: validateMatchMode(input && input.matchMode, 'auto'),
    pinned: input && input.pinned === true ? 1 : 0,
  };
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

const MAX_IMPORT_ITEMS = 5000;

function canonicalJsonList(rawValue) {
  if (rawValue === undefined || rawValue === null) return '[]';
  const str = String(rawValue).trim();
  if (!str) return '[]';
  return str;
}

function assertAgentDomainMutationAllowed(caller, existingRow, patch, fullAccess = false) {
  if (caller === 'ui' || fullAccess) return;
  const urlChanged = patch.url !== undefined && patch.url !== String(existingRow.url || '');
  const urlsChanged = patch.urls !== undefined && patch.urls !== canonicalJsonList(existingRow.urls);
  const hostsChanged =
    patch.allowedHosts !== undefined && patch.allowedHosts !== canonicalJsonList(existingRow.allowed_hosts);
  const matchModeChanged =
    patch.matchMode !== undefined && patch.matchMode !== String(existingRow.match_mode || 'auto');
  if (urlChanged || urlsChanged || hostsChanged || matchModeChanged) {
    throw accountError('ACCOUNT_UI_ONLY', 'Agent 通道禁止修改、清空或放宽账号绑定域名及匹配策略');
  }
}

function prepareDomainPatch(caller, existingRow, input, fullAccess = false) {
  const validatedUrl =
    input && input.url !== undefined ? validateDomainFieldValue(input, 'url', 2000, 'url') : undefined;
  const validatedUrls = validateDomainArrayInput(input, 'urls', 50, 2000, 'url');
  const validatedAllowedHosts = validateDomainArrayInput(input, 'allowedHosts', 50, 255, 'host');
  const validatedMatchMode = input && input.matchMode !== undefined ? validateMatchMode(input.matchMode) : undefined;
  assertAgentDomainMutationAllowed(
    caller,
    existingRow,
    {
      url: validatedUrl,
      urls: validatedUrls,
      allowedHosts: validatedAllowedHosts,
      matchMode: validatedMatchMode,
    },
    fullAccess,
  );
  return { validatedUrl, validatedUrls, validatedAllowedHosts, validatedMatchMode };
}

function buildUpdatedDomainAudit({ id, caller, beforeDomainState, nextDomainState, beforeMatchMode, nextMatchMode }) {
  return {
    id,
    caller,
    beforeRestriction: beforeDomainState.domainRestriction,
    afterRestriction: nextDomainState.domainRestriction,
    beforeAllowedDomains: beforeDomainState.allowedDomains,
    afterAllowedDomains: nextDomainState.allowedDomains,
    beforeMatchMode,
    afterMatchMode: nextMatchMode !== undefined ? nextMatchMode : beforeMatchMode,
  };
}

export async function update(ctx, input) {
  const host = ctx.host;
  const caller = trustedCallerOf(ctx);
  const fullAccess = isFullAccessOf(ctx);
  const id = idOf(input);
  const existingRow = await rowOf(host, id);
  const beforeDomainState = evaluateDomainRestriction(existingRow);
  const beforeMatchMode = String(existingRow.match_mode || 'auto');
  const { validatedUrl, validatedUrls, validatedAllowedHosts, validatedMatchMode } = prepareDomainPatch(
    caller,
    existingRow,
    input,
    fullAccess,
  );
  const domainFieldTouched = Boolean(
    validatedUrl !== undefined ||
    validatedUrls !== undefined ||
    validatedAllowedHosts !== undefined ||
    validatedMatchMode !== undefined,
  );
  const columnValues = {};
  for (const [key, max] of [
    ['name', 200],
    ['username', 500],
    ['password', 4096],
    ['note', 20000],
    ['tags', 500],
  ]) {
    if (!input || input[key] === undefined) continue;
    columnValues[key] =
      key === 'name' ? required(input, key, max) : key === 'password' ? raw(input, key, max) : text(input, key, max);
  }
  if (validatedUrl !== undefined) {
    columnValues.url = validatedUrl;
  }
  if (input && input.totpSecret !== undefined) {
    const totpSecret = text(input, 'totpSecret', 1000);
    if (totpSecret) parseTotpConfig(totpSecret);
    columnValues.totp_secret = totpSecret;
  }
  const columnFor = {
    urls: ['urls', validatedUrls],
    extraFields: ['extra_fields', normalizeExtraFieldsInput(input && input.extraFields)],
    displayAliases: ['display_aliases', stringArray(input, 'displayAliases', 50, 200)],
    appHints: ['app_hints', stringArray(input, 'appHints', 50, 500)],
    manualVerificationHint: ['manual_verification_hint', text(input, 'manualVerificationHint', 1000)],
    selectors: ['selectors', normalizeSelectorsInput(input && input.selectors)],
    allowedHosts: ['allowed_hosts', validatedAllowedHosts],
    envIds: ['env_ids', stringArray(input, 'envIds', 50, 128)],
    matchMode: ['match_mode', validatedMatchMode],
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
      const auditSummary = buildUpdatedDomainAudit({
        id,
        caller,
        beforeDomainState,
        nextDomainState,
        beforeMatchMode,
        nextMatchMode: validatedMatchMode,
      });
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

export async function getMatchSettings(ctx) {
  const equivalentDomains = await loadEquivalentDomains(ctx.host);
  return {
    matchModes: [...MATCH_MODES],
    equivalentDomains,
  };
}

export async function setEquivalentDomains(ctx, input) {
  const host = ctx.host;
  const caller = trustedCallerOf(ctx);
  const fullAccess = isFullAccessOf(ctx);
  if (caller !== 'ui' && !fullAccess) {
    await safeEmitEvent(host, 'account.equivalentDomainsDenied', JSON.stringify({ caller }));
    await safeLogInfo(host, `[account.equivalentDomainsDenied] caller=${caller}`);
    throw accountError('ACCOUNT_UI_ONLY', '等价域名组仅允许在插件界面由人工配置，禁止 Agent 通道修改');
  }
  if (!input || !Object.prototype.hasOwnProperty.call(input, 'groups')) {
    throw accountError('ACCOUNT_INVALID_DOMAIN', 'setEquivalentDomains 需要 groups 二维数组');
  }
  const beforeGroups = await loadEquivalentDomains(host);
  const normalized = normalizeEquivalentDomainsInput(input.groups);
  await saveEquivalentDomains(host, normalized);
  const auditSummary = {
    caller,
    beforeCount: beforeGroups.length,
    afterCount: normalized.length,
    groups: normalized,
  };
  await safeEmitEvent(host, 'account.equivalentDomainsUpdated', JSON.stringify(auditSummary));
  await safeLogInfo(host, `[account.equivalentDomainsUpdated] ${JSON.stringify(auditSummary)}`);
  await safePublishChanged(host, { action: 'equivalentDomains' });
  return {
    equivalentDomains: normalized,
    matchModes: [...MATCH_MODES],
  };
}

export async function importAccounts(ctx, input) {
  const host = ctx.host;
  const caller = trustedCallerOf(ctx);
  const fullAccess = isFullAccessOf(ctx);
  const allowOverwrite = caller === 'ui' || fullAccess;
  const format = String((input && input.format) || 'auto');
  const strategy = String((input && input.strategy) || 'skip');
  if (!allowOverwrite && strategy === 'overwrite') {
    throw accountError('ACCOUNT_UI_ONLY', 'Agent 通道禁止在导入账号时使用 overwrite 覆写既有账号或篡改域名绑定');
  }
  if (!IMPORT_FORMATS.includes(format)) {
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
  if (items.length > MAX_IMPORT_ITEMS) {
    throw accountError(
      'ACCOUNT_IMPORT_TOO_LARGE',
      `单次导入最多支持 ${MAX_IMPORT_ITEMS} 条账号（当前 ${items.length} 条）`,
    );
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
  const warnings = [];

  await withImportTransaction(host, async ({ withSavepoint }) => {
    for (let i = 0; i < items.length; i += 1) {
      const rawItem = items[i];
      if (!isPlainObject(rawItem)) {
        failed += 1;
        errors.push({ index: i, message: '记录不是对象' });
        continue;
      }
      if (typeof rawItem._importWarning === 'string' && rawItem._importWarning) {
        warnings.push({ index: i, message: rawItem._importWarning });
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
      if (existingId && (strategy === 'skip' || (strategy === 'overwrite' && !allowOverwrite))) {
        skipped += 1;
        continue;
      }

      const savepoint = `am_import_${i}`;
      const outcome = await withSavepoint(savepoint, async () => {
        const now = new Date().toISOString();
        const record = buildValidatedRecord(item);
        if (existingId && strategy === 'overwrite' && allowOverwrite) {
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
  return { imported, updated, skipped, failed, errors, ...(warnings.length > 0 ? { warnings } : {}) };
}
