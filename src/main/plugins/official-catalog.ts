/**
 * 官方随包离线插件目录读取与零副作用预览。
 *
 * 铁律：
 * - `previewOfficialPlugin` 仅只读读取 `official-catalog.json`、校验 `.tgz` 存在性与 SHA-256、
 *   并在内存中解析 `package/package.json` 检查宿主 `apiVersion` 兼容性；
 *   绝不执行插件 JS 代码、不写 SQLite 授权表、不搬入受管目录、不启子进程、不合成 Skill。
 * - 本模块零顶层运行时 `import electron`，可由 `node --test` 直接加载。
 */
import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import type { OfficialPluginCatalogItem, OfficialPluginPreview } from '../../shared/types.ts';
import { PLUGIN_API_VERSION, validatePluginPackage } from './package.ts';
import { computeFileSha256, readPackageJsonFromTgz } from './source.ts';
import { resolveRepoPath } from '../runtime-path.ts';
import { ignoreExpectedCleanupError } from '../../shared/expected-error.ts';

function catalogError(code: string, message: string): never {
  throw Object.assign(new Error(message), { code });
}

function isSafeArchiveFileName(fileName: unknown): fileName is string {
  return (
    typeof fileName === 'string' &&
    fileName.length > 0 &&
    !fileName.includes('/') &&
    !fileName.includes('\\') &&
    !fileName.includes('..') &&
    /\.(?:tgz|tar\.gz)$/i.test(fileName)
  );
}

/** 定位官方随包插件目录：显式注入 > 打包态 `resourcesPath/official-plugins` > 开发态 `build/official-plugins`。 */
export function resolveOfficialCatalogDir(explicitDir?: string): string {
  if (explicitDir && explicitDir.trim()) {
    return path.resolve(explicitDir);
  }
  const resourcesPath = (process as { resourcesPath?: string }).resourcesPath;
  if (resourcesPath) {
    const packagedDir = path.join(resourcesPath, 'official-plugins');
    if (existsSync(path.join(packagedDir, 'official-catalog.json'))) {
      return packagedDir;
    }
  }
  return resolveRepoPath(['build', 'official-plugins']);
}

function normalizeCatalogItem(raw: unknown): OfficialPluginCatalogItem {
  if (!raw || typeof raw !== 'object') {
    catalogError('OFFICIAL_CATALOG_INVALID', 'official-catalog.json 条目不是对象');
  }
  const entry = raw as Record<string, unknown>;
  const id = typeof entry.id === 'string' ? entry.id.trim() : '';
  if (!id || !/^[a-z0-9][a-z0-9.-]*$/.test(id)) {
    catalogError('OFFICIAL_CATALOG_INVALID', `official-catalog.json 插件 ID 非法: ${JSON.stringify(entry.id)}`);
  }
  if (!isSafeArchiveFileName(entry.archiveFileName)) {
    catalogError(
      'OFFICIAL_CATALOG_INVALID',
      `official-catalog.json 归档文件名非法: ${JSON.stringify(entry.archiveFileName)}`,
    );
  }
  const sha256 = typeof entry.sha256 === 'string' ? entry.sha256.trim().toLowerCase() : '';
  if (!/^[0-9a-f]{64}$/.test(sha256)) {
    catalogError('OFFICIAL_CATALOG_INVALID', `official-catalog.json 插件 ${id} 的 sha256 非法`);
  }
  const runtime = entry.runtime === 'host' ? 'host' : entry.runtime === 'sandbox' ? 'sandbox' : undefined;
  if (!runtime) {
    catalogError('OFFICIAL_CATALOG_INVALID', `official-catalog.json 插件 ${id} 的 runtime 非法`);
  }
  return {
    id,
    name: String(entry.name ?? id),
    taskTitle: String(entry.taskTitle ?? entry.name ?? id),
    taskSummary: String(entry.taskSummary ?? ''),
    version: String(entry.version ?? ''),
    apiVersion: String(entry.apiVersion ?? ''),
    packageName: String(entry.packageName ?? ''),
    archiveFileName: entry.archiveFileName,
    sha256,
    bytes: typeof entry.bytes === 'number' && Number.isFinite(entry.bytes) ? entry.bytes : 0,
    runtime,
    permissions: Array.isArray(entry.permissions)
      ? entry.permissions.filter((item): item is string => typeof item === 'string')
      : [],
    dataDirRelative: String(entry.dataDirRelative ?? `core/plugin-data/${id}`),
    whenToUse: String(entry.whenToUse ?? ''),
    whenNotToUse: String(entry.whenNotToUse ?? ''),
    securityNotes: Array.isArray(entry.securityNotes)
      ? entry.securityNotes.filter((item): item is string => typeof item === 'string')
      : [],
    ...(typeof entry.plaintextWarning === 'string' && entry.plaintextWarning
      ? { plaintextWarning: entry.plaintextWarning }
      : {}),
    ...(typeof entry.vaultAlternativeNote === 'string' && entry.vaultAlternativeNote
      ? { vaultAlternativeNote: entry.vaultAlternativeNote }
      : {}),
    uninstallRegularImpact: String(entry.uninstallRegularImpact ?? ''),
    uninstallPurgeImpact: String(entry.uninstallPurgeImpact ?? ''),
  };
}

