/**
 * E2E 真实渲染层辅助器（加载 `.vite/build/preload.cjs` 与 `.vite/renderer/main_window/` 真实产物）。
 *
 * 仅提供最小必要 `ipcMain.handle` 桩与调用计数，供 `e2e-1` 验证：
 * - `app:invalidated` 真实跨进程送达并驱动渲染层重拉 `settings:get` / `browser:getZoom`；
 * - 地址栏聚焦态中文 IME 组合态 vs 非组合态真实触发 `browser:humanNavigate` IPC；
 * - `stageReplaced` / 设置页替换舞台时快捷键阻断。
 */
import path from 'node:path';
import { BrowserWindow, ipcMain, protocol } from 'electron';
import { registerAppProtocol, appShellUrl } from '../../src/main/app-protocol.ts';
import { DEFAULT_APP_SETTINGS } from '../../src/main/domain/settings-defaults.ts';
import { REPO_ROOT } from './e2e-harness.mjs';

/**
 * 创建挂载真实 `preload.cjs` 与真实 `warren-app://shell/index.html` 的主窗口与 IPC 探针。
 * @param {{ envId: string; envName: string; startUrl: string }} envSpec
 */
export async function createRealRendererProbe(envSpec) {
  const rendererDir = path.join(REPO_ROOT, '.vite', 'renderer', 'main_window');
  const preloadPath = path.join(REPO_ROOT, '.vite', 'build', 'preload.cjs');
  registerAppProtocol({ protocol, rootDir: rendererDir });

  /** @type {Record<string, number>} */
  const counts = {};
  /** @type {Array<{ envId: string; space: string; action: unknown }>} */
  const humanNavigateCalls = [];
  /** @type {string[]} */
  const tabCreateCalls = [];
  /** @type {string[]} */
  const registeredChannels = [];

  const nowIso = new Date().toISOString();
  const envItem = {
    id: envSpec.envId,
    name: envSpec.envName,
    storagePath: `/tmp/${envSpec.envId}`,
    startUrl: envSpec.startUrl,
    headed: true,
    order: 0,
    createdBy: 'human',
    createdAt: nowIso,
    updatedAt: nowIso,
    running: true,
    status: 'running',
    activeSpace: 'person',
    owner: 'none',
    tabs: [
      {
        id: 'tab-p1',
        ref: 't1',
        space: 'person',
        url: envSpec.startUrl,
        title: 'Dirty Form',
        loading: false,
        audible: false,
        muted: false,
        sleeping: false,
        canGoBack: false,
        canGoForward: false,
        createdAt: nowIso,
      },
    ],
    activeTabId: 'tab-p1',
    spaces: [
      {
        id: 'person',
        tabs: [
          {
            id: 'tab-p1',
            ref: 't1',
            space: 'person',
            url: envSpec.startUrl,
            title: 'Dirty Form',
            loading: false,
            audible: false,
            muted: false,
            sleeping: false,
            canGoBack: false,
            canGoForward: false,
            createdAt: nowIso,
          },
        ],
        activeTabId: 'tab-p1',
      },
      { id: 'agent', tabs: [], activeTabId: undefined },
    ],
    runtime: { phase: 'ready', runId: 'run-1', revision: 1, since: nowIso, retryable: false },
    control: { state: 'idle', writeOwner: 'none', canAgentRecover: true },
  };

  /**
   * @param {string} channel
   * @param {(ev: Electron.IpcMainInvokeEvent, ...args: any[]) => unknown} handler
   */
  const handle = (channel, handler) => {
    registeredChannels.push(channel);
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, (ev, ...args) => {
      counts[channel] = (counts[channel] ?? 0) + 1;
      return handler(ev, ...args);
    });
  };

  handle('env:list', () => [envItem]);
  handle('group:list', () => []);
  handle('env:selected', () => envSpec.envId);
  handle('workspace:snapshot', () => ({
    streamId: 'e2e1-stream',
    revision: 1,
    environments: [envItem],
    groups: [],
    selectedId: envSpec.envId,
    latestEventCursor: 0,
  }));
  handle('window:surfaceState', () => ({
    maximized: false,
    fullscreen: false,
    focused: true,
    platform: process.platform,
  }));
  handle('settings:get', () => ({ ...DEFAULT_APP_SETTINGS }));
  handle('settings:envOverrides', () => ({}));
  handle('plugin:list', () => []);
  handle('plugin:commands', () => []);
  handle('plugin:safeModeStatus', () => ({ active: false, consecutiveUnreadyBoots: 0 }));
  handle('app:getUpdateState', () => ({ status: 'idle', channel: 'stable' }));
  handle('browser:navState', () => ({
    url: envSpec.startUrl,
    title: 'Dirty Form',
    loading: false,
    canGoBack: false,
    canGoForward: false,
    securityState: 'neutral',
  }));
  handle('browser:humanNavigate', (_ev, id, space, action) => {
    humanNavigateCalls.push({ envId: String(id), space: String(space), action });
    return { ok: true };
  });
  handle('browser:getZoom', () => ({ factor: 1 }));
  handle('browser:getViewportPreset', () => ({ preset: null }));
  handle('browser:downloads', () => []);
  handle('browser:getDevToolsState', () => ({ open: false, dock: 'right', size: 360 }));
  handle('history:suggest', () => []);
  handle('tab:create', (_ev, _id, _space, url) => {
    tabCreateCalls.push(String(url ?? ''));
    return { ok: true };
  });
  handle('events:list', () => []);
  handle('events:page', () => ({ items: [], total: 0, hasMore: false }));
  handle('telemetry:stats', () => ({ rowCount: 0, totalBytes: 0, truncatedCount: 0, health: 'healthy' }));
  handle('browser:console', () => []);
  handle('browser:network', () => []);
  handle('telemetry:consolePage', () => ({ items: [], hasMore: false, nextCursor: null }));
  handle('telemetry:networkPage', () => ({ items: [], hasMore: false, nextCursor: null }));
  handle('browser:cookies', () => []);
  handle('net:rules', () => []);
  handle('net:hits', () => []);
  handle('ui:syncLayout', () => undefined);
  handle('layout:update', () => undefined);
  handle('layout:viewport', () => undefined);
  handle('layout:viewVisible', () => undefined);
  handle('shield:setDockAnchor', () => undefined);
  handle('view:setBounds', () => undefined);
  handle('view:setVisible', () => undefined);
  handle('system:memorySnapshot', () => null);
  handle('tooltip:hide', () => undefined);
  handle('popover:close', () => undefined);
  handle('app:listOfficialPlugins', () => []);
  handle('plugin:officialCatalog', () => []);

  const win = new BrowserWindow({
    show: false,
    width: 1280,
    height: 820,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });

  await win.loadURL(appShellUrl());

  return {
    win,
    counts,
    humanNavigateCalls,
    tabCreateCalls,
    dispose() {
      for (const ch of registeredChannels) {
        ipcMain.removeHandler(ch);
      }
      if (!win.isDestroyed()) win.destroy();
    },
  };
}
