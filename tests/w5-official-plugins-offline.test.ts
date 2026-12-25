import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readlinkSync, symlinkSync } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import type { EnvironmentManager } from '../src/main/environments.ts';
import { extractTgzPureNode, preparePluginSource, readPackageJsonFromTgz } from '../src/main/plugins/source.ts';
import { createStubStore, createTestPluginHost } from './helpers/plugin-host.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const PACK_SCRIPT = path.join(ROOT, 'scripts', 'pack-official-plugins.mjs');
const CATALOG_DIR = path.join(ROOT, 'build', 'official-plugins');

function writeTarOctal(buf: Buffer, offset: number, length: number, value: number): void {
  const oct = Math.floor(value)
    .toString(8)
    .padStart(length - 1, '0');
  buf.write(oct, offset, length - 1, 'ascii');
  buf[offset + length - 1] = 0;
}

function buildTestTgz(
  entries: Array<{ name: string; type?: '0' | '1' | '2' | '5'; content?: string | Buffer; linkname?: string }>,
): { buffer: Buffer; sha256: string } {
  const chunks: Buffer[] = [];
  for (const entry of entries) {
    const typeflag = entry.type ?? '0';
    const data =
      typeflag === '0'
        ? Buffer.isBuffer(entry.content)
          ? entry.content
          : Buffer.from(entry.content ?? '', 'utf8')
        : Buffer.alloc(0);
    const header = Buffer.alloc(512, 0);
    header.write(entry.name, 0, Math.min(100, Buffer.byteLength(entry.name, 'utf8')), 'utf8');
    writeTarOctal(header, 100, 8, typeflag === '5' ? 0o755 : 0o644);
    writeTarOctal(header, 108, 8, 0);
    writeTarOctal(header, 116, 8, 0);
    writeTarOctal(header, 124, 12, data.length);
    writeTarOctal(header, 136, 12, 0);
    header.fill(0x20, 148, 156);
    header[156] = typeflag.charCodeAt(0);
    if (entry.linkname) {
      header.write(entry.linkname, 157, Math.min(100, Buffer.byteLength(entry.linkname, 'utf8')), 'utf8');
    }
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');
    let sum = 0;
    for (let i = 0; i < 512; i += 1) sum += header[i]!;
    header.write(sum.toString(8).padStart(6, '0'), 148, 6, 'ascii');
    header[154] = 0;
    header[155] = 0x20;
    chunks.push(header);
    if (data.length > 0) {
      const rem = data.length % 512;
      chunks.push(rem === 0 ? data : Buffer.concat([data, Buffer.alloc(512 - rem, 0)]));
    }
  }
  chunks.push(Buffer.alloc(1024, 0));
  const gz = gzipSync(Buffer.concat(chunks), { level: 9 });
  if (gz.length >= 10) {
    gz.writeUInt32LE(0, 4);
    gz[9] = 3;
  }
  const sha256 = createHash('sha256').update(gz).digest('hex');
  return { buffer: gz, sha256 };
}

async function withEmptyPath<T>(fn: () => Promise<T>): Promise<T> {
  const prevPath = process.env.PATH;
  const prevNpm = process.env.WARREN_NPM;
  const prevGit = process.env.WARREN_GIT;
  const prevTar = process.env.WARREN_TAR;
  process.env.PATH = '';
  delete process.env.WARREN_NPM;
  delete process.env.WARREN_GIT;
  delete process.env.WARREN_TAR;
  try {
    return await fn();
  } finally {
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    if (prevNpm !== undefined) process.env.WARREN_NPM = prevNpm;
    if (prevGit !== undefined) process.env.WARREN_GIT = prevGit;
    if (prevTar !== undefined) process.env.WARREN_TAR = prevTar;
  }
}

test('F22: pack-official-plugins.mjs 确定性打包并通过 --check 校验', async () => {
  execFileSync(process.execPath, [PACK_SCRIPT], { cwd: ROOT, stdio: 'pipe' });
  const firstCatalog = await readFile(path.join(CATALOG_DIR, 'official-catalog.json'), 'utf8');
  execFileSync(process.execPath, [PACK_SCRIPT, '--check'], { cwd: ROOT, stdio: 'pipe' });

  // 第二次执行应产出完全相同的 SHA-256 与字节内容
  execFileSync(process.execPath, [PACK_SCRIPT], { cwd: ROOT, stdio: 'pipe' });
  const secondCatalog = await readFile(path.join(CATALOG_DIR, 'official-catalog.json'), 'utf8');
  assert.equal(secondCatalog, firstCatalog, 'official-catalog.json 与归档 SHA-256 必须确定性一致');

  const parsed = JSON.parse(firstCatalog) as {
    plugins: Array<{ id: string; archiveFileName: string; sha256: string }>;
  };
  assert.equal(parsed.plugins.length, 2);
  assert.deepEqual(parsed.plugins.map((item) => item.id).sort(), ['com.warren.accounts', 'com.warren.whistle']);
});

