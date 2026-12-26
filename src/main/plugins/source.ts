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
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { cp, lstat, mkdir, readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { promisify } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import { validatePluginPackage, type PluginPackage } from './package.ts';
import { ignoreExpectedCleanupError } from '../../shared/expected-error.ts';
import {
  computeFileSha256,
  extractTgzPureNode,
  isStrictlyInside,
  readPackageJsonFromTgz,
  type ParsedTarEntry,
} from './source-tar.ts';

export { computeFileSha256, extractTgzPureNode, readPackageJsonFromTgz };
export type { ParsedTarEntry };

const execFileAsync = promisify(execFile);
const COMMAND_TIMEOUT_MS = 180_000;
const NPM_CACHE = path.join(os.tmpdir(), 'warren-npm-cache');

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

const SUPPLY_CHAIN_RC_FILES = ['.npmrc', '.yarnrc', '.yarnrc.yml'] as const;

/**
 * 清除**临时**克隆或 `.tgz` 解包目录内的 `.npmrc` / `.yarnrc` / `.yarnrc.yml`，防止供应链投毒。
 * 铁律：严禁对用户本地 `path:` 源码目录调用本函数！
 */
export async function stripSupplyChainRcFiles(tempDir: string): Promise<string[]> {
  const removed: string[] = [];
  for (const name of SUPPLY_CHAIN_RC_FILES) {
    const candidate = path.join(tempDir, name);
    try {
      const st = await lstat(candidate);
      if (st.isFile() || st.isSymbolicLink()) {
        await rm(candidate, { force: true });
        removed.push(name);
      }
    } catch (error) {
      ignoreExpectedCleanupError(error, 'enoent', { context: `stripSupplyChainRc:${name}` });
    }
  }
  return removed;
}

function resolveEmptyNpmUserConfig(): string {
  return process.platform === 'win32' ? 'NUL' : '/dev/null';
}

function resolveEmptyNpmGlobalConfig(): string {
  // npm 11 拒绝 userconfig 与 globalconfig 指向同一路径（报 double-loading config），故 globalconfig 指向独立空文件
  const filePath = path.join(NPM_CACHE, '_empty_global.npmrc');
  try {
    mkdirSync(NPM_CACHE, { recursive: true });
    if (!existsSync(filePath)) writeFileSync(filePath, '', 'utf8');
    return filePath;
  } catch (err) {
    console.warn('[plugins:source] 创建空 global npmrc 失败:', err instanceof Error ? err.message : String(err));
    return process.platform === 'win32' ? 'NUL' : '/dev/null';
  }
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
  } catch (err) {
    ignoreExpectedCleanupError(err, 'enoent', { context: 'plugins:source:realpath' });
  }
  for (const dir of String(baseEnv.PATH || '').split(path.delimiter)) {
    pushDir(dir);
  }
  for (const fallback of ['/opt/homebrew/bin', '/usr/local/bin']) {
    if (existsSync(fallback)) pushDir(fallback);
  }
  const sanitizedEnv: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (/^npm_config_/i.test(key) || /^yarn_/i.test(key)) continue;
    sanitizedEnv[key] = value;
  }
  const emptyUserConfig = resolveEmptyNpmUserConfig();
  const emptyGlobalConfig = resolveEmptyNpmGlobalConfig();
  return {
    ...sanitizedEnv,
    PATH: dirs.join(path.delimiter),
    npm_config_cache: NPM_CACHE,
    npm_config_logs_dir: path.join(NPM_CACHE, '_logs'),
    npm_config_userconfig: emptyUserConfig,
    npm_config_globalconfig: emptyGlobalConfig,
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
  // 供应链防投毒：克隆至临时目录后立即剥离 .npmrc / .yarnrc / .yarnrc.yml（绝不触碰用户本地 path: 源码）
  await stripSupplyChainRcFiles(destination);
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
    (err: unknown) => {
      ignoreExpectedCleanupError(err, 'enoent', { context: 'plugins:source:statNodeModules' });
      return false;
    },
  );
  if (hasNodeModules) {
    const missing: string[] = [];
    for (const depName of depNames) {
      const depPkgPath = path.join(dependencyDirFor(nodeModulesDir, depName), 'package.json');
      const exists = await stat(depPkgPath).then(
        (st) => st.isFile(),
        (err: unknown) => {
          ignoreExpectedCleanupError(err, 'enoent', { context: 'plugins:source:statDepPkg' });
          return false;
        },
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
  // 供应链防投毒：在临时解包目录中剥离可能混入归档的 .npmrc / .yarnrc / .yarnrc.yml
  await stripSupplyChainRcFiles(packageDir);
  return packageDir;
}

async function prepareFromPack(
  spec: PluginSourceSpec,
  stage: string,
  options: PreparePluginSourceOptions,
): Promise<{ packageDir: string; resolved: string; cleanup: string; offline: boolean; officialSha256?: string }> {
  const work = path.join(stage, 'work');
  await mkdir(work, { recursive: true });

  if (spec.kind === 'official') {
    if (!options.archivePath || !options.expectedSha256) {
      throw sourceError('OFFICIAL_ARCHIVE_REQUIRED', `官方插件 ${spec.value} 必须提供已解析的离线归档路径与 SHA-256`);
    }
    const resolvedSpec = { archivePath: options.archivePath, sha256: options.expectedSha256 };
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
    const info = await stat(sourcePath).catch((err: unknown) => {
      ignoreExpectedCleanupError(err, 'enoent', { context: 'plugins:source:statPath' });
      return null;
    });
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
