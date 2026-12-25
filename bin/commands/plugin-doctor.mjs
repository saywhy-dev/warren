/**
 * 纯 Node 插件目录静态体检命令：`warren plugin doctor [dir] [--json]`。
 *
 * 检查项：
 * 1. `package.json#warren` 合法性（`id` / `name` / `apiVersion === '4'` / `runtime` / 入口文件存在）；
 * 2. `warren.styles` 声明的 CSS 文件存在且不越界；
 * 3. 是否误带敏感或运行时杂物（`.npmrc` / `.yarnrc` / `.yarnrc.yml` / `data.db*`）；
 * 4. `node_modules/.bin` 是否存在悬空软链；
 * 5. 静态扫描入口源码中的 `host.<domain>.<method>` 调用是否已在 `warren.permissions` 中声明。
 */
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { print } from '../formatters.mjs';

const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9.-]*$/;
const SENSITIVE_FILES = ['.npmrc', '.yarnrc', '.yarnrc.yml', 'data.db', 'data.db-wal', 'data.db-shm'];

/** 常见 `host.*` 调用到权限名的静态映射（用于辅助体检告警）。 */
const HOST_CALL_PERMISSIONS = {
  'environment.list': 'environment.read',
  'environment.get': 'environment.read',
  'environment.update': 'environment.write',
  'environment.start': 'environment.write',
  'environment.stop': 'environment.write',
  'storage.kv': 'storage.write',
  'storage.sql': 'storage.write',
  'net.fetch': 'network.fetch',
  'events.subscribe': 'events.subscribe',
  'browser.navigate': 'browser.navigate',
  'browser.reload': 'browser.navigate',
  'browser.openTab': 'browser.navigate',
  'browser.click': 'browser.input',
  'browser.fill': 'browser.input',
  'browser.type': 'browser.input',
  'browser.press': 'browser.input',
  'browser.snapshot': 'browser.dom.read',
  'browser.info': 'browser.dom.read',
  'browser.screenshot': 'browser.screenshot',
  'browser.fillSecret': 'vault.fill',
  'cookie.names': 'storage.cookie.port',
  'cookie.copy': 'storage.cookie.port',
  'cookie.import': 'storage.cookie.port',
  'cookie.clear': 'storage.cookie.port',
};

function isInsideDir(root, candidate) {
  const rel = path.relative(root, candidate);
  return Boolean(rel && !rel.startsWith('..') && !path.isAbsolute(rel));
}

function checkManifest(dir, errors) {
  const pkgPath = path.join(dir, 'package.json');
  if (!existsSync(pkgPath)) {
    errors.push({ code: 'PACKAGE_MISSING', message: `缺少 package.json: ${pkgPath}` });
    return null;
  }
  let pkg;
  try {
    pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  } catch (error) {
    errors.push({
      code: 'PACKAGE_JSON_INVALID',
      message: `package.json 解析失败: ${error instanceof Error ? error.message : String(error)}`,
    });
    return null;
  }
  const warren = pkg?.warren;
  if (!warren || typeof warren !== 'object') {
    errors.push({ code: 'WARREN_FIELD_MISSING', message: '缺少 package.json#warren 字段' });
    return pkg;
  }
  if (typeof warren.id !== 'string' || !PLUGIN_ID_RE.test(warren.id) || warren.id.includes('..')) {
    errors.push({ code: 'WARREN_ID_INVALID', message: `warren.id 非法: ${JSON.stringify(warren.id)}` });
  }
  if (typeof warren.name !== 'string' || !warren.name.trim()) {
    errors.push({ code: 'WARREN_NAME_MISSING', message: 'warren.name 不能为空' });
  }
  if (warren.apiVersion !== '4') {
    errors.push({
      code: 'API_VERSION_UNSUPPORTED',
      message: `warren.apiVersion 必须是 "4"，实际 ${JSON.stringify(warren.apiVersion)}`,
    });
  }
  if (warren.runtime !== 'sandbox' && warren.runtime !== 'host') {
    errors.push({
      code: 'RUNTIME_INVALID',
      message: `warren.runtime 只能是 "sandbox" 或 "host"，实际 ${JSON.stringify(warren.runtime)}`,
    });
  } else {
    const entryField = warren.runtime === 'host' ? 'host' : 'server';
    const entryRel = warren[entryField];
    if (typeof entryRel !== 'string' || !entryRel.trim()) {
      errors.push({ code: 'ENTRY_MISSING', message: `runtime=${warren.runtime} 必须声明 warren.${entryField}` });
    } else {
      const entryAbs = path.resolve(dir, entryRel);
      if (!isInsideDir(dir, entryAbs) || !existsSync(entryAbs)) {
        errors.push({ code: 'ENTRY_NOT_FOUND', message: `入口文件不存在或越界: ${entryRel}` });
      }
    }
  }
  return pkg;
}

