import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { gitRefIsPinned, isNewerVersion, pickDarwinArm64Release, sha256For } from '../src/main/updates/compare.ts';
import { probePluginSource } from '../src/main/updates/probe.ts';

test('版本比较只认更新的 x.y.z', () => {
  assert.equal(isNewerVersion('0.3.3', 'v0.3.4'), true);
  assert.equal(isNewerVersion('0.3.4', '0.3.4'), false);
  assert.equal(isNewerVersion('0.4.0', '0.3.9'), false);
  assert.equal(isNewerVersion('0.3.4', 'not-a-version'), false);
});

test('只挑 darwin-arm64 zip，并读出对应校验值', () => {
  const sums = [
    'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa  Warren-0.3.4-arm64.dmg',
    'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb  Warren-darwin-arm64-0.3.4.zip',
  ].join('\n');
  const picked = pickDarwinArm64Release(
    {
      tag_name: 'v0.3.4',
      assets: [
        { name: 'Warren-0.3.4-arm64.dmg', browser_download_url: 'https://example.test/dmg' },
        { name: 'Warren-darwin-arm64-0.3.4.zip', browser_download_url: 'https://example.test/zip' },
      ],
    },
    sums,
  );
  assert.equal(picked?.version, '0.3.4');
  assert.equal(picked?.zipName, 'Warren-darwin-arm64-0.3.4.zip');
  assert.equal(picked?.sha256, 'b'.repeat(64));
  assert.equal(pickDarwinArm64Release({ tag_name: 'v0.3.4', prerelease: true, assets: [] }), undefined);
  assert.equal(sha256For(sums, 'missing.zip'), undefined);
});

test('git 来源只有钉死的 tag 或 commit 才比较', () => {
  assert.equal(gitRefIsPinned('git:https://example.test/warren.git'), false);
  assert.equal(gitRefIsPinned('git:https://example.test/warren.git#main'), false);
  assert.equal(gitRefIsPinned('git:https://example.test/warren.git#v0.3.4'), true);
  assert.equal(gitRefIsPinned('git:https://example.test/warren.git#abc1234'), true);
});

test('path 来源只在本地版本更高时报告更新', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'warren-plugin-update-'));
  await writeFile(path.join(dir, 'package.json'), JSON.stringify({ version: '0.3.2' }));
  const found = await probePluginSource(`path:${dir}`, '0.3.1', async () => {
    throw new Error('path 来源不该执行命令');
  });
  assert.deepEqual(found, { version: '0.3.2', resolved: dir });
  assert.equal(await probePluginSource(`path:${dir}`, '0.3.2', async () => ''), undefined);
});

test('npm 来源读取 registry 版本，git tag 来源读取远端 commit', async () => {
  const calls: string[][] = [];
  const run = async (_file: string, args: string[]) => {
    calls.push(args);
    if (args[0] === 'view') return JSON.stringify({ version: '1.2.0' });
    return '0123456789abcdef0123456789abcdef01234567\trefs/tags/v1.4.0';
  };
  assert.deepEqual(await probePluginSource('npm:warren-plugin-whistle', '1.1.0', run), {
    version: '1.2.0',
    resolved: 'warren-plugin-whistle@1.2.0',
  });
  assert.equal(await probePluginSource('git:https://example.test/plugin.git', '1.0.0', run), undefined);
  assert.deepEqual(await probePluginSource('git:https://example.test/plugin.git#v1.4.0', '1.3.0', run), {
    version: '1.4.0',
    resolved: '0123456789abcdef0123456789abcdef01234567',
  });
  assert.deepEqual(calls[0]?.slice(0, 2), ['view', '--json']);
  assert.equal(calls[1]?.[0], 'ls-remote');
});
