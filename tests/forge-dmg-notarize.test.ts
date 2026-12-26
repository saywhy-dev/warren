import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const require = createRequire(import.meta.url);
const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const {
  assertValidAppleSigningAndNotarizeCreds,
  buildOsxNotarizeConfig,
  hasValidAppleNotarizeCreds,
  notarizeAndStapleDmgs,
  resolveSigningIdentity,
  trimEnv,
} = require('../scripts/lib/notarize-dmg.cjs') as {
  trimEnv: (env: Record<string, string | undefined>, key: string) => string;
  hasValidAppleNotarizeCreds: (env: Record<string, string | undefined>) => boolean;
  assertValidAppleSigningAndNotarizeCreds: (env: Record<string, string | undefined>) => void;
  buildOsxNotarizeConfig: (env: Record<string, string | undefined>) => Record<string, string>;
  resolveSigningIdentity: (
    env: Record<string, string | undefined>,
    execFn?: (cmd: string, args: string[], opts?: Record<string, unknown>) => string,
  ) => string;
  notarizeAndStapleDmgs: (
    makeResults: Array<{ artifacts?: string[] }>,
    options?: {
      env?: Record<string, string | undefined>;
      execFileSync?: (cmd: string, args: string[], opts?: Record<string, unknown>) => string;
      existsSync?: (p: string) => boolean;
    },
  ) => Promise<string[]>;
};

const SAMPLE_APPLE_ENV = {
  APPLE_ID: '  release@example.com  ',
  APPLE_APP_SPECIFIC_PASSWORD: '\t[REDACTED]\n',
  APPLE_TEAM_ID: ' TEAM123456 ',
};

const SAMPLE_API_ENV = {
  APPLE_API_KEY: '  /safe/AuthKey.p8  ',
  APPLE_API_KEY_ID: ' KEY123 ',
  APPLE_API_ISSUER: '\nissuer-uuid-1\t',
};

void test('trimEnv 与凭据校验：纯空白字符串一律视为缺失并 fail-closed', () => {
  assert.equal(trimEnv({ A: '  hello\n\t' }, 'A'), 'hello');
  assert.equal(trimEnv({ A: '   \t\n ' }, 'A'), '');
  assert.equal(trimEnv({}, 'A'), '');

  const whitespaceEnv = {
    APPLE_ID: '   ',
    APPLE_APP_SPECIFIC_PASSWORD: '\t',
    APPLE_TEAM_ID: ' \n ',
  };
  assert.equal(hasValidAppleNotarizeCreds(whitespaceEnv), false);
  assert.throws(() => assertValidAppleSigningAndNotarizeCreds(whitespaceEnv), /APPLE_ID.*APPLE_TEAM_ID/);

  const partialApiEnv = {
    APPLE_API_KEY: '/safe/key.p8',
    APPLE_API_KEY_ID: '  ',
    APPLE_API_ISSUER: 'issuer-id',
  };
  assert.equal(hasValidAppleNotarizeCreds(partialApiEnv), false);
  assert.throws(() => assertValidAppleSigningAndNotarizeCreds(partialApiEnv), /APPLE_API_KEY_ID/);

  assert.equal(hasValidAppleNotarizeCreds(SAMPLE_APPLE_ENV), true);
  assert.deepEqual(buildOsxNotarizeConfig(SAMPLE_APPLE_ENV), {
    appleId: 'release@example.com',
    appleIdPassword: '[REDACTED]',
    teamId: 'TEAM123456',
  });

  assert.equal(hasValidAppleNotarizeCreds(SAMPLE_API_ENV), true);
  assert.deepEqual(buildOsxNotarizeConfig(SAMPLE_API_ENV), {
    appleApiKey: '/safe/AuthKey.p8',
    appleApiKeyId: 'KEY123',
    appleApiIssuer: 'issuer-uuid-1',
  });
});

