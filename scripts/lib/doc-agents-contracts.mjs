import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

export const LAYERED_AGENTS_SPECS = [
  { path: 'AGENTS.md', maxLines: 75, maxBytes: 6_500 },
  { path: 'src/main/AGENTS.md', maxLines: 45, maxBytes: 3_800 },
  { path: 'src/renderer/AGENTS.md', maxLines: 45, maxBytes: 3_800 },
  { path: 'bin/AGENTS.md', maxLines: 35, maxBytes: 3_000 },
  { path: 'plugins/AGENTS.md', maxLines: 40, maxBytes: 3_500 },
  { path: 'tests/AGENTS.md', maxLines: 35, maxBytes: 3_000 },
];

export const MAX_AGENTS_BYTES = LAYERED_AGENTS_SPECS[0].maxBytes;
export const CHILD_AGENTS_SPECS = LAYERED_AGENTS_SPECS.slice(1);

const ALWAYS_SKIP_DIRS = new Set(['.git', 'node_modules', '.vite']);
const ROOT_ONLY_SKIP_DIRS = new Set(['out', 'build', 'dist', 'shots']);

// 零文件豁免：全仓 Markdown 与 skills 文本均受隐私硬门扫描
export const PRIVACY_SKIP_FILES = new Set();

const PRIVACY_PATTERNS = [
  {
    name: 'macOS 用户绝对路径',
    regex: /\/Users\/(?!\.\.\.\/)[A-Za-z0-9._-]+/g,
  },
  {
    name: 'Linux 用户绝对路径',
    regex: /\/home\/(?!\.\.\.\/)[A-Za-z0-9._-]+/g,
  },
  {
    name: 'Windows 用户绝对路径',
    regex: /[A-Za-z]:\\+Users\\+[A-Za-z0-9._-]+/g,
  },
  {
    name: 'BB 运行时/线程存储目录',
    regex: /\.bb(?:\/|\\+)(?:thread-storage|runtime|worktrees|projects)\b/gi,
  },
  {
    name: '本机线程 ID',
    regex: /(?:@thread:|conversation:\/\/)?(?:^|[^a-zA-Z0-9])(thr_[a-zA-Z0-9]{6,})\b/gi,
  },
  {
    name: '本机对话链接',
    regex: /conversation:\/\/[0-9a-fA-F-]{16,}/g,
  },
];

const SKILL_TEXT_EXT_RE = /\.(?:md|txt|json|ya?ml|sh)$/i;

function lineNumberOf(text, index) {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

export function countLogicalLines(text) {
  if (!text) return 0;
  return text.replace(/\r?\n$/, '').split(/\r?\n/).length;
}

export function isPathInsideRoot(rootDir, targetPath) {
  const rel = path.relative(path.resolve(rootDir), path.resolve(targetPath));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function stripHtmlCommentsPreserveLines(text) {
  return text.replace(/<!--[\s\S]*?-->/g, (match) => match.replace(/[^\n]/g, ''));
}

function shouldSkipDir(dir, rootDir, dirName) {
  if (ALWAYS_SKIP_DIRS.has(dirName)) return true;
  if (path.resolve(dir) === path.resolve(rootDir) && ROOT_ONLY_SKIP_DIRS.has(dirName)) return true;
  return false;
}

function findWildAgentsFiles(dir, rootDir, allowedSet, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (shouldSkipDir(dir, rootDir, entry.name)) continue;
      findWildAgentsFiles(path.join(dir, entry.name), rootDir, allowedSet, out);
      continue;
    }
    if ((entry.isFile() || entry.isSymbolicLink()) && entry.name.toLowerCase() === 'agents.md') {
      const rel = path.relative(rootDir, path.join(dir, entry.name)).replace(/\\/g, '/');
      if (entry.isSymbolicLink() || !allowedSet.has(rel)) {
        out.push({ rel, isSymlink: entry.isSymbolicLink() });
      }
    }
  }
  return out;
}

