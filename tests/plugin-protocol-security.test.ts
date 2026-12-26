import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPluginProtocolHandler, isBlockedPluginAssetPath } from '../src/main/plugin-protocol.ts';

void test('CF-P2-20: warren-plugin:// 原始段拦遍历并双侧 normalize+lowercase 阻断后端源码泄露', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'w-pproto-'));
  try {
    mkdirSync(path.join(dir, 'dist'), { recursive: true });
    writeFileSync(path.join(dir, 'host.mjs'), 'CANARY_HOST');
    writeFileSync(path.join(dir, 'dist', 'server.js'), 'CANARY_SERVER');
    writeFileSync(path.join(dir, 'dist', 'ui.js'), 'export const ok = 1;');
    symlinkSync(path.join(dir, 'host.mjs'), path.join(dir, 'dist', 'alias.js'));

    assert.equal(isBlockedPluginAssetPath('HOST.MJS', { host: 'host.mjs' }), true);
    assert.equal(isBlockedPluginAssetPath('dist//server.js', { server: './dist/server.js' }), true);
    assert.equal(isBlockedPluginAssetPath('dist/./server.js', { server: 'dist/server.js' }), true);
    assert.equal(isBlockedPluginAssetPath('a/../dist/ui.js', { server: 'dist/server.js' }), true);
    assert.equal(isBlockedPluginAssetPath('node_modules/x/index.js', {}), true);
    assert.equal(isBlockedPluginAssetPath('.secret.js', {}), true);
    assert.equal(isBlockedPluginAssetPath('dist/ui.js', { server: 'dist/server.js' }), false);

    const handler = createPluginProtocolHandler(async (id) => {
      if (id === 'p1') return { enabled: true, dir, rev: 'r1', host: 'host.mjs', server: 'dist/server.js' };
      return undefined;
    });
    assert.equal((await handler(new Request('warren-plugin://p1/_v/r1/host.mjs'))).status, 403);
    assert.equal((await handler(new Request('warren-plugin://p1/_v/r1/HOST.MJS'))).status, 403);
    assert.equal((await handler(new Request('warren-plugin://p1/_v/r1/dist//server.js'))).status, 403);
    assert.equal((await handler(new Request('warren-plugin://p1/_v/r1/dist/alias.js'))).status, 403);
    const uiRes = await handler(new Request('warren-plugin://p1/_v/r1/dist/ui.js'));
    assert.equal(uiRes.status, 200);
    assert.equal(await uiRes.text(), 'export const ok = 1;');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
