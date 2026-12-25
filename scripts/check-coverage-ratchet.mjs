#!/usr/bin/env node
/**
 * 15 桶「磁盘全文件分母」覆盖率棘轮与防篡改自锁门禁（G2-W1）。
 *
 * 核心铁律：
 * 1. 全文件分母：递归枚举磁盘上全部 `src/shared/**\/*.ts`、`src/main/**\/*.ts`、`src/renderer/**\/*.{ts,tsx}`，
 *    仅排除 `.d.ts`、`src/renderer/components/ui-reference/**`、`src/renderer/components/plugin-fluent-icons.ts`
 *    以及经 AST 验证零可执行语句的纯类型文件。未出现在 LCOV 中的有可执行语句文件按 `covered=0, total=AST SLOC` 计入分母，
 *    彻底杜绝「未被测试 import 的文件不进分母造成假高覆盖率」。
 * 2. 双路合并：合并 `coverage/unit.lcov`（Node 24 原生）与 `coverage/ui/lcov.info`（Vitest v8），
 *    同一文件同一行任一套件命中（hits > 0）即计覆盖。
 * 3. 单向棘轮：15 个核心目录桶 + 28+ `mandatoryCoreFiles` 锁定基线最低覆盖率，
 *    `--verify-ratchet [--base=<ref>]` 禁止下调任何桶或核心文件底线、禁止删除核心文件、禁止扩大静态排除表。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parse } from '@babel/parser';

const SCAN_ROOTS = ['src/shared', 'src/main', 'src/renderer'];

/** 静态固定受控排除表（严禁在 --verify-ratchet 对比中扩大）。 */
export const STATIC_EXCLUDED_PATTERNS = ['\\.d\\.(?:ts|mts|cts)$', '^src/renderer/components/ui-reference(/|$)'];

export const STATIC_EXCLUDED_FILES = ['src/renderer/components/plugin-fluent-icons.ts'];

export const BUCKET_NAMES = [
  'src/shared',
  'src/main/domain',
  'src/main/browser',
  'src/main/browser/ops',
  'src/main/env',
  'src/main/net',
  'src/main/plugins',
  'src/main/plugins/api',
  'src/main/rpc',
  'src/main/store',
  'src/main/ui',
  'src/main/updates',
  'src/main (root)',
  'src/renderer/state+lib',
  'src/renderer/app+features+components',
];

/** 28+ 核心命脉文件必达覆盖底线名单（禁止 0% 空壳或从棘轮中移除）。 */
export const MANDATORY_CORE_FILES = [
  'src/main/env/session-factory.ts',
  'src/main/browser/snapshot.ts',
  'src/main/plugins/api/browser.ts',
  'src/main/net/interceptor.ts',
  'src/main/ui/popover-host.ts',
  'src/main/browser/parse-params.ts',
  'src/main/store/memory.ts',
  'src/main/browser/dom-scripts.ts',
  'src/main/browser/session.ts',
  'src/main/rpc/plugin.ts',
  'src/main/browser/ops/diagnostics.ts',
  'src/main/input-shield.ts',
  'src/main/browser/keymouse.ts',
  'src/main/rpc/net.ts',
  'src/main/browser/actions.ts',
  'src/main/ui/tooltip-host.ts',
  'src/main/plugins/api/net.ts',
  'src/main/plugins/official-catalog.ts',
  'src/main/browser/ops/emulation.ts',
  'src/main/store/common.ts',
  'src/main/ui/devtools-splitter.ts',
  'src/main/browser/ops/webmcp.ts',
  'src/main/browser/downloads.ts',
  'src/main/plugins/api/storage.ts',
  'src/main/rpc.ts',
  'src/main/doctor.ts',
  'src/main/evidence.ts',
  'src/main/artifacts.ts',
  'src/main/plugins/api/events.ts',
  'src/main/plugins/api/process.ts',
  'src/main/rpc/storage.ts',
  'src/main/ui/overlay-host.ts',
  'src/main/ipc-routes.ts',
  'src/main/ipc-update-routes.ts',
];

