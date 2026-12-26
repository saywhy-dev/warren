#!/usr/bin/env node
/**
 * AST 代码健康棘轮与防篡改自锁门禁（G0-B）。
 *
 * 扫描维度：
 * 1. largeFiles        ：非基线 <= 1000 SLOC（非空非纯注释有效代码行）；基线文件逐个锁上限（仅 7 个 v2.1 交集文件给 +25 冻结余量）。
 * 2. highComplexityFns ：独立作用域圈复杂度（含内联匿名回调防逃逸），非基线 CC <= 35；基线逐函数锁上限。
 * 3. silentCatches     ：空 catch、单句字面量返回 catch、空或字面量 .catch()/.then(_, fn)，逐文件 0 净增；
 *                        唯一合法豁免为同根域白名单导出的 ignoreExpectedCleanupError(err, '<7枚举>')。
 *                        总忽略预算 maxTotalErrorIgnores (= sum(silentCatches) + sum(expectedCleanupByReason) + 15) 锁死只降不升。
 *                        AST 反作弊硬拒（0 豁免）：void e / 裸 e / String(e) / const _ = e / 任意作用域及 export 自造 noop /
 *                        无合法调用的 /* ignore *\/ 注释 / 跨域导入、动态 import/require/re-export expected-error / 未知 reason 字面量。
 * 4. escapes           ：asAny === 0、tsIgnore === 0、tsExpectError <= 1（白名单仅 traffic.mjs）、
 *                        asNever / lintDisable / colonAny 锁死存量只降不升。
 * 5. typeAwareRatchet  ：暂存压降的 12 条 oxlint --type-aware 规则逐规则锁死存量（0 净增）。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse } from '@babel/parser';
import { verifyRatchet } from './lib/code-health-ratchet.mjs';

const SCAN_DIRS = ['src', 'bin', 'plugins', 'packages'];
const EXCLUDE_PATTERNS = [
  '^src/renderer/components/ui-reference(/|$)',
  '^plugins/[^/]+/node_modules(/|$)',
  '\\.d\\.(?:ts|mts|cts)$',
];
const GENERATED_FILES = {
  'plugins/account-manager/server.js':
    '由 scripts/build-account-manager.mjs 从 plugins/account-manager/src/*.js 确定性生成',
  'src/renderer/components/plugin-fluent-icons.ts':
    '本文件由 scripts/sync-fluent-icons.mjs 从 @iconify-json/fluent-color（MIT）生成',
};

const MAX_FILE_LINES = 1000;
const MAX_COMPLEXITY = 35;

/** @type {Set<string>} */
const V21_OVERLAP_FILES = new Set([]);
const V21_LINE_BUFFER = 0;
const V21_CC_BUFFER = 0;
const ERROR_IGNORE_BUDGET_BUFFER = 15;

const EXPECTED_CLEANUP_REASONS = new Set([
  'already-destroyed',
  'already-closed',
  'enoent',
  'esrch',
  'cdp-node-gone',
  'sqlite-no-active-tx',
  'stream-aborted',
]);

const EXPECTED_ERROR_WHITELIST = [
  {
    rootPrefix: 'src/',
    modulePath: 'src/shared/expected-error.ts',
    altSpecifiers: ['@shared/expected-error', '@shared/expected-error.ts'],
  },
  { rootPrefix: 'bin/', modulePath: 'bin/expected-error.mjs', altSpecifiers: [] },
  { rootPrefix: 'plugins/whistle/', modulePath: 'plugins/whistle/lib/expected-error.mjs', altSpecifiers: [] },
  {
    rootPrefix: 'plugins/account-manager/',
    modulePath: 'plugins/account-manager/src/expected-error.js',
    altSpecifiers: [],
  },
];

const TS_EXPECT_ERROR_ALLOWLIST = [];
const DYNAMIC_IMPORT_ALLOWLIST = new Set(['src/renderer/lib/plugin-runtime.ts']);

const TYPE_AWARE_RATCHET_RULES = [
  'typescript/no-floating-promises',
  'typescript/no-base-to-string',
  'typescript/no-redundant-type-constituents',
  'typescript/unbound-method',
  'typescript/no-meaningless-void-operator',
  'typescript/restrict-template-expressions',
  'typescript/await-thenable',
  'typescript/require-array-sort-compare',
  'typescript/no-misused-spread',
  'typescript/no-misused-promises',
  'typescript/prefer-promise-reject-errors',
  'typescript/only-throw-error',
];

const FN_NODE_TYPES = new Set([
  'FunctionDeclaration',
  'FunctionExpression',
  'ArrowFunctionExpression',
  'ObjectMethod',
  'ClassMethod',
  'ClassPrivateMethod',
]);

const DECISION_NODE_TYPES = new Set([
  'IfStatement',
  'ConditionalExpression',
  'ForStatement',
  'ForInStatement',
  'ForOfStatement',
  'WhileStatement',
  'DoWhileStatement',
  'CatchClause',
]);

const LOGICAL_OPS = new Set(['&&', '||', '??']);
const LOGICAL_ASSIGN_OPS = new Set(['&&=', '||=', '??=']);

const SCANNED_EXT_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const IGNORE_COMMENT_RE = /(?:^|\s|\/|\*)(?:ignore|ignored|swallow|noop)(?:\s|$|\*|\/|:|-|，|。)/i;
const LINT_DISABLE_RE = /\b(?:oxlint|eslint)-disable(?:-next-line|-line)?\b/g;
const TS_IGNORE_RE = /@ts-ignore\b/g;
const TS_EXPECT_ERROR_RE = /@ts-expect-error\b/g;

function toPosix(p) {
  return p.split(path.sep).join('/');
}

function parseArgs(argv) {
  /** @type {{ root: string, baseline: string | null, writeBaseline: boolean, verifyRatchet: boolean, baseRef: string | null, skipTypeAware: boolean }} */
  const opts = {
    root: path.resolve(import.meta.dirname, '..'),
    baseline: null,
    writeBaseline: false,
    verifyRatchet: false,
    baseRef: null,
    skipTypeAware: false,
  };
  for (const arg of argv) {
    if (arg.startsWith('--root=')) opts.root = path.resolve(arg.slice('--root='.length));
    else if (arg.startsWith('--baseline=')) opts.baseline = path.resolve(arg.slice('--baseline='.length));
    else if (arg === '--write-baseline') opts.writeBaseline = true;
    else if (arg === '--verify-ratchet') opts.verifyRatchet = true;
    else if (arg.startsWith('--base=')) opts.baseRef = arg.slice('--base='.length);
    else if (arg === '--skip-type-aware') opts.skipTypeAware = true;
    else throw new Error(`未知参数: ${arg}`);
  }
  const baseline = opts.baseline ?? path.join(opts.root, 'scripts', 'code-health-baseline.json');
  return { ...opts, baseline };
}

