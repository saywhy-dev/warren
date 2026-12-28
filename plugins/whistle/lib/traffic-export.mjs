/**
 * Whistle 抓包导出（rules / values / sessions / HAR / Fiddler .saz）、路径守卫与 cURL 转换。
 */
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readlinkSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sha256 } from '../presets.mjs';
import { buildCurlCommand } from '../intents.mjs';
import { buildInternalAuthHeaders } from './lan-guard.mjs';
import { redactSessionObject, redactStringSecrets, redactUrl } from './redact.mjs';
import { COMPOSE_TIMEOUT_MS, RULE_NAME, effectiveWhistleWriteCaller, fail, requireInstance } from './shared.mjs';
import { decodeBody, matchesSessionFilters, trafficFilters, trafficSessionObjects } from './traffic-normalize.mjs';
import { findSessionByReqId } from './traffic-replay.mjs';
import { readRule, requireRunningInstance, statusOf } from './w2-client.mjs';

const MAX_SYMLINK_HOPS = 40;

function splitPathSegments(rawPath) {
  return rawPath.split(/[\\/]+/).filter(Boolean);
}

function resolveRealExportPath(target) {
  const initial = path.resolve(target);
  const parsed = path.parse(initial);
  let current = parsed.root;
  const queue = splitPathSegments(initial.slice(parsed.root.length));
  let hops = 0;

  while (queue.length > 0) {
    const seg = queue.shift();
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      current = path.dirname(current);
      continue;
    }
    const next = path.join(current, seg);
    const stat = lstatSync(next, { throwIfNoEntry: false });
    if (!stat) {
      if (queue.includes('..')) {
        fail('PATH_DENIED', `导出路径含不存在目录后的 .. 回跳: ${target}`);
      }
      return queue.length > 0 ? path.resolve(next, ...queue) : next;
    }
    if (stat.isSymbolicLink()) {
      hops += 1;
      if (hops > MAX_SYMLINK_HOPS) {
        fail('PATH_DENIED', `导出路径符号链接嵌套过深或存在循环: ${target}`);
      }
      const linkVal = readlinkSync(next);
      if (path.isAbsolute(linkVal)) {
        const linkParsed = path.parse(linkVal);
        current = linkParsed.root;
        queue.unshift(...splitPathSegments(linkVal.slice(linkParsed.root.length)));
      } else {
        queue.unshift(...splitPathSegments(linkVal));
      }
      continue;
    }
    if (stat.isDirectory()) {
      current = next;
      continue;
    }
    if (queue.length > 0) {
      fail('PATH_DENIED', `导出路径中间段不是目录: ${target}`);
    }
    current = next;
  }
  return current;
}

function isWithinDir(candidate, root) {
  const clean = root.endsWith(path.sep) && root.length > 1 ? root.slice(0, -1) : root;
  return candidate === clean || candidate.startsWith(clean + path.sep);
}

function isStrictSubDir(candidate, root) {
  const clean = root.endsWith(path.sep) && root.length > 1 ? root.slice(0, -1) : root;
  return candidate !== clean && candidate.startsWith(clean + path.sep);
}

function findEnclosingRepoRoot(startDir) {
  let cursor = path.resolve(startDir);
  while (true) {
    if (existsSync(path.join(cursor, '.git'))) return cursor;
    const parent = path.dirname(cursor);
    if (parent === cursor) return null;
    cursor = parent;
  }
}

function warrenHomeRoot() {
  return process.env.WARREN_HOME ? path.resolve(process.env.WARREN_HOME) : path.join(os.homedir(), '.warren');
}

function assertAgentExportDir(resolved, rawDirectory) {
  const warrenRoot = warrenHomeRoot();
  const warrenRootReal = resolveRealExportPath(warrenRoot);
  const artifactsWhistle = resolveRealExportPath(path.join(warrenRoot, 'artifacts', 'whistle'));
  const tmpRootReal = resolveRealExportPath(os.tmpdir());

  if (isWithinDir(resolved, artifactsWhistle)) return;
  if (isStrictSubDir(resolved, tmpRootReal)) {
    // 若 WARREN_HOME 自身位于系统临时目录下，落入 WARREN_HOME 树内时仅允许 artifacts/whistle（及其子目录）
    if (isWithinDir(resolved, warrenRootReal)) {
      fail('PATH_DENIED', `Agent 导出目录落入 WARREN_HOME 内时仅允许 <WARREN_HOME>/artifacts/whistle: ${rawDirectory}`);
    }
    return;
  }
  fail(
    'PATH_DENIED',
    `Agent 导出目录必须位于 <WARREN_HOME>/artifacts/whistle 或系统临时目录严格子目录下: ${rawDirectory}`,
  );
}

