/**
 * Whistle 2.10.7+ Local Agent API 的隔离适配层。
 *
 * 官方 api.js 通过 `w2 root bin/api` 定位当前安装的 Whistle。Whistle 的
 * client 发现逻辑读 `~/.whistle_client.pid`，而 Warren 同时托管多个 storage
 * 实例；所以每次调用都必须在独立的 HOME 下加载 API，不能使用全局 HOME。
 */
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import http from 'node:http';
import { gunzipSync } from 'node:zlib';
import os from 'node:os';
import path from 'node:path';
import { ignoreExpectedCleanupError } from './lib/expected-error.mjs';
import { readSpecialAuthForPort } from './lib/lan-guard.mjs';
import { redactErrorText } from './lib/redact.mjs';

const require = createRequire(import.meta.url);
/** @type {Map<string, Promise<string>>} */
const cache = new Map();
/** @type {Map<string, Set<string>>} */
const isolatedHomes = new Map();
const TEMP_FILE_RE = /^(?:\/?temp\/)?([\da-f]{64})(?:\.[\w.-]+)?$/;

function trackIsolatedHome(storage, homeDir) {
  const key = String(storage || '');
  let dirs = isolatedHomes.get(key);
  if (!dirs) {
    dirs = new Set();
    isolatedHomes.set(key, dirs);
  }
  dirs.add(homeDir);
}

export function cleanupIsolatedAgentHomes(storage) {
  const removeDir = (dir) => {
    rmSync(dir, { recursive: true, force: true });
  };
  if (storage) {
    const key = String(storage);
    const dirs = isolatedHomes.get(key);
    if (!dirs) return 0;
    for (const dir of dirs) removeDir(dir);
    const count = dirs.size;
    isolatedHomes.delete(key);
    return count;
  }
  let count = 0;
  for (const dirs of isolatedHomes.values()) {
    for (const dir of dirs) {
      removeDir(dir);
      count += 1;
    }
  }
  isolatedHomes.clear();
  cache.clear();
  return count;
}

process.once('exit', () => {
  cleanupIsolatedAgentHomes();
});

/** @returns {never} */
function fail(code, message) {
  throw Object.assign(new Error(message), { code });
}

function normalizeVersion(version) {
  return String(version || '')
    .split('.')
    .map((item) => Number(item));
}

export function isAgentApiVersion(version) {
  const [major, minor, patch] = normalizeVersion(version);
  return major > 2 || (major === 2 && (minor > 10 || (minor === 10 && patch >= 7)));
}

function readInstancePid(instance) {
  const livePid = Number(instance.pid);
  const livePort = Number(instance.port);
  if (Number.isInteger(livePid) && livePid > 0 && livePort > 0) {
    return {
      pid: livePid,
      options: {
        port: livePort,
        specialAuth: String(instance.specialAuth || ''),
      },
    };
  }
  if (instance.pidFile) {
    try {
      const raw = readFileSync(instance.pidFile, 'utf8').trim();
      const [pid, _host, port, ...rest] = raw.split(',');
      if (Number(port) === Number(instance.port) && Number(pid) > 0) {
        return { pid: Number(pid), options: { port: Number(port), specialAuth: rest[0] || '' } };
      }
    } catch (err) {
      ignoreExpectedCleanupError(err, 'enoent', { context: 'whistle:readInstancePid' });
    }
  }
  const home = process.env.WARREN_HOME ? path.resolve(process.env.WARREN_HOME) : path.join(os.homedir(), '.warren');
  const roots = [
    path.join(home, 'whistle', '.startingAppData'),
    path.join(home, '.startingAppData'),
    path.join(os.homedir(), '.startingAppData'),
  ];
  if (instance.startingDataDir) roots.unshift(path.join(instance.startingDataDir, '.startingAppData'));
  for (const root of roots) {
    for (const name of [`#${instance.storage}#`, `%23${instance.storage}%23`]) {
      const file = path.join(root, name);
      let raw;
      try {
        raw = readFileSync(file, 'utf8');
      } catch (err) {
        ignoreExpectedCleanupError(err, 'enoent', { context: 'whistle:readStartingAppData' });
        continue;
      }
      let data;
      try {
        data = JSON.parse(raw);
      } catch (err) {
        console.warn(`[whistle:readStartingAppData] pid 元数据 JSON 解析失败 (${file}):`, err);
        continue;
      }
      if (Number(data?.options?.port) === Number(instance.port) && Number.isInteger(data?.pid)) {
        return data;
      }
    }
  }
  return null;
}