function isExcluded(relPath, excludeRegexes) {
  if (Object.hasOwn(GENERATED_FILES, relPath)) return true;
  return excludeRegexes.some((re) => re.test(relPath));
}

function walkFiles(rootDir, relDir, excludeRegexes, out) {
  const absDir = path.join(rootDir, relDir);
  if (!existsSync(absDir)) return;
  for (const entry of readdirSync(absDir, { withFileTypes: true })) {
    const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (excludeRegexes.some((re) => re.test(rel))) continue;
      walkFiles(rootDir, rel, excludeRegexes, out);
    } else if (entry.isFile() && SCANNED_EXT_RE.test(entry.name) && !isExcluded(rel, excludeRegexes)) {
      out.push(rel);
    }
  }
}

function isAstNode(value) {
  return Boolean(value && typeof value === 'object' && typeof value.type === 'string');
}

function childNodes(node) {
  const list = [];
  for (const [key, val] of Object.entries(node)) {
    if (
      key === 'loc' ||
      key === 'start' ||
      key === 'end' ||
      key === 'leadingComments' ||
      key === 'trailingComments' ||
      key === 'innerComments'
    )
      continue;
    if (Array.isArray(val)) {
      for (const item of val) {
        if (isAstNode(item)) list.push(item);
      }
    } else if (isAstNode(val)) {
      list.push(val);
    }
  }
  return list;
}

function isTrivialLiteralExpr(expr) {
  if (!expr) return true;
  if (
    expr.type === 'NullLiteral' ||
    expr.type === 'BooleanLiteral' ||
    expr.type === 'NumericLiteral' ||
    expr.type === 'StringLiteral'
  )
    return true;
  if (expr.type === 'Identifier' && expr.name === 'undefined') return true;
  if (expr.type === 'UnaryExpression' && (expr.operator === 'void' || expr.operator === '-' || expr.operator === '+')) {
    return isTrivialLiteralExpr(expr.argument);
  }
  if (expr.type === 'ArrayExpression' && expr.elements.length === 0) return true;
  if (expr.type === 'ObjectExpression' && expr.properties.length === 0) return true;
  if (expr.type === 'TemplateLiteral' && expr.expressions.length === 0) return true;
  if (
    expr.type === 'TSAsExpression' ||
    expr.type === 'TSSatisfiesExpression' ||
    expr.type === 'ParenthesizedExpression'
  ) {
    return isTrivialLiteralExpr(expr.expression);
  }
  return false;
}

function isNoopFunctionNode(node) {
  if (!node || !FN_NODE_TYPES.has(node.type)) return false;
  if (node.body.type === 'BlockStatement') return node.body.body.length === 0;
  return isTrivialLiteralExpr(node.body);
}

function collectNoopsFromStatements(stmts, set) {
  for (const rawStmt of stmts) {
    const stmt =
      rawStmt.type === 'ExportNamedDeclaration' && rawStmt.declaration
        ? rawStmt.declaration
        : rawStmt.type === 'ExportDefaultDeclaration' && rawStmt.declaration
          ? rawStmt.declaration
          : rawStmt;
    if (stmt.type === 'FunctionDeclaration' && stmt.id?.name && isNoopFunctionNode(stmt)) {
      set.add(stmt.id.name);
    } else if (stmt.type === 'VariableDeclaration') {
      for (const decl of stmt.declarations) {
        if (decl.id?.type === 'Identifier' && isNoopFunctionNode(decl.init)) {
          set.add(decl.id.name);
        }
      }
    }
  }
}

function isNoopCatchParamExpr(expr, paramName) {
  if (!paramName || !expr) return null;
  if (
    expr.type === 'UnaryExpression' &&
    expr.operator === 'void' &&
    expr.argument?.type === 'Identifier' &&
    expr.argument.name === paramName
  ) {
    return 'void-catch-param';
  }
  if (expr.type === 'Identifier' && expr.name === paramName) return 'bare-catch-param';
  if (expr.type === 'MemberExpression' && expr.object?.type === 'Identifier' && expr.object.name === paramName) {
    return 'bare-catch-param-prop';
  }
  if (
    expr.type === 'OptionalMemberExpression' &&
    expr.object?.type === 'Identifier' &&
    expr.object.name === paramName
  ) {
    return 'bare-catch-param-prop';
  }
  if (expr.type === 'CallExpression' && expr.callee?.type === 'Identifier') {
    const fnName = expr.callee.name;
    if ((fnName === 'String' || fnName === 'Boolean' || fnName === 'Number') && expr.arguments.length === 1) {
      const arg = expr.arguments[0];
      if (arg?.type === 'Identifier' && arg.name === paramName) return 'coerce-catch-param';
    }
  }
  return null;
}

function isUnusedAliasCatchStmt(stmt, paramName) {
  if (!paramName || stmt.type !== 'VariableDeclaration' || stmt.declarations.length !== 1) return false;
  const decl = stmt.declarations[0];
  if (decl.id?.type !== 'Identifier') return false;
  return decl.init?.type === 'Identifier' && decl.init.name === paramName;
}

function resolveRelativeImport(fromRelFile, specifier, rootDir) {
  const baseDir = path.dirname(path.join(rootDir, fromRelFile));
  const absTarget = path.resolve(baseDir, specifier);
  return toPosix(path.relative(rootDir, absTarget));
}

function domainEntryForFile(relFile) {
  return EXPECTED_ERROR_WHITELIST.find((entry) => relFile.startsWith(entry.rootPrefix)) ?? null;
}

