/**
 * 插件安装器文件系统与摘要协作者：路径边界守卫、样式校验、目录 SHA-256 缓存、
 * 清单读取、残留路径收集与旧版 `data.db` 抢救迁移。
 */
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, lstat, mkdir, readdir, readFile, readlink, realpath, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { Store } from '../store';
import { ignoreExpectedCleanupError } from '../../shared/expected-error.ts';
import type { PluginAdminCaller, PluginDisposeReason, PluginUninstallResult } from '../../shared/types.ts';
import { PLUGIN_ID_RE, validatePluginPackage, type PluginPackage } from './package.ts';
import type { PluginState } from './registry.ts';
import type { PluginSettings } from './settings.ts';

/** 插件目录里的运行时数据：算摘要、卸载清理时按这个区分「代码」和「数据」 */
export const RUNTIME_FILES = new Set(['data.db', 'data.db-wal', 'data.db-shm']);

export function isRuntimeFile(name: string): boolean {
  return RUNTIME_FILES.has(name);
}

export function pluginError(code: string, message: string): never {
  throw Object.assign(new Error(message), { code });
}

/** 严格单段合法插件 ID 校验：严禁空串、`.` 开头（如 `.runtime` / `.staging`）、`/`、`\`、`..`。 */
export function assertValidPluginId(id: string): string {
  if (typeof id !== 'string' || !PLUGIN_ID_RE.test(id) || id.includes('..')) {
    pluginError('PLUGIN_ID_INVALID', `非法的插件 ID: ${JSON.stringify(id)}`);
  }
  return id;
}

/**
 * 强守卫：确保磁盘写/删/移操作的目标目录严格位于受管根目录内部（防删库硬红线，PC3）。
 */
export function assertInsideManagedRoot(dir: string, managedRoot: string): string {
  const resolvedRoot = path.resolve(managedRoot);
  const resolvedDir = path.resolve(dir);
  if (!resolvedDir.startsWith(resolvedRoot + path.sep)) {
    pluginError('PLUGIN_PATH_ESCAPE', `拒绝操作受管目录之外的路径: ${resolvedDir}`);
  }
  return resolvedDir;
}

/** 校验 `warren.styles` 声明的每个 `.css` 文件在包目录内真实存在且不越界。 */
export async function assertPluginStylesExist(dir: string, styles: string[] | undefined): Promise<void> {
  if (!styles || styles.length === 0) return;
  const realRoot = await realpath(dir).catch(() => path.resolve(dir));
  for (const rel of styles) {
    const candidate = path.resolve(dir, rel);
    if (!candidate.startsWith(path.resolve(dir) + path.sep)) {
      pluginError('PLUGIN_STYLE_INVALID', `warren.styles 路径越界: ${rel}`);
    }
    let st;
    let realCandidate: string;
    try {
      [st, realCandidate] = await Promise.all([stat(candidate), realpath(candidate)]);
    } catch {
      pluginError('PLUGIN_STYLE_MISSING', `warren.styles 声明的样式文件不存在: ${rel}`);
    }
    if (!realCandidate.startsWith(realRoot + path.sep) || !st.isFile()) {
      pluginError('PLUGIN_STYLE_INVALID', `warren.styles 必须指向包内普通 .css 文件: ${rel}`);
    }
  }
}

export function isStrictSameOrInside(candidate: string, parent: string): boolean {
  const resolvedCandidate = path.resolve(candidate);
  const resolvedParent = path.resolve(parent);
  return resolvedCandidate === resolvedParent || resolvedCandidate.startsWith(resolvedParent + path.sep);
}

/** 安全判断文件/目录元数据，仅对 ENOENT 返回 null，其余错误继续上抛。 */
export async function statIfExists(targetPath: string): Promise<Awaited<ReturnType<typeof stat>> | null> {
  try {
    return await stat(targetPath);
  } catch (error) {
    if (ignoreExpectedCleanupError(error, 'enoent', { context: `stat:${targetPath}` })) {
      return null;
    }
    throw error;
  }
}

/** 安全读取符号链接敏感元数据，仅对 ENOENT 返回 null，其余错误继续上抛。 */
async function lstatIfExists(targetPath: string): Promise<Awaited<ReturnType<typeof lstat>> | null> {
  try {
    return await lstat(targetPath);
  } catch (error) {
    if (ignoreExpectedCleanupError(error, 'enoent', { context: `lstat:${targetPath}` })) {
      return null;
    }
    throw error;
  }
}

/** 读取插件目录下原始 `package.json` JSON 对象（不做 apiVersion / engines 校验，供兼容性评估使用）。 */
export async function readRawPluginPackageAt(dir: string): Promise<unknown> {
  const file = path.join(dir, 'package.json');
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    pluginError('PLUGIN_PACKAGE_MISSING', `读取 ${file} 失败`);
  }
}

