/**
 * AST 防篡改自锁校验器（由 scripts/check-code-health.mjs 调用）。
 *
 * 废除脆弱正则提取，改用 `@babel/parser` 静态解析受控治理常量；
 * 任何常量缺失、被包在 Object.freeze / 动态表达式中无法静态求值，直接报错拒绝。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { parse } from '@babel/parser';

const REQUIRED_CONSTANTS = [
  'SCAN_DIRS',
  'EXCLUDE_PATTERNS',
  'GENERATED_FILES',
  'TYPE_AWARE_RATCHET_RULES',
  'EXPECTED_CLEANUP_REASONS',
  'EXPECTED_ERROR_WHITELIST',
  'TS_EXPECT_ERROR_ALLOWLIST',
  'SCANNED_EXT_RE',
  'MAX_FILE_LINES',
  'MAX_COMPLEXITY',
  'V21_OVERLAP_FILES',
  'V21_LINE_BUFFER',
  'V21_CC_BUFFER',
  'ERROR_IGNORE_BUDGET_BUFFER',
];

function toPosix(p) {
  return p.split(path.sep).join('/');
}

/**
 * 仅允许静态字面量 / 数组 / 对象 / 正则 / `new Set([...])` 求值。
 * @param {any} node
 * @returns {{ ok: true, value: any } | { ok: false, reason: string }}
 */
function evalStaticNode(node) {
  if (!node) return { ok: false, reason: 'empty node' };
  if (node.type === 'StringLiteral' || node.type === 'NumericLiteral' || node.type === 'BooleanLiteral') {
    return { ok: true, value: node.value };
  }
  if (node.type === 'NullLiteral') return { ok: true, value: null };
  if (node.type === 'RegExpLiteral') return { ok: true, value: `/${node.pattern}/${node.flags}` };
  if (node.type === 'ArrayExpression') {
    const out = [];
    for (const el of node.elements) {
      if (!el || el.type === 'SpreadElement') return { ok: false, reason: 'unsupported array element/spread' };
      const res = evalStaticNode(el);
      if (!res.ok) return res;
      out.push(res.value);
    }
    return { ok: true, value: out };
  }
  if (node.type === 'ObjectExpression') {
    /** @type {Record<string, any>} */
    const out = {};
    for (const prop of node.properties) {
      if (prop.type !== 'ObjectProperty' || prop.computed) {
        return { ok: false, reason: 'unsupported object property/spread' };
      }
      const key = prop.key.type === 'Identifier' ? prop.key.name : prop.key.value;
      if (typeof key !== 'string') return { ok: false, reason: 'non-string object key' };
      const res = evalStaticNode(prop.value);
      if (!res.ok) return res;
      out[key] = res.value;
    }
    return { ok: true, value: out };
  }
  if (
    node.type === 'NewExpression' &&
    node.callee?.type === 'Identifier' &&
    node.callee.name === 'Set' &&
    node.arguments.length === 1 &&
    node.arguments[0]?.type === 'ArrayExpression'
  ) {
    return evalStaticNode(node.arguments[0]);
  }
  return { ok: false, reason: `dynamic node type ${node.type}` };
}

/**
 * 从源码 AST 提取全部受控治理常量。
 * @param {string} source
 * @param {string} label
 * @returns {{ constants: Record<string, any>, errors: string[] }}
 */
