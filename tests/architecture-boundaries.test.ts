import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { extractUrlMeta } from '../plugins/account-manager/src/domain-policy.js';
import { scoreAccountForTarget } from '../plugins/account-manager/src/matching.js';
import {
  reclaimDecision,
  type ProtectionReason,
  type ReclaimFacts,
  type ReclaimTrigger,
} from '../src/main/domain/reclaim-policy.ts';
import { PreviewCaptureQueue } from '../src/main/env/preview-capture-queue.ts';
import type { PageKey } from '../src/shared/types.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const SRC_DIR = path.join(ROOT, 'src');
const RENDERER_DIR = path.join(SRC_DIR, 'renderer');
const RENDERER_FEATURES_DIR = path.join(RENDERER_DIR, 'features');
const UI_REFERENCE_DIR = path.join(RENDERER_DIR, 'components', 'ui-reference');
const MAIN_DIR = path.join(SRC_DIR, 'main');
const MAIN_DOMAIN_DIR = path.join(MAIN_DIR, 'domain');
const MAIN_ENV_DIR = path.join(MAIN_DIR, 'env');
const PRELOAD_DIR = path.join(SRC_DIR, 'preload');
const ACCOUNT_PLUGIN_DIR = path.join(ROOT, 'plugins', 'account-manager');
const ACCOUNT_SRC_DIR = path.join(ACCOUNT_PLUGIN_DIR, 'src');

type ImportKind = 'import' | 'export-from' | 'dynamic-import' | 'require';

interface ParsedImportEdge {
  readonly kind: ImportKind;
  readonly specifier: string;
  readonly isTypeOnly: boolean;
  readonly line: number;
}

interface Token {
  readonly value: string;
  readonly kind: 'ident' | 'string' | 'punct';
  readonly start: number;
  readonly line: number;
  readonly stringValue?: string;
}

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return',
  'throw',
  'case',
  'in',
  'of',
  'typeof',
  'void',
  'delete',
  'new',
  'await',
  'yield',
]);

const REGEX_PRECEDING_PUNCT = new Set('([,;:={?!&|+-*%^~'.split(''));

function isIdentStart(ch: string): boolean {
  return /[A-Za-z_$]/.test(ch);
}

function isIdentPart(ch: string): boolean {
  return /[A-Za-z0-9_$]/.test(ch);
}