void test('resolveSigningIdentity：优先 APPLE_SIGNING_IDENTITY，空则回退钥匙串有效 Developer ID Application', () => {
  const fromEnv = resolveSigningIdentity(
    { APPLE_SIGNING_IDENTITY: '  Developer ID Application: Test (TEAM)  ' },
    () => {
      throw new Error('不应调用 security');
    },
  );
  assert.equal(fromEnv, 'Developer ID Application: Test (TEAM)');

  const fromKeychain = resolveSigningIdentity({ APPLE_SIGNING_IDENTITY: '   ' }, (cmd, args) => {
    assert.equal(cmd, 'security');
    assert.deepEqual(args, ['find-identity', '-v', '-p', 'codesigning']);
    return [
      '  1) AAA "Developer ID Application: Old Corp (OLD)" (CSSMERR_TP_CERT_REVOKED)',
      '  2) BBB "Apple Development: Dev (DEV)"',
      '  3) CCC "Developer ID Application: Warren Org (TEAM123456)"',
      '     3 valid identities found',
    ].join('\n');
  });
  assert.equal(fromKeychain, 'Developer ID Application: Warren Org (TEAM123456)');

  assert.throws(
    () => resolveSigningIdentity({}, () => '  1) BBB "Apple Development: Dev (DEV)"\n     1 valid identities found\n'),
    /Developer ID Application/,
  );
  assert.throws(
    () =>
      resolveSigningIdentity({}, () => {
        throw new Error('keychain locked');
      }),
    /keychain locked/,
  );
});

void test('notarizeAndStapleDmgs：严格按四步顺序编排 DMG 签名/公证/装订/校验（兼容 API Key 模式）', async () => {
  const calls: Array<[string, string[]]> = [];
  const processed = await notarizeAndStapleDmgs(
    [
      { artifacts: ['out/make/zip/darwin/arm64/Warren.zip'] },
      { artifacts: ['out/make/dmg/arm64/Warren-0.3.5-arm64.dmg', 'out/make/dmg/arm64/Warren-0.3.5-arm64.dmg'] },
    ],
    {
      env: { ...SAMPLE_APPLE_ENV, APPLE_SIGNING_IDENTITY: ' Developer ID Application: Warren (TEAM123456) ' },
      existsSync: () => true,
      execFileSync: (cmd, args) => {
        calls.push([cmd, args]);
        return '';
      },
    },
  );
  assert.deepEqual(processed, ['out/make/dmg/arm64/Warren-0.3.5-arm64.dmg']);
  assert.deepEqual(calls, [
    [
      'codesign',
      [
        '--force',
        '--sign',
        'Developer ID Application: Warren (TEAM123456)',
        '--timestamp',
        'out/make/dmg/arm64/Warren-0.3.5-arm64.dmg',
      ],
    ],
    [
      'xcrun',
      [
        'notarytool',
        'submit',
        'out/make/dmg/arm64/Warren-0.3.5-arm64.dmg',
        '--apple-id',
        'release@example.com',
        '--password',
        '[REDACTED]',
        '--team-id',
        'TEAM123456',
        '--wait',
      ],
    ],
    ['xcrun', ['stapler', 'staple', 'out/make/dmg/arm64/Warren-0.3.5-arm64.dmg']],
    ['xcrun', ['stapler', 'validate', 'out/make/dmg/arm64/Warren-0.3.5-arm64.dmg']],
  ]);

  const apiCalls: Array<[string, string[]]> = [];
  await notarizeAndStapleDmgs([{ artifacts: ['out/make/dmg/arm64/Warren.dmg'] }], {
    env: SAMPLE_API_ENV,
    existsSync: () => true,
    execFileSync: (cmd, args) => {
      apiCalls.push([cmd, args]);
      if (cmd === 'security') return '  1) CCC "Developer ID Application: API Org (TEAM)"';
      return '';
    },
  });
  assert.equal(apiCalls[0]?.[0], 'security');
  assert.deepEqual(apiCalls[2], [
    'xcrun',
    [
      'notarytool',
      'submit',
      'out/make/dmg/arm64/Warren.dmg',
      '--key',
      '/safe/AuthKey.p8',
      '--key-id',
      'KEY123',
      '--issuer',
      'issuer-uuid-1',
      '--wait',
    ],
  ]);
});

void test('notarizeAndStapleDmgs：缺 .dmg、文件不存在或任一步失败均 fail-closed 抛错', async () => {
  await assert.rejects(
    () =>
      notarizeAndStapleDmgs([{ artifacts: ['out/make/zip/darwin/arm64/Warren.zip'] }], {
        env: { ...SAMPLE_APPLE_ENV, APPLE_SIGNING_IDENTITY: 'Developer ID Application: Test (T)' },
      }),
    /\.dmg/,
  );

  await assert.rejects(
    () =>
      notarizeAndStapleDmgs([{ artifacts: ['out/make/dmg/arm64/missing.dmg'] }], {
        env: { ...SAMPLE_APPLE_ENV, APPLE_SIGNING_IDENTITY: 'Developer ID Application: Test (T)' },
        existsSync: () => false,
      }),
    /不存在/,
  );

  for (const failStep of ['codesign', 'notarytool', 'staple', 'validate']) {
    await assert.rejects(
      () =>
        notarizeAndStapleDmgs([{ artifacts: ['out/make/dmg/arm64/Warren.dmg'] }], {
          env: { ...SAMPLE_APPLE_ENV, APPLE_SIGNING_IDENTITY: 'Developer ID Application: Test (T)' },
          existsSync: () => true,
          execFileSync: (cmd, args) => {
            if (cmd === failStep || args.includes(failStep)) {
              throw new Error(`step failed: ${failStep}`);
            }
            return '';
          },
        }),
      new RegExp(`step failed: ${failStep}`),
    );
  }
});

