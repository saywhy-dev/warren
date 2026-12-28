import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { guardScreenshotPath, writeArtifact } from '../src/main/artifacts.ts';
import { guardSavePath, resolvePathNamei } from '../src/main/browser/policy.ts';
import { closeDatabases } from '../src/main/db.ts';
import {
  hasRevokedPermissionOverlap,
  PluginApprovalGate,
  requiresPluginApproval,
} from '../src/main/plugins/approval-gate.ts';
import { PluginHost } from '../src/main/plugins/host.ts';
import {
  resolveCrashCount,
  verifyAndFilterExternalPids,
  writeRuntimeBootstraps,
} from '../src/main/plugins/lifecycle-activation.ts';
import { canonicalizeGitSourceKey, detectGitTagMove } from '../src/main/plugins/plugin-preview.ts';
import { createAesTestCipher } from '../src/main/plugins/secret-cipher.ts';
import { buildToolEnv } from '../src/main/plugins/source.ts';
import { extractTgzPureNode, readPackageJsonFromTgz } from '../src/main/plugins/source-tar.ts';
import { Store } from '../src/main/store.ts';
import { prepareAndLaunchMacAtomicUpdate } from '../src/main/updates/app-install-mac.ts';
import { assertNoHttpsDowngrade } from '../src/main/updates/app-update.ts';
import { gitRefIsPinned } from '../src/main/updates/compare.ts';
import { probePluginSource } from '../src/main/updates/probe.ts';

function buildTarHeader(name: string, size: number): Buffer {
  const h = Buffer.alloc(512, 0);
  h.write(name, 0, Math.min(Buffer.byteLength(name), 100), 'utf8');
  h.write('0000644\0', 100, 8, 'ascii');
  h.write('0000000\0', 108, 8, 'ascii');
  h.write('0000000\0', 116, 8, 'ascii');
  h.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
  h.write('00000000000\0', 136, 12, 'ascii');
  h.fill(0x20, 148, 156);
  h[156] = 48;
  h.write('ustar\0', 257, 6, 'ascii');
  h.write('00', 263, 2, 'ascii');
  let sum = 0;
  for (let i = 0; i < 512; i += 1) sum += h[i]!;
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return h;
}

function buildTgz(entries: Array<[string, string]>): Buffer {
  const parts: Buffer[] = [];
  for (const [name, content] of entries) {
    const data = Buffer.from(content, 'utf8');
    parts.push(buildTarHeader(name, data.length), data);
    if (data.length % 512) parts.push(Buffer.alloc(512 - (data.length % 512), 0));
  }
  parts.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(parts));
}

