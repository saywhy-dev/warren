const fs = require('node:fs');
const path = require('node:path');
const { FusesPlugin } = require('@electron-forge/plugin-fuses');
const { FuseV1Options, FuseVersion } = require('@electron/fuses');
const {
  assertValidAppleSigningAndNotarizeCreds,
  buildOsxNotarizeConfig,
  hasValidAppleNotarizeCreds,
  notarizeAndStapleDmgs,
  trimEnv,
} = require('./scripts/lib/notarize-dmg.cjs');
const { pruneElectronLocales, prunePackagedExtraAssets } = require('./scripts/lib/prune-bundle.cjs');

/**
 * 发布链路与签名公证硬门。
 *
 * 1. **官方离线插件随包分发**：`./build/official-plugins` 随包落入 `Contents/Resources/official-plugins`。
 * 2. **正式版签名公证硬门**：当 `WARREN_RELEASE_CHANNEL === 'stable'`、`GITHUB_REF` 为 `refs/tags/v*`，
 *    或显式设置 `WARREN_REQUIRE_SIGNING === '1'` 时，若缺少任一 Apple 签名公证环境变量（含纯空白值），直接抛错拒绝未签名出包！
 * 3. **本地/主干预览构建**：未设置正式发布标记且无凭据时仍可出未签名预览包（由 CI 追加 `-preview` 标识）。
 *
 * 凭据**只从环境变量读**，不落进仓库、也不落进配置（`APPLE_APP_SPECIFIC_PASSWORD` 为 App 专用密码）。
 */
const hasAppleCreds = hasValidAppleNotarizeCreds(process.env);
const isTagRelease = trimEnv(process.env, 'GITHUB_REF').startsWith('refs/tags/v');
const isStableChannel = trimEnv(process.env, 'WARREN_RELEASE_CHANNEL') === 'stable' || isTagRelease;
const requireSigning = trimEnv(process.env, 'WARREN_REQUIRE_SIGNING') === '1' || isStableChannel;
const enableSigning = requireSigning || trimEnv(process.env, 'WARREN_ENABLE_SIGNING') === '1';

if (requireSigning && !hasAppleCreds) {
  assertValidAppleSigningAndNotarizeCreds(process.env);
}

const shouldSign = enableSigning && hasAppleCreds;
const signingIdentity = trimEnv(process.env, 'APPLE_SIGNING_IDENTITY');

module.exports = {
  packagerConfig: {
    asar: true,
    // 打包时**必须显式给**：不给就是 Electron 默认的 `com.github.Electron`
    // （实测——公证也会因为这个 id 认不出应用是谁的）
    appBundleId: 'dev.saywhy.warren',
    appCopyright: 'Copyright © 2026 saywhy.dev',
    // macOS 认 icon.icns，Windows/Linux 认 icon.png（assets/ 下两份都在）
    icon: './assets/icon',
    // 自带 Skill、桌面图标、零 Node 依赖 CLI 入口与官方离线插件制品跟着 app 走
    extraResource: ['./skills', './assets', './bin', './build/official-plugins'],
    // 签名前裁剪多余语言包与重复打包资源（不破坏 ASAR 完整性与代码签名）
    afterExtract: [pruneElectronLocales],
    afterCopyExtraResources: [prunePackagedExtraAssets],
    // 公证要用 hardened runtime + entitlements；不签名时不传，免得本地跑不起来
    ...(shouldSign
      ? {
          osxSign: {
            hardenedRuntime: true,
            ...(signingIdentity ? { identity: signingIdentity } : {}),
          },
          osxNotarize: buildOsxNotarizeConfig(process.env),
        }
      : {}),
  },
  rebuildConfig: {},
  hooks: {
    prePackage: async () => {
      const officialPluginsDir = path.resolve(process.cwd(), 'build', 'official-plugins');
      const catalogPath = path.join(officialPluginsDir, 'official-catalog.json');
      const baseMsg =
        'Missing bundled official plugins under build/official-plugins/. Run "npm run pack:official-plugins" (or "npm run bootstrap:all") before packaging.';
      if (!fs.existsSync(catalogPath)) {
        throw new Error(baseMsg);
      }
      let catalog;
      try {
        catalog = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        throw new Error(`${baseMsg} Invalid official-catalog.json: ${detail}`);
      }
      if (!catalog || !Array.isArray(catalog.plugins) || catalog.plugins.length === 0) {
        throw new Error(`${baseMsg} official-catalog.json has no plugin entries.`);
      }
      for (const entry of catalog.plugins) {
        const fileName = typeof entry?.archiveFileName === 'string' ? entry.archiveFileName.trim() : '';
        if (
          !fileName ||
          fileName.includes('/') ||
          fileName.includes('\\') ||
          fileName.includes('..') ||
          !fileName.endsWith('.tgz')
        ) {
          throw new Error(`${baseMsg} Invalid archiveFileName: ${JSON.stringify(entry?.archiveFileName)}`);
        }
        const archivePath = path.join(officialPluginsDir, fileName);
        if (!fs.existsSync(archivePath)) {
          throw new Error(`${baseMsg} Missing archive: ${fileName}`);
        }
        const stat = fs.statSync(archivePath);
        if (!stat.isFile() || stat.size <= 0) {
          throw new Error(`${baseMsg} Empty or invalid archive: ${fileName}`);
        }
      }
    },
    postMake: async (_config, makeResults) => {
      if (shouldSign && process.platform === 'darwin') {
        await notarizeAndStapleDmgs(makeResults, { env: process.env });
      }
      return makeResults;
    },
  },
  makers: [
    // zip：不依赖额外系统工具，拿来发给自己 / 内测最省事
    { name: '@electron-forge/maker-zip', platforms: ['darwin', 'linux', 'win32'] },
    // dmg：macOS 上给人装的常规形状（需要系统里的 hdiutil，macOS 自带）
    { name: '@electron-forge/maker-dmg', platforms: ['darwin'], config: { format: 'ULFO' } },
  ],
  plugins: [
    {
      name: '@electron-forge/plugin-vite',
      config: {
        build: [
          { entry: 'src/main/main.ts', config: 'vite.main.config.mjs' },
          { entry: 'src/preload/preload.ts', config: 'vite.preload.config.mjs' },
          // 环境页（WebContentsView）的 preload，见 src/preload/page-preload.ts
          { entry: 'src/preload/page-preload.ts', config: 'vite.preload.config.mjs' },
          // DevTools 停靠分割手柄（WebContentsView）的极简 preload
          { entry: 'src/preload/splitter-preload.ts', config: 'vite.preload.config.mjs' },
        ],
        renderer: [{ name: 'main_window', config: 'vite.renderer.config.mjs' }],
      },
    },
    new FusesPlugin({
      version: FuseVersion.V1,
      // 必须保持开启：内置 Whistle 与独立 `warren` CLI 启动器均通过
      // `process.execPath + ELECTRON_RUN_AS_NODE=1` 运行，无需用户安装 Node.js。
      [FuseV1Options.RunAsNode]: true,
      [FuseV1Options.EnableCookieEncryption]: true,
      [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
      [FuseV1Options.EnableNodeCliInspectArguments]: false,
      [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
      [FuseV1Options.OnlyLoadAppFromAsar]: true,
      [FuseV1Options.GrantFileProtocolExtraPrivileges]: false,
    }),
  ],
};
