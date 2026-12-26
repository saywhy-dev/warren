/**
 * Whistle 抓包数据解码、脱敏、归一化、过滤与会话读取辅助。
 */
import { agentApiFor, isAgentApiVersion } from '../agent-api.mjs';
import { computeTimings, extractMatchedRules } from '../intents.mjs';
import { redactHeaderMap, redactJson, redactStringSecrets, redactUrl } from './redact.mjs';
import { decodeBase64MaybeCompressed } from './redact-formats.mjs';
import { fail, requireInstance } from './shared.mjs';
import { callJson, instancePid, resolveW2, statusOf } from './w2-client.mjs';

export { redactHeaderMap };

function headerValueOf(headers, targetName) {
  if (!headers || typeof headers !== 'object') return '';
  const target = targetName.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (String(k).toLowerCase() === target) return Array.isArray(v) ? v.join('; ') : String(v ?? '');
  }
  return '';
}

export function decodeBody(part, limit = 128 * 1024, options = {}) {
  if (!part || typeof part !== 'object') return { body: '', encoding: null };
  const raw = typeof part.base64 === 'string' ? part.base64 : '';
  const contentEncoding = headerValueOf(part.headers, 'content-encoding');
  const contentType = headerValueOf(part.headers, 'content-type');
  let text = '';
  if (raw) text = decodeBase64MaybeCompressed(raw, contentEncoding, contentType);
  else if (typeof part.body === 'string') text = part.body;
  // 脱敏必须先于按 payloadLimit 截断，防止截断 JSON 导致敏感字段绕过解析漏脱敏
  if (options.redact === true && text) {
    text = redactStringSecrets(text, contentType);
  }
  const truncated = Boolean(limit && text.length > limit);
  const body = truncated ? text.slice(0, limit) : text;
  let parsed;
  try {
    parsed = body ? JSON.parse(body) : '';
  } catch {
    parsed = body;
  }
  return { body: parsed, encoding: raw ? 'base64' : 'text', truncated };
}

function firstRequestId(obj) {
  if (!obj || typeof obj !== 'object') return null;
  for (const key of ['RequestId', 'requestId', 'request_id', 'reqId', 'req_id']) {
    if (obj[key]) return String(obj[key]);
  }
  return null;
}

function requestIdOf(req, res, body) {
  for (const source of [body, res, req]) {
    const found = firstRequestId(source);
    if (found) return found;
  }
  for (const source of [body, res]) {
    const data = source && source.data;
    if (!data || typeof data !== 'object') continue;
    const found = firstRequestId(data) || firstRequestId(data.Response);
    if (found) return found;
  }
  return null;
}

function asObject(value) {
  return value && typeof value === 'object' ? value : null;
}

function pickReqRes(item) {
  const raw = asObject(item?.raw);
  const req = asObject(raw?.req) || asObject(item?.req) || {};
  const res = asObject(raw?.res) || asObject(item?.res) || {};
  return { req, res };
}

function normalizeTiming(item) {
  return {
    dnsTime: item?.dnsTime ?? null,
    requestTime: item?.requestTime ?? null,
    responseTime: item?.responseTime ?? null,
    endTime: item?.endTime ?? null,
  };
}

function normalizeEntryUrl(item, redact) {
  if (item?.url == null) return '';
  return redact ? redactUrl(item.url) : String(item.url);
}

function redactDecodedValue(value, headers) {
  if (typeof value === 'string') {
    const ct =
      headers && typeof headers === 'object'
        ? String(Object.entries(headers).find(([k]) => k.toLowerCase() === 'content-type')?.[1] ?? '')
        : '';
    return redactStringSecrets(value, ct);
  }
  return redactJson(value);
}

function resolvePayloadLimit(input, redact) {
  if (!redact) {
    return Number(input.payloadLimit ?? 128 * 1024);
  }
  const raw = input.payloadLimit;
  if (raw === undefined || raw === null || raw === '') return 4096;
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 256) return 256;
  if (num > 32768) return 32768;
  return Math.floor(num);
}