function inspectExpectedErrorImports(ast, relFile, rootDir, violations) {
  const localNames = new Set();
  const localNamespaces = new Set();
  const domainEntry = domainEntryForFile(relFile);

  for (const stmt of ast.program.body) {
    // 硬拒对 expected-error 模块的 re-export
    if (
      (stmt.type === 'ExportNamedDeclaration' || stmt.type === 'ExportAllDeclaration') &&
      stmt.source?.value?.includes('expected-error')
    ) {
      const line = stmt.loc?.start?.line ?? 1;
      violations.push(`[anti-cheat:reexport-expected-error] ${relFile}:${line} 禁止重导出 ${stmt.source.value}`);
      continue;
    }

    if (stmt.type !== 'ImportDeclaration') continue;
    const spec = stmt.source.value;
    if (!spec.includes('expected-error')) continue;

    const line = stmt.loc?.start?.line ?? 1;
    let isAllowed = false;
    if (domainEntry) {
      if (domainEntry.altSpecifiers.includes(spec)) {
        isAllowed = true;
      } else if (spec.startsWith('.')) {
        const resolved = resolveRelativeImport(relFile, spec, rootDir);
        isAllowed = resolved === domainEntry.modulePath;
      }
    }
    if (!isAllowed) {
      violations.push(`[anti-cheat:cross-domain-expected-error] ${relFile}:${line} 非法导入 ${spec}`);
      continue;
    }
    for (const s of stmt.specifiers) {
      if (s.type === 'ImportSpecifier') {
        const importedName = s.imported.type === 'Identifier' ? s.imported.name : s.imported.value;
        if (importedName === 'ignoreExpectedCleanupError') {
          localNames.add(s.local.name);
        }
      } else if (s.type === 'ImportNamespaceSpecifier') {
        localNamespaces.add(s.local.name);
      }
    }
  }
  return { localNames, localNamespaces };
}

function isIgnoreCallee(callee, localIgnoreNames, localIgnoreNamespaces) {
  if (!callee) return false;
  if (callee.type === 'Identifier' && localIgnoreNames.has(callee.name)) return true;
  if (
    callee.type === 'MemberExpression' &&
    !callee.computed &&
    callee.object?.type === 'Identifier' &&
    localIgnoreNamespaces.has(callee.object.name) &&
    callee.property?.type === 'Identifier' &&
    callee.property.name === 'ignoreExpectedCleanupError'
  ) {
    return true;
  }
  return false;
}

function findIgnoreCalls(node, localIgnoreNames, localIgnoreNamespaces, out) {
  if (!isAstNode(node)) return;
  if (node.type === 'CallExpression' && isIgnoreCallee(node.callee, localIgnoreNames, localIgnoreNamespaces)) {
    out.push(node);
  }
  for (const child of childNodes(node)) {
    if (child.type === 'CatchClause' || FN_NODE_TYPES.has(child.type)) continue;
    findIgnoreCalls(child, localIgnoreNames, localIgnoreNamespaces, out);
  }
}

function hasIgnoreComment(node, rawSource, allComments) {
  if (typeof node.start !== 'number' || typeof node.end !== 'number') return false;
  const inner = rawSource.slice(node.start, node.end);
  if (IGNORE_COMMENT_RE.test(inner)) return true;
  for (const c of allComments) {
    if (c.start >= node.start && c.end <= node.end && IGNORE_COMMENT_RE.test(c.value)) {
      return true;
    }
  }
  return false;
}

function computeFunctionCC(fnNode) {
  let cc = 1;
  function walk(node) {
    if (DECISION_NODE_TYPES.has(node.type)) cc += 1;
    else if (node.type === 'SwitchCase' && node.test !== null) cc += 1;
    else if (node.type === 'LogicalExpression' && LOGICAL_OPS.has(node.operator)) cc += 1;
    else if (node.type === 'AssignmentExpression' && LOGICAL_ASSIGN_OPS.has(node.operator)) cc += 1;

    for (const child of childNodes(node)) {
      if (FN_NODE_TYPES.has(child.type)) continue;
      walk(child);
    }
  }
  walk(fnNode.body);
  return cc;
}

function deriveFnName(node, parentNode, parentKey, enclosingName) {
  if (node.id?.type === 'Identifier') return node.id.name;
  if ((node.type === 'ObjectMethod' || node.type === 'ClassMethod') && node.key) {
    if (node.key.type === 'Identifier') return node.key.name;
    if (node.key.type === 'StringLiteral') return node.key.value;
  }
  if (node.type === 'ClassPrivateMethod' && node.key?.id?.name) return `#${node.key.id.name}`;
  if (parentNode?.type === 'VariableDeclarator' && parentNode.id?.type === 'Identifier') return parentNode.id.name;
  if (parentNode?.type === 'ObjectProperty' && parentKey === 'value') {
    if (parentNode.key?.type === 'Identifier') return parentNode.key.name;
    if (parentNode.key?.type === 'StringLiteral') return parentNode.key.value;
  }
  if (parentNode?.type === 'AssignmentExpression' && parentKey === 'right') {
    if (parentNode.left?.type === 'Identifier') return parentNode.left.name;
    if (parentNode.left?.type === 'MemberExpression' && parentNode.left.property?.type === 'Identifier') {
      return parentNode.left.property.name;
    }
  }
  return enclosingName ? `<anon:${enclosingName}>` : '<anonymous>';
}

function scanAstEscapes(node, stats) {
  if (node.type === 'TSAsExpression') {
    const t = node.typeAnnotation;
    if (t?.type === 'TSAnyKeyword') stats.asAny += 1;
    else if (t?.type === 'TSNeverKeyword') stats.asNever += 1;
  } else if (node.type === 'TSAnyKeyword' && stats.anyKeywordSeen && !stats.anyKeywordSeen.has(node)) {
    stats.colonAny += 1;
  }
  if (node.type === 'TSAsExpression' && node.typeAnnotation?.type === 'TSAnyKeyword') {
    stats.anyKeywordSeen.add(node.typeAnnotation);
  }
}

function unwrapTsExpr(expr) {
  let cur = expr;
  while (
    cur &&
    (cur.type === 'TSAsExpression' || cur.type === 'TSSatisfiesExpression' || cur.type === 'ParenthesizedExpression')
  ) {
    cur = cur.expression;
  }
  return cur;
}

function isPureConstantExpr(expr) {
  const node = unwrapTsExpr(expr);
  if (!node) return true;
  if (
    node.type === 'NullLiteral' ||
    node.type === 'BooleanLiteral' ||
    node.type === 'NumericLiteral' ||
    node.type === 'StringLiteral'
  ) {
    return true;
  }
  if (node.type === 'Identifier' && node.name === 'undefined') return true;
  if (node.type === 'TemplateLiteral') return node.expressions.length === 0;
  if (
    node.type === 'UnaryExpression' &&
    (node.operator === 'void' || node.operator === '-' || node.operator === '+' || node.operator === '!')
  ) {
    return isPureConstantExpr(node.argument);
  }
  if (node.type === 'ArrayExpression') {
    return node.elements.every((el) => el && el.type !== 'SpreadElement' && isPureConstantExpr(el));
  }
  if (node.type === 'ObjectExpression') {
    return node.properties.every(
      (prop) => prop.type === 'ObjectProperty' && !prop.computed && isPureConstantExpr(prop.value),
    );
  }
  return false;
}

