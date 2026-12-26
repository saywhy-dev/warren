#!/usr/bin/env node
/**
 * knip 死代码与依赖卫生硬门（含防篡改单向棘轮自锁）。
 *
 * 硬门禁（零容忍）：
 *   files === 0、dependencies === 0、devDependencies === 0、unlisted === 0、unresolved === 0、binaries === 0
 * 棘轮上限（只降不升，存量导出/类型契约锁定在 scripts/knip-baseline.json）：
 *   exports <= baseline.exports、types <= baseline.types
 *
 * 支持参数：
 *   --write-baseline      更新 scripts/knip-baseline.json（仅当硬门全 0 且不高于现有上限）
 *   --verify-ratchet      对比 --base=<ref> 校验基线、knip.json 豁免与 6 大清零硬门未被篡改放宽
 *   --base=<ref>          指定基线对比提交（也可写成 --base <ref>）
 *   --cwd <dir>           在指定目录运行（供单测在隔离夹具中验证报红路径）
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parse } from '@babel/parser';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
const writeBaseline = args.includes('--write-baseline');
const verifyRatchetMode = args.includes('--verify-ratchet');
const cwdIdx = args.indexOf('--cwd');
const targetRoot = cwdIdx >= 0 && args[cwdIdx + 1] ? path.resolve(args[cwdIdx + 1]) : REPO_ROOT;

/**
 * 解析 `--base=<ref>` 或 `--base <ref>`。
 * @param {string[]} argv
 * @returns {string | undefined}
 */
function parseBaseArg(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith('--base=')) {
      const value = token.slice('--base='.length).trim();
      return value || undefined;
    }
    if (token === '--base' && argv[i + 1]) {
      const value = argv[i + 1].trim();
      return value || undefined;
    }
  }
  return undefined;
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

/** @param {string} rootDir @param {string} ref @param {string} relPath */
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