export function normalizeTrafficEntry(id, item, input = {}) {
  const { req, res } = pickReqRes(item);
  const redact = input.includeSensitive !== true;
  const payloadLimit = resolvePayloadLimit(input, redact);
  const reqDecoded = decodeBody(req, payloadLimit, { redact });
  const resDecoded = decodeBody(res, payloadLimit, { redact });
  const includeRawRules = input.includeRawRules === true || !redact;
  return {
    source: 'whistle-live',
    entryId: String(id),
    startTime: item?.startTime ?? null,
    endTime: item?.endTime ?? null,
    url: normalizeEntryUrl(item, redact),
    method: req.method ?? null,
    status: res.statusCode != null ? Number(res.statusCode) : null,
    requestHeaders: redactHeaderMap(req.headers, redact),
    responseHeaders: redactHeaderMap(res.headers, redact),
    requestBody: redact ? redactDecodedValue(reqDecoded.body, req.headers) : reqDecoded.body,
    responseBody: redact ? redactDecodedValue(resDecoded.body, res.headers) : resDecoded.body,
    // Keep the raw request/response needed by HAR/session export. These fields
    // are only present when explicitly requested and never enter normal
    // `traffic` output.
    ...(input.keepRaw === true ? { raw: { req, res } } : {}),
    // A source item is either a raw Whistle record or an already-normalized
    // traffic entry. Keep both shapes usable so export can consume the same
    // data without re-fetching.
    requestBodyEncoding: reqDecoded.encoding || item.requestBodyEncoding || null,
    responseBodyEncoding: resDecoded.encoding || item.responseBodyEncoding || null,
    requestBodyTruncated: Boolean(reqDecoded.truncated || item.requestBodyTruncated),
    responseBodyTruncated: Boolean(resDecoded.truncated || item.responseBodyTruncated),
    requestSize: req.size ?? item.requestSize ?? null,
    responseSize: res.size ?? item.responseSize ?? null,
    requestId: requestIdOf(req, res, resDecoded.body),
    ...(includeRawRules ? { rules: item?.rules || {}, rulesHeaders: item?.rulesHeaders || {} } : {}),
    matchedRules: extractMatchedRules(item?.rules),
    timings: computeTimings(item),
    timing: normalizeTiming(item),
  };
}

export function trafficFilters(input) {
  const urls = [].concat(input && input.urls ? input.urls : input && input.url ? input.url : []);
  const methods = []
    .concat(input && input.methods ? input.methods : input && input.method ? input.method : [])
    .map((item) => String(item).toUpperCase());
  const statuses = []
    .concat(input && input.statuses ? input.statuses : input && input.status ? input.status : [])
    .map(Number);
  const since = input && input.since != null ? Number(input.since) : null;
  return { urls, methods, statuses, since };
}

export function matchesSessionFilters(session, filters) {
  const { urls, methods, statuses, since } = filters;
  const url = String(session.url || '');
  const method = String(session.req?.method || session.method || '').toUpperCase();
  const status = Number(session.res?.statusCode ?? session.status);
  if (urls.length && !urls.some((part) => url.includes(String(part)))) return false;
  if (methods.length && !methods.includes(method)) return false;
  if (statuses.length && !statuses.includes(status)) return false;
  if (since != null && !(Number(session.startTime) >= since)) return false;
  return true;
}

export function selectTraffic(rows, input = {}) {
  const { urls, methods, statuses, since } = trafficFilters(input);
  return Object.entries(rows || {})
    .filter(([, item]) => item && typeof item === 'object')
    .map(([id, item]) => normalizeTrafficEntry(id, item, input))
    .filter((entry) => {
      if (urls.length && !urls.some((part) => String(entry.url || '').includes(String(part)))) return false;
      if (methods.length && !methods.includes(String(entry.method || '').toUpperCase())) return false;
      if (statuses.length && !statuses.includes(Number(entry.status))) return false;
      if (since != null && !(Number(entry.startTime) >= since)) return false;
      return true;
    })
    .sort((a, b) => Number(a.startTime || 0) - Number(b.startTime || 0));
}

function hasServerSessionFilters(input) {
  if (!input || typeof input !== 'object') return false;
  return Boolean(
    input.type ||
    input.subUrl ||
    input.statusCode !== undefined ||
    input.reqHeader ||
    input.resHeader ||
    input.startId !== undefined ||
    input.latest !== undefined,
  );
}

function hasLegacyGetDataCursor(input) {
  if (!input || typeof input !== 'object') return false;
  return Boolean(input.ids || input.statusQuery || input.lastRowId != null || input.dumpCount != null);
}

function resolveSubUrl(input) {
  if (input.subUrl) return String(input.subUrl);
  if (typeof input.url === 'string' && input.url.trim()) return input.url.trim();
  if (Array.isArray(input.urls) && input.urls.length === 1) return String(input.urls[0]);
  return undefined;
}