/** 词法扫描 JS/TS/TSX：跳过注释、正则字面量与嵌套模板文本，产出供依赖图分析使用的 token 流。 */
function tokenizeCode(
  source: string,
  isTsx = false,
): { tokens: Token[]; codeWithoutComments: string; codeWithoutCommentsOrStrings: string } {
  const tokens: Token[] = [];
  let codeWithoutComments = '';
  let codeWithoutCommentsOrStrings = '';
  let i = 0;
  let line = 1;
  let canStartRegex = true;
  let prevNonWs = '';
  const len = source.length;

  const appendText = (chunk: string, keepInStripped: boolean): void => {
    codeWithoutComments += chunk;
    if (keepInStripped) {
      codeWithoutCommentsOrStrings += chunk;
    } else {
      codeWithoutCommentsOrStrings += chunk.replace(/[^\n]/g, ' ');
    }
    for (let k = 0; k < chunk.length; k += 1) {
      if (chunk[k] === '\n') line += 1;
    }
  };

  const skipComment = (chunk: string): void => {
    const spaces = chunk.replace(/[^\n]/g, ' ');
    codeWithoutComments += spaces;
    codeWithoutCommentsOrStrings += spaces;
    for (let k = 0; k < chunk.length; k += 1) {
      if (chunk[k] === '\n') line += 1;
    }
  };

  const readStringLiteral = (quote: "'" | '"'): { raw: string; inner: string } => {
    const start = i;
    i += 1;
    let inner = '';
    while (i < len) {
      const ch = source[i]!;
      if (ch === '\\') {
        inner += source.slice(i, i + 2);
        i += 2;
        continue;
      }
      if (ch === quote) {
        i += 1;
        return { raw: source.slice(start, i), inner };
      }
      inner += ch;
      i += 1;
    }
    return { raw: source.slice(start, i), inner };
  };

  const readTemplateLiteral = (): { raw: string; isStatic: boolean; inner: string } => {
    const start = i;
    let isStatic = true;
    let inner = '';
    i += 1;
    while (i < len) {
      const ch = source[i]!;
      if (ch === '\\') {
        inner += source.slice(i, i + 2);
        i += 2;
        continue;
      }
      if (ch === '$' && source[i + 1] === '{') {
        isStatic = false;
        inner += '${';
        i += 2;
        let depth = 1;
        while (i < len && depth > 0) {
          const cur = source[i]!;
          const next = source[i + 1];
          if (cur === '/' && next === '/') {
            while (i < len && source[i] !== '\n') i += 1;
            continue;
          }
          if (cur === '/' && next === '*') {
            i += 2;
            while (i < len && !(source[i] === '*' && source[i + 1] === '/')) i += 1;
            i += 2;
            continue;
          }
          if (cur === "'" || cur === '"') {
            const q = cur;
            i += 1;
            while (i < len) {
              if (source[i] === '\\') {
                i += 2;
                continue;
              }
              if (source[i] === q) {
                i += 1;
                break;
              }
              i += 1;
            }
            continue;
          }
          if (cur === '`') {
            const nested = readTemplateLiteral();
            inner += nested.raw;
            continue;
          }
          if (cur === '{') depth += 1;
          else if (cur === '}') depth -= 1;
          i += 1;
        }
        continue;
      }
      if (ch === '`') {
        i += 1;
        return { raw: source.slice(start, i), isStatic, inner };
      }
      inner += ch;
      i += 1;
    }
    return { raw: source.slice(start, i), isStatic, inner };
  };

  while (i < len) {
    const ch = source[i]!;
    const next = source[i + 1];

    if (ch === '/' && next === '/') {
      const start = i;
      i += 2;
      while (i < len && source[i] !== '\n') i += 1;
      skipComment(source.slice(start, i));
      continue;
    }
    if (ch === '/' && next === '*') {
      const start = i;
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) i += 1;
      i = Math.min(len, i + 2);
      skipComment(source.slice(start, i));
      continue;
    }
    if (ch === '/' && canStartRegex && (!isTsx || prevNonWs !== '<')) {
      const start = i;
      i += 1;
      let inCharClass = false;
      while (i < len) {
        const cur = source[i]!;
        if (cur === '\\') {
          i += 2;
          continue;
        }
        if (cur === '[') {
          inCharClass = true;
          i += 1;
          continue;
        }
        if (cur === ']') {
          inCharClass = false;
          i += 1;
          continue;
        }
        if (cur === '/' && !inCharClass) {
          i += 1;
          while (i < len && /[a-z]/i.test(source[i]!)) i += 1;
          break;
        }
        if (cur === '\n') break;
        i += 1;
      }
      appendText(source.slice(start, i), false);
      canStartRegex = false;
      prevNonWs = '/';
      continue;
    }
    if (ch === "'" || ch === '"') {
      const start = i;
      const startLine = line;
      const lit = readStringLiteral(ch);
      tokens.push({ value: lit.raw, kind: 'string', start, line: startLine, stringValue: lit.inner });
      appendText(lit.raw, false);
      canStartRegex = false;
      prevNonWs = ch;
      continue;
    }
    if (ch === '`') {
      const start = i;
      const startLine = line;
      const lit = readTemplateLiteral();
      if (lit.isStatic) {
        tokens.push({ value: lit.raw, kind: 'string', start, line: startLine, stringValue: lit.inner });
      } else {
        // 含插值的模板内部仍可能包含动态 import()/require()，仅把插值外文本留空并递归提取表达式 token。
        const innerExprTokens = extractTemplateExpressionTokens(lit.raw, isTsx, start, startLine);
        tokens.push(...innerExprTokens);
      }
      appendText(lit.raw, false);
      canStartRegex = false;
      prevNonWs = '`';
      continue;
    }
    if (/\s/.test(ch)) {
      appendText(ch, true);
      i += 1;
      continue;
    }
    if (isIdentStart(ch)) {
      const start = i;
      const startLine = line;
      i += 1;
      while (i < len && isIdentPart(source[i]!)) i += 1;
      const word = source.slice(start, i);
      tokens.push({ value: word, kind: 'ident', start, line: startLine });
      appendText(word, true);
      canStartRegex = REGEX_PRECEDING_KEYWORDS.has(word);
      prevNonWs = word[word.length - 1] ?? '';
      continue;
    }

    tokens.push({ value: ch, kind: 'punct', start: i, line });
    appendText(ch, true);
    i += 1;
    canStartRegex = REGEX_PRECEDING_PUNCT.has(ch);
    prevNonWs = ch;
  }

  return { tokens, codeWithoutComments, codeWithoutCommentsOrStrings };
}

function extractTemplateExpressionTokens(
  rawTemplate: string,
  isTsx: boolean,
  baseOffset: number,
  baseLine: number,
): Token[] {
  const out: Token[] = [];
  let i = 1;
  let line = baseLine;
  while (i < rawTemplate.length - 1) {
    const ch = rawTemplate[i]!;
    if (ch === '\\') {
      if (rawTemplate[i + 1] === '\n') line += 1;
      i += 2;
      continue;
    }
    if (ch === '$' && rawTemplate[i + 1] === '{') {
      const exprStart = i + 2;
      let cursor = exprStart;
      let depth = 1;
      while (cursor < rawTemplate.length && depth > 0) {
        const cur = rawTemplate[cursor]!;
        if (cur === "'" || cur === '"' || cur === '`') {
          const q = cur;
          cursor += 1;
          while (cursor < rawTemplate.length) {
            if (rawTemplate[cursor] === '\\') {
              cursor += 2;
              continue;
            }
            if (rawTemplate[cursor] === q) {
              cursor += 1;
              break;
            }
            cursor += 1;
          }
          continue;
        }
        if (cur === '{') depth += 1;
        else if (cur === '}') depth -= 1;
        if (depth > 0) cursor += 1;
      }
      const expr = rawTemplate.slice(exprStart, cursor);
      const parsed = tokenizeCode(expr, isTsx);
      for (const tok of parsed.tokens) {
        out.push({ ...tok, start: baseOffset + exprStart + tok.start, line: line + tok.line - 1 });
      }
      for (let k = exprStart; k <= cursor && k < rawTemplate.length; k += 1) {
        if (rawTemplate[k] === '\n') line += 1;
      }
      i = cursor + 1;
      continue;
    }
    if (ch === '\n') line += 1;
    i += 1;
  }
  return out;
}