export function extractGovernedConstants(source, label) {
  /** @type {Record<string, any>} */
  const constants = {};
  /** @type {string[]} */
  const errors = [];
  let ast;
  try {
    ast = parse(source, { sourceType: 'module', plugins: ['typescript', 'jsx'] });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { constants, errors: [`[ratchet-tamper] 无法解析 ${label}: ${msg}`] };
  }

  for (const stmt of ast.program.body) {
    if (stmt.type !== 'VariableDeclaration') continue;
    for (const decl of stmt.declarations) {
      if (decl.id?.type !== 'Identifier') continue;
      const name = decl.id.name;
      if (!REQUIRED_CONSTANTS.includes(name)) continue;
      const evalRes = evalStaticNode(decl.init);
      if (!evalRes.ok) {
        errors.push(`[ratchet-tamper] ${label} 受控常量 ${name} 无法静态提取: ${evalRes.reason}`);
        continue;
      }
      constants[name] = evalRes.value;
    }
  }

  for (const name of REQUIRED_CONSTANTS) {
    if (!Object.hasOwn(constants, name) && !errors.some((e) => e.includes(`受控常量 ${name} `))) {
      errors.push(`[ratchet-tamper] ${label} 缺少受控常量 ${name}`);
    }
  }
  return { constants, errors };
}

/**
 * @param {string} rootDir
 * @param {string} ref
 */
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
 * @param {string} rootDir
 * @param {string} ref
 * @param {string} relPath
 */