function normalizeHeaderFilter(header) {
  if (!header || typeof header !== 'object') return undefined;
  return {
    ...header,
    name: String(header.name || header.key || '').toLowerCase(),
  };
}

function buildSessionApiOptions(input = {}) {
  const opts = {};
  if (input.type) opts.type = String(input.type);
  const subUrl = resolveSubUrl(input);
  if (subUrl) opts.subUrl = subUrl;
  const method = input.method ?? input.methods;
  if (method) opts.method = method;
  const statusCode = input.statusCode ?? input.statuses ?? input.status;
  if (statusCode !== undefined) opts.statusCode = statusCode;
  const reqHeader = normalizeHeaderFilter(input.reqHeader);
  if (reqHeader) opts.reqHeader = reqHeader;
  const resHeader = normalizeHeaderFilter(input.resHeader);
  if (resHeader) opts.resHeader = resHeader;
  if (input.startId !== undefined) opts.startId = input.startId;
  if (input.startTime != null) opts.startTime = Number(input.startTime);
  if (input.since != null && opts.startTime == null) opts.startTime = Number(input.since);
  if (input.latest !== undefined) opts.latest = Boolean(input.latest);
  else if (opts.startId === undefined && opts.startTime === undefined) opts.latest = true;
  if (input.count != null) opts.count = Number(input.count);
  return opts;
}

export function requireLiveAgentInstance(instance, status, pid) {
  if (!status) {
    fail('WHISTLE_INSTANCE_DOWN', `实例 ${instance.storage} 没在跑`);
  }
  if (status.storage !== instance.storage) {
    fail(
      'WHISTLE_INSTANCE_MISMATCH',
      `端口 ${instance.port} 被 ${status.storage || '未知实例'} 占用，不是 ${instance.storage}`,
    );
  }
  if (!Number.isInteger(pid) || pid <= 0) {
    fail('WHISTLE_API_INSTANCE_UNKNOWN', `找不到实例 ${instance.storage} 的有效 pid`);
  }
  return { ...instance, pid };
}

export async function liveAgentInstance(host, instance) {
  const status = /** @type {{ storage?: string, version?: string | null } | null} */ (await statusOf(instance.port));
  const settings = await host.settings.get();
  const pid = await instancePid(instance, settings);
  return requireLiveAgentInstance(instance, status, pid);
}

export async function tryGetSessionsViaAgentApi(host, registered, status, input) {
  if (!isAgentApiVersion(status?.version) || hasLegacyGetDataCursor(input)) return null;
  try {
    const settings = await host.settings.get();
    const pid = await instancePid(registered, settings);
    if (!Number.isInteger(pid) || pid <= 0) return null;
    const live = requireLiveAgentInstance(registered, status, pid);
    const w2 = await resolveW2(host);
    const api = agentApiFor(live, w2);
    const sessions = await api.network.getSessions(buildSessionApiOptions(input));
    return Array.isArray(sessions) ? sessions : null;
  } catch (error) {
    if (hasServerSessionFilters(input) && error?.code === 'WHISTLE_API_LOAD_FAILED') {
      return null;
    }
    return null;
  }
}

export async function trafficSessionObjects(host, input) {
  const instance = await requireInstance(host, input && input.storage);
  const status = /** @type {{ storage?: string, version?: string | null } | null} */ (await statusOf(instance.port));
  if (!status) fail('WHISTLE_INSTANCE_DOWN', `实例 ${instance.storage} 没在跑`);
  const apiSessions = await tryGetSessionsViaAgentApi(host, instance, status, input);
  if (apiSessions) {
    return apiSessions.map((item, idx) => ({
      ...item,
      id: String(item.id || idx),
      raw: { req: item.req || {}, res: item.res || {} },
    }));
  }
  const params = new URLSearchParams();
  if (input && input.ids) params.set('ids', [].concat(input.ids).join(','));
  if (input && input.startTime != null) params.set('startTime', String(input.startTime));
  if (input && input.lastRowId != null) params.set('lastRowId', String(input.lastRowId));
  if (input && input.dumpCount != null) params.set('dumpCount', String(input.dumpCount));
  if (input && input.dumpCount == null && input && input.count != null) {
    params.set('count', String(input.count));
  }
  const data = await callJson(instance.port, `/cgi-bin/get-data?${params.toString()}`);
  const rows = data.data && data.data.data;
  return Object.entries(rows || {})
    .filter(([, item]) => item && typeof item === 'object')
    .map(([id, item]) => ({
      ...item,
      id,
      raw: { req: item.req || {}, res: item.res || {} },
    }));
}
