/**
 * Whistle 默认回环锁定与 allowLanListen 四重安全护栏（W-01 / OD-3）。
 *
 * - 默认严格 `-H 127.0.0.1 --no-prev-options`；
 * - 开启 `allowLanListen: true` 时：
 *   1) 密码学强随机 `-n <user> -w <pass>` + `specialAuth`（经 `0o600` `--config` 传入，不落 CLI argv）；
 *   2) 影子规则 `-r <shadowRulesFile>` 硬拒非本机回环客户端穿透宿主机回环 / 云 IMDS / 管理域；
 *   3) 凭据仅在内存中保留供 UI 一次性展示，Agent 通道与日志零泄漏；
 *   4) 切回 `false` 时自动停机并按 `-H 127.0.0.1 --no-prev-options` 回收旧 `0.0.0.0` 实例。
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import './lan-ssrf-middleware.cjs';
import { ignoreExpectedCleanupError } from './expected-error.mjs';

const LAN_GUARD_DIR_NAME = '.warren-lan-guard';
const LAN_MIDDLEWARE_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'lan-ssrf-middleware.cjs');

/** @type {Map<string, { username: string, password: string, specialAuth: string, port: number, shadowRulesFile: string, configFile: string, createdAt: string }>} */
const memoryLanCreds = new Map();
/** @type {Map<number, string>} */
const portSpecialAuth = new Map();
/** @type {Set<string>} */
const consumedHints = new Set();
/** @type {Set<string>} */
const knownWhistleRoots = new Set();

export function rememberWhistleRoot(root) {
  if (typeof root === 'string' && root.trim()) {
    knownWhistleRoots.add(path.resolve(root.trim()));
  }
}

export function isLanListenEnabled(settings) {
  return settings?.allowLanListen === true;
}

export function generateLanCredentials() {
  return {
    username: `w_${randomBytes(6).toString('hex')}`,
    password: randomBytes(18).toString('base64url'),
    specialAuth: randomBytes(24).toString('base64url'),
  };
}

/**
 * 构造 LAN 模式影子防 SSRF 规则（`-r` 启动级预设，无法在普通规则面板意外取消）。
 * 仅拦截非本机回环真实 socket 地址客户端访问宿主机回环、云元数据 IMDS 与 Whistle 管理域；
 * 本机 Warren 环境 `127.0.0.1` 来源的正常本地开发流量不受影响。
 */
export function buildLanShadowRules(port) {
  const nonLoopbackFilter = 'includeFilter://remoteAddress:!/^(?:127\\.0\\.0\\.1|::1|::ffff:127\\.0\\.0\\.1)$/';
  const blockedPatterns = [
    '/^(?:https?|wss?|tunnel):\\/\\/127\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}(?::\\d+)?(?:\\/|$)/i',
    '/^(?:https?|wss?|tunnel):\\/\\/0\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}(?::\\d+)?(?:\\/|$)/i',
    '/^(?:https?|wss?|tunnel):\\/\\/\\[::1\\](?::\\d+)?(?:\\/|$)/i',
    '/^(?:https?|wss?|tunnel):\\/\\/\\[::\\](?::\\d+)?(?:\\/|$)/i',
    '/^(?:https?|wss?|tunnel):\\/\\/\\[::ffff:(?:127|0)\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}\\](?::\\d+)?(?:\\/|$)/i',
    '/^(?:https?|wss?|tunnel):\\/\\/\\[fd00:ec2::254\\](?::\\d+)?(?:\\/|$)/i',
    '/^(?:https?|wss?|tunnel):\\/\\/169\\.254\\.\\d{1,3}\\.\\d{1,3}(?::\\d+)?(?:\\/|$)/i',
    '/^(?:https?|wss?|tunnel):\\/\\/100\\.100\\.100\\.200(?::\\d+)?(?:\\/|$)/i',
    '/^(?:https?|wss?|tunnel):\\/\\/(?:[\\w-]+\\.)*localhost\\.?(?::\\d+)?(?:\\/|$)/i',
    '/^(?:https?|wss?|tunnel):\\/\\/metadata(?:\\.google\\.internal)?\\.?(?::\\d+)?(?:\\/|$)/i',
    '/^(?:https?|wss?|tunnel):\\/\\/(?:[\\w-]+\\.)*(?:whistlejs\\.com|wproxy\\.org|rootca\\.pro)\\.?(?::\\d+)?(?:\\/|$)/i',
  ];
  const lines = [
    `# Warren LAN Guard (port ${Number(port)}): block non-loopback proxy clients from reaching host loopback, IMDS, or admin UI`,
    ...blockedPatterns.map((pattern) => `${pattern} enable://abort ${nonLoopbackFilter}`),
  ];
  return `${lines.join('\n')}\n`;
}

function guardDirFor(whistleRootDir) {
  return path.join(whistleRootDir, LAN_GUARD_DIR_NAME);
}