function hasDiagnosticObjectProp(objExpr) {
  if (!objExpr || objExpr.type !== 'ObjectExpression') return false;
  for (const prop of objExpr.properties) {
    if (prop.type !== 'ObjectProperty' || prop.computed) continue;
    const keyName =
      prop.key?.type === 'Identifier' ? prop.key.name : prop.key?.type === 'StringLiteral' ? prop.key.value : null;
    if (keyName !== 'error' && keyName !== 'message' && keyName !== 'reason') continue;
    const val = unwrapTsExpr(prop.value);
    if (val?.type === 'StringLiteral' && val.value.trim().length > 0) return true;
    if (val?.type === 'TemplateLiteral') {
      const staticText = val.quasis.map((q) => q.value?.cooked ?? q.value?.raw ?? '').join('');
      if (staticText.trim().length > 0 || val.expressions.length > 0) return true;
    }
  }
  return false;
}

function isSilentReturnExpr(expr) {
  const node = unwrapTsExpr(expr);
  if (!node) return true;
  if (isTrivialLiteralExpr(node)) return true;
  if (node.type === 'ArrayExpression') {
    return node.elements.every((el) => el && el.type !== 'SpreadElement' && isSilentReturnExpr(el));
  }
  if (node.type === 'ObjectExpression') {
    if (hasDiagnosticObjectProp(node)) return false;
    return node.properties.every(
      (prop) => prop.type === 'ObjectProperty' && !prop.computed && isPureConstantExpr(prop.value),
    );
  }
  return false;
}

function isSideEffectFreeCatchStmt(stmt) {
  if (stmt.type === 'EmptyStatement') return true;
  if (stmt.type === 'ExpressionStatement') {
    const expr = unwrapTsExpr(stmt.expression);
    if (!expr) return true;
    if (expr.type === 'Identifier') return true;
    if (expr.type === 'UnaryExpression' && expr.operator === 'void') {
      return isPureConstantExpr(expr.argument) || expr.argument?.type === 'Identifier';
    }
    return isTrivialLiteralExpr(expr);
  }
  if (stmt.type === 'VariableDeclaration') {
    return stmt.declarations.every(
      (decl) => decl.id?.type === 'Identifier' && (!decl.init || isPureConstantExpr(decl.init)),
    );
  }
  return false;
}

function nodeReferencesIdentifier(node, name) {
  if (!node || typeof node !== 'object') return false;
  if (node.type === 'Identifier') return node.name === name;
  if (node.type === 'VariableDeclarator') return nodeReferencesIdentifier(node.init, name);
  if (node.type === 'MemberExpression' || node.type === 'OptionalMemberExpression') {
    if (nodeReferencesIdentifier(node.object, name)) return true;
    return node.computed ? nodeReferencesIdentifier(node.property, name) : false;
  }
  if (node.type === 'ObjectProperty') {
    if (node.computed && nodeReferencesIdentifier(node.key, name)) return true;
    return nodeReferencesIdentifier(node.value, name);
  }
  for (const [key, val] of Object.entries(node)) {
    if (
      key === 'type' ||
      key === 'loc' ||
      key === 'start' ||
      key === 'end' ||
      key === 'extra' ||
      key === 'leadingComments' ||
      key === 'trailingComments' ||
      key === 'innerComments'
    ) {
      continue;
    }
    if (Array.isArray(val)) {
      if (val.some((item) => nodeReferencesIdentifier(item, name))) return true;
    } else if (val && typeof val === 'object' && nodeReferencesIdentifier(val, name)) {
      return true;
    }
  }
  return false;
}

function isSilentCatchBody(stmts, paramName = null) {
  const baseEffective = stmts.filter((stmt) => !isSideEffectFreeCatchStmt(stmt));
  const effective = paramName
    ? baseEffective.filter((stmt, idx) => {
        if (!isUnusedAliasCatchStmt(stmt, paramName)) return true;
        const aliasName = stmt.declarations[0].id.name;
        return baseEffective.slice(idx + 1).some((later) => nodeReferencesIdentifier(later, aliasName));
      })
    : baseEffective;
  if (effective.length === 0) return true;
  return effective.length === 1 && effective[0].type === 'ReturnStatement' && isSilentReturnExpr(effective[0].argument);
}

function getDynamicImportArg(node) {
  if (node.type === 'ImportExpression') return { matched: true, arg: node.source };
  if (node.type === 'CallExpression' && node.callee?.type === 'Import') {
    return { matched: true, arg: node.arguments?.[0] };
  }
  return { matched: false, arg: null };
}

function isDisallowedDynamicImport(node, relFile) {
  const { matched, arg } = getDynamicImportArg(node);
  if (!matched) return false;
  if (arg?.type === 'StringLiteral') return false;
  return !DYNAMIC_IMPORT_ALLOWLIST.has(relFile);
}

function isDynamicExpectedErrorLoad(node) {
  const { matched, arg } = getDynamicImportArg(node);
  if (matched) return arg?.type === 'StringLiteral' && arg.value.includes('expected-error');
  if (node.type === 'CallExpression' && node.callee?.type === 'Identifier' && node.callee.name === 'require') {
    const reqArg = node.arguments?.[0];
    return reqArg?.type === 'StringLiteral' && reqArg.value.includes('expected-error');
  }
  return false;
}

function countSloc(raw, allComments) {
  const lines = raw.split(/\r?\n/);
  const commentRangesByLine = new Map();
  for (const c of allComments) {
    const loc = c.loc;
    if (!loc) continue;
    const startLine = loc.start.line;
    const endLine = loc.end.line;
    for (let line = startLine; line <= endLine; line += 1) {
      const startCol = line === startLine ? loc.start.column : 0;
      const endCol = line === endLine ? loc.end.column : (lines[line - 1]?.length ?? 0);
      let list = commentRangesByLine.get(line);
      if (!list) {
        list = [];
        commentRangesByLine.set(line, list);
      }
      list.push([startCol, endCol]);
    }
  }
  let sloc = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const lineText = lines[i];
    if (!/\S/.test(lineText)) continue;
    const ranges = commentRangesByLine.get(i + 1);
    if (!ranges) {
      sloc += 1;
      continue;
    }
    let hasCode = false;
    for (let col = 0; col < lineText.length; col += 1) {
      const ch = lineText[col];
      if (ch === ' ' || ch === '\t' || ch === '\v' || ch === '\f' || ch === '\u00a0') continue;
      let inComment = false;
      for (const [s, e] of ranges) {
        if (col >= s && col < e) {
          inComment = true;
          break;
        }
      }
      if (!inComment) {
        hasCode = true;
        break;
      }
    }
    if (hasCode) sloc += 1;
  }
  return sloc;
}

