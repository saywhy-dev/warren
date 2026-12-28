/**
 * Whistle Composer 合成、敏感占位符还原与请求重放差分。
 */
import { diffResponses, isSensitiveHeader, isSensitiveJsonKey } from '../intents.mjs';
import { isLanListenEnabled } from './lan-guard.mjs';
import { assertComposeTargetSafe, assertReplayTargetSafe, assertTemporaryRulesSafe } from './net-safety.mjs';
import { redactJson, redactStringSecrets, redactUrl } from './redact.mjs';
import { assertSafeRulesWrite } from './rules-presets.mjs';
import { COMPOSE_TIMEOUT_MS, effectiveWhistleWriteCaller, fail, requireInstance } from './shared.mjs';
import { decodeBody, redactHeaderMap, tryGetSessionsViaAgentApi } from './traffic-normalize.mjs';
import { callJson, requireRunningInstance, statusOf } from './w2-client.mjs';

function composerResponse(data) {
  const res = data && data.res;
  if (!res || typeof res !== 'object') return { status: null, headers: {}, body: '', json: null };
  const decoded = decodeBody(res, 0);
  let json = null;
  try {
    json = typeof decoded.body === 'string' ? JSON.parse(decoded.body) : decoded.body;
  } catch {
    json = null;
  }
  return {
    status: res.statusCode ?? null,
    headers: res.headers || {},
    body: decoded.body,
    json,
    trailers: res.trailers || {},
  };
}

export async function compose(host, input, ctx) {
  const instance = await requireInstance(host, input && input.storage);
  if (!(await statusOf(instance.port))) fail('WHISTLE_INSTANCE_DOWN', `实例 ${instance.storage} 没在跑`);
  const url = String((input && input.url) || '').trim();
  if (!/^https?:\/\//i.test(url)) fail('BAD_REQUEST', 'compose 需要 http(s) url');
  const caller = effectiveWhistleWriteCaller(ctx);
  const reqHeaders = input && input.headers ? input.headers : {};
  if (input && input.rules) {
    const settings = (await host?.settings?.get?.()) || {};
    const rulesText = String(input.rules);
    assertSafeRulesWrite(rulesText, { caller, allowLan: isLanListenEnabled(settings) });
    assertTemporaryRulesSafe(rulesText, { instance, caller });
  }
  if (input?.__skipComposeSsrfGuard !== true) {
    assertComposeTargetSafe({
      url,
      headers: reqHeaders,
      instance,
      caller,
      allowedLocalOrigins: null,
    });
  }
  const rawBody = input && input.data != null ? input.data : input && input.body != null ? input.body : '';
  /** @type {{ url: string, method: string, headers: unknown, body: string, base64?: string, needResponse: boolean, useH2: boolean, enableProxyRules: boolean, rules?: string, repeatCount?: number }} */
  const body = {
    url,
    method: String((input && input.method) || 'GET').toUpperCase(),
    headers: reqHeaders,
    body: typeof rawBody === 'object' && rawBody !== null ? JSON.stringify(rawBody) : String(rawBody),
    needResponse: true,
    useH2: Boolean(input && input.useH2),
    enableProxyRules: input?.enableProxyRules !== false,
    ...(input && input.rules ? { rules: String(input.rules) } : {}),
    ...(input && Number(input.times) > 1 ? { repeatCount: Math.round(Number(input.times)) } : {}),
  };
  if (input && input.base64) {
    body.body = input.base64;
    body.base64 = input.base64;
  }
  const data = await callJson(
    instance.port,
    '/cgi-bin/composer?needResponse=1',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    },
    COMPOSE_TIMEOUT_MS,
  );
  const response = composerResponse(data);
  const includeSensitive = input?.includeSensitive === true;
  const safeUrl = includeSensitive ? url : redactUrl(url);
  return {
    source: 'whistle-compose',
    storage: instance.storage,
    port: instance.port,
    url: safeUrl,
    capturedAt: new Date().toISOString(),
    request: {
      url: safeUrl,
      method: body.method,
      headers: includeSensitive ? body.headers : redactHeaderMap(body.headers, true),
      body: includeSensitive ? body.body : redactStringSecrets(body.body),
      enableProxyRules: body.enableProxyRules,
    },
    response: includeSensitive
      ? response
      : {
          ...response,
          headers: redactHeaderMap(response.headers, true),
          body: typeof response.body === 'string' ? redactStringSecrets(response.body) : redactJson(response.body),
          json: redactJson(response.json),
        },
    ok: response.status != null && response.status >= 200 && response.status < 400,
  };
}

export async function findSessionByReqId(host, instance, reqId) {
  const id = String(reqId || '').trim();
  if (!id) fail('BAD_REQUEST', '需要 reqId');
  const data = await callJson(instance.port, `/cgi-bin/get-data?ids=${encodeURIComponent(id)}`);
  const direct = data?.data?.data?.[id];
  if (direct && typeof direct === 'object') {
    return { ...direct, id };
  }
  const status = /** @type {{ storage?: string, version?: string | null } | null} */ (await statusOf(instance.port));
  const recent = await tryGetSessionsViaAgentApi(host, instance, status, { latest: true, count: 200 });
  const matched = Array.isArray(recent) ? recent.find((item) => String(item.id || '') === id) : null;
  if (matched) return matched;
  fail('WHISTLE_SESSION_NOT_FOUND', `实例 ${instance.storage} 中找不到 reqId=${id} 的抓包记录`);
}

