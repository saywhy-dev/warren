import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  artifactMeta,
  artifactRoot,
  defaultScreenshotPath,
  guardScreenshotPath,
  imageSize,
  sha256Buffer,
  writeArtifact,
} from '../src/main/artifacts.ts';
import { runDoctor } from '../src/main/doctor.ts';
import { captureEvidence } from '../src/main/evidence.ts';
import { Store } from '../src/main/store.ts';
import { normalizeSiteKey, rowToEvent, rowToGroup } from '../src/main/store/common.ts';
import { SiteMemoryRepository } from '../src/main/store/memory.ts';

void test('store/common + store/memory: 真实临时 SQLite 站点记忆、DomainPref、SavedFlow 与 URL 历史', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'w-store-'));
  const store = new Store(tmpDir);
  await store.load();
  try {
    assert.equal(normalizeSiteKey('https://App.Example.TEST/login?a=1'), 'app.example.test/login');
    const ev = rowToEvent({
      id: 1,
      type: 't',
      message: 'm',
      actor: 'system',
      at: '2026-12-26T00:00:00.000Z',
    });
    assert.equal(ev.type, 't');
    const grp = rowToGroup({ id: 'g1', name: 'Work', sort_order: 2, collapsed: 1, created_at: '2026-12-26T00:00:00Z' });
    assert.equal(grp.collapsed, true);

    // 直接验证 SiteMemoryRepository（覆盖 src/main/store/memory.ts 直接导入）
    const repo = new SiteMemoryRepository(() => store.database);
    repo.setSiteNote('https://Direct.Example.TEST/mem', 'direct note', 'human');
    assert.equal(repo.getSiteNote('direct.example.test/mem')?.content, 'direct note');
    assert.equal(repo.removeSiteNote('direct.example.test/mem'), true);

    // Site Notes CRUD
    store.setSiteNote('https://Example.TEST/foo', 'note 1', 'human');
    store.appendSiteNote('example.test/foo', 'note 2', 'agent');
    assert.match(store.getSiteNote('example.test/foo')?.content ?? '', /note 1\nnote 2/);
    assert.equal(store.listSiteNotes().length, 1);
    assert.equal(store.removeSiteNote('example.test/foo'), true);

    // App settings & URL history
    store.setAppSettings({ maxRunning: 4, theme: 'light' });
    assert.equal(store.appSettings().maxRunning, 4);
    assert.deepEqual(store.setAppSettings({}), store.appSettings());
    store.setAppSettings({
      accessMode: 'full-access',
      fullAccessOptions: {
        unrestrictedFill: false,
        pluginExec: true,
        devLinkAndLan: true,
        respectRevoked: true,
      },
    });
    const partialOpts = { devLinkAndLan: false, respectRevoked: false } as unknown as NonNullable<
      ReturnType<typeof store.appSettings>['fullAccessOptions']
    >;
    const mergedOpts = store.setAppSettings({ fullAccessOptions: partialOpts }).fullAccessOptions;
    assert.deepEqual(mergedOpts, {
      unrestrictedFill: false,
      pluginExec: true,
      devLinkAndLan: false,
      respectRevoked: false,
    });
    store.setAppSettings({
      fullAccessOptions: { pluginExec: false } as unknown as NonNullable<
        ReturnType<typeof store.appSettings>['fullAccessOptions']
      >,
    });
    assert.equal(store.appSettings().fullAccessOptions?.pluginExec, false);
    assert.equal(store.appSettings().fullAccessOptions?.unrestrictedFill, false);
    store.recordUrlHistory('https://example.test/docs');
    assert.ok(store.searchUrlHistory('example.test').some((h) => h.url === 'https://example.test/docs'));
    assert.ok(store.clearUrlHistory() >= 1);

    // DomainPref
    store.create({ id: 'e1', name: 'E1' });
    store.setDomainPref('e1', 'https://example.test', { zoomFactor: 1.25 });
    assert.equal(store.domainPref('e1', 'https://example.test')?.zoomFactor, 1.25);
    assert.equal(store.listDomainPrefs('e1').length, 1);
    assert.equal(store.removeDomainPref('e1', 'https://example.test'), true);

    // SavedFlow CRUD
    const saved = store.saveFlow('list-items', 'example.test', {
      method: 'GET',
      urlTemplate: 'https://example.test/api/items',
      headers: {},
    } as never);
    assert.equal(store.listSavedFlows().length, 1);
    assert.equal(store.getSavedFlow('list-items')?.name, saved.name);
    assert.equal(store.removeSavedFlow('list-items'), true);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

void test('doctor: 返回环境预检并彻底脱敏代理凭据', async () => {
  const manager = {
    get: (id: string) =>
      id === 'env-ok'
        ? {
            id: 'env-ok',
            name: 'OK',
            status: 'running',
            proxy: 'http://alice:[REDACTED]@127.0.0.1:8899',
            tabs: [{ url: 'https://example.test/login', title: 'Login' }],
          }
        : undefined,
    netRules: () => ({ rules: [{ id: 'r1' }], hits: 2, recording: false }),
  };

  const missing = await runDoctor(manager as never, 'nope');
  assert.equal(missing.ok, false);

  const res = await runDoctor(manager as never, 'env-ok');
  assert.equal(res.ok, true);
  const proxyCheck = res.checks.find((c) => c.id === 'proxy');
  assert.ok(proxyCheck);
  assert.ok(!proxyCheck.message.includes('alice:'), 'doctor 输出不可泄露代理明文凭据');
  assert.equal(res.checks.find((c) => c.id === 'login')?.status, 'warn');
  assert.equal(res.checks.find((c) => c.id === 'net-rules')?.status, 'warn');
  assert.equal(res.checks.find((c) => c.id === 'trusted-ca')?.status, 'warn');
});

void test('artifacts + evidence: 写入哈希/尺寸解析、证据包脱敏与软链接路径穿越拒绝', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'w-art-'));
  const prevHome = process.env.WARREN_HOME;
  process.env.WARREN_HOME = path.join(tmpDir, 'warren-home');
  try {
    const png1px = Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
      'hex',
    );
    assert.deepEqual(imageSize(png1px, 'png'), { width: 1, height: 1 });
    assert.equal(imageSize(Buffer.from('not-png'), 'png'), undefined);

    const p = defaultScreenshotPath('env/../../x', 'png');
    assert.ok(p.startsWith(artifactRoot()));
    assert.equal(guardScreenshotPath(p), path.resolve(p));

    const meta = await writeArtifact(p, png1px);
    assert.equal(meta.sha256, sha256Buffer(png1px));
    assert.equal((await artifactMeta(p, png1px)).bytes, png1px.length);

    // 软链接穿越到 WARREN_HOME / /etc 必须抛 PATH_DENIED
    const linkToHome = path.join(tmpDir, 'escape-home');
    await symlink(process.env.WARREN_HOME, linkToHome);
    assert.throws(
      () => guardScreenshotPath(path.join(linkToHome, 'evil.png')),
      (err: { code?: string }) => err.code === 'PATH_DENIED',
    );
    const linkToEtc = path.join(tmpDir, 'escape-etc');
    await symlink('/etc', linkToEtc);
    assert.throws(
      () => guardScreenshotPath(path.join(linkToEtc, 'passwd')),
      (err: { code?: string }) => err.code === 'PATH_DENIED',
    );

    // captureEvidence 产出完整目录并脱敏代理凭据
    const manager = {
      get: (id: string) => ({
        id,
        name: 'Ev Env',
        status: 'running',
        proxy: 'http://bob:[REDACTED]@127.0.0.1:8899',
        currentUrl: 'https://example.test',
        title: 'Example',
      }),
      controllerFor: () => ({
        info: async () => ({ url: 'https://example.test', title: 'Example' }),
        snapshot: async () => [{ ref: '@1', role: 'button', name: 'OK' }],
        screenshot: async (opts: { path: string }) => {
          await writeFile(opts.path, png1px);
          return { path: opts.path, bytes: png1px.length, sha256: sha256Buffer(png1px) };
        },
      }),
      consoleEntries: () => [{ level: 'info', text: 'hi' }],
      networkEntries: () => [{ url: 'https://example.test', status: 200 }],
      netHits: () => [],
      netRules: () => ({ rules: [], hits: 0, recording: false }),
    };
    const ev = await captureEvidence(manager as never, 'ev-1', { name: 'check' });
    const manifest = JSON.parse(await readFile(path.join(ev.dir, 'manifest.json'), 'utf8')) as {
      environment: { proxy?: string };
      counts: { snapshot: number };
    };
    assert.equal(manifest.counts.snapshot, 1);
    assert.ok(!String(manifest.environment.proxy).includes('bob:'));
  } finally {
    if (prevHome === undefined) delete process.env.WARREN_HOME;
    else process.env.WARREN_HOME = prevHome;
    await rm(tmpDir, { recursive: true, force: true });
  }
});