function isNoopSingleStmt(stmt, paramName) {
  if (stmt.type === 'ReturnStatement' && isTrivialLiteralExpr(stmt.argument)) return true;
  if (stmt.type === 'ExpressionStatement' && isNoopCatchParamExpr(stmt.expression, paramName)) return true;
  if (isUnusedAliasCatchStmt(stmt, paramName)) return true;
  return false;
}

function isNoopOnUnexpectedValue(node, isNoopInScope) {
  if (!node) return false;
  if (node.type === 'Identifier' && isNoopInScope(node.name)) return true;
  if (node.type === 'ObjectMethod') {
    const stmts = node.body?.body ?? [];
    if (stmts.length === 0) return true;
    const paramName = node.params?.[0]?.type === 'Identifier' ? node.params[0].name : null;
    return stmts.length === 1 && isNoopSingleStmt(stmts[0], paramName);
  }
  if (!FN_NODE_TYPES.has(node.type)) return false;
  if (isNoopFunctionNode(node)) return true;
  if (node.body?.type === 'BlockStatement' && node.body.body.length === 1) {
    const paramName = node.params?.[0]?.type === 'Identifier' ? node.params[0].name : null;
    return isNoopSingleStmt(node.body.body[0], paramName);
  }
  return false;
}

function analyzeFile(relFile, rootDir) {
  const absPath = path.join(rootDir, relFile);
  const raw = readFileSync(absPath, 'utf8');
  const lineCount = raw.split(/\r?\n/).length;

  let ast;
  try {
    ast = parse(raw, {
      sourceType: 'module',
      plugins: ['typescript', 'jsx'],
      allowReturnOutsideFunction: true,
    });
  } catch (err) {
    return {
      relFile,
      lineCount,
      parseError: err instanceof Error ? err.message : String(err),
      highComplexity: [],
      silentCatches: 0,
      expectedReasons: {},
      escapes: { asAny: 0, colonAny: 0, tsIgnore: 0, tsExpectError: 0, asNever: 0, lintDisable: 0 },
      antiCheat: [],
    };
  }

  const allComments = ast.comments ?? [];
  const slocCount = countSloc(raw, allComments);
  const antiCheat = [];
  const expectedReasons = {};
  let silentCatches = 0;
  const highComplexity = [];
  const fnNameCounts = new Map();
  const rootNoops = new Set();
  collectNoopsFromStatements(ast.program.body, rootNoops);
  const noopScopeStack = [rootNoops];
  const { localNames: localIgnoreNames, localNamespaces: localIgnoreNamespaces } = inspectExpectedErrorImports(
    ast,
    relFile,
    rootDir,
    antiCheat,
  );
  const escapes = {
    asAny: 0,
    colonAny: 0,
    tsIgnore: 0,
    tsExpectError: 0,
    asNever: 0,
    lintDisable: 0,
    anyKeywordSeen: new Set(),
  };

  for (const c of allComments) {
    const text = c.value;
    if (TS_IGNORE_RE.test(text)) escapes.tsIgnore += (text.match(TS_IGNORE_RE) ?? []).length;
    TS_IGNORE_RE.lastIndex = 0;
    if (TS_EXPECT_ERROR_RE.test(text)) escapes.tsExpectError += (text.match(TS_EXPECT_ERROR_RE) ?? []).length;
    TS_EXPECT_ERROR_RE.lastIndex = 0;
    if (LINT_DISABLE_RE.test(text)) escapes.lintDisable += (text.match(LINT_DISABLE_RE) ?? []).length;
    LINT_DISABLE_RE.lastIndex = 0;
  }

  function isNoopInScope(name) {
    for (let i = noopScopeStack.length - 1; i >= 0; i -= 1) {
      if (noopScopeStack[i].has(name)) return true;
    }
    return false;
  }

  const recordedIgnoreCalls = new WeakSet();

  function recordIgnoreCalls(calls, fallbackLine) {
    for (const call of calls) {
      if (recordedIgnoreCalls.has(call)) continue;
      recordedIgnoreCalls.add(call);
      const callLine = call.loc?.start?.line ?? fallbackLine;
      const reasonArg = call.arguments[1];
      if (!reasonArg || reasonArg.type !== 'StringLiteral' || !EXPECTED_CLEANUP_REASONS.has(reasonArg.value)) {
        antiCheat.push(`[anti-cheat:invalid-reason] ${relFile}:${callLine} 未知或非字面量 reason`);
      } else {
        expectedReasons[reasonArg.value] = (expectedReasons[reasonArg.value] ?? 0) + 1;
      }
      const optionsArg = call.arguments[2];
      if (optionsArg && optionsArg.type === 'ObjectExpression') {
        for (const prop of optionsArg.properties) {
          if (prop.computed) continue;
          const keyName =
            prop.key?.type === 'Identifier'
              ? prop.key.name
              : prop.key?.type === 'StringLiteral'
                ? prop.key.value
                : null;
          if (keyName !== 'onUnexpected') continue;
          const targetNode = prop.type === 'ObjectMethod' ? prop : prop.value;
          if (isNoopOnUnexpectedValue(targetNode, isNoopInScope)) {
            antiCheat.push(
              `[anti-cheat:noop-on-unexpected] ${relFile}:${callLine} 禁止向 onUnexpected 传入空函数或伪回调`,
            );
          }
        }
      }
    }
  }

  function inspectCatchClause(node) {
    const line = node.loc?.start?.line ?? 1;
    const body = node.body.body;
    const paramName = node.param?.type === 'Identifier' ? node.param.name : null;

    const ignoreCalls = [];
    findIgnoreCalls(node.body, localIgnoreNames, localIgnoreNamespaces, ignoreCalls);
    recordIgnoreCalls(ignoreCalls, line);
    if (ignoreCalls.length > 0) return;

    if (body.length === 0) {
      if (hasIgnoreComment(node.body, raw, allComments)) {
        antiCheat.push(`[anti-cheat:ignore-comment] ${relFile}:${line} 空 catch 禁止仅靠注释豁免`);
        return;
      }
      silentCatches += 1;
      return;
    }

    if (body.length === 1) {
      const stmt = body[0];
      if (stmt.type === 'ExpressionStatement') {
        const cheat = isNoopCatchParamExpr(stmt.expression, paramName);
        if (cheat) {
          antiCheat.push(`[anti-cheat:${cheat}] ${relFile}:${line} 禁止伪处理 catch 参数`);
          return;
        }
      }
      if (isUnusedAliasCatchStmt(stmt, paramName)) {
        antiCheat.push(`[anti-cheat:alias-catch-param] ${relFile}:${line} 禁止 const _ = e 伪消费 catch 参数`);
        return;
      }
      if (isSilentCatchBody(body, paramName)) {
        if (hasIgnoreComment(node.body, raw, allComments)) {
          antiCheat.push(`[anti-cheat:ignore-comment] ${relFile}:${line} 吞错返回字面量禁止仅靠注释豁免`);
          return;
        }
        silentCatches += 1;
      }
      return;
    }

    if (isSilentCatchBody(body, paramName)) {
      if (hasIgnoreComment(node.body, raw, allComments)) {
        antiCheat.push(`[anti-cheat:ignore-comment] ${relFile}:${line} 静默吞错禁止仅靠注释豁免`);
        return;
      }
      silentCatches += 1;
    }
  }

  function inspectRejectionHandler(handler, line, label) {
    if (!handler) return;
    if (handler.type === 'Identifier' && isNoopInScope(handler.name)) {
      antiCheat.push(`[anti-cheat:local-noop-catch] ${relFile}:${line} 禁止向 ${label} 传入自造空函数 ${handler.name}`);
      return;
    }
    if (!FN_NODE_TYPES.has(handler.type)) return;

    const ignoreCalls = [];
    findIgnoreCalls(handler.body, localIgnoreNames, localIgnoreNamespaces, ignoreCalls);
    recordIgnoreCalls(ignoreCalls, line);
    if (ignoreCalls.length > 0) return;

    if (handler.body.type === 'BlockStatement') {
      const stmts = handler.body.body;
      const paramName = handler.params?.[0]?.type === 'Identifier' ? handler.params[0].name : null;
      if (stmts.length === 0) {
        if (hasIgnoreComment(handler.body, raw, allComments)) {
          antiCheat.push(`[anti-cheat:ignore-comment] ${relFile}:${line} 空 ${label} 禁止仅靠注释豁免`);
          return;
        }
        silentCatches += 1;
      } else if (stmts.length === 1 && stmts[0].type === 'ExpressionStatement') {
        const cheat = isNoopCatchParamExpr(stmts[0].expression, paramName);
        if (cheat) antiCheat.push(`[anti-cheat:${cheat}] ${relFile}:${line} 禁止在 ${label} 伪处理异常参数`);
      } else if (stmts.length === 1 && isUnusedAliasCatchStmt(stmts[0], paramName)) {
        antiCheat.push(`[anti-cheat:alias-catch-param] ${relFile}:${line} 禁止在 ${label} 伪消费异常参数`);
      } else if (isSilentCatchBody(stmts)) {
        silentCatches += 1;
      }
    } else if (isSilentReturnExpr(handler.body)) {
      silentCatches += 1;
    }
  }

  function inspectPromiseCall(node) {
    if (node.type !== 'CallExpression') return;
    if (node.callee?.type !== 'MemberExpression' || node.callee.computed) return;
    const prop = node.callee.property;
    if (prop?.type !== 'Identifier') return;
    const line = node.loc?.start?.line ?? 1;
    if (prop.name === 'catch' && node.arguments.length >= 1) {
      inspectRejectionHandler(node.arguments[0], line, '.catch()');
    } else if (prop.name === 'then' && node.arguments.length >= 2) {
      inspectRejectionHandler(node.arguments[1], line, '.then(_, errFn)');
    }
  }

  function walk(node, parentNode, parentKey, enclosingName) {
    scanAstEscapes(node, escapes);
    if (isDynamicExpectedErrorLoad(node)) {
      antiCheat.push(
        `[anti-cheat:dynamic-expected-error] ${relFile}:${node.loc?.start?.line ?? 1} 禁止动态加载 expected-error`,
      );
    } else if (isDisallowedDynamicImport(node, relFile)) {
      antiCheat.push(`[anti-cheat:dynamic-import] ${relFile}:${node.loc?.start?.line ?? 1} 禁止非常量动态 import()`);
    }

    let nextEnclosing = enclosingName;
    let pushedScope = false;
    if (node.type === 'BlockStatement' && Array.isArray(node.body)) {
      const scope = new Set();
      collectNoopsFromStatements(node.body, scope);
      noopScopeStack.push(scope);
      pushedScope = true;
    }

    if (FN_NODE_TYPES.has(node.type)) {
      const baseName = deriveFnName(node, parentNode, parentKey, enclosingName);
      nextEnclosing = baseName;
      const cc = computeFunctionCC(node);
      if (cc > MAX_COMPLEXITY) {
        const seen = (fnNameCounts.get(baseName) ?? 0) + 1;
        fnNameCounts.set(baseName, seen);
        const key = seen === 1 ? `${relFile}::${baseName}` : `${relFile}::${baseName}#${seen}`;
        highComplexity.push({ key, cc, line: node.loc?.start?.line ?? 1 });
      }
    } else if (node.type === 'CatchClause') {
      inspectCatchClause(node);
    } else if (node.type === 'CallExpression') {
      if (isIgnoreCallee(node.callee, localIgnoreNames, localIgnoreNamespaces)) {
        recordIgnoreCalls([node], node.loc?.start?.line ?? 1);
      }
      inspectPromiseCall(node);
    }

    for (const [key, val] of Object.entries(node)) {
      if (
        key === 'loc' ||
        key === 'start' ||
        key === 'end' ||
        key === 'leadingComments' ||
        key === 'trailingComments' ||
        key === 'innerComments'
      )
        continue;
      if (Array.isArray(val)) {
        for (const item of val) {
          if (isAstNode(item)) walk(item, node, key, nextEnclosing);
        }
      } else if (isAstNode(val)) {
        walk(val, node, key, nextEnclosing);
      }
    }

    if (pushedScope) noopScopeStack.pop();
  }

  walk(ast.program, null, '', '');

  return {
    relFile,
    lineCount: slocCount,
    parseError: null,
    highComplexity,
    silentCatches,
    expectedReasons,
    escapes: {
      asAny: escapes.asAny,
      colonAny: escapes.colonAny,
      tsIgnore: escapes.tsIgnore,
      tsExpectError: escapes.tsExpectError,
      asNever: escapes.asNever,
      lintDisable: escapes.lintDisable,
    },
    antiCheat,
  };
}

