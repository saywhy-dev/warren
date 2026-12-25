#!/usr/bin/env node
/**
 * 账号管理插件确定性单文件打包脚本（零外部依赖）。
 *
 * 将 `plugins/account-manager/src/*.js`（纯 ESM 模块）静态打包为可在
 * `SandboxRuntime` (`node:vm`) 中直接执行的单文件 CommonJS 入口
 * `plugins/account-manager/server.js`，不引入外部 `require` 也不修改 `runtime: "sandbox"`。
 *
 * 用法：
 *   node ./scripts/build-account-manager.mjs          # 重新生成 server.js
 *   node ./scripts/build-account-manager.mjs --check  # 校验产物与源码构建结果字节一致
 */
import { existsSync } from 'node:fs';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';

const ROOT = path.resolve(import.meta.dirname, '..');
const SRC_DIR = path.join(ROOT, 'plugins', 'account-manager', 'src');
const ENTRY_FILE = path.join(SRC_DIR, 'index.js');
const OUTPUT_FILE = path.join(ROOT, 'plugins', 'account-manager', 'server.js');
const CHECK_MODE = process.argv.includes('--check');

const GENERATED_HEADER = `/**
 * 账号管理插件后端（sandbox vm 运行时，零外部依赖）。
 * 由 scripts/build-account-manager.mjs 从 plugins/account-manager/src/*.js 确定性生成，请勿直接手改。
 *
 * 按产品要求**明文存储**在插件自己的 data.db；不接 Vault。
 * 明文是存储层的产品例外，**不出这个边界**：
 * - 所有入口只认主进程注入的 \`ctx.caller\`（\`trustedCallerOf(ctx)\`），严禁读取 \`input.caller\`
 * - 对外的账号对象一律走 \`toPublicAccount\`（永远没有 password / totpSecret / extraFields 明文，
 *   并显式输出 \`domainRestriction: 'unrestricted' | 'restricted' | 'invalid'\` 与 \`allowedDomains\`）
 * - \`caller !== 'ui'\`（agent / CLI）时**连明文 username 也不返回**，只给 \`usernameHint\`
 * - agent 要「用密码/TOTP 登录」只能调 \`fill\` / \`autoFill\`：值在宿主内部流动，返回体只有填了哪几个字段
 * - 只有插件自己的界面（caller === 'ui'）能调 \`reveal\`、\`totpCode\` 与 \`export\`
 * - \`export\` 需要 \`caller === 'ui'\` 且显式写 \`{"confirm":"plaintext"}\`，仅供人工备份
 */
`;

