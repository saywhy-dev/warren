/**
 * Whistle Tier 2 局部改写意图 `patchTraffic` 与代码片段导出 `toSnippet`（W-06）。
 *
 * - `patchTraffic` 写入受控组 `warren-patch`、Values 前缀 `warren-patch-`，同 pattern 幂等替换；
 * - `toSnippet` 支持 `curl` / `fetch` / `playwright-route` / `playwright-expect`，
 *   使用 JSON.stringify 安全字面量序列化杜绝注入，且在 Agent 通道 100% 强制脱敏。
 */
import { createHash } from 'node:crypto';
import {
  buildCurlCommand,
  CONTROLLED_GROUPS,
  isSensitiveHeader,
  PATCH_VALUE_PREFIX,
  upsertManagedRuleLine,
} from '../intents.mjs';
import { isLanListenEnabled } from './lan-guard.mjs';
import { assertPatchHeadersSafe, assertPatternNotAdminOrImds } from './net-safety.mjs';
import { redactStringSecrets, redactUrl } from './redact.mjs';
import { assertSafeRulesWrite, writeAndSelectControlledRule, writeValueRaw } from './rules-presets.mjs';
import { effectiveWhistleWriteCaller, fail, notifyChanged } from './shared.mjs';
import { findSessionByReqId } from './traffic-replay.mjs';
import { call, callJson, readRule, requireRunningInstance } from './w2-client.mjs';

const VALID_SNIPPET_TARGETS = new Set(['curl', 'fetch', 'playwright-route', 'playwright-expect']);

function validatePatchPattern(pattern) {
  const text = String(pattern ?? '').trim();
  if (!text) fail('BAD_REQUEST', 'patchTraffic 需要 pattern');
  if (/[\r\n\s]/.test(text)) fail('BAD_REQUEST', 'patchTraffic 的 pattern 不能包含空白或换行');
  return text;
}

const PATCH_VALUE_SUFFIXES = [
  'req-headers.json',
  'res-headers.json',
  'req-merge.json',
  'res-merge.json',
  'url-params.json',
  'res-replace.json',
  'res-replace.txt',
];

