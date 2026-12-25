/**
 * 防爆上下文的流量概览（`trafficSummary`）、单条详情（`trafficDetail`）与 Agent 参数强钳位（W-05）。
 *
 * - `trafficSummary` 严格限制输出 JSON UTF-8 字节数 `< 4096`（4 KB）；
 * - Agent 通道（`caller !== 'ui'`）强制钳位 `payloadLimit` 至 `256..32768`（默认 `4096`），
 *   禁止 `0`/负数/`null`/`NaN` 代表不截断；`count` 钳位至 `1..50`（默认 `20`）。
 */
import { computeTimings, extractMatchedRules } from '../intents.mjs';
import { redactHeaderMap, redactJson, redactStringSecrets, redactUrl } from './redact.mjs';
import { fail } from './shared.mjs';
import { decodeBody, matchesSessionFilters, trafficFilters, trafficSessionObjects } from './traffic-normalize.mjs';
import { findSessionByReqId } from './traffic-replay.mjs';
import { requireRunningInstance } from './w2-client.mjs';

const AGENT_PAYLOAD_MIN = 256;
const AGENT_PAYLOAD_MAX = 32768;
const AGENT_PAYLOAD_DEFAULT = 4096;
const AGENT_COUNT_MAX = 50;
const AGENT_COUNT_DEFAULT = 20;
const TRAFFIC_SUMMARY_MAX_BYTES = 4096;

function clampAgentPayloadLimit(raw) {
  if (raw === undefined || raw === null || raw === '') return AGENT_PAYLOAD_DEFAULT;
  const num = Number(raw);
  if (!Number.isFinite(num)) return AGENT_PAYLOAD_DEFAULT;
  if (num < AGENT_PAYLOAD_MIN) return AGENT_PAYLOAD_MIN;
  if (num > AGENT_PAYLOAD_MAX) return AGENT_PAYLOAD_MAX;
  return Math.floor(num);
}

function clampAgentCount(raw) {
  if (raw === undefined || raw === null || raw === '') return AGENT_COUNT_DEFAULT;
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return AGENT_COUNT_DEFAULT;
  if (num > AGENT_COUNT_MAX) return AGENT_COUNT_MAX;
  return Math.floor(num);
}

export function clampAgentTrafficInput(input, ctx) {
  if (ctx?.caller === 'ui') return input;
  const base = input && typeof input === 'object' ? { ...input } : {};
  base.includeSensitive = false;
  base.payloadLimit = clampAgentPayloadLimit(base.payloadLimit);
  base.count = clampAgentCount(base.count);
  if (base.dumpCount != null) {
    base.dumpCount = clampAgentCount(base.dumpCount);
  }
  return base;
}

function domainOfUrl(rawUrl) {
  const str = String(rawUrl || '');
  if (!URL.canParse(str)) return 'unknown';
  return new URL(str).host || 'unknown';
}

function statusBucketOf(code) {
  const n = Number(code);
  if (!Number.isFinite(n) || n <= 0) return 'other';
  if (n >= 200 && n < 300) return '2xx';
  if (n >= 300 && n < 400) return '3xx';
  if (n >= 400 && n < 500) return '4xx';
  if (n >= 500 && n < 600) return '5xx';
  return 'other';
}