function assertUiExportDir(resolved, rawDirectory) {
  const home = os.homedir();
  const warrenRoot = warrenHomeRoot();
  const tmpRootReal = resolveRealExportPath(os.tmpdir());
  const blockedRoots = [
    path.join(warrenRoot, 'artifacts'),
    resolveRealExportPath(path.join(warrenRoot, 'artifacts')),
    path.join(warrenRoot, 'core'),
    resolveRealExportPath(path.join(warrenRoot, 'core')),
    path.join(warrenRoot, 'whistle'),
    resolveRealExportPath(path.join(warrenRoot, 'whistle')),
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
      ? ['/etc', '/bin', '/sbin', '/usr', '/System', '/private/etc', '/private/var/db']
      : []),
  ];
  for (const root of blockedRoots) {
    if (isWithinDir(resolved, root)) {
      fail('PATH_DENIED', `UI 明文导出禁止写入受保护或 Agent 可读目录: ${rawDirectory}`);
    }
  }
  // 禁止写入代码仓库根及其子目录（若目标在 os.tmpdir() 严格子目录下且本身不是 git 仓，则不误杀）
  const cwdRepo = findEnclosingRepoRoot(process.cwd());
  if (cwdRepo) {
    const cwdRepoReal = resolveRealExportPath(cwdRepo);
    if (isWithinDir(resolved, cwdRepoReal) && !isStrictSubDir(resolved, tmpRootReal)) {
      fail('PATH_DENIED', `UI 明文导出禁止写入代码仓库目录: ${rawDirectory}`);
    }
  }
  const targetRepo = findEnclosingRepoRoot(resolved);
  if (targetRepo && !isStrictSubDir(resolved, tmpRootReal)) {
    fail('PATH_DENIED', `UI 明文导出禁止写入代码仓库目录: ${rawDirectory}`);
  }
}

