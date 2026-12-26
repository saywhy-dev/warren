'use strict';

/**
 * macOS 正式发版 DMG 签名、公证与票据装订（`forge.config.cjs` `hooks.postMake` 调用）。
 *
 * 1. 所有 Apple 凭据统一经 `.trim()` 净化，纯空白字符串（空格 / 制表符 / 换行）一律按缺失处理并 fail-closed。
 * 2. 签名身份优先读取 `APPLE_SIGNING_IDENTITY`（空则回退 `security find-identity -v -p codesigning`
 *    查找首个有效的 `Developer ID Application` 证书，找不到直接抛错）。
 * 3. 对 `makeResults` 产出的全部 `.dmg` 严格按序执行：
 *    `codesign --force --sign <id> --timestamp` → `xcrun notarytool submit --wait` →
 *    `xcrun stapler staple` → `xcrun stapler validate`。
 */
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');

const APPLE_ID_CRED_KEYS = ['APPLE_ID', 'APPLE_APP_SPECIFIC_PASSWORD', 'APPLE_TEAM_ID'];
const APPLE_API_CRED_KEYS = ['APPLE_API_KEY', 'APPLE_API_KEY_ID', 'APPLE_API_ISSUER'];

/**
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} env
 * @param {string} key
 * @returns {string}
 */
function trimEnv(env, key) {
  const raw = env?.[key];
  return typeof raw === 'string' ? raw.trim() : '';
}

/**
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} env
 * @returns {boolean}
 */
function hasCompleteAppleIdCreds(env) {
  return APPLE_ID_CRED_KEYS.every((key) => trimEnv(env, key).length > 0);
}

/**
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} env
 * @returns {boolean}
 */
function hasCompleteAppleApiCreds(env) {
  return APPLE_API_CRED_KEYS.every((key) => trimEnv(env, key).length > 0);
}

/**
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} env
 * @returns {boolean}
 */
function hasValidAppleNotarizeCreds(env) {
  return hasCompleteAppleIdCreds(env) || hasCompleteAppleApiCreds(env);
}

/**
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} env
 * @returns {string[]}
 */
function getMissingAppleCredKeys(env) {
  const anyApiKeySet = APPLE_API_CRED_KEYS.some((key) => trimEnv(env, key).length > 0);
  const anyAppleIdSet = APPLE_ID_CRED_KEYS.some((key) => trimEnv(env, key).length > 0);
  if (anyApiKeySet && !anyAppleIdSet) {
    return APPLE_API_CRED_KEYS.filter((key) => trimEnv(env, key).length === 0);
  }
  return APPLE_ID_CRED_KEYS.filter((key) => trimEnv(env, key).length === 0);
}

/**
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} env
 */
function assertValidAppleSigningAndNotarizeCreds(env) {
  if (!hasValidAppleNotarizeCreds(env)) {
    const missing = getMissingAppleCredKeys(env);
    throw new Error(
      `正式发布签名硬门拒绝未签名出包：缺少必需环境变量 ${missing.join(', ')}（纯空白字符串视为缺失）。` +
        '本地开发或预览构建请勿设置 WARREN_REQUIRE_SIGNING=1 或 WARREN_RELEASE_CHANNEL=stable。',
    );
  }
}

/**
 * 构造传递给 `@electron/packager` 的已净化 `osxNotarize` 参数。
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} env
 */
function buildOsxNotarizeConfig(env) {
  assertValidAppleSigningAndNotarizeCreds(env);
  if (hasCompleteAppleIdCreds(env)) {
    return {
      appleId: trimEnv(env, 'APPLE_ID'),
      appleIdPassword: trimEnv(env, 'APPLE_APP_SPECIFIC_PASSWORD'),
      teamId: trimEnv(env, 'APPLE_TEAM_ID'),
    };
  }
  return {
    appleApiKey: trimEnv(env, 'APPLE_API_KEY'),
    appleApiKeyId: trimEnv(env, 'APPLE_API_KEY_ID'),
    appleApiIssuer: trimEnv(env, 'APPLE_API_ISSUER'),
  };
}

/**
 * @param {string} dmgPath
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} env
 * @returns {string[]}
 */