function collectMarkdownLinkTargets(text) {
  const targets = new Set();
  const lines = stripHtmlCommentsPreserveLines(text).split(/\r?\n/);
  /** @type {string | null} */
  let fenceMarker = null;
  for (const rawLine of lines) {
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(rawLine);
    if (fenceMatch) {
      const ch = fenceMatch[1][0];
      if (!fenceMarker) fenceMarker = ch;
      else if (fenceMarker === ch) fenceMarker = null;
      continue;
    }
    if (fenceMarker) continue;
    const prose = rawLine.replace(/`[^`]*`/g, '');
    for (const match of prose.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
      let raw = match[1].trim();
      if (raw.startsWith('<') && raw.endsWith('>')) {
        const inner = raw.slice(1, -1);
        if (!inner || /\s/.test(inner) || inner.includes('<') || inner.includes('>')) continue;
        raw = inner;
      }
      raw = raw.split('#')[0];
      if (!raw || /^(?:https?:|mailto:|file:|warren-plugin:)/.test(raw)) continue;
      targets.add(raw.replace(/^\.\//, ''));
    }
  }
  return targets;
}

export function checkLayeredAgents(rootDir, errors) {
  const allowedSet = new Set(LAYERED_AGENTS_SPECS.map((spec) => spec.path));
  const agentsTexts = new Map();
  let agentsBytes = 0;
  let totalAgentsLines = 0;

  for (const spec of LAYERED_AGENTS_SPECS) {
    const fullPath = path.join(rootDir, spec.path);
    if (!existsSync(fullPath)) {
      errors.push(`缺少分层规范文件: ${spec.path}`);
      continue;
    }
    const text = readFileSync(fullPath, 'utf8');
    const bytes = Buffer.byteLength(text, 'utf8');
    const lines = countLogicalLines(text);
    agentsTexts.set(spec.path, text);
    totalAgentsLines += lines;
    if (spec.path === 'AGENTS.md') {
      agentsBytes = bytes;
    }
    if (lines > spec.maxLines) {
      errors.push(`${spec.path} 行数 ${lines} 超过上限 ${spec.maxLines} 行`);
    }
    if (bytes > spec.maxBytes) {
      errors.push(`${spec.path} 体积 ${bytes} bytes 超过上限 ${spec.maxBytes} bytes`);
    }
  }

  const wildFiles = findWildAgentsFiles(rootDir, rootDir, allowedSet);
  for (const { rel, isSymlink } of wildFiles) {
    const kind = isSymlink ? '软链 AGENTS.md' : '未登记的野生 AGENTS.md';
    errors.push(`发现${kind}: ${rel}（仅允许 6 份分层注册表内常规文件）`);
  }

  const rootText = agentsTexts.get('AGENTS.md');
  if (rootText !== undefined) {
    const linkedTargets = collectMarkdownLinkTargets(rootText);
    for (const childSpec of CHILD_AGENTS_SPECS) {
      if (!linkedTargets.has(childSpec.path)) {
        errors.push(`AGENTS.md 缺少指向子规范文件的相对 Markdown 链接: ${childSpec.path}`);
      }
    }
  }

  return {
    agentsTexts,
    agentsBytes,
    totalAgentsLines,
    agentsFileCount: agentsTexts.size,
  };
}

export function checkNpmScriptMentions(rootDir, docEntries, errors) {
  const pkgPath = path.join(rootDir, 'package.json');
  if (!existsSync(pkgPath)) return 0;

  let scripts = {};
  try {
    const parsed = JSON.parse(readFileSync(pkgPath, 'utf8'));
    scripts = parsed?.scripts && typeof parsed.scripts === 'object' ? parsed.scripts : {};
  } catch (err) {
    errors.push(`无法解析 package.json: ${err instanceof Error ? err.message : String(err)}`);
    return 0;
  }

  let checked = 0;
  for (const { relPath, text } of docEntries) {
    if (text === null || text === undefined) continue;
    for (const match of text.matchAll(/\bnpm\s+run\s+([a-zA-Z0-9:_-]+)/g)) {
      const scriptName = match[1];
      checked += 1;
      if (!Object.hasOwn(scripts, scriptName)) {
        const lineNo = lineNumberOf(text, match.index ?? 0);
        errors.push(`${relPath}:${lineNo} 引用了不存在的 npm script: npm run ${scriptName}`);
      }
    }
  }
  return checked;
}

function walkPrivacyTargets(dir, rootDir, targets) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (shouldSkipDir(dir, rootDir, entry.name)) continue;
      walkPrivacyTargets(full, rootDir, targets);
      continue;
    }
    if (!entry.isFile()) continue;
    const rel = path.relative(rootDir, full).replace(/\\/g, '/');
    if (PRIVACY_SKIP_FILES.has(rel)) continue;
    if (entry.name.toLowerCase().endsWith('.md')) {
      targets.add(rel);
    } else if (rel.startsWith('skills/') && SKILL_TEXT_EXT_RE.test(entry.name)) {
      targets.add(rel);
    }
  }
}

function collectPrivacyTargetFiles(rootDir) {
  const targets = new Set();
  walkPrivacyTargets(rootDir, rootDir, targets);
  return [...targets].sort();
}

export function checkPrivacyHygiene(rootDir, errors) {
  const files = collectPrivacyTargetFiles(rootDir);
  for (const relPath of files) {
    const fullPath = path.join(rootDir, relPath);
    const text = readFileSync(fullPath, 'utf8');
    for (const rule of PRIVACY_PATTERNS) {
      for (const match of text.matchAll(rule.regex)) {
        const lineNo = lineNumberOf(text, match.index ?? 0);
        const token = (match[1] ?? match[0]).trim();
        errors.push(`${relPath}:${lineNo} 命中本机隐私红线（${rule.name}）: ${token}`);
      }
    }
  }
  return files.length;
}