/**
 * 官方 api.js 依赖 homedir() 找 client pid。这里用独立的 HOME 目录，
 * 避免影响当前进程和用户的全局 ~/.whistle_client.pid。
 */
function isolateHome(instance) {
  const record = readInstancePid(instance);
  const pid = record?.pid;
  const port = Number(instance.port);
  if (!Number.isInteger(pid) || pid <= 0 || !port) {
    fail('WHISTLE_API_INSTANCE_UNKNOWN', `找不到实例 ${instance.storage} 的 pid/port`);
  }
  const home = path.join(os.tmpdir(), `warren-whistle-api-${instance.storage}-${pid}`);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const rawAuth = String(
    record?.options?.specialAuth ||
      readSpecialAuthForPort(port, null, instance.storage, instance.startingDataDir) ||
      '',
  );
  const auth = /^[A-Za-z0-9._~-]+$/.test(rawAuth) ? rawAuth : '';
  const client = `${pid},127.0.0.1,${port},${auth}\n`;
  writeFileSync(path.join(home, '.whistle_client.pid'), client, { mode: 0o600 });
  trackIsolatedHome(instance.storage, home);
  return home;
}

function resolveBundledApiPath(w2) {
  if (w2?.source === 'bundled' && w2?.scriptFile) {
    const candidate = path.join(path.dirname(w2.scriptFile), 'api.js');
    if (existsSync(candidate)) return candidate;
  }
  return '';
}

function execW2RootApiAsync(w2, home) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      w2.file,
      [...w2.prefixArgs, 'root', 'bin/api'],
      {
        env: { ...process.env, ...w2.env, HOME: home },
        encoding: 'utf8',
        timeout: 5000,
        killSignal: 'SIGKILL',
      },
      (error, stdout, stderr) => {
        if (error || !stdout?.trim()) {
          reject(
            Object.assign(
              new Error(`加载官方 Agent API 失败: ${redactErrorText(stderr || stdout || error?.message || '空输出')}`),
              { code: 'WHISTLE_API_LOAD_FAILED' },
            ),
          );
          return;
        }
        resolve(stdout.trim());
      },
    );
    child.on('error', (err) => {
      reject(
        Object.assign(new Error(`加载官方 Agent API 失败: ${redactErrorText(err?.message || err)}`), {
          code: 'WHISTLE_API_LOAD_FAILED',
        }),
      );
    });
  });
}

async function apiModulePath(instance, w2) {
  // 内置 whistle 直接按相对路径加载 bin/api.js，零子进程、零 spawnSync、零 /tmp 泄漏
  const bundledApi = resolveBundledApiPath(w2);
  if (bundledApi) return bundledApi;

  const home = isolateHome(instance);
  const key = `${w2.display}:${home}:${instance.storage}`;
  const cached = cache.get(key);
  if (cached) return cached;
  const pending = execW2RootApiAsync(w2, home);
  cache.set(key, pending);
  try {
    return await pending;
  } catch (err) {
    cache.delete(key);
    throw err;
  }
}

/**
 * 执行一次官方 API 调用。调用方必须显式传入 storage 对应的 instance。
 * 这里不读取全局 ~/.whistle_client.pid，也不猜测 8899。
 */
