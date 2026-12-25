import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  LAYERED_AGENTS_SPECS,
  MAX_AGENTS_BYTES,
  checkLayeredAgents,
  checkNpmScriptMentions,
  checkPrivacyHygiene,
  countLogicalLines,
  isPathInsideRoot,
  stripHtmlCommentsPreserveLines,
} from './lib/doc-agents-contracts.mjs';

export { LAYERED_AGENTS_SPECS, MAX_AGENTS_BYTES };
export const MAX_HANDOFF_LINES = 250;

const HANDOFF_ARCHIVE_REL = 'docs/archive/HANDOFF-HISTORY-2026-Q4.md';

const CORE_CLI_AND_RPC_DOCS = ['README.zh-CN.md', 'README.md', 'skills/warren/SKILL.md', 'docs/RELEASE.md'];
const CONFLICT_CHECK_DOCS = ['README.zh-CN.md', 'README.md', 'skills/warren/SKILL.md'];
const RELATIVE_LINK_DOCS = [
  ...LAYERED_AGENTS_SPECS.map((spec) => spec.path),
  'README.zh-CN.md',
  'README.md',
  'docs/README.md',
  'docs/HANDOFF.md',
  'docs/RELEASE.md',
  'docs/WARREN-TRUST-AND-DELIVERY-PLAN-2026-12-25.md',
];

const FORBIDDEN_AGENTS_PATTERNS = [
  {
    pattern: /5\s*层原生(?:视窗|视图)栈/g,
    message: 'AGENTS.md 仍包含过期的 "5 层原生视窗/视图栈" 描述（权威为 src/main/ui/layer-order.ts）',
  },
  {
    pattern: /superellipse\s*\(\s*[\d.]+\s*\)/gi,
    message: 'AGENTS.md 仍包含过期的 "superellipse(1.5)" / 函数处方（权威为标准圆弧圆角）',
  },
  {
    pattern: /换肤只动\s*4\s*个\s*seed/gi,
    message: 'AGENTS.md 仍包含过期的 "换肤只动 4 个 seed" 处方（权威为 src/shared/skin.ts 的 12 色键）',
  },
  {
    pattern: /corner-shape\s*:\s*superellipse/gi,
    message: 'AGENTS.md 仍强制要求 corner-shape: superellipse',
  },
];

const FORBIDDEN_CONFLICT_PATTERNS = [
  {
    pattern: /原子批处理|Atomic\s+batch/gi,
    message: '禁止将 warren batch 描述为「原子批处理 / Atomic batch」（批处理是非原子、失败不回滚的）',
  },
  {
    pattern: /强制非空域名白名单|enforce\s+non-empty\s+domain\s+allowlists?/gi,
    message: '禁止将账号插件描述为「强制非空域名白名单」（实际为 Agent-first 三态域名绑定）',
  },
  {
    pattern:
      /每(?:个)?环境(?:最多|上限)?\s*300\s*条|per[- ]environment\s+(?:cap|limit|max(?:imum)?)\s+(?:of\s+)?300|up\s+to\s+300\s+(?:rows|entries)\s+per\s+env/gi,
    message: '禁止将环境遥测总预算写成「每个环境最多 300 条」（单环境总预算为 6,000 条 / 16 MiB / 7 天）',
  },
];

const KNOWN_ROOT_DIRS = [
  'src/',
  'bin/',
  'scripts/',
  'tests/',
  'docs/',
  'plugins/',
  'packages/',
  'fixtures/',
  'assets/',
  '.github/',
];

const FILE_EXT_RE = /\.(?:md|ts|tsx|mjs|cjs|js|json|css|yml|yaml|sh|html|svg|png|icns|sql)$/;
const REL_SUBPATH_EXT_RE = /\.(?:ts|tsx|js|mjs|cjs|json|css|html|md|sh|yml|yaml)$/i;
const NON_RPC_EXT_RE =
  /\.(?:ts|tsx|js|mjs|cjs|json|md|css|db|sock|png|svg|yml|yaml|sh|html|pdf|csv|jsonl|har|tgz|zip|dmg|app|example)$/i;

const SKIP_EXACT_TOKENS = new Set([
  'data.db',
  'warren.db',
  'envd.sock',
  'runtime.json',
  'package.json#warren',
  'shots/out.png',
]);