function buildPatchValuePrefix(pattern, explicitBase) {
  const custom = String(explicitBase ?? '').trim();
  if (custom) {
    if (/[\r\n\s{}]/.test(custom)) fail('BAD_REQUEST', 'Value 名称不能包含空白、换行或大括号');
    const prefix = custom.startsWith(PATCH_VALUE_PREFIX) ? custom : `${PATCH_VALUE_PREFIX}${custom}`;
    return `${prefix}-`;
  }
  const stripped = String(pattern || '')
    .replace(/^https?:\/\//i, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 28);
  const digest = createHash('sha256')
    .update(String(pattern || ''), 'utf8')
    .digest('hex')
    .slice(0, 6);
  return `${PATCH_VALUE_PREFIX}${stripped || 'rule'}-${digest}-`;
}

function buildPatchValueName(pattern, suffix, explicitBase) {
  return `${buildPatchValuePrefix(pattern, explicitBase)}${suffix}.json`;
}

function pushObjectValueOp(operators, extraValues, pattern, explicitBase, protocol, suffix, valueObj) {
  if (valueObj === undefined || valueObj === null) return;
  if (typeof valueObj !== 'object' || Array.isArray(valueObj)) {
    fail('BAD_REQUEST', `patchTraffic 的 ${protocol} 必须是对象`);
  }
  if (Object.keys(valueObj).length === 0) return;
  const valueName = buildPatchValueName(pattern, suffix, explicitBase);
  extraValues.push({ name: valueName, value: JSON.stringify(valueObj, null, 2) });
  operators.push(`${protocol}://{${valueName}}`);
}

function pushReplaceOp(operators, extraValues, pattern, explicitBase, resReplace) {
  if (resReplace === undefined || resReplace === null) return;
  if (typeof resReplace === 'object' && !Array.isArray(resReplace)) {
    if (Object.keys(resReplace).length === 0) return;
    const valueName = buildPatchValueName(pattern, 'res-replace', explicitBase);
    extraValues.push({ name: valueName, value: JSON.stringify(resReplace, null, 2) });
    operators.push(`resReplace://{${valueName}}`);
    return;
  }
  const text = String(resReplace);
  if (!text.trim()) return;
  const valueName = buildPatchValueName(pattern, 'res-replace', explicitBase).replace(/\.json$/, '.txt');
  extraValues.push({ name: valueName, value: text });
  operators.push(`resReplace://{${valueName}}`);
}

/** 构造 `patchTraffic` 执行计划（Values + 受控组 `warren-patch` 规则行）。 */
export function buildPatchTrafficPlan(input = {}) {
  const pattern = validatePatchPattern(input.pattern);
  const operators = [];
  const extraValues = [];

  pushObjectValueOp(operators, extraValues, pattern, input.name, 'reqHeaders', 'req-headers', input.reqHeaders);
  pushObjectValueOp(operators, extraValues, pattern, input.name, 'resHeaders', 'res-headers', input.resHeaders);
  pushObjectValueOp(operators, extraValues, pattern, input.name, 'reqMerge', 'req-merge', input.reqMerge);
  pushObjectValueOp(operators, extraValues, pattern, input.name, 'resMerge', 'res-merge', input.resMerge);
  pushObjectValueOp(operators, extraValues, pattern, input.name, 'urlParams', 'url-params', input.urlParams);
  pushReplaceOp(operators, extraValues, pattern, input.name, input.resReplace);

  if (input.resCors === true || input.resCors === 'enable') {
    operators.push('resCors://enable');
  } else if (input.resCors === '*') {
    operators.push('resCors://*');
  } else if (input.resCors !== undefined && input.resCors !== false && input.resCors !== '') {
    fail('BAD_REQUEST', "patchTraffic 的 resCors 仅支持 true / 'enable' / '*'");
  }

  if (input.statusCode !== undefined && input.statusCode !== null && input.statusCode !== '') {
    const code = Number(input.statusCode);
    if (!Number.isInteger(code) || code < 100 || code > 599) {
      fail('BAD_REQUEST', 'statusCode 必须是 100..599 的整数');
    }
    operators.push(`statusCode://${code}`);
  }

  if (input.method !== undefined && input.method !== null && input.method !== '') {
    const methods = (Array.isArray(input.method) ? input.method : [input.method])
      .map((m) => String(m).trim().toUpperCase())
      .filter(Boolean);
    for (const m of methods) {
      if (!/^[A-Z]+$/.test(m)) fail('BAD_REQUEST', `patchTraffic 非法 method: ${m}`);
    }
    if (methods.length > 0) {
      operators.push(`includeFilter://m:${methods.join('|')}`);
    }
  }

  if (!operators.length) {
    fail(
      'BAD_REQUEST',
      'patchTraffic 至少需要一种改写参数（reqHeaders/resHeaders/reqMerge/resMerge/resReplace/urlParams/resCors/statusCode）',
    );
  }

  return {
    group: CONTROLLED_GROUPS.patch,
    pattern,
    valuePrefix: buildPatchValuePrefix(pattern, input.name),
    valueNames: extraValues.map((item) => item.name),
    extraValues,
    operators,
    ruleLine: `${pattern} ${operators.join(' ')}`,
  };
}

async function cleanupOrphanPatchValues(port, valuePrefix, keepNames) {
  if (!valuePrefix) return [];
  const res = await call(port, '/cgi-bin/values/list');
  if (!res.ok) return [];
  const data = /** @type {{ list?: Array<{ name?: string }> }} */ (await res.json());
  const keepSet = new Set(keepNames);
  const orphans = (Array.isArray(data.list) ? data.list : [])
    .map((item) => String(item?.name || ''))
    .filter(
      (name) =>
        name.startsWith(valuePrefix) &&
        !keepSet.has(name) &&
        PATCH_VALUE_SUFFIXES.some((suffix) => name === `${valuePrefix}${suffix}`),
    );
  if (!orphans.length) return [];
  await callJson(port, '/cgi-bin/values/remove', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ list: orphans }),
  });
  return orphans;
}

