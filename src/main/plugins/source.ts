/**
 * 插件安装源。
 *
 * 所有来源最终都收敛成一个包含合法 `package.json#warren` 的包目录：
 * - `official:<id>`：随包离线 `.tgz` 归档，先校验 SHA-256，再用纯 Node `zlib` + USTAR/PAX tar 解包，
 *   全程零外部 `npm` / `git` / `tar` 子进程；
 * - `path:<dir>` / `path:<file.tgz>`：本地 `.tgz` 同样走纯 Node 解包；
 * - `npm:` / `git:` / 裸目录：保持既有开发与第三方插件打包安装流。
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { chmod, cp, lstat, mkdir, readdir, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import { gunzip } from 'node:zlib';
import { validatePluginPackage, type PluginPackage } from './package.ts';

const execFileAsync = promisify(execFile);
const gunzipAsync = promisify(gunzip);
const COMMAND_TIMEOUT_MS = 180_000;
const NPM_CACHE = path.join(os.tmpdir(), 'warren-npm-cache');
const MAX_TAR_OUTPUT_BYTES = 256 * 1024 * 1024;
const MAX_TAR_ENTRIES = 25_000;

export type PluginSourceKind = 'path' | 'npm' | 'git' | 'official';

export interface PluginSourceSpec {
  kind: PluginSourceKind;
  /** 去掉前缀后的值 */
  value: string;
  /** 用户原始输入，安装记录里保留这个形状 */
  raw: string;
}

export interface PreparedPlugin {
  /** 已解包、已安装运行时依赖的包目录 */
  dir: string;
  package: PluginPackage;
  source: string;
  /** 实际解析结果：npm 版本 / git commit / 绝对路径 / official:<id>@<ver> */
  resolved: string;
  /** 临时工作目录，调用方搬走 dir 后删掉 */
  cleanupDir: string;
  /** 仅 `official:` 源经 SHA-256 校验通过后填充 */
  officialSha256?: string;
}

export interface PreparePluginSourceOptions {
  /** 若传入，则本地 `.tgz` 在解包前必须匹配该 SHA-256（大小写不敏感）。 */
  expectedSha256?: string;
  /** 离线模式：严禁回退调用外部 `npm install` 安装缺失依赖。 */
  offline?: boolean;
  /** 覆盖 `official:<id>` 的归档路径（由宿主/安装器注入）。 */
  archivePath?: string;
  /** 覆盖 `official:<id>` 的目录清单位置（用于单测）。 */
  officialCatalogDir?: string;
}

export interface ParsedTarEntry {
  path: string;
  type: 'file' | 'dir' | 'symlink';
  mode: number;
  linkname?: string;
  data: Buffer;
}

export function parsePluginSource(input: string): PluginSourceSpec {
  const raw = String(input || '').trim();
  if (!raw) throw sourceError('PLUGIN_SOURCE_EMPTY', '安装源不能为空');
  if (raw.startsWith('official:')) {
    const value = raw.slice(9).trim();
    if (!value || !/^[a-z0-9][a-z0-9.-]*$/.test(value)) {
      throw sourceError('PLUGIN_SOURCE_INVALID', `非法的 official 插件 ID: ${JSON.stringify(value)}`);
    }
    return { kind: 'official', value, raw: `official:${value}` };
  }
  if (raw.startsWith('npm:')) {
    const value = raw.slice(4).trim();
    if (!value) throw sourceError('PLUGIN_SOURCE_INVALID', 'npm: 后面需要包名');
    return { kind: 'npm', value, raw };
  }
  if (raw.startsWith('git:')) {
    const value = raw.slice(4).trim();
    if (!value) throw sourceError('PLUGIN_SOURCE_INVALID', 'git: 后面需要仓库地址');
    return { kind: 'git', value, raw };
  }
  if (raw.startsWith('path:')) {
    const value = raw.slice(5).trim();
    if (!value) throw sourceError('PLUGIN_SOURCE_INVALID', 'path: 后面需要目录');
    return { kind: 'path', value, raw };
  }
  // 裸目录是 CLI 最自然的写法；不是另一套兼容协议。
  return { kind: 'path', value: raw, raw: `path:${raw}` };
}