function isAllTypeSpecifiers(clauseTokens: readonly Token[]): boolean {
  const openIdx = clauseTokens.findIndex((t) => t.value === '{');
  if (openIdx < 0) return false;
  const beforeBrace = clauseTokens.slice(0, openIdx).filter((t) => t.value !== ',' && t.value !== ';');
  if (beforeBrace.length > 0) return false;
  const closeIdx = clauseTokens.findLastIndex((t) => t.value === '}');
  if (closeIdx <= openIdx) return false;
  const inside = clauseTokens.slice(openIdx + 1, closeIdx);
  const groups: Token[][] = [];
  let current: Token[] = [];
  for (const tok of inside) {
    if (tok.value === ',') {
      if (current.length > 0) groups.push(current);
      current = [];
    } else {
      current.push(tok);
    }
  }
  if (current.length > 0) groups.push(current);
  if (groups.length === 0) return false;
  return groups.every((group) => group[0]?.kind === 'ident' && group[0]?.value === 'type' && group.length >= 2);
}

/** 从真实源码提取全部静态/动态/re-export/require 依赖边（含 type-only 标记）。 */
function extractModuleSpecifiers(source: string, filePath = 'sample.ts'): ParsedImportEdge[] {
  const isTsx = filePath.endsWith('.tsx') || filePath.endsWith('.jsx');
  const { tokens } = tokenizeCode(source, isTsx);
  const edges: ParsedImportEdge[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    const prev = tokens[i - 1];
    const next = tokens[i + 1];

    // 动态 import('...')
    if (tok.kind === 'ident' && tok.value === 'import' && prev?.value !== '.' && next?.value === '(') {
      const arg = tokens[i + 2];
      const close = tokens[i + 3];
      if (arg?.kind === 'string' && arg.stringValue !== undefined && close?.value === ')') {
        edges.push({ kind: 'dynamic-import', specifier: arg.stringValue, isTypeOnly: false, line: tok.line });
      }
      continue;
    }

    // require('...')
    if (tok.kind === 'ident' && tok.value === 'require' && prev?.value !== '.' && next?.value === '(') {
      const arg = tokens[i + 2];
      const close = tokens[i + 3];
      if (arg?.kind === 'string' && arg.stringValue !== undefined && close?.value === ')') {
        edges.push({ kind: 'require', specifier: arg.stringValue, isTypeOnly: false, line: tok.line });
      }
      continue;
    }

    const atStmtStart =
      i === 0 ||
      prev?.value === ';' ||
      prev?.value === '{' ||
      prev?.value === '}' ||
      (prev !== undefined && prev.line < tok.line);

    // 静态 import ... from '...' 或副作用 import '...'
    if (atStmtStart && tok.kind === 'ident' && tok.value === 'import' && next !== undefined) {
      if (next.kind === 'string' && next.stringValue !== undefined) {
        edges.push({ kind: 'import', specifier: next.stringValue, isTypeOnly: false, line: tok.line });
        continue;
      }
      if (next.value === '(') continue;
      // 跳过 import.meta
      if (next.value === '.') continue;
      let cursor = i + 1;
      let isTypeKeyword = false;
      if (tokens[cursor]?.kind === 'ident' && tokens[cursor]?.value === 'type') {
        const afterType = tokens[cursor + 1];
        if (afterType && afterType.value !== ',' && afterType.value !== 'from') {
          isTypeKeyword = true;
          cursor += 1;
        }
      }
      const clauseStart = cursor;
      let braceDepth = 0;
      while (cursor < tokens.length) {
        const cur = tokens[cursor]!;
        if (cur.value === '{') braceDepth += 1;
        else if (cur.value === '}') braceDepth = Math.max(0, braceDepth - 1);
        else if (braceDepth === 0 && cur.value === ';') break;
        else if (braceDepth === 0 && cur.kind === 'ident' && cur.value === 'from') {
          const spec = tokens[cursor + 1];
          if (spec?.kind === 'string' && spec.stringValue !== undefined) {
            const clause = tokens.slice(clauseStart, cursor);
            const isTypeOnly = isTypeKeyword || isAllTypeSpecifiers(clause);
            edges.push({ kind: 'import', specifier: spec.stringValue, isTypeOnly, line: tok.line });
            i = cursor + 1;
          }
          break;
        }
        cursor += 1;
      }
      continue;
    }

    // 静态 export ... from '...'
    if (atStmtStart && tok.kind === 'ident' && tok.value === 'export' && next !== undefined) {
      let cursor = i + 1;
      let isTypeKeyword = false;
      if (tokens[cursor]?.kind === 'ident' && tokens[cursor]?.value === 'type') {
        const afterType = tokens[cursor + 1];
        if (afterType?.value === '{' || afterType?.value === '*') {
          isTypeKeyword = true;
          cursor += 1;
        }
      }
      if (tokens[cursor]?.value !== '{' && tokens[cursor]?.value !== '*') continue;
      const clauseStart = cursor;
      let braceDepth = 0;
      while (cursor < tokens.length) {
        const cur = tokens[cursor]!;
        if (cur.value === '{') braceDepth += 1;
        else if (cur.value === '}') braceDepth = Math.max(0, braceDepth - 1);
        else if (braceDepth === 0 && cur.value === ';') break;
        else if (braceDepth === 0 && cur.kind === 'ident' && cur.value === 'from') {
          const spec = tokens[cursor + 1];
          if (spec?.kind === 'string' && spec.stringValue !== undefined) {
            const clause = tokens.slice(clauseStart, cursor);
            const isTypeOnly = isTypeKeyword || isAllTypeSpecifiers(clause);
            edges.push({ kind: 'export-from', specifier: spec.stringValue, isTypeOnly, line: tok.line });
            i = cursor + 1;
          }
          break;
        }
        cursor += 1;
      }
    }
  }

  return edges;
}