export async function patchTraffic(host, input, ctx) {
  const { instance } = await requireRunningInstance(host, input);
  const plan = buildPatchTrafficPlan(input);
  const caller = effectiveWhistleWriteCaller(ctx);
  const settings = (await host?.settings?.get?.()) || {};
  assertPatternNotAdminOrImds(plan.pattern, instance, 'patchTraffic');
  assertPatchHeadersSafe(input?.reqHeaders, { instance, caller });
  assertSafeRulesWrite(plan.ruleLine, { caller, allowLan: isLanListenEnabled(settings) });

  for (const item of plan.extraValues) {
    await writeValueRaw(instance.port, item.name, item.value);
  }
  const prev = await readRule(instance.port, plan.group);
  const nextRules = upsertManagedRuleLine(prev?.data ?? '', plan.pattern, plan.ruleLine, {
    append: input?.append !== false,
  });
  await writeAndSelectControlledRule(instance.port, plan.group, nextRules);
  const removedValues = await cleanupOrphanPatchValues(instance.port, plan.valuePrefix, plan.valueNames);
  await notifyChanged(host, 'patchTraffic', {
    storage: instance.storage,
    group: plan.group,
    valueNames: plan.valueNames,
  });
  return {
    storage: instance.storage,
    port: instance.port,
    group: plan.group,
    valueNames: plan.valueNames,
    ...(removedValues.length > 0 ? { removedValues } : {}),
    ruleLine: plan.ruleLine,
    rules: nextRules,
    selected: true,
  };
}

// ── 代码片段生成（toSnippet） ──────────────────────────────────────────

function decodePartText(part, fallbackBody) {
  if (typeof part?.base64 === 'string' && part.base64) {
    return Buffer.from(part.base64, 'base64').toString('utf8');
  }
  if (typeof part?.body === 'string') return part.body;
  if (fallbackBody !== undefined && fallbackBody !== null && fallbackBody !== '') {
    return typeof fallbackBody === 'object' ? JSON.stringify(fallbackBody) : String(fallbackBody);
  }
  return '';
}

function getHeaderCaseInsensitive(headers, targetName) {
  const target = targetName.toLowerCase();
  for (const [key, val] of Object.entries(headers || {})) {
    if (String(key).toLowerCase() === target) {
      return Array.isArray(val) ? val.join('; ') : String(val ?? '');
    }
  }
  return '';
}

function sanitizeHeadersForSnippet(headers, includeSensitive) {
  const out = {};
  for (const [key, rawVal] of Object.entries(headers || {})) {
    const lower = String(key).toLowerCase();
    if (lower.startsWith(':') || lower === 'content-length' || lower === 'host') continue;
    const valStr = Array.isArray(rawVal) ? rawVal.join('; ') : String(rawVal ?? '');
    if (includeSensitive) {
      out[key] = valStr;
    } else if (isSensitiveHeader(lower)) {
      out[key] = '[REDACTED]';
    } else {
      const cleaned = redactStringSecrets(valStr);
      out[key] = /^https?:\/\//i.test(cleaned) ? redactUrl(cleaned) : cleaned;
    }
  }
  return out;
}

function buildFetchSnippet({ url, method, reqHeaders, reqBody }) {
  const options = { method };
  if (Object.keys(reqHeaders).length > 0) {
    options.headers = reqHeaders;
  }
  if (reqBody && method !== 'GET' && method !== 'HEAD') {
    options.body = reqBody;
  }
  return `const response = await fetch(${JSON.stringify(url)}, ${JSON.stringify(options, null, 2)});`;
}

function buildPlaywrightRouteSnippet({ url, status, resHeaders, resBody }) {
  const contentType = getHeaderCaseInsensitive(resHeaders, 'content-type') || 'application/json';
  const fulfillHeaders = { ...resHeaders };
  // Playwright fulfill() 接受独立 contentType，剔除 content-encoding 避免解压不一致
  for (const key of Object.keys(fulfillHeaders)) {
    if (key.toLowerCase() === 'content-encoding' || key.toLowerCase() === 'transfer-encoding') {
      delete fulfillHeaders[key];
    }
  }
  const urlPattern = URL.canParse(url)
    ? (() => {
        const parsed = new URL(url);
        return `${parsed.origin}${parsed.pathname}`;
      })()
    : url;
  const fulfillObj = {
    status: status ?? 200,
    contentType,
    headers: fulfillHeaders,
    body: resBody,
  };
  return [
    `await page.route(${JSON.stringify(urlPattern)}, async (route) => {`,
    `  await route.fulfill(${JSON.stringify(fulfillObj, null, 2)});`,
    `});`,
  ].join('\n');
}