async function requestPort(instance, pathname, data, type) {
  const port = Number(instance.port);
  if (!port) fail('WHISTLE_API_INSTANCE_UNKNOWN', '实例缺少端口');
  const body = data == null ? null : typeof data === 'string' ? data : JSON.stringify(data);
  const headers = body
    ? { 'content-type': typeof data === 'string' ? 'application/x-www-form-urlencoded' : 'application/json' }
    : {};
  const specialAuth =
    String(instance.specialAuth || '') ||
    readSpecialAuthForPort(port, null, instance.storage, instance.startingDataDir);
  if (specialAuth) {
    headers['x-whistle-special-auth'] = specialAuth;
  }
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: `/cgi-bin/${pathname}`,
        method: body ? 'POST' : 'GET',
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const raw = Buffer.concat(chunks);
          if (res.statusCode !== 200) {
            reject(Object.assign(new Error(`HTTP ${res.statusCode}`), { code: 'WHISTLE_API_HTTP' }));
            return;
          }
          if (type === 'raw') {
            resolve(raw);
            return;
          }
          const decoded =
            String(res.headers['content-encoding'] || '').toLowerCase() === 'gzip' ? gunzipSync(raw) : raw;
          const text = decoded.toString('utf8');
          try {
            resolve(JSON.parse(text));
          } catch {
            reject(
              Object.assign(new Error(`非 JSON: ${redactErrorText(text.slice(0, 200))}`), {
                code: 'WHISTLE_API_NON_JSON',
              }),
            );
          }
        });
      },
    );
    req.on('error', reject);
    if (body) req.end(body);
    else req.end();
  });
}

export const AGENT_ENDPOINTS = {
  'network.getStatus': ['status'],
  'network.getSessions': ['sessions'],
  'network.getFrames': ['frames'],
  'network.request': ['composer'],
  'network.saveSessions': ['saved/save'],
  'network.getSavedSessions': ['saved/sessions'],
  'network.abort': ['abort'],
  'rules.getStatus': ['rules/status'],
  'rules.getList': ['rules/list'],
  'rules.get': ['rules/value'],
  'rules.add': ['rules/add'],
  'rules.select': ['rules/select2'],
  'rules.unselect': ['rules/unselect2'],
  'rules.moveToTop': ['rules/move-top'],
  'rules.isMultiSelect': ['rules/is-multi-select'],
  'rules.setMultiSelect': ['rules/allow-multiple-choice'],
  'rules.setLaterFirst': ['rules/enable-back-rules-first'],
  'rules.turnOn': ['rules/disable-all-rules'],
  'rules.turnOff': ['rules/disable-all-rules'],
  'values.getList': ['values/list'],
  'values.get': ['values/value'],
  'values.add': ['values/add'],
  'values.remove': ['values/remove'],
  'values.rename': ['values/rename'],
  'plugins.getStatus': ['plugins/status'],
  'plugins.getList': ['plugins/list'],
  'plugins.get': ['plugins/plugin'],
  'plugins.select': ['plugins/disable-plugin'],
  'plugins.unselect': ['plugins/disable-plugin'],
  'plugins.turnOn': ['plugins/disable-all-plugins'],
  'plugins.turnOff': ['plugins/disable-all-plugins'],
  isEnabledHTTPS: ['is-enabled-https'],
  setEnableHTTPS: ['intercept-https-connects'],
  getRootCA: ['rootca'],
  createFile: ['temp/create'],
  getFile: ['temp/get'],
  createUrl: ['temp/create'],
};

const METHOD_ALIASES = {
  isEnabledHttps: 'isEnabledHTTPS',
  'https.isEnabled': 'isEnabledHTTPS',
  setEnableHttps: 'setEnableHTTPS',
  'https.setEnabled': 'setEnableHTTPS',
  'https.getRootCA': 'getRootCA',
  'files.create': 'createFile',
  'files.get': 'getFile',
  'network.createUrl': 'createUrl',
};

const CGI_ONLY_METHODS = new Set(['values.remove', 'values.rename']);

const GROUP_OVERRIDE = {
  createFile: 'files',
  getFile: 'files',
  createUrl: 'network',
};

const ACTION_OVERRIDE = {
  isEnabledHTTPS: 'isEnabled',
  setEnableHTTPS: 'setEnabled',
  getRootCA: 'getRootCA',
  createFile: 'create',
  getFile: 'get',
  createUrl: 'createUrl',
};

/**
 * 统一解析官方 Agent API 方法名：
 * 支持无点平铺写法（isEnabledHTTPS / createUrl 等）及友好命名空间别名（https.* / files.* / network.createUrl / values.*）。
 */
export function resolveAgentMethod(method) {
  const raw = String(method || '').trim();
  if (!raw) return null;
  const canonical = METHOD_ALIASES[raw] || raw;
  const endpoint = AGENT_ENDPOINTS[canonical];
  if (!endpoint) return null;
  const parts = canonical.split('.');
  const group = parts.length === 2 ? parts[0] : GROUP_OVERRIDE[canonical] || 'https';
  const action = parts.length === 2 ? parts[1] : ACTION_OVERRIDE[canonical] || canonical;
  return {
    raw,
    canonical,
    group,
    action,
    apiPath: CGI_ONLY_METHODS.has(canonical) ? null : parts,
    endpoint,
    cgiOnly: CGI_ONLY_METHODS.has(canonical),
  };
}

