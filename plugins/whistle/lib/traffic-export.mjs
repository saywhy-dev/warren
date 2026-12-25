/**
 * Whistle 抓包导出（rules / values / sessions / HAR / Fiddler .saz）、路径守卫与 cURL 转换。
 */
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sha256 } from '../presets.mjs';
import { buildCurlCommand } from '../intents.mjs';
import { COMPOSE_TIMEOUT_MS, RULE_NAME, fail, requireInstance } from './shared.mjs';
import { decodeBody, matchesSessionFilters, trafficFilters, trafficSessionObjects } from './traffic-normalize.mjs';
import { findSessionByReqId } from './traffic-replay.mjs';
import { readRule, requireRunningInstance, statusOf } from './w2-client.mjs';

function resolveRealExportPath(target) {
  const suffixes = [];
  let cursor = path.resolve(target);
  while (true) {
    try {
      const real = realpathSync(cursor);
      return suffixes.length > 0 ? path.join(real, ...suffixes.reverse()) : real;
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) return path.resolve(target);
      suffixes.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

function isWithinDir(candidate, root) {
  const clean = root.endsWith(path.sep) && root.length > 1 ? root.slice(0, -1) : root;
  return candidate === clean || candidate.startsWith(clean + path.sep);
}

function guardExportDirectory(directory) {
  if (!directory || !path.isAbsolute(directory)) {
    fail('PATH_DENIED', `导出目录必须是绝对路径: ${directory}`);
  }
  const normalized = path.normalize(directory);
  const resolved = resolveRealExportPath(normalized);
  const candidates = resolved === normalized ? [normalized] : [normalized, resolved];
  const home = os.homedir();
  const warrenRoot = process.env.WARREN_HOME ? path.resolve(process.env.WARREN_HOME) : path.join(home, '.warren');
  const blockedRoots = [
    warrenRoot,
    resolveRealExportPath(warrenRoot),
    ...[
      '.ssh',
      '.aws',
      '.gnupg',
      '.kube',
      '.docker',
      '.npmrc',
      '.netrc',
      '.git-credentials',
      'Library/Keychains',
    ].flatMap((rel) => {
      const raw = path.join(home, rel);
      return [raw, resolveRealExportPath(raw)];
    }),
    ...(process.platform !== 'win32'
      ? ['/etc', '/bin', '/sbin', '/usr/bin', '/usr/sbin', '/System', '/private/etc', '/private/var/db']
      : []),
  ];
  for (const candidate of candidates) {
    for (const root of blockedRoots) {
      if (isWithinDir(candidate, root)) {
        fail('PATH_DENIED', `禁止导出到受保护目录: ${directory}`);
      }
    }
  }
  return normalized;
}

export function harEntry(session) {
  const req = session.req || session.raw?.req || {};
  const res = session.res || session.raw?.res || {};
  const started = session.startTime ? new Date(session.startTime).toISOString() : new Date(0).toISOString();
  const elapsed = session.endTime && session.startTime ? session.endTime - session.startTime : 0;
  return {
    startedDateTime: started,
    time: elapsed,
    request: buildHarRequest(session, req),
    response: buildHarResponse(session, res),
    cache: {},
    timings: { send: 0, wait: elapsed, receive: 0 },
  };
}

function buildHarHeaders(headers) {
  return Object.entries(headers || {}).map(([name, value]) => ({ name, value: String(value) }));
}

function buildHarRequest(session, req) {
  const decoded = decodeBody(req, 0);
  const headers = req.headers || session.requestHeaders || {};
  const body = decoded.body || session.requestBody || '';
  return {
    method: req.method || session.method || 'GET',
    url: session.url || '',
    httpVersion: req.httpVersion || 'HTTP/1.1',
    headers: buildHarHeaders(headers),
    queryString: [],
    cookies: [],
    headersSize: -1,
    bodySize: req.size || session.requestSize || 0,
    postData: body
      ? { mimeType: headers['content-type'] || 'application/octet-stream', text: String(body) }
      : undefined,
  };
}

function buildHarResponse(session, res) {
  const decoded = decodeBody(res, 0);
  const headers = res.headers || session.responseHeaders || {};
  const body = decoded.body || session.responseBody || '';
  const size = res.size || session.responseSize || 0;
  return {
    status: res.statusCode ?? session.status ?? 0,
    statusText: '',
    httpVersion: res.httpVersion || 'HTTP/1.1',
    headers: buildHarHeaders(headers),
    cookies: [],
    content: {
      size,
      mimeType: headers['content-type'] || 'application/octet-stream',
      text: String(body || ''),
    },
    redirectURL: headers.location || '',
    headersSize: -1,
    bodySize: size,
  };
}

function parseSessionsInput(input) {
  const sessionRaw = String((input && input.sessions) || '').trim();
  if (!sessionRaw) return [];
  try {
    const parsed = JSON.parse(sessionRaw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (error) {
    fail('BAD_REQUEST', `sessions 不是合法 session JSON: ${error.message}`);
  }
}

async function buildSessionsExportSpec(host, input, type, filename) {
  const fileType = type === 'sessions' ? 'whistle' : type;
  let sessions = parseSessionsInput(input);
  if (!sessions.length) sessions = await trafficSessionObjects(host, input);
  const filters = trafficFilters(input);
  sessions = sessions.filter((session) => matchesSessionFilters(session, filters));
  const exportPayload =
    type === 'har'
      ? {
          log: {
            version: '1.2',
            creator: { name: 'Whistle', version: 'warren-plugin' },
            browser: { name: 'Whistle', version: 'warren-plugin' },
            pages: [],
            entries: sessions.map(harEntry),
            comment: '',
          },
        }
      : sessions;
  const formBody = new URLSearchParams();
  formBody.set('exportFileType', fileType);
  formBody.set('sessions', JSON.stringify(exportPayload, null, 2));
  formBody.set('exportFilename', filename || '');
  const suffix = fileType === 'har' ? 'har' : fileType === 'fiddler' || fileType === 'saz' ? 'saz' : 'txt';
  return {
    pathname: '/cgi-bin/sessions/export',
    body: formBody.toString(),
    contentType: 'application/x-www-form-urlencoded',
    suffix,
  };
}

async function buildExportSpec(host, instance, input, type, filename) {
  if (type === 'rules') {
    const name = String((input && input.name) || RULE_NAME);
    const rule = await readRule(instance.port, name);
    if (!rule) fail('RULE_NOT_FOUND', `没有规则组 ${name}`);
    return { pathname: null, body: rule.data, contentType: 'text/plain', suffix: 'txt' };
  }
  if (type === 'values') {
    return { pathname: '/cgi-bin/values/export', body: '', contentType: 'application/json', suffix: 'txt' };
  }
  if (type === 'sessions' || type === 'har' || type === 'saz' || type === 'fiddler') {
    return buildSessionsExportSpec(host, input, type, filename);
  }
  fail('BAD_REQUEST', `未知 export type: ${type}`);
}

async function fetchExportBytes(instance, spec, type) {
  const response = spec.pathname
    ? await fetch(`http://127.0.0.1:${instance.port}${spec.pathname}`, {
        method: spec.pathname === '/cgi-bin/values/export' ? 'GET' : 'POST',
        headers: { 'content-type': spec.contentType },
        body: spec.pathname === '/cgi-bin/values/export' ? undefined : spec.body,
        signal: AbortSignal.timeout(COMPOSE_TIMEOUT_MS),
      })
    : new Response(spec.body, { status: 200 });
  if (!response.ok) fail('WHISTLE_EXPORT_FAILED', `导出 HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (!bytes.length) {
    fail('WHISTLE_EXPORT_EMPTY', `导出 ${type} 返回 0 字节；没有可导出的 session 或 Whistle 拒绝生成`);
  }
  return bytes;
}

function resolveSafeExportFile(directory, filename, instanceStorage, type, suffix) {
  const requestedFile = filename || `${instanceStorage}-${type}-${Date.now()}.${suffix}`;
  const baseDir = path.resolve(directory);
  const targetName = path.extname(requestedFile) ? requestedFile : `${requestedFile}.${suffix}`;
  const file = path.resolve(baseDir, targetName);
  const rel = path.relative(baseDir, file);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    fail('PATH_DENIED', `导出文件名不能逃逸目标目录 ${directory}: ${requestedFile}`);
  }
  return file;
}

export async function exportData(host, input) {
  const instance = await requireInstance(host, input && input.storage);
  if (!(await statusOf(instance.port))) fail('WHISTLE_INSTANCE_DOWN', `实例 ${instance.storage} 没在跑`);
  const type = String((input && (input.type || input.format)) || 'rules');
  const filename = String((input && input.filename) || '').trim();
  const directory = guardExportDirectory(String((input && input.directory) || '').trim());
  mkdirSync(directory, { recursive: true });
  const spec = await buildExportSpec(host, instance, input, type, filename);
  const bytes = await fetchExportBytes(instance, spec, type);
  const file = resolveSafeExportFile(directory, filename, instance.storage, type, spec.suffix);
  writeFileSync(file, bytes);
  return {
    storage: instance.storage,
    type,
    file,
    bytes: bytes.length,
    sha256: sha256(bytes),
  };
}

export async function toCurl(host, input) {
  const { instance } = await requireRunningInstance(host, input);
  const reqId = String((input && input.reqId) || '').trim();
  const session = await findSessionByReqId(host, instance, reqId);
  const includeSensitive = input?.includeSensitive === true;
  const curl = buildCurlCommand(session, { includeSensitive });
  return {
    storage: instance.storage,
    port: instance.port,
    reqId,
    method: String(session.req?.method || 'GET').toUpperCase(),
    url: String(session.url || ''),
    sensitiveIncluded: includeSensitive,
    curl,
  };
}