void test('forge.config.cjs：签名硬门拒绝空白凭据并挂载 postMake，预览态传递净化后配置', () => {
  const cleanEnv = (): NodeJS.ProcessEnv => {
    const env = { ...process.env };
    for (const k of [
      'APPLE_ID',
      'APPLE_APP_SPECIFIC_PASSWORD',
      'APPLE_TEAM_ID',
      'APPLE_API_KEY',
      'APPLE_API_KEY_ID',
      'APPLE_API_ISSUER',
      'APPLE_SIGNING_IDENTITY',
      'WARREN_RELEASE_CHANNEL',
      'WARREN_REQUIRE_SIGNING',
      'WARREN_ENABLE_SIGNING',
      'GITHUB_REF',
    ]) {
      delete env[k];
    }
    return env;
  };

  for (const extra of [
    { WARREN_REQUIRE_SIGNING: '1' },
    { WARREN_RELEASE_CHANNEL: 'stable' },
    { GITHUB_REF: 'refs/tags/v0.3.5' },
  ]) {
    assert.throws(() =>
      execFileSync(process.execPath, ['-e', 'require("./forge.config.cjs")'], {
        cwd: REPO_ROOT,
        env: {
          ...cleanEnv(),
          APPLE_ID: '   ',
          APPLE_APP_SPECIFIC_PASSWORD: '\t',
          APPLE_TEAM_ID: ' \n ',
          ...extra,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
    );
  }

  const out = execFileSync(
    process.execPath,
    [
      '-e',
      'const c = require("./forge.config.cjs"); console.log(JSON.stringify({ hasPostMake: typeof c.hooks.postMake === "function", osxSign: c.packagerConfig.osxSign, osxNotarize: c.packagerConfig.osxNotarize }));',
    ],
    {
      cwd: REPO_ROOT,
      env: {
        ...cleanEnv(),
        WARREN_REQUIRE_SIGNING: '1',
        APPLE_SIGNING_IDENTITY: '  Developer ID Application: Test (TEAM)  ',
        ...SAMPLE_APPLE_ENV,
      },
      encoding: 'utf8',
    },
  );
  const parsed = JSON.parse(out) as {
    hasPostMake: boolean;
    osxSign: { identity?: string; hardenedRuntime?: boolean };
    osxNotarize: { appleId?: string; appleIdPassword?: string; teamId?: string };
  };
  assert.equal(parsed.hasPostMake, true);
  assert.equal(parsed.osxSign.identity, 'Developer ID Application: Test (TEAM)');
  assert.equal(parsed.osxSign.hardenedRuntime, true);
  assert.deepEqual(parsed.osxNotarize, {
    appleId: 'release@example.com',
    appleIdPassword: '[REDACTED]',
    teamId: 'TEAM123456',
  });
});

void test('prune-bundle.cjs：仅保留白名单 .lproj 并裁剪重复/文档打包资源', async () => {
  const { pruneElectronLocales, prunePackagedExtraAssets } = require('../scripts/lib/prune-bundle.cjs') as {
    pruneElectronLocales: (opts: {
      buildPath: string;
      platform: string;
    }) => Promise<{ removedAppLocales: number; removedFrameworkLocales: number }>;
    prunePackagedExtraAssets: (opts: { buildPath: string; platform: string }) => Promise<{ removedEntries: string[] }>;
  };

  const tmp = mkdtempSync(path.join(os.tmpdir(), 'warren-prune-bundle-'));
  try {
    const appRes = path.join(tmp, 'Electron.app', 'Contents', 'Resources');
    const fwRes = path.join(
      tmp,
      'Electron.app',
      'Contents',
      'Frameworks',
      'Electron Framework.framework',
      'Versions',
      'A',
      'Resources',
    );
    for (const dir of [appRes, fwRes]) {
      for (const locale of ['en.lproj', 'en_GB.lproj', 'zh_CN.lproj', 'zh_TW.lproj', 'fr.lproj', 'de.lproj']) {
        mkdirSync(path.join(dir, locale), { recursive: true });
        writeFileSync(path.join(dir, locale, 'locale.pak'), 'stub');
      }
      writeFileSync(path.join(dir, 'icudtl.dat'), 'icu');
    }

    const localeResult = await pruneElectronLocales({ buildPath: tmp, platform: 'darwin' });
    assert.deepEqual(localeResult, { removedAppLocales: 2, removedFrameworkLocales: 2 });
    assert.equal(existsSync(path.join(fwRes, 'en.lproj')), true);
    assert.equal(existsSync(path.join(fwRes, 'zh_CN.lproj')), true);
    assert.equal(existsSync(path.join(fwRes, 'fr.lproj')), false);
    assert.equal(existsSync(path.join(fwRes, 'icudtl.dat')), true);

    const macAssets = path.join(tmp, 'Warren.app', 'Contents', 'Resources', 'assets');
    mkdirSync(path.join(macAssets, 'badges'), { recursive: true });
    writeFileSync(path.join(macAssets, 'badges', 'electron.svg'), '<svg/>');
    writeFileSync(path.join(macAssets, 'icon.icns'), 'icns');
    writeFileSync(path.join(macAssets, 'icon.png'), 'png');
    writeFileSync(path.join(macAssets, 'warren-mark.svg'), '<svg/>');
    writeFileSync(path.join(macAssets, 'tray-icon.png'), 'tray');
    writeFileSync(path.join(macAssets, 'tray-icon@2x.png'), 'tray2x');

    const macAssetsResult = await prunePackagedExtraAssets({ buildPath: tmp, platform: 'darwin' });
    assert.deepEqual(macAssetsResult.removedEntries, ['badges', 'icon.icns', 'warren-mark.svg', 'icon.png']);
    assert.equal(existsSync(path.join(macAssets, 'tray-icon.png')), true);
    assert.equal(existsSync(path.join(macAssets, 'tray-icon@2x.png')), true);
    assert.equal(existsSync(path.join(macAssets, 'icon.icns')), false);
    assert.equal(existsSync(path.join(macAssets, 'icon.png')), false);
    assert.equal(existsSync(path.join(macAssets, 'badges')), false);

    const linuxTmp = path.join(tmp, 'linux-stage');
    const linuxAssets = path.join(linuxTmp, 'resources', 'assets');
    mkdirSync(linuxAssets, { recursive: true });
    writeFileSync(path.join(linuxAssets, 'icon.icns'), 'icns');
    writeFileSync(path.join(linuxAssets, 'icon.png'), 'png');
    const linuxResult = await prunePackagedExtraAssets({ buildPath: linuxTmp, platform: 'linux' });
    assert.deepEqual(linuxResult.removedEntries, ['icon.icns']);
    assert.equal(existsSync(path.join(linuxAssets, 'icon.png')), true);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

void test('forge.config.cjs 与 ci.yml：挂载瘦身钩子且云端 preview-release 强约束 -preview 与无前导 v', () => {
  const forgeOut = execFileSync(
    process.execPath,
    [
      '-e',
      'const c = require("./forge.config.cjs"); console.log(JSON.stringify({ afterExtract: Array.isArray(c.packagerConfig.afterExtract) ? c.packagerConfig.afterExtract.length : 0, afterCopyExtraResources: Array.isArray(c.packagerConfig.afterCopyExtraResources) ? c.packagerConfig.afterCopyExtraResources.length : 0 }));',
    ],
    {
      cwd: REPO_ROOT,
      env: { PATH: process.env.PATH ?? '', WARREN_RELEASE_CHANNEL: 'preview' },
      encoding: 'utf8',
    },
  );
  const hooksInfo = JSON.parse(forgeOut) as { afterExtract: number; afterCopyExtraResources: number };
  assert.equal(hooksInfo.afterExtract, 1);
  assert.equal(hooksInfo.afterCopyExtraResources, 1);

  const ciYaml = readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  assert.ok(ciYaml.includes('preview-release:'));
  assert.ok(ciYaml.includes('promote-preview-release:'));
  assert.ok(ciYaml.includes('needs: package-macos'));
  assert.ok(ciYaml.includes("github.event_name == 'workflow_dispatch' && inputs.publish_preview_release == true"));
  assert.ok(ciYaml.includes('^[0-9]+\\.[0-9]+\\.[0-9]+-preview\\.[0-9]+$'));
  assert.ok(ciYaml.includes('--prerelease'));
});