const okEc = (result) => result.ec === 0;
const mapRuleList = (result) =>
  (result.list || []).map((item) => ({ name: item.name, value: item.data || '', selected: Boolean(item.selected) }));
const mapValueList = (result) => (result.list || []).map((item) => ({ name: item.name, value: item.data || '' }));
const decodeGzipJson = (result) => {
  const text = Buffer.isBuffer(result) ? gunzipSync(result).toString('utf8') : String(result);
  return JSON.parse(text);
};
const encodeFilePayload = (arg) =>
  Buffer.isBuffer(arg)
    ? { base64: arg.toString('base64') }
    : typeof arg === 'string'
      ? { value: arg }
      : { value: JSON.stringify(arg ?? '') };

/**
 * 表驱动官方 API 请求/响应映射表：每个动作独立声明 query/data/raw/transform，避免巨型分支。
 * @type {Record<string, { buildQuery?: (args: any[]) => string, buildData?: (args: any[]) => any, raw?: boolean, transform?: (res: any) => any }>}
 */
const AGENT_METHOD_HANDLERS = {
  'network.getSessions': { buildData: (args) => args[0] || {} },
  'network.getFrames': { buildData: (args) => args[0] || {} },
  'network.request': { buildData: (args) => args[0] },
  'network.saveSessions': { buildData: (args) => ({ sessions: args[0] || [], filename: args[1] || '' }) },
  'network.getSavedSessions': {
    buildQuery: (args) => {
      const saved = args[0] || {};
      const filename = typeof saved === 'string' ? saved : saved.filename || '';
      return `filename=${encodeURIComponent(filename)}&count=${Number(saved.count || 0)}&time=${Number(saved.time || 0)}`;
    },
    raw: true,
    transform: decodeGzipJson,
  },
  'network.abort': { buildData: (args) => ({ list: Array.isArray(args[0]) ? args[0].join() : args[0] }) },
  'rules.getList': { transform: mapRuleList },
  'rules.get': {
    buildQuery: (args) => `name=${encodeURIComponent(String(args[0] || ''))}`,
    transform: (result) => result.value,
  },
  'rules.add': { transform: okEc },
  'rules.select': { buildData: (args) => ({ name: args[0] }), transform: okEc },
  'rules.unselect': { buildData: (args) => ({ name: args[0] === undefined ? false : args[0] }), transform: okEc },
  'rules.moveToTop': { buildData: (args) => ({ name: args[0] }), transform: okEc },
  'rules.isMultiSelect': { transform: (result) => Boolean(result.multiSelect) },
  'rules.setMultiSelect': { buildData: (args) => ({ allowMultipleChoice: args[0] ? 1 : 0 }), transform: okEc },
  'rules.setLaterFirst': { buildData: (args) => ({ backRulesFirst: args[0] ? 1 : 0 }), transform: okEc },
  'rules.turnOn': { buildData: () => ({ disabledAllRules: 0 }), transform: okEc },
  'rules.turnOff': { buildData: () => ({ disabledAllRules: 1 }), transform: okEc },
  'values.getList': { transform: mapValueList },
  'values.get': {
    buildQuery: (args) => `key=${encodeURIComponent(String(args[0] || ''))}`,
    transform: (result) => result.value,
  },
  'values.add': { buildData: (args) => ({ name: args[0], value: args[1] }), transform: okEc },
  'values.remove': {
    buildData: (args) => (Array.isArray(args[0]) ? { list: args[0] } : { name: args[0] }),
    transform: okEc,
  },
  'values.rename': { buildData: (args) => ({ name: args[0], newName: args[1] }), transform: okEc },
  'plugins.get': {
    buildQuery: (args) => `name=${encodeURIComponent(String(args[0] || ''))}`,
    transform: (result) => result.plugin,
  },
  'plugins.select': {
    buildData: (args) => ({ name: args[0], disabled: 0 }),
    transform: (result) => Boolean(result.exists),
  },
  'plugins.unselect': {
    buildData: (args) => ({ name: args[0], disabled: 1 }),
    transform: (result) => Boolean(result.exists),
  },
  'plugins.turnOn': { buildData: () => ({ disabledAllPlugins: 0 }), transform: okEc },
  'plugins.turnOff': { buildData: () => ({ disabledAllPlugins: 1 }), transform: okEc },
  isEnabledHTTPS: { transform: (result) => Boolean(result.enabled) },
  setEnableHTTPS: { buildData: (args) => ({ interceptHttpsConnects: args[0] ? 1 : 0 }), transform: okEc },
  getRootCA: { raw: true, transform: (result) => (Buffer.isBuffer(result) ? result.toString('utf8') : String(result)) },
  createFile: { buildData: (args) => encodeFilePayload(args[0]), transform: (result) => result.filepath },
  getFile: {
    buildQuery: (args) => `filename=${encodeURIComponent(String(args[0] || ''))}`,
    transform: (result) => result.value,
  },
};