export function guardExportDirectory(directory, caller = 'agent') {
  if (!directory || !path.isAbsolute(directory)) {
    fail('PATH_DENIED', `导出目录必须是绝对路径: ${directory}`);
  }
  const normalized = path.normalize(directory);
  const resolved = resolveRealExportPath(normalized);
  if (caller === 'ui') {
    assertUiExportDir(resolved, directory);
  } else {
    assertAgentExportDir(resolved, directory);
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

const EXPORT_TYPES = new Set(['har', 'saz', 'fiddler', 'sessions', 'rules', 'values']);

async function buildSessionsExportSpec(host, input, type, filename, includeSensitive) {
  const fileType = type === 'sessions' ? 'whistle' : type;
  let sessions = parseSessionsInput(input);
  if (!sessions.length) {
    // 剥离导出格式字段 type/format，避免误当作 Whistle getSessions 的会话类型过滤条件导致返回 0 条
    const queryInput = input && typeof input === 'object' ? { ...input } : {};
    if (typeof queryInput.type === 'string' && EXPORT_TYPES.has(queryInput.type.toLowerCase())) {
      delete queryInput.type;
    }
    if (typeof queryInput.format === 'string' && EXPORT_TYPES.has(queryInput.format.toLowerCase())) {
      delete queryInput.format;
    }
    sessions = await trafficSessionObjects(host, queryInput);
  }
  const filters = trafficFilters(input);
  sessions = sessions.filter((session) => matchesSessionFilters(session, filters));
  if (!includeSensitive) {
    sessions = sessions.map(redactSessionObject);
  }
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

async function buildExportSpec(host, instance, input, type, filename, includeSensitive) {
  if (type === 'rules') {
    const name = String((input && input.name) || RULE_NAME);
    const rule = await readRule(instance.port, name);
    if (!rule) fail('RULE_NOT_FOUND', `没有规则组 ${name}`);
    const body = includeSensitive ? rule.data : redactStringSecrets(rule.data);
    return { pathname: null, body, contentType: 'text/plain', suffix: 'txt' };
  }
  if (type === 'values') {
    return { pathname: '/cgi-bin/values/export', body: '', contentType: 'application/json', suffix: 'txt' };
  }
  if (type === 'sessions' || type === 'har' || type === 'saz' || type === 'fiddler') {
    return buildSessionsExportSpec(host, input, type, filename, includeSensitive);
  }
  fail('BAD_REQUEST', `未知 export type: ${type}`);
}

async function fetchExportBytes(host, instance, spec, type, includeSensitive) {
  const settings = (await host?.settings?.get?.()) || {};
  const headers = buildInternalAuthHeaders(
    instance.port,
    { 'content-type': spec.contentType },
    settings,
    instance.storage,
  );
  const response = spec.pathname
    ? await fetch(`http://127.0.0.1:${instance.port}${spec.pathname}`, {
        method: spec.pathname === '/cgi-bin/values/export' ? 'GET' : 'POST',
        headers,
        body: spec.pathname === '/cgi-bin/values/export' ? undefined : spec.body,
        signal: AbortSignal.timeout(COMPOSE_TIMEOUT_MS),
      })
    : new Response(spec.body, { status: 200 });
  if (!response.ok) fail('WHISTLE_EXPORT_FAILED', `导出 HTTP ${response.status}`);
  let bytes = Buffer.from(await response.arrayBuffer());
  if (!bytes.length) {
    fail('WHISTLE_EXPORT_EMPTY', `导出 ${type} 返回 0 字节；没有可导出的 session 或 Whistle 拒绝生成`);
  }
  if ((type === 'values' || type === 'rules') && !includeSensitive) {
    bytes = Buffer.from(redactStringSecrets(bytes.toString('utf8')), 'utf8');
  }
  return bytes;
}

export function resolveSafeExportFile(directory, filename, instanceStorage, type, suffix) {
  const requestedFile = filename || `${instanceStorage}-${type}-${Date.now()}.${suffix}`;
  if (
    requestedFile.includes('/') ||
    requestedFile.includes('\\') ||
    requestedFile.includes('\0') ||
    requestedFile === '.' ||
    requestedFile === '..' ||
    path.basename(requestedFile) !== requestedFile
  ) {
    fail('PATH_DENIED', `导出文件名必须是单层纯文件名，禁止路径分隔符、. 或 ..: ${requestedFile}`);
  }
  const realDir = resolveRealExportPath(directory);
  const baseDir = realpathSync(realDir);
  const targetName = path.extname(requestedFile) ? requestedFile : `${requestedFile}.${suffix}`;
  const file = path.resolve(baseDir, targetName);
  if (path.basename(file) !== targetName || realpathSync(path.dirname(file)) !== baseDir) {
    fail('PATH_DENIED', `导出文件名不能逃逸目标目录 ${directory}: ${requestedFile}`);
  }
  if (lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) {
    fail('PATH_DENIED', `禁止覆盖符号链接目标文件: ${file}`);
  }
  return file;
}

function writeFileNoFollow(file, bytes) {
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | (fsConstants.O_NOFOLLOW ?? 0);
  const fd = openSync(file, flags, 0o600);
  try {
    writeFileSync(fd, bytes);
  } finally {
    closeSync(fd);
  }
}

export async function exportData(host, input, ctx) {
  const caller = ctx?.caller === 'ui' ? 'ui' : 'agent';
  const dirCaller = effectiveWhistleWriteCaller(ctx);
  const includeSensitive = caller === 'ui' && input?.includeSensitive === true;
  const instance = await requireInstance(host, input && input.storage);
  if (!(await statusOf(instance.port))) fail('WHISTLE_INSTANCE_DOWN', `实例 ${instance.storage} 没在跑`);
  const type = String((input && (input.type || input.format)) || 'rules');
  const filename = String((input && input.filename) || '').trim();
  const rawDir = String((input && input.directory) || '').trim();
  const directory = guardExportDirectory(rawDir, dirCaller);
  mkdirSync(directory, { recursive: true });
  // 软链 TOCTOU 二次复验：mkdirSync 后再次核对最终 realpath
  const realDirAfterMkdir = realpathSync(directory);
  if (dirCaller === 'ui') {
    assertUiExportDir(realDirAfterMkdir, rawDir);
  } else {
    assertAgentExportDir(realDirAfterMkdir, rawDir);
  }
  const spec = await buildExportSpec(host, instance, input, type, filename, includeSensitive);
  const bytes = await fetchExportBytes(host, instance, spec, type, includeSensitive);
  const file = resolveSafeExportFile(realDirAfterMkdir, filename, instance.storage, type, spec.suffix);
  writeFileNoFollow(file, bytes);
  return {
    storage: instance.storage,
    type,
    file,
    bytes: bytes.length,
    sha256: sha256(bytes),
    sensitiveIncluded: includeSensitive,
  };
}

export async function toCurl(host, input) {
  const { instance } = await requireRunningInstance(host, input);
  const reqId = String((input && input.reqId) || '').trim();
  const session = await findSessionByReqId(host, instance, reqId);
  const includeSensitive = input?.includeSensitive === true;
  const curl = buildCurlCommand(session, { includeSensitive });
  const rawUrl = String(session.url || '');
  return {
    storage: instance.storage,
    port: instance.port,
    reqId,
    method: String(session.req?.method || 'GET').toUpperCase(),
    url: includeSensitive ? rawUrl : redactUrl(rawUrl),
    sensitiveIncluded: includeSensitive,
    curl,
  };
}