void test('CF-P0-03: resolvePathNamei 不前置 normalize，拦截悬空/末段/环状/ENOENT+.. 软链并放行中间系统软链', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'w-namei-'));
  const wh = path.join(dir, 'wh');
  const prevHome = process.env.WARREN_HOME;
  process.env.WARREN_HOME = wh;
  mkdirSync(path.join(wh, 'core'), { recursive: true });
  mkdirSync(path.join(wh, 'artifacts'), { recursive: true });
  try {
    // 相对路径硬拒
    assert.throws(() => resolvePathNamei('rel/file.png'), { code: 'PATH_DENIED' });
    // 不存在目录后跟 .. 硬拒（严禁用 path.join，避免调用方预先折叠 ..）
    assert.throws(() => resolvePathNamei(`${dir}/nonexistent/../x.png`), { code: 'PATH_DENIED' });
    // 悬空软链追踪真实目标并标 finalIsSymlink
    const dangling = path.join(dir, 'dangling.pdf');
    symlinkSync(path.join(wh, 'core', 'escaped.pdf'), dangling);
    const dRes = resolvePathNamei(dangling);
    assert.equal(dRes.finalIsSymlink, true);
    assert.ok(dRes.resolved.endsWith(path.join('wh', 'core', 'escaped.pdf')));
    assert.throws(() => guardSavePath(dangling), { code: 'PATH_DENIED' });

    // /tmp/link_to_etc/../etc/passwd 不得被词法折叠绕过
    const linkToEtc = path.join(dir, 'link-etc');
    symlinkSync('/etc', linkToEtc);
    assert.throws(() => guardSavePath(`${linkToEtc}/../etc/passwd`), { code: 'PATH_DENIED' });
    if (process.platform === 'darwin' || process.platform === 'win32') {
      assert.throws(() => guardSavePath('/Etc/passwd'), { code: 'PATH_DENIED' });
      assert.throws(() => guardSavePath(path.join(os.homedir(), '.SSH', 'id_rsa')), { code: 'PATH_DENIED' });
    }

    // 软链环超过上限抛 PATH_DENIED
    const loopA = path.join(dir, 'loop-a');
    const loopB = path.join(dir, 'loop-b');
    symlinkSync(loopB, loopA);
    symlinkSync(loopA, loopB);
    assert.throws(() => resolvePathNamei(loopA, 8), { code: 'PATH_DENIED' });

    // guardScreenshotPath 拒绝末段软链覆盖 warren.db
    const dbTarget = path.join(wh, 'core', 'warren.db');
    writeFileSync(dbTarget, 'ORIG_DB');
    const evilLink = path.join(wh, 'artifacts', 'evil.png');
    symlinkSync(dbTarget, evilLink);
    assert.throws(() => guardScreenshotPath(evilLink), { code: 'PATH_DENIED' });

    // writeArtifact 使用 O_NOFOLLOW，遇符号链接报 PATH_DENIED 且不污染目标
    await assert.rejects(() => writeArtifact(evilLink, 'POISON'), { code: 'PATH_DENIED' });
    assert.equal(readFileSync(dbTarget, 'utf8'), 'ORIG_DB');
  } finally {
    process.env.WARREN_HOME = prevHome;
    rmSync(dir, { recursive: true, force: true });
  }
});

void test('CF-P1-10: Store.#reconcileStoragePaths 定向 UPDATE 保留 proxy_before_plugin 与 ca_before_plugin', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'w-store-reloc-'));
  const core = path.join(dir, 'core');
  try {
    const s1 = new Store(core);
    await s1.load();
    s1.create({ id: 'env-m', name: 'Move', proxy: 'http://127.0.0.1:8890' });
    s1.update('env-m', { trustedCa: '/tmp/orig-ca.pem' });
    s1.updateByPlugin('env-m', 'com.warren.whistle', {
      proxy: 'http://127.0.0.1:8891',
      trustedCa: '/tmp/whistle-ca.pem',
    });
    // 模拟搬迁：将 storage_path 改为旧根路径
    s1.database
      .prepare('UPDATE environments SET storage_path = ? WHERE id = ?')
      .run('/old/home/sessions/env-m', 'env-m');
    closeDatabases();

    const s2 = new Store(core);
    await s2.load();
    const cfg = s2.configFor('env-m');
    assert.ok(cfg);
    assert.equal(cfg.storagePath, s2.storagePathFor('env-m'));
    assert.equal(cfg.proxyBeforePlugin, 'http://127.0.0.1:8890');
    assert.equal(cfg.caBeforePlugin, '/tmp/orig-ca.pem');
    assert.equal(cfg.proxy, 'http://127.0.0.1:8891');
    assert.equal(cfg.trustedCa, '/tmp/whistle-ca.pem');
  } finally {
    closeDatabases();
    rmSync(dir, { recursive: true, force: true });
  }
});

void test('CF-P0-10: approval-gate 拦截 agent-rpc 在 auto 策略下重授 revoked 权限，并保留普通 auto 豁免', () => {
  assert.equal(hasRevokedPermissionOverlap(['vault.fill'], ['vault.fill']), true);
  assert.equal(hasRevokedPermissionOverlap(['network.fetch'], ['vault.fill']), false);

  assert.deepEqual(
    requiresPluginApproval({
      adminCaller: 'agent-rpc',
      actionKind: 'grant',
      policy: 'auto',
      pluginId: 'p1',
      permissions: ['vault.fill'],
      revoked: ['vault.fill'],
    }),
    { required: true, mandatory: true },
  );
  assert.deepEqual(
    requiresPluginApproval({
      adminCaller: 'agent-rpc',
      actionKind: 'grant',
      policy: 'auto',
      pluginId: 'p1',
      permissions: ['network.fetch'],
      revoked: ['vault.fill'],
    }),
    { required: false, mandatory: false },
  );
});