async function handleCreateUrl(instance, sessions) {
  const baseUrl = `http://127.0.0.1:${Number(instance.port)}/`;
  if (!sessions || (Array.isArray(sessions) && sessions.length === 0)) {
    return baseUrl;
  }
  const matched = typeof sessions === 'string' ? TEMP_FILE_RE.exec(sessions.trim()) : null;
  let tempFile = matched ? matched[1] : '';
  if (!tempFile) {
    const payload = typeof sessions === 'string' ? sessions : JSON.stringify(sessions);
    const created = await requestPort(instance, 'temp/create', { value: payload });
    if (created?.ec !== 0 || !created?.filepath) {
      fail('WHISTLE_API_TEMP_CREATE_FAILED', `createUrl 生成临时文件失败: ${JSON.stringify(created)}`);
    }
    tempFile = String(created.filepath).replace(/^\/?temp\//, '');
  }
  return `${baseUrl}#network?dataUrl=${encodeURIComponent(tempFile)}`;
}

async function assertApiMethodReady(instance, w2, resolved) {
  const modulePath = await apiModulePath(instance, w2);
  const api = require(modulePath);
  if (resolved.apiPath) {
    const [g, a] = resolved.apiPath;
    const fn = a ? api[g]?.[a] : api[g];
    if (typeof fn !== 'function') {
      fail('WHISTLE_API_METHOD_UNKNOWN', `官方 Agent API 没有方法 ${resolved.canonical}`);
    }
  }
}

export async function callAgentApi(instance, w2, method, ...args) {
  // 官方 bin/api 的 client 发现只支持单 client；先校验官方模块和版本，
  // 再用同一官方 endpoint 契约显式访问 Warren 的多实例端口。
  const resolved = resolveAgentMethod(method);
  if (!resolved) {
    fail('WHISTLE_API_METHOD_UNKNOWN', `官方 Agent API 没有方法 ${method}`);
  }
  await assertApiMethodReady(instance, w2, resolved);
  const status = await requestPort(instance, 'status');
  if (!isAgentApiVersion(status.version)) {
    fail('WHISTLE_API_VERSION', `Whistle ${status.version} < 2.10.7`);
  }
  const canonical = resolved.canonical;
  if (canonical === 'createUrl') return handleCreateUrl(instance, args[0]);

  const [pathname, prefix] = resolved.endpoint;
  const spec = AGENT_METHOD_HANDLERS[canonical] || {};
  const query = spec.buildQuery ? spec.buildQuery(args) : prefix || '';
  // 仅声明 buildQuery 且未声明 buildData 的只读接口必须走 HTTP GET，避免误传 args[0] 变成 POST 命中 404
  const data = spec.buildData ? spec.buildData(args) : spec.buildQuery ? undefined : args[0];
  const result = await requestPort(instance, pathname + (query ? `?${query}` : ''), data, spec.raw ? 'raw' : undefined);
  return spec.transform ? spec.transform(result) : result;
}

export function agentApiFor(instance, w2) {
  return {
    network: {
      getStatus: () => callAgentApi(instance, w2, 'network.getStatus'),
      getSessions: (options) => callAgentApi(instance, w2, 'network.getSessions', options),
      getFrames: (options) => callAgentApi(instance, w2, 'network.getFrames', options),
      request: (options) => callAgentApi(instance, w2, 'network.request', options),
      saveSessions: (sessions, name) => callAgentApi(instance, w2, 'network.saveSessions', sessions, name),
      getSavedSessions: (name) => callAgentApi(instance, w2, 'network.getSavedSessions', name),
      abort: (reqId) => callAgentApi(instance, w2, 'network.abort', reqId),
      createUrl: (sessions) => callAgentApi(instance, w2, 'createUrl', sessions),
    },
    rules: {
      getStatus: () => callAgentApi(instance, w2, 'rules.getStatus'),
      getList: () => callAgentApi(instance, w2, 'rules.getList'),
      get: (name) => callAgentApi(instance, w2, 'rules.get', name),
      add: (name, value, selected) => callAgentApi(instance, w2, 'rules.add', name, value, selected),
      select: (name) => callAgentApi(instance, w2, 'rules.select', name),
      unselect: (name) => callAgentApi(instance, w2, 'rules.unselect', name),
      moveToTop: (name) => callAgentApi(instance, w2, 'rules.moveToTop', name),
      isMultiSelect: () => callAgentApi(instance, w2, 'rules.isMultiSelect'),
      setMultiSelect: (enabled) => callAgentApi(instance, w2, 'rules.setMultiSelect', enabled),
      setLaterFirst: (enabled) => callAgentApi(instance, w2, 'rules.setLaterFirst', enabled),
      turnOn: () => callAgentApi(instance, w2, 'rules.turnOn'),
      turnOff: () => callAgentApi(instance, w2, 'rules.turnOff'),
    },
    values: {
      getList: () => callAgentApi(instance, w2, 'values.getList'),
      get: (name) => callAgentApi(instance, w2, 'values.get', name),
      add: (name, value) => callAgentApi(instance, w2, 'values.add', name, value),
      remove: (name) => callAgentApi(instance, w2, 'values.remove', name),
      rename: (name, newName) => callAgentApi(instance, w2, 'values.rename', name, newName),
    },
    plugins: {
      getStatus: () => callAgentApi(instance, w2, 'plugins.getStatus'),
      getList: () => callAgentApi(instance, w2, 'plugins.getList'),
      get: (name) => callAgentApi(instance, w2, 'plugins.get', name),
      select: (name) => callAgentApi(instance, w2, 'plugins.select', name),
      unselect: (name) => callAgentApi(instance, w2, 'plugins.unselect', name),
      turnOn: () => callAgentApi(instance, w2, 'plugins.turnOn'),
      turnOff: () => callAgentApi(instance, w2, 'plugins.turnOff'),
    },
    https: {
      isEnabled: () => callAgentApi(instance, w2, 'isEnabledHTTPS'),
      setEnabled: (enabled) => callAgentApi(instance, w2, 'setEnableHTTPS', enabled),
      getRootCA: () => callAgentApi(instance, w2, 'getRootCA'),
    },
    files: {
      create: (data) => callAgentApi(instance, w2, 'createFile', data),
      get: (filepath) => callAgentApi(instance, w2, 'getFile', filepath),
    },
  };
}

export function agentApiRequirements() {
  return {
    minimumVersion: '2.10.7',
    insecureGlobalHome: false,
    methods: [
      'network.getStatus',
      'network.getSessions',
      'network.getFrames',
      'network.request',
      'network.saveSessions',
      'network.getSavedSessions',
      'network.abort',
      'rules.getStatus',
      'rules.getList',
      'rules.get',
      'rules.add',
      'rules.select',
      'rules.unselect',
      'rules.moveToTop',
      'rules.isMultiSelect',
      'rules.setMultiSelect',
      'rules.setLaterFirst',
      'rules.turnOn',
      'rules.turnOff',
      'values.getList',
      'values.get',
      'values.add',
      'values.remove',
      'values.rename',
      'plugins.getStatus',
      'plugins.getList',
      'plugins.get',
      'plugins.select',
      'plugins.unselect',
      'plugins.turnOn',
      'plugins.turnOff',
      'isEnabledHTTPS',
      'setEnableHTTPS',
      'getRootCA',
      'createFile',
      'getFile',
      'createUrl',
    ],
  };
}