function guardPaths(whistleRootDir, storage) {
  const dir = guardDirFor(whistleRootDir);
  return {
    dir,
    shadowRulesFile: path.join(dir, `${storage}.shadow.rules`),
    authFile: path.join(dir, `${storage}.auth.json`),
    configFile: path.join(dir, `${storage}.config.cjs`),
    legacyConfigFile: path.join(dir, `${storage}.config.json`),
  };
}

export function writeLanGuardFiles(whistleRootDir, storage, port, creds) {
  const { dir, shadowRulesFile, authFile, configFile } = guardPaths(whistleRootDir, storage);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(shadowRulesFile, buildLanShadowRules(port), { mode: 0o600 });
  writeFileSync(
    authFile,
    JSON.stringify(
      {
        username: creds.username,
        password: creds.password,
        specialAuth: creds.specialAuth,
        port: Number(port),
      },
      null,
      2,
    ),
    { mode: 0o600 },
  );
  const cjsSource = [
    "'use strict';",
    `const { createLanGuardConfig } = require(${JSON.stringify(LAN_MIDDLEWARE_PATH)});`,
    `module.exports = createLanGuardConfig({ authFile: ${JSON.stringify(authFile)}, port: ${Number(port)}, middlewarePath: ${JSON.stringify(LAN_MIDDLEWARE_PATH)} });`,
    '',
  ].join('\n');
  writeFileSync(configFile, cjsSource, { mode: 0o600 });
  memoryLanCreds.set(storage, {
    username: creds.username,
    password: creds.password,
    specialAuth: creds.specialAuth,
    port: Number(port),
    shadowRulesFile,
    configFile,
    createdAt: new Date().toISOString(),
  });
  portSpecialAuth.set(Number(port), creds.specialAuth);
  consumedHints.delete(storage);
  return { shadowRulesFile, configFile, authFile };
}

export function clearLanCredentialsMemory(storage) {
  if (storage) {
    const prev = memoryLanCreds.get(storage);
    if (prev) portSpecialAuth.delete(prev.port);
    memoryLanCreds.delete(storage);
    consumedHints.delete(storage);
    return;
  }
  memoryLanCreds.clear();
  portSpecialAuth.clear();
  consumedHints.clear();
}

export function cleanupLanGuardFiles(whistleRootDir, storage) {
  clearLanCredentialsMemory(storage);
  if (!whistleRootDir || !storage) return;
  const { shadowRulesFile, authFile, configFile, legacyConfigFile } = guardPaths(whistleRootDir, storage);
  for (const file of [shadowRulesFile, authFile, configFile, legacyConfigFile]) {
    rmSync(file, { force: true });
  }
}

export function consumeOneTimeLanHint(storage) {
  const entry = memoryLanCreds.get(storage);
  if (!entry || consumedHints.has(storage)) return null;
  consumedHints.add(storage);
  return {
    username: entry.username,
    password: entry.password,
    warning: '局域网监听已启用强口令保护；此连接凭据仅在 UI 展示一次，请勿交给 Agent 或提交到仓库。',
  };
}

/**
 * @param {{
 *   storage: string,
 *   port: number,
 *   allowLan?: boolean,
 *   creds?: { username: string, password: string, specialAuth: string } | null,
 *   shadowRulesFile?: string | null,
 *   configFile?: string | null,
 * }} options
 */
export function buildStartArgs({
  storage,
  port,
  allowLan = false,
  creds = null,
  shadowRulesFile = null,
  configFile = null,
}) {
  if (allowLan && creds && shadowRulesFile && configFile) {
    return [
      'start',
      '-H',
      '0.0.0.0',
      '--no-prev-options',
      '-r',
      shadowRulesFile,
      '--config',
      configFile,
      '-S',
      storage,
      '-p',
      String(port),
    ];
  }
  return ['start', '-H', '127.0.0.1', '--no-prev-options', '-S', storage, '-p', String(port)];
}

function candidateWhistleRoots(settings, extraRoot) {
  const roots = [];
  if (extraRoot) roots.push(extraRoot);
  const configured = String(settings?.whistlePath || '').trim();
  if (configured) roots.push(configured);
  for (const r of knownWhistleRoots) roots.push(r);
  const home = process.env.WARREN_HOME ? path.resolve(process.env.WARREN_HOME) : path.join(os.homedir(), '.warren');
  roots.push(path.join(home, 'core', 'plugin-data', 'com.warren.whistle', 'whistle'));
  roots.push(path.join(home, 'whistle'));
  return [...new Set(roots)];
}

export function readStartingRecord(whistleRootDir, storage, expectedPort) {
  if (!whistleRootDir || !storage) return null;
  const startingDir = path.join(whistleRootDir, '.startingAppData');
  for (const name of [`#${storage}#`, `%23${storage}%23`]) {
    const file = path.join(startingDir, name);
    if (!existsSync(file)) continue;
    const data = JSON.parse(readFileSync(file, 'utf8'));
    if (data && typeof data === 'object') {
      if (expectedPort != null && Number(data?.options?.port) !== Number(expectedPort)) continue;
      return data;
    }
  }
  return null;
}