function collectFiles(
  dir: string,
  predicate: (filePath: string) => boolean,
  skipDir?: (dirPath: string) => boolean,
): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (skipDir?.(full)) continue;
      out.push(...collectFiles(full, predicate, skipDir));
    } else if (predicate(full)) {
      out.push(full);
    }
  }
  return out.sort();
}

function resolveRelativeFile(fromFile: string, specifier: string): string | null {
  if (!specifier.startsWith('.')) return null;
  const base = path.resolve(path.dirname(fromFile), specifier);
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.js`,
    `${base}.mjs`,
    path.join(base, 'index.ts'),
    path.join(base, 'index.tsx'),
    path.join(base, 'index.js'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return base;
}

function collectTransitiveRuntimeImports(entryFile: string): Set<string> {
  const visited = new Set<string>();
  const queue = [entryFile];
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (visited.has(current)) continue;
    visited.add(current);
    const source = readFileSync(current, 'utf8');
    for (const edge of extractModuleSpecifiers(source, current)) {
      if (edge.isTypeOnly) continue;
      const resolved = resolveRelativeFile(current, edge.specifier);
      if (resolved && existsSync(resolved) && !visited.has(resolved)) {
        queue.push(resolved);
      }
    }
  }
  visited.delete(entryFile);
  return visited;
}

function isElectronSpec(spec: string): boolean {
  return spec === 'electron' || spec.startsWith('electron/');
}

function isReactSpec(spec: string): boolean {
  return spec === 'react' || spec.startsWith('react/') || spec === 'react-dom' || spec.startsWith('react-dom/');
}

function isSqliteSpec(spec: string): boolean {
  return spec === 'node:sqlite' || spec === 'sqlite' || spec === 'better-sqlite3';
}

function isInsideDir(target: string, parentDir: string): boolean {
  return target === parentDir || target.startsWith(parentDir + path.sep);
}

test('负控自检：词法依赖扫描器准确捕获恶意样本且不被注释/字符串/正则误导', () => {
  const malicious = `
    import electron from 'electron';
    import type { BrowserWindow } from 'electron';
    import { type Foo, bar } from 'node:sqlite';
    import { type OnlyTypeA, type OnlyTypeB } from 'react';
    export * from '../../shared/types.ts';
    export type { Pure } from '@shared/types';
    const dyn = () => import('ui-reference/button');
    const cjs = require('electron/main');
    const tpl = \`\${import('react-dom/client')}\`;
    import '../ui/layer-order.ts';
    // import 'electron';
    /* require('node:sqlite'); */
    const prose = "from 'ui-reference' require('electron')";
    const reg = /https?:\\/\\/example\\.test/;
    const member = obj.require('electron');
    const jsx = <p>Stock: ui-reference (do not import)</p>;
    const sql = 'SELECT * FROM accounts WHERE id = ?';
  `;
  const edges = extractModuleSpecifiers(malicious, 'bad.tsx');
  assert.deepEqual(
    edges.map((e) => [e.kind, e.specifier, e.isTypeOnly]),
    [
      ['import', 'electron', false],
      ['import', 'electron', true],
      ['import', 'node:sqlite', false],
      ['import', 'react', true],
      ['export-from', '../../shared/types.ts', false],
      ['export-from', '@shared/types', true],
      ['dynamic-import', 'ui-reference/button', false],
      ['require', 'electron/main', false],
      ['dynamic-import', 'react-dom/client', false],
      ['import', '../ui/layer-order.ts', false],
    ],
  );

  // 确认剥离注释后仍保留代码级检查能力，同时注释里的 SQL / caller 不会误报
  const policySample = `
    // SELECT * FROM accounts; ctx.caller;
    export const ok = true;
    /* CREATE TABLE bad (id INT); */
    const x = 'https://example.test';
    const q = 'INSERT INTO accounts VALUES (1)';
  `;
  const lexed = tokenizeCode(policySample, false);
  assert.equal(/\bSELECT\b[\s\S]{0,80}\bFROM\b/i.test(lexed.codeWithoutComments), false);
  assert.equal(/\bCREATE\s+TABLE\b/i.test(lexed.codeWithoutComments), false);
  assert.equal(/\bctx\.caller\b/.test(lexed.codeWithoutComments), false);
  assert.equal(/\bINSERT\s+INTO\b/i.test(lexed.codeWithoutComments), true);

  // 确认剥离注释与字符串后可准确检出原生视图层序调用，不被注释/文案字符串干扰
  const benignViewSample = `
    // layers.setSlot('page', view);
    /* win.contentView.addChildView(child); */
    const label = "layers.setSlot('page', view) addChildView(child)";
  `;
  const benignCalls = tokenizeCode(benignViewSample, false).codeWithoutCommentsOrStrings;
  assert.equal(/\.\s*setSlot\s*\(/.test(benignCalls), false);
  assert.equal(/\.\s*addChildView\s*\(/.test(benignCalls), false);

  const viewCallSample = `
    // layers.setSlot('page', view);
    const label = "addChildView";
    host.layers.setSlot('page', nextView);
    win.contentView.addChildView(child);
  `;
  const viewLexed = tokenizeCode(viewCallSample, false);
  const calls = viewLexed.codeWithoutCommentsOrStrings;
  assert.equal(/\.\s*setSlot\s*\(/.test(calls), true);
  assert.equal(/\.\s*addChildView\s*\(/.test(calls), true);
});

test('边界 1：纯领域层（src/main/domain 与账号插件策略/匹配/存储）零宿主、UI 与反向依赖污染', () => {
  const domainFiles = collectFiles(MAIN_DOMAIN_DIR, (f) => f.endsWith('.ts'));
  assert.ok(domainFiles.length > 0, '应扫描到 src/main/domain/*.ts');

  const violations: string[] = [];
  for (const file of domainFiles) {
    const rel = path.relative(ROOT, file);
    const source = readFileSync(file, 'utf8');
    for (const edge of extractModuleSpecifiers(source, file)) {
      const spec = edge.specifier;
      if (isElectronSpec(spec) || isSqliteSpec(spec) || isReactSpec(spec)) {
        violations.push(`${rel}:${edge.line} 禁止引用 ${spec}`);
        continue;
      }
      if (spec.startsWith('@/')) {
        violations.push(`${rel}:${edge.line} 禁止引用渲染层别名 ${spec}`);
        continue;
      }
      const resolved = resolveRelativeFile(file, spec);
      if (resolved && (isInsideDir(resolved, RENDERER_DIR) || isInsideDir(resolved, PRELOAD_DIR))) {
        violations.push(`${rel}:${edge.line} 禁止引用 renderer/preload: ${spec}`);
      }
      // 递归确保直接与传递运行时相对依赖也不夹带 electron / node:sqlite
      if (!edge.isTypeOnly && resolved && existsSync(resolved)) {
        for (const dep of [resolved, ...collectTransitiveRuntimeImports(resolved)]) {
          const depRel = path.relative(ROOT, dep);
          for (const depEdge of extractModuleSpecifiers(readFileSync(dep, 'utf8'), dep)) {
            if (!depEdge.isTypeOnly && (isElectronSpec(depEdge.specifier) || isSqliteSpec(depEdge.specifier))) {
              violations.push(`${rel} 经 ${depRel}:${depEdge.line} 传递引入运行时 ${depEdge.specifier}`);
            }
          }
        }
      }
    }
  }

  for (const pureName of ['domain-policy.js', 'matching.js']) {
    const file = path.join(ACCOUNT_SRC_DIR, pureName);
    const rel = path.relative(ROOT, file);
    const source = readFileSync(file, 'utf8');
    const lexed = tokenizeCode(source, false);
    const forbiddenSpecs = new Set(['./store.js', './app-service.js', './index.js', './projection.js']);
    for (const edge of extractModuleSpecifiers(source, file)) {
      if (
        isElectronSpec(edge.specifier) ||
        isReactSpec(edge.specifier) ||
        isSqliteSpec(edge.specifier) ||
        forbiddenSpecs.has(edge.specifier) ||
        edge.kind === 'require' ||
        edge.kind === 'dynamic-import'
      ) {
        violations.push(`${rel}:${edge.line} 禁止依赖 (${edge.kind}) ${edge.specifier}`);
      }
    }
    if (/\bCREATE\s+TABLE\b|\bSELECT\s+[^;]{0,120}\bFROM\b|\bINSERT\s+INTO\b/i.test(lexed.codeWithoutComments)) {
      violations.push(`${rel} 禁止包含 SQL 语句`);
    }
    if (/\bctx\.caller\b|\bstorage\.sql\b/.test(lexed.codeWithoutComments)) {
      violations.push(`${rel} 禁止调用宿主 ctx.caller / storage.sql`);
    }
  }

  const storeFile = path.join(ACCOUNT_SRC_DIR, 'store.js');
  const storeRel = path.relative(ROOT, storeFile);
  const storeSource = readFileSync(storeFile, 'utf8');
  const storeLexed = tokenizeCode(storeSource, false);
  const forbiddenStoreSpecs = new Set(['./projection.js', './app-service.js', './index.js', './matching.js']);
  for (const edge of extractModuleSpecifiers(storeSource, storeFile)) {
    if (
      isElectronSpec(edge.specifier) ||
      isReactSpec(edge.specifier) ||
      forbiddenStoreSpecs.has(edge.specifier) ||
      edge.kind === 'require' ||
      edge.kind === 'dynamic-import'
    ) {
      violations.push(`${storeRel}:${edge.line} 禁止反向/非法依赖 ${edge.specifier}`);
    }
  }
  if (
    /(?:===|!==)\s*['"](?:ui|agent)['"]|\bcaller\b/.test(storeLexed.codeWithoutComments) ||
    /['"](?:ui|agent)['"]/.test(storeLexed.codeWithoutComments)
  ) {
    violations.push(`${storeRel} 严禁包含 caller 角色特权分支`);
  }

  assert.deepEqual(violations, [], `边界 1 违规：\n${violations.join('\n')}`);
});

test('边界 2：主进程新抽离引擎可无头直载且不越权操纵 7 层原生槽位', async () => {
  const headlessEngines = [
    'capacity-ledger.ts',
    'target-resolver.ts',
    'preview-capture-queue.ts',
    'workspace-stream.ts',
  ].map((name) => path.join(MAIN_ENV_DIR, name));

  const violations: string[] = [];
  for (const file of headlessEngines) {
    const rel = path.relative(ROOT, file);
    const source = readFileSync(file, 'utf8');
    for (const edge of extractModuleSpecifiers(source, file)) {
      if (!edge.isTypeOnly && isElectronSpec(edge.specifier)) {
        violations.push(`${rel}:${edge.line} 禁止运行时导入 electron（${edge.kind} ${edge.specifier}）`);
      }
    }
  }

  const slotIsolatedFiles = [path.join(MAIN_ENV_DIR, 'preview-capture-queue.ts')];
  const pageOpsFile = path.join(MAIN_ENV_DIR, 'page-ops.ts');
  if (existsSync(pageOpsFile)) {
    slotIsolatedFiles.push(pageOpsFile);
  }
  const layerOrderPath = path.join(MAIN_DIR, 'ui', 'layer-order.ts');
  for (const file of slotIsolatedFiles) {
    const rel = path.relative(ROOT, file);
    const source = readFileSync(file, 'utf8');
    const lexed = tokenizeCode(source, false);
    for (const edge of extractModuleSpecifiers(source, file)) {
      const resolved = resolveRelativeFile(file, edge.specifier);
      if (resolved === layerOrderPath || edge.specifier.endsWith('/ui/layer-order.ts')) {
        violations.push(`${rel}:${edge.line} 禁止直接导入 ../ui/layer-order.ts`);
      }
      if (!edge.isTypeOnly && isElectronSpec(edge.specifier)) {
        violations.push(`${rel}:${edge.line} 禁止运行时导入 electron`);
      }
    }
    if (
      /\bWindowLayerManager\s*\.\s*setSlot\b|\.\s*setSlot\s*\(|\.\s*addChildView\s*\(/.test(
        lexed.codeWithoutCommentsOrStrings,
      )
    ) {
      violations.push(`${rel} 禁止直接调用 setSlot / addChildView 操作 7 层原生槽位`);
    }
  }

  assert.deepEqual(violations, [], `边界 2 违规：\n${violations.join('\n')}`);

  // 实证无头直载（node --test 无需 Electron 二进制即可动态加载全部核心引擎）
  await import('../src/main/env/capacity-ledger.ts');
  await import('../src/main/env/target-resolver.ts');
  await import('../src/main/env/workspace-stream.ts');
});

test('边界 3：渲染层零 ui-reference 越界、零跨出相对路径、features 零直连 electron/main', () => {
  const rendererFiles = collectFiles(
    RENDERER_DIR,
    (f) => f.endsWith('.ts') || f.endsWith('.tsx'),
    (dir) => dir === UI_REFERENCE_DIR,
  );
  assert.ok(rendererFiles.length > 0, '应扫描到 src/renderer/**/*.{ts,tsx}');

  const violations: string[] = [];
  for (const file of rendererFiles) {
    const rel = path.relative(ROOT, file);
    const source = readFileSync(file, 'utf8');
    const inFeatures = isInsideDir(file, RENDERER_FEATURES_DIR);
    for (const edge of extractModuleSpecifiers(source, file)) {
      const spec = edge.specifier;
      if (spec.includes('ui-reference')) {
        violations.push(`${rel}:${edge.line} 禁止 import ui-reference: ${spec}`);
      }
      if (spec.startsWith('.')) {
        const resolved = resolveRelativeFile(file, spec);
        if (resolved && !isInsideDir(resolved, RENDERER_DIR)) {
          violations.push(`${rel}:${edge.line} 禁止相对路径跨出 src/renderer/: ${spec}（必须走 @shared/*）`);
        }
        if (inFeatures && resolved && isInsideDir(resolved, MAIN_DIR)) {
          violations.push(`${rel}:${edge.line} features 禁止直接引用 src/main/*: ${spec}`);
        }
      }
      if (inFeatures && (isElectronSpec(spec) || /(?:^|\/)src\/main(?:\/|$)/.test(spec))) {
        violations.push(`${rel}:${edge.line} features 禁止直接引用 electron/main: ${spec}`);
      }
    }
  }

  assert.deepEqual(violations, [], `边界 3 违规：\n${violations.join('\n')}`);
});

test('边界 4：account-manager 静态 Bundle 100% 字节新鲜度、sandbox 铁律与脏 Bundle 负控检出', () => {
  const pkg = JSON.parse(readFileSync(path.join(ACCOUNT_PLUGIN_DIR, 'package.json'), 'utf8')) as {
    warren: { runtime?: string; server?: string };
  };
  assert.equal(pkg.warren.runtime, 'sandbox', 'account-manager 必须保持 runtime: "sandbox"');
  assert.equal(pkg.warren.server, 'server.js');

  const checkStdout = execFileSync(
    process.execPath,
    [path.join(ROOT, 'scripts', 'build-account-manager.mjs'), '--check'],
    { cwd: ROOT, encoding: 'utf8' },
  );
  assert.match(checkStdout, /OK/);

  // 隔离临时目录负控：篡改 server.js 单个字符与删除产物时，校验器必须确定性失败（退出码 1）
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'warren-arch-dirty-bundle-'));
  try {
    const tmpScripts = path.join(tempRoot, 'scripts');
    const tmpPlugin = path.join(tempRoot, 'plugins', 'account-manager');
    const tmpSrc = path.join(tmpPlugin, 'src');
    mkdirSync(tmpScripts, { recursive: true });
    mkdirSync(tmpSrc, { recursive: true });

    copyFileSync(
      path.join(ROOT, 'scripts', 'build-account-manager.mjs'),
      path.join(tmpScripts, 'build-account-manager.mjs'),
    );
    copyFileSync(
      path.join(ROOT, 'scripts', 'generate-account-psl.mjs'),
      path.join(tmpScripts, 'generate-account-psl.mjs'),
    );
    symlinkSync(path.join(ROOT, 'node_modules'), path.join(tempRoot, 'node_modules'), 'dir');
    for (const file of readdirSync(ACCOUNT_SRC_DIR)) {
      if (file.endsWith('.js')) {
        copyFileSync(path.join(ACCOUNT_SRC_DIR, file), path.join(tmpSrc, file));
      }
    }

    const tmpBuildScript = path.join(tmpScripts, 'build-account-manager.mjs');
    const tmpServer = path.join(tmpPlugin, 'server.js');

    const missingRun = spawnSync(process.execPath, [tmpBuildScript, '--check'], {
      cwd: tempRoot,
      encoding: 'utf8',
    });
    assert.equal(missingRun.status, 1, '缺失 server.js 时 --check 必须退出码 1');

    const cleanServer = readFileSync(path.join(ACCOUNT_PLUGIN_DIR, 'server.js'), 'utf8');
    const dirtyServer =
      cleanServer[cleanServer.length - 2] === ' '
        ? `${cleanServer.slice(0, -2)};${cleanServer.slice(-1)}`
        : `${cleanServer.slice(0, -1)} `;
    assert.equal(dirtyServer.length, cleanServer.length, '负控样本应仅修改 1 个字符');
    assert.notEqual(dirtyServer, cleanServer);
    writeFileSync(tmpServer, dirtyServer, 'utf8');

    const dirtyRun = spawnSync(process.execPath, [tmpBuildScript, '--check'], {
      cwd: tempRoot,
      encoding: 'utf8',
    });
    assert.equal(dirtyRun.status, 1, '篡改 1 字符后的脏 bundle 必须被 --check 确定性检出');
    assert.match(`${dirtyRun.stdout}${dirtyRun.stderr}`, /不一致/);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('边界 5：F19 三次局部替换隔离演练（抓图队列、统一回收裁决、匹配打分）', async () => {
  // 演练 1：自定义并发/退避参数的 PreviewCaptureQueue 无需加载 view-coordinator.ts 或 layer-order.ts
  const queueFile = path.join(MAIN_ENV_DIR, 'preview-capture-queue.ts');
  const queueDeps = collectTransitiveRuntimeImports(queueFile);
  assert.equal(queueDeps.has(path.join(MAIN_ENV_DIR, 'view-coordinator.ts')), false);
  assert.equal(queueDeps.has(path.join(MAIN_DIR, 'ui', 'layer-order.ts')), false);

  let nowMs = 1_000;
  let active = 0;
  let peakActive = 0;
  const resolvers: Array<() => void> = [];
  const queue = new PreviewCaptureQueue({
    maxConcurrency: 2,
    captureTimeoutMs: 5_000,
    baseBackoffMs: 25,
    maxBackoffMs: 60,
    now: () => nowMs,
    captureOne: async (task) => {
      active += 1;
      peakActive = Math.max(peakActive, active);
      await new Promise<void>((resolve) => {
        resolvers.push(resolve);
      });
      active -= 1;
      return {
        envId: task.key.envId,
        space: task.key.spaceId,
        tabId: task.key.tabId,
        documentVersion: task.key.documentVersion,
        capturedAt: nowMs,
        error: 'transient',
      };
    },
  });
  const keyOf = (envId: string): PageKey => ({ envId, spaceId: 'person', tabId: 't1', documentVersion: 1 });
  const batchPromise = queue.captureBatch([{ key: keyOf('e1') }, { key: keyOf('e2') }, { key: keyOf('e3') }]);
  await Promise.resolve();
  assert.equal(peakActive, 2, '自定义 maxConcurrency=2 应独立生效');
  while (resolvers.length < 2) await Promise.resolve();
  resolvers.shift()!();
  resolvers.shift()!();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(resolvers.length, 1);
  resolvers.shift()!();
  await batchPromise;

  const backoffHit = await queue.captureBatch([{ key: keyOf('e1') }]);
  assert.equal(backoffHit[0]?.skippedReason, 'BACKOFF');
  nowMs += 26;
  const retryPromise = queue.captureBatch([{ key: keyOf('e1') }]);
  await Promise.resolve();
  assert.equal(resolvers.length, 1, '超过自定义 baseBackoffMs=25 后应恢复重试');
  resolvers.shift()!();
  await retryPromise;
  queue.dispose();

  // 演练 2：向 reclaimDecision 传入全部 12 种保护原因事实，单一纯函数独立裁决 4 类触发器
  const baseFacts: ReclaimFacts = {
    envId: 'env-drill',
    phase: 'ready',
    lastActiveMonoMs: 1_000,
    idleThresholdMs: 5_000,
    isSelected: false,
    isPinned: false,
    hasActiveLease: false,
    hasManagedSession: false,
    inFlightCommands: 0,
    isAudible: false,
    isAnyActiveTabLoading: false,
    hasActiveNetSession: false,
    dirtyTabStates: [],
  };
  const allTwelveCases: Array<[ProtectionReason, Partial<ReclaimFacts>]> = [
    ['selected-in-ui', { isSelected: true }],
    ['pinned', { isPinned: true }],
    ['active-lease', { hasActiveLease: true }],
    ['managed-session', { hasManagedSession: true }],
    ['in-flight-command', { inFlightCommands: 1 }],
    ['audio-audible', { isAudible: true }],
    ['page-loading', { isAnyActiveTabLoading: true }],
    ['network-recording-or-mock', { hasActiveNetSession: true }],
    ['unsaved-edit-dirty', { dirtyTabStates: ['edited'] }],
    ['unsaved-edit-unknown', { dirtyTabStates: ['unknown'] }],
    ['lifecycle-transitioning', { phase: 'starting' }],
    ['missing-activity-baseline', { lastActiveMonoMs: null }],
  ];
  const triggers: ReclaimTrigger[] = ['idle', 'lru', 'memory-pressure', 'manual-bulk'];
  assert.equal(allTwelveCases.length, 12);
  for (const trigger of triggers) {
    assert.equal(reclaimDecision(baseFacts, trigger, 10_000).allowed, true, `${trigger} 对无保护环境应放行`);
    for (const [expectedReason, patch] of allTwelveCases) {
      const verdict = reclaimDecision({ ...baseFacts, ...patch }, trigger, 10_000);
      assert.equal(verdict.allowed, false, `${trigger} 必须受 ${expectedReason} 保护`);
      assert.deepEqual(verdict.reasons, [expectedReason]);
    }
    const combined = reclaimDecision(
      {
        ...baseFacts,
        phase: 'starting',
        lastActiveMonoMs: null,
        isSelected: true,
        isPinned: true,
        hasActiveLease: true,
        hasManagedSession: true,
        inFlightCommands: 2,
        isAudible: true,
        isAnyActiveTabLoading: true,
        hasActiveNetSession: true,
        dirtyTabStates: ['edited', 'unknown'],
      },
      trigger,
      10_000,
    );
    assert.equal(combined.allowed, false);
    assert.equal(combined.reasons.length, 12, `${trigger} 下应完整收集全部 12 种保护原因而不短路`);
  }

  // 演练 3：scoreAccountForTarget 调整目标 URL/匹配输入时与 store.js / projection.js 完全解耦
  const matchingDeps = collectTransitiveRuntimeImports(path.join(ACCOUNT_SRC_DIR, 'matching.js'));
  assert.equal(matchingDeps.has(path.join(ACCOUNT_SRC_DIR, 'store.js')), false);
  assert.equal(matchingDeps.has(path.join(ACCOUNT_SRC_DIR, 'projection.js')), false);

  const account = {
    id: 1,
    name: 'Portal',
    url: 'https://login.example.test/signin',
    urls: ['https://sso.example.test/callback'],
    username: 'demo@example.test',
    note: '',
    tags: '',
    displayAliases: ['corp-auth.example.test'],
    appHints: [],
    allowedHosts: ['*.apps.example.test'],
    envIds: ['env-a'],
    pinned: false,
    useCount: 0,
    lastUsedAt: '',
  };
  const exactOrigin = scoreAccountForTarget(
    account,
    extractUrlMeta('https://login.example.test/next'),
    '',
    '',
    'agent',
  );
  const subAllowed = scoreAccountForTarget(account, extractUrlMeta('https://bi.apps.example.test/'), '', '', 'agent');
  const preferredEnv = scoreAccountForTarget(
    account,
    extractUrlMeta('https://login.example.test/next'),
    'env-a',
    '',
    'agent',
  );
  const unrelated = scoreAccountForTarget(account, extractUrlMeta('https://other.invalid/'), '', '', 'agent');
  assert.ok(exactOrigin.score > subAllowed.score);
  assert.ok(preferredEnv.score > exactOrigin.score);
  assert.equal(unrelated.score, 0);
});