export function restoreRedactedJsonFields(edited, orig) {
  if (Array.isArray(edited) && Array.isArray(orig)) {
    return edited.map((item, idx) => restoreRedactedJsonFields(item, orig[idx]));
  }
  if (
    !edited ||
    !orig ||
    typeof edited !== 'object' ||
    typeof orig !== 'object' ||
    Array.isArray(edited) ||
    Array.isArray(orig)
  ) {
    return edited;
  }
  const out = {};
  for (const [k, v] of Object.entries(edited)) {
    if (v === '[REDACTED]' && isSensitiveJsonKey(k) && Object.hasOwn(orig, k)) {
      out[k] = orig[k];
    } else if (Object.hasOwn(orig, k)) {
      out[k] = restoreRedactedJsonFields(v, orig[k]);
    } else {
      out[k] = v;
    }
  }
  return out;
}

function mergeReplayHeaders(origHeaders, overrides) {
  const merged = {};
  const origKeyMap = new Map();
  for (const [key, val] of Object.entries(origHeaders || {})) {
    const lower = String(key).toLowerCase();
    if (lower.startsWith(':') || lower === 'content-length') continue;
    merged[key] = Array.isArray(val) ? val.join('; ') : String(val ?? '');
    origKeyMap.set(lower, key);
  }
  if (!overrides || typeof overrides !== 'object') return merged;
  for (const [key, val] of Object.entries(overrides)) {
    const lower = String(key).toLowerCase();
    const existingKey = origKeyMap.get(lower);
    if (val === null || val === undefined) {
      if (existingKey) delete merged[existingKey];
      delete merged[key];
      continue;
    }
    const strVal = String(val);
    // 脱敏占位符不得覆盖服务端原始敏感头
    if (strVal === '[REDACTED]' && existingKey && isSensitiveHeader(key)) continue;
    if (existingKey && existingKey !== key) delete merged[existingKey];
    merged[key] = strVal;
    origKeyMap.set(lower, key);
  }
  return merged;
}

function resolveReplayBody(origReq, input) {
  if (input && input.body !== undefined) {
    const origReqDecoded = decodeBody(origReq, 0);
    if (typeof input.body === 'object' && input.body !== null) {
      return { dataPayload: JSON.stringify(restoreRedactedJsonFields(input.body, origReqDecoded.body)) };
    }
    const rawBodyStr = String(input.body);
    if (origReqDecoded.body && typeof origReqDecoded.body === 'object') {
      try {
        const parsedEdited = JSON.parse(rawBodyStr);
        if (parsedEdited && typeof parsedEdited === 'object') {
          return { dataPayload: JSON.stringify(restoreRedactedJsonFields(parsedEdited, origReqDecoded.body)) };
        }
      } catch {
        return { dataPayload: rawBodyStr };
      }
    }
    return { dataPayload: rawBodyStr };
  }
  if (typeof origReq.base64 === 'string' && origReq.base64) return { base64Payload: origReq.base64 };
  if (typeof origReq.body === 'string') return { dataPayload: origReq.body };
  return {};
}

function buildOriginalSnapshot(origRes, includeSensitive) {
  const origDecoded = decodeBody(origRes, 0);
  let origJson = null;
  try {
    origJson = typeof origDecoded.body === 'string' ? JSON.parse(origDecoded.body) : origDecoded.body;
  } catch {
    origJson = null;
  }
  const origRawHeaders = origRes.headers || {};
  const original = {
    status: origRes.statusCode ?? null,
    headers: includeSensitive ? origRawHeaders : redactHeaderMap(origRawHeaders, true),
    body: includeSensitive
      ? origDecoded.body
      : typeof origDecoded.body === 'string'
        ? redactStringSecrets(origDecoded.body)
        : redactJson(origDecoded.body),
    json: includeSensitive ? origJson : redactJson(origJson),
  };
  return { original, origDecoded, origJson, origRawHeaders };
}

export async function replay(host, input, ctx) {
  const { instance } = await requireRunningInstance(host, input);
  const reqId = String((input && input.reqId) || '').trim();
  const session = await findSessionByReqId(host, instance, reqId);
  const origReq = session.req || session.raw?.req || {};
  const origRes = session.res || session.raw?.res || {};
  const mergedHeaders = mergeReplayHeaders(origReq.headers, input?.headers);
  const { dataPayload, base64Payload } = resolveReplayBody(origReq, input);
  const finalUrl = input?.url || session.url;
  const caller = effectiveWhistleWriteCaller(ctx);
  assertReplayTargetSafe({
    origUrl: session.url,
    finalUrl,
    headers: input?.headers,
    instance,
    caller,
  });
  if (input?.rules) {
    const settings = (await host?.settings?.get?.()) || {};
    const rulesText = String(input.rules);
    assertSafeRulesWrite(rulesText, { caller, allowLan: isLanListenEnabled(settings) });
    assertTemporaryRulesSafe(rulesText, { instance, caller });
  }

  const composed = await compose(
    host,
    {
      storage: instance.storage,
      url: finalUrl,
      method: input?.method || origReq.method || 'GET',
      headers: mergedHeaders,
      data: dataPayload,
      base64: base64Payload,
      rules: input?.rules,
      times: input?.times,
      useH2: input?.useH2,
      enableProxyRules: input?.enableProxyRules,
      includeSensitive: input?.includeSensitive,
      __skipComposeSsrfGuard: true,
    },
    ctx,
  );

  const includeSensitive = input?.includeSensitive === true;
  const { original, origDecoded, origJson, origRawHeaders } = buildOriginalSnapshot(origRes, includeSensitive);
  const diff =
    input?.diff === true
      ? diffResponses(
          includeSensitive
            ? { status: origRes.statusCode ?? null, headers: origRawHeaders, body: origDecoded.body, json: origJson }
            : original,
          composed.response,
          { includeSensitive },
        )
      : null;

  return {
    storage: instance.storage,
    port: instance.port,
    reqId,
    request: composed.request,
    original,
    replayed: composed.response,
    ok: composed.ok,
    diff,
  };
}
