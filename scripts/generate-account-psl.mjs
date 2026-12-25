#!/usr/bin/env node
/**
 * 账号管理插件紧凑 PSL（Public Suffix List）数据生成器（零额外运行时依赖）。
 *
 * 从根仓 `node_modules/tldts/src/data/trie.ts`（ICANN + Private Domains）确定性提取
 * 扁平后缀字典树，输出纯 ESM 声明导出文件 `plugins/account-manager/src/psl-data.js`。
 *
 * 约束：
 * - 体积严格 <= 150 KB；
 * - 严禁包含 `require(` 或 `import(` 字样（兼容 VM sandbox 静态合成门禁）；
 * - 支持 `--check` 校验磁盘产物与当前 `node_modules/tldts` 生成结果字节级一致。
 */
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');
const TLDTS_TRIE_FILE = path.join(ROOT, 'node_modules', 'tldts', 'src', 'data', 'trie.ts');
const TLDTS_PKG_FILE = path.join(ROOT, 'node_modules', 'tldts', 'package.json');
const OUTPUT_FILE = path.join(ROOT, 'plugins', 'account-manager', 'src', 'psl-data.js');
const MAX_PSL_BYTES = 150 * 1024;
const CHUNK_WIDTH = 100;

function extractNumberArray(source, exportName, ctorName) {
  const re = new RegExp(
    `export\\s+const\\s+${exportName}\\s*=\\s*(?:/\\*#__PURE__\\*/\\s*)?new\\s+${ctorName}\\(\\[([^\\]]*)\\]\\)`,
  );
  const match = re.exec(source);
  if (!match) {
    throw new Error(`无法在 tldts trie.ts 中解析 ${exportName} (${ctorName})`);
  }
  const raw = match[1].trim();
  if (!raw) return [];
  return raw.split(',').map((token) => Number(token.trim()));
}

function extractScalar(source, exportName) {
  const re = new RegExp(`export\\s+const\\s+${exportName}\\s*=\\s*(\\d+)\\s*;`);
  const match = re.exec(source);
  if (!match) {
    throw new Error(`无法在 tldts trie.ts 中解析常量 ${exportName}`);
  }
  return Number(match[1]);
}

function extractLabelText(source) {
  const re = /export\s+const\s+labelText\s*=\s*("[\s\S]*?");/;
  const match = re.exec(source);
  if (!match) {
    throw new Error('无法在 tldts trie.ts 中解析 labelText 字符串');
  }
  return JSON.parse(match[1]);
}

function toBase64Uint8(values) {
  return Buffer.from(Uint8Array.from(values)).toString('base64');
}

function toBase64Uint16LE(values) {
  const buf = Buffer.allocUnsafe(values.length * 2);
  for (let i = 0; i < values.length; i += 1) {
    buf.writeUInt16LE(values[i], i * 2);
  }
  return buf.toString('base64');
}

function wrapStringConstant(exportName, text) {
  const chunks = [];
  for (let i = 0; i < text.length; i += CHUNK_WIDTH) {
    chunks.push(text.slice(i, i + CHUNK_WIDTH));
  }
  if (chunks.length <= 1) {
    return `export const ${exportName} = '${text}';\n`;
  }
  const lines = chunks.map((chunk) => `  '${chunk}',`);
  return `export const ${exportName} = [\n${lines.join('\n')}\n].join('');\n`;
}

/**
 * 将 labelText 按安全 ASCII/Unicode 切分为 Prettier 友好的单引号字符串数组，
 * 避免生成超长单行以及避免转义反斜杠或代理对被截断。
 */
function wrapLabelTextConstant(exportName, text) {
  const escaped = JSON.stringify(text).slice(1, -1);
  const chunks = [];
  let cursor = 0;
  while (cursor < escaped.length) {
    let end = Math.min(cursor + CHUNK_WIDTH, escaped.length);
    // 不在反斜杠转义序列中间切断
    let backslashes = 0;
    for (let k = end - 1; k >= cursor && escaped[k] === '\\'; k -= 1) {
      backslashes += 1;
    }
    if (backslashes % 2 === 1 && end < escaped.length) {
      end += 1;
    }
    chunks.push(escaped.slice(cursor, end));
    cursor = end;
  }
  const lines = chunks.map((chunk) => {
    const safe = chunk.replaceAll('\\"', '"').replaceAll("'", "\\'");
    return `  '${safe}',`;
  });
  return `export const ${exportName} = [\n${lines.join('\n')}\n].join('');\n`;
}