function checkStyles(dir, warren, errors) {
  if (!Array.isArray(warren?.styles)) return;
  for (const rel of warren.styles) {
    if (typeof rel !== 'string' || !rel.trim()) {
      errors.push({ code: 'STYLE_INVALID', message: `warren.styles 含非法项: ${JSON.stringify(rel)}` });
      continue;
    }
    const abs = path.resolve(dir, rel);
    if (!isInsideDir(dir, abs) || !existsSync(abs)) {
      errors.push({ code: 'STYLE_MISSING', message: `warren.styles 声明的 CSS 文件不存在或越界: ${rel}` });
    }
  }
}

function checkSensitiveAndLinks(dir, warnings) {
  for (const name of SENSITIVE_FILES) {
    if (existsSync(path.join(dir, name))) {
      warnings.push({
        code: 'SENSITIVE_FILE_PRESENT',
        message: `检测到 ${name}（pack 会自动剔除；请勿提交或分发）`,
      });
    }
  }
  const binDir = path.join(dir, 'node_modules', '.bin');
  if (!existsSync(binDir)) return;
  for (const entry of readdirSync(binDir)) {
    const full = path.join(binDir, entry);
    try {
      const st = lstatSync(full);
      if (st.isSymbolicLink() && !existsSync(full)) {
        warnings.push({ code: 'DANGLING_BIN_SYMLINK', message: `node_modules/.bin/${entry} 是悬空软链` });
      }
    } catch (error) {
      warnings.push({
        code: 'BIN_SYMLINK_CHECK_FAILED',
        message: `检查 node_modules/.bin/${entry} 失败: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }
}

function scanHostPermissions(dir, warren, warnings) {
  const declared = new Set(Array.isArray(warren?.permissions) ? warren.permissions : []);
  const targets = [];
  for (const field of ['server', 'host']) {
    if (typeof warren?.[field] === 'string') {
      const abs = path.resolve(dir, warren[field]);
      if (isInsideDir(dir, abs) && existsSync(abs)) targets.push(abs);
    }
  }
  const missing = new Set();
  for (const file of targets) {
    let source = '';
    try {
      if (!statSync(file).isFile()) continue;
      source = readFileSync(file, 'utf8');
    } catch (error) {
      warnings.push({
        code: 'ENTRY_READ_FAILED',
        message: `无法扫描入口文件 ${path.relative(dir, file)}: ${error instanceof Error ? error.message : String(error)}`,
      });
      continue;
    }
    for (const match of source.matchAll(/\bhost\.([a-zA-Z0-9_]+)\.([a-zA-Z0-9_]+)\b/g)) {
      const callKey = `${match[1]}.${match[2]}`;
      const requiredPerm = HOST_CALL_PERMISSIONS[callKey];
      if (requiredPerm && !declared.has(requiredPerm)) {
        missing.add(`${callKey} → ${requiredPerm}`);
      }
    }
  }
  for (const item of [...missing].sort()) {
    warnings.push({ code: 'UNDECLARED_HOST_PERMISSION', message: `源码调用了 host.${item}，但 permissions 未声明` });
  }
}

export function runPluginDoctorChecks(rawDir) {
  const dir = path.resolve(rawDir || '.');
  const errors = [];
  const warnings = [];
  if (!existsSync(dir)) {
    return {
      ok: false,
      dir,
      errors: [{ code: 'DIR_NOT_FOUND', message: `目录不存在: ${dir}` }],
      warnings: [],
    };
  }
  const pkg = checkManifest(dir, errors);
  if (pkg?.warren) {
    checkStyles(dir, pkg.warren, errors);
    scanHostPermissions(dir, pkg.warren, warnings);
  }
  checkSensitiveAndLinks(dir, warnings);
  return {
    ok: errors.length === 0,
    dir,
    pluginId: pkg?.warren?.id,
    version: pkg?.version,
    errors,
    warnings,
    pkg,
  };
}

function formatDoctorReport(report) {
  const lines = [`插件体检: ${report.dir} (${report.ok ? '通过' : '未通过'})`];
  for (const err of report.errors) lines.push(`  [错误] ${err.code}: ${err.message}`);
  for (const warn of report.warnings) lines.push(`  [告警] ${warn.code}: ${warn.message}`);
  if (report.errors.length === 0 && report.warnings.length === 0) lines.push('  全部检查通过，无告警。');
  return lines.join('\n');
}

export async function handlePluginDoctor({ args, asJson }) {
  const report = runPluginDoctorChecks(args[2] ?? '.');
  const { pkg: _pkg, ...publicReport } = report;
  print(publicReport, asJson, formatDoctorReport);
  return report.ok ? 0 : 1;
}