function buildPlaywrightExpectSnippet({ url, method, status }) {
  const urlHint = URL.canParse(url)
    ? (() => {
        const parsed = new URL(url);
        return `${parsed.origin}${parsed.pathname}`;
      })()
    : url;
  const expectedStatus = status ?? 200;
  return [
    `const response = await page.waitForResponse(`,
    `  (res) => res.url().includes(${JSON.stringify(urlHint)}) && res.request().method() === ${JSON.stringify(method)},`,
    `);`,
    `expect(response.status()).toBe(${JSON.stringify(expectedStatus)});`,
  ].join('\n');
}

/** 从抓包 session 生成脱敏且语法合法的 curl / fetch / Playwright 代码片段。 */
export function buildSnippet(session, options = {}) {
  if (!session || typeof session !== 'object') fail('BAD_REQUEST', 'buildSnippet 需要 session 对象');
  const target = String(options.target || 'fetch')
    .trim()
    .toLowerCase();
  if (!VALID_SNIPPET_TARGETS.has(target)) {
    fail(
      'BAD_REQUEST',
      `toSnippet 不支持的 target: ${target}（可选 curl / fetch / playwright-route / playwright-expect）`,
    );
  }
  const includeSensitive = options.includeSensitive === true;
  const req = session.req || session.raw?.req || {};
  const res = session.res || session.raw?.res || {};
  const rawUrl = String(session.url || '').trim();
  if (!rawUrl) fail('BAD_REQUEST', 'session 缺少 url');

  const safeUrl = includeSensitive ? rawUrl : redactUrl(rawUrl);
  const method = String(req.method || session.method || 'GET').toUpperCase();
  const status = res.statusCode ?? session.status ?? null;

  if (target === 'curl') {
    const snippet = buildCurlCommand(session, { includeSensitive });
    return { target, url: safeUrl, method, status, snippet };
  }

  const rawReqHeaders = req.headers || session.requestHeaders || {};
  const rawResHeaders = res.headers || session.responseHeaders || {};
  const reqHeaders = sanitizeHeadersForSnippet(rawReqHeaders, includeSensitive);
  const resHeaders = sanitizeHeadersForSnippet(rawResHeaders, includeSensitive);

  const rawReqBody = decodePartText(req, session.requestBody);
  const rawResBody = decodePartText(res, session.responseBody);
  const reqContentType = getHeaderCaseInsensitive(rawReqHeaders, 'content-type');
  const resContentType = getHeaderCaseInsensitive(rawResHeaders, 'content-type');

  const reqBody = !includeSensitive && rawReqBody ? redactStringSecrets(rawReqBody, reqContentType) : rawReqBody;
  const resBody = !includeSensitive && rawResBody ? redactStringSecrets(rawResBody, resContentType) : rawResBody;

  let snippet = '';
  if (target === 'fetch') {
    snippet = buildFetchSnippet({ url: safeUrl, method, reqHeaders, reqBody });
  } else if (target === 'playwright-route') {
    snippet = buildPlaywrightRouteSnippet({ url: safeUrl, status, resHeaders, resBody });
  } else {
    snippet = buildPlaywrightExpectSnippet({ url: safeUrl, method, status });
  }
  return { target, url: safeUrl, method, status, snippet };
}

export async function toSnippet(host, input, ctx) {
  const { instance } = await requireRunningInstance(host, input);
  const reqId = String((input && input.reqId) || '').trim();
  const session = await findSessionByReqId(host, instance, reqId);
  const includeSensitive = ctx?.caller === 'ui' && input?.includeSensitive === true;
  const built = buildSnippet(session, { target: input?.target || 'fetch', includeSensitive });
  return {
    storage: instance.storage,
    port: instance.port,
    reqId,
    sensitiveIncluded: includeSensitive,
    ...built,
  };
}
