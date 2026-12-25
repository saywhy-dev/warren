/**
 * 插件本地开发目录直链（PC3）协作者：路径边界与 macOS TCC 预检、直链元数据写入、
 * 解除关联与托管副本恢复、以及开发目录离线时的存根投影。
 */
import { constants as fsConstants, existsSync } from 'node:fs';
import { access, readdir, readFile, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Store } from '../store';
import { tierOf } from '../../shared/permissions.ts';
import type { InstalledPlugin, PluginDevUnlinkResult, PluginDisposeReason, PluginStatus } from '../../shared/types.ts';
import { needsUserConfirmation, satisfiesEngines, validatePluginPackage, type PluginPackage } from './package.ts';
import type { PluginState } from './registry.ts';
import {
  assertPluginStylesExist,
  hashPluginDir,
  isStrictSameOrInside,
  pluginError,
  statIfExists,
} from './installer-fs.ts';

export interface DevLinkDeps {
  root: string;
  appVersion: string;
  store: Store;
  getState: () => PluginState;
  saveState: () => Promise<void>;
  managedDirFor: (id: string) => string;
  deleteStatus: (id: string) => void;
  disable: (id: string, reason?: PluginDisposeReason) => Promise<void>;
  unwatchDev?: (id: string) => Promise<void>;
  invalidateMetadataCache: (id?: string) => void;
  onChange: () => void;
  one: (id: string) => Promise<InstalledPlugin>;
}

/** 构造开发目录离线或清单损坏时的只读存根记录，避免阻塞其它插件列表展示。 */
export function buildOfflineDevStub(
  id: string,
  devLinkPath: string,
  reason: string,
  state: PluginState,
  status: { status: PluginStatus; detail?: string },
): InstalledPlugin {
  const install = state.installs[id];
  return {
    id,
    packageName: install?.packageName || id,
    name: id,
    version: install?.version || '0.0.0',
    apiVersion: '4',
    runtime: 'sandbox',
    permissions: [],
    granted: [...(state.granted[id] ?? [])],
    ...(state.revoked?.[id]?.length ? { revoked: [...state.revoked[id]!] } : {}),
    needsConfirmation: [],
    enabled: state.enabled.includes(id),
    skillExposed: state.skillExposed?.[id] !== false,
    status: status.status === 'disabled' ? 'error' : status.status,
    statusDetail: status.detail || reason,
    contributes: { commands: [], settings: [], surfaces: [], rpc: [] },
    settings: [],
    dir: devLinkPath,
    installedAt: install?.installedAt || '',
    digest: install?.digest || '',
    source: install?.source || `path:${devLinkPath}`,
    resolved: install?.resolved || devLinkPath,
    devLinkPath,
  };
}

function isErrnoTccDenied(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException)?.code;
  return code === 'EACCES' || code === 'EPERM';
}

async function resolveSafeDevDir(rawDir: string, managedRoot: string): Promise<string> {
  const trimmed = String(rawDir ?? '').trim();
  if (!trimmed) {
    pluginError('PLUGIN_DEV_PATH_INVALID', '开发目录路径不能为空');
  }
  const resolved = path.resolve(trimmed);
  let realDir: string;
  try {
    realDir = await realpath(resolved);
  } catch (error) {
    if (isErrnoTccDenied(error)) {
      pluginError(
        'PLUGIN_DEV_TCC_DENIED',
        `macOS 系统权限拦截了对开发目录 ${resolved} 的访问；请在「系统设置 → 隐私与安全性 → 文件与文件夹」授权 Warren，或将插件移出受保护目录（例如 ~/dev/ 或 /tmp/）`,
      );
    }
    pluginError('PLUGIN_DEV_PATH_NOT_FOUND', `开发目录不存在或不可访问: ${resolved}`);
  }
  const st = await statIfExists(realDir);
  if (!st?.isDirectory()) {
    pluginError('PLUGIN_DEV_PATH_INVALID', `开发关联目标必须是目录: ${realDir}`);
  }

  const fsRoot = path.parse(realDir).root;
  const realHome = await realpath(os.homedir()).catch(() => path.resolve(os.homedir()));
  const realTmp = await realpath(os.tmpdir()).catch(() => path.resolve(os.tmpdir()));
  const warrenHome = process.env.WARREN_HOME
    ? path.resolve(process.env.WARREN_HOME)
    : path.join(os.homedir(), '.warren');
  const realWarrenHome = await realpath(warrenHome).catch(() => warrenHome);
  const realManagedRoot = await realpath(managedRoot).catch(() => path.resolve(managedRoot));

  if (
    realDir === fsRoot ||
    realDir === realHome ||
    realDir === realTmp ||
    isStrictSameOrInside(realDir, realWarrenHome) ||
    isStrictSameOrInside(realDir, realManagedRoot)
  ) {
    pluginError('PLUGIN_DEV_PATH_FORBIDDEN', `拒绝关联高危或受管目录: ${realDir}`);
  }
  return realDir;
}

