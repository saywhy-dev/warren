import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const MAX_AGENTS_BYTES = 20_000;

const FORBIDDEN_AGENTS_PATTERNS = [
  {
    pattern: /5\s*层原生(?:视窗|视图)栈/,
    message: 'AGENTS.md 仍包含过期的 "5 层原生视窗/视图栈" 描述（权威为 src/main/ui/layer-order.ts）',
  },
  {
    pattern: /superellipse\s*\(\s*1\.5\s*\)/i,
    message: 'AGENTS.md 仍包含过期的 "superellipse(1.5)" 处方（权威为标准圆弧圆角）',
  },
  {
    pattern: /换肤只动\s*4\s*个\s*seed/i,
    message: 'AGENTS.md 仍包含过期的 "换肤只动 4 个 seed" 处方（权威为 src/shared/skin.ts 的 12 色键）',
  },
  {
    pattern: /必须带\s*`?corner-shape:\s*superellipse/i,
    message: 'AGENTS.md 仍强制要求 corner-shape: superellipse',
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

const SKIP_EXACT_TOKENS = new Set([
  'data.db',
  'warren.db',
  'envd.sock',
  'runtime.json',
  'package.json#warren',
  'shots/out.png',
]);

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
  return {
    topLevel: new Set(topLevel ?? []),
    subs,
  };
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
        errors.push(`${docLabel} 声明 "${match[0]}" 与 LAYER_SLOTS 实际长度 ${layerSlots.length} 不一致`);
      }
    }
  }

  const chains = [];
  for (const match of docText.matchAll(/`([a-zA-Z][\w]*(?:\s*→\s*[a-zA-Z][\w]*)+)`/g)) {
    const tokens = match[1].split(/\s*→\s*/).map((token) => token.trim());
    if (tokens.includes(layerSlots[0]) || tokens.some((token) => layerSlots.includes(token))) {
      chains.push(tokens);
    }
  }
  if (chains.length === 0) {
    errors.push(`${docLabel} 缺少层槽顺序声明（期望: ${layerSlots.join(' → ')}）`);
    return;
  }
  for (const chain of chains) {
    if (!sameSequence(chain, layerSlots)) {
      errors.push(`${docLabel} 层槽顺序 [${chain.join(', ')}] 与 LAYER_SLOTS [${layerSlots.join(', ')}] 不一致`);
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
        errors.push(`${docLabel} 声明 "${match[0]}" 与 SKIN_COLOR_KEYS 实际长度 ${skinColorKeys.length} 不一致`);
      }
    }
  }

  const sourceSet = new Set(skinColorKeys);
  const candidateLists = [];
  for (const match of docText.matchAll(/`([a-zA-Z][a-zA-Z0-9]*)`(?:\s*[、,，]\s*`([a-zA-Z][a-zA-Z0-9]*)`){2,}/g)) {
    const tokens = [...match[0].matchAll(/`([a-zA-Z][a-zA-Z0-9]*)`/g)].map((item) => item[1]);
    if (tokens.some((token) => sourceSet.has(token))) {
      candidateLists.push(tokens);
    }
  }
  if (candidateLists.length === 0) {
    errors.push(`${docLabel} 未完整列出 SKIN_COLOR_KEYS 色键名（期望: ${skinColorKeys.join(', ')}）`);
    return;
  }
  for (const tokens of candidateLists) {
    const docSet = new Set(tokens);
    const missing = skinColorKeys.filter((key) => !docSet.has(key));
    const extra = [...docSet].filter((key) => !sourceSet.has(key));
    const duplicates = tokens.filter((key, index) => tokens.indexOf(key) !== index);
    if (missing.length > 0 || extra.length > 0 || duplicates.length > 0) {
      const parts = [];
      if (missing.length > 0) parts.push(`缺失: ${missing.join(', ')}`);
      if (extra.length > 0) parts.push(`多余/未知: ${extra.join(', ')}`);
      if (duplicates.length > 0) parts.push(`重复: ${[...new Set(duplicates)].join(', ')}`);
      errors.push(`${docLabel} 列出的 SKIN_COLOR_KEYS 键名集合与 src/shared/skin.ts 不一致（${parts.join('；')}）`);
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
  if (candidate.endsWith('/')) {
    return KNOWN_ROOT_DIRS.some((prefix) => candidate.startsWith(prefix)) ? candidate : null;
  }
  if (KNOWN_ROOT_DIRS.some((prefix) => candidate.startsWith(prefix))) {
    return candidate;
  }
  if (!candidate.includes('/') && FILE_EXT_RE.test(candidate)) {
    return candidate;
  }
  return null;
}

function collectDocPaths(docText, docRelPath) {
  const refs = new Set();
  const isRootDoc = path.dirname(docRelPath) === '.';
  for (const match of docText.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
    const normalized = normalizePathCandidate(match[1]);
    if (normalized) refs.add(normalized);
  }
  for (const match of docText.matchAll(/`([^`\n]+)`/g)) {
    const raw = match[1].trim();
    if (raw.startsWith('warren ')) continue;
    const normalized = normalizePathCandidate(raw);
    if (!normalized) continue;
    // 根文档里仅校验带路径分隔符的相对路径或顶层明确配置文件，避免把 prose 里的文件名误当路径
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
    if (!existsSync(rootCandidate) && !existsSync(relativeCandidate)) {
      errors.push(`${docRelPath} 引用了不存在的路径: ${ref}`);
    }
  }
  return checked;
}

function checkCliMentions(docText, docLabel, cli, errors) {
  for (const match of docText.matchAll(/`warren\s+([a-z][a-z0-9-]*)(?:\s+([a-z][a-z0-9-]*))?(?:\s|`|#|$)/g)) {
    const first = match[1];
    const second = match[2];
    if (cli.topLevel.has(first)) continue;
    const groupSubs = cli.subs.get(first);
    if (!groupSubs) {
      errors.push(`${docLabel} 引用了未知 CLI 命令: warren ${first}`);
      continue;
    }
    if (second && !groupSubs.has(second)) {
      errors.push(`${docLabel} 引用了未知 CLI 子命令: warren ${first} ${second}`);
    }
  }
}

export function validateDocContracts({ rootDir = process.cwd() } = {}) {
  const errors = [];
  const agentsPath = path.join(rootDir, 'AGENTS.md');
  const designDocPath = path.join(rootDir, 'docs', 'ui-design-language.md');
  const docsReadmePath = path.join(rootDir, 'docs', 'README.md');
  const layerOrderPath = path.join(rootDir, 'src', 'main', 'ui', 'layer-order.ts');
  const skinPath = path.join(rootDir, 'src', 'shared', 'skin.ts');
  const commandsPath = path.join(rootDir, 'bin', 'commands.mjs');

  const agentsText = readUtf8(agentsPath, 'AGENTS.md', errors);
  const designDocText = readUtf8(designDocPath, 'docs/ui-design-language.md', errors);
  const docsReadmeText = readUtf8(docsReadmePath, 'docs/README.md', errors);
  const layerOrderSource = readUtf8(layerOrderPath, 'src/main/ui/layer-order.ts', errors);
  const skinSource = readUtf8(skinPath, 'src/shared/skin.ts', errors);
  const commandsSource = readUtf8(commandsPath, 'bin/commands.mjs', errors);

  let agentsBytes = 0;
  if (agentsText !== null) {
    agentsBytes = Buffer.byteLength(agentsText, 'utf8');
    if (agentsBytes > MAX_AGENTS_BYTES) {
      errors.push(`AGENTS.md 体积 ${agentsBytes} bytes 超过上限 ${MAX_AGENTS_BYTES} bytes`);
    }
    for (const rule of FORBIDDEN_AGENTS_PATTERNS) {
      if (rule.pattern.test(agentsText)) {
        errors.push(rule.message);
      }
    }
    if (!/(标准圆弧|Standard Circular Arcs)/i.test(agentsText)) {
      errors.push('AGENTS.md 未明确声明基础几何使用标准圆弧圆角（Standard Circular Arcs）');
    }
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
    if (agentsText !== null) checkLayerSlotsDoc(agentsText, 'AGENTS.md', layerSlots, errors);
    if (designDocText !== null) checkLayerSlotsDoc(designDocText, 'docs/ui-design-language.md', layerSlots, errors);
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
    if (agentsText !== null) {
      checkSkinColorKeysDoc(
        agentsText,
        'AGENTS.md',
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
  }

  const cli = commandsSource !== null ? parseCliCommands(commandsSource, errors) : null;
  if (cli !== null) {
    if (agentsText !== null) checkCliMentions(agentsText, 'AGENTS.md', cli, errors);
    if (docsReadmeText !== null) checkCliMentions(docsReadmeText, 'docs/README.md', cli, errors);
  }

  let checkedPaths = 0;
  if (agentsText !== null) checkedPaths += checkReferencedPaths(rootDir, agentsText, 'AGENTS.md', errors);
  if (docsReadmeText !== null) checkedPaths += checkReferencedPaths(rootDir, docsReadmeText, 'docs/README.md', errors);

  return {
    ok: errors.length === 0,
    errors,
    stats: {
      agentsBytes,
      layerSlotCount: layerSlots?.length ?? 0,
      skinColorKeyCount: skinColorKeys?.length ?? 0,
      cliTopLevelCount: cli?.topLevel.size ?? 0,
      cliGroupCount: cli?.subs.size ?? 0,
      checkedPaths,
    },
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
  const { agentsBytes, layerSlotCount, skinColorKeyCount, cliTopLevelCount, cliGroupCount, checkedPaths } =
    result.stats;
  console.log(
    `文档契约校验通过: AGENTS.md=${agentsBytes}B/${MAX_AGENTS_BYTES}B, layers=${layerSlotCount}, skinKeys=${skinColorKeyCount}, cli=${cliGroupCount} groups/${cliTopLevelCount} top-level, paths=${checkedPaths}`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