function measureTypeAwareRatchet(rootDir) {
  const oxlintBin = path.join(rootDir, 'node_modules', '.bin', process.platform === 'win32' ? 'oxlint.cmd' : 'oxlint');
  const tsconfigPath = path.join(rootDir, 'tsconfig.check.json');
  if (!existsSync(oxlintBin) || !existsSync(tsconfigPath)) {
    throw new Error('缺少 oxlint 或 tsconfig.check.json，无法执行 type-aware 棘轮统计');
  }
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'warren-oxlint-ratchet-'));
  const cfgPath = path.join(tmpDir, 'oxlint-ratchet.json');
  const rules = {};
  for (const r of TYPE_AWARE_RATCHET_RULES) rules[r] = 'warn';
  writeFileSync(
    cfgPath,
    JSON.stringify({
      ignorePatterns: [
        'node_modules/**',
        '.vite/**',
        'out/**',
        'fixtures/**',
        'src/renderer/components/ui-reference/**',
      ],
      plugins: ['typescript'],
      categories: {
        correctness: 'off',
        suspicious: 'off',
        pedantic: 'off',
        perf: 'off',
        style: 'off',
        restriction: 'off',
        nursery: 'off',
      },
      rules,
    }),
    'utf8',
  );
  let rawJson = '';
  try {
    try {
      rawJson = execFileSync(
        oxlintBin,
        [
          '--config',
          cfgPath,
          '--type-aware',
          `--tsconfig=${tsconfigPath}`,
          '--format=json',
          'src',
          'tests',
          'packages',
        ],
        { cwd: rootDir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] },
      );
    } catch (err) {
      rawJson = err && typeof err === 'object' && 'stdout' in err ? String(err.stdout ?? '') : '';
      if (!rawJson.trim()) throw err;
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
  const parsed = JSON.parse(rawJson);
  const counts = {};
  for (const r of TYPE_AWARE_RATCHET_RULES) counts[r] = 0;
  for (const diag of parsed.diagnostics ?? []) {
    const rawCode = String(diag.code ?? '');
    const normalized = rawCode.replace(/^([a-z0-9_-]+)\(([a-z0-9_-]+)\)$/i, '$1/$2');
    if (Object.hasOwn(counts, normalized)) {
      counts[normalized] += 1;
    }
  }
  return counts;
}

