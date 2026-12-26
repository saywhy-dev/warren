'use strict';

/**
 * 打包产物无痛瘦身钩子（在 `@electron/packager` 签名前阶段执行，不破坏代码签名与 ASAR 完整性）：
 *
 * 1. `pruneElectronLocales`（`afterExtract`）：macOS 仅保留 `en` / `en_GB` / `zh_CN` / `zh_TW` / `Base`
 *    语言包，移除其余 210+ 个 Chromium `.lproj` 目录；
 * 2. `prunePackagedExtraAssets`（`afterCopyExtraResources`）：移除 `Contents/Resources/assets` 中
 *    运行时无用的重复图标与 README 徽章（`icon.icns` 已由 packager 写入 `Resources/electron.icns`，
 *    `badges/` 与 `warren-mark.svg` 仅文档使用；macOS 打包态 `BrowserWindow` 与 Dock 不读 `icon.png`，
 *    仅保留托盘所需的 `tray-icon*.png`）。
 */
const fs = require('node:fs');
const path = require('node:path');

const KEEP_MAC_LPROJ = new Set(['Base.lproj', 'en.lproj', 'en_GB.lproj', 'zh_CN.lproj', 'zh_TW.lproj']);

const ALWAYS_PRUNE_ASSET_ENTRIES = ['badges', 'icon.icns', 'warren-mark.svg'];
const DARWIN_ONLY_PRUNE_ASSET_ENTRIES = ['icon.png'];

/**
 * 移除目录内未在保留表中的 `.lproj` 语言包目录。
 * @param {string} resourcesDir
 * @param {Set<string>} [keepSet]
 * @returns {number} 已移除的目录数
 */
function pruneLprojInDir(resourcesDir, keepSet = KEEP_MAC_LPROJ) {
  if (!fs.existsSync(resourcesDir)) return 0;
  let removed = 0;
  for (const entry of fs.readdirSync(resourcesDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.endsWith('.lproj')) continue;
    if (keepSet.has(entry.name)) continue;
    fs.rmSync(path.join(resourcesDir, entry.name), { recursive: true, force: true });
    removed += 1;
  }
  return removed;
}

/**
 * `@electron/packager` `afterExtract` 钩子：裁剪提取出的 Electron `.app` 与 Framework 内多余 `.lproj`。
 * @param {{ buildPath?: string; platform?: string }} opts
 * @returns {Promise<{ removedAppLocales: number; removedFrameworkLocales: number }>}
 */
async function pruneElectronLocales(opts) {
  const buildPath = opts?.buildPath;
  const platform = opts?.platform;
  if (!buildPath || (platform !== 'darwin' && platform !== 'mas')) {
    return { removedAppLocales: 0, removedFrameworkLocales: 0 };
  }
  const appResources = path.join(buildPath, 'Electron.app', 'Contents', 'Resources');
  const frameworkResources = path.join(
    buildPath,
    'Electron.app',
    'Contents',
    'Frameworks',
    'Electron Framework.framework',
    'Versions',
    'A',
    'Resources',
  );
  const removedAppLocales = pruneLprojInDir(appResources);
  const removedFrameworkLocales = pruneLprojInDir(frameworkResources);
  return { removedAppLocales, removedFrameworkLocales };
}

/**
 * 定位打包后暂存目录中的 `Resources/assets` 目录。
 * @param {string} buildPath
 * @param {string} platform
 * @returns {string | null}
 */
function resolvePackagedAssetsDir(buildPath, platform) {
  if (platform === 'darwin' || platform === 'mas') {
    if (!fs.existsSync(buildPath)) return null;
    for (const entry of fs.readdirSync(buildPath, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name.endsWith('.app')) {
        const candidate = path.join(buildPath, entry.name, 'Contents', 'Resources', 'assets');
        if (fs.existsSync(candidate)) return candidate;
      }
    }
    return null;
  }
  const candidate = path.join(buildPath, 'resources', 'assets');
  return fs.existsSync(candidate) ? candidate : null;
}

/**
 * `@electron/packager` `afterCopyExtraResources` 钩子：移除随包 `assets/` 中的重复与文档资源。
 * @param {{ buildPath?: string; platform?: string }} opts
 * @returns {Promise<{ removedEntries: string[] }>}
 */
async function prunePackagedExtraAssets(opts) {
  const buildPath = opts?.buildPath;
  const platform = opts?.platform ?? '';
  if (!buildPath) return { removedEntries: [] };
  const assetsDir = resolvePackagedAssetsDir(buildPath, platform);
  if (!assetsDir) return { removedEntries: [] };

  const targets =
    platform === 'darwin' || platform === 'mas'
      ? [...ALWAYS_PRUNE_ASSET_ENTRIES, ...DARWIN_ONLY_PRUNE_ASSET_ENTRIES]
      : [...ALWAYS_PRUNE_ASSET_ENTRIES];
  const removedEntries = [];
  for (const name of targets) {
    const full = path.join(assetsDir, name);
    if (!fs.existsSync(full)) continue;
    fs.rmSync(full, { recursive: true, force: true });
    removedEntries.push(name);
  }
  return { removedEntries };
}

module.exports = {
  KEEP_MAC_LPROJ,
  pruneLprojInDir,
  pruneElectronLocales,
  resolvePackagedAssetsDir,
  prunePackagedExtraAssets,
};