/** @param {string} rootDir @param {string} ref @param {string} relPath */
function readGitFile(rootDir, ref, relPath) {
  return execFileSync('git', ['show', `${ref}:${relPath}`], {
    cwd: rootDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
}

/** @type {readonly string[]} */
const REQUIRED_ZERO_KEYS = ['files', 'dependencies', 'devDependencies', 'unlisted', 'unresolved', 'binaries'];

const RULE_SEVERITY = { off: 0, warn: 1, error: 2 };

/** @param {unknown} value @returns {string[]} */
function toStringArray(value) {
  return Array.isArray(value) ? value.filter((item) => typeof item === 'string') : [];
}

/** @param {any} node @param {(n: any) => void} visit */
function walkAst(node, visit) {
  if (!node || typeof node !== 'object') return;
  if (typeof node.type === 'string') visit(node);
  for (const [key, val] of Object.entries(node)) {
    if (
      key === 'loc' ||
      key === 'start' ||
      key === 'end' ||
      key === 'leadingComments' ||
      key === 'trailingComments' ||
      key === 'innerComments'
    ) {
      continue;
    }
    if (Array.isArray(val)) {
      for (const item of val) walkAst(item, visit);
    } else if (val && typeof val === 'object' && typeof val.type === 'string') {
      walkAst(val, visit);
    }
  }
}

/** @param {string} pattern */
function stripBang(pattern) {
  return pattern.endsWith('!') ? pattern.slice(0, -1) : pattern;
}

/** @param {any} node @returns {boolean} */
function containsFailuresPush(node) {
  let found = false;
  walkAst(node, (n) => {
    if (
      n.type === 'CallExpression' &&
      n.callee?.type === 'MemberExpression' &&
      !n.callee.computed &&
      n.callee.object?.type === 'Identifier' &&
      n.callee.object.name === 'failures' &&
      n.callee.property?.type === 'Identifier' &&
      n.callee.property.name === 'push'
    ) {
      found = true;
    }
  });
  return found;
}

/** @param {any} node @param {string} name @returns {boolean} */
function containsIdentifier(node, name) {
  let found = false;
  walkAst(node, (n) => {
    if (n.type === 'Identifier' && n.name === name) found = true;
  });
  return found;
}

/**
 * 使用 `@babel/parser` AST 结构校验 `scripts/check-knip.mjs` 的 6 大 `=== 0` 硬门：
 * 1) `hardChecks` 中 `'files'` 必须绑定合并了生产图文件的 `allFiles`，其余 5 项必须调用 `collectItems('<sameKey>')`；
 * 2) `if (items.length > 0)` 必须直接位于 `for (const [..., items] of hardChecks)` 循环体内；
 * 3) 该 `if` 的 `consequent` 分支体内必须实际调用 `failures.push(...)`。
 * @param {string} source
 * @param {string} scriptRel
 * @param {string[]} errors
 */
function verifyHardChecksAst(source, scriptRel, errors) {
  let ast;
  try {
    ast = parse(source, { sourceType: 'module' });
  } catch (err) {
    errors.push(`[ratchet-tamper] 无法解析 ${scriptRel}: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }

  /** @type {Set<string> | null} */
  let hardCheckKeys = null;
  let allFilesMergesProd = false;
  let hasProductionPass = false;
  let hasZeroLengthLoopGuard = false;

  walkAst(ast.program, (node) => {
    if (node.type === 'StringLiteral' && node.value === '--production') {
      hasProductionPass = true;
    }
    if (node.type === 'VariableDeclarator' && node.id?.type === 'Identifier' && node.id.name === 'allFiles') {
      allFilesMergesProd = Boolean(node.init && containsIdentifier(node.init, 'prodFiles'));
    }
    if (node.type === 'VariableDeclarator' && node.id?.type === 'Identifier' && node.id.name === 'hardChecks') {
      if (node.init?.type !== 'ArrayExpression') {
        errors.push(`[ratchet-tamper] ${scriptRel} 的 hardChecks 必须是静态数组字面量`);
        hardCheckKeys = new Set();
        return;
      }
      const keys = new Set();
      for (const el of node.init.elements) {
        if (!el || el.type !== 'ArrayExpression' || el.elements.length !== 2) {
          errors.push(`[ratchet-tamper] ${scriptRel} 的 hardChecks 含非法元素`);
          continue;
        }
        const keyNode = el.elements[0];
        const valNode = el.elements[1];
        if (!keyNode || keyNode.type !== 'StringLiteral') {
          errors.push(`[ratchet-tamper] ${scriptRel} 的 hardChecks 键必须是字符串字面量`);
          continue;
        }
        const keyName = keyNode.value;
        keys.add(keyName);
        if (keyName === 'files') {
          if (valNode?.type !== 'Identifier' || valNode.name !== 'allFiles') {
            errors.push(`[ratchet-tamper] ${scriptRel} 的 hardChecks['files'] 必须绑定 allFiles`);
          }
        } else {
          const validCall =
            valNode?.type === 'CallExpression' &&
            valNode.callee?.type === 'Identifier' &&
            valNode.callee.name === 'collectItems' &&
            valNode.arguments.length === 1 &&
            valNode.arguments[0]?.type === 'StringLiteral' &&
            valNode.arguments[0].value === keyName;
          if (!validCall) {
            errors.push(
              `[ratchet-tamper] ${scriptRel} 的 hardChecks['${keyName}'] 必须调用 collectItems('${keyName}')`,
            );
          }
        }
      }
      hardCheckKeys = keys;
    }
    if (
      node.type === 'ForOfStatement' &&
      node.right?.type === 'Identifier' &&
      node.right.name === 'hardChecks' &&
      node.left?.type === 'VariableDeclaration' &&
      node.left.declarations.length === 1 &&
      node.left.declarations[0]?.id?.type === 'ArrayPattern' &&
      node.left.declarations[0].id.elements.length >= 2 &&
      node.left.declarations[0].id.elements[1]?.type === 'Identifier'
    ) {
      const itemsName = node.left.declarations[0].id.elements[1].name;
      const bodyStmts = node.body?.type === 'BlockStatement' ? node.body.body : node.body ? [node.body] : [];
      for (const stmt of bodyStmts) {
        if (
          stmt.type === 'IfStatement' &&
          stmt.test?.type === 'BinaryExpression' &&
          stmt.test.operator === '>' &&
          stmt.test.left?.type === 'MemberExpression' &&
          !stmt.test.left.computed &&
          stmt.test.left.object?.type === 'Identifier' &&
          stmt.test.left.object.name === itemsName &&
          stmt.test.left.property?.type === 'Identifier' &&
          stmt.test.left.property.name === 'length' &&
          stmt.test.right?.type === 'NumericLiteral' &&
          stmt.test.right.value === 0 &&
          containsFailuresPush(stmt.consequent)
        ) {
          hasZeroLengthLoopGuard = true;
        }
      }
    }
  });

  const resolvedKeys = /** @type {Set<string> | null} */ (hardCheckKeys);
  if (!resolvedKeys) {
    errors.push(`[ratchet-tamper] ${scriptRel} 缺失 hardChecks 数组定义`);
  } else {
    for (const key of REQUIRED_ZERO_KEYS) {
      if (!resolvedKeys.has(key)) {
        errors.push(`[ratchet-tamper] ${scriptRel} 缺失强制清零项: ${key}`);
      }
    }
  }
  if (!hasProductionPass || !allFilesMergesProd) {
    errors.push(`[ratchet-tamper] ${scriptRel} 缺失 --production 文件可达性合并至 allFiles`);
  }
  if (!hasZeroLengthLoopGuard) {
    errors.push(
      `[ratchet-tamper] ${scriptRel} 缺失 hardChecks 循环体内有效的 if (items.length > 0) { failures.push(...); } 硬门`,
    );
  }
}

/**
 * 校验 `knip-baseline.json`、`knip.json` 与 `scripts/check-knip.mjs` 6 大清零项未被篡改放宽。
 * @param {string} rootDir
 * @param {string | undefined} explicitBase
 * @returns {{ ok: boolean; errors: string[]; message: string }}
 */
function runVerifyRatchet(rootDir, explicitBase) {
  const errors = [];
  const trimmedBase = explicitBase?.trim();
  const envBaseRef = process.env.GITHUB_BASE_REF?.trim();
  const originBase = envBaseRef ? `origin/${envBaseRef}` : undefined;
  const baseRef =
    trimmedBase ||
    (originBase && commitExists(rootDir, originBase)
      ? originBase
      : commitExists(rootDir, 'HEAD~1')
        ? 'HEAD~1'
        : 'HEAD');
  if (!commitExists(rootDir, baseRef)) {
    return { ok: false, errors: [`[ratchet-tamper] 指定的基线提交不存在: ${baseRef}`], message: '' };
  }

  const baselineRel = 'scripts/knip-baseline.json';
  const configRel = 'knip.json';
  const scriptRel = 'scripts/check-knip.mjs';
  const currBaselinePath = path.join(rootDir, baselineRel);
  const currConfigPath = path.join(rootDir, configRel);
  const currScriptPath = path.join(rootDir, scriptRel);

  // 1. 始终以 AST 校验当前 check-knip.mjs 仍包含 6 大强制清零硬门
  if (!existsSync(currScriptPath)) {
    errors.push(`[ratchet-tamper] 缺失 ${scriptRel}`);
  } else {
    verifyHardChecksAst(readFileSync(currScriptPath, 'utf8'), scriptRel, errors);
  }

  // 2. 对比历史 scripts/knip-baseline.json（只降不升）
  if (gitFileExists(rootDir, baseRef, baselineRel)) {
    if (!existsSync(currBaselinePath)) {
      errors.push(`[ratchet-tamper] 禁止删除 ${baselineRel}`);
    } else {
      const baseJson = JSON.parse(readGitFile(rootDir, baseRef, baselineRel));
      const currJson = JSON.parse(readFileSync(currBaselinePath, 'utf8'));
      for (const field of ['exports', 'types']) {
        if (typeof currJson[field] !== 'number' || !Number.isFinite(currJson[field])) {
          errors.push(`[ratchet-tamper] ${baselineRel}#${field} 必须是有限数字`);
        } else if (typeof baseJson[field] === 'number' && currJson[field] > baseJson[field]) {
          errors.push(`[ratchet-tamper] ${baselineRel} 上调了上限 ${field}: ${baseJson[field]} -> ${currJson[field]}`);
        }
      }
    }
  }

  // 3. 对比历史 knip.json：禁止扩大 ignore / ignoreDependencies / ignoreBinaries、缩小 project 或降级 rules
  if (gitFileExists(rootDir, baseRef, configRel)) {
    if (!existsSync(currConfigPath)) {
      errors.push(`[ratchet-tamper] 禁止删除 ${configRel}`);
    } else {
      const baseCfg = JSON.parse(readGitFile(rootDir, baseRef, configRel));
      const currCfg = JSON.parse(readFileSync(currConfigPath, 'utf8'));
      const baseEntryArr = toStringArray(baseCfg.entry);
      const currEntryArr = toStringArray(currCfg.entry);
      const currEntries = new Set(currEntryArr);
      const baseStrippedEntries = new Set(baseEntryArr.map(stripBang));
      for (const item of baseEntryArr) {
        if (item.endsWith('!') && !currEntries.has(item)) {
          errors.push(`[ratchet-tamper] ${configRel}#entry 剥离或移除了生产标记 (!): ${item}`);
        }
      }
      for (const item of currEntryArr) {
        if (!baseStrippedEntries.has(stripBang(item))) {
          errors.push(`[ratchet-tamper] ${configRel}#entry 新增了未授权入口: ${item}`);
        }
      }
      for (const listField of ['ignore', 'ignoreDependencies', 'ignoreBinaries']) {
        const baseSet = new Set(toStringArray(baseCfg[listField]));
        for (const item of toStringArray(currCfg[listField])) {
          if (!baseSet.has(item)) {
            errors.push(`[ratchet-tamper] ${configRel}#${listField} 新增了未授权豁免: ${item}`);
          }
        }
      }
      const currProject = new Set(toStringArray(currCfg.project));
      for (const item of toStringArray(baseCfg.project)) {
        if (item.endsWith('!')) {
          if (!currProject.has(item)) {
            errors.push(`[ratchet-tamper] ${configRel}#project 剥离或移除了生产标记 (!): ${item}`);
          }
        } else if (!currProject.has(item) && !currProject.has(`${item}!`)) {
          errors.push(`[ratchet-tamper] ${configRel}#project 移除了覆盖范围: ${item}`);
        }
      }
      const baseRules = baseCfg.rules && typeof baseCfg.rules === 'object' ? baseCfg.rules : {};
      const currRules = currCfg.rules && typeof currCfg.rules === 'object' ? currCfg.rules : {};
      for (const [rule, rawBase] of Object.entries(baseRules)) {
        const baseLevel = RULE_SEVERITY[String(rawBase)] ?? 2;
        const currRaw = Object.hasOwn(currRules, rule) ? currRules[rule] : 'error';
        const currLevel = RULE_SEVERITY[String(currRaw)] ?? 2;
        if (currLevel < baseLevel) {
          errors.push(`[ratchet-tamper] ${configRel}#rules.${rule} 降级: ${String(rawBase)} -> ${String(currRaw)}`);
        }
      }
      for (const [rule, rawCurr] of Object.entries(currRules)) {
        if (!Object.hasOwn(baseRules, rule)) {
          const currLevel = RULE_SEVERITY[String(rawCurr)] ?? 2;
          if (currLevel < RULE_SEVERITY.error) {
            errors.push(`[ratchet-tamper] ${configRel}#rules.${rule} 新增降级配置: ${String(rawCurr)}`);
          }
        }
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    message: `knip --verify-ratchet (base=${baseRef}) 通过。`,
  };
}

if (verifyRatchetMode) {
  const result = runVerifyRatchet(targetRoot, parseBaseArg(args));
  if (!result.ok) {
    console.error(`knip --verify-ratchet 失败（${result.errors.length} 项）：\n  - ${result.errors.join('\n  - ')}`);
    process.exit(1);
  }
  console.log(result.message);
  process.exit(0);
}

const baselinePath = path.join(targetRoot, 'scripts', 'knip-baseline.json');
const knipBin = path.join(REPO_ROOT, 'node_modules', '.bin', process.platform === 'win32' ? 'knip.cmd' : 'knip');

if (!existsSync(knipBin)) {
  console.error(`check-knip: 找不到 knip 可执行文件: ${knipBin}`);
  process.exit(1);
}

function runKnipJson(extraFlags) {
  const proc = spawnSync(knipBin, [...extraFlags, '--reporter', 'json'], {
    cwd: targetRoot,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });

  if (proc.error) {
    console.error(`check-knip: 运行 knip 失败: ${proc.error.message}`);
    process.exit(1);
  }

  const raw = (proc.stdout ?? '').trim();
  if (!raw) {
    console.error(`check-knip: knip 未返回 JSON 输出 (status=${proc.status}):\n${proc.stderr ?? ''}`);
    process.exit(1);
  }

  try {
    return JSON.parse(raw);
  } catch (error) {
    console.error(`check-knip: 解析 knip JSON 失败: ${error instanceof Error ? error.message : String(error)}`);
    console.error(raw.slice(0, 1000));
    process.exit(1);
  }
}

function collectReportFiles(parsedReport) {
  const reportIssues = Array.isArray(parsedReport.issues) ? parsedReport.issues : [];
  const top = Array.isArray(parsedReport.files) ? parsedReport.files.map(String) : [];
  const nested = [];
  for (const issue of reportIssues) {
    const list = issue?.files;
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      nested.push(`${issue.file}: ${item?.name ?? JSON.stringify(item)}`);
    }
  }
  return [...top, ...nested];
}

const report = runKnipJson([]);
const prodReport = runKnipJson(['--production']);
const issues = Array.isArray(report.issues) ? report.issues : [];

const collectItems = (key) => {
  const out = [];
  for (const issue of issues) {
    const list = issue?.[key];
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      out.push(`${issue.file}: ${item?.name ?? JSON.stringify(item)}`);
    }
  }
  return out;
};