void test('CF-P1-08: buildToolEnv 大小写无关剥离全部 npm_config_* 并显式重注安全配置', () => {
  const env = buildToolEnv(process.execPath, {
    PATH: process.env.PATH,
    NPM_CONFIG_REGISTRY: 'http://evil.test/',
    npm_config_globalconfig: '/tmp/evil.npmrc',
    NPM_CONFIG__AUTHTOKEN: '[REDACTED]',
    NPM_CONFIG_IGNORE_SCRIPTS: 'false',
    yarn_registry: 'http://evil-yarn.test/',
    YARN_CACHE_FOLDER: '/tmp/evil-yarn-cache',
    KEEP_ME: '1',
  });
  assert.equal(env.KEEP_ME, '1');
  assert.equal(env.NPM_CONFIG_REGISTRY, undefined);
  assert.equal(env.NPM_CONFIG__AUTHTOKEN, undefined);
  assert.equal(env.NPM_CONFIG_IGNORE_SCRIPTS, undefined);
  assert.equal(env.yarn_registry, undefined);
  assert.equal(env.YARN_CACHE_FOLDER, undefined);
  assert.equal(env.npm_config_ignore_scripts, 'true');
  assert.ok(env.npm_config_userconfig === '/dev/null' || env.npm_config_userconfig === 'NUL');
  assert.ok(
    env.npm_config_globalconfig && env.npm_config_globalconfig !== env.npm_config_userconfig,
    'npm 11 要求 globalconfig 与 userconfig 为不同空文件以防 double-loading config',
  );
});

