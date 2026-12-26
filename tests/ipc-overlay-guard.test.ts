import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { closeDatabases } from '../src/main/db.ts';
import { registerIpcRoutes } from '../src/main/ipc-routes.ts';
import { Store } from '../src/main/store.ts';

void test('CF-P2-12: overlay:resolve 仅允许 OverlayHost webContents，硬拒主窗与 Popover 伪造调用', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'w-ipc-ov-'));
  const store = new Store(path.join(dir, 'core'));
  await store.load();
  try {
    const mainWc = { id: 10, isDestroyed: () => false, send: () => {} };
    const overlayWc = { id: 20, isDestroyed: () => false, send: () => {} };
    const popoverWc = { id: 30, isDestroyed: () => false, send: () => {} };
    const resolvedPayloads: unknown[] = [];
    const handlers = new Map<string, (event: { sender: unknown }, ...args: unknown[]) => unknown>();

    registerIpcRoutes({
      getWindow: () => ({ webContents: mainWc, isDestroyed: () => false }) as never,
      getOverlayHost: () =>
        ({
          webContents: overlayWc,
          resolve: (val: unknown) => resolvedPayloads.push(val),
          currentState: () => null,
        }) as never,
      getPopoverHost: () => ({ isOwnedWebContents: (wc: unknown) => wc === popoverWc }) as never,
      getTooltipHost: () => ({ hideAll: () => {}, webContents: undefined }) as never,
      getManager: () => ({}) as never,
      getPlugins: () => ({ hasUnofficialAppMounted: () => false, approvalGate: {} }) as never,
      store,
      homeDir: dir,
      coreDir: path.join(dir, 'core'),
      skillSourceDir: () => '',
      getWorkspaceSnapshot: () => ({}) as never,
      broadcastAppInvalidated: () => {},
      broadcastPluginChanged: () => {},
      runtime: {
        app: { isPackaged: false, getVersion: () => '0.3.5' } as never,
        dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) } as never,
        ipcMain: {
          handle: (ch: string, fn: (event: { sender: unknown }, ...args: unknown[]) => unknown) => handlers.set(ch, fn),
          on: () => {},
        } as never,
        nativeTheme: { themeSource: 'dark', shouldUseDarkColors: true } as never,
        shell: { openPath: async () => '', showItemInFolder: () => {} } as never,
      },
    });

    const resolveHandler = handlers.get('overlay:resolve');
    assert.ok(resolveHandler);
    assert.throws(() => resolveHandler({ sender: popoverWc }, true), /unauthorized overlay sender/);
    assert.throws(() => resolveHandler({ sender: mainWc }, true), /unauthorized overlay sender/);
    resolveHandler({ sender: overlayWc }, { ok: true });
    assert.deepEqual(resolvedPayloads, [{ ok: true }]);
  } finally {
    closeDatabases();
    rmSync(dir, { recursive: true, force: true });
  }
});