/** 从指定位置扫描到顶层语句结尾（跳过字符串、模板字面量、正则字面量、注释与嵌套括号）。 */
function scanExportDefaultEnd(source, startPos) {
  let i = startPos;
  const len = source.length;
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let canStartRegex = true;
  let sawBlockBody = false;
  const afterDefault = source.slice(startPos).replace(/^export\s+default\s+/, '');
  const isBlockDeclaration = /^(?:async\s+)?function\b|^class\b/.test(afterDefault);

  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];

    if (ch === '/' && next === '/') {
      i += 2;
      while (i < len && source[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    if (ch === '/' && canStartRegex) {
      i = skipRegexLiteral(source, i);
      canStartRegex = false;
      continue;
    }
    if (ch === "'" || ch === '"') {
      i = skipQuotedString(source, i, ch);
      canStartRegex = false;
      continue;
    }
    if (ch === '`') {
      i = skipTemplateLiteral(source, i);
      canStartRegex = false;
      continue;
    }

    if (/[A-Za-z0-9_$]/.test(ch)) {
      const wordStart = i;
      i += 1;
      while (i < len && /[A-Za-z0-9_$]/.test(source[i])) i += 1;
      const word = source.slice(wordStart, i);
      canStartRegex =
        word === 'return' ||
        word === 'throw' ||
        word === 'case' ||
        word === 'in' ||
        word === 'of' ||
        word === 'typeof' ||
        word === 'void' ||
        word === 'delete' ||
        word === 'new';
      continue;
    }

    if (ch === '{') {
      braceDepth += 1;
      if (isBlockDeclaration && braceDepth === 1 && parenDepth === 0 && bracketDepth === 0) {
        sawBlockBody = true;
      }
      canStartRegex = true;
    } else if (ch === '}') {
      braceDepth -= 1;
      canStartRegex = true;
      if (sawBlockBody && braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
        let end = i + 1;
        while (end < len && /[ \t]/.test(source[end])) end += 1;
        if (source[end] === ';') end += 1;
        return end;
      }
    } else if (ch === '(') {
      parenDepth += 1;
      canStartRegex = true;
    } else if (ch === ')') {
      parenDepth -= 1;
      canStartRegex = false;
    } else if (ch === '[') {
      bracketDepth += 1;
      canStartRegex = true;
    } else if (ch === ']') {
      bracketDepth -= 1;
      canStartRegex = false;
    } else if (ch === ';' && braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
      return i + 1;
    } else if (ch === '\n' && braceDepth === 0 && parenDepth === 0 && bracketDepth === 0 && !isBlockDeclaration) {
      const restTrimmed = source.slice(i + 1).trimStart();
      if (
        !restTrimmed ||
        /^(?:export|import|const|let|var|function|async\s+function|class|module\.)\b/.test(restTrimmed)
      ) {
        return i;
      }
    } else if (!/\s/.test(ch)) {
      canStartRegex = '([,;:={?!&|+-*%^~<>'.includes(ch);
    }
    i += 1;
  }

  return len;
}

function skipRegexLiteral(source, start) {
  let i = start + 1;
  let inCharClass = false;
  while (i < source.length) {
    if (source[i] === '\\') {
      i += 2;
      continue;
    }
    if (source[i] === '[') {
      inCharClass = true;
      i += 1;
      continue;
    }
    if (source[i] === ']') {
      inCharClass = false;
      i += 1;
      continue;
    }
    if (source[i] === '/' && !inCharClass) {
      i += 1;
      while (i < source.length && /[a-z]/i.test(source[i])) i += 1;
      break;
    }
    i += 1;
  }
  return i;
}

function skipQuotedString(source, start, quote) {
  let i = start + 1;
  while (i < source.length) {
    if (source[i] === '\\') {
      i += 2;
      continue;
    }
    if (source[i] === quote) {
      i += 1;
      break;
    }
    i += 1;
  }
  return i;
}

function skipTemplateLiteral(source, start) {
  let i = start + 1;
  while (i < source.length) {
    if (source[i] === '\\') {
      i += 2;
      continue;
    }
    if (source[i] === '$' && source[i + 1] === '{') {
      let innerDepth = 1;
      i += 2;
      while (i < source.length && innerDepth > 0) {
        if (source[i] === '{') innerDepth += 1;
        else if (source[i] === '}') innerDepth -= 1;
        i += 1;
      }
      continue;
    }
    if (source[i] === '`') {
      i += 1;
      break;
    }
    i += 1;
  }
  return i;
}

/** 仅扫描顶层语句，跳过字符串、模板字面量、正则字面量、注释与嵌套括号。 */
function findTopLevelStatements(source) {
  const statements = [];
  let i = 0;
  const len = source.length;
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let start = 0;
  let canStartRegex = true;

  const isStmtStart = (pos) => {
    for (let k = start; k < pos; k += 1) {
      if (!/\s/.test(source[k])) return false;
    }
    return true;
  };

  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];

    if (ch === '/' && next === '/') {
      const commentStart = i;
      i += 2;
      while (i < len && source[i] !== '\n') i += 1;
      if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0 && isStmtStart(commentStart)) {
        start = i;
      }
      continue;
    }
    if (ch === '/' && next === '*') {
      const commentStart = i;
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) i += 1;
      i += 2;
      if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0 && isStmtStart(commentStart)) {
        start = i;
      }
      continue;
    }
    if (ch === '/' && canStartRegex) {
      i = skipRegexLiteral(source, i);
      canStartRegex = false;
      continue;
    }
    if (ch === "'" || ch === '"') {
      i = skipQuotedString(source, i, ch);
      canStartRegex = false;
      continue;
    }
    if (ch === '`') {
      i = skipTemplateLiteral(source, i);
      canStartRegex = false;
      continue;
    }

    if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0 && isStmtStart(i)) {
      if (source.startsWith('import', i) && /^import[\s{'"]/.test(source.slice(i, i + 8))) {
        const stmtStart = i;
        while (i < len && source[i] !== ';') {
          if (source[i] === "'" || source[i] === '"') i = skipQuotedString(source, i, source[i]);
          else i += 1;
        }
        if (i >= len) throw new Error(`未找到 import 语句结尾分号: ${source.slice(stmtStart, stmtStart + 60)}`);
        i += 1;
        statements.push({ kind: 'import', start: stmtStart, end: i, text: source.slice(stmtStart, i) });
        start = i;
        canStartRegex = true;
        continue;
      }
      if (source.startsWith('export', i) && /^export[\s{*]/.test(source.slice(i, i + 8))) {
        const stmtStart = i;
        const rest = source.slice(i);
        if (/^export\s+default\s+/.test(rest)) {
          const stmtEnd = scanExportDefaultEnd(source, stmtStart);
          const rawText = source.slice(stmtStart, stmtEnd);
          if (!rawText.replace(/^export\s+default\s+/, '').trim()) {
            throw new Error(`export default 缺少表达式: ${rest.slice(0, 60)}`);
          }
          statements.push({ kind: 'export-default', start: stmtStart, end: stmtEnd, text: rawText });
          i = stmtEnd;
          start = i;
          canStartRegex = true;
          continue;
        }
        const declMatch = /^export\s+(?=(?:async\s+)?function\*?\b|const\b|let\b|var\b|class\b)/.exec(rest);
        if (declMatch) {
          statements.push({
            kind: 'export-prefix',
            start: stmtStart,
            end: stmtStart + declMatch[0].length,
            text: declMatch[0],
          });
          i = stmtStart + declMatch[0].length;
          start = i;
          canStartRegex = true;
          continue;
        }
        throw new Error(`不支持的 export 语法（仅允许具名声明导出与入口 export default）: ${rest.slice(0, 80)}`);
      }
    }

    if (/[A-Za-z0-9_$]/.test(ch)) {
      const identStart = i;
      i += 1;
      while (i < len && /[A-Za-z0-9_$]/.test(source[i])) i += 1;
      const word = source.slice(identStart, i);
      canStartRegex =
        word === 'return' ||
        word === 'throw' ||
        word === 'case' ||
        word === 'in' ||
        word === 'of' ||
        word === 'typeof' ||
        word === 'void' ||
        word === 'delete' ||
        word === 'new';
      continue;
    }

    if (ch === '{') {
      braceDepth += 1;
      canStartRegex = true;
    } else if (ch === '}') {
      braceDepth -= 1;
      canStartRegex = true;
    } else if (ch === '(') {
      parenDepth += 1;
      canStartRegex = true;
    } else if (ch === ')') {
      parenDepth -= 1;
      canStartRegex = false;
    } else if (ch === '[') {
      bracketDepth += 1;
      canStartRegex = true;
    } else if (ch === ']') {
      bracketDepth -= 1;
      canStartRegex = false;
    } else if (ch === ';' && braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
      start = i + 1;
      canStartRegex = true;
    } else if (ch === '\n' && braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
      start = i + 1;
      canStartRegex = true;
    } else if (!/\s/.test(ch)) {
      canStartRegex = '([,;:={?!&|+-*%^~<>'.includes(ch);
    }
    i += 1;
  }
  return statements;
}

function resolveImportSpecifier(fromFile, rawStmt) {
  const match = /\bfrom\s+['"]([^'"]+)['"]/.exec(rawStmt);
  if (!match) {
    throw new Error(`${path.relative(ROOT, fromFile)} 包含不支持的 import 形式: ${rawStmt}`);
  }
  const spec = match[1];
  if (!spec.startsWith('./') && !spec.startsWith('../')) {
    throw new Error(`${path.relative(ROOT, fromFile)} 禁止外部依赖 import: ${spec}`);
  }
  const resolved = path.resolve(path.dirname(fromFile), spec);
  if (!resolved.startsWith(SRC_DIR + path.sep)) {
    throw new Error(`${path.relative(ROOT, fromFile)} 禁止越出 src/ 目录导入: ${spec}`);
  }
  return resolved;
}

/** 剥离顶部文件级 docblock 注释（头部说明已在 GENERATED_HEADER 统一给出），保持产物整洁稳定。 */
function stripLeadingBlockComment(source) {
  return source.replace(/^\s*\/\*[\s\S]*?\*\/\s*/, '');
}

function splitTopLevelComma(input) {
  const parts = [];
  let brace = 0;
  let paren = 0;
  let bracket = 0;
  let start = 0;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (ch === "'" || ch === '"') {
      i = skipQuotedString(input, i, ch) - 1;
      continue;
    }
    if (ch === '`') {
      i = skipTemplateLiteral(input, i) - 1;
      continue;
    }
    if (ch === '/' && input[i + 1] === '/') {
      while (i < input.length && input[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && input[i + 1] === '*') {
      i += 2;
      while (i < input.length && !(input[i] === '*' && input[i + 1] === '/')) i += 1;
      i += 1;
      continue;
    }
    if (ch === '{') brace += 1;
    else if (ch === '}') brace -= 1;
    else if (ch === '(') paren += 1;
    else if (ch === ')') paren -= 1;
    else if (ch === '[') bracket += 1;
    else if (ch === ']') bracket -= 1;
    else if (ch === ',' && brace === 0 && paren === 0 && bracket === 0) {
      parts.push(input.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(input.slice(start));
  return parts;
}

function findTopLevelChar(input, target) {
  let brace = 0;
  let paren = 0;
  let bracket = 0;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (ch === "'" || ch === '"') {
      i = skipQuotedString(input, i, ch) - 1;
      continue;
    }
    if (ch === '`') {
      i = skipTemplateLiteral(input, i) - 1;
      continue;
    }
    if (ch === '{') brace += 1;
    else if (ch === '}') brace -= 1;
    else if (ch === '(') paren += 1;
    else if (ch === ')') paren -= 1;
    else if (ch === '[') bracket += 1;
    else if (ch === ']') bracket -= 1;
    else if (ch === target && brace === 0 && paren === 0 && bracket === 0) return i;
  }
  return -1;
}

function extractBindingNames(pattern) {
  const trimmed = pattern.trim();
  if (!trimmed) return [];
  const eqIdx = findTopLevelChar(trimmed, '=');
  const lhs = (eqIdx >= 0 ? trimmed.slice(0, eqIdx) : trimmed).trim();
  if (!lhs) return [];
  if (lhs.startsWith('...')) return extractBindingNames(lhs.slice(3));
  if (lhs.startsWith('{') && lhs.endsWith('}')) {
    const names = [];
    for (const part of splitTopLevelComma(lhs.slice(1, -1))) {
      const item = part.trim();
      if (!item) continue;
      const colonIdx = findTopLevelChar(item, ':');
      names.push(...extractBindingNames(colonIdx >= 0 ? item.slice(colonIdx + 1) : item));
    }
    return names;
  }
  if (lhs.startsWith('[') && lhs.endsWith(']')) {
    const names = [];
    for (const part of splitTopLevelComma(lhs.slice(1, -1))) {
      names.push(...extractBindingNames(part));
    }
    return names;
  }
  return /^[A-Za-z_$][\w$]*$/.test(lhs) ? [lhs] : [];
}

/** 解析 import 语句中的本地绑定名；标记是否引入与导出名不同的本地别名/默认/命名空间绑定。 */
function collectImportLocalBindings(rawStmt) {
  const clauseMatch = /^import\s+([\s\S]*?)\s+from\s+['"]/.exec(rawStmt.trim());
  if (!clauseMatch) return [];
  const clause = clauseMatch[1].trim();
  const bindings = [];
  let rest = clause;
  const namedMatch = /\{([\s\S]*)\}/.exec(clause);
  if (namedMatch) {
    rest = (clause.slice(0, namedMatch.index) + clause.slice(namedMatch.index + namedMatch[0].length))
      .replace(/,/g, '')
      .trim();
    for (const part of splitTopLevelComma(namedMatch[1])) {
      const spec = part.trim();
      if (!spec) continue;
      const asMatch = /^(?:['"][^'"]+['"]|[A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/.exec(spec);
      if (asMatch) {
        bindings.push({ name: asMatch[1], distinctLocal: true });
      } else if (/^[A-Za-z_$][\w$]*$/.test(spec)) {
        bindings.push({ name: spec, distinctLocal: false });
      }
    }
  }
  if (rest) {
    const nsMatch = /^\*\s+as\s+([A-Za-z_$][\w$]*)$/.exec(rest);
    if (nsMatch) {
      bindings.push({ name: nsMatch[1], distinctLocal: true });
    } else if (/^[A-Za-z_$][\w$]*$/.test(rest)) {
      bindings.push({ name: rest, distinctLocal: true });
    }
  }
  return bindings;
}

function collectTopLevelDeclaredNames(code, relPath, importStatements = []) {
  const names = [];
  const push = (name, distinctLocal = true) => {
    if (name) names.push({ name, relPath, distinctLocal });
  };

  for (const importStmt of importStatements) {
    for (const binding of collectImportLocalBindings(importStmt)) {
      push(binding.name, binding.distinctLocal);
    }
  }

  let i = 0;
  const len = code.length;
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let lineStart = 0;
  let canStartRegex = true;

  const isStmtStart = (pos) => {
    for (let k = lineStart; k < pos; k += 1) {
      if (!/\s/.test(code[k])) return false;
    }
    return true;
  };

  const scanDeclEnd = (startPos) => {
    let j = startPos;
    let bd = 0;
    let pd = 0;
    let kd = 0;
    while (j < len) {
      const c = code[j];
      if (c === "'" || c === '"') {
        j = skipQuotedString(code, j, c);
        continue;
      }
      if (c === '`') {
        j = skipTemplateLiteral(code, j);
        continue;
      }
      if (c === '/' && code[j + 1] === '/') {
        while (j < len && code[j] !== '\n') j += 1;
        continue;
      }
      if (c === '/' && code[j + 1] === '*') {
        j += 2;
        while (j < len && !(code[j] === '*' && code[j + 1] === '/')) j += 1;
        j += 2;
        continue;
      }
      if (c === '{') bd += 1;
      else if (c === '}') bd -= 1;
      else if (c === '(') pd += 1;
      else if (c === ')') pd -= 1;
      else if (c === '[') kd += 1;
      else if (c === ']') kd -= 1;
      else if (c === ';' && bd === 0 && pd === 0 && kd === 0) return j;
      else if (c === '\n' && bd === 0 && pd === 0 && kd === 0) {
        const nextLine = code.slice(j + 1).trimStart();
        if (
          nextLine &&
          !nextLine.startsWith(',') &&
          !nextLine.startsWith('.') &&
          !nextLine.startsWith('=') &&
          !nextLine.startsWith('?') &&
          !nextLine.startsWith(':')
        ) {
          return j;
        }
      }
      j += 1;
    }
    return len;
  };

  while (i < len) {
    const ch = code[i];
    const next = code[i + 1];
    if (ch === '/' && next === '/') {
      while (i < len && code[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < len && !(code[i] === '*' && code[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    if (ch === '/' && canStartRegex) {
      i = skipRegexLiteral(code, i);
      canStartRegex = false;
      continue;
    }
    if (ch === "'" || ch === '"') {
      i = skipQuotedString(code, i, ch);
      canStartRegex = false;
      continue;
    }
    if (ch === '`') {
      i = skipTemplateLiteral(code, i);
      canStartRegex = false;
      continue;
    }

    if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0 && isStmtStart(i)) {
      const rest = code.slice(i);
      const fnOrClass = /^(?:async\s+)?function\*?\s+([A-Za-z_$][\w$]*)|^class\s+([A-Za-z_$][\w$]*)/.exec(rest);
      if (fnOrClass) {
        push(fnOrClass[1] || fnOrClass[2], true);
      } else {
        const varDecl = /^(?:const|let|var)\s+/.exec(rest);
        if (varDecl) {
          const declStart = i + varDecl[0].length;
          const declEnd = scanDeclEnd(declStart);
          const declText = code.slice(declStart, declEnd);
          for (const part of splitTopLevelComma(declText)) {
            for (const name of extractBindingNames(part)) {
              push(name, true);
            }
          }
          i = declEnd;
          lineStart = i + 1;
          canStartRegex = true;
          i += 1;
          continue;
        }
      }
    }

    if (ch === '{') {
      braceDepth += 1;
      canStartRegex = true;
    } else if (ch === '}') {
      braceDepth -= 1;
      canStartRegex = true;
    } else if (ch === '(') {
      parenDepth += 1;
      canStartRegex = true;
    } else if (ch === ')') {
      parenDepth -= 1;
      canStartRegex = false;
    } else if (ch === '[') {
      bracketDepth += 1;
      canStartRegex = true;
    } else if (ch === ']') {
      bracketDepth -= 1;
      canStartRegex = false;
    } else if ((ch === ';' || ch === '\n') && braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
      lineStart = i + 1;
      canStartRegex = true;
    } else if (!/\s/.test(ch)) {
      canStartRegex = '([,;:={?!&|+-*%^~<>'.includes(ch);
    }
    i += 1;
  }
  return names;
}

function transformModule(filePath, rawSource, isEntry) {
  const relPath = path.relative(ROOT, filePath);
  const source = rawSource.replace(/\r\n/g, '\n');
  if (/\brequire\s*\(/.test(source)) {
    throw new Error(`${relPath} 禁止调用 require()（sandbox 运行时不提供外部模块加载）`);
  }
  if (/\bimport\s*\(/.test(source)) {
    throw new Error(`${relPath} 禁止动态 import()`);
  }

  const statements = findTopLevelStatements(source);
  const imports = [];
  const importStatements = [];
  const edits = [];
  for (const stmt of statements) {
    if (stmt.kind === 'import') {
      imports.push(resolveImportSpecifier(filePath, stmt.text));
      importStatements.push(stmt.text);
      let end = stmt.end;
      if (source[end] === '\n') end += 1;
      edits.push({ start: stmt.start, end, replacement: '' });
    } else if (stmt.kind === 'export-prefix') {
      edits.push({ start: stmt.start, end: stmt.end, replacement: '' });
    } else if (stmt.kind === 'export-default') {
      if (!isEntry) {
        throw new Error(`${relPath} 仅入口 index.js 允许 export default`);
      }
      const expr = stmt.text
        .replace(/^export\s+default\s+/, '')
        .replace(/;\s*$/, '')
        .trim();
      edits.push({ start: stmt.start, end: stmt.end, replacement: `module.exports = ${expr};` });
    }
  }

  let output = source;
  for (let idx = edits.length - 1; idx >= 0; idx -= 1) {
    const edit = edits[idx];
    output = output.slice(0, edit.start) + edit.replacement + output.slice(edit.end);
  }
  output = stripLeadingBlockComment(output).trim();
  return { imports, importStatements, body: output };
}

async function buildBundle() {
  const allSrcFiles = (await readdir(SRC_DIR))
    .filter((name) => name.endsWith('.js'))
    .sort()
    .map((name) => path.join(SRC_DIR, name));

  const parsedCache = new Map();
  const ordered = [];
  const visiting = new Set();
  const visited = new Set();

  async function visit(filePath) {
    if (visited.has(filePath)) return;
    if (visiting.has(filePath)) {
      throw new Error(`检测到循环依赖: ${path.relative(ROOT, filePath)}`);
    }
    visiting.add(filePath);
    const rawSource = await readFile(filePath, 'utf8');
    const parsed = transformModule(filePath, rawSource, filePath === ENTRY_FILE);
    parsedCache.set(filePath, parsed);
    for (const dep of parsed.imports) {
      await visit(dep);
    }
    visiting.delete(filePath);
    visited.add(filePath);
    ordered.push(filePath);
  }

  await visit(ENTRY_FILE);

  const orphans = allSrcFiles.filter((filePath) => !visited.has(filePath));
  if (orphans.length > 0) {
    throw new Error(`src/ 存在未被 index.js 引用的孤立模块: ${orphans.map((f) => path.relative(ROOT, f)).join(', ')}`);
  }

  const seenSymbols = new Map();
  const sections = [];
  for (const filePath of ordered) {
    const relPath = path.relative(ROOT, filePath);
    const { body, importStatements } = parsedCache.get(filePath);
    const fileSymbols = new Set();
    for (const decl of collectTopLevelDeclaredNames(body, relPath, importStatements)) {
      if (fileSymbols.has(decl.name)) {
        throw new Error(`顶层符号冲突：${decl.name} 在 ${decl.relPath} 中重复声明或与本地导入绑定重名`);
      }
      fileSymbols.add(decl.name);
      if (!decl.distinctLocal) continue;
      const prev = seenSymbols.get(decl.name);
      if (prev) {
        throw new Error(`顶层符号冲突：${decl.name} 同时声明于 ${prev} 与 ${decl.relPath}`);
      }
      seenSymbols.set(decl.name, decl.relPath);
    }
    sections.push(body);
  }

  const bundle = `${GENERATED_HEADER}\n${sections.join('\n\n')}\n`;
  // 编译校验：保证产物是合法的单文件 CommonJS/VM 脚本，不含残留 ESM import/export。
  new vm.Script(bundle, { filename: 'plugins/account-manager/server.js' });
  return bundle;
}

const PSL_SCRIPT_FILE = path.join(import.meta.dirname, 'generate-account-psl.mjs');
const TLDTS_DIR = path.join(ROOT, 'node_modules', 'tldts');

if (existsSync(PSL_SCRIPT_FILE) && existsSync(TLDTS_DIR)) {
  const { runGenerateAccountPsl } = await import('./generate-account-psl.mjs');
  if (CHECK_MODE) {
    try {
      await runGenerateAccountPsl({ check: true });
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  } else {
    await runGenerateAccountPsl({ check: false });
  }
}

const bundle = await buildBundle();

if (CHECK_MODE) {
  let current;
  try {
    current = await readFile(OUTPUT_FILE, 'utf8');
  } catch {
    console.error('缺少 plugins/account-manager/server.js，请先运行: node ./scripts/build-account-manager.mjs');
    process.exit(1);
  }
  if (current !== bundle) {
    console.error(
      'plugins/account-manager/server.js 与 src/*.js 构建产物不一致，请运行: node ./scripts/build-account-manager.mjs',
    );
    process.exit(1);
  }
  console.log('account-manager bundle check: OK');
  process.exit(0);
}

await writeFile(OUTPUT_FILE, bundle, 'utf8');
console.log(`已生成 ${path.relative(ROOT, OUTPUT_FILE)}（${Buffer.byteLength(bundle, 'utf8')} bytes）`);