function gitFileExists(rootDir, ref, relPath) {
  try {
    execFileSync('git', ['cat-file', '-e', `${ref}:${relPath}`], {
      cwd: rootDir,
      stdio: ['ignore', 'ignore', 'ignore'],
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * @param {string} rootDir
 * @param {string} ref
 * @param {string} relPath
 */
function readGitFile(rootDir, ref, relPath) {
  return execFileSync('git', ['show', `${ref}:${relPath}`], {
    cwd: rootDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
}

/**
 * @param {string} label
 * @param {Record<string, number> | undefined} baseMap
 * @param {Record<string, number> | undefined} currMap
 * @param {string[]} errors
 */
function compareRatchetMaps(label, baseMap, currMap, errors) {
  const b = baseMap ?? {};
  const c = currMap ?? {};
  for (const [k, v] of Object.entries(c)) {
    if (!Object.hasOwn(b, k)) {
      errors.push(`[ratchet-tamper] ${label} 新增了基线条目: ${k} (${v})`);
    } else if (v > b[k]) {
      errors.push(`[ratchet-tamper] ${label} 上调了上限 ${k}: ${b[k]} -> ${v}`);
    }
  }
}

/**
 * @param {Record<string, any>} baseConst
 * @param {Record<string, any>} currConst
 * @param {string[]} errors
 */
function compareGovernedConstants(baseConst, currConst, errors) {
  const currDirs = new Set(currConst.SCAN_DIRS);
  for (const d of baseConst.SCAN_DIRS) {
    if (!currDirs.has(d)) errors.push(`[ratchet-tamper] SCAN_DIRS 被缩小，移除了: ${d}`);
  }
  const baseExcl = new Set(baseConst.EXCLUDE_PATTERNS);
  for (const p of currConst.EXCLUDE_PATTERNS) {
    if (!baseExcl.has(p)) errors.push(`[ratchet-tamper] EXCLUDE_PATTERNS 被扩大，新增了: ${p}`);
  }
  for (const [file, sig] of Object.entries(currConst.GENERATED_FILES)) {
    if (!Object.hasOwn(baseConst.GENERATED_FILES, file)) {
      errors.push(`[ratchet-tamper] GENERATED_FILES 新增豁免产物: ${file}`);
    } else if (baseConst.GENERATED_FILES[file] !== sig) {
      errors.push(`[ratchet-tamper] GENERATED_FILES 签名被修改: ${file}`);
    }
  }
  const currTa = new Set(currConst.TYPE_AWARE_RATCHET_RULES);
  for (const r of baseConst.TYPE_AWARE_RATCHET_RULES) {
    if (!currTa.has(r)) errors.push(`[ratchet-tamper] TYPE_AWARE_RATCHET_RULES 移除了规则: ${r}`);
  }
  const baseReasons = new Set(baseConst.EXPECTED_CLEANUP_REASONS);
  for (const r of currConst.EXPECTED_CLEANUP_REASONS) {
    if (!baseReasons.has(r)) errors.push(`[ratchet-tamper] EXPECTED_CLEANUP_REASONS 新增枚举: ${r}`);
  }
  const baseWl = new Map(baseConst.EXPECTED_ERROR_WHITELIST.map((/** @type {any} */ e) => [e.rootPrefix, e]));
  for (const entry of currConst.EXPECTED_ERROR_WHITELIST) {
    const prev = baseWl.get(entry.rootPrefix);
    if (!prev) {
      errors.push(`[ratchet-tamper] EXPECTED_ERROR_WHITELIST 新增根域: ${entry.rootPrefix}`);
    } else if (
      prev.modulePath !== entry.modulePath ||
      JSON.stringify(prev.altSpecifiers) !== JSON.stringify(entry.altSpecifiers)
    ) {
      errors.push(`[ratchet-tamper] EXPECTED_ERROR_WHITELIST 域配置被篡改: ${entry.rootPrefix}`);
    }
  }
  const baseAllow = new Set(baseConst.TS_EXPECT_ERROR_ALLOWLIST);
  for (const f of currConst.TS_EXPECT_ERROR_ALLOWLIST) {
    if (!baseAllow.has(f)) errors.push(`[ratchet-tamper] TS_EXPECT_ERROR_ALLOWLIST 新增条目: ${f}`);
  }
  if (currConst.SCANNED_EXT_RE !== baseConst.SCANNED_EXT_RE) {
    errors.push(`[ratchet-tamper] SCANNED_EXT_RE 被篡改: ${baseConst.SCANNED_EXT_RE} -> ${currConst.SCANNED_EXT_RE}`);
  }
  for (const numKey of [
    'MAX_FILE_LINES',
    'MAX_COMPLEXITY',
    'V21_LINE_BUFFER',
    'V21_CC_BUFFER',
    'ERROR_IGNORE_BUDGET_BUFFER',
  ]) {
    if (currConst[numKey] > baseConst[numKey]) {
      errors.push(`[ratchet-tamper] ${numKey} 常量被抬高: ${baseConst[numKey]} -> ${currConst[numKey]}`);
    }
  }
  const baseOverlap = new Set(baseConst.V21_OVERLAP_FILES);
  for (const f of currConst.V21_OVERLAP_FILES) {
    if (!baseOverlap.has(f)) errors.push(`[ratchet-tamper] V21_OVERLAP_FILES 新增条目: ${f}`);
  }
}

/**
 * 执行 --verify-ratchet 校验。
 * @param {{
 *   rootDir: string,
 *   baselinePath: string,
 *   baseRefInput: string | null,
 *   collectMetrics: (rootDir: string, skipTypeAware: boolean) => any,
 *   checkAgainstBaseline: (metrics: any, baseline: any) => string[],
 *   skipTypeAware: boolean,
 * }} args
 */
export function verifyRatchet({
  rootDir,
  baselinePath,
  baseRefInput,
  collectMetrics,
  checkAgainstBaseline,
  skipTypeAware,
}) {
  /** @type {string[]} */
  const errors = [];
  const baseRef = baseRefInput || (process.env.GITHUB_BASE_REF ? `origin/${process.env.GITHUB_BASE_REF}` : 'HEAD~1');
  if (!commitExists(rootDir, baseRef)) {
    return {
      mode: 'invalid-base',
      baseRef,
      errors: [`[ratchet-invalid-base] 基准提交不存在或无效: ${baseRef}`],
    };
  }

  const relBaseline = toPosix(path.relative(rootDir, baselinePath));
  const currBaseline = JSON.parse(readFileSync(baselinePath, 'utf8'));

  // 无论是否首次引入，先校验当前脚本受控常量可静态提取
  const currScriptPath = path.join(rootDir, 'scripts/check-code-health.mjs');
  const currScriptRaw = existsSync(currScriptPath) ? readFileSync(currScriptPath, 'utf8') : null;
  const currExtracted = currScriptRaw
    ? extractGovernedConstants(currScriptRaw, 'HEAD:scripts/check-code-health.mjs')
    : null;
  if (currExtracted?.errors.length) {
    errors.push(...currExtracted.errors);
  }

  if (!gitFileExists(rootDir, baseRef, relBaseline)) {
    // 历史基准提交确实尚无 baseline：执行首次引入严格校验
    const metrics = collectMetrics(rootDir, skipTypeAware);
    errors.push(...checkAgainstBaseline(metrics, currBaseline));
    for (const file of Object.keys(currBaseline.largeFiles ?? {})) {
      if (!Object.hasOwn(metrics.largeFiles, file)) errors.push(`[ratchet-dead-key] largeFiles 含无效条目: ${file}`);
    }
    for (const key of Object.keys(currBaseline.highComplexityFns ?? {})) {
      if (!Object.hasOwn(metrics.highComplexityFns, key)) {
        errors.push(`[ratchet-dead-key] highComplexityFns 含无效条目: ${key}`);
      }
    }
    for (const file of Object.keys(currBaseline.silentCatches ?? {})) {
      if (!Object.hasOwn(metrics.silentCatches, file)) {
        errors.push(`[ratchet-dead-key] silentCatches 含无效条目: ${file}`);
      }
    }
    return { mode: 'initial', baseRef, errors };
  }

  const baseBaseline = JSON.parse(readGitFile(rootDir, baseRef, relBaseline));
  compareRatchetMaps('largeFiles', baseBaseline.largeFiles, currBaseline.largeFiles, errors);
  compareRatchetMaps('highComplexityFns', baseBaseline.highComplexityFns, currBaseline.highComplexityFns, errors);
  compareRatchetMaps('silentCatches', baseBaseline.silentCatches, currBaseline.silentCatches, errors);
  compareRatchetMaps('escapes', baseBaseline.escapes, currBaseline.escapes, errors);
  compareRatchetMaps('typeAwareRatchet', baseBaseline.typeAwareRatchet, currBaseline.typeAwareRatchet, errors);

  if (typeof baseBaseline.maxTotalErrorIgnores === 'number') {
    if (
      typeof currBaseline.maxTotalErrorIgnores !== 'number' ||
      currBaseline.maxTotalErrorIgnores > baseBaseline.maxTotalErrorIgnores
    ) {
      errors.push(
        `[ratchet-tamper] maxTotalErrorIgnores 被抬高或移除: ${baseBaseline.maxTotalErrorIgnores} -> ${currBaseline.maxTotalErrorIgnores}`,
      );
    }
  }

  const baseAllow = new Set(baseBaseline.tsExpectErrorAllowlist ?? []);
  for (const f of currBaseline.tsExpectErrorAllowlist ?? []) {
    if (!baseAllow.has(f)) errors.push(`[ratchet-tamper] tsExpectErrorAllowlist 新增条目: ${f}`);
  }
  if ((currBaseline.maxFileLines ?? 0) > (baseBaseline.maxFileLines ?? 0)) {
    errors.push(`[ratchet-tamper] maxFileLines 被抬高: ${baseBaseline.maxFileLines} -> ${currBaseline.maxFileLines}`);
  }
  if ((currBaseline.maxComplexity ?? 0) > (baseBaseline.maxComplexity ?? 0)) {
    errors.push(
      `[ratchet-tamper] maxComplexity 被抬高: ${baseBaseline.maxComplexity} -> ${currBaseline.maxComplexity}`,
    );
  }

  if (
    gitFileExists(rootDir, baseRef, 'scripts/check-code-health.mjs') &&
    currExtracted &&
    currExtracted.errors.length === 0
  ) {
    const baseScriptRaw = readGitFile(rootDir, baseRef, 'scripts/check-code-health.mjs');
    const baseExtracted = extractGovernedConstants(baseScriptRaw, `${baseRef}:scripts/check-code-health.mjs`);
    if (baseExtracted.errors.length > 0) {
      errors.push(...baseExtracted.errors);
    } else {
      compareGovernedConstants(baseExtracted.constants, currExtracted.constants, errors);
    }
  }

  return { mode: 'diff', baseRef, errors };
}