function lineNumberOf(text, index) {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function readUtf8(filePath, label, errors) {
  if (!existsSync(filePath)) {
    errors.push(`缺少必需文件: ${label}`);
    return null;
  }
  return readFileSync(filePath, 'utf8');
}

function extractStringArray(source, pattern, label, errors) {
  const match = source.match(pattern);
  if (!match) {
    errors.push(`无法解析 ${label}`);
    return null;
  }
  const items = [];
  for (const itemMatch of match[1].matchAll(/['"]([^'"]+)['"]/g)) {
    items.push(itemMatch[1]);
  }
  if (items.length === 0) {
    errors.push(`${label} 解析结果为空`);
    return null;
  }
  return items;
}

function extractStringSet(source, name, label, errors) {
  const re = new RegExp(`(?:export\\s+)?const\\s+${name}\\s*=\\s*new\\s+Set\\s*\\(\\s*\\[([\\s\\S]*?)\\]\\s*\\)`);
  const match = source.match(re);
  if (!match) {
    errors.push(`无法解析 ${label}`);
    return null;
  }
  const items = new Set();
  for (const itemMatch of match[1].matchAll(/['"]([^'"]+)['"]/g)) {
    items.add(itemMatch[1]);
  }
  return items;
}

function parseGroupFlags(commandsSource, errors) {
  const match = commandsSource.match(/const\s+GROUP_FLAGS\s*=\s*\{([\s\S]*?)\n\};/);
  if (!match) {
    errors.push('无法解析 bin/commands.mjs GROUP_FLAGS');
    return null;
  }
  const groups = new Map();
  for (const entry of match[1].matchAll(/^\s*([a-z][a-z0-9-]*)\s*:\s*new\s+Set\s*\(\s*\[([\s\S]*?)\]\s*\),?/gm)) {
    const group = entry[1];
    const items = new Set();
    for (const itemMatch of entry[2].matchAll(/['"]([^'"]+)['"]/g)) {
      items.add(itemMatch[1]);
    }
    groups.set(group, items);
  }
  if (groups.size === 0) {
    errors.push('bin/commands.mjs GROUP_FLAGS 解析结果为空');
    return null;
  }
  return groups;
}

function parseCliCommands(commandsSource, errors) {
  const topLevel = extractStringArray(
    commandsSource,
    /export\s+const\s+TOP_LEVEL\s*=\s*\[([\s\S]*?)\];/,
    'bin/commands.mjs TOP_LEVEL',
    errors,
  );
  const subsMatch = commandsSource.match(/export\s+const\s+SUBS\s*=\s*\{([\s\S]*?)\n\};/);
  if (!subsMatch) {
    errors.push('无法解析 bin/commands.mjs SUBS');
    return null;
  }
  const subs = new Map();
  for (const entryMatch of subsMatch[1].matchAll(/^\s*([a-z][a-z0-9-]*)\s*:\s*\[([\s\S]*?)\],?/gm)) {
    const group = entryMatch[1];
    const items = [];
    for (const itemMatch of entryMatch[2].matchAll(/['"]([^'"]+)['"]/g)) {
      items.push(itemMatch[1]);
    }
    subs.set(group, new Set(items));
  }
  if (subs.size === 0) {
    errors.push('bin/commands.mjs SUBS 解析结果为空');
    return null;
  }
  const globalFlags =
    extractStringSet(commandsSource, 'GLOBAL_FLAGS', 'bin/commands.mjs GLOBAL_FLAGS', errors) ?? new Set();
  const skillFlags =
    extractStringSet(commandsSource, 'SKILL_FLAGS', 'bin/commands.mjs SKILL_FLAGS', errors) ?? new Set();
  const groupFlags = parseGroupFlags(commandsSource, errors) ?? new Map();
  return {
    topLevel: new Set(topLevel ?? []),
    subs,
    globalFlags,
    skillFlags,
    groupFlags,
  };
}

function parsePermissions(permissionsSource, errors) {
  if (!permissionsSource) return new Set();
  const list = extractStringArray(
    permissionsSource,
    /export\s+const\s+PERMISSIONS\s*=\s*\[([\s\S]*?)\]\s*as\s+const/,
    'src/shared/permissions.ts PERMISSIONS',
    errors,
  );
  return new Set(list ?? []);
}

function parseRegisteredRpcMethods(rootDir, errors) {
  const rpcDir = path.join(rootDir, 'src', 'main', 'rpc');
  if (!existsSync(rpcDir)) {
    errors.push('缺少必需目录: src/main/rpc');
    return { methods: new Set(), domains: new Set() };
  }
  const methods = new Set();
  const domains = new Set();
  const files = readdirSync(rpcDir)
    .filter((name) => name.endsWith('.ts'))
    .sort();
  for (const file of files) {
    const source = readFileSync(path.join(rpcDir, file), 'utf8');
    const lines = source.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const match = lines[i].match(/^\s+(?:'([a-z][a-zA-Z0-9.]*)'|([a-z][a-zA-Z0-9]*))\s*:\s*(?:\{|debugEndpoint\()/);
      if (!match) continue;
      const name = match[1] ?? match[2];
      const lookahead = lines.slice(i + 1, i + 5).join('\n');
      if (!/\bkind\s*:\s*['"](?:read|change)['"]/.test(lookahead)) continue;
      methods.add(name);
      const dot = name.indexOf('.');
      if (dot > 0) domains.add(name.slice(0, dot));
    }
  }
  if (methods.size === 0) {
    errors.push('未能从 src/main/rpc/*.ts 解析出任何已注册 RPC 方法');
  }
  return { methods, domains };
}

function sameSequence(a, b) {
  if (a.length !== b.length) return false;
  return a.every((value, index) => value === b[index]);
}

function checkLayerSlotsDoc(docText, docLabel, layerSlots, errors) {
  const countMatches = [...docText.matchAll(/(\d+)\s*层原生(?:视窗|视图)(?:槽位|栈)/g)];
  if (countMatches.length === 0) {
    errors.push(`${docLabel} 未声明原生视窗槽位层数（期望 ${layerSlots.length} 层）`);
  } else {
    for (const match of countMatches) {
      const declared = Number(match[1]);
      if (declared !== layerSlots.length) {
        const lineNo = lineNumberOf(docText, match.index ?? 0);
        errors.push(`${docLabel}:${lineNo} 声明 "${match[0]}" 与 LAYER_SLOTS 实际长度 ${layerSlots.length} 不一致`);
      }
    }
  }

  const chains = [];
  for (const match of docText.matchAll(/`([a-zA-Z][\w]*(?:\s*→\s*[a-zA-Z][\w]*)+)`/g)) {
    const tokens = match[1].split(/\s*→\s*/).map((token) => token.trim());
    if (tokens.includes(layerSlots[0]) || tokens.some((token) => layerSlots.includes(token))) {
      chains.push({ tokens, lineNo: lineNumberOf(docText, match.index ?? 0) });
    }
  }
  if (chains.length === 0) {
    errors.push(`${docLabel} 缺少层槽顺序声明（期望: ${layerSlots.join(' → ')}）`);
    return;
  }
  for (const { tokens, lineNo } of chains) {
    if (!sameSequence(tokens, layerSlots)) {
      errors.push(
        `${docLabel}:${lineNo} 层槽顺序 [${tokens.join(', ')}] 与 LAYER_SLOTS [${layerSlots.join(', ')}] 不一致`,
      );
    }
  }
}

function checkSkinColorKeysDoc(docText, docLabel, skinColorKeys, { pattern, description }, errors) {
  const matches = [...docText.matchAll(pattern)];
  if (matches.length === 0) {
    errors.push(`${docLabel} 未声明皮肤色键数量（期望 ${skinColorKeys.length} ${description}）`);
  } else {
    for (const match of matches) {
      const declared = Number(match[1]);
      if (declared !== skinColorKeys.length) {
        const lineNo = lineNumberOf(docText, match.index ?? 0);
        errors.push(
          `${docLabel}:${lineNo} 声明 "${match[0]}" 与 SKIN_COLOR_KEYS 实际长度 ${skinColorKeys.length} 不一致`,
        );
      }
    }
  }

  const sourceSet = new Set(skinColorKeys);
  const candidateLists = [];
  for (const match of docText.matchAll(/`([a-zA-Z][a-zA-Z0-9]*)`(?:\s*[、,，]\s*`([a-zA-Z][a-zA-Z0-9]*)`){2,}/g)) {
    const tokens = [...match[0].matchAll(/`([a-zA-Z][a-zA-Z0-9]*)`/g)].map((item) => item[1]);
    if (tokens.some((token) => sourceSet.has(token))) {
      candidateLists.push({ tokens, lineNo: lineNumberOf(docText, match.index ?? 0) });
    }
  }
  if (candidateLists.length === 0) {
    errors.push(`${docLabel} 未完整列出 SKIN_COLOR_KEYS 色键名（期望: ${skinColorKeys.join(', ')}）`);
    return;
  }
  for (const { tokens, lineNo } of candidateLists) {
    const docSet = new Set(tokens);
    const missing = skinColorKeys.filter((key) => !docSet.has(key));
    const extra = [...docSet].filter((key) => !sourceSet.has(key));
    const duplicates = tokens.filter((key, index) => tokens.indexOf(key) !== index);
    if (missing.length > 0 || extra.length > 0 || duplicates.length > 0) {
      const parts = [];
      if (missing.length > 0) parts.push(`缺失: ${missing.join(', ')}`);
      if (extra.length > 0) parts.push(`多余/未知: ${extra.join(', ')}`);
      if (duplicates.length > 0) parts.push(`重复: ${[...new Set(duplicates)].join(', ')}`);
      errors.push(
        `${docLabel}:${lineNo} 列出的 SKIN_COLOR_KEYS 键名集合与 src/shared/skin.ts 不一致（${parts.join('；')}）`,
      );
    }
  }
}

function normalizePathCandidate(raw) {
  const firstToken = raw.trim().split(/\s+/)[0] ?? '';
  let candidate = firstToken.replace(/[,;:.)]+$/, '');
  if (!candidate) return null;
  if (
    candidate.startsWith('http://') ||
    candidate.startsWith('https://') ||
    candidate.startsWith('mailto:') ||
    candidate.startsWith('file://') ||
    candidate.startsWith('warren-plugin:') ||
    candidate.startsWith('#') ||
    candidate.startsWith('/') ||
    candidate.startsWith('~') ||
    candidate.startsWith('@') ||
    candidate.startsWith('$') ||
    candidate.startsWith('-') ||
    candidate.startsWith('node_modules/')
  ) {
    return null;
  }
  candidate = candidate.split('#')[0].replace(/:\d+(?:-\d+)?$/, '');
  if (
    !candidate ||
    SKIP_EXACT_TOKENS.has(candidate) ||
    candidate.includes('*') ||
    candidate.includes('<') ||
    candidate.includes('>') ||
    candidate.includes('{') ||
    candidate.includes('}') ||
    candidate.includes('…') ||
    candidate.includes('...') ||
    candidate.includes('=') ||
    candidate.includes('(') ||
    candidate.includes(')') ||
    candidate.includes("'") ||
    candidate.includes('"') ||
    candidate.startsWith('plugin-data/')
  ) {
    return null;
  }
  if (candidate.startsWith('./') || candidate.startsWith('../')) {
    return candidate;
  }
  if (candidate.endsWith('/')) {
    return KNOWN_ROOT_DIRS.some((prefix) => candidate.startsWith(prefix)) ? candidate : null;
  }
  if (KNOWN_ROOT_DIRS.some((prefix) => candidate.startsWith(prefix))) {
    return candidate;
  }
  if (candidate.includes('/')) {
    const lastSeg = candidate.slice(candidate.lastIndexOf('/') + 1);
    return lastSeg && REL_SUBPATH_EXT_RE.test(lastSeg) ? candidate : null;
  }
  if (/^\.[a-z0-9]+$/i.test(candidate)) {
    return null;
  }
  if (FILE_EXT_RE.test(candidate)) {
    return candidate;
  }
  return null;
}

function unwrapAngleBrackets(rawTarget) {
  const trimmed = rawTarget.trim();
  if (trimmed.startsWith('<') && trimmed.endsWith('>')) {
    const inner = trimmed.slice(1, -1);
    if (!inner || /\s/.test(inner) || inner.includes('<') || inner.includes('>')) {
      return null;
    }
    return inner;
  }
  return trimmed;
}

function collectDocPaths(docText, docRelPath) {
  const refs = new Set();
  const isRootDoc = path.dirname(docRelPath) === '.';
  const cleaned = stripHtmlCommentsPreserveLines(docText);
  for (const match of cleaned.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
    const unwrapped = unwrapAngleBrackets(match[1]);
    if (!unwrapped) continue;
    const normalized = normalizePathCandidate(unwrapped);
    if (normalized) refs.add(normalized);
  }
  for (const match of cleaned.matchAll(/`([^`\n]+)`/g)) {
    const raw = match[1].trim();
    if (raw.startsWith('warren ')) continue;
    const normalized = normalizePathCandidate(raw);
    if (!normalized) continue;
    if (
      isRootDoc &&
      !normalized.includes('/') &&
      !['AGENTS.md', 'package.json', 'tsconfig.json', 'tsconfig.check.json', 'vite.renderer.config.mjs'].includes(
        normalized,
      )
    ) {
      continue;
    }
    refs.add(normalized);
  }
  return [...refs];
}

function checkReferencedPaths(rootDir, docText, docRelPath, errors) {
  const refs = collectDocPaths(docText, docRelPath);
  const docDir = path.resolve(rootDir, path.dirname(docRelPath));
  let checked = 0;
  for (const ref of refs) {
    checked += 1;
    const rootCandidate = path.resolve(rootDir, ref);
    const relativeCandidate = path.resolve(docDir, ref);
    const rootInside = isPathInsideRoot(rootDir, rootCandidate);
    const relativeInside = isPathInsideRoot(rootDir, relativeCandidate);

    if (KNOWN_ROOT_DIRS.some((prefix) => ref.startsWith(prefix))) {
      if (!rootInside) {
        errors.push(`${docRelPath} 引用了越出仓库根目录的路径: ${ref}`);
      } else if (!existsSync(rootCandidate)) {
        errors.push(`${docRelPath} 引用了不存在的路径: ${ref}`);
      }
      continue;
    }

    if (ref.startsWith('./') || ref.startsWith('../')) {
      if (!relativeInside) {
        errors.push(`${docRelPath} 引用了越出仓库根目录的相对路径: ${ref}`);
      } else if (!existsSync(relativeCandidate)) {
        errors.push(`${docRelPath} 引用了不存在的相对路径: ${ref}`);
      }
      continue;
    }

    if (!rootInside && !relativeInside) {
      errors.push(`${docRelPath} 引用了越出仓库根目录的路径: ${ref}`);
      continue;
    }
    const rootOk = rootInside && existsSync(rootCandidate);
    const relOk = relativeInside && existsSync(relativeCandidate);
    if (!rootOk && !relOk) {
      errors.push(`${docRelPath} 引用了不存在的路径: ${ref}`);
    }
  }
  return checked;
}

function checkCliMentions(docText, docLabel, cli, errors) {
  for (const match of docText.matchAll(/`warren\s+([a-z][a-z0-9-]*)(?:\s+([a-z][a-z0-9-]*))?(?:\s|`|#|$)/g)) {
    const first = match[1];
    const second = match[2];
    const lineNo = lineNumberOf(docText, match.index ?? 0);
    if (cli.topLevel.has(first)) continue;
    const groupSubs = cli.subs.get(first);
    if (!groupSubs) {
      errors.push(`${docLabel}:${lineNo} 引用了未知 CLI 命令: warren ${first}`);
      continue;
    }
    if (second && !groupSubs.has(second)) {
      errors.push(`${docLabel}:${lineNo} 引用了未知 CLI 子命令: warren ${first} ${second}`);
    }
  }
}

function splitShellCommandTokens(commandSegment) {
  const tokens = [];
  let current = '';
  let quote = null;
  let escaping = false;
  for (let i = 0; i < commandSegment.length; i += 1) {
    const ch = commandSegment[i];
    if (escaping) {
      current += ch;
      escaping = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaping = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '|' || ch === ';' || ch === ')' || ch === '>' || ch === '#') {
      break;
    }
    if (ch === '&' && commandSegment[i + 1] === '&') {
      break;
    }
    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current) tokens.push(current);
  return tokens;
}

function validateWarrenCommandFlags(segment, docRelPath, lineNo, cli, errors) {
  const tokens = splitShellCommandTokens(segment);
  if (tokens[0] !== 'warren') return 0;
  const args = tokens.slice(1);
  if (args.length === 0) return 0;

  let group = null;
  const flags = [];
  for (const token of args) {
    if (token === '--') break;
    if (token.startsWith('--')) {
      const flagMatch = token.match(/^--([a-z][a-z0-9-]*)(?:=.*)?$/);
      if (flagMatch) flags.push(flagMatch[1]);
      continue;
    }
    if (token.startsWith('-')) continue;
    if (group === null) {
      group = token;
    }
  }
  if (flags.length === 0) return 0;

  const hasSkill = flags.includes('skill');
  const hasVersion = flags.includes('version');
  let allowed;
  if (hasSkill) {
    allowed = cli.skillFlags;
  } else if (hasVersion && group === null) {
    allowed = new Set(['version', 'v', 'json', 'help', 'h']);
  } else if (group !== null && cli.groupFlags.has(group)) {
    allowed = new Set([...cli.globalFlags, ...cli.groupFlags.get(group)]);
  } else {
    allowed = cli.globalFlags;
  }

  for (const flag of flags) {
    if (!allowed.has(flag)) {
      const contextLabel = group ? `warren ${group}` : 'warren';
      errors.push(`${docRelPath}:${lineNo} 引用了不存在的 CLI flag: --${flag}（${contextLabel}）`);
    }
  }
  return flags.length;
}

function checkCliFlagsInDoc(docText, docRelPath, cli, errors) {
  const lines = docText.split(/\r?\n/);
  let inFence = false;
  let fenceShell = false;
  let heredocEnd = null;
  let checkedFlags = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    const lineNo = i + 1;
    const trimmed = raw.trim();

    if (heredocEnd !== null) {
      if (trimmed === heredocEnd) heredocEnd = null;
      continue;
    }

    const fenceMatch = trimmed.match(/^```([a-zA-Z0-9_-]*)/);
    if (fenceMatch) {
      if (!inFence) {
        inFence = true;
        const lang = fenceMatch[1].toLowerCase();
        fenceShell = lang === 'bash' || lang === 'sh' || lang === 'shell' || lang === 'zsh';
      } else {
        inFence = false;
        fenceShell = false;
      }
      continue;
    }

    if (inFence) {
      if (!fenceShell || !trimmed || trimmed.startsWith('#')) continue;
      const heredocMatch = trimmed.match(/<<'?([A-Z_][A-Z0-9_]*)'?\s*$/);
      if (heredocMatch) heredocEnd = heredocMatch[1];
      for (const match of raw.matchAll(/(?:^|[$(|;&\s])(warren\s+[^)\n]*)/g)) {
        checkedFlags += validateWarrenCommandFlags(match[1], docRelPath, lineNo, cli, errors);
      }
      continue;
    }

    for (const inlineMatch of raw.matchAll(/`([^`\n]+)`/g)) {
      const snippet = inlineMatch[1].trim();
      if (/^warren\s+/.test(snippet)) {
        checkedFlags += validateWarrenCommandFlags(snippet, docRelPath, lineNo, cli, errors);
      }
    }
  }
  return checkedFlags;
}

function checkRpcMentionsInDoc(docText, docRelPath, rpcMethods, rpcDomains, permissions, errors) {
  const lines = docText.split(/\r?\n/);
  let checked = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const lineNo = i + 1;

    for (const callMatch of line.matchAll(/\bwarren\s+call\s+([a-zA-Z][a-zA-Z0-9._-]*)/g)) {
      const method = callMatch[1];
      if (method.startsWith('host.') || method.startsWith('<')) continue;
      checked += 1;
      if (!rpcMethods.has(method)) {
        errors.push(`${docRelPath}:${lineNo} 引用了不存在的 RPC 方法: ${method}（warren call）`);
      }
    }

    for (const tickMatch of line.matchAll(/`([a-z][a-zA-Z0-9]*\.[a-zA-Z][a-zA-Z0-9.]*)`/g)) {
      const token = tickMatch[1];
      if (token.startsWith('host.')) continue;
      if (permissions.has(token)) continue;
      if (NON_RPC_EXT_RE.test(token)) continue;
      const prefix = token.slice(0, token.indexOf('.'));
      if (!rpcDomains.has(prefix)) continue;
      checked += 1;
      if (!rpcMethods.has(token)) {
        errors.push(`${docRelPath}:${lineNo} 引用了不存在的 RPC 方法名: ${token}`);
      }
    }
  }
  return checked;
}

function checkSettingsRegistry(rootDir, errors) {
  const registryRel = 'src/renderer/features/settings/settings-registry.ts';
  const registryPath = path.join(rootDir, registryRel);
  const registrySource = readUtf8(registryPath, registryRel, errors);
  if (registrySource === null) return 0;

  const sectionsMatch = registrySource.match(/export\s+const\s+BUILTIN_SECTION_TITLES[^=]*=\s*\{([\s\S]*?)\n\};/);
  const validSections = new Set();
  if (sectionsMatch) {
    for (const entry of sectionsMatch[1].matchAll(/^\s*([a-z][a-z0-9-]*)\s*:/gm)) {
      validSections.add(entry[1]);
    }
  } else {
    errors.push(`${registryRel} 无法解析 BUILTIN_SECTION_TITLES`);
  }

  const registryMatch = registrySource.match(/export\s+const\s+SETTINGS_CONTROL_REGISTRY[^=]*=\s*\[([\s\S]*?)\n\];/);
  if (!registryMatch) {
    errors.push(`${registryRel} 无法解析 SETTINGS_CONTROL_REGISTRY`);
    return 0;
  }

  const arrayBody = registryMatch[1];
  const arrayStartOffset = (registryMatch.index ?? 0) + registryMatch[0].indexOf(arrayBody);
  const entries = [];
  const seenIds = new Map();

  for (const blockMatch of arrayBody.matchAll(/\{([^{}]+)\}/g)) {
    const body = blockMatch[1];
    const idMatch = body.match(/\bid\s*:\s*['"]([^'"]+)['"]/);
    if (!idMatch) continue;
    const id = idMatch[1];
    const sectionMatch = body.match(/\bsection(?:Id)?\s*:\s*['"]([^'"]+)['"]/);
    const section = sectionMatch?.[1] ?? '';
    const optional = /\boptional\s*:\s*true\b/.test(body);
    const lineNo = lineNumberOf(registrySource, arrayStartOffset + (blockMatch.index ?? 0) + (idMatch.index ?? 0));
    entries.push({ id, section, optional, lineNo });

    if (seenIds.has(id)) {
      errors.push(`${registryRel}:${lineNo} 存在重复设置控件 id: ${id}（首次定义于第 ${seenIds.get(id)} 行）`);
    } else {
      seenIds.set(id, lineNo);
    }
    if (validSections.size > 0 && !validSections.has(section)) {
      errors.push(`${registryRel}:${lineNo} 设置控件 ${id} 引用了未知 section: ${section || '(missing)'}`);
    }
  }

  if (entries.length === 0) {
    errors.push(`${registryRel} SETTINGS_CONTROL_REGISTRY 解析结果为空`);
    return 0;
  }

  const settingsDir = path.join(rootDir, 'src', 'renderer', 'features', 'settings');
  const tsxFiles = existsSync(settingsDir) ? readdirSync(settingsDir).filter((name) => name.endsWith('.tsx')) : [];
  const tsxContents = tsxFiles.map((name) => ({
    name,
    text: readFileSync(path.join(settingsDir, name), 'utf8'),
  }));

  for (const entry of entries) {
    const escapedId = entry.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const directAttrRe = new RegExp(
      `data-setting-id\\s*=\\s*(?:["']${escapedId}["']|\\{\\s*["']${escapedId}["']\\s*\\})`,
    );
    const metaConstRe = new RegExp(`const\\s+([A-Za-z0-9_]+)\\s*=\\s*getSettingMeta\\(\\s*['"]${escapedId}['"]\\s*\\)`);
    let mounted = false;
    let referenced = false;

    for (const { text } of tsxContents) {
      if (directAttrRe.test(text)) {
        mounted = true;
        referenced = true;
        break;
      }
      const constMatch = text.match(metaConstRe);
      if (constMatch) {
        referenced = true;
        const varAttrRe = new RegExp(`data-setting-id\\s*=\\s*\\{\\s*${constMatch[1]}\\.id\\s*\\}`);
        if (varAttrRe.test(text)) {
          mounted = true;
          break;
        }
      }
      if (text.includes(`'${entry.id}'`) || text.includes(`"${entry.id}"`)) {
        referenced = true;
      }
    }

    if (!entry.optional && !mounted) {
      errors.push(
        `${registryRel}:${entry.lineNo} 非可选设置控件 ${entry.id} 未在 src/renderer/features/settings/*.tsx 中挂载 data-setting-id`,
      );
    } else if (entry.optional && !referenced) {
      errors.push(
        `${registryRel}:${entry.lineNo} 可选设置控件 ${entry.id} 未在 src/renderer/features/settings/*.tsx 中被引用`,
      );
    }
  }

  return entries.length;
}

function checkCiSigningGate(rootDir, errors) {
  const ciRel = '.github/workflows/ci.yml';
  const ciText = readUtf8(path.join(rootDir, ciRel), ciRel, errors);
  if (ciText === null) return;

  const hasTagGuard = /if:\s*startsWith\(github\.ref,\s*'refs\/tags\/v'\)/.test(ciText);
  if (!hasTagGuard) {
    errors.push(`${ciRel} 缺少 v* 正式发版条件守卫 (if: startsWith(github.ref, 'refs/tags/v'))`);
  }

  const requiredTokens = [
    { pattern: /for\s+var\s+in[^\n]*\bAPPLE_ID\b|\[ -z "\$\{?APPLE_ID/, label: 'APPLE_ID 硬断言' },
    { pattern: /for\s+var\s+in[^\n]*\bAPPLE_TEAM_ID\b|\[ -z "\$\{?APPLE_TEAM_ID/, label: 'APPLE_TEAM_ID 硬断言' },
    { pattern: /codesign\s+--verify\s+--deep\s+--strict/, label: 'codesign --verify --deep --strict' },
    { pattern: /\bstapler\s+validate\b/, label: 'stapler validate' },
    { pattern: /\bspctl\b/, label: 'spctl' },
  ];

  // 提取全部 steps 中的 v* 分支块，确保断言落在正式发版步骤内而非注释或 env 块
  const stepChunks = ciText.split(/\n\s+-\s+name:/).slice(1);
  const vTagStepsText = stepChunks
    .filter((chunk) => /if:\s*startsWith\(github\.ref,\s*'refs\/tags\/v'\)/.test(chunk))
    .join('\n');
  const scopeText = vTagStepsText || '';

  for (const { pattern, label } of requiredTokens) {
    if (!pattern.test(scopeText)) {
      errors.push(`${ciRel} 的 v* 正式发版步骤缺少必需签名公证硬门: ${label}`);
    }
  }
}

function checkConflictPhrases(docText, docRelPath, errors) {
  for (const rule of FORBIDDEN_CONFLICT_PATTERNS) {
    for (const match of docText.matchAll(rule.pattern)) {
      const lineNo = lineNumberOf(docText, match.index ?? 0);
      errors.push(`${docRelPath}:${lineNo} ${rule.message}（命中: "${match[0]}"）`);
    }
  }
}

function checkAgentsForbiddenPhrases(agentsText, docLabel, errors) {
  for (const rule of FORBIDDEN_AGENTS_PATTERNS) {
    for (const match of agentsText.matchAll(rule.pattern)) {
      const lineNo = lineNumberOf(agentsText, match.index ?? 0);
      errors.push(`${rule.message}（${docLabel}:${lineNo}）`);
    }
  }
  const lines = agentsText.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!/\bsuperellipse\b/i.test(line)) continue;
    if (/superellipse\s*\(\s*[\d.]+\s*\)/i.test(line) || /corner-shape\s*:\s*superellipse/i.test(line)) continue;
    if (!/(不使用|禁用|禁止|不要|无)/.test(line)) {
      errors.push(`${docLabel}:${i + 1} 出现未明确否定的 "superellipse" 表述（权威为标准圆弧圆角）`);
    }
  }
}

function checkRelativeMarkdownLinks(rootDir, docText, docRelPath, errors) {
  const docDir = path.resolve(rootDir, path.dirname(docRelPath));
  const lines = stripHtmlCommentsPreserveLines(docText).split(/\r?\n/);
  /** @type {string | null} */
  let fenceMarker = null;
  let checked = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i];
    const lineNo = i + 1;
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(rawLine);
    if (fenceMatch) {
      const ch = fenceMatch[1][0];
      if (!fenceMarker) fenceMarker = ch;
      else if (fenceMarker === ch) fenceMarker = null;
      continue;
    }
    if (fenceMarker) continue;
    // 剥离行内代码片段，避免代码示例里的 [x](y) 被误当成真实文档链接
    const prose = rawLine.replace(/`[^`]*`/g, '');
    for (const match of prose.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
      const rawTarget = unwrapAngleBrackets(match[1]);
      if (
        !rawTarget ||
        rawTarget.startsWith('http://') ||
        rawTarget.startsWith('https://') ||
        rawTarget.startsWith('mailto:') ||
        rawTarget.startsWith('file://') ||
        rawTarget.startsWith('warren-plugin:') ||
        rawTarget.startsWith('#')
      ) {
        continue;
      }
      let target = rawTarget.split('#')[0].replace(/:\d+(?:-\d+)?$/, '');
      if (!target || target.includes('<') || target.includes('>')) continue;
      try {
        target = decodeURIComponent(target);
      } catch {
        // 保留原字符串并按路径校验
      }
      checked += 1;
      const resolved = path.resolve(docDir, target);
      if (!isPathInsideRoot(rootDir, resolved)) {
        errors.push(`${docRelPath}:${lineNo} 相对 Markdown 链接越出仓库根目录: ${rawTarget}`);
        continue;
      }
      if (!existsSync(resolved)) {
        errors.push(`${docRelPath}:${lineNo} 存在失效相对 Markdown 链接: ${rawTarget}`);
      }
    }
  }
  return checked;
}

export function validateDocContracts({ rootDir = process.cwd() } = {}) {
  const errors = [];
  const handoffPath = path.join(rootDir, 'docs', 'HANDOFF.md');
  const handoffArchivePath = path.join(rootDir, HANDOFF_ARCHIVE_REL);
  const designDocPath = path.join(rootDir, 'docs', 'ui-design-language.md');
  const docsReadmePath = path.join(rootDir, 'docs', 'README.md');
  const layerOrderPath = path.join(rootDir, 'src', 'main', 'ui', 'layer-order.ts');
  const skinPath = path.join(rootDir, 'src', 'shared', 'skin.ts');
  const permissionsPath = path.join(rootDir, 'src', 'shared', 'permissions.ts');
  const commandsPath = path.join(rootDir, 'bin', 'commands.mjs');

  const { agentsTexts, agentsBytes, totalAgentsLines, agentsFileCount } = checkLayeredAgents(rootDir, errors);
  const mainAgentsText = agentsTexts.get('src/main/AGENTS.md') ?? null;
  const rendererAgentsText = agentsTexts.get('src/renderer/AGENTS.md') ?? null;
  const handoffText = readUtf8(handoffPath, 'docs/HANDOFF.md', errors);
  const handoffArchiveText = readUtf8(handoffArchivePath, HANDOFF_ARCHIVE_REL, errors);
  const designDocText = readUtf8(designDocPath, 'docs/ui-design-language.md', errors);
  const docsReadmeText = readUtf8(docsReadmePath, 'docs/README.md', errors);
  const layerOrderSource = readUtf8(layerOrderPath, 'src/main/ui/layer-order.ts', errors);
  const skinSource = readUtf8(skinPath, 'src/shared/skin.ts', errors);
  const permissionsSource = readUtf8(permissionsPath, 'src/shared/permissions.ts', errors);
  const commandsSource = readUtf8(commandsPath, 'bin/commands.mjs', errors);

  for (const [agentsRel, text] of agentsTexts) {
    checkAgentsForbiddenPhrases(text, agentsRel, errors);
  }
  if (rendererAgentsText !== null && !/(标准圆弧|Standard Circular Arcs)/i.test(rendererAgentsText)) {
    errors.push('src/renderer/AGENTS.md 未明确声明基础几何使用标准圆弧圆角（Standard Circular Arcs）');
  }

  let handoffLines = 0;
  if (handoffText !== null) {
    handoffLines = countLogicalLines(handoffText);
    if (handoffLines > MAX_HANDOFF_LINES) {
      errors.push(`docs/HANDOFF.md:${handoffLines} 总行数 ${handoffLines} 超过上限 ${MAX_HANDOFF_LINES} 行`);
    }
  }
  if (handoffArchiveText !== null && handoffArchiveText.trim().length === 0) {
    errors.push(`${HANDOFF_ARCHIVE_REL} 内容为空，无法承接 HANDOFF 历史归档`);
  }

  const layerSlots =
    layerOrderSource !== null
      ? extractStringArray(
          layerOrderSource,
          /export\s+const\s+LAYER_SLOTS\s*=\s*\[([\s\S]*?)\]\s*as\s+const/,
          'src/main/ui/layer-order.ts LAYER_SLOTS',
          errors,
        )
      : null;

  if (layerSlots !== null) {
    if (mainAgentsText !== null) checkLayerSlotsDoc(mainAgentsText, 'src/main/AGENTS.md', layerSlots, errors);
    if (designDocText !== null) checkLayerSlotsDoc(designDocText, 'docs/ui-design-language.md', layerSlots, errors);
    if (handoffText !== null) checkLayerSlotsDoc(handoffText, 'docs/HANDOFF.md', layerSlots, errors);
  }

  const skinColorKeys =
    skinSource !== null
      ? extractStringArray(
          skinSource,
          /export\s+const\s+SKIN_COLOR_KEYS\s*=\s*\[([\s\S]*?)\]\s*as\s+const/,
          'src/shared/skin.ts SKIN_COLOR_KEYS',
          errors,
        )
      : null;

  if (skinColorKeys !== null) {
    if (rendererAgentsText !== null) {
      checkSkinColorKeysDoc(
        rendererAgentsText,
        'src/renderer/AGENTS.md',
        skinColorKeys,
        { pattern: /(\d+)\s*色(?:键|板)/g, description: '色键' },
        errors,
      );
    }
    if (designDocText !== null) {
      checkSkinColorKeysDoc(
        designDocText,
        'docs/ui-design-language.md',
        skinColorKeys,
        { pattern: /(\d+)\s*(?:色派生|色键|色板)/g, description: '色键' },
        errors,
      );
    }
    if (handoffText !== null) {
      checkSkinColorKeysDoc(
        handoffText,
        'docs/HANDOFF.md',
        skinColorKeys,
        { pattern: /(\d+)\s*色(?:键|板)/g, description: '色键' },
        errors,
      );
    }
  }

  const permissions = parsePermissions(permissionsSource, errors);
  const cli = commandsSource !== null ? parseCliCommands(commandsSource, errors) : null;
  if (cli !== null) {
    for (const [agentsRel, text] of agentsTexts) {
      checkCliMentions(text, agentsRel, cli, errors);
    }
    if (docsReadmeText !== null) checkCliMentions(docsReadmeText, 'docs/README.md', cli, errors);
  }

  const { methods: rpcMethods, domains: rpcDomains } = parseRegisteredRpcMethods(rootDir, errors);

  const docCache = new Map();
  const getDocText = (relPath) => {
    if (docCache.has(relPath)) return docCache.get(relPath);
    if (agentsTexts.has(relPath)) {
      const value = agentsTexts.get(relPath);
      docCache.set(relPath, value);
      return value;
    }
    if (relPath === 'docs/README.md') {
      docCache.set(relPath, docsReadmeText);
      return docsReadmeText;
    }
    if (relPath === 'docs/HANDOFF.md') {
      docCache.set(relPath, handoffText);
      return handoffText;
    }
    const text = readUtf8(path.join(rootDir, relPath), relPath, errors);
    docCache.set(relPath, text);
    return text;
  };

  let checkedCliFlags = 0;
  let checkedRpcRefs = 0;
  for (const relPath of CORE_CLI_AND_RPC_DOCS) {
    const text = getDocText(relPath);
    if (text === null) continue;
    if (cli !== null) checkedCliFlags += checkCliFlagsInDoc(text, relPath, cli, errors);
    if (rpcMethods.size > 0) {
      checkedRpcRefs += checkRpcMentionsInDoc(text, relPath, rpcMethods, rpcDomains, permissions, errors);
    }
  }

  for (const relPath of CONFLICT_CHECK_DOCS) {
    const text = getDocText(relPath);
    if (text === null) continue;
    checkConflictPhrases(text, relPath, errors);
  }

  const settingsControlCount = checkSettingsRegistry(rootDir, errors);
  checkCiSigningGate(rootDir, errors);
  const pluginContractStats = checkPluginSdkAndDependencyContracts(rootDir, errors);

  let checkedPaths = 0;
  for (const [agentsRel, text] of agentsTexts) {
    checkedPaths += checkReferencedPaths(rootDir, text, agentsRel, errors);
  }
  if (docsReadmeText !== null) checkedPaths += checkReferencedPaths(rootDir, docsReadmeText, 'docs/README.md', errors);

  let checkedLinks = 0;
  for (const relPath of RELATIVE_LINK_DOCS) {
    const text = getDocText(relPath);
    if (text === null) continue;
    checkedLinks += checkRelativeMarkdownLinks(rootDir, text, relPath, errors);
  }

  const npmScriptDocEntries = [
    ...[...agentsTexts.entries()].map(([relPath, text]) => ({ relPath, text })),
    { relPath: 'docs/HANDOFF.md', text: handoffText },
    { relPath: 'docs/README.md', text: docsReadmeText },
    ...CORE_CLI_AND_RPC_DOCS.map((relPath) => ({ relPath, text: getDocText(relPath) })),
  ];
  const checkedNpmScripts = checkNpmScriptMentions(rootDir, npmScriptDocEntries, errors);
  const checkedPrivacyFiles = checkPrivacyHygiene(rootDir, errors);

  return {
    ok: errors.length === 0,
    errors,
    stats: {
      agentsBytes,
      totalAgentsLines,
      agentsFileCount,
      handoffLines,
      layerSlotCount: layerSlots?.length ?? 0,
      skinColorKeyCount: skinColorKeys?.length ?? 0,
      cliTopLevelCount: cli?.topLevel.size ?? 0,
      cliGroupCount: cli?.subs.size ?? 0,
      checkedCliFlags,
      rpcMethodCount: rpcMethods.size,
      checkedRpcRefs,
      settingsControlCount,
      checkedLinks,
      checkedPaths,
      checkedNpmScripts,
      checkedPrivacyFiles,
      ...pluginContractStats,
    },
  };
}

function collectFilesByExt(dir, exts, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectFilesByExt(full, exts, out);
    } else if (entry.isFile() && exts.some((ext) => entry.name.endsWith(ext))) {
      out.push(full);
    }
  }
  return out;
}

function extractModuleSpecifiers(source) {
  // 剥离块注释与单行注释，避免注释里示例文字触发误报
  const stripped = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  const specs = [];
  const patterns = [
    /^[ \t]*(?:import|export)\s+(?:type\s+)?(?:[^'";\n]*?\s+from\s+)?['"]([^'"]+)['"]/gm,
    /^[ \t]*(?:import|export)\s+(?:type\s+)?\{[\s\S]*?\}\s+from\s+['"]([^'"]+)['"]/gm,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];
  for (const re of patterns) {
    for (const match of stripped.matchAll(re)) {
      specs.push(match[1]);
    }
  }
  return [...new Set(specs)];
}

function parseCapabilityKeysFromSource(rootDir, errors) {
  const apiDir = path.join(rootDir, 'src', 'main', 'plugins', 'api');
  if (!existsSync(apiDir)) return new Set();
  const keys = new Set();
  for (const file of readdirSync(apiDir).sort()) {
    if (!file.endsWith('.ts') || file === 'index.ts' || file === 'types.ts') continue;
    const text = readFileSync(path.join(apiDir, file), 'utf8');
    for (const match of text.matchAll(
      /^\s+'([a-z][a-zA-Z0-9]*(?:\.[a-zA-Z0-9]+)+)'\s*:\s*(?:\{|cdpRead\(|cdpWrite\()/gm,
    )) {
      keys.add(match[1]);
    }
  }
  if (keys.size === 0) {
    errors.push('未能从 src/main/plugins/api/*.ts 解析出任何 CapabilitySpec 方法');
  }
  return keys;
}

function parsePluginHostReadMethodsFromSource(rootDir) {
  const sharedPath = path.join(rootDir, 'src', 'shared', 'plugin-host-api.ts');
  if (!existsSync(sharedPath)) return new Set();
  const text = readFileSync(sharedPath, 'utf8');
  const match = text.match(/export\s+const\s+PLUGIN_HOST_READ_METHODS\s*=\s*\[([\s\S]*?)\]\s*as\s+const/);
  if (!match) return new Set();
  const out = new Set();
  for (const item of match[1].matchAll(/['"]([^'"]+)['"]/g)) out.add(item[1]);
  return out;
}

function parseInterfaceMethodPaths(source, interfaceName) {
  const marker = `export interface ${interfaceName} {`;
  const start = source.indexOf(marker);
  if (start < 0) return null;
  let depth = 0;
  let bodyStart = -1;
  let bodyEnd = -1;
  for (let i = start + marker.length - 1; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '{') {
      if (depth === 0) bodyStart = i + 1;
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        bodyEnd = i;
        break;
      }
    }
  }
  if (bodyStart < 0 || bodyEnd < 0) return null;
  const body = source.slice(bodyStart, bodyEnd);
  const paths = new Set();
  const stack = [];
  const lines = body.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('//') || line.startsWith('*') || line.startsWith('/*')) continue;
    const isNamespaceDepth = stack.every((item) => item !== '__anon__');
    const openNs = /^([a-zA-Z0-9_]+)\s*:\s*\{(?:\s*\/\/.*)?$/.exec(line);
    if (openNs && isNamespaceDepth) {
      stack.push(openNs[1]);
      continue;
    }
    const methodMatch = /^([a-zA-Z0-9_]+)\s*\(/.exec(line);
    if (methodMatch && stack.length > 0 && isNamespaceDepth) {
      paths.add([...stack, methodMatch[1]].join('.'));
    }
    // 严格按字符更新括号栈（支持单行内嵌 `{ ... }` 返回类型与多行参数对象）
    for (const ch of line) {
      if (ch === '{') stack.push('__anon__');
      else if (ch === '}' && stack.length > 0) stack.pop();
    }
  }
  return paths;
}

function readmeMentionsHostMethod(readmeText, key) {
  const parts = key.split('.');
  const leaf = parts.at(-1);
  if (!leaf) return false;
  if (readmeText.includes(`host.${key}`) || readmeText.includes(key)) return true;
  // 匹配 `host.<ns>.{a, b, c}` 或 `<ns>.{a, b, c}` 紧凑命名空间列表
  const ns = parts.slice(0, -1).join('.');
  const nsEscaped = ns.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const groupRe = new RegExp(`(?:host\\.)?${nsEscaped}\\.\\{([^}]+)\\}`, 'g');
  for (const match of readmeText.matchAll(groupRe)) {
    const items = match[1].split(',').map((item) => item.trim());
    if (items.includes(leaf)) return true;
  }
  return false;
}

function parsePluginUiRuntimeKeys(pluginUiSource) {
  const marker = 'export const PLUGIN_UI = Object.freeze({';
  const start = pluginUiSource.indexOf(marker);
  if (start < 0) return null;
  const end = pluginUiSource.indexOf('} as const);', start + marker.length);
  if (end < 0) return null;
  const body = pluginUiSource.slice(start + marker.length, end);
  const keys = new Set();
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('//') || line.startsWith('/*') || line.startsWith('*')) continue;
    const match = /^([A-Za-z_][A-Za-z0-9_]*)\s*(?::|,|$)/.exec(line);
    if (match) keys.add(match[1]);
  }
  return keys;
}

function parseInterfaceTopLevelKeys(source, interfaceName) {
  const marker = `export interface ${interfaceName} {`;
  const start = source.indexOf(marker);
  if (start < 0) return null;
  let depth = 0;
  let bodyStart = -1;
  let bodyEnd = -1;
  for (let i = start + marker.length - 1; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '{') {
      if (depth === 0) bodyStart = i + 1;
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        bodyEnd = i;
        break;
      }
    }
  }
  if (bodyStart < 0 || bodyEnd < 0) return null;
  const body = source.slice(bodyStart, bodyEnd);
  const keys = new Set();
  let braceDepth = 0;
  let parenDepth = 0;
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('//') || line.startsWith('/*') || line.startsWith('*')) continue;
    if (braceDepth === 0 && parenDepth === 0 && !line.startsWith('[')) {
      const match = /^([A-Za-z_][A-Za-z0-9_]*)\??\s*[:(]/.exec(line);
      if (match) keys.add(match[1]);
    }
    for (const ch of line) {
      if (ch === '{') braceDepth += 1;
      else if (ch === '}' && braceDepth > 0) braceDepth -= 1;
      else if (ch === '(') parenDepth += 1;
      else if (ch === ')' && parenDepth > 0) parenDepth -= 1;
    }
  }
  return keys;
}

function checkPluginSdkAndDependencyContracts(rootDir, errors) {
  const capKeys = parseCapabilityKeysFromSource(rootDir, errors);
  const hostReadKeys = parsePluginHostReadMethodsFromSource(rootDir);
  const sdkPath = path.join(rootDir, 'packages', 'plugin-sdk', 'index.d.ts');
  const readmePath = path.join(rootDir, 'plugins', 'README.md');

  let checkedCaps = 0;
  let checkedHostReads = 0;

  if (capKeys.size > 0 && existsSync(sdkPath)) {
    const sdkSource = readFileSync(sdkPath, 'utf8');
    const sdkHostMethods = parseInterfaceMethodPaths(sdkSource, 'PluginHost') ?? new Set();
    for (const key of capKeys) {
      checkedCaps += 1;
      if (!sdkHostMethods.has(key)) {
        errors.push(`packages/plugin-sdk/index.d.ts 缺少 PluginHost 方法: ${key}（与 createCapabilitySpecs 漂移）`);
      }
    }
    for (const key of sdkHostMethods) {
      if (!capKeys.has(key)) {
        errors.push(`packages/plugin-sdk/index.d.ts 声明了未实现的 PluginHost 方法: ${key}`);
      }
    }
  }

  if (capKeys.size > 0 && existsSync(readmePath)) {
    const readmeText = readFileSync(readmePath, 'utf8');
    for (const key of capKeys) {
      if (!readmeMentionsHostMethod(readmeText, key)) {
        errors.push(`plugins/README.md 未提及 host API 方法: ${key}`);
      }
    }
  }

  if (hostReadKeys.size > 0 && existsSync(sdkPath)) {
    const sdkSource = readFileSync(sdkPath, 'utf8');
    const sdkHostReadMethods = parseInterfaceMethodPaths(sdkSource, 'PluginHostApi') ?? new Set();
    for (const key of hostReadKeys) {
      checkedHostReads += 1;
      if (!sdkHostReadMethods.has(key)) {
        errors.push(
          `packages/plugin-sdk/index.d.ts 缺少 PluginHostApi 方法: ${key}（与 PLUGIN_HOST_READ_METHODS 漂移）`,
        );
      }
    }
    for (const key of sdkHostReadMethods) {
      if (!hostReadKeys.has(key)) {
        errors.push(`packages/plugin-sdk/index.d.ts 声明了未白名单化的 PluginHostApi 方法: ${key}`);
      }
    }
  }

  if (hostReadKeys.size > 0 && existsSync(readmePath)) {
    const readmeText = readFileSync(readmePath, 'utf8');
    for (const key of hostReadKeys) {
      if (!readmeText.includes(key)) {
        errors.push(`plugins/README.md 未提及 app.host 只读方法: ${key}`);
      }
    }
  }

  // ①b PLUGIN_UI 运行时导出键集合 ↔ packages/plugin-sdk/index.d.ts PluginUi 接口键集合一致性守门
  const pluginUiPath = path.join(rootDir, 'src', 'renderer', 'lib', 'plugin-ui.ts');
  let checkedPluginUiKeys = 0;
  if (existsSync(pluginUiPath) && existsSync(sdkPath)) {
    const pluginUiKeys = parsePluginUiRuntimeKeys(readFileSync(pluginUiPath, 'utf8'));
    const sdkUiKeys = parseInterfaceTopLevelKeys(readFileSync(sdkPath, 'utf8'), 'PluginUi');
    if (!pluginUiKeys || pluginUiKeys.size === 0) {
      errors.push('未能从 src/renderer/lib/plugin-ui.ts 解析出 PLUGIN_UI 导出键集合');
    } else if (!sdkUiKeys || sdkUiKeys.size === 0) {
      errors.push('未能从 packages/plugin-sdk/index.d.ts 解析出 PluginUi 接口键集合');
    } else {
      checkedPluginUiKeys = pluginUiKeys.size;
      for (const key of pluginUiKeys) {
        if (!sdkUiKeys.has(key)) {
          errors.push(`packages/plugin-sdk/index.d.ts PluginUi 缺少 PLUGIN_UI 已导出项: ${key}`);
        }
      }
      for (const key of sdkUiKeys) {
        if (!pluginUiKeys.has(key)) {
          errors.push(`packages/plugin-sdk/index.d.ts PluginUi 声明了 PLUGIN_UI 未导出项: ${key}`);
        }
      }
    }
  }

  // ② 静态扫描 bin/**/*.{mjs,js,cjs}：严禁任何第三方包依赖（仅准 node:* 与 bin/ 内相对路径）
  const binDir = path.join(rootDir, 'bin');
  const binFiles = collectFilesByExt(binDir, ['.mjs', '.js', '.cjs']);
  for (const file of binFiles) {
    const rel = path.relative(rootDir, file).replace(/\\/g, '/');
    const source = readFileSync(file, 'utf8');
    for (const spec of extractModuleSpecifiers(source)) {
      if (spec.startsWith('node:')) continue;
      if (spec.startsWith('./') || spec.startsWith('../')) {
        const resolved = path.resolve(path.dirname(file), spec);
        const relToBin = path.relative(binDir, resolved);
        if (relToBin.startsWith('..') || path.isAbsolute(relToBin)) {
          errors.push(`${rel} 禁止相对导入 bin/ 目录外模块: ${spec}`);
        }
        continue;
      }
      errors.push(`${rel} 禁止引入第三方包依赖: ${spec}（bin/**/*.{mjs,js,cjs} 须保持 100% 零第三方依赖）`);
    }
  }

  // ③ 静态扫描 src/renderer/** 与 src/shared/**：严禁导入 ajv / undici / chokidar
  const forbiddenHeavyPkgs = new Set(['ajv', 'undici', 'chokidar']);
  for (const dirRel of ['src/renderer', 'src/shared']) {
    const targetDir = path.join(rootDir, dirRel);
    const files = collectFilesByExt(targetDir, ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs']);
    for (const file of files) {
      const rel = path.relative(rootDir, file).replace(/\\/g, '/');
      const source = readFileSync(file, 'utf8');
      for (const spec of extractModuleSpecifiers(source)) {
        const pkgName = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0];
        if (forbiddenHeavyPkgs.has(pkgName)) {
          errors.push(`${rel} 禁止导入主进程专用依赖: ${spec}（守护渲染层体积与 CSP）`);
        }
      }
    }
  }

  return {
    checkedPluginCapabilities: checkedCaps,
    checkedPluginHostReads: checkedHostReads,
    checkedPluginUiKeys,
    checkedBinFiles: binFiles.length,
  };
}

function main() {
  const result = validateDocContracts({ rootDir: process.cwd() });
  if (!result.ok) {
    console.error(`文档契约校验失败（${result.errors.length} 项）：`);
    for (const err of result.errors) {
      console.error(`- ${err}`);
    }
    process.exit(1);
  }
  const {
    agentsBytes,
    totalAgentsLines,
    agentsFileCount,
    handoffLines,
    layerSlotCount,
    skinColorKeyCount,
    cliTopLevelCount,
    cliGroupCount,
    checkedCliFlags,
    rpcMethodCount,
    checkedRpcRefs,
    settingsControlCount,
    checkedLinks,
    checkedPaths,
    checkedNpmScripts,
    checkedPrivacyFiles,
  } = result.stats;
  console.log(
    `文档契约校验通过: agents=${agentsFileCount}f/${totalAgentsLines}L (root=${agentsBytes}B/${MAX_AGENTS_BYTES}B), HANDOFF.md=${handoffLines}/${MAX_HANDOFF_LINES}L, layers=${layerSlotCount}, skinKeys=${skinColorKeyCount}, cli=${cliGroupCount}g/${cliTopLevelCount}t/${checkedCliFlags} flags, rpc=${rpcMethodCount} methods/${checkedRpcRefs} refs, settings=${settingsControlCount}, links=${checkedLinks}, paths=${checkedPaths}, npmScripts=${checkedNpmScripts}, privacyFiles=${checkedPrivacyFiles}`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
