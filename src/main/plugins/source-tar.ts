/**
 * 纯 Node `.tgz` / USTAR / PAX 归档解析、解包与路径/软链安全守卫。
 *
 * 全程零外部 `tar` 子进程依赖；严格拦截路径穿越、绝对路径、目录软链重定向、
 * 硬链条目以及链式/悬空符号链接逃逸。
 */
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { chmod, lstat, mkdir, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { gunzip } from 'node:zlib';
import { promisify } from 'node:util';
import { ignoreExpectedCleanupError } from '../../shared/expected-error.ts';

const gunzipAsync = promisify(gunzip);
const MAX_TAR_OUTPUT_BYTES = 256 * 1024 * 1024;
const MAX_TAR_ENTRIES = 25_000;

export interface ParsedTarEntry {
  path: string;
  type: 'file' | 'dir' | 'symlink';
  mode: number;
  linkname?: string;
  data: Buffer;
}

function tarError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

function sha256Buffer(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

export async function computeFileSha256(filePath: string): Promise<{ sha256: string; bytes: number }> {
  const data = await readFile(filePath);
  return { sha256: sha256Buffer(data), bytes: data.length };
}

function verifyArchiveBufferHash(data: Buffer, archiveLabel: string, expectedSha256?: string): string {
  const actual = sha256Buffer(data);
  if (expectedSha256 !== undefined) {
    const normalizedExpected = expectedSha256.trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(normalizedExpected) || actual !== normalizedExpected) {
      throw tarError(
        'PLUGIN_ARCHIVE_HASH_MISMATCH',
        `插件归档 SHA-256 校验失败（${archiveLabel}）：期望 ${normalizedExpected || '(空)'}，实际 ${actual}`,
      );
    }
  }
  return actual;
}

function parseTarOctal(buf: Buffer, offset: number, length: number): number {
  const slice = buf.subarray(offset, offset + length);
  if (slice[0] !== undefined && (slice[0] & 0x80) !== 0) {
    // GNU base-256 big-endian integer
    let value = 0;
    for (let i = 1; i < slice.length; i += 1) {
      value = value * 256 + slice[i]!;
    }
    return value;
  }
  const str = slice.toString('ascii').replace(/\0.*$/, '').trim();
  if (!str) return 0;
  if (!/^[0-7]+$/.test(str)) {
    throw tarError('PLUGIN_SOURCE_BAD_ARCHIVE', `tar header 八进制字段非法: ${JSON.stringify(str)}`);
  }
  return Number.parseInt(str, 8);
}

function readCString(buf: Buffer, offset: number, length: number): string {
  const slice = buf.subarray(offset, offset + length);
  const zeroAt = slice.indexOf(0);
  return slice.subarray(0, zeroAt >= 0 ? zeroAt : slice.length).toString('utf8');
}

function verifyTarHeaderChecksum(header: Buffer): void {
  const stored = parseTarOctal(header, 148, 8);
  let unsignedSum = 0;
  for (let i = 0; i < 512; i += 1) {
    unsignedSum += i >= 148 && i < 156 ? 0x20 : header[i]!;
  }
  if (unsignedSum !== stored) {
    throw tarError('PLUGIN_SOURCE_BAD_ARCHIVE', `tar header 校验和不匹配: expected=${stored}, actual=${unsignedSum}`);
  }
}

function parsePaxHeaders(payload: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let cursor = 0;
  while (cursor < payload.length) {
    const spaceAt = payload.indexOf(0x20, cursor);
    if (spaceAt < 0) break;
    const lenText = payload.subarray(cursor, spaceAt).toString('ascii');
    const recordLen = Number.parseInt(lenText, 10);
    if (!Number.isFinite(recordLen) || recordLen <= 0 || cursor + recordLen > payload.length) {
      throw tarError('PLUGIN_SOURCE_BAD_ARCHIVE', 'PAX 扩展头长度字段非法');
    }
    const line = payload.subarray(spaceAt + 1, cursor + recordLen).toString('utf8');
    const eqAt = line.indexOf('=');
    if (eqAt > 0) {
      const key = line.slice(0, eqAt);
      const val = line.slice(eqAt + 1).replace(/\n$/, '');
      out[key] = val;
    }
    cursor += recordLen;
  }
  return out;
}

function normalizeAndValidateTarPath(rawPath: string): string {
  if (!rawPath || rawPath.includes('\0')) {
    throw tarError('PLUGIN_SOURCE_BAD_ARCHIVE', `归档包含非法路径: ${JSON.stringify(rawPath)}`);
  }
  if (rawPath.startsWith('/') || rawPath.startsWith('\\') || /^[A-Za-z]:/.test(rawPath)) {
    throw tarError('PLUGIN_SOURCE_BAD_ARCHIVE', `归档包含绝对路径: ${rawPath}`);
  }
  const normalizedSlash = rawPath
    .replace(/\\/g, '/')
    .replace(/^(?:\.\/)+/, '')
    .replace(/\/+$/, '');
  if (!normalizedSlash || normalizedSlash === '.') return '';
  const segments = normalizedSlash.split('/');
  if (segments.some((seg) => seg === '..' || seg === '')) {
    throw tarError('PLUGIN_SOURCE_BAD_ARCHIVE', `归档包含非法路径段（疑似路径穿越）: ${rawPath}`);
  }
  return segments.join('/');
}

function isZeroTarBlock(header: Buffer): boolean {
  for (let i = 0; i < 512; i += 1) {
    if (header[i] !== 0) return false;
  }
  return true;
}

function readTarHeader(header: Buffer): {
  typeCode: string;
  rawSize: number;
  mode: number;
  rawName: string;
  rawLink: string;
  rawPrefix: string;
} {
  verifyTarHeaderChecksum(header);
  const magic = readCString(header, 257, 6);
  return {
    typeCode: header[156] === 0 ? '0' : String.fromCharCode(header[156]!),
    rawSize: parseTarOctal(header, 124, 12),
    mode: parseTarOctal(header, 100, 8),
    rawName: readCString(header, 0, 100),
    rawLink: readCString(header, 157, 100),
    rawPrefix: magic === 'ustar' ? readCString(header, 345, 155) : '',
  };
}

function buildTarEntry(
  typeCode: string,
  cleanPath: string,
  entryLinkRaw: string,
  mode: number,
  payload: Buffer,
  entryCount: number,
  nextTotalBytes: number,
): ParsedTarEntry {
  if (typeCode === '1') {
    throw tarError('PLUGIN_SOURCE_BAD_ARCHIVE', `归档包含不允许的硬链条目: ${cleanPath}`);
  }
  if (typeCode !== '0' && typeCode !== '5' && typeCode !== '2') {
    throw tarError('PLUGIN_SOURCE_BAD_ARCHIVE', `归档包含不允许的特殊条目类型 (${typeCode}): ${cleanPath}`);
  }
  if (entryCount >= MAX_TAR_ENTRIES) {
    throw tarError('PLUGIN_SOURCE_BAD_ARCHIVE', `归档文件数量超过安全上限 (${MAX_TAR_ENTRIES})`);
  }
  if (nextTotalBytes > MAX_TAR_OUTPUT_BYTES) {
    throw tarError('PLUGIN_SOURCE_BAD_ARCHIVE', `归档解压总大小超过安全上限 (${MAX_TAR_OUTPUT_BYTES} bytes)`);
  }
  return {
    path: cleanPath,
    type: typeCode === '5' ? 'dir' : typeCode === '2' ? 'symlink' : 'file',
    mode: mode & 0o777,
    ...(typeCode === '2' ? { linkname: entryLinkRaw } : {}),
    data: payload,
  };
}

function parseTarBuffer(tarBuffer: Buffer): ParsedTarEntry[] {
  const entries: ParsedTarEntry[] = [];
  let offset = 0;
  let totalBytes = 0;
  let paxGlobal: Record<string, string> = {};
  let paxNext: Record<string, string> = {};
  const seenLowerPaths = new Set<string>();
  let gnuLongName: string | undefined;
  let gnuLongLink: string | undefined;

  while (offset + 512 <= tarBuffer.length) {
    const header = tarBuffer.subarray(offset, offset + 512);
    if (isZeroTarBlock(header)) break;

    const meta = readTarHeader(header);
    offset += 512;
    const isPax = meta.typeCode === 'x' || meta.typeCode === 'g';
    const effectiveSize = !isPax && paxNext.size !== undefined ? Number.parseInt(paxNext.size, 10) : meta.rawSize;
    if (!Number.isFinite(effectiveSize) || effectiveSize < 0 || offset + effectiveSize > tarBuffer.length) {
      throw tarError('PLUGIN_SOURCE_BAD_ARCHIVE', `归档条目越界或长度非法: ${meta.rawName}`);
    }
    const payload = tarBuffer.subarray(offset, offset + effectiveSize);
    offset += Math.ceil(effectiveSize / 512) * 512;

    if (meta.typeCode === 'x') {
      paxNext = { ...paxNext, ...parsePaxHeaders(payload) };
      continue;
    }
    if (meta.typeCode === 'g') {
      paxGlobal = { ...paxGlobal, ...parsePaxHeaders(payload) };
      continue;
    }
    if (meta.typeCode === 'L') {
      gnuLongName = payload.toString('utf8').replace(/\0+$/, '');
      continue;
    }
    if (meta.typeCode === 'K') {
      gnuLongLink = payload.toString('utf8').replace(/\0+$/, '');
      continue;
    }

    const mergedPax = { ...paxGlobal, ...paxNext };
    paxNext = {};

    const entryPathRaw =
      mergedPax.path ?? gnuLongName ?? (meta.rawPrefix ? `${meta.rawPrefix}/${meta.rawName}` : meta.rawName);
    const entryLinkRaw = mergedPax.linkpath ?? gnuLongLink ?? meta.rawLink;
    gnuLongName = undefined;
    gnuLongLink = undefined;

    const cleanPath = normalizeAndValidateTarPath(entryPathRaw);
    if (!cleanPath) continue;
    // 跳过 macOS AppleDouble 元数据文件
    if (path.posix.basename(cleanPath).startsWith('._')) continue;
    const foldedPath = cleanPath.toLowerCase();
    if (seenLowerPaths.has(foldedPath)) {
      throw tarError('PLUGIN_TAR_DUPLICATE_ENTRY', `归档包含重复或大小写冲突的路径条目: ${cleanPath}`);
    }
    seenLowerPaths.add(foldedPath);

    totalBytes += payload.length;
    entries.push(buildTarEntry(meta.typeCode, cleanPath, entryLinkRaw, meta.mode, payload, entries.length, totalBytes));
  }

  return entries;
}

async function inflateTgz(archiveBuffer: Buffer, archiveLabel: string): Promise<Buffer> {
  try {
    return await gunzipAsync(archiveBuffer, { maxOutputLength: MAX_TAR_OUTPUT_BYTES });
  } catch (error) {
    throw tarError(
      'PLUGIN_SOURCE_BAD_ARCHIVE',
      `插件归档解压失败（${archiveLabel}）: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export function isStrictlyInside(root: string, candidate: string): boolean {
  const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  return candidate.startsWith(prefix);
}

function assertInsideRoot(root: string, candidate: string, label: string): void {
  const rel = path.relative(root, candidate);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw tarError('PLUGIN_SOURCE_BAD_ARCHIVE', `归档路径逃逸目标目录: ${label}`);
  }
}

async function lstatOrNull(targetPath: string): Promise<Awaited<ReturnType<typeof lstat>> | null> {
  try {
    return await lstat(targetPath);
  } catch (error) {
    if (ignoreExpectedCleanupError(error, 'enoent', { context: `tar:lstat:${targetPath}` })) {
      return null;
    }
    throw error;
  }
}

async function assertSafeDestinationPath(
  destReal: string,
  targetPath: string,
  label: string,
  options: { rejectExisting?: boolean } = {},
): Promise<void> {
  assertInsideRoot(destReal, targetPath, label);
  const existingTarget = await lstatOrNull(targetPath);
  if (existingTarget?.isSymbolicLink()) {
    throw tarError('PLUGIN_ARCHIVE_PATH_ESCAPE', `拒绝覆盖已存在的软链目标: ${label}`);
  }
  if (options.rejectExisting && existingTarget) {
    throw tarError('PLUGIN_ARCHIVE_PATH_ESCAPE', `拒绝覆盖已存在的条目以创建软链: ${label}`);
  }

  let cursor = path.dirname(targetPath);
  while (cursor !== destReal) {
    if (!isStrictlyInside(destReal, cursor)) {
      throw tarError('PLUGIN_ARCHIVE_PATH_ESCAPE', `归档父目录逃逸目标目录: ${label}`);
    }
    const parentStat = await lstatOrNull(cursor);
    if (parentStat) {
      if (parentStat.isSymbolicLink()) {
        throw tarError('PLUGIN_ARCHIVE_PATH_ESCAPE', `归档父目录包含软链，拒绝写入: ${label}`);
      }
      let parentReal: string;
      try {
        parentReal = realpathSync.native(cursor);
      } catch {
        throw tarError('PLUGIN_ARCHIVE_PATH_ESCAPE', `无法解析归档父目录真实路径: ${label}`);
      }
      if (parentReal !== destReal && !isStrictlyInside(destReal, parentReal)) {
        throw tarError('PLUGIN_ARCHIVE_PATH_ESCAPE', `归档父目录真实路径逃逸目标目录: ${label} -> ${parentReal}`);
      }
      if (parentReal !== cursor) {
        throw tarError('PLUGIN_ARCHIVE_PATH_ESCAPE', `归档父目录存在软链重定向，拒绝写入: ${label} -> ${parentReal}`);
      }
      break;
    }
    const next = path.dirname(cursor);
    if (next === cursor) {
      throw tarError('PLUGIN_ARCHIVE_PATH_ESCAPE', `归档父目录越界: ${label}`);
    }
    cursor = next;
  }
}

async function verifyExtractedPackageTree(destReal: string, packageRoot: string, archivePath: string): Promise<string> {
  // 强制校验 package 是真实目录、package/package.json 是真实普通文件（严禁为软链）
  const pkgRootStat = await lstatOrNull(packageRoot);
  if (!pkgRootStat) {
    throw tarError('PLUGIN_SOURCE_BAD_ARCHIVE', `插件包里没有 package 目录: ${archivePath}`);
  }
  if (pkgRootStat.isSymbolicLink() || !pkgRootStat.isDirectory()) {
    throw tarError('PLUGIN_ARCHIVE_PATH_ESCAPE', `插件包根目录必须是真实目录且禁止为软链: ${archivePath}`);
  }
  const packageReal = realpathSync.native(packageRoot);
  if (!isStrictlyInside(destReal, packageReal)) {
    throw tarError('PLUGIN_ARCHIVE_PATH_ESCAPE', `插件包根目录真实路径逃逸目标目录: ${archivePath}`);
  }

  const pkgJsonPath = path.join(packageReal, 'package.json');
  const pkgJsonStat = await lstatOrNull(pkgJsonPath);
  if (!pkgJsonStat) {
    throw tarError('PLUGIN_SOURCE_BAD_ARCHIVE', `插件包里没有 package.json: ${archivePath}`);
  }
  if (pkgJsonStat.isSymbolicLink() || !pkgJsonStat.isFile()) {
    throw tarError(
      'PLUGIN_ARCHIVE_PATH_ESCAPE',
      `插件包 package/package.json 必须是真实普通文件且禁止为软链: ${archivePath}`,
    );
  }

  // 递归 lstat 遍历 destReal 下所有条目，使用 OS 原生 realpath 拦截任何包外软链、链式逃逸与悬空软链
  const walkAndVerify = async (dir: string): Promise<void> => {
    const names = await readdir(dir);
    for (const name of names) {
      const full = path.join(dir, name);
      const st = await lstat(full);
      if (st.isSymbolicLink()) {
        const relLabel = path.relative(destReal, full);
        if (!isStrictlyInside(packageReal, full)) {
          throw tarError('PLUGIN_ARCHIVE_PATH_ESCAPE', `归档包含包根目录之外的软链: ${relLabel}`);
        }
        let resolvedReal: string;
        try {
          resolvedReal = realpathSync.native(full);
        } catch (error) {
          const code = (error as NodeJS.ErrnoException)?.code ?? 'UNKNOWN';
          throw tarError('PLUGIN_ARCHIVE_PATH_ESCAPE', `归档包含悬空或不可解析的软链 (${code}): ${relLabel}`);
        }
        if (!isStrictlyInside(packageReal, resolvedReal)) {
          throw tarError(
            'PLUGIN_ARCHIVE_PATH_ESCAPE',
            `归档软链最终真实路径逃逸包根目录: ${relLabel} -> ${resolvedReal}`,
          );
        }
        continue;
      }
      if (st.isDirectory()) {
        await walkAndVerify(full);
      }
    }
  };
  await walkAndVerify(destReal);
  return packageReal;
}

/** 仅在内存中核验 SHA-256 并读取 `.tgz` 内 `package/package.json`，零落盘、零执行代码。 */
export async function readPackageJsonFromTgz(
  archivePath: string,
  options: { expectedSha256?: string } = {},
): Promise<unknown> {
  const gz = await readFile(archivePath);
  verifyArchiveBufferHash(gz, archivePath, options.expectedSha256);
  const tarBuf = await inflateTgz(gz, archivePath);
  const entries = parseTarBuffer(tarBuf);
  if (entries.some((entry) => entry.path === 'package' && entry.type === 'symlink')) {
    throw tarError('PLUGIN_ARCHIVE_PATH_ESCAPE', `插件包根目录禁止为软链: ${archivePath}`);
  }
  const pkgEntries = entries.filter((entry) => entry.path === 'package/package.json');
  if (pkgEntries.some((entry) => entry.type !== 'file')) {
    throw tarError(
      'PLUGIN_ARCHIVE_PATH_ESCAPE',
      `插件包 package/package.json 必须是普通文件且禁止为软链: ${archivePath}`,
    );
  }
  if (pkgEntries.length === 0) {
    throw tarError('PLUGIN_SOURCE_BAD_ARCHIVE', `插件包里没有普通文件 package/package.json: ${archivePath}`);
  }
  if (pkgEntries.length > 1) {
    throw tarError('PLUGIN_SOURCE_BAD_ARCHIVE', `归档包含重复的 package/package.json 条目: ${archivePath}`);
  }
  const pkgEntry = pkgEntries[0]!;
  try {
    return JSON.parse(pkgEntry.data.toString('utf8'));
  } catch {
    throw tarError('PLUGIN_SOURCE_BAD_ARCHIVE', `package/package.json 不是合法 JSON: ${archivePath}`);
  }
}

/** 纯 Node 解包 `.tgz`（零外部 `tar` 进程依赖），强制拦截路径穿越、目录软链重定向与链式逃逸软硬链。 */
export async function extractTgzPureNode(
  archivePath: string,
  destination: string,
  options: { expectedSha256?: string } = {},
): Promise<string> {
  const gz = await readFile(archivePath);
  verifyArchiveBufferHash(gz, archivePath, options.expectedSha256);
  const tarBuf = await inflateTgz(gz, archivePath);
  const entries = parseTarBuffer(tarBuf);

  await mkdir(destination, { recursive: true });
  const destReal = realpathSync.native(destination);
  const packageRoot = path.join(destReal, 'package');

  try {
    const symlinkEntries: ParsedTarEntry[] = [];
    for (const entry of entries) {
      const targetPath = path.resolve(destReal, ...entry.path.split('/'));
      if (entry.type === 'symlink') {
        assertInsideRoot(destReal, targetPath, entry.path);
        symlinkEntries.push(entry);
        continue;
      }
      await assertSafeDestinationPath(destReal, targetPath, entry.path);
      if (entry.type === 'dir') {
        await mkdir(targetPath, { recursive: true });
        continue;
      }
      await mkdir(path.dirname(targetPath), { recursive: true });
      await writeFile(targetPath, entry.data);
      await chmod(targetPath, (entry.mode & 0o111) !== 0 ? 0o755 : 0o644);
    }

    for (const entry of symlinkEntries) {
      const linkTarget = entry.linkname ?? '';
      if (
        !linkTarget ||
        linkTarget.includes('\0') ||
        linkTarget.startsWith('/') ||
        linkTarget.startsWith('\\') ||
        /^[A-Za-z]:/.test(linkTarget)
      ) {
        throw tarError('PLUGIN_SOURCE_BAD_ARCHIVE', `归档包含不安全的软链目标: ${entry.path} -> ${linkTarget}`);
      }
      const linkPath = path.resolve(destReal, ...entry.path.split('/'));
      await assertSafeDestinationPath(destReal, linkPath, entry.path, { rejectExisting: true });
      const resolvedTarget = path.resolve(path.dirname(linkPath), linkTarget);
      const allowedRoot = entry.path.startsWith('package/') ? packageRoot : destReal;
      assertInsideRoot(allowedRoot, resolvedTarget, `${entry.path} -> ${linkTarget}`);
      await mkdir(path.dirname(linkPath), { recursive: true });
      await symlink(linkTarget, linkPath);
    }

    return await verifyExtractedPackageTree(destReal, packageRoot, archivePath);
  } catch (error) {
    await rm(destReal, { recursive: true, force: true }).catch((rmErr) => {
      ignoreExpectedCleanupError(rmErr, 'enoent', { context: `extractTgzPureNode:cleanup:${destReal}` });
    });
    throw error;
  }
}