function compactUrlForSummary(rawUrl, maxLen = 96) {
  const cleaned = redactUrl(rawUrl);
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen - 3)}...`;
}

function buildCompactRow(session, maxUrlLen = 96) {
  const req = session.req || session.raw?.req || {};
  const res = session.res || session.raw?.res || {};
  const timings = computeTimings(session);
  const status =
    res.statusCode != null ? Number(res.statusCode) : session.status != null ? Number(session.status) : null;
  const size = res.size ?? session.responseSize ?? null;
  return {
    reqId: String(session.id || session.entryId || ''),
    method: String(req.method || session.method || 'GET').toUpperCase(),
    status,
    durationMs: timings.total,
    size,
    url: compactUrlForSummary(session.url || '', maxUrlLen),
  };
}

function byteSize(obj) {
  return Buffer.byteLength(JSON.stringify(obj), 'utf8');
}

function aggregateSessions(sessions) {
  const statusBuckets = { '2xx': 0, '3xx': 0, '4xx': 0, '5xx': 0, other: 0 };
  const domainStats = new Map();
  const errorClusters = new Map();
  let errorCount = 0;

  for (const s of sessions) {
    const res = s.res || s.raw?.res || {};
    const status = res.statusCode != null ? Number(res.statusCode) : s.status != null ? Number(s.status) : 0;
    const bucket = statusBucketOf(status);
    statusBuckets[bucket] += 1;
    const isErr = status >= 400 || bucket === '4xx' || bucket === '5xx';
    if (isErr) errorCount += 1;

    const domain = domainOfUrl(s.url);
    const dStat = domainStats.get(domain) ?? { domain, count: 0, errors: 0 };
    dStat.count += 1;
    if (isErr) dStat.errors += 1;
    domainStats.set(domain, dStat);

    if (isErr) {
      const safeUrl = redactUrl(s.url);
      const pathPart = URL.canParse(safeUrl)
        ? new URL(safeUrl).pathname.slice(0, 48)
        : String(s.url || '').slice(0, 48);
      const key = `${status}:${domain}${pathPart}`;
      const cluster = errorClusters.get(key) ?? { status, endpoint: `${domain}${pathPart}`, count: 0 };
      cluster.count += 1;
      errorClusters.set(key, cluster);
    }
  }

  return { statusBuckets, domainStats, errorClusters, errorCount };
}

function trimSummaryToBudget(base) {
  const candidate = { ...base };
  if (byteSize(candidate) < TRAFFIC_SUMMARY_MAX_BYTES) return candidate;

  // Step 1: shrink compact URLs and drop least-critical rows
  if (Array.isArray(candidate.recent)) {
    candidate.recent = candidate.recent.map((r) => ({ ...r, url: r.url.slice(0, 56) }));
  }
  while (
    Array.isArray(candidate.recent) &&
    candidate.recent.length > 0 &&
    byteSize(candidate) >= TRAFFIC_SUMMARY_MAX_BYTES
  ) {
    candidate.recent = candidate.recent.slice(0, candidate.recent.length - 1);
    candidate.truncated = true;
  }
  // Step 2: trim slowTop
  while (
    Array.isArray(candidate.slowTop) &&
    candidate.slowTop.length > 0 &&
    byteSize(candidate) >= TRAFFIC_SUMMARY_MAX_BYTES
  ) {
    candidate.slowTop = candidate.slowTop.slice(0, candidate.slowTop.length - 1);
    candidate.truncated = true;
  }
  // Step 3: trim errorClusters and topDomains
  while (
    Array.isArray(candidate.errorClusters) &&
    candidate.errorClusters.length > 0 &&
    byteSize(candidate) >= TRAFFIC_SUMMARY_MAX_BYTES
  ) {
    candidate.errorClusters = candidate.errorClusters.slice(0, candidate.errorClusters.length - 1);
    candidate.truncated = true;
  }
  while (
    Array.isArray(candidate.topDomains) &&
    candidate.topDomains.length > 0 &&
    byteSize(candidate) >= TRAFFIC_SUMMARY_MAX_BYTES
  ) {
    candidate.topDomains = candidate.topDomains.slice(0, candidate.topDomains.length - 1);
    candidate.truncated = true;
  }
  return candidate;
}

export async function trafficSummary(host, input, _ctx) {
  const { instance } = await requireRunningInstance(host, input);
  const filters = trafficFilters(input);
  const rawSessions = await trafficSessionObjects(host, input);
  const sessions = rawSessions.filter((s) => matchesSessionFilters(s, filters));

  const { statusBuckets, domainStats, errorClusters, errorCount } = aggregateSessions(sessions);

  const topDomains = [...domainStats.values()].sort((a, b) => b.count - a.count || b.errors - a.errors).slice(0, 6);

  const clusters = [...errorClusters.values()].sort((a, b) => b.count - a.count).slice(0, 6);

  const compactRows = sessions.map((s) => buildCompactRow(s, 80));
  const slowTop = [...compactRows]
    .filter((r) => typeof r.durationMs === 'number' && Number.isFinite(r.durationMs))
    .sort((a, b) => (b.durationMs ?? 0) - (a.durationMs ?? 0))
    .slice(0, 5);

  const recent = compactRows.slice(-10).reverse();

  const summary = {
    source: 'whistle-summary',
    storage: instance.storage,
    port: instance.port,
    total: sessions.length,
    errorCount,
    statusBuckets,
    topDomains,
    slowTop,
    errorClusters: clusters,
    recent,
    truncated: false,
  };

  return trimSummaryToBudget(summary);
}

function redactDecodedBody(decoded, headers) {
  if (typeof decoded.body === 'string') {
    const ct =
      headers && typeof headers === 'object'
        ? String(Object.entries(headers).find(([k]) => k.toLowerCase() === 'content-type')?.[1] ?? '')
        : '';
    return redactStringSecrets(decoded.body, ct);
  }
  return redactJson(decoded.body);
}

export async function trafficDetail(host, input, ctx) {
  const { instance } = await requireRunningInstance(host, input);
  const reqId = String((input && input.reqId) || '').trim();
  if (!reqId) fail('BAD_REQUEST', 'trafficDetail 需要 reqId');
  const session = await findSessionByReqId(host, instance, reqId);
  const req = session.req || session.raw?.req || {};
  const res = session.res || session.raw?.res || {};
  const isUi = ctx?.caller === 'ui';
  const includeSensitive = isUi && input?.includeSensitive === true;
  const payloadLimit = isUi
    ? Number(input?.payloadLimit ?? AGENT_PAYLOAD_MAX) || AGENT_PAYLOAD_MAX
    : clampAgentPayloadLimit(input?.payloadLimit);

  const reqDecoded = decodeBody(req, payloadLimit);
  const resDecoded = decodeBody(res, payloadLimit);

  return {
    source: 'whistle-detail',
    storage: instance.storage,
    port: instance.port,
    reqId,
    url: includeSensitive ? String(session.url || '') : redactUrl(session.url || ''),
    method: String(req.method || session.method || 'GET').toUpperCase(),
    status: res.statusCode != null ? Number(res.statusCode) : null,
    requestHeaders: redactHeaderMap(req.headers, !includeSensitive),
    responseHeaders: redactHeaderMap(res.headers, !includeSensitive),
    requestBody: includeSensitive ? reqDecoded.body : redactDecodedBody(reqDecoded, req.headers),
    responseBody: includeSensitive ? resDecoded.body : redactDecodedBody(resDecoded, res.headers),
    requestBodyTruncated: Boolean(reqDecoded.truncated),
    responseBodyTruncated: Boolean(resDecoded.truncated),
    requestSize: req.size ?? null,
    responseSize: res.size ?? null,
    timings: computeTimings(session),
    matchedRules: extractMatchedRules(session.rules),
    sensitiveIncluded: includeSensitive,
  };
}