/** 读取随包 `official-catalog.json` 目录清单（纯只读）。 */
export async function loadOfficialCatalog(catalogDir?: string): Promise<OfficialPluginCatalogItem[]> {
  const dir = resolveOfficialCatalogDir(catalogDir);
  const catalogFile = path.join(dir, 'official-catalog.json');
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(catalogFile, 'utf8'));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') {
      catalogError(
        'OFFICIAL_CATALOG_MISSING',
        `找不到随包官方插件清单: ${catalogFile}（开发态请先运行 node ./scripts/pack-official-plugins.mjs）`,
      );
    }
    catalogError('OFFICIAL_CATALOG_INVALID', `解析官方插件清单失败: ${catalogFile}`);
  }
  const rawList = Array.isArray((parsed as { plugins?: unknown })?.plugins)
    ? (parsed as { plugins: unknown[] }).plugins
    : Array.isArray(parsed)
      ? parsed
      : undefined;
  if (!rawList) {
    catalogError('OFFICIAL_CATALOG_INVALID', 'official-catalog.json 格式非法（缺少 plugins 数组）');
  }
  return rawList.map(normalizeCatalogItem);
}

export async function readOfficialArchiveSpec(
  id: string,
  catalogDir?: string,
): Promise<{ item: OfficialPluginCatalogItem; archivePath: string; sha256: string; catalogDir: string }> {
  const dir = resolveOfficialCatalogDir(catalogDir);
  const items = await loadOfficialCatalog(dir);
  const item = items.find((entry) => entry.id === id);
  if (!item) {
    catalogError('OFFICIAL_PLUGIN_NOT_FOUND', `官方目录中不存在插件: ${id}`);
  }
  return {
    item,
    archivePath: path.join(dir, item.archiveFileName),
    sha256: item.sha256,
    catalogDir: dir,
  };
}

/**
 * 零副作用预览指定官方插件：
 * - 不执行插件 JS 代码；
 * - 不写 SQLite 授权表；
 * - 不搬入受管 plugins/ 目录；
 * - 不启子进程、不合成 Skill。
 */
export async function previewOfficialPlugin(
  id: string,
  options: { catalogDir?: string; installedVersion?: string; hostApiVersion?: string } = {},
): Promise<OfficialPluginPreview> {
  const hostApiVersion = options.hostApiVersion ?? PLUGIN_API_VERSION;
  const spec = await readOfficialArchiveSpec(id, options.catalogDir);
  const archiveInfo = await stat(spec.archivePath).catch((err: unknown) => {
    ignoreExpectedCleanupError(err, 'enoent', { context: 'plugins:officialCatalog:statArchive' });
    return null;
  });
  const archiveExists = Boolean(archiveInfo?.isFile());

  let sha256Verified = false;
  let apiCompatible = spec.item.apiVersion === hostApiVersion;

  if (archiveExists) {
    try {
      const actual = await computeFileSha256(spec.archivePath);
      sha256Verified = actual.sha256 === spec.item.sha256 && (spec.item.bytes <= 0 || actual.bytes === spec.item.bytes);
      if (sha256Verified) {
        const rawPkg = await readPackageJsonFromTgz(spec.archivePath, { expectedSha256: spec.item.sha256 });
        const validation = validatePluginPackage(rawPkg);
        apiCompatible = Boolean(
          validation.ok &&
          validation.package &&
          validation.package.id === spec.item.id &&
          validation.package.apiVersion === hostApiVersion,
        );
      } else {
        apiCompatible = false;
      }
    } catch {
      sha256Verified = false;
      apiCompatible = false;
    }
  } else {
    apiCompatible = false;
  }

  return {
    item: spec.item,
    archiveExists,
    sha256Verified,
    apiCompatible,
    hostApiVersion,
    alreadyInstalled: Boolean(options.installedVersion),
    ...(options.installedVersion ? { installedVersion: options.installedVersion } : {}),
  };
}