/**
 * 为受管子命令构建稳定的环境变量：
 * macOS 打包版 `.app` 经 Finder/LaunchServices 启动时 `PATH` 只有 `/usr/bin:/bin:/usr/sbin:/sbin`，
 * 即使 `resolveTool('npm')` 通过回退路径找到了 `/opt/homebrew/bin/npm`，其 `#!/usr/bin/env node` 仍会因
 * PATH 缺同级 `node` 失败。此处将可执行文件及真实路径所在目录前置到 PATH 并去重。
 */
export function buildToolEnv(executable: string, baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const dirs: string[] = [];
  const pushDir = (dir: string | undefined) => {
    if (dir && !dirs.includes(dir)) dirs.push(dir);
  };
  pushDir(path.dirname(executable));
  try {
    pushDir(path.dirname(realpathSync(executable)));
  } catch {
    // 软链目标不可解析时保留原始目录即可
  }
  for (const dir of String(baseEnv.PATH || '').split(path.delimiter)) {
    pushDir(dir);
  }
  for (const fallback of ['/opt/homebrew/bin', '/usr/local/bin']) {
    if (existsSync(fallback)) pushDir(fallback);
  }
  return {
    ...baseEnv,
    PATH: dirs.join(path.delimiter),
    npm_config_cache: NPM_CACHE,
    npm_config_logs_dir: path.join(NPM_CACHE, '_logs'),
    npm_config_ignore_scripts: 'true',
  };
}

export async function runPublished(file: string, args: string[], cwd?: string): Promise<string> {
  return run(file, args, cwd);
}

async function run(file: string, args: string[], cwd?: string): Promise<string> {
  const executable = resolveTool(file);
  try {
    const result = await execFileAsync(executable, args, {
      cwd,
      timeout: COMMAND_TIMEOUT_MS,
      maxBuffer: 16 * 1024 * 1024,
      env: buildToolEnv(executable),
    });
    return String(result.stdout);
  } catch (error) {
    const err = error as Error & { stderr?: string };
    const detail = String(err.stderr || err.message || err).trim();
    throw sourceError('PLUGIN_SOURCE_COMMAND_FAILED', `${executable} ${args.join(' ')} 失败: ${detail}`);
  }
}

function resolveTool(name: string): string {
  const configured =
    name === 'npm' ? process.env.WARREN_NPM : name === 'git' ? process.env.WARREN_GIT : process.env.WARREN_TAR;
  if (configured && existsSync(configured)) return configured;
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  const fallbacks =
    name === 'npm'
      ? [path.join(os.homedir(), '.local/bin/npm'), '/opt/homebrew/bin/npm', '/usr/local/bin/npm']
      : name === 'git'
        ? ['/usr/bin/git', '/opt/homebrew/bin/git', '/usr/local/bin/git']
        : ['/usr/bin/tar', '/bin/tar'];
  const found = fallbacks.find((candidate) => existsSync(candidate));
  if (found) return found;
  throw sourceError(
    `PLUGIN_${name.toUpperCase()}_NOT_FOUND`,
    `找不到 ${name}；设置 ${name === 'npm' ? 'WARREN_NPM' : name === 'git' ? 'WARREN_GIT' : 'WARREN_TAR'} 指向可执行文件`,
  );
}

function sourceError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

export function sha256Buffer(buffer: Buffer): string {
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
      throw sourceError(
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
    throw sourceError('PLUGIN_SOURCE_BAD_ARCHIVE', `tar header 八进制字段非法: ${JSON.stringify(str)}`);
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
    throw sourceError(
      'PLUGIN_SOURCE_BAD_ARCHIVE',
      `tar header 校验和不匹配: expected=${stored}, actual=${unsignedSum}`,
    );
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
      throw sourceError('PLUGIN_SOURCE_BAD_ARCHIVE', 'PAX 扩展头长度字段非法');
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
    throw sourceError('PLUGIN_SOURCE_BAD_ARCHIVE', `归档包含非法路径: ${JSON.stringify(rawPath)}`);
  }
  if (rawPath.startsWith('/') || rawPath.startsWith('\\') || /^[A-Za-z]:/.test(rawPath)) {
    throw sourceError('PLUGIN_SOURCE_BAD_ARCHIVE', `归档包含绝对路径: ${rawPath}`);
  }
  const normalizedSlash = rawPath
    .replace(/\\/g, '/')
    .replace(/^(?:\.\/)+/, '')
    .replace(/\/+$/, '');
  if (!normalizedSlash || normalizedSlash === '.') return '';
  const segments = normalizedSlash.split('/');
  if (segments.some((seg) => seg === '..' || seg === '')) {
    throw sourceError('PLUGIN_SOURCE_BAD_ARCHIVE', `归档包含非法路径段（疑似路径穿越）: ${rawPath}`);
  }
  return segments.join('/');
}

