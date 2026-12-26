/**
 * 纯 Node 零第三方依赖确定性 USTAR/PAX `.tgz` 打包核。
 *
 * - 固定 `mtime=0`、`uid=0`、`gid=0`、排序遍历、gzip header `MTIME=0` & `OS=3`，
 *   保证跨平台 / 跨时间字节级确定性；
 * - 默认强制剔除 `.npmrc` / `.yarnrc` / `.yarnrc.yml` / `data.db*` / `.git` / `.cache` /
 *   `.DS_Store` / `__tests__` / `package-lock.json` / `*.log` / `*.tmp`；
 * - 零第三方依赖、零 `src/` 导入，供 `bin/commands/plugin-pack.mjs` 与 `scripts/pack-official-plugins.mjs` 共用。
 */
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync } from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';

const SKIP_BASENAMES = new Set([
  '.git',
  '.cache',
  '.DS_Store',
  '__tests__',
  '.npmrc',
  '.yarnrc',
  '.yarnrc.yml',
  'data.db',
  'data.db-journal',
  'data.db-wal',
  'data.db-shm',
  'package-lock.json',
]);

const SKIP_NODE_MODULES_DIR_BASENAMES = new Set(['test', 'tests']);
const SKIP_NODE_MODULES_FILE_BASENAMES = new Set(['.package-lock.json']);
const SKIP_NODE_MODULES_DOC_PATTERN = /^(?:readme|changelog|history)(?:\.[^/]+)?$/i;
const SKIP_NODE_MODULES_EXACT_PREFIXES = ['node_modules/node-forge/dist', 'node_modules/node-forge/flash'];

function shouldSkipNodeModulesEntry(relPosix, baseName) {
  if (SKIP_NODE_MODULES_FILE_BASENAMES.has(baseName)) return true;
  if (SKIP_NODE_MODULES_DIR_BASENAMES.has(baseName)) return true;
  if (
    baseName.endsWith('.map') ||
    baseName.endsWith('.d.ts') ||
    baseName.endsWith('.d.mts') ||
    baseName.endsWith('.d.cts')
  ) {
    return true;
  }
  if (SKIP_NODE_MODULES_DOC_PATTERN.test(baseName)) return true;
  for (const prefix of SKIP_NODE_MODULES_EXACT_PREFIXES) {
    if (relPosix === prefix || relPosix.startsWith(`${prefix}/`)) return true;
  }
  return false;
}

function shouldSkipEntry(relPosix, baseName, options = {}) {
  if (SKIP_BASENAMES.has(baseName)) return true;
  if (baseName.endsWith('.log') || baseName.endsWith('.tmp')) return true;
  if (!options.includeNodeModules && (baseName === 'node_modules' || relPosix.startsWith('node_modules/'))) {
    return true;
  }
  if (options.includeNodeModules && relPosix.startsWith('node_modules/')) {
    if (shouldSkipNodeModulesEntry(relPosix, baseName)) return true;
  }
  if (!options.includeSrc && (relPosix === 'src' || relPosix.startsWith('src/'))) {
    return true;
  }
  return false;
}

function cmpPosix(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function collectEntryRecursive(pluginDir, relPosix, map, options, skipped) {
  const fullPath = path.join(pluginDir, ...relPosix.split('/'));
  const baseName = relPosix.split('/').at(-1) ?? '';
  if (shouldSkipEntry(relPosix, baseName, options)) {
    skipped.push(relPosix);
    return;
  }
  const st = lstatSync(fullPath);
  if (st.isSymbolicLink()) {
    const linkTarget = readlinkSync(fullPath);
    if (!linkTarget || linkTarget.includes('\0') || path.isAbsolute(linkTarget)) {
      throw new Error(`拒绝打包不安全的软链: ${relPosix} -> ${linkTarget}`);
    }
    const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(relPosix), linkTarget));
    if (resolved.startsWith('..') || path.posix.isAbsolute(resolved)) {
      throw new Error(`拒绝打包逃逸包根目录的软链: ${relPosix} -> ${linkTarget}`);
    }
    map.set(relPosix, { type: 'symlink', fullPath, linkTarget, mode: 0o777 });
    return;
  }
  if (st.isDirectory()) {
    map.set(relPosix, { type: 'dir', fullPath, mode: 0o755 });
    const children = readdirSync(fullPath).sort(cmpPosix);
    for (const child of children) {
      collectEntryRecursive(pluginDir, `${relPosix}/${child}`, map, options, skipped);
    }
    return;
  }
  if (st.isFile()) {
    const mode = (st.mode & 0o111) !== 0 ? 0o755 : 0o644;
    map.set(relPosix, { type: 'file', fullPath, size: st.size, mode });
  }
}