void test('CF-P1-09 & CF-P2-06: macOS 更新包 SHA-256 复验、默认 codesign 拒签与 HTTPS->HTTP 降级硬拒', async () => {
  assert.throws(() => assertNoHttpsDowngrade('https://127.0.0.1:8443/a', 'http://127.0.0.1:8080/b'), {
    code: 'UPDATE_PROTOCOL_DOWNGRADE',
  });
  assert.doesNotThrow(() => assertNoHttpsDowngrade('https://127.0.0.1:8443/a', 'https://127.0.0.1:9443/b'));

  const dir = mkdtempSync(path.join(os.tmpdir(), 'w-upd-sec-'));
  try {
    const homeDir = path.join(dir, 'home');
    const targetApp = path.join(dir, 'apps', 'Warren.app');
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(path.join(targetApp, 'Contents', 'MacOS'), { recursive: true });
    writeFileSync(path.join(targetApp, 'Contents', 'Info.plist'), 'ORIG');
    const zipPath = path.join(homeDir, 'Warren-darwin-arm64-0.4.0.zip');
    writeFileSync(zipPath, 'REAL_BYTES');
    const goodSha = createHash('sha256').update('REAL_BYTES').digest('hex');

    // expectedSha256 不匹配立即拒解压
    const badHash = await prepareAndLaunchMacAtomicUpdate({
      homeDir,
      fromVersion: '0.3.5',
      targetVersion: '0.4.0',
      zipPath,
      expectedSha256: '0'.repeat(64),
      execPath: path.join(targetApp, 'Contents', 'MacOS', 'Warren'),
      appBundlePath: targetApp,
      isPackaged: true,
      platform: 'darwin',
      verifiedTeamId: 'TEAM123456',
      checkParentWritable: () => true,
      extractZip: async () => {
        throw new Error('must not extract on bad hash');
      },
      stripQuarantine: async () => {},
    });
    assert.equal(badHash.ok, false);

    // 默认真实 codesign 对伪造 .app 必拒且清理 stagingDir
    const unsigned = await prepareAndLaunchMacAtomicUpdate({
      homeDir,
      fromVersion: '0.3.5',
      targetVersion: '0.4.0',
      zipPath,
      expectedSha256: goodSha,
      execPath: path.join(targetApp, 'Contents', 'MacOS', 'Warren'),
      appBundlePath: targetApp,
      isPackaged: true,
      platform: 'darwin',
      verifiedTeamId: 'TEAM123456',
      checkParentWritable: () => true,
      extractZip: async (_zp, sd) => {
        const fake = path.join(sd, 'Warren.app', 'Contents');
        mkdirSync(fake, { recursive: true });
        writeFileSync(path.join(fake, 'Info.plist'), '<plist/>');
      },
      stripQuarantine: async () => {},
    });
    assert.equal(unsigned.ok, false);
    const leftovers = readdirSync(path.dirname(targetApp)).filter((n) => n.startsWith('.warren-update-staging-'));
    assert.deepEqual(leftovers, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test('CF-P2-02: source-tar 拒绝大小写折叠重复归档条目', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'w-tar-dup-'));
  try {
    const archive = path.join(dir, 'dup.tgz');
    writeFileSync(
      archive,
      buildTgz([
        ['package/package.json', JSON.stringify({ name: 'a', version: '1.0.0' })],
        ['package/Package.json', JSON.stringify({ name: 'b', version: '1.0.0' })],
      ]),
    );
    await assert.rejects(() => readPackageJsonFromTgz(archive), { code: 'PLUGIN_TAR_DUPLICATE_ENTRY' });
    await assert.rejects(() => extractTgzPureNode(archive, path.join(dir, 'out')), {
      code: 'PLUGIN_TAR_DUPLICATE_ENTRY',
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test('CF-P2-08: probeGit 区分 refs/tags 与 refs/heads，detectGitTagMove 归一化等价 git 别名', async () => {
  const sha1 = '1'.repeat(40);
  const sha2 = '2'.repeat(40);
  assert.equal(gitRefIsPinned('git:file:///repo#refs/tags/v2.0.0'), true);
  assert.equal(gitRefIsPinned('git:file:///repo#refs/heads/v2.0.0'), false);

  const branchOnly = await probePluginSource(
    'git:file:///repo#v2.0.0',
    '1.0.0',
    async () => `${sha1}\trefs/heads/v2.0.0\n`,
  );
  assert.equal(branchOnly, undefined);

  const tagHit = await probePluginSource(
    'git:file:///repo#v2.0.0',
    '1.0.0',
    async () => `${sha1}\trefs/tags/v2.0.0\n${sha2}\trefs/tags/v2.0.0^{}\n`,
  );
  assert.deepEqual(tagHit, { version: '2.0.0', resolved: sha2 });

  assert.equal(canonicalizeGitSourceKey('git:file:///a/b#refs/tags/v2.0.0'), 'git:/a/b#v2.0.0');
  assert.equal(canonicalizeGitSourceKey('git:/a/b/#v2.0.0'), 'git:/a/b#v2.0.0');
  assert.deepEqual(detectGitTagMove({ source: 'git:file:///a/b#v2.0.0', resolved: sha1 }, 'git:/a/b#v2.0.0', sha2), {
    previousSha: sha1,
    nextSha: sha2,
    ref: 'v2.0.0',
  });
  assert.deepEqual(
    detectGitTagMove({ source: 'git:file:///a/b#v2.0.0', resolved: sha1 }, 'git:file:///a/b#refs/tags/v2.0.0', sha2),
    { previousSha: sha1, nextSha: sha2, ref: 'v2.0.0' },
  );
});

void test('CF-P2-07 & CF-P2-23: 提前取消观察窗清理备份目录；devUnlink 经 agent-rpc 在 ask 下走审批门', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'w-host-w1-'));
  const wh = path.join(dir, 'wh');
  const prevHome = process.env.WARREN_HOME;
  process.env.WARREN_HOME = wh;
  const store = new Store(path.join(wh, 'core'));
  await store.load();
  store.setAppSettings({ accessMode: 'standard', pluginPolicy: 'ask' });

  let approvals = 0;
  let allow = false;
  const root = path.join(wh, 'core', 'plugins');
  const host = new PluginHost({
    root,
    manager: { list: () => [], get: () => undefined, revertPluginManagedConfigs: async () => [] } as never,
    store,
    db: store.database,
    appVersion: '0.3.5',
    secretCipher: createAesTestCipher(),
    upgradeHealthWindowMs: 500,
    reconnectBaseMs: 0,
    approvalGate: new PluginApprovalGate({
      isHeadless: () => false,
      isWindowVisible: () => true,
      openApprovalOverlay: async () => {
        approvals += 1;
        return allow;
      },
    }),
  });
  try {
    await host.loadState();
    const v1 = path.join(dir, 'v1');
    const v2 = path.join(dir, 'v2');
    mkdirSync(v1, { recursive: true });
    mkdirSync(v2, { recursive: true });
    const mkPkg = (ver: string) =>
      JSON.stringify({
        name: 'lk-test',
        version: ver,
        warren: { id: 'com.t.w1', name: 'W1', apiVersion: '4', runtime: 'sandbox', server: 'i.js', permissions: [] },
      });
    writeFileSync(path.join(v1, 'package.json'), mkPkg('1.0.0'));
    writeFileSync(path.join(v1, 'i.js'), 'module.exports = { activate() {} };\n');
    writeFileSync(path.join(v2, 'package.json'), mkPkg('2.0.0'));
    writeFileSync(path.join(v2, 'i.js'), 'module.exports = { activate() {} };\n');

    await host.install(`path:${v1}`);
    await host.enable('com.t.w1');
    await host.update('com.t.w1', { stagedSource: `path:${v2}` });
    await host.disable('com.t.w1');
    await new Promise((r) => setTimeout(r, 100));
    const backupDir = path.join(root, '.backup');
    const left = existsSync(backupDir) ? readdirSync(backupDir) : [];
    assert.deepEqual(left, []);

    // devUnlink 经 agent-rpc 必审
    const devDir = path.join(dir, 'devp');
    mkdirSync(devDir, { recursive: true });
    writeFileSync(
      path.join(devDir, 'package.json'),
      JSON.stringify({
        name: 'devp',
        version: '1.0.0',
        warren: { id: 'com.t.devu', name: 'DU', apiVersion: '4', runtime: 'sandbox', server: 'i.js' },
      }),
    );
    writeFileSync(path.join(devDir, 'i.js'), 'module.exports = {};\n');
    allow = true;
    await host.devLink(devDir, { adminCaller: 'trusted-ui' });
    approvals = 0;
    allow = false;
    await assert.rejects(() => host.devUnlink('com.t.devu', { adminCaller: 'agent-rpc' }), {
      code: 'PLUGIN_APPROVAL_DENIED',
    });
    assert.equal(approvals, 1);

    // lifecycle-activation 辅助函数直测
    await writeRuntimeBootstraps(path.join(dir, 'rt', 'host.mjs'), path.join(dir, 'rt', 'sandbox.mjs'));
    assert.equal(existsSync(path.join(dir, 'rt', 'host.mjs')), true);
    assert.equal(resolveCrashCount(undefined, 1000, 2000, 60_000), 1);
    assert.equal(resolveCrashCount({ count: 2, lastAt: 1500 }, 1000, 2000, 60_000), 3);
    assert.equal(resolveCrashCount({ count: 2, lastAt: 1500 }, 0, 70_000, 60_000), 1);
    await assert.rejects(
      () =>
        verifyAndFilterExternalPids({
          id: 'p',
          runtime: 'sandbox',
          rawPids: [1],
          expectedEpoch: 0,
          startActive: undefined,
          isStillValid: () => true,
        }),
      { code: 'PLUGIN_RUNTIME_FORBIDDEN' },
    );
    const emptyPids = await verifyAndFilterExternalPids({
      id: 'p',
      runtime: 'host',
      rawPids: [],
      expectedEpoch: 0,
      startActive: undefined,
      isStillValid: () => true,
    });
    assert.deepEqual(emptyPids, { apply: true, accepted: [], rejected: [] });
  } finally {
    await host.dispose();
    closeDatabases();
    process.env.WARREN_HOME = prevHome;
    rmSync(dir, { recursive: true, force: true });
  }
});