function readAuthFromGuardFiles(whistleRootDir, storage) {
  if (!whistleRootDir || !storage) return null;
  const { authFile, legacyConfigFile } = guardPaths(whistleRootDir, storage);
  for (const file of [authFile, legacyConfigFile]) {
    if (!existsSync(file)) continue;
    try {
      const data = JSON.parse(readFileSync(file, 'utf8'));
      if (data && typeof data === 'object') return data;
    } catch (err) {
      ignoreExpectedCleanupError(err, 'enoent', { context: 'whistle:readAuthGuardFile' });
    }
  }
  return null;
}

function readSpecialAuthFromGuardConfig(whistleRootDir, storage) {
  const data = readAuthFromGuardFiles(whistleRootDir, storage);
  return typeof data?.specialAuth === 'string' ? data.specialAuth : '';
}

export function readSpecialAuthForPort(port, settings, storageHint, whistleRootDir) {
  const num = Number(port);
  if (!Number.isInteger(num) || num <= 0) return '';
  const cached = portSpecialAuth.get(num);
  if (cached) return cached;

  const roots = candidateWhistleRoots(settings, whistleRootDir);
  for (const root of roots) {
    if (storageHint) {
      const rec = readStartingRecord(root, storageHint, num);
      const fromRec = typeof rec?.options?.specialAuth === 'string' ? rec.options.specialAuth : '';
      if (fromRec) {
        portSpecialAuth.set(num, fromRec);
        return fromRec;
      }
      const fromCfg = readSpecialAuthFromGuardConfig(root, storageHint);
      if (fromCfg) {
        portSpecialAuth.set(num, fromCfg);
        return fromCfg;
      }
    }
    const startingDir = path.join(root, '.startingAppData');
    if (existsSync(startingDir)) {
      try {
        for (const entry of readdirSync(startingDir)) {
          if (!entry.startsWith('#') && !entry.startsWith('%23')) continue;
          const file = path.join(startingDir, entry);
          const data = JSON.parse(readFileSync(file, 'utf8'));
          if (Number(data?.options?.port) !== num) continue;
          const auth =
            typeof data?.options?.specialAuth === 'string' && data.options.specialAuth
              ? data.options.specialAuth
              : readSpecialAuthFromGuardConfig(root, data?.options?.storage || '');
          if (auth) {
            portSpecialAuth.set(num, auth);
            return auth;
          }
        }
      } catch (err) {
        ignoreExpectedCleanupError(err, 'enoent', { context: 'whistle:scanStartingSpecialAuth' });
      }
    }
  }
  return '';
}

export function buildInternalAuthHeaders(port, baseHeaders = {}, settings, storageHint, whistleRootDir) {
  const specialAuth = readSpecialAuthForPort(port, settings, storageHint, whistleRootDir);
  if (!specialAuth) return baseHeaders;
  return { ...baseHeaders, 'x-whistle-special-auth': specialAuth };
}

export function inspectBinding(instance, settings, whistleRootDir) {
  const roots = candidateWhistleRoots(settings, whistleRootDir);
  /** @type {{ pid?: number, options?: { host?: string, username?: string, password?: string, shadowRules?: string, specialAuth?: string } } | null} */
  let record = null;
  let matchedRoot = roots[0] || '';
  for (const root of roots) {
    const rec = readStartingRecord(root, instance.storage, instance.port);
    if (rec) {
      record = rec;
      matchedRoot = root;
      break;
    }
  }
  const rawHost = String(record?.options?.host || '').trim();
  const boundHost = rawHost || 'unknown';
  const loopbackOnly = boundHost === '127.0.0.1' || boundHost === '::1' || boundHost === 'localhost';
  const guardAuth = readAuthFromGuardFiles(matchedRoot, instance.storage);
  const hasAuth = Boolean(
    (record?.options?.username && record?.options?.password) || (guardAuth?.username && guardAuth?.password),
  );
  const hasShadow = Boolean(
    record?.options?.shadowRules || existsSync(guardPaths(matchedRoot, instance.storage).shadowRulesFile),
  );
  const hasSpecialAuth = Boolean(
    record?.options?.specialAuth ||
    guardAuth?.specialAuth ||
    readSpecialAuthForPort(instance.port, settings, instance.storage, matchedRoot),
  );
  const lanProtected = !loopbackOnly && hasAuth && hasShadow && hasSpecialAuth;
  return {
    boundHost,
    loopbackOnly,
    lanProtected,
    hasAuth,
    hasShadowRules: hasShadow,
    hasSpecialAuth,
  };
}

export function stripLanSecrets(value) {
  if (Array.isArray(value)) return value.map(stripLanSecrets);
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (key === 'lanUsername' || key === 'lanPassword' || key === 'specialAuth' || key === 'lanCredentials') {
      continue;
    }
    out[key] = stripLanSecrets(item);
  }
  return out;
}