function collectPackageEntries(pluginDir, pkg, options = {}) {
  const entries = new Map();
  const skipped = [];
  const rootLabel = options.rootLabel ?? pluginDir;
  collectEntryRecursive(pluginDir, 'package.json', entries, options, skipped);
  const declaredFiles = Array.isArray(pkg?.files) ? pkg.files : [];
  if (declaredFiles.length > 0) {
    for (const item of declaredFiles) {
      if (typeof item !== 'string') continue;
      const cleaned = item.replace(/^\.\//, '').replace(/\/+$/, '');
      if (!cleaned || cleaned.includes('..') || cleaned.startsWith('/')) {
        throw new Error(`非法的 package.json#files 项: ${JSON.stringify(item)}`);
      }
      const full = path.join(pluginDir, ...cleaned.split('/'));
      if (!existsSync(full)) {
        throw new Error(`声明的打包文件不存在: ${path.join(rootLabel, cleaned)}`);
      }
      collectEntryRecursive(pluginDir, cleaned, entries, options, skipped);
    }
  } else if (options.collectAllIfNoFiles) {
    for (const name of readdirSync(pluginDir).sort(cmpPosix)) {
      if (name === 'package.json') continue;
      collectEntryRecursive(pluginDir, name, entries, options, skipped);
    }
  }
  if (options.includeNodeModules) {
    const nmDir = path.join(pluginDir, 'node_modules');
    if (!existsSync(nmDir)) {
      throw new Error(`缺少 ${path.join(rootLabel, 'node_modules')}；请先安装运行时依赖`);
    }
    collectEntryRecursive(pluginDir, 'node_modules', entries, options, skipped);
  }
  // 补齐隐式父目录，确保解包与顺序稳定
  for (const rel of [...entries.keys()]) {
    const parts = rel.split('/');
    for (let i = 1; i < parts.length; i += 1) {
      const parent = parts.slice(0, i).join('/');
      if (!entries.has(parent)) {
        entries.set(parent, { type: 'dir', fullPath: path.join(pluginDir, ...parts.slice(0, i)), mode: 0o755 });
      }
    }
  }
  return {
    entries: [...entries.entries()].sort((a, b) => cmpPosix(a[0], b[0])),
    skipped: [...new Set(skipped)].sort(cmpPosix),
  };
}

function writeOctal(buf, offset, length, value) {
  const oct = Math.floor(value).toString(8);
  if (oct.length > length - 1) {
    throw new Error(`tar 数值字段溢出: value=${value}, length=${length}`);
  }
  buf.write(oct.padStart(length - 1, '0'), offset, length - 1, 'ascii');
  buf[offset + length - 1] = 0;
}

function isPureAscii(str) {
  for (let i = 0; i < str.length; i += 1) {
    if (str.charCodeAt(i) > 0x7f) return false;
  }
  return true;
}

function splitUstarName(fullPath) {
  if (Buffer.byteLength(fullPath, 'utf8') <= 100 && isPureAscii(fullPath)) {
    return { name: fullPath, prefix: '' };
  }
  if (!isPureAscii(fullPath)) return null;
  let slash = fullPath.length;
  while ((slash = fullPath.lastIndexOf('/', slash - 1)) > 0) {
    const prefix = fullPath.slice(0, slash);
    const name = fullPath.slice(slash + 1);
    if (Buffer.byteLength(name, 'utf8') <= 100 && Buffer.byteLength(prefix, 'utf8') <= 155) {
      return { name, prefix };
    }
  }
  return null;
}

function formatPaxRecord(key, value) {
  const body = ` ${key}=${value}\n`;
  const bodyBytes = Buffer.byteLength(body, 'utf8');
  let total = bodyBytes + String(bodyBytes).length;
  while (String(total).length + bodyBytes !== total) {
    total = String(total).length + bodyBytes;
  }
  return Buffer.from(`${total}${body}`, 'utf8');
}

function createTarHeader({ name, prefix = '', mode, size, typeflag, linkname = '' }) {
  const header = Buffer.alloc(512, 0);
  header.write(name, 0, Math.min(100, Buffer.byteLength(name, 'utf8')), 'utf8');
  writeOctal(header, 100, 8, mode);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, size);
  writeOctal(header, 136, 12, 0);
  header.fill(0x20, 148, 156);
  header[156] = typeflag.charCodeAt(0);
  if (linkname) {
    header.write(linkname, 157, Math.min(100, Buffer.byteLength(linkname, 'utf8')), 'utf8');
  }
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  if (prefix) {
    header.write(prefix, 345, Math.min(155, Buffer.byteLength(prefix, 'utf8')), 'utf8');
  }
  let sum = 0;
  for (let i = 0; i < 512; i += 1) sum += header[i];
  header.write(sum.toString(8).padStart(6, '0'), 148, 6, 'ascii');
  header[154] = 0;
  header[155] = 0x20;
  return header;
}