function buildNotarytoolSubmitArgs(dmgPath, env) {
  assertValidAppleSigningAndNotarizeCreds(env);
  if (hasCompleteAppleIdCreds(env)) {
    return [
      'notarytool',
      'submit',
      dmgPath,
      '--apple-id',
      trimEnv(env, 'APPLE_ID'),
      '--password',
      trimEnv(env, 'APPLE_APP_SPECIFIC_PASSWORD'),
      '--team-id',
      trimEnv(env, 'APPLE_TEAM_ID'),
      '--wait',
    ];
  }
  return [
    'notarytool',
    'submit',
    dmgPath,
    '--key',
    trimEnv(env, 'APPLE_API_KEY'),
    '--key-id',
    trimEnv(env, 'APPLE_API_KEY_ID'),
    '--issuer',
    trimEnv(env, 'APPLE_API_ISSUER'),
    '--wait',
  ];
}

/**
 * 解析 macOS 代码签名身份：优先 `APPLE_SIGNING_IDENTITY`，为空则回退钥匙串首个有效 `Developer ID Application`。
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} env
 * @param {typeof execFileSync} [execFn]
 * @returns {string}
 */
function resolveSigningIdentity(env, execFn = execFileSync) {
  const explicit = trimEnv(env, 'APPLE_SIGNING_IDENTITY');
  if (explicit) return explicit;

  let output = '';
  try {
    const raw = execFn('security', ['find-identity', '-v', '-p', 'codesigning'], { encoding: 'utf8' });
    output = typeof raw === 'string' ? raw : Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw ?? '');
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`正式发布签名硬门中止：读取钥匙串签名身份失败（${detail}）。`);
  }

  for (const line of output.split(/\r?\n/)) {
    if (/CSSMERR_|REVOKED/i.test(line)) continue;
    const match = /"([^"]*Developer ID Application[^"]*)"/.exec(line);
    if (match?.[1]) {
      const candidate = match[1].trim();
      if (candidate) return candidate;
    }
  }
  throw new Error(
    '正式发布签名硬门中止：未在 APPLE_SIGNING_IDENTITY 或当前钥匙串中找到 Developer ID Application 签名身份。',
  );
}

/**
 * @param {Array<{ artifacts?: string[] }> | undefined} makeResults
 * @returns {string[]}
 */
function collectDmgPaths(makeResults) {
  const seen = new Set();
  const out = [];
  for (const result of Array.isArray(makeResults) ? makeResults : []) {
    for (const artifact of Array.isArray(result?.artifacts) ? result.artifacts : []) {
      if (typeof artifact !== 'string') continue;
      const trimmed = artifact.trim();
      if (!trimmed || !trimmed.toLowerCase().endsWith('.dmg')) continue;
      if (!seen.has(trimmed)) {
        seen.add(trimmed);
        out.push(trimmed);
      }
    }
  }
  return out;
}

/**
 * 对 `postMake` 产出的全部 `.dmg` 执行签名、公证、装订与校验；任一步失败或缺少 `.dmg` 立即 fail-closed 抛错。
 * @param {Array<{ artifacts?: string[] }>} makeResults
 * @param {{
 *   env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
 *   execFileSync?: typeof execFileSync;
 *   existsSync?: (p: string) => boolean;
 * }} [options]
 * @returns {Promise<string[]>}
 */
async function notarizeAndStapleDmgs(makeResults, options = {}) {
  const env = options.env ?? process.env;
  const execFn = options.execFileSync ?? execFileSync;
  const existsFn = options.existsSync ?? fs.existsSync;

  assertValidAppleSigningAndNotarizeCreds(env);
  const dmgPaths = collectDmgPaths(makeResults);
  if (dmgPaths.length === 0) {
    throw new Error('正式发布签名硬门中止：postMake 未发现任何待公证装订的 .dmg 产物。');
  }

  const identity = resolveSigningIdentity(env, execFn);
  for (const dmgPath of dmgPaths) {
    if (!existsFn(dmgPath)) {
      throw new Error(`正式发布签名硬门中止：待公证装订的 .dmg 不存在: ${dmgPath}`);
    }
    execFn('codesign', ['--force', '--sign', identity, '--timestamp', dmgPath], { stdio: 'inherit' });
    execFn('xcrun', buildNotarytoolSubmitArgs(dmgPath, env), { stdio: 'inherit' });
    execFn('xcrun', ['stapler', 'staple', dmgPath], { stdio: 'inherit' });
    execFn('xcrun', ['stapler', 'validate', dmgPath], { stdio: 'inherit' });
  }
  return dmgPaths;
}

module.exports = {
  trimEnv,
  hasValidAppleNotarizeCreds,
  assertValidAppleSigningAndNotarizeCreds,
  buildOsxNotarizeConfig,
  resolveSigningIdentity,
  notarizeAndStapleDmgs,
};