function sumValues(map) {
  let total = 0;
  for (const v of Object.values(map ?? {})) total += Number(v);
  return total;
}

function collectMetrics(rootDir, skipTypeAware) {
  const excludeRegexes = EXCLUDE_PATTERNS.map((p) => new RegExp(p));
  const files = [];
  for (const dir of SCAN_DIRS) {
    walkFiles(rootDir, dir, excludeRegexes, files);
  }
  files.sort();

  const generatedErrors = [];
  for (const [genRel, expectedSig] of Object.entries(GENERATED_FILES)) {
    const genAbs = path.join(rootDir, genRel);
    if (!existsSync(genAbs)) {
      if (!skipTypeAware) generatedErrors.push(`[generated-missing] 缺少生成产物: ${genRel}`);
      continue;
    }
    const head = readFileSync(genAbs, 'utf8').slice(0, 600);
    if (!head.includes(expectedSig)) {
      generatedErrors.push(`[generated-signature] 生成产物头部签名不匹配: ${genRel}`);
    }
  }

  const largeFiles = {};
  const highComplexityFns = {};
  const silentCatches = {};
  const expectedCleanupByReason = {};
  const tsExpectErrorFiles = [];
  const antiCheat = [];
  const parseErrors = [];
  const escapes = { asAny: 0, colonAny: 0, tsIgnore: 0, tsExpectError: 0, asNever: 0, lintDisable: 0 };

  for (const relFile of files) {
    const res = analyzeFile(relFile, rootDir);
    if (res.parseError) {
      parseErrors.push(`[parse-error] ${relFile}: ${res.parseError}`);
      continue;
    }
    if (res.lineCount > MAX_FILE_LINES) largeFiles[relFile] = res.lineCount;
    for (const fn of res.highComplexity) highComplexityFns[fn.key] = fn.cc;
    if (res.silentCatches > 0) silentCatches[relFile] = res.silentCatches;
    for (const [reason, count] of Object.entries(res.expectedReasons)) {
      expectedCleanupByReason[reason] = (expectedCleanupByReason[reason] ?? 0) + count;
    }
    if (res.escapes.tsExpectError > 0) tsExpectErrorFiles.push(relFile);
    for (const key of Object.keys(escapes)) escapes[key] += res.escapes[key];
    antiCheat.push(...res.antiCheat);
  }

  const typeAwareRatchet = skipTypeAware ? null : measureTypeAwareRatchet(rootDir);

  return {
    scannedFiles: files.length,
    largeFiles: sortObject(largeFiles),
    highComplexityFns: sortObject(highComplexityFns),
    silentCatches: sortObject(silentCatches),
    expectedCleanupByReason: sortObject(expectedCleanupByReason),
    totalErrorIgnores: sumValues(silentCatches) + sumValues(expectedCleanupByReason),
    escapes,
    tsExpectErrorFiles: tsExpectErrorFiles.sort(),
    typeAwareRatchet: typeAwareRatchet ? sortObject(typeAwareRatchet) : null,
    generatedErrors,
    antiCheat,
    parseErrors,
  };
}

function sortObject(obj) {
  const out = {};
  for (const key of Object.keys(obj).sort()) out[key] = obj[key];
  return out;
}