function parseTarBuffer(tarBuffer: Buffer): ParsedTarEntry[] {
  const entries: ParsedTarEntry[] = [];
  let offset = 0;
  let totalBytes = 0;
  let paxGlobal: Record<string, string> = {};
  let paxNext: Record<string, string> = {};
  let gnuLongName: string | undefined;
  let gnuLongLink: string | undefined;

  while (offset + 512 <= tarBuffer.length) {
    const header = tarBuffer.subarray(offset, offset + 512);
    let allZero = true;
    for (let i = 0; i < 512; i += 1) {
      if (header[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) break;

    verifyTarHeaderChecksum(header);
    const typeCode = header[156] === 0 ? '0' : String.fromCharCode(header[156]!);
    const rawSize = parseTarOctal(header, 124, 12);
    const mode = parseTarOctal(header, 100, 8);
    const rawName = readCString(header, 0, 100);
    const rawLink = readCString(header, 157, 100);
    const magic = readCString(header, 257, 6);
    const rawPrefix = magic === 'ustar' ? readCString(header, 345, 155) : '';

    offset += 512;
    const effectiveSize =
      typeCode !== 'x' && typeCode !== 'g' && paxNext.size !== undefined ? Number.parseInt(paxNext.size, 10) : rawSize;
    if (!Number.isFinite(effectiveSize) || effectiveSize < 0 || offset + effectiveSize > tarBuffer.length) {
      throw sourceError('PLUGIN_SOURCE_BAD_ARCHIVE', `归档条目越界或长度非法: ${rawName}`);
    }
    const payload = tarBuffer.subarray(offset, offset + effectiveSize);
    offset += Math.ceil(effectiveSize / 512) * 512;

    if (typeCode === 'x') {
      paxNext = { ...paxNext, ...parsePaxHeaders(payload) };
      continue;
    }
    if (typeCode === 'g') {
      paxGlobal = { ...paxGlobal, ...parsePaxHeaders(payload) };
      continue;
    }
    if (typeCode === 'L') {
      gnuLongName = payload.toString('utf8').replace(/\0+$/, '');
      continue;
    }
    if (typeCode === 'K') {
      gnuLongLink = payload.toString('utf8').replace(/\0+$/, '');
      continue;
    }

    const mergedPax = { ...paxGlobal, ...paxNext };
    paxNext = {};

    const entryPathRaw = mergedPax.path ?? gnuLongName ?? (rawPrefix ? `${rawPrefix}/${rawName}` : rawName);
    const entryLinkRaw = mergedPax.linkpath ?? gnuLongLink ?? rawLink;
    gnuLongName = undefined;
    gnuLongLink = undefined;

    const cleanPath = normalizeAndValidateTarPath(entryPathRaw);
    if (!cleanPath) continue;
    // 跳过 macOS AppleDouble 元数据文件
    if (path.posix.basename(cleanPath).startsWith('._')) continue;

    if (typeCode === '1') {
      throw sourceError('PLUGIN_SOURCE_BAD_ARCHIVE', `归档包含不允许的硬链条目: ${cleanPath}`);
    }
    if (typeCode !== '0' && typeCode !== '5' && typeCode !== '2') {
      throw sourceError('PLUGIN_SOURCE_BAD_ARCHIVE', `归档包含不允许的特殊条目类型 (${typeCode}): ${cleanPath}`);
    }

    if (entries.length >= MAX_TAR_ENTRIES) {
      throw sourceError('PLUGIN_SOURCE_BAD_ARCHIVE', `归档文件数量超过安全上限 (${MAX_TAR_ENTRIES})`);
    }
    totalBytes += payload.length;
    if (totalBytes > MAX_TAR_OUTPUT_BYTES) {
      throw sourceError('PLUGIN_SOURCE_BAD_ARCHIVE', `归档解压总大小超过安全上限 (${MAX_TAR_OUTPUT_BYTES} bytes)`);
    }

    entries.push({
      path: cleanPath,
      type: typeCode === '5' ? 'dir' : typeCode === '2' ? 'symlink' : 'file',
      mode: mode & 0o777,
      ...(typeCode === '2' ? { linkname: entryLinkRaw } : {}),
      data: payload,
    });
  }

  return entries;
}

async function inflateTgz(archiveBuffer: Buffer, archiveLabel: string): Promise<Buffer> {
  try {
    return await gunzipAsync(archiveBuffer, { maxOutputLength: MAX_TAR_OUTPUT_BYTES });
  } catch (error) {
    throw sourceError(
      'PLUGIN_SOURCE_BAD_ARCHIVE',
      `插件归档解压失败（${archiveLabel}）: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function isStrictlyInside(root: string, candidate: string): boolean {
  const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  return candidate.startsWith(prefix);
}

function assertInsideRoot(root: string, candidate: string, label: string): void {
  const rel = path.relative(root, candidate);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw sourceError('PLUGIN_SOURCE_BAD_ARCHIVE', `归档路径逃逸目标目录: ${label}`);
  }
}

async function assertSafeDestinationPath(
  destReal: string,
  targetPath: string,
  label: string,
  options: { rejectExisting?: boolean } = {},
): Promise<void> {
  assertInsideRoot(destReal, targetPath, label);
  const existingTarget = await lstat(targetPath).catch((error: NodeJS.ErrnoException) => {
    if (error?.code === 'ENOENT') return null;
    throw error;
  });
  if (existingTarget?.isSymbolicLink()) {
    throw sourceError('PLUGIN_ARCHIVE_PATH_ESCAPE', `拒绝覆盖已存在的软链目标: ${label}`);
  }
  if (options.rejectExisting && existingTarget) {
    throw sourceError('PLUGIN_ARCHIVE_PATH_ESCAPE', `拒绝覆盖已存在的条目以创建软链: ${label}`);
  }

  let cursor = path.dirname(targetPath);
  while (cursor !== destReal) {
    if (!isStrictlyInside(destReal, cursor)) {
      throw sourceError('PLUGIN_ARCHIVE_PATH_ESCAPE', `归档父目录逃逸目标目录: ${label}`);
    }
    const parentStat = await lstat(cursor).catch((error: NodeJS.ErrnoException) => {
      if (error?.code === 'ENOENT') return null;
      throw error;
    });
    if (parentStat) {
      if (parentStat.isSymbolicLink()) {
        throw sourceError('PLUGIN_ARCHIVE_PATH_ESCAPE', `归档父目录包含软链，拒绝写入: ${label}`);
      }
      let parentReal: string;
      try {
        parentReal = realpathSync.native(cursor);
      } catch {
        throw sourceError('PLUGIN_ARCHIVE_PATH_ESCAPE', `无法解析归档父目录真实路径: ${label}`);
      }
      if (parentReal !== destReal && !isStrictlyInside(destReal, parentReal)) {
        throw sourceError('PLUGIN_ARCHIVE_PATH_ESCAPE', `归档父目录真实路径逃逸目标目录: ${label} -> ${parentReal}`);
      }
      if (parentReal !== cursor) {
        throw sourceError(
          'PLUGIN_ARCHIVE_PATH_ESCAPE',
          `归档父目录存在软链重定向，拒绝写入: ${label} -> ${parentReal}`,
        );
      }
      break;
    }
    const next = path.dirname(cursor);
    if (next === cursor) {
      throw sourceError('PLUGIN_ARCHIVE_PATH_ESCAPE', `归档父目录越界: ${label}`);
    }
    cursor = next;
  }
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
    throw sourceError('PLUGIN_ARCHIVE_PATH_ESCAPE', `插件包根目录禁止为软链: ${archivePath}`);
  }
  const pkgEntries = entries.filter((entry) => entry.path === 'package/package.json');
  if (pkgEntries.some((entry) => entry.type !== 'file')) {
    throw sourceError(
      'PLUGIN_ARCHIVE_PATH_ESCAPE',
      `插件包 package/package.json 必须是普通文件且禁止为软链: ${archivePath}`,
    );
  }
  if (pkgEntries.length === 0) {
    throw sourceError('PLUGIN_SOURCE_BAD_ARCHIVE', `插件包里没有普通文件 package/package.json: ${archivePath}`);
  }
  if (pkgEntries.length > 1) {
    throw sourceError('PLUGIN_SOURCE_BAD_ARCHIVE', `归档包含重复的 package/package.json 条目: ${archivePath}`);
  }
  const pkgEntry = pkgEntries[0]!;
  try {
    return JSON.parse(pkgEntry.data.toString('utf8'));
  } catch {
    throw sourceError('PLUGIN_SOURCE_BAD_ARCHIVE', `package/package.json 不是合法 JSON: ${archivePath}`);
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
        throw sourceError('PLUGIN_SOURCE_BAD_ARCHIVE', `归档包含不安全的软链目标: ${entry.path} -> ${linkTarget}`);
      }
      const linkPath = path.resolve(destReal, ...entry.path.split('/'));
      await assertSafeDestinationPath(destReal, linkPath, entry.path, { rejectExisting: true });
      const resolvedTarget = path.resolve(path.dirname(linkPath), linkTarget);
      const allowedRoot = entry.path.startsWith('package/') ? packageRoot : destReal;
      assertInsideRoot(allowedRoot, resolvedTarget, `${entry.path} -> ${linkTarget}`);
      await mkdir(path.dirname(linkPath), { recursive: true });
      await symlink(linkTarget, linkPath);
    }

    // 强制校验 package 是真实目录、package/package.json 是真实普通文件（严禁为软链）
    const pkgRootStat = await lstat(packageRoot).catch((error: NodeJS.ErrnoException) => {
      if (error?.code === 'ENOENT') return null;
      throw error;
    });
    if (!pkgRootStat) {
      throw sourceError('PLUGIN_SOURCE_BAD_ARCHIVE', `插件包里没有 package 目录: ${archivePath}`);
    }
    if (pkgRootStat.isSymbolicLink() || !pkgRootStat.isDirectory()) {
      throw sourceError('PLUGIN_ARCHIVE_PATH_ESCAPE', `插件包根目录必须是真实目录且禁止为软链: ${archivePath}`);
    }
    const packageReal = realpathSync.native(packageRoot);
    if (!isStrictlyInside(destReal, packageReal)) {
      throw sourceError('PLUGIN_ARCHIVE_PATH_ESCAPE', `插件包根目录真实路径逃逸目标目录: ${archivePath}`);
    }

    const pkgJsonPath = path.join(packageReal, 'package.json');
    const pkgJsonStat = await lstat(pkgJsonPath).catch((error: NodeJS.ErrnoException) => {
      if (error?.code === 'ENOENT') return null;
      throw error;
    });
    if (!pkgJsonStat) {
      throw sourceError('PLUGIN_SOURCE_BAD_ARCHIVE', `插件包里没有 package.json: ${archivePath}`);
    }
    if (pkgJsonStat.isSymbolicLink() || !pkgJsonStat.isFile()) {
      throw sourceError(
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
            throw sourceError('PLUGIN_ARCHIVE_PATH_ESCAPE', `归档包含包根目录之外的软链: ${relLabel}`);
          }
          let resolvedReal: string;
          try {
            resolvedReal = realpathSync.native(full);
          } catch (error) {
            const code = (error as NodeJS.ErrnoException)?.code ?? 'UNKNOWN';
            throw sourceError('PLUGIN_ARCHIVE_PATH_ESCAPE', `归档包含悬空或不可解析的软链 (${code}): ${relLabel}`);
          }
          if (!isStrictlyInside(packageReal, resolvedReal)) {
            throw sourceError(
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
  } catch (error) {
    await rm(destReal, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

async function npmPack(spec: string, destination: string): Promise<{ archive: string; name: string; version: string }> {
  if (spec.startsWith('-')) {
    throw sourceError('PLUGIN_SOURCE_INVALID', `非法的 npm 安装源: ${spec}`);
  }
  const output = await run(
    'npm',
    ['pack', '--json', '--pack-destination', destination, '--ignore-scripts', '--', spec],
    destination,
  );
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch {
    throw sourceError('PLUGIN_SOURCE_BAD_NPM_OUTPUT', `npm pack 没返回 JSON: ${output.slice(0, 500)}`);
  }
  const item = Array.isArray(parsed) ? (parsed[0] as Record<string, unknown> | undefined) : undefined;
  const filename = typeof item?.filename === 'string' ? item.filename : '';
  const name = typeof item?.name === 'string' ? item.name : '';
  const version = typeof item?.version === 'string' ? item.version : '';
  if (!filename || !name || !version) {
    throw sourceError('PLUGIN_SOURCE_BAD_NPM_OUTPUT', `npm pack 返回缺字段: ${JSON.stringify(parsed).slice(0, 500)}`);
  }
  return { archive: path.join(destination, filename), name, version };
}

async function cloneGit(value: string, destination: string): Promise<{ dir: string; commit: string }> {
  const hashAt = value.lastIndexOf('#');
  const repo = hashAt >= 0 ? value.slice(0, hashAt) : value;
  const ref = hashAt >= 0 ? value.slice(hashAt + 1) : '';
  if (!repo) throw sourceError('PLUGIN_SOURCE_INVALID', 'git: 后面需要仓库地址');
  if (repo.startsWith('-') || /^ext::/i.test(repo)) {
    throw sourceError('PLUGIN_SOURCE_INVALID', `非法的 git 仓库地址: ${repo}`);
  }
  if (ref && ref.startsWith('-')) {
    throw sourceError('PLUGIN_SOURCE_INVALID', `非法的 git ref: ${ref}`);
  }
  await run('git', ['clone', '--depth', '1', '--', repo, destination]);
  if (ref) {
    await run('git', ['fetch', '--depth', '1', '--', 'origin', ref], destination);
    await run('git', ['checkout', '--detach', 'FETCH_HEAD'], destination);
  }
  const commit = (await run('git', ['rev-parse', 'HEAD'], destination)).trim();
  return { dir: destination, commit };
}

function dependencyDirFor(nodeModulesDir: string, depName: string): string {
  return path.join(nodeModulesDir, ...depName.split('/'));
}

async function installRuntimeDependencies(dir: string, options: { offline?: boolean } = {}): Promise<void> {
  const raw = JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8')) as {
    dependencies?: Record<string, string>;
  };
  const depNames = raw.dependencies ? Object.keys(raw.dependencies) : [];
  if (depNames.length === 0) return;

  const nodeModulesDir = path.join(dir, 'node_modules');
  const hasNodeModules = await stat(nodeModulesDir).then(
    (st) => st.isDirectory(),
    () => false,
  );
  if (hasNodeModules) {
    const missing: string[] = [];
    for (const depName of depNames) {
      const depPkgPath = path.join(dependencyDirFor(nodeModulesDir, depName), 'package.json');
      const exists = await stat(depPkgPath).then(
        (st) => st.isFile(),
        () => false,
      );
      if (!exists) missing.push(depName);
    }
    if (missing.length === 0) return;
    if (options.offline) {
      throw sourceError(
        'PLUGIN_OFFLINE_DEPS_MISSING',
        `离线插件包缺少内嵌运行时依赖: ${missing.join(', ')}（离线模式拒绝调用外部 npm）`,
      );
    }
  } else if (options.offline) {
    throw sourceError(
      'PLUGIN_OFFLINE_DEPS_MISSING',
      `离线插件包缺少 node_modules（声明依赖: ${depNames.join(', ')}），离线模式拒绝调用外部 npm`,
    );
  }

  await run('npm', ['install', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', '--no-package-lock'], dir);
}

async function assertNoUnsafeLinksRecursive(rootDir: string): Promise<void> {
  const rootReal = realpathSync.native(rootDir);
  const walk = async (dir: string): Promise<void> => {
    const names = await readdir(dir);
    for (const name of names) {
      const full = path.join(dir, name);
      const st = await lstat(full);
      if (st.isSymbolicLink()) {
        let targetReal: string;
        try {
          targetReal = realpathSync.native(full);
        } catch {
          throw sourceError(
            'PLUGIN_ARCHIVE_UNSAFE_LINK',
            `归档包含悬空或不可解析的软链: ${path.relative(rootReal, full)}`,
          );
        }
        if (!isStrictlyInside(rootReal, targetReal)) {
          throw sourceError(
            'PLUGIN_ARCHIVE_UNSAFE_LINK',
            `归档软链越界指向包根目录外: ${path.relative(rootReal, full)} -> ${targetReal}`,
          );
        }
        continue;
      }
      if (st.isFile() && st.nlink > 1) {
        throw sourceError('PLUGIN_ARCHIVE_UNSAFE_LINK', `归档包含硬链文件: ${path.relative(rootReal, full)}`);
      }
      if (st.isDirectory()) {
        await walk(full);
      }
    }
  };
  await walk(rootReal);
}

async function extractArchive(
  archive: string,
  destination: string,
  options: { expectedSha256?: string } = {},
): Promise<string> {
  let packageDir: string;
  try {
    packageDir = await extractTgzPureNode(archive, destination, options);
  } catch (error) {
    const err = error as Error & { code?: string };
    const message = err?.message ?? String(error);
    if (
      err?.code === 'PLUGIN_ARCHIVE_PATH_ESCAPE' ||
      (err?.code === 'PLUGIN_SOURCE_BAD_ARCHIVE' && /(软链|硬链|逃逸)/.test(message))
    ) {
      throw sourceError('PLUGIN_ARCHIVE_UNSAFE_LINK', message);
    }
    throw error;
  }
  await assertNoUnsafeLinksRecursive(packageDir);
  return packageDir;
}

async function resolveOfficialArchiveInline(
  pluginId: string,
  explicitCatalogDir?: string,
): Promise<{ archivePath: string; sha256: string }> {
  const resourcesPath = (process as { resourcesPath?: string }).resourcesPath;
  const packagedDir = resourcesPath ? path.join(resourcesPath, 'official-plugins') : undefined;
  const devDir = path.resolve(import.meta.dirname, '..', '..', '..', 'build', 'official-plugins');
  const catalogDir = explicitCatalogDir
    ? path.resolve(explicitCatalogDir)
    : packagedDir && existsSync(path.join(packagedDir, 'official-catalog.json'))
      ? packagedDir
      : devDir;
  const catalogFile = path.join(catalogDir, 'official-catalog.json');
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(catalogFile, 'utf8'));
  } catch {
    throw sourceError('OFFICIAL_CATALOG_MISSING', `无法读取官方插件目录清单: ${catalogFile}`);
  }
  const items = Array.isArray((parsed as { plugins?: unknown })?.plugins)
    ? ((parsed as { plugins: Array<Record<string, unknown>> }).plugins ?? [])
    : Array.isArray(parsed)
      ? (parsed as Array<Record<string, unknown>>)
      : [];
  const hit = items.find((item) => item?.id === pluginId);
  if (!hit || typeof hit.archiveFileName !== 'string' || typeof hit.sha256 !== 'string') {
    throw sourceError('OFFICIAL_PLUGIN_NOT_FOUND', `官方目录中不存在插件: ${pluginId}`);
  }
  if (hit.archiveFileName.includes('/') || hit.archiveFileName.includes('\\') || hit.archiveFileName.includes('..')) {
    throw sourceError('OFFICIAL_CATALOG_INVALID', `官方插件归档文件名非法: ${hit.archiveFileName}`);
  }
  return {
    archivePath: path.join(catalogDir, hit.archiveFileName),
    sha256: hit.sha256,
  };
}

async function prepareFromPack(
  spec: PluginSourceSpec,
  stage: string,
  options: PreparePluginSourceOptions,
): Promise<{ packageDir: string; resolved: string; cleanup: string; offline: boolean; officialSha256?: string }> {
  const work = path.join(stage, 'work');
  await mkdir(work, { recursive: true });

  if (spec.kind === 'official') {
    const resolvedSpec =
      options.archivePath && options.expectedSha256
        ? { archivePath: options.archivePath, sha256: options.expectedSha256 }
        : await resolveOfficialArchiveInline(spec.value, options.officialCatalogDir);
    const packageDir = await extractArchive(resolvedSpec.archivePath, path.join(stage, 'unpacked'), {
      expectedSha256: resolvedSpec.sha256,
    });
    return {
      packageDir,
      resolved: resolvedSpec.archivePath,
      cleanup: stage,
      offline: true,
      officialSha256: resolvedSpec.sha256.toLowerCase(),
    };
  }

  if (spec.kind === 'path') {
    const sourcePath = path.resolve(spec.value);
    const info = await stat(sourcePath).catch(() => null);
    if (info?.isFile() && /\.(?:tgz|tar\.gz)$/i.test(sourcePath)) {
      const packageDir = await extractArchive(sourcePath, path.join(stage, 'unpacked'), {
        expectedSha256: options.expectedSha256,
      });
      return { packageDir, resolved: sourcePath, cleanup: stage, offline: options.offline === true };
    }
    if (!info?.isDirectory()) throw sourceError('PLUGIN_SOURCE_NOT_FOUND', `插件目录不存在: ${sourcePath}`);
    const packed = await npmPack(sourcePath, work);
    const packageDir = await extractArchive(packed.archive, path.join(stage, 'unpacked'));
    return { packageDir, resolved: sourcePath, cleanup: stage, offline: options.offline === true };
  }

  if (spec.kind === 'git') {
    const repo = await cloneGit(spec.value, path.join(stage, 'repo'));
    const packed = await npmPack(repo.dir, work);
    const packageDir = await extractArchive(packed.archive, path.join(stage, 'unpacked'));
    return { packageDir, resolved: repo.commit, cleanup: stage, offline: false };
  }

  const packed = await npmPack(spec.value, work);
  const packageDir = await extractArchive(packed.archive, path.join(stage, 'unpacked'));
  return { packageDir, resolved: `${packed.name}@${packed.version}`, cleanup: stage, offline: false };
}

/**
 * 解析、打包/验哈希、纯 Node 解包、校验、装依赖（离线完备包零 `npm` 调用）。
 *
 * 返回的 `dir` 还在临时目录里；调用方必须把它搬进受管目录，然后删掉 `cleanupDir`。
 */
export async function preparePluginSource(
  input: string,
  stagingRoot: string,
  options: PreparePluginSourceOptions = {},
): Promise<PreparedPlugin> {
  const spec = parsePluginSource(input);
  await mkdir(stagingRoot, { recursive: true });
  const stage = path.join(stagingRoot, `source-${crypto.randomUUID()}`);
  await mkdir(stage, { recursive: true });
  try {
    const prepared = await prepareFromPack(spec, stage, options);
    // PA3 / M3：大小写不敏感拒绝包根目录存在保留前缀 `_v`，防与 warren-plugin://<id>/_v/<rev>/ 协议路径冲突
    const topEntries = await readdir(prepared.packageDir);
    if (topEntries.some((entry) => entry.toLowerCase() === '_v')) {
      throw sourceError('PLUGIN_RESERVED_PATH', '插件包根目录禁止包含保留名称 "_v"（用于协议版本前缀）');
    }
    const raw = JSON.parse(await readFile(path.join(prepared.packageDir, 'package.json'), 'utf8'));
    const validation = validatePluginPackage(raw);
    if (!validation.ok || !validation.package) {
      throw sourceError('PLUGIN_PACKAGE_INVALID', validation.errors.join('; '));
    }
    await installRuntimeDependencies(prepared.packageDir, { offline: prepared.offline });
    return {
      dir: prepared.packageDir,
      package: validation.package,
      source: spec.kind === 'path' ? `path:${path.resolve(spec.value)}` : `${spec.kind}:${spec.value}`,
      resolved:
        spec.kind === 'official'
          ? `official:${validation.package.id}@${validation.package.version}`
          : prepared.resolved,
      cleanupDir: prepared.cleanup,
      ...(prepared.officialSha256 ? { officialSha256: prepared.officialSha256 } : {}),
    };
  } catch (error) {
    await rm(stage, { recursive: true, force: true });
    throw error;
  }
}

/** 安装时把包目录搬到受管目录；同文件系统优先原子 rename，`EXDEV` 回退深拷贝。 */
export async function movePreparedPlugin(prepared: PreparedPlugin, target: string): Promise<void> {
  try {
    await rename(prepared.dir, target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'EXDEV') throw error;
    await cp(prepared.dir, target, { recursive: true, force: false, errorOnExist: true, verbatimSymlinks: true });
  }
}

export async function cleanupPreparedPlugin(prepared: PreparedPlugin): Promise<void> {
  await rm(prepared.cleanupDir, { recursive: true, force: true });
}