const EXCLUDE_REGEXES = STATIC_EXCLUDED_PATTERNS.map((p) => new RegExp(p));
const EXCLUDED_FILE_SET = new Set(STATIC_EXCLUDED_FILES);
const TYPE_ONLY_DECL_TYPES = new Set([
  'TSTypeAliasDeclaration',
  'TSInterfaceDeclaration',
  'TSModuleDeclaration',
  'TSEnumDeclaration',
]);

function toPosix(p) {
  return p.split(path.sep).join('/');
}

/** 将磁盘文件归类到 15 个互斥且穷尽的目录桶。 */
export function classifyBucket(relPath) {
  if (relPath.startsWith('src/shared/')) return 'src/shared';
  if (relPath.startsWith('src/main/domain/')) return 'src/main/domain';
  if (relPath.startsWith('src/main/browser/ops/')) return 'src/main/browser/ops';
  if (relPath.startsWith('src/main/browser/')) return 'src/main/browser';
  if (relPath.startsWith('src/main/env/')) return 'src/main/env';
  if (relPath.startsWith('src/main/net/')) return 'src/main/net';
  if (relPath.startsWith('src/main/plugins/api/')) return 'src/main/plugins/api';
  if (relPath.startsWith('src/main/plugins/')) return 'src/main/plugins';
  if (relPath.startsWith('src/main/rpc/')) return 'src/main/rpc';
  if (relPath.startsWith('src/main/store/')) return 'src/main/store';
  if (relPath.startsWith('src/main/ui/')) return 'src/main/ui';
  if (relPath.startsWith('src/main/updates/')) return 'src/main/updates';
  if (relPath.startsWith('src/main/')) return 'src/main (root)';
  if (
    relPath.startsWith('src/renderer/state/') ||
    relPath.startsWith('src/renderer/lib/') ||
    relPath.startsWith('src/renderer/hooks/')
  ) {
    return 'src/renderer/state+lib';
  }
  return 'src/renderer/app+features+components';
}

function isStaticExcluded(relPath) {
  if (EXCLUDED_FILE_SET.has(relPath)) return true;
  return EXCLUDE_REGEXES.some((re) => re.test(relPath));
}

/** 写入基线时预留的抗 V8 并发异步覆盖率抖动受控余量（百分点，只降不升自锁）。 */
const WRITE_BASELINE_JITTER_MARGIN_PCT = 0.5;

const CONTROLLED_ARRAY_CONSTANTS = [
  'SCAN_ROOTS',
  'STATIC_EXCLUDED_PATTERNS',
  'STATIC_EXCLUDED_FILES',
  'BUCKET_NAMES',
  'MANDATORY_CORE_FILES',
];

function floorWithMargin(measuredPct) {
  return Math.max(0, Math.floor((measuredPct - WRITE_BASELINE_JITTER_MARGIN_PCT) * 100) / 100);
}

function isTypeOnlyModule(source, filePath) {
  const isTsx = filePath.endsWith('.tsx');
  let ast;
  try {
    ast = parse(source, {
      sourceType: 'module',
      plugins: isTsx ? ['typescript', 'jsx'] : ['typescript'],
    });
  } catch {
    return false;
  }
  for (const stmt of ast.program.body) {
    if (stmt.type === 'EmptyStatement') continue;
    if (stmt.type === 'ImportDeclaration' && stmt.importKind === 'type') continue;
    if (TYPE_ONLY_DECL_TYPES.has(stmt.type)) {
      if ((stmt.type === 'TSEnumDeclaration' || stmt.type === 'TSModuleDeclaration') && !stmt.declare) return false;
      continue;
    }
    if (stmt.type === 'ExportNamedDeclaration') {
      if (stmt.exportKind === 'type') continue;
      if (stmt.declaration && TYPE_ONLY_DECL_TYPES.has(stmt.declaration.type)) {
        if (
          (stmt.declaration.type === 'TSEnumDeclaration' || stmt.declaration.type === 'TSModuleDeclaration') &&
          !stmt.declaration.declare
        ) {
          return false;
        }
        continue;
      }
      if (
        !stmt.declaration &&
        stmt.specifiers.length > 0 &&
        stmt.specifiers.every((s) => s.type === 'ExportSpecifier' && s.exportKind === 'type')
      ) {
        continue;
      }
    }
    return false;
  }
  return true;
}