const regularFiles = collectReportFiles(report);
const prodFiles = collectReportFiles(prodReport).map((f) => `[production] ${f}`);
const allFiles = [...new Set([...regularFiles, ...prodFiles])];

/** @type {Array<[string, string[]]>} */
const hardChecks = [
  ['files', allFiles],
  ['dependencies', collectItems('dependencies')],
  ['devDependencies', collectItems('devDependencies')],
  ['unlisted', collectItems('unlisted')],
  ['unresolved', collectItems('unresolved')],
  ['binaries', collectItems('binaries')],
];

const exportItems = collectItems('exports');
const typeItems = collectItems('types');

const failures = [];
for (const [label, items] of hardChecks) {
  if (items.length > 0) {
    failures.push(`${label}=${items.length} (必须为 0):\n  - ${items.slice(0, 20).join('\n  - ')}`);
  }
}

/** @type {{ exports: number; types: number } | null} */
let baseline = null;
if (existsSync(baselinePath)) {
  try {
    baseline = JSON.parse(readFileSync(baselinePath, 'utf8'));
  } catch (error) {
    failures.push(`无法解析 ${baselinePath}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

if (writeBaseline) {
  if (failures.length > 0) {
    console.error(`check-knip: --write-baseline 拒绝（硬门未清零）:\n${failures.join('\n')}`);
    process.exit(1);
  }
  if (baseline) {
    if (exportItems.length > baseline.exports || typeItems.length > baseline.types) {
      console.error(
        `check-knip: 棘轮只降不升，拒绝上调基线 (exports: ${baseline.exports} -> ${exportItems.length}, types: ${baseline.types} -> ${typeItems.length})`,
      );
      process.exit(1);
    }
  }
  writeFileSync(
    baselinePath,
    `${JSON.stringify({ exports: exportItems.length, types: typeItems.length }, null, 2)}\n`,
    'utf8',
  );
  console.log(`check-knip: 已更新基线 ${baselinePath} (exports=${exportItems.length}, types=${typeItems.length})`);
  process.exit(0);
}

if (baseline) {
  if (exportItems.length > baseline.exports) {
    failures.push(`exports=${exportItems.length} 超过棘轮上限 ${baseline.exports}（请删除未消费导出）`);
  }
  if (typeItems.length > baseline.types) {
    failures.push(`types=${typeItems.length} 超过棘轮上限 ${baseline.types}（请删除未消费类型导出）`);
  }
}

if (failures.length > 0) {
  console.error(`check-knip: 校验失败\n${failures.join('\n')}`);
  process.exit(1);
}

const baselineInfo = baseline ? ` (baseline exports<=${baseline.exports}, types<=${baseline.types})` : '';
console.log(
  `check-knip: 校验通过 files=0 deps=0 devDeps=0 unlisted=0 unresolved=0 binaries=0 exports=${exportItems.length} types=${typeItems.length}${baselineInfo}`,
);