test('F22: PATH 为空离线环境零副作用预览、安装双官方插件、账号真实运行与篡改哈希拒绝', async () => {
  execFileSync(process.execPath, [PACK_SCRIPT], { cwd: ROOT, stdio: 'pipe' });
  const root = await mkdtemp(path.join(tmpdir(), 'warren-w5-offline-'));
  const { host, cleanup } = createTestPluginHost(root);

  try {
    await cleanup();
    // 使用独立的 db + host，带 officialCatalogDir
    const freshDb = (await import('../src/main/db.ts')).openDatabase(path.join(root, 'offline.db'));
    const offlineHost = new (host.constructor as new (opts: Record<string, unknown>) => typeof host)({
      root: path.join(root, 'plugins'),
      manager: {} as EnvironmentManager,
      store: createStubStore().store,
      db: freshDb,
      appVersion: '0.3.5',
      officialCatalogDir: CATALOG_DIR,
      reconnectBaseMs: 0,
    });

    try {
      await offlineHost.load();
      await withEmptyPath(async () => {
        // 1. 零副作用预览（模拟用户打开预览后点取消）
        const catalog = await offlineHost.officialCatalog();
        assert.equal(catalog.length, 2);
        const accountsMeta = catalog.find((item) => item.id === 'com.warren.accounts');
        const whistleMeta = catalog.find((item) => item.id === 'com.warren.whistle');
        assert.ok(accountsMeta?.plaintextWarning);
        assert.ok(accountsMeta?.vaultAlternativeNote);
        assert.equal(whistleMeta?.runtime, 'host');
        assert.equal(accountsMeta?.runtime, 'sandbox');

        const prevAccounts = await offlineHost.previewOfficial('com.warren.accounts');
        const prevWhistle = await offlineHost.previewOfficial('com.warren.whistle');
        assert.equal(prevAccounts.archiveExists, true);
        assert.equal(prevAccounts.sha256Verified, true);
        assert.equal(prevAccounts.apiCompatible, true);
        assert.equal(prevAccounts.hostApiVersion, '4');
        assert.equal(prevAccounts.alreadyInstalled, false);
        assert.equal(prevWhistle.archiveExists, true);
        assert.equal(prevWhistle.sha256Verified, true);
        assert.equal(prevWhistle.apiCompatible, true);
        assert.equal(prevWhistle.alreadyInstalled, false);

        const pluginEntries = await readdir(path.join(root, 'plugins')).catch(() => []);
        assert.deepEqual(
          pluginEntries.filter((name) => !name.startsWith('.')),
          [],
          '预览阶段不得写入受管 plugins/ 目录',
        );
        assert.equal(
          (freshDb.prepare('SELECT COUNT(*) AS c FROM plugins').get() as { c: number }).c,
          0,
          '预览阶段不得写入 plugins 授权表',
        );
        assert.equal((await offlineHost.skillEntries()).length, 0, '预览阶段不得新增 Skill');

        // 2. 离线安装两个官方插件（无 node/npm/git/tar/w2，零网络）
        const installedAccounts = await offlineHost.installOfficial('com.warren.accounts');
        const installedWhistle = await offlineHost.installOfficial('com.warren.whistle');
        assert.equal(installedAccounts.id, 'com.warren.accounts');
        assert.equal(installedAccounts.enabled, false, '官方插件默认必须处于停用待授权态');
        assert.equal(installedWhistle.id, 'com.warren.whistle');
        assert.equal(installedWhistle.enabled, false, 'host 官方插件默认必须处于停用待授权态');

        // 校验 Whistle 包内 node_modules/whistle 完备可读且软链安全
        const whistleDir = path.join(root, 'plugins', 'com.warren.whistle');
        assert.equal((await stat(path.join(whistleDir, 'node_modules', 'whistle', 'package.json'))).isFile(), true);
        assert.equal(
          (await stat(path.join(whistleDir, 'node_modules', 'whistle', 'bin', 'whistle.js'))).isFile(),
          true,
        );
        const w2Bin = path.join(whistleDir, 'node_modules', '.bin', 'w2');
        assert.equal(lstatSync(w2Bin).isSymbolicLink() || existsSync(w2Bin), true, 'Whistle 包必须包含 .bin/w2 软链');
        assert.equal(readlinkSync(w2Bin), '../whistle/bin/whistle.js');

        // 3. 授权启用账号插件，并在 SandboxRuntime 中真实创建与脱敏匹配投影
        await offlineHost.grant('com.warren.accounts', ['vault.fill', 'browser.navigate', 'browser.input']);
        await offlineHost.enable('com.warren.accounts');
        const created = await offlineHost.rpc(
          'com.warren.accounts',
          'create',
          {
            name: 'W5 Offline Test',
            url: 'https://w5.example.test/login',
            username: 'w5user@example.test',
            password: '[REDACTED]-w5-secret',
          },
          { caller: 'ui' },
        );
        assert.equal(created.ok, true);

        const matched = await offlineHost.rpc(
          'com.warren.accounts',
          'match',
          { url: 'https://w5.example.test/login' },
          { caller: 'agent' },
        );
        assert.equal(matched.ok, true);
        const matchedText = JSON.stringify(matched.result);
        assert.equal(matchedText.includes('[REDACTED]-w5-secret'), false, 'Agent 投影严禁包含明文密码');
        assert.equal(matchedText.includes('w5user@example.test'), false, 'Agent 投影严禁包含明文用户名');
        assert.equal(matchedText.includes('w***@example.test'), true);
      });

      // 4. 篡改 1 字节的官方归档必须在预览与安装阶段被 SHA-256 严格拒绝
      const tamperedDir = path.join(root, 'tampered-catalog');
      await mkdir(tamperedDir, { recursive: true });
      const catalogRaw = JSON.parse(await readFile(path.join(CATALOG_DIR, 'official-catalog.json'), 'utf8')) as {
        plugins: Array<{ id: string; archiveFileName: string }>;
      };
      const acctItem = catalogRaw.plugins.find((item) => item.id === 'com.warren.accounts')!;
      const origArchive = await readFile(path.join(CATALOG_DIR, acctItem.archiveFileName));
      const flipped = Buffer.from(origArchive);
      flipped[flipped.length - 1] = (flipped[flipped.length - 1] ?? 0) ^ 0xff;
      await writeFile(path.join(tamperedDir, acctItem.archiveFileName), flipped);
      await copyFile(path.join(CATALOG_DIR, 'official-catalog.json'), path.join(tamperedDir, 'official-catalog.json'));

      const tamperedHost = new (host.constructor as new (opts: Record<string, unknown>) => typeof host)({
        root: path.join(root, 'plugins-tampered'),
        manager: {} as EnvironmentManager,
        store: createStubStore().store,
        db: freshDb,
        appVersion: '0.3.5',
        officialCatalogDir: tamperedDir,
        reconnectBaseMs: 0,
      });
      const tamperedPreview = await tamperedHost.previewOfficial('com.warren.accounts');
      assert.equal(tamperedPreview.archiveExists, true);
      assert.equal(tamperedPreview.sha256Verified, false);
      assert.equal(tamperedPreview.apiCompatible, false);
      await assert.rejects(
        () => tamperedHost.installOfficial('com.warren.accounts'),
        (err: Error & { code?: string }) => err.code === 'PLUGIN_ARCHIVE_HASH_MISMATCH',
      );
      await tamperedHost.dispose();
    } finally {
      await offlineHost.dispose();
      const { closeDatabases } = await import('../src/main/db.ts');
      closeDatabases();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('F22: 纯 Node 解包严格拦截路径穿越、绝对路径、逃逸软链、硬链与离线缺失依赖', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'warren-w5-tar-sec-'));
  try {
    const cases = [
      {
        label: '路径穿越 ../',
        entries: [
          { name: 'package/package.json', content: '{}' },
          { name: 'package/../../evil.txt', content: 'boom' },
        ],
      },
      {
        label: '绝对路径',
        entries: [
          { name: 'package/package.json', content: '{}' },
          { name: '/tmp/evil-abs.txt', content: 'boom' },
        ],
      },
      {
        label: '逃逸软链',
        entries: [
          { name: 'package/package.json', content: '{}' },
          { name: 'package/escape', type: '2' as const, linkname: '../../outside' },
        ],
      },
      {
        label: '硬链条目',
        entries: [
          { name: 'package/package.json', content: '{}' },
          { name: 'package/hard', type: '1' as const, linkname: 'package/package.json' },
        ],
      },
    ];

    for (const tc of cases) {
      const tgz = buildTestTgz(tc.entries);
      const tgzPath = path.join(root, `${crypto.randomUUID()}.tgz`);
      const outDir = path.join(root, `out-${crypto.randomUUID()}`);
      await writeFile(tgzPath, tgz.buffer);
      await assert.rejects(
        () => extractTgzPureNode(tgzPath, outDir),
        (err: Error & { code?: string }) => err.code === 'PLUGIN_SOURCE_BAD_ARCHIVE',
        `${tc.label} 必须被纯 Node 解包器拒绝`,
      );
      assert.equal(existsSync(path.join(root, 'evil.txt')), false);
    }

    // 3 跳链式软链 PoC 攻击测试（绕过纯词法 path.resolve 检查）
    const outsideSecretPath = path.join(root, 'outside-secret.json');
    const outsideSecretContent = '{"secret":"[REDACTED]-outside"}';
    await writeFile(outsideSecretPath, outsideSecretContent);

    const chainedPkgJsonPoc = buildTestTgz([
      { name: 'package', type: '5' },
      { name: 'package/a/b/c/d', type: '5' },
      { name: 'package/a/b/c/d/hop', type: '2', linkname: '../../..' },
      { name: 'package/a/b/c/d/escape', type: '2', linkname: 'hop/../../../outside-secret.json' },
      { name: 'package/package.json', type: '2', linkname: 'a/b/c/d/escape' },
    ]);
    const chainedPkgJsonPath = path.join(root, 'chained-pkg-json.tgz');
    const chainedPkgJsonOut = path.join(root, 'out-chained-pkg-json');
    await writeFile(chainedPkgJsonPath, chainedPkgJsonPoc.buffer);
    await assert.rejects(
      () => extractTgzPureNode(chainedPkgJsonPath, chainedPkgJsonOut),
      (err: Error & { code?: string }) => err.code === 'PLUGIN_ARCHIVE_PATH_ESCAPE',
      '3 跳链式软链 package.json 逃逸必须抛出 PLUGIN_ARCHIVE_PATH_ESCAPE',
    );
    assert.equal(existsSync(chainedPkgJsonOut), false, '拦截逃逸后必须立即清理临时解包目录');
    assert.equal(await readFile(outsideSecretPath, 'utf8'), outsideSecretContent, '包外文件必须零读取/零篡改');
    await assert.rejects(
      () => readPackageJsonFromTgz(chainedPkgJsonPath),
      (err: Error & { code?: string }) => err.code === 'PLUGIN_ARCHIVE_PATH_ESCAPE',
      'readPackageJsonFromTgz 必须拒绝软链 package/package.json',
    );

    const chainedSidecarPoc = buildTestTgz([
      { name: 'package/package.json', content: '{}' },
      { name: 'package/a/b/c/d', type: '5' },
      { name: 'package/a/b/c/d/hop', type: '2', linkname: '../../..' },
      { name: 'package/a/b/c/d/escape', type: '2', linkname: 'hop/../../../outside-secret.json' },
    ]);
    const chainedSidecarPath = path.join(root, 'chained-sidecar.tgz');
    const chainedSidecarOut = path.join(root, 'out-chained-sidecar');
    await writeFile(chainedSidecarPath, chainedSidecarPoc.buffer);
    await assert.rejects(
      () => extractTgzPureNode(chainedSidecarPath, chainedSidecarOut),
      (err: Error & { code?: string }) => err.code === 'PLUGIN_ARCHIVE_PATH_ESCAPE',
      '普通 package.json 下存在 3 跳链式逃逸软链也必须抛出 PLUGIN_ARCHIVE_PATH_ESCAPE',
    );
    assert.equal(existsSync(chainedSidecarOut), false);
    assert.equal(await readFile(outsideSecretPath, 'utf8'), outsideSecretContent);

    const danglingChainedPoc = buildTestTgz([
      { name: 'package/package.json', content: '{}' },
      { name: 'package/a/b/c/d', type: '5' },
      { name: 'package/a/b/c/d/hop', type: '2', linkname: '../../..' },
      { name: 'package/a/b/c/d/escape', type: '2', linkname: 'hop/../../../outside-missing.json' },
    ]);
    const danglingChainedPath = path.join(root, 'dangling-chained.tgz');
    const danglingChainedOut = path.join(root, 'out-dangling-chained');
    await writeFile(danglingChainedPath, danglingChainedPoc.buffer);
    await assert.rejects(
      () => extractTgzPureNode(danglingChainedPath, danglingChainedOut),
      (err: Error & { code?: string }) => err.code === 'PLUGIN_ARCHIVE_PATH_ESCAPE',
      '悬空链式逃逸软链必须抛出 PLUGIN_ARCHIVE_PATH_ESCAPE',
    );
    assert.equal(existsSync(danglingChainedOut), false);

    // 目录软链重定向写文件 PoC（目标目录预置软链 & 归档内同名软链冲突）
    const outsideWriteDir = path.join(root, 'outside-write-dir');
    await mkdir(outsideWriteDir, { recursive: true });
    const preRedirOut = path.join(root, 'out-pre-redir');
    await mkdir(path.join(preRedirOut, 'package'), { recursive: true });
    symlinkSync(outsideWriteDir, path.join(preRedirOut, 'package', 'redir'));
    const dirRedirTgz = buildTestTgz([
      { name: 'package/package.json', content: '{}' },
      { name: 'package/redir/pwned.txt', content: 'escaped-write' },
    ]);
    const dirRedirPath = path.join(root, 'dir-redir.tgz');
    await writeFile(dirRedirPath, dirRedirTgz.buffer);
    await assert.rejects(
      () => extractTgzPureNode(dirRedirPath, preRedirOut),
      (err: Error & { code?: string }) => err.code === 'PLUGIN_ARCHIVE_PATH_ESCAPE',
      '预置目录软链重定向写入必须抛出 PLUGIN_ARCHIVE_PATH_ESCAPE',
    );
    assert.equal(existsSync(path.join(outsideWriteDir, 'pwned.txt')), false, '包外目录绝不可被写入');

    const inArchiveRedirTgz = buildTestTgz([
      { name: 'package/package.json', content: '{}' },
      { name: 'package/a', type: '5' },
      { name: 'package/redir', type: '2', linkname: 'a' },
      { name: 'package/redir/pwned.txt', content: 'escaped-write' },
    ]);
    const inArchiveRedirPath = path.join(root, 'in-archive-redir.tgz');
    const inArchiveRedirOut = path.join(root, 'out-in-archive-redir');
    await writeFile(inArchiveRedirPath, inArchiveRedirTgz.buffer);
    await assert.rejects(
      () => extractTgzPureNode(inArchiveRedirPath, inArchiveRedirOut),
      (err: Error & { code?: string }) => err.code === 'PLUGIN_ARCHIVE_PATH_ESCAPE',
      '归档内目录软链与文件碰撞必须抛出 PLUGIN_ARCHIVE_PATH_ESCAPE',
    );
    assert.equal(existsSync(inArchiveRedirOut), false);

    // packageRoot 外软链与 package 本身为软链
    const outsidePkgLinkTgz = buildTestTgz([
      { name: 'package/package.json', content: '{}' },
      { name: 'other/link', type: '2', linkname: '../package/package.json' },
    ]);
    const outsidePkgLinkPath = path.join(root, 'outside-pkg-link.tgz');
    const outsidePkgLinkOut = path.join(root, 'out-outside-pkg-link');
    await writeFile(outsidePkgLinkPath, outsidePkgLinkTgz.buffer);
    await assert.rejects(
      () => extractTgzPureNode(outsidePkgLinkPath, outsidePkgLinkOut),
      (err: Error & { code?: string }) => err.code === 'PLUGIN_ARCHIVE_PATH_ESCAPE',
      'packageRoot 之外的软链必须抛出 PLUGIN_ARCHIVE_PATH_ESCAPE',
    );
    assert.equal(existsSync(outsidePkgLinkOut), false);

    const pkgIsSymlinkTgz = buildTestTgz([
      { name: 'other/package.json', content: '{}' },
      { name: 'package', type: '2', linkname: 'other' },
    ]);
    const pkgIsSymlinkPath = path.join(root, 'pkg-is-symlink.tgz');
    const pkgIsSymlinkOut = path.join(root, 'out-pkg-is-symlink');
    await writeFile(pkgIsSymlinkPath, pkgIsSymlinkTgz.buffer);
    await assert.rejects(
      () => extractTgzPureNode(pkgIsSymlinkPath, pkgIsSymlinkOut),
      (err: Error & { code?: string }) => err.code === 'PLUGIN_ARCHIVE_PATH_ESCAPE',
      'package 本身为软链必须抛出 PLUGIN_ARCHIVE_PATH_ESCAPE',
    );
    assert.equal(existsSync(pkgIsSymlinkOut), false);

    // 离线缺少声明的依赖时严禁调外部 npm
    const missingDeps = buildTestTgz([
      {
        name: 'package/package.json',
        content: JSON.stringify({
          name: 'warren-plugin-missing-deps',
          version: '1.0.0',
          dependencies: { 'nonexistent-dep-xyz': '1.0.0' },
          warren: {
            id: 'com.test.missingdeps',
            name: 'Missing Deps',
            apiVersion: '4',
            runtime: 'sandbox',
            server: 'server.js',
            permissions: [],
            contributes: {},
          },
        }),
      },
      { name: 'package/server.js', content: 'module.exports = {};\n' },
    ]);
    const missingDepsPath = path.join(root, 'missing-deps.tgz');
    await writeFile(missingDepsPath, missingDeps.buffer);
    await withEmptyPath(async () => {
      await assert.rejects(
        () => preparePluginSource(`path:${missingDepsPath}`, path.join(root, 'stage'), { offline: true }),
        (err: Error & { code?: string }) => err.code === 'PLUGIN_OFFLINE_DEPS_MISSING',
      );
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('F22: 升级损坏/激活失败自动回滚；权限扩大与 sandbox->host 提权强制停用重授', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'warren-w5-upgrade-'));
  const { store, records } = createStubStore();
  const { host, cleanup } = createTestPluginHost(root, { store, appVersion: '0.3.5' });

  const makePkg = (version: string, runtime: 'sandbox' | 'host', permissions: string[], code: string) =>
    buildTestTgz([
      {
        name: 'package/package.json',
        content: JSON.stringify({
          name: 'warren-plugin-upgrade-guard',
          version,
          warren: {
            id: 'com.test.upgrade',
            name: 'Upgrade Guard',
            apiVersion: '4',
            runtime,
            ...(runtime === 'sandbox' ? { server: 'server.js' } : { host: 'host.mjs' }),
            permissions,
            contributes: { commands: [{ name: 'ping', summary: 'ping' }] },
          },
        }),
      },
      {
        name: runtime === 'sandbox' ? 'package/server.js' : 'package/host.mjs',
        content: code,
      },
    ]);

  try {
    await host.load();
    const v1 = makePkg('1.0.0', 'sandbox', ['environment.read'], 'module.exports = { ping() { return "v1"; } };\n');
    const v1Path = path.join(root, 'v1.tgz');
    await writeFile(v1Path, v1.buffer);

    await host.install(`path:${v1Path}`, { expectedSha256: v1.sha256, offline: true });
    await host.enable('com.test.upgrade');
    assert.equal((await host.run('com.test.upgrade', 'ping', { environmentId: '' })).result, 'v1');

    // 1. SHA-256 不符的升级包：升级拒绝，原版保持运行
    const badHash = makePkg(
      '1.0.1',
      'sandbox',
      ['environment.read'],
      'module.exports = { ping() { return "bad"; } };\n',
    );
    const badHashPath = path.join(root, 'bad-hash.tgz');
    await writeFile(badHashPath, badHash.buffer);
    await assert.rejects(
      () =>
        host.update('com.test.upgrade', {
          stagedSource: `path:${badHashPath}`,
          expectedSha256: '0'.repeat(64),
          offline: true,
        }),
      (err: Error & { code?: string }) => err.code === 'PLUGIN_ARCHIVE_HASH_MISMATCH',
    );
    assert.equal((await host.run('com.test.upgrade', 'ping', { environmentId: '' })).result, 'v1');

    // 2. 激活崩溃的升级包：自动回滚到 v1 且仍可调用
    const broken = makePkg(
      '1.0.2',
      'sandbox',
      ['environment.read'],
      'throw new Error("broken upgrade init");\nmodule.exports = {};\n',
    );
    const brokenPath = path.join(root, 'broken.tgz');
    await writeFile(brokenPath, broken.buffer);
    await assert.rejects(() =>
      host.update('com.test.upgrade', {
        stagedSource: `path:${brokenPath}`,
        expectedSha256: broken.sha256,
        offline: true,
      }),
    );
    assert.equal((await host.run('com.test.upgrade', 'ping', { environmentId: '' })).result, 'v1');

    // 3. 新增未授予 confirm 权限（environment.write）：强制停用并记录 plugin.permissions.escalated
    const permUp = makePkg(
      '1.1.0',
      'sandbox',
      ['environment.read', 'environment.write'],
      'module.exports = { ping() { return "v1.1"; } };\n',
    );
    const permUpPath = path.join(root, 'v1.1.tgz');
    await writeFile(permUpPath, permUp.buffer);
    const afterPermUp = await host.update('com.test.upgrade', {
      stagedSource: `path:${permUpPath}`,
      expectedSha256: permUp.sha256,
      offline: true,
    });
    assert.equal(afterPermUp.enabled, false, '新增 confirm 权限必须强制停用等待重新授权');
    assert.equal(afterPermUp.status, 'disabled');
    assert.equal(afterPermUp.granted.includes('environment.write'), false);
    assert.equal(
      records.some((r) => r.type === 'plugin.permissions.escalated'),
      true,
    );

    // 重新授权启用后，再验证 sandbox -> host 提权强制停用
    await host.grant('com.test.upgrade', ['environment.write']);
    await host.enable('com.test.upgrade');
    const hostUp = makePkg(
      '2.0.0',
      'host',
      ['environment.read', 'environment.write'],
      'export default { ping() { return "v2-host"; } };\n',
    );
    const hostUpPath = path.join(root, 'v2-host.tgz');
    await writeFile(hostUpPath, hostUp.buffer);
    const afterHostUp = await host.update('com.test.upgrade', {
      stagedSource: `path:${hostUpPath}`,
      expectedSha256: hostUp.sha256,
      offline: true,
    });
    assert.equal(afterHostUp.enabled, false, 'sandbox -> host 提权必须强制停用');
    assert.equal(afterHostUp.status, 'disabled');
    assert.equal(
      records.some((r) => r.type === 'plugin.runtime.escalated'),
      true,
    );
  } finally {
    await cleanup();
    await rm(root, { recursive: true, force: true });
  }
});

test('F22: 透明分级卸载（常规保留数据+重装重授+恢复 Whistle 代理 / purgeData 彻底销毁+诚实上报残留）', async () => {
  execFileSync(process.execPath, [PACK_SCRIPT], { cwd: ROOT, stdio: 'pipe' });
  const root = await mkdtemp(path.join(tmpdir(), 'warren-w5-uninstall-'));
  const updatedProxies: Array<{ id: string; proxy: string | null; trustedCa?: string | null }> = [];
  const envs = [
    {
      id: 'env-whistle-1',
      storagePath: path.join(root, 'envs', 'env-whistle-1'),
      proxy: 'http://127.0.0.1:18901',
      trustedCa: path.join(root, 'envs', 'env-whistle-1', 'trusted-ca.pem'),
    },
    {
      id: 'env-whistle-custom-ca',
      storagePath: path.join(root, 'envs', 'env-whistle-custom-ca'),
      proxy: 'http://127.0.0.1:18901',
      trustedCa: '/tmp/user-custom-ca.pem',
    },
    {
      id: 'env-custom-proxy',
      storagePath: path.join(root, 'envs', 'env-custom-proxy'),
      proxy: 'http://127.0.0.1:19999',
      trustedCa: null,
    },
  ];
  const fakeManager = {
    list: () => envs,
    update: async (id: string, patch: { proxy?: string | null; trustedCa?: string | null }) => {
      updatedProxies.push({
        id,
        proxy: patch.proxy ?? null,
        ...('trustedCa' in patch ? { trustedCa: patch.trustedCa ?? null } : {}),
      });
      const target = envs.find((item) => item.id === id);
      if (target) {
        if (patch.proxy !== undefined) target.proxy = patch.proxy ?? '';
        if (patch.trustedCa !== undefined) target.trustedCa = patch.trustedCa;
      }
      return target;
    },
  } as unknown as EnvironmentManager;

  const { openDatabase, closeDatabases } = await import('../src/main/db.ts');
  const db = openDatabase(path.join(root, 'warren.db'));
  const { PluginHost } = await import('../src/main/plugins/host.ts');
  const host = new PluginHost({
    root: path.join(root, 'plugins'),
    manager: fakeManager,
    store: createStubStore().store,
    db,
    appVersion: '0.3.5',
    officialCatalogDir: CATALOG_DIR,
    reconnectBaseMs: 0,
  });

  try {
    await host.load();

    // 1. accounts 常规卸载再重装：data.db 保留，confirm 权限需重授
    await host.installOfficial('com.warren.accounts');
    await host.grant('com.warren.accounts', ['vault.fill', 'browser.input']);
    await host.enable('com.warren.accounts');
    await host.rpc(
      'com.warren.accounts',
      'create',
      { name: 'PersistMe', url: 'https://keep.example.test', username: 'keep@example.test', password: '[REDACTED]' },
      { caller: 'ui' },
    );

    const accountsDataDb = path.join(root, 'plugin-data', 'com.warren.accounts', 'data.db');
    assert.equal(existsSync(accountsDataDb), true);

    const regularRes = await host.uninstall('com.warren.accounts', { purgeData: false });
    assert.equal(regularRes.removedCode, true);
    assert.equal(regularRes.purgedData, false);
    assert.equal(existsSync(accountsDataDb), true, '常规卸载必须保留 data.db');
    assert.equal(existsSync(path.join(root, 'plugins', 'com.warren.accounts')), false);

    const reinstalled = await host.installOfficial('com.warren.accounts');
    assert.equal(reinstalled.enabled, false);
    assert.equal(reinstalled.granted.includes('vault.fill'), false, '重装后权限必须重新授予');
    await host.enable('com.warren.accounts');
    const afterReinstall = await host.rpc('com.warren.accounts', 'list', {}, { caller: 'ui' });
    assert.equal(afterReinstall.ok, true);
    assert.equal(
      ((afterReinstall.result as { accounts: Array<{ name: string }> }).accounts ?? []).some(
        (item) => item.name === 'PersistMe',
      ),
      true,
      '常规卸载重装后测试账号数据应完好保留',
    );

    // 2. whistle 常规卸载：恢复命中已登记 Whistle 端口的环境代理，不动用户自配代理
    await host.installOfficial('com.warren.whistle');
    db.prepare('INSERT OR REPLACE INTO plugin_values (plugin_id, scope, key, value) VALUES (?, ?, ?, ?)').run(
      'com.warren.whistle',
      'kv',
      'instances',
      JSON.stringify([{ storage: 'dev-a', port: 18901 }]),
    );
    const whistleRes = await host.uninstall('com.warren.whistle', { purgeData: false });
    assert.equal(whistleRes.removedCode, true);
    assert.deepEqual(whistleRes.restoredProxyEnvIds, ['env-whistle-1', 'env-whistle-custom-ca']);
    assert.deepEqual(updatedProxies, [
      { id: 'env-whistle-1', proxy: null, trustedCa: null },
      { id: 'env-whistle-custom-ca', proxy: null },
    ]);
    assert.equal(
      envs.find((e) => e.id === 'env-whistle-custom-ca')?.trustedCa,
      '/tmp/user-custom-ca.pem',
      '外部自定义 CA 必须保留',
    );

    // 3. accounts 彻底卸载（purgeData: true）：磁盘数据归零
    const purgeRes = await host.uninstall('com.warren.accounts', { purgeData: true });
    assert.equal(purgeRes.removedCode, true);
    assert.equal(purgeRes.purgedData, true);
    assert.equal(purgeRes.residualPaths, undefined);
    assert.equal(existsSync(path.join(root, 'plugin-data', 'com.warren.accounts')), false);

    // 4. 若 dataDir 删除失败（非 root 环境用 0o555 目录模拟占用/不可删），诚实汇报 residualPaths
    if (process.getuid?.() !== 0) {
      await host.installOfficial('com.warren.accounts');
      const lockedDir = path.join(root, 'plugin-data', 'com.warren.accounts');
      const lockedFile = path.join(lockedDir, 'locked.db');
      await mkdir(lockedDir, { recursive: true });
      await writeFile(lockedFile, 'locked');
      await chmod(lockedDir, 0o555);
      try {
        const res = await host.uninstall('com.warren.accounts', { purgeData: true });
        assert.equal(res.purgedData, false, '有残留文件时 purgedData 必须为 false');
        assert.ok(Array.isArray(res.residualPaths) && res.residualPaths.length > 0, '必须诚实上报残留路径');
        assert.equal(
          res.residualPaths!.some((p) => p.includes('locked.db') || p.includes('com.warren.accounts')),
          true,
        );
      } finally {
        await chmod(lockedDir, 0o755);
      }
    }
  } finally {
    await host.dispose();
    closeDatabases();
    await rm(root, { recursive: true, force: true });
  }
});

test('F22: whistle dispose 非 reload/update 时探活持久化实例（reload/update 跳过）', async () => {
  const http = await import('node:http');
  const root = await mkdtemp(path.join(tmpdir(), 'warren-w5-whistle-dispose-'));
  let matchHits = 0;
  let mismatchHits = 0;
  const matchServer = http.createServer((req, res) => {
    if (req.url === '/cgi-bin/status') {
      matchHits += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ name: 'whistle', storage: 'persisted-a', version: '2.10.15' }));
      return;
    }
    res.writeHead(404).end();
  });
  const mismatchServer = http.createServer((req, res) => {
    if (req.url === '/cgi-bin/status') {
      mismatchHits += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ name: 'whistle', storage: 'other-owner', version: '2.10.15' }));
      return;
    }
    res.writeHead(404).end();
  });

  try {
    await new Promise<void>((resolve) => matchServer.listen(0, '127.0.0.1', () => resolve()));
    await new Promise<void>((resolve) => mismatchServer.listen(0, '127.0.0.1', () => resolve()));
    const matchPort = (matchServer.address() as { port: number }).port;
    const mismatchPort = (mismatchServer.address() as { port: number }).port;

    const whistleMod = (await import('../plugins/whistle/host.mjs')).default;
    const fakeHost = {
      storage: {
        kv: {
          get: async (key: string) =>
            key === 'instances'
              ? [
                  { storage: 'persisted-a', port: matchPort },
                  { storage: 'persisted-b', port: mismatchPort },
                ]
              : undefined,
        },
      },
      settings: {
        get: async () => ({ whistlePath: root, allowSystemW2: false }),
      },
      log: { info: async () => {}, warn: async () => {} },
    };

    await whistleMod.dispose({ host: fakeHost, reason: 'reload' });
    await whistleMod.dispose({ host: fakeHost, reason: 'update' });
    assert.equal(matchHits, 0, 'reload/update 不得探活或停止已运行实例');
    assert.equal(mismatchHits, 0, 'reload/update 不得探活或停止已运行实例');

    await whistleMod.dispose({ host: fakeHost, reason: 'uninstall' });
    assert.equal(matchHits, 1, '卸载 dispose 必须探活持久化实例');
    assert.equal(mismatchHits, 1, '卸载 dispose 必须探活并校验端口所属 storage');
  } finally {
    await new Promise<void>((resolve) => matchServer.close(() => resolve()));
    await new Promise<void>((resolve) => mismatchServer.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});