function buildBaseline(metrics) {
  const largeFiles = {};
  for (const [file, lines] of Object.entries(metrics.largeFiles)) {
    largeFiles[file] = V21_OVERLAP_FILES.has(file) ? lines + V21_LINE_BUFFER : lines;
  }
  const highComplexityFns = {};
  for (const [key, cc] of Object.entries(metrics.highComplexityFns)) {
    const file = key.split('::')[0];
    highComplexityFns[key] = V21_OVERLAP_FILES.has(file) ? cc + V21_CC_BUFFER : cc;
  }
  return {
    version: 1,
    maxFileLines: MAX_FILE_LINES,
    maxComplexity: MAX_COMPLEXITY,
    maxTotalErrorIgnores: metrics.totalErrorIgnores + ERROR_IGNORE_BUDGET_BUFFER,
    largeFiles: sortObject(largeFiles),
    highComplexityFns: sortObject(highComplexityFns),
    silentCatches: sortObject(metrics.silentCatches),
    expectedCleanupByReason: sortObject(metrics.expectedCleanupByReason),
    escapes: {
      asAny: 0,
      colonAny: metrics.escapes.colonAny,
      tsIgnore: 0,
      tsExpectError: metrics.escapes.tsExpectError,
      asNever: metrics.escapes.asNever,
      lintDisable: metrics.escapes.lintDisable,
    },
    tsExpectErrorAllowlist: TS_EXPECT_ERROR_ALLOWLIST,
    typeAwareRatchet: metrics.typeAwareRatchet ?? {},
  };
}

function checkAgainstBaseline(metrics, baseline) {
  const errors = [...metrics.generatedErrors, ...metrics.parseErrors, ...metrics.antiCheat];

  for (const [file, lines] of Object.entries(metrics.largeFiles)) {
    const cap = baseline.largeFiles?.[file];
    if (cap === undefined) errors.push(`[large-file] 新增 >${MAX_FILE_LINES}L 文件: ${file} (${lines}L)`);
    else if (lines > cap) errors.push(`[large-file] ${file} 行数超过冻结上限: ${lines} > ${cap}`);
  }

  for (const [key, cc] of Object.entries(metrics.highComplexityFns)) {
    const cap = baseline.highComplexityFns?.[key];
    if (cap === undefined) errors.push(`[high-cc] 新增 CC>${MAX_COMPLEXITY} 函数: ${key} (CC=${cc})`);
    else if (cc > cap) errors.push(`[high-cc] ${key} 圈复杂度超过冻结上限: ${cc} > ${cap}`);
  }

  for (const [file, count] of Object.entries(metrics.silentCatches)) {
    const cap = baseline.silentCatches?.[file] ?? 0;
    if (count > cap) errors.push(`[silent-catch] ${file} 静默吞错新增: ${count} > ${cap}`);
  }

  if (typeof baseline.maxTotalErrorIgnores === 'number' && metrics.totalErrorIgnores > baseline.maxTotalErrorIgnores) {
    errors.push(
      `[error-ignore-budget] 总错误忽略数超出守恒预算: ${metrics.totalErrorIgnores} > ${baseline.maxTotalErrorIgnores}`,
    );
  }

  for (const [k, v] of Object.entries(metrics.escapes)) {
    const cap = baseline.escapes?.[k] ?? 0;
    if (v > cap) errors.push(`[escape] ${k} 超出棘轮上限: ${v} > ${cap}`);
  }

  const allow = new Set(baseline.tsExpectErrorAllowlist ?? []);
  for (const f of metrics.tsExpectErrorFiles) {
    if (!allow.has(f)) errors.push(`[ts-expect-error] 非白名单文件使用 @ts-expect-error: ${f}`);
  }

  if (metrics.typeAwareRatchet && baseline.typeAwareRatchet) {
    for (const [rule, count] of Object.entries(metrics.typeAwareRatchet)) {
      const cap = baseline.typeAwareRatchet[rule] ?? 0;
      if (count > cap) errors.push(`[type-aware-ratchet] ${rule} 命中净增: ${count} > ${cap}`);
    }
  }

  return errors;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.writeBaseline) {
    const metrics = collectMetrics(opts.root, opts.skipTypeAware);
    if (metrics.parseErrors.length || metrics.antiCheat.length || metrics.generatedErrors.length) {
      for (const e of [...metrics.generatedErrors, ...metrics.parseErrors, ...metrics.antiCheat]) console.error(e);
      process.exit(1);
    }
    const baseline = buildBaseline(metrics);
    writeFileSync(opts.baseline, JSON.stringify(baseline, null, 2) + '\n', 'utf8');
    console.log(
      `已写入基线: scannedFiles=${metrics.scannedFiles}, largeFiles=${Object.keys(baseline.largeFiles).length}, highComplexityFns=${Object.keys(baseline.highComplexityFns).length}, silentCatches=${sumValues(baseline.silentCatches)}, maxTotalErrorIgnores=${baseline.maxTotalErrorIgnores}`,
    );
    return;
  }

  if (opts.verifyRatchet) {
    const res = verifyRatchet({
      rootDir: opts.root,
      baselinePath: opts.baseline,
      baseRefInput: opts.baseRef,
      collectMetrics,
      checkAgainstBaseline,
      skipTypeAware: opts.skipTypeAware,
    });
    if (res.errors.length > 0) {
      console.error(
        `code-health --verify-ratchet (${res.mode}, base=${res.baseRef}) 失败（${res.errors.length} 项）：`,
      );
      for (const e of res.errors) console.error(`  - ${e}`);
      process.exit(1);
    }
    console.log(`code-health --verify-ratchet (${res.mode}, base=${res.baseRef}) 通过。`);
    return;
  }

  const metrics = collectMetrics(opts.root, opts.skipTypeAware);
  const baseline = JSON.parse(readFileSync(opts.baseline, 'utf8'));
  const errors = checkAgainstBaseline(metrics, baseline);
  if (errors.length > 0) {
    console.error(`code-health 检查失败（${errors.length} 项）：`);
    for (const e of errors) console.error(`  - ${e}`);
    process.exit(1);
  }
  console.log(
    `code-health 通过: files=${metrics.scannedFiles}, largeFiles=${Object.keys(metrics.largeFiles).length}, highCC=${Object.keys(metrics.highComplexityFns).length}, silentCatches=${sumValues(metrics.silentCatches)}, totalErrorIgnores=${metrics.totalErrorIgnores}/${baseline.maxTotalErrorIgnores}, asAny=${metrics.escapes.asAny}, tsIgnore=${metrics.escapes.tsIgnore}, tsExpectError=${metrics.escapes.tsExpectError}, asNever=${metrics.escapes.asNever}, lintDisable=${metrics.escapes.lintDisable}`,
  );
}

main();