function padBlock(buffer) {
  const rem = buffer.length % 512;
  return rem === 0 ? buffer : Buffer.concat([buffer, Buffer.alloc(512 - rem, 0)]);
}

function pushTarEntry(chunks, tarPath, entry) {
  const isDir = entry.type === 'dir';
  const normalizedPath = isDir ? `${tarPath.replace(/\/+$/, '')}/` : tarPath;
  const linkTarget = entry.type === 'symlink' ? entry.linkTarget : '';
  const data = entry.type === 'file' ? readFileSync(entry.fullPath) : Buffer.alloc(0);

  const paxRecords = [];
  let ustarName = splitUstarName(normalizedPath);
  if (!ustarName) {
    paxRecords.push(formatPaxRecord('path', normalizedPath));
    ustarName = { name: path.posix.basename(tarPath).slice(0, 90) || 'entry', prefix: '' };
  }
  let ustarLink = linkTarget;
  if (linkTarget && (Buffer.byteLength(linkTarget, 'utf8') > 100 || !isPureAscii(linkTarget))) {
    paxRecords.push(formatPaxRecord('linkpath', linkTarget));
    ustarLink = linkTarget.slice(0, 90);
  }
  if (paxRecords.length > 0) {
    const paxBuf = Buffer.concat(paxRecords);
    chunks.push(
      createTarHeader({
        name: `PaxHeaders/${path.posix.basename(tarPath).slice(0, 80) || 'pax'}`,
        mode: 0o644,
        size: paxBuf.length,
        typeflag: 'x',
      }),
    );
    chunks.push(padBlock(paxBuf));
  }

  const typeflag = isDir ? '5' : entry.type === 'symlink' ? '2' : '0';
  chunks.push(
    createTarHeader({
      name: ustarName.name,
      prefix: ustarName.prefix,
      mode: entry.mode,
      size: data.length,
      typeflag,
      linkname: ustarLink,
    }),
  );
  if (data.length > 0) chunks.push(padBlock(data));
}

/**
 * 构建确定性 USTAR/PAX `.tgz` 归档。
 */
export function buildDeterministicTgz(pluginDir, pkg, options = {}) {
  const { entries, skipped } = collectPackageEntries(pluginDir, pkg, options);
  const chunks = [];
  for (const [relPosix, entry] of entries) {
    pushTarEntry(chunks, `package/${relPosix}`, entry);
  }
  chunks.push(Buffer.alloc(1024, 0));
  const tarBuf = Buffer.concat(chunks);
  const gz = gzipSync(tarBuf, { level: 9 });
  if (gz.length >= 10 && gz[0] === 0x1f && gz[1] === 0x8b) {
    gz.writeUInt32LE(0, 4);
    gz[9] = 3;
  }
  const sha256 = createHash('sha256').update(gz).digest('hex');
  return { gz, sha256, bytes: gz.length, fileCount: entries.length, skipped };
}