export async function generatePslSource() {
  const [trieSource, pkgText] = await Promise.all([
    readFile(TLDTS_TRIE_FILE, 'utf8'),
    readFile(TLDTS_PKG_FILE, 'utf8'),
  ]);
  const pkg = JSON.parse(pkgText);
  const version = String(pkg.version || 'unknown');

  const nodeFlags = extractNumberArray(trieSource, 'nodeFlags', 'Uint8Array');
  const edgeStart = extractNumberArray(trieSource, 'edgeStart', 'Uint16Array');
  const edgeLength = extractNumberArray(trieSource, 'edgeLength', 'Uint8Array');
  const edgeChild = extractNumberArray(trieSource, 'edgeChild', 'Uint16Array');
  const labelText = extractLabelText(trieSource);
  const rulesRoot = extractScalar(trieSource, 'rulesRoot');
  const exceptionsRoot = extractScalar(trieSource, 'exceptionsRoot');

  const source = [
    '/**',
    ' * 由 scripts/generate-account-psl.mjs 从 tldts 确定性生成（ICANN + Private Domains）',
    ` * 数据源版本：tldts@${version}，请勿手改。`,
    ' */',
    `export const PSL_RULES_ROOT = ${rulesRoot};`,
    `export const PSL_EXCEPTIONS_ROOT = ${exceptionsRoot};`,
    '',
    wrapStringConstant('PSL_NODE_FLAGS_B64', toBase64Uint8(nodeFlags)).trimEnd(),
    '',
    wrapStringConstant('PSL_EDGE_START_B64', toBase64Uint16LE(edgeStart)).trimEnd(),
    '',
    wrapStringConstant('PSL_EDGE_LENGTH_B64', toBase64Uint8(edgeLength)).trimEnd(),
    '',
    wrapStringConstant('PSL_EDGE_CHILD_B64', toBase64Uint16LE(edgeChild)).trimEnd(),
    '',
    wrapLabelTextConstant('PSL_LABEL_TEXT', labelText).trimEnd(),
    '',
  ].join('\n');

  const byteLen = Buffer.byteLength(source, 'utf8');
  if (byteLen > MAX_PSL_BYTES) {
    throw new Error(`生成的 psl-data.js 超出体积上限: ${byteLen} > ${MAX_PSL_BYTES} bytes`);
  }
  if (/\brequire\s*\(/.test(source) || /\bimport\s*\(/.test(source)) {
    throw new Error('生成的 psl-data.js 不得包含动态加载调用');
  }
  return { source, byteLen, version };
}

export async function runGenerateAccountPsl({ check = false } = {}) {
  const { source, byteLen, version } = await generatePslSource();
  if (check) {
    let current;
    try {
      current = await readFile(OUTPUT_FILE, 'utf8');
    } catch {
      throw new Error(
        '缺少 plugins/account-manager/src/psl-data.js，请先运行: node ./scripts/generate-account-psl.mjs',
      );
    }
    if (current !== source) {
      throw new Error(
        `plugins/account-manager/src/psl-data.js 与 tldts@${version} 生成结果不一致，请运行: node ./scripts/generate-account-psl.mjs`,
      );
    }
    return { status: 'ok', byteLen, version };
  }
  await writeFile(OUTPUT_FILE, source, 'utf8');
  return { status: 'written', byteLen, version };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const check = process.argv.includes('--check');
  runGenerateAccountPsl({ check })
    .then(({ status, byteLen, version }) => {
      if (status === 'ok') {
        console.log(`account-manager psl check: OK (tldts@${version}, ${byteLen} bytes)`);
      } else {
        console.log(`已生成 ${path.relative(ROOT, OUTPUT_FILE)} (tldts@${version}, ${byteLen} bytes)`);
      }
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}