function countExecutableSloc(source) {
  let count = 0;
  let inBlockComment = false;
  for (const rawLine of source.split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (inBlockComment) {
      if (trimmed.includes('*/')) inBlockComment = false;
      continue;
    }
    if (trimmed.startsWith('//')) continue;
    if (trimmed.startsWith('/*')) {
      if (!trimmed.includes('*/')) inBlockComment = true;
      continue;
    }
    count += 1;
  }
  return Math.max(1, count);
}

function walkSourceFiles(rootDir, relDir, out) {
  const absDir = path.join(rootDir, relDir);
  if (!existsSync(absDir)) return;
  for (const entry of readdirSync(absDir, { withFileTypes: true })) {
    const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (isStaticExcluded(rel)) continue;
      walkSourceFiles(rootDir, rel, out);
    } else if (entry.isFile()) {
      const okExt = rel.startsWith('src/renderer/') ? /\.(?:ts|tsx)$/.test(entry.name) : entry.name.endsWith('.ts');
      if (!okExt || isStaticExcluded(rel)) continue;
      out.push(rel);
    }
  }
}

function normalizeLcovFilePath(rawSf, rootDir) {
  let cleaned = rawSf.trim();
  if (cleaned.startsWith('file://')) {
    try {
      cleaned = new URL(cleaned).pathname;
    } catch {
      cleaned = cleaned.replace(/^file:\/\//, '');
    }
  }
  if (path.isAbsolute(cleaned)) {
    const rel = toPosix(path.relative(rootDir, cleaned));
    if (!rel.startsWith('..')) return rel;
  }
  const posix = toPosix(cleaned).replace(/^\.\//, '');
  const srcIdx = posix.indexOf('src/');
  if (srcIdx >= 0) return posix.slice(srcIdx);
  return posix;
}

/** 解析并合并多个 LCOV 文件，返回 `relPath -> Map<lineNo, maxHits>`。 */
export function parseAndMergeLcov(lcovContents, rootDir) {
  const merged = new Map();
  for (const content of lcovContents) {
    let currentFile = null;
    for (const rawLine of content.split('\n')) {
      const line = rawLine.trim();
      if (line.startsWith('SF:')) {
        currentFile = normalizeLcovFilePath(line.slice(3), rootDir);
        if (!merged.has(currentFile)) merged.set(currentFile, new Map());
      } else if (line === 'end_of_record') {
        currentFile = null;
      } else if (currentFile && line.startsWith('DA:')) {
        const rest = line.slice(3);
        const comma = rest.indexOf(',');
        if (comma <= 0) continue;
        const lineNo = Number(rest.slice(0, comma));
        const hitsStr = rest.slice(comma + 1).split(',')[0];
        const hits = Number(hitsStr);
        if (!Number.isInteger(lineNo) || lineNo <= 0 || !Number.isFinite(hits)) continue;
        const map = merged.get(currentFile);
        const prev = map.get(lineNo) ?? 0;
        if (hits > prev || !map.has(lineNo)) map.set(lineNo, Math.max(prev, hits));
      }
    }
  }
  return merged;
}

function roundPct(covered, total) {
  if (total <= 0) return 100;
  return Math.floor((covered / total) * 10000) / 100;
}

/** 扫描全盘分母 + 合并 LCOV，产出 15 桶与逐文件统计。 */
export function computeCoverageReport(rootDir, lcovMap) {
  const allFiles = [];
  for (const scanRoot of SCAN_ROOTS) walkSourceFiles(rootDir, scanRoot, allFiles);
  allFiles.sort();

  const bucketStats = new Map(BUCKET_NAMES.map((name) => [name, { files: 0, missingFiles: 0, covered: 0, total: 0 }]));
  const fileStats = new Map();
  const typeOnlySkipped = [];

  for (const rel of allFiles) {
    const abs = path.join(rootDir, rel);
    const source = readFileSync(abs, 'utf8');
    if (isTypeOnlyModule(source, rel)) {
      typeOnlySkipped.push(rel);
      continue;
    }
    const bucket = classifyBucket(rel);
    const b = bucketStats.get(bucket);
    if (!b) continue;
    const lineHits = lcovMap.get(rel);
    let covered = 0;
    let total = 0;
    if (lineHits && lineHits.size > 0) {
      total = lineHits.size;
      for (const hits of lineHits.values()) {
        if (hits > 0) covered += 1;
      }
    } else {
      // 关键铁律：未出现在任何 LCOV 中的有可执行语句文件，按 0 覆盖、AST SLOC 计入分母！
      b.missingFiles += 1;
      total = countExecutableSloc(source);
      covered = 0;
    }
    b.files += 1;
    b.covered += covered;
    b.total += total;
    fileStats.set(rel, {
      bucket,
      covered,
      total,
      pct: roundPct(covered, total),
      missingFromLcov: !lineHits || lineHits.size === 0,
    });
  }

  const buckets = {};
  let totalCovered = 0;
  let totalLines = 0;
  for (const name of BUCKET_NAMES) {
    const s = bucketStats.get(name);
    if (!s) continue;
    totalCovered += s.covered;
    totalLines += s.total;
    buckets[name] = {
      files: s.files,
      missingFiles: s.missingFiles,
      covered: s.covered,
      total: s.total,
      pct: roundPct(s.covered, s.total),
    };
  }

  return {
    overall: { covered: totalCovered, total: totalLines, pct: roundPct(totalCovered, totalLines) },
    typeOnlySkipped,
    buckets,
    fileStats,
  };
}

function readGitFile(rootDir, ref, relPath) {
  try {
    return execFileSync('git', ['show', `${ref}:${relPath}`], {
      cwd: rootDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return null;
  }
}

/** @param {string} rootDir @param {string} ref */
function commitExists(rootDir, ref) {
  try {
    execFileSync('git', ['rev-parse', '--verify', `${ref}^{commit}`], {
      cwd: rootDir,
      stdio: ['ignore', 'ignore', 'ignore'],
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * 使用 `@babel/parser` 静态提取脚本中的受控数组与数值常量（禁动态表达式或 spread）。
 * @param {string} source
 * @param {string} label
 * @returns {{ ok: true, values: Record<string, string[]>, marginPct: number } | { ok: false, error: string }}
 */
function extractControlledConstants(source, label) {
  let ast;
  try {
    ast = parse(source, { sourceType: 'module' });
  } catch (err) {
    return {
      ok: false,
      error: `[ratchet-tamper] 无法解析 ${label}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  /** @type {Record<string, string[]>} */
  const values = {};
  /** @type {number | null} */
  let marginPct = null;
  for (const stmt of ast.program.body) {
    const decl =
      stmt.type === 'VariableDeclaration'
        ? stmt
        : stmt.type === 'ExportNamedDeclaration' && stmt.declaration?.type === 'VariableDeclaration'
          ? stmt.declaration
          : null;
    if (!decl) continue;
    for (const d of decl.declarations) {
      if (d.id.type !== 'Identifier') continue;
      if (d.id.name === 'WRITE_BASELINE_JITTER_MARGIN_PCT') {
        if (!d.init || d.init.type !== 'NumericLiteral' || !Number.isFinite(d.init.value) || d.init.value < 0) {
          return {
            ok: false,
            error: `[ratchet-tamper] ${label} 中 WRITE_BASELINE_JITTER_MARGIN_PCT 必须是非负静态数字字面量`,
          };
        }
        marginPct = d.init.value;
        continue;
      }
      if (!CONTROLLED_ARRAY_CONSTANTS.includes(d.id.name)) continue;
      if (!d.init || d.init.type !== 'ArrayExpression') {
        return { ok: false, error: `[ratchet-tamper] ${label} 中 ${d.id.name} 不是静态数组字面量` };
      }
      /** @type {string[]} */
      const items = [];
      for (const el of d.init.elements) {
        if (!el || el.type !== 'StringLiteral') {
          return { ok: false, error: `[ratchet-tamper] ${label} 中 ${d.id.name} 含非字符串字面量元素` };
        }
        items.push(el.value);
      }
      values[d.id.name] = items;
    }
  }
  for (const name of CONTROLLED_ARRAY_CONSTANTS) {
    if (!Object.hasOwn(values, name)) {
      return { ok: false, error: `[ratchet-tamper] ${label} 缺少受控常量 ${name}` };
    }
  }
  if (marginPct === null) {
    return { ok: false, error: `[ratchet-tamper] ${label} 缺少受控常量 WRITE_BASELINE_JITTER_MARGIN_PCT` };
  }
  return { ok: true, values, marginPct };
}

/** @param {string} rootDir @param {string} baseRef @param {string[]} errors */
function verifyScriptSelfLock(rootDir, baseRef, errors) {
  const scriptRel = 'scripts/check-coverage-ratchet.mjs';
  const baseScript = readGitFile(rootDir, baseRef, scriptRel);
  if (!baseScript) return;
  const curScriptAbs = path.join(rootDir, scriptRel);
  if (!existsSync(curScriptAbs)) {
    errors.push(`[ratchet-tamper] 缺少门禁脚本 ${scriptRel}`);
    return;
  }
  const curExtracted = extractControlledConstants(readFileSync(curScriptAbs, 'utf8'), scriptRel);
  if (!curExtracted.ok) {
    errors.push(curExtracted.error);
    return;
  }
  const baseExtracted = extractControlledConstants(baseScript, `${baseRef}:${scriptRel}`);
  if (!baseExtracted.ok) {
    errors.push(baseExtracted.error);
    return;
  }
  for (const name of ['SCAN_ROOTS', 'BUCKET_NAMES', 'MANDATORY_CORE_FILES']) {
    const curSet = new Set(curExtracted.values[name]);
    for (const item of baseExtracted.values[name] ?? []) {
      if (!curSet.has(item)) errors.push(`[ratchet-tamper] ${scriptRel} 缩减了 ${name}：缺失 "${item}"`);
    }
  }
  for (const name of ['STATIC_EXCLUDED_PATTERNS', 'STATIC_EXCLUDED_FILES']) {
    const baseSet = new Set(baseExtracted.values[name]);
    for (const item of curExtracted.values[name] ?? []) {
      if (!baseSet.has(item)) errors.push(`[ratchet-tamper] ${scriptRel} 扩大了 ${name}：新增 "${item}"`);
    }
  }
  if (curExtracted.marginPct > baseExtracted.marginPct) {
    errors.push(
      `[ratchet-tamper] ${scriptRel} 上调了 WRITE_BASELINE_JITTER_MARGIN_PCT：${baseExtracted.marginPct} -> ${curExtracted.marginPct}`,
    );
  }
}

/** @param {string[]} argv */
function parseArgs(argv) {
  /** @type {{ root: string, baseline: string | null, lcovFiles: string[], writeBaseline: boolean, verifyRatchet: boolean, baseRef: string | null }} */
  const opts = {
    root: path.resolve(import.meta.dirname, '..'),
    baseline: null,
    lcovFiles: [],
    writeBaseline: false,
    verifyRatchet: false,
    baseRef: null,
  };
  for (const arg of argv) {
    if (arg.startsWith('--root=')) opts.root = path.resolve(arg.slice('--root='.length));
    else if (arg.startsWith('--baseline=')) opts.baseline = path.resolve(arg.slice('--baseline='.length));
    else if (arg.startsWith('--lcov=')) opts.lcovFiles.push(path.resolve(arg.slice('--lcov='.length)));
    else if (arg === '--write-baseline') opts.writeBaseline = true;
    else if (arg === '--verify-ratchet') opts.verifyRatchet = true;
    else if (arg.startsWith('--base=')) opts.baseRef = arg.slice('--base='.length);
    else throw new Error(`未知参数: ${arg}`);
  }
  const lcovFiles =
    opts.lcovFiles.length > 0
      ? opts.lcovFiles
      : [path.join(opts.root, 'coverage', 'unit.lcov'), path.join(opts.root, 'coverage', 'ui', 'lcov.info')];
  const baseline = opts.baseline ?? path.join(opts.root, 'scripts', 'coverage-baseline.json');
  return { ...opts, lcovFiles, baseline };
}

/** @param {any} current @param {string[]} errors */
function validateBaselineSchema(current, errors) {
  const ov = current.overall?.minLinePct;
  if (typeof ov !== 'number' || !Number.isFinite(ov) || ov < 0 || ov > 100) {
    errors.push('overall.minLinePct 必须为 0..100 有限数字');
  }
  if (!current.buckets || typeof current.buckets !== 'object') {
    errors.push('coverage-baseline.json 缺少 buckets 对象');
  } else {
    for (const name of BUCKET_NAMES) {
      const b = current.buckets[name];
      if (
        !b ||
        typeof b.minLinePct !== 'number' ||
        !Number.isFinite(b.minLinePct) ||
        b.minLinePct < 0 ||
        b.minLinePct > 100
      ) {
        errors.push(`bucket "${name}" 缺少合法 minLinePct`);
      }
    }
  }
  if (!current.mandatoryCoreFiles || typeof current.mandatoryCoreFiles !== 'object') {
    errors.push('coverage-baseline.json 缺少 mandatoryCoreFiles 对象');
  } else {
    for (const file of MANDATORY_CORE_FILES) {
      const entry = current.mandatoryCoreFiles[file];
      if (!entry || typeof entry.minLinePct !== 'number' || entry.minLinePct <= 0) {
        errors.push(`mandatoryCoreFiles["${file}"] 必须存在且 minLinePct > 0`);
      }
    }
  }
  for (const p of Array.isArray(current.excludedPatterns) ? current.excludedPatterns : []) {
    if (!STATIC_EXCLUDED_PATTERNS.includes(p)) errors.push(`发现未授权扩展排除正则: ${p}`);
  }
  for (const f of Array.isArray(current.excludedFiles) ? current.excludedFiles : []) {
    if (!STATIC_EXCLUDED_FILES.includes(f)) errors.push(`发现未授权扩展排除文件: ${f}`);
  }
}

/** @param {any} current @param {any} base @param {string[]} errors */
function compareBaselines(current, base, errors) {
  const baseOv = base.overall?.minLinePct;
  const curOv = current.overall?.minLinePct;
  if (typeof baseOv === 'number' && (typeof curOv !== 'number' || curOv < baseOv)) {
    errors.push(`棘轮回退：overall.minLinePct 从 ${baseOv}% 降至 ${curOv}%`);
  }
  for (const [name, baseBucket] of Object.entries(base.buckets ?? {})) {
    const curBucket = current.buckets?.[name];
    if (!curBucket) {
      errors.push(`棘轮回退：删除了目录桶 "${name}"`);
    } else if (curBucket.minLinePct < baseBucket.minLinePct) {
      errors.push(`棘轮回退：桶 "${name}" minLinePct 从 ${baseBucket.minLinePct}% 降至 ${curBucket.minLinePct}%`);
    }
  }
  for (const [file, baseCore] of Object.entries(base.mandatoryCoreFiles ?? {})) {
    const curCore = current.mandatoryCoreFiles?.[file];
    if (!curCore) {
      errors.push(`棘轮回退：移除了核心文件 "${file}"`);
    } else if (curCore.minLinePct < baseCore.minLinePct) {
      errors.push(`棘轮回退：核心文件 "${file}" minLinePct 从 ${baseCore.minLinePct}% 降至 ${curCore.minLinePct}%`);
    }
  }
  const basePatterns = new Set(base.excludedPatterns ?? []);
  for (const p of Array.isArray(current.excludedPatterns) ? current.excludedPatterns : []) {
    if (!basePatterns.has(p)) errors.push(`棘轮回退：新增排除正则 "${p}"`);
  }
  const baseFiles = new Set(base.excludedFiles ?? []);
  for (const f of Array.isArray(current.excludedFiles) ? current.excludedFiles : []) {
    if (!baseFiles.has(f)) errors.push(`棘轮回退：新增排除文件 "${f}"`);
  }
}

function verifyRatchetIntegrity(opts) {
  const errors = [];
  if (!existsSync(opts.baseline)) {
    return [`缺少覆盖率基线文件: ${opts.baseline}`];
  }
  const current = JSON.parse(readFileSync(opts.baseline, 'utf8'));
  validateBaselineSchema(current, errors);

  const resolvedBase =
    opts.baseRef !== null
      ? opts.baseRef.trim()
      : process.env.GITHUB_BASE_REF
        ? `origin/${process.env.GITHUB_BASE_REF}`
        : 'HEAD~1';

  if (!resolvedBase || !commitExists(opts.root, resolvedBase)) {
    errors.push(`[ratchet-tamper] 无法解析基线提交 "${resolvedBase || '(空)'}"（Fail-Closed）`);
    return errors;
  }

  verifyScriptSelfLock(opts.root, resolvedBase, errors);

  const relBaseline = toPosix(path.relative(opts.root, opts.baseline));
  const baseText = readGitFile(opts.root, resolvedBase, relBaseline);
  if (baseText) {
    compareBaselines(current, JSON.parse(baseText), errors);
  }
  return errors;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.verifyRatchet) {
    const errors = verifyRatchetIntegrity(opts);
    if (errors.length > 0) {
      console.error('覆盖率棘轮完整性校验失败:');
      for (const e of errors) console.error(`  - ${e}`);
      process.exit(1);
    }
    console.log('覆盖率棘轮完整性校验通过（15 桶 + 34 核心文件 + 静态排除表未放宽）。');
    return;
  }

  const lcovContents = [];
  for (const file of opts.lcovFiles) {
    if (existsSync(file)) lcovContents.push(readFileSync(file, 'utf8'));
  }
  if (lcovContents.length === 0) {
    console.error(`未找到任何 LCOV 报告文件: ${opts.lcovFiles.join(', ')}`);
    process.exit(1);
  }
  const lcovMap = parseAndMergeLcov(lcovContents, opts.root);
  const report = computeCoverageReport(opts.root, lcovMap);

  if (opts.writeBaseline) {
    const prev = existsSync(opts.baseline) ? JSON.parse(readFileSync(opts.baseline, 'utf8')) : null;
    const prevOverallMin = typeof prev?.overall?.minLinePct === 'number' ? prev.overall.minLinePct : 0;
    const nextOverallMin = Math.max(prevOverallMin, floorWithMargin(report.overall.pct));
    const buckets = {};
    for (const name of BUCKET_NAMES) {
      const measured = report.buckets[name].pct;
      const prevMin = typeof prev?.buckets?.[name]?.minLinePct === 'number' ? prev.buckets[name].minLinePct : 0;
      buckets[name] = {
        minLinePct: Math.max(prevMin, floorWithMargin(measured)),
        files: report.buckets[name].files,
        missingFiles: report.buckets[name].missingFiles,
        covered: report.buckets[name].covered,
        total: report.buckets[name].total,
      };
    }
    const mandatoryCoreFiles = {};
    for (const file of MANDATORY_CORE_FILES) {
      const stat = report.fileStats.get(file);
      if (!stat || stat.pct <= 0) {
        throw new Error(`核心文件 "${file}" 覆盖率为 ${stat ? stat.pct : 0}%（必须 > 0% 才可锁入基线）`);
      }
      const prevMin =
        typeof prev?.mandatoryCoreFiles?.[file]?.minLinePct === 'number' ? prev.mandatoryCoreFiles[file].minLinePct : 0;
      const nextMin = Math.max(prevMin, Math.max(0.01, floorWithMargin(stat.pct)));
      mandatoryCoreFiles[file] = {
        minLinePct: nextMin,
        covered: stat.covered,
        total: stat.total,
      };
    }
    const baseline = {
      schemaVersion: 1,
      excludedPatterns: [...STATIC_EXCLUDED_PATTERNS],
      excludedFiles: [...STATIC_EXCLUDED_FILES],
      overall: { minLinePct: nextOverallMin, covered: report.overall.covered, total: report.overall.total },
      typeOnlySkippedCount: report.typeOnlySkipped.length,
      buckets,
      mandatoryCoreFiles,
    };
    writeFileSync(opts.baseline, `${JSON.stringify(baseline, null, 2)}\n`, 'utf8');
    console.log(
      `已写入覆盖率基线 ${path.relative(opts.root, opts.baseline)}（总行覆盖实测 ${report.overall.pct}% / 锁盘下限 ${nextOverallMin}% [margin=${WRITE_BASELINE_JITTER_MARGIN_PCT}%] = ${report.overall.covered}/${report.overall.total}，跳过纯类型文件 ${report.typeOnlySkipped.length} 个）。`,
    );
    return;
  }

  if (!existsSync(opts.baseline)) {
    console.error(`缺少覆盖率基线文件 ${opts.baseline}，请先运行 --write-baseline`);
    process.exit(1);
  }
  const baseline = JSON.parse(readFileSync(opts.baseline, 'utf8'));
  const failures = [];
  const overallMin = baseline.overall?.minLinePct ?? 0;

  console.log(
    `=== 15 桶磁盘全文件分母覆盖率汇总（总计 ${report.overall.pct}% / min ${overallMin.toFixed(2)}% = ${report.overall.covered}/${report.overall.total}）===`,
  );
  if (report.overall.pct < overallMin) {
    failures.push(`总行覆盖率 ${report.overall.pct}% 低于基线 ${overallMin}%`);
  }
  for (const name of BUCKET_NAMES) {
    const s = report.buckets[name];
    const min = baseline.buckets?.[name]?.minLinePct ?? 0;
    const status = s.pct >= min ? 'OK' : 'FAIL';
    console.log(
      `  [${status}] ${name.padEnd(36)} ${String(s.pct.toFixed(2)).padStart(6)}% (min ${min.toFixed(2)}%)  ${s.covered}/${s.total}  files=${s.files} missing=${s.missingFiles}`,
    );
    if (s.pct < min) failures.push(`桶 "${name}" 覆盖率 ${s.pct}% 低于基线 ${min}%`);
  }
  for (const file of MANDATORY_CORE_FILES) {
    const entry = baseline.mandatoryCoreFiles?.[file];
    const stat = report.fileStats.get(file);
    const min = entry?.minLinePct ?? 0.01;
    const pct = stat?.pct ?? 0;
    if (!stat || pct < min || pct <= 0) {
      failures.push(`核心文件 "${file}" 覆盖率 ${pct}% 低于下限 ${min}%`);
    }
  }
  if (failures.length > 0) {
    console.error('\n覆盖率棘轮门禁未通过:');
    for (const f of failures) console.error(`  - ${f}`);
    process.exit(1);
  }
  console.log(`覆盖率棘轮通过：15 桶与 ${MANDATORY_CORE_FILES.length} 个核心文件全部达标。`);
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(import.meta.filename);
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(import.meta.filename);
  }
}

if (isDirectExecution()) {
  main();
}