/** 从指定插件目录读取并校验 `package.json`。 */
export async function readPluginPackageAt(dir: string): Promise<PluginPackage> {
  const raw = await readRawPluginPackageAt(dir);
  const validation = validatePluginPackage(raw);
  if (!validation.ok || !validation.package) {
    pluginError('PLUGIN_PACKAGE_INVALID', validation.errors.join('; '));
  }
  return validation.package;
}

const HASH_READ_CONCURRENCY = 16;

interface CachedFileHash {
  mtimeNs: bigint;
  ino: bigint;
  size: bigint;
  sha256: string;
}

const FILE_HASH_CACHE = new Map<string, CachedFileHash>();

/**
 * 计算插件目录（含 `node_modules` 实际文件内容与软链目标）的 SHA-256 摘要，
 * 使用 `(mtimeNs, ino, size)` 内存缓存加速二次校验并可检出等长字节篡改（M12）。
 */
export async function hashPluginDir(dir: string): Promise<string> {
  const entriesList: Array<
    { kind: 'file'; relative: string; fullPath: string } | { kind: 'symlink'; relative: string; target: string }
  > = [];

  const collect = async (current: string, prefix: string): Promise<void> => {
    const entries = (await readdir(current, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const fullPath = path.join(current, entry.name);
      if (entry.isSymbolicLink()) {
        const target = await readlink(fullPath);
        entriesList.push({ kind: 'symlink', relative, target });
        continue;
      }
      if (entry.isDirectory()) {
        await collect(fullPath, relative);
        continue;
      }
      if (isRuntimeFile(entry.name)) continue;
      if (entry.isFile()) {
        entriesList.push({ kind: 'file', relative, fullPath });
      }
    }
  };
  await collect(dir, '');

  const fileItems = entriesList.filter(
    (item): item is { kind: 'file'; relative: string; fullPath: string } => item.kind === 'file',
  );
  const fileHashes = new Map<string, string>();
  let cursor = 0;
  const workers = Array.from({ length: Math.min(HASH_READ_CONCURRENCY, fileItems.length) }, async () => {
    while (true) {
      const index = cursor;
      cursor += 1;
      if (index >= fileItems.length) break;
      const item = fileItems[index]!;
      const st = await stat(item.fullPath, { bigint: true });
      const cached = FILE_HASH_CACHE.get(item.fullPath);
      if (cached && cached.mtimeNs === st.mtimeNs && cached.ino === st.ino && cached.size === st.size) {
        fileHashes.set(item.fullPath, cached.sha256);
        continue;
      }
      const data = await readFile(item.fullPath);
      const digest = createHash('sha256').update(data).digest('hex');
      if (FILE_HASH_CACHE.size > 50_000) FILE_HASH_CACHE.clear();
      FILE_HASH_CACHE.set(item.fullPath, {
        mtimeNs: st.mtimeNs,
        ino: st.ino,
        size: st.size,
        sha256: digest,
      });
      fileHashes.set(item.fullPath, digest);
    }
  });
  await Promise.all(workers);

  const hash = createHash('sha256');
  for (const item of entriesList) {
    if (item.kind === 'symlink') {
      hash.update('L\0');
      hash.update(item.relative);
      hash.update('\0');
      hash.update(item.target);
      hash.update('\0');
    } else {
      hash.update('F\0');
      hash.update(item.relative);
      hash.update('\0');
      hash.update(fileHashes.get(item.fullPath)!);
      hash.update('\0');
    }
  }
  return hash.digest('hex');
}

/** 拷贝插件目录内存在的运行时 SQLite 文件（缺失的 `-wal`/`-shm` 仅按 ENOENT 忽略）。 */
export async function copyRuntimeData(from: string, to: string): Promise<void> {
  for (const name of RUNTIME_FILES) {
    const src = path.join(from, name);
    try {
      await cp(src, path.join(to, name), { force: true, recursive: false });
    } catch (error) {
      ignoreExpectedCleanupError(error, 'enoent', { context: `copyRuntimeData:${name}` });
    }
  }
}

/**
 * 保留数据卸载前，若旧版插件代码目录仍残存未迁移的 `data.db`（含 `-wal`/`-shm`），
 * 且独立数据目录尚未建立 `data.db`，则先安全迁移过去再删代码目录；
 * 若目标 `data.db` 已存在，绝不拿旧 WAL/DB 覆盖活跃库。
 */
async function migrateLegacyRuntimeFiles(fromDir: string, toDir: string): Promise<void> {
  if (path.resolve(fromDir) === path.resolve(toDir)) return;
  const legacyDb = path.join(fromDir, 'data.db');
  const targetDb = path.join(toDir, 'data.db');
  const legacySt = await lstatIfExists(legacyDb);
  if (!legacySt || legacySt.isSymbolicLink() || !legacySt.isFile()) return;
  const hasTarget = Boolean(await statIfExists(targetDb));
  if (hasTarget) return;
  await mkdir(toDir, { recursive: true });
  for (const name of RUNTIME_FILES) {
    const src = path.join(fromDir, name);
    const srcSt = await lstatIfExists(src);
    if (!srcSt || srcSt.isSymbolicLink() || !srcSt.isFile()) continue;
    await cp(src, path.join(toDir, name), { force: false, errorOnExist: false, recursive: false });
  }
}

/** 收集删除失败后的残留文件/目录路径（有上限，防止大目录撑爆 IPC）。 */
async function collectResidualPaths(dir: string, limit = 50): Promise<string[]> {
  if (!existsSync(dir)) return [];
  const found: string[] = [];
  const walk = async (current: string): Promise<void> => {
    if (found.length >= limit) return;
    try {
      const entries = await readdir(current, { withFileTypes: true });
      if (entries.length === 0) {
        found.push(current);
        return;
      }
      for (const entry of entries) {
        if (found.length >= limit) break;
        const full = path.join(current, entry.name);
        if (entry.isDirectory()) {
          await walk(full);
        } else {
          found.push(full);
        }
      }
    } catch {
      found.push(current);
    }
  };
  await walk(dir);
  return found.length > 0 ? found : [dir];
}

/** 合并受管目录条目与已登记 `devLinkPath` 插件 ID，按字母序去重返回。 */
export async function listPluginIds(
  root: string,
  state: PluginState,
  cachedEntries?: string[],
): Promise<{
  entries: string[];
  allIds: string[];
}> {
  let entries = cachedEntries;
  if (!entries) {
    try {
      entries = (await readdir(root, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
        .map((entry) => entry.name)
        .sort((a, b) => a.localeCompare(b));
    } catch (error) {
      ignoreExpectedCleanupError(error, 'enoent', { context: `listPluginIds:${root}` });
      entries = [];
    }
  }
  const devLinkedIds = Object.entries(state.installs)
    .filter(([, rec]) => Boolean(rec.devLinkPath))
    .map(([id]) => id);
  const allIds = [...new Set([...entries, ...devLinkedIds])].sort((a, b) => a.localeCompare(b));
  return { entries, allIds };
}

/** 无论 `purgeData` 真假，卸载时必须撤销 secret 密钥；清单损坏时走 DB 兜底清理。 */
async function purgePluginSecrets(
  id: string,
  db: DatabaseSync,
  readPackage: (id: string) => Promise<PluginPackage>,
  settingsFor: (id: string, pkg?: PluginPackage) => Promise<PluginSettings>,
): Promise<void> {
  try {
    const pkg = await readPackage(id);
    await (await settingsFor(id, pkg)).purge(pkg.contributes.settings);
  } catch (error) {
    console.warn(
      `[plugins:uninstall] 读取 ${id} 清单失败，按兜底路径清理 secret:`,
      error instanceof Error ? error.message : error,
    );
    try {
      db.prepare("DELETE FROM plugin_values WHERE plugin_id = ? AND scope = 'secret'").run(id);
    } catch (dbError) {
      console.warn(`[plugins:uninstall] 清理 ${id} secret 失败:`, dbError instanceof Error ? dbError.message : dbError);
    }
  }
}

/** 删除受管代码目录并按需抢救旧版 `data.db*`；失败时如实收集残留路径。 */
async function removeManagedPluginCode(
  managedDir: string,
  dataDir: string,
  purgeData: boolean,
  residualPaths: string[],
): Promise<boolean> {
  const managedExists = existsSync(managedDir);
  // 默认保留数据：删受管包目录前先抢救未迁移的旧版 data.db* 到独立 plugin-data 目录（绝不从 devLinkPath 搬移）
  if (!purgeData && managedExists) {
    await migrateLegacyRuntimeFiles(managedDir, dataDir);
  }
  if (managedExists) {
    try {
      await rm(managedDir, { recursive: true, force: true });
    } catch (error) {
      console.warn(
        `[plugins:uninstall] 删除插件代码目录失败 (${managedDir}):`,
        error instanceof Error ? error.message : error,
      );
      residualPaths.push(...(await collectResidualPaths(managedDir)));
    }
  }
  const removedCode = !existsSync(managedDir);
  if (!removedCode && !residualPaths.some((p) => p === managedDir || p.startsWith(managedDir + path.sep))) {
    residualPaths.push(...(await collectResidualPaths(managedDir)));
  }
  return removedCode;
}

/** 彻底卸载时删除独立 `plugin-data/<id>` 并清空 DB 记录；有残留则如实返回 `false`。 */
async function purgePluginDataDir(
  id: string,
  dataDir: string,
  db: DatabaseSync,
  residualPaths: string[],
): Promise<boolean> {
  try {
    await rm(dataDir, { recursive: true, force: true });
  } catch (error) {
    console.warn(
      `[plugins:uninstall] 删除插件数据目录失败 (${dataDir}):`,
      error instanceof Error ? error.message : error,
    );
  }
  let purgedData = true;
  if (existsSync(dataDir)) {
    residualPaths.push(...(await collectResidualPaths(dataDir)));
    purgedData = false;
  }
  try {
    db.prepare('DELETE FROM plugin_values WHERE plugin_id = ?').run(id);
    db.prepare('DELETE FROM plugin_logs WHERE plugin_id = ?').run(id);
  } catch (error) {
    console.warn(`[plugins:uninstall] 清空 ${id} 数据库残留失败:`, error instanceof Error ? error.message : error);
  }
  return purgedData;
}

export interface UninstallPluginDeps {
  root: string;
  db: DatabaseSync;
  store: Store;
  getState: () => PluginState;
  saveState: () => Promise<void>;
  managedDirFor: (id: string) => string;
  readPackage: (id: string) => Promise<PluginPackage>;
  settingsFor: (id: string, pkg?: PluginPackage) => Promise<PluginSettings>;
  restoreProxiesForPlugin?: (id: string) => Promise<string[]>;
  disable: (id: string, reason?: PluginDisposeReason, options?: { skipProxyRestore?: boolean }) => Promise<void>;
  unwatchDev?: (id: string) => Promise<void>;
  deleteStatus: (id: string) => void;
  invalidateMetadataCache: (id?: string) => void;
  onChange: () => void;
}

/** 透明分级卸载：停用 → 恢复托管代理 → 清理 secret → 抢救/删目录 → 可选清数据 → 落盘。 */
export async function uninstallPlugin(
  id: string,
  options: { purgeData?: boolean; adminCaller?: PluginAdminCaller },
  deps: UninstallPluginDeps,
): Promise<PluginUninstallResult> {
  assertValidPluginId(id);
  const purgeData = options.purgeData === true;
  const actor = options.adminCaller === 'agent-rpc' ? 'agent' : 'human';
  const state = deps.getState();
  if (state.installs[id]?.devLinkPath) {
    await deps.unwatchDev?.(id);
  }
  // 卸载路径跳过 disable 内置回退，由下方在 worker 退出后独占执行并收集 restoredProxyEnvIds
  await deps.disable(id, 'disable', { skipProxyRestore: true }).catch((error) => {
    console.warn(`[plugins:uninstall] disable ${id} 失败，继续卸载:`, error instanceof Error ? error.message : error);
  });

  // 在删除 plugin_values 之前先执行代理恢复钩子（worker 已在 disable 中确认退出）
  let restoredProxyEnvIds: string[] = [];
  if (deps.restoreProxiesForPlugin) {
    try {
      restoredProxyEnvIds = await deps.restoreProxiesForPlugin(id);
    } catch (error) {
      console.warn(
        `[plugins:uninstall] 恢复插件 ${id} 接管的代理失败:`,
        error instanceof Error ? error.message : error,
      );
    }
  }

  await purgePluginSecrets(id, deps.db, deps.readPackage, deps.settingsFor);

  // PC3 防删库硬红线：卸载仅准操作 managedDirFor(id)（绝对禁止接触 devLinkPath 开发者源码目录）
  const managedDir = deps.managedDirFor(id);
  assertInsideManagedRoot(managedDir, deps.root);
  const dataRoot = path.join(path.dirname(deps.root), 'plugin-data');
  const dataDir = assertInsideManagedRoot(path.join(dataRoot, id), dataRoot);
  const residualPaths: string[] = [];
  const removedCode = await removeManagedPluginCode(managedDir, dataDir, purgeData, residualPaths);
  const purgedData = purgeData ? await purgePluginDataDir(id, dataDir, deps.db, residualPaths) : false;

  state.enabled = state.enabled.filter((entry) => entry !== id);
  delete state.granted[id];
  if (state.revoked) delete state.revoked[id];
  delete state.installs[id];
  if (state.skillExposed) delete state.skillExposed[id];
  deps.deleteStatus(id);
  deps.invalidateMetadataCache(id);
  await deps.saveState();
  deps.onChange();
  deps.store.record({
    id: crypto.randomUUID(),
    type: 'plugin.uninstalled',
    actor,
    message: `plugin ${id} uninstalled${purgeData ? ' (purged data)' : ''}`,
    createdAt: new Date().toISOString(),
  });

  const uniqueResiduals = [...new Set(residualPaths)];
  return {
    removedCode,
    purgedData,
    ...(restoredProxyEnvIds.length > 0 ? { restoredProxyEnvIds } : {}),
    ...(uniqueResiduals.length > 0 ? { residualPaths: uniqueResiduals } : {}),
  };
}