/** PC3：预检开发目录路径边界、macOS TCC 读取权限与清单合法性。 */
export async function preflightDevLink(
  rawDir: string,
  options: { managedRoot: string; appVersion: string },
): Promise<{ realDir: string; pkg: PluginPackage }> {
  const realDir = await resolveSafeDevDir(rawDir, options.managedRoot);

  try {
    await access(realDir, fsConstants.R_OK);
    await readdir(realDir);
  } catch (error) {
    if (isErrnoTccDenied(error)) {
      pluginError(
        'PLUGIN_DEV_TCC_DENIED',
        `macOS 系统权限拦截了对开发目录 ${realDir} 的读取；请在「系统设置 → 隐私与安全性 → 文件与文件夹」授权 Warren，或将插件移出 ~/Documents 等受保护目录`,
      );
    }
    throw error;
  }

  const topEntries = await readdir(realDir);
  if (topEntries.some((entry) => entry.toLowerCase() === '_v')) {
    pluginError('PLUGIN_RESERVED_PATH', '插件目录根目录禁止包含保留名称 "_v"（用于协议版本前缀）');
  }

  let rawPkg: unknown;
  try {
    rawPkg = JSON.parse(await readFile(path.join(realDir, 'package.json'), 'utf8'));
  } catch (error) {
    pluginError(
      'PLUGIN_PACKAGE_MISSING',
      `开发目录缺少合法的 package.json: ${realDir} (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  const validation = validatePluginPackage(rawPkg);
  if (!validation.ok || !validation.package) {
    pluginError('PLUGIN_PACKAGE_INVALID', validation.errors.join('; '));
  }
  const pkg = validation.package;
  if (pkg.engines?.warren && !satisfiesEngines(pkg.engines.warren, options.appVersion)) {
    pluginError('PLUGIN_ENGINE_MISMATCH', `插件要求 warren ${pkg.engines.warren}，当前 ${options.appVersion}`);
  }
  await assertPluginStylesExist(realDir, pkg.styles);
  return { realDir, pkg };
}

function syncPermissionsForPackage(state: PluginState, pkg: PluginPackage, pruneEmptyGranted: boolean): void {
  const id = pkg.id;
  const prevGranted = new Set(state.granted[id] ?? []);
  const nextGranted = pkg.permissions.filter((p) => tierOf(p) === 'granted' || prevGranted.has(p));
  if (nextGranted.length || !pruneEmptyGranted) state.granted[id] = nextGranted;
  else delete state.granted[id];

  const nextConfirm = new Set(needsUserConfirmation(pkg.permissions));
  const prunedRevoked = (state.revoked?.[id] ?? []).filter((p) => nextConfirm.has(p));
  state.revoked ??= {};
  if (prunedRevoked.length) state.revoked[id] = prunedRevoked;
  else delete state.revoked[id];
}

/** PC3：在锁内记录 `devLinkPath` 元数据并保留已有托管目录不改动。 */
export async function recordDevLink(
  realDir: string,
  pkg: PluginPackage,
  actor: 'human' | 'agent',
  deps: Pick<DevLinkDeps, 'getState' | 'saveState' | 'invalidateMetadataCache' | 'store'>,
): Promise<void> {
  const state = deps.getState();
  const id = pkg.id;
  const prev = state.installs[id];
  syncPermissionsForPackage(state, pkg, false);

  state.installs[id] = {
    installedAt: prev?.installedAt ?? new Date().toISOString(),
    digest: prev?.digest ?? '',
    version: pkg.version,
    packageName: pkg.packageName,
    source: prev?.source || `path:${realDir}`,
    resolved: realDir,
    devLinkPath: realDir,
  };
  if (!state.enabled.includes(id)) state.enabled.push(id);
  deps.invalidateMetadataCache(id);
  await deps.saveState();
  deps.store.record({
    id: crypto.randomUUID(),
    type: 'plugin.dev.linked',
    actor,
    message: `plugin ${id} linked to dev dir ${realDir}`,
    createdAt: new Date().toISOString(),
  });
}

async function tryRestoreManagedCopy(
  id: string,
  managedDir: string,
  install: PluginState['installs'][string],
  state: PluginState,
): Promise<boolean> {
  if (!existsSync(path.join(managedDir, 'package.json'))) return false;
  try {
    const raw = JSON.parse(await readFile(path.join(managedDir, 'package.json'), 'utf8'));
    const validation = validatePluginPackage(raw);
    if (!validation.ok || !validation.package) return false;
    const restoredPkg = validation.package;
    const digest = await hashPluginDir(managedDir);
    const nextInstall = { ...install };
    delete nextInstall.devLinkPath;
    nextInstall.digest = digest;
    nextInstall.version = restoredPkg.version;
    nextInstall.packageName = restoredPkg.packageName;
    nextInstall.resolved = nextInstall.source.startsWith('path:') ? managedDir : restoredPkg.version;
    state.installs[id] = nextInstall;
    syncPermissionsForPackage(state, restoredPkg, true);
    return true;
  } catch (error) {
    console.warn(`[plugins:devUnlink] 恢复插件 ${id} 托管副本失败:`, error instanceof Error ? error.message : error);
    return false;
  }
}

/** PC3：解除开发目录关联；若存在托管安装则恢复回托管版本，绝不删除开发者目录。 */
export async function devUnlink(
  id: string,
  actor: 'human' | 'agent',
  deps: DevLinkDeps,
): Promise<PluginDevUnlinkResult> {
  const state = deps.getState();
  const install = state.installs[id];
  if (!install?.devLinkPath) {
    pluginError('PLUGIN_NOT_DEV_LINKED', `插件 ${id} 当前未处于开发关联状态`);
  }
  await deps.unwatchDev?.(id);
  await deps.disable(id, 'disable').catch((error) => {
    console.warn(`[plugins:devUnlink] disable ${id} 失败:`, error instanceof Error ? error.message : error);
  });

  const managedDir = deps.managedDirFor(id);
  const restoredManaged = await tryRestoreManagedCopy(id, managedDir, install, state);

  if (!restoredManaged) {
    state.enabled = state.enabled.filter((entry) => entry !== id);
    delete state.granted[id];
    if (state.revoked) delete state.revoked[id];
    delete state.installs[id];
    if (state.skillExposed) delete state.skillExposed[id];
    deps.deleteStatus(id);
  }

  deps.invalidateMetadataCache(id);
  await deps.saveState();
  deps.store.record({
    id: crypto.randomUUID(),
    type: 'plugin.dev.unlinked',
    actor,
    message: `plugin ${id} dev link removed${restoredManaged ? ' (restored managed copy)' : ''}`,
    createdAt: new Date().toISOString(),
  });
  deps.onChange();

  if (restoredManaged) {
    return { unlinked: true, restoredManaged: true, plugin: await deps.one(id) };
  }
  return { unlinked: true, restoredManaged: false };
}
