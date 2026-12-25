import {
  app,
  BrowserWindow,
  crashReporter,
  Menu,
  nativeImage,
  nativeTheme,
  Notification,
  powerSaveBlocker,
  protocol,
  safeStorage,
  session,
  Tray,
  webContents,
} from 'electron';
import { mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { refreshSkills } from './agent-integration';
import { APP_PROTOCOL_SCHEME, appShellUrl, registerAppProtocol } from './app-protocol.ts';
import { BROWSER_MENU_SHORTCUTS, browserShortcut } from './browser-shortcuts';
import { closeDatabases } from './db';
import { captureStartupEnvSnapshot } from './domain/effective-settings.ts';
import { makeEvent } from './domain/environment';
import { EnvironmentManager, type WorkspaceChangeHint } from './environments';
import { resolveProxyCredentialFromUrls } from './env/session-net-fetch-core.ts';
import { WorkspaceStream } from './env/workspace-stream.ts';
import { isOpenableExternalUrl } from './external-url';
import { registerIpcRoutes } from './ipc-routes.ts';
import { createMainLogger } from './logger.ts';
import { MemoryMonitor } from './memory-monitor.ts';
import { warrenPaths } from './paths.ts';
import { registerPluginProtocol } from './plugin-protocol.ts';
import { PluginApprovalGate } from './plugins/approval-gate.ts';
import { recoverDeadWhistleProxies, WHISTLE_PLUGIN_ID } from './plugins/dead-proxy-recovery.ts';
import { PluginHost } from './plugins/host';
import { createSafeStorageCipher } from './plugins/secret-cipher.ts';
import {
  clearSafeModeFlag,
  createBootStabilityTimer,
  evaluateStartupSafety,
  markBootStable,
  writeSafeModeFlag,
} from './startup-safety.ts';
import {
  createShortcutDeduper,
  PluginShortcutRegistry,
  type PluginShortcutMatchPayload,
} from './plugins/shortcut-registry.ts';
import { RpcServer } from './rpc';
import { Store } from './store';
import { findAppBundlePath } from './updates/app-install-mac.ts';
import { AppUpdate } from './updates/app-update.ts';
import { reconcilePendingUpdateOnBoot } from './updates/boot-receipt.ts';
import { isPreviewReleaseName, UPDATE_INTERVALS_MS, type ReleaseChannel } from './updates/compare.ts';
import { WindowLayerManager } from './ui/layer-manager.ts';
import { OverlayHost } from './ui/overlay-host.ts';
import { PopoverHost } from './ui/popover-host.ts';
import { TooltipHost } from './ui/tooltip-host.ts';
import { DEFAULT_SKIN_ID, resolveSkinPalette } from '../shared/skin.ts';
import type { AppInvalidationEvent, AppSettings, SafeModeStatus, WorkspaceDelta } from '../shared/types.ts';

declare const MAIN_WINDOW_VITE_DEV_SERVER_URL: string | undefined;
declare const MAIN_WINDOW_VITE_NAME: string;

// 必须在 app.setPath('userData') 之前设置应用名，避免 macOS 菜单栏显示 Electron
app.setName('Warren');

const paths = warrenPaths();
for (const dir of [paths.app, paths.core, paths.logs, paths.crashDumps]) {
  mkdirSync(dir, { recursive: true });
}
app.setPath('userData', paths.app);
app.setPath('sessionData', paths.app);
app.setPath('logs', paths.logs);
app.setPath('crashDumps', paths.crashDumps);

const logger = createMainLogger(paths.logs);
try {
  crashReporter.start({ uploadToServer: false });
} catch (error) {
  logger.warn('crash-reporter', '启动本地崩溃转储失败', error);
}

process.on('uncaughtException', (error) => {
  logger.error('process', 'uncaughtException', error);
  console.error('[main] uncaughtException:', error);
});
process.on('unhandledRejection', (reason) => {
  logger.error('process', 'unhandledRejection', reason);
  console.error('[main] unhandledRejection:', reason);
});
app.on('render-process-gone', (_event, wc, details) => {
  logger.error('renderer', `render-process-gone (reason=${details.reason}, exitCode=${details.exitCode})`, {
    url: wc.isDestroyed() ? '' : wc.getURL(),
  });
});
app.on('child-process-gone', (_event, details) => {
  if (details.reason === 'clean-exit') return;
  logger.error('child-process', `child-process-gone (type=${details.type}, reason=${details.reason})`, details);
});

// 单实例互斥锁（按 userData 目录隔离，隔离 WARREN_HOME 的冒烟/测试实例互不冲突）
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    showMainWindow();
  });
}

const coreDir = paths.core;

function skillSourceDir(): string {
  return app.isPackaged ? path.join(process.resourcesPath, 'skills') : path.join(__dirname, '../../skills');
}

function assetPath(...segments: string[]): string {
  const base = app.isPackaged ? path.join(process.resourcesPath, 'assets') : path.join(__dirname, '../../assets');
  return path.join(base, ...segments);
}

// 必须在 app ready 之前注册特权协议，否则跨源模块脚本会被 CORS/CSP 直接拦截
protocol.registerSchemesAsPrivileged([
  {
    scheme: APP_PROTOCOL_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
    },
  },
  {
    scheme: 'warren-plugin',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
    },
  },
  {
    scheme: 'warren',
    privileges: { standard: true, secure: true },
  },
]);

const store = new Store(coreDir);

let manager: EnvironmentManager;
let workspaceStream: WorkspaceStream | undefined;
let plugins: PluginHost;
let rpc: RpcServer;
let window: BrowserWindow | undefined;
let layers: WindowLayerManager | undefined;
let overlayHost: OverlayHost | undefined;
let popoverHost: PopoverHost | undefined;
let tooltipHost: TooltipHost | undefined;
let memoryMonitor: MemoryMonitor | undefined;
let appUpdate: AppUpdate | undefined;
let updateTimer: ReturnType<typeof setTimeout> | undefined;
let tray: Tray | undefined;
let quitting = false;
let suspensionBlocker: number | undefined;
let restoreOverlayFocusToPage = false;
let bootStabilityTimer: { cancel: () => void } | undefined;
let safeModeStatus: SafeModeStatus = { active: false, consecutiveUnreadyBoots: 0 };

async function relaunchWithSafeMode(enable: boolean): Promise<{ ok: boolean }> {
  bootStabilityTimer?.cancel();
  bootStabilityTimer = undefined;
  if (enable) {
    writeSafeModeFlag(paths.home, true, 'manual-restart');
  } else {
    clearSafeModeFlag(paths.home);
    markBootStable(paths.home);
  }
  const nextArgs = process.argv.slice(1).filter((arg) => arg !== '--safe-mode');
  if (enable) nextArgs.push('--safe-mode');
  quitting = true;
  await plugins?.dispose().catch(() => undefined);
  await rpc?.close().catch(() => undefined);
  app.releaseSingleInstanceLock();
  app.relaunch({ args: nextArgs });
  app.exit(0);
  return { ok: true };
}

async function prepareForUpdateRelaunch(): Promise<void> {
  if (cleaningUp || cleanedUp) return;
  cleaningUp = true;
  bootStabilityTimer?.cancel();
  bootStabilityTimer = undefined;
  try {
    await gracefulShutdown();
  } finally {
    cleanedUp = true;
    app.releaseSingleInstanceLock();
    const exitTimer = setTimeout(() => {
      app.exit(0);
    }, 80);
    exitTimer.unref();
  }
}

function safeSend(wc: Electron.WebContents | undefined, channel: string, payload?: unknown): void {
  if (!wc || wc.isDestroyed()) return;
  if (payload === undefined) wc.send(channel);
  else wc.send(channel, payload);
}

function broadcast(channel: string, payload?: unknown): void {
  if (window && !window.isDestroyed()) {
    safeSend(window.webContents, channel, payload);
  }
  const overlayWc = overlayHost?.webContents;
  if (overlayWc && !overlayWc.isDestroyed()) {
    safeSend(overlayWc, channel, payload);
  }
  const tooltipWc = tooltipHost?.webContents;
  if (tooltipWc && !tooltipWc.isDestroyed()) {
    safeSend(tooltipWc, channel, payload);
  }
  if (payload === undefined) {
    popoverHost?.broadcast(channel);
  } else {
    popoverHost?.broadcast(channel, payload);
  }
}

/** 按当前设置重新调度应用与插件自动更新定时器（待 coordinator 在 registerIpcRoutes 接入 rescheduleUpdateTimer）。 */
function rescheduleUpdateTimer(): void {
  if (updateTimer) {
    clearTimeout(updateTimer);
    updateTimer = undefined;
  }
  const interval = UPDATE_INTERVALS_MS[store.appSettings().updateInterval ?? '24h'];
  if (!app.isPackaged || interval <= 0) return;
  updateTimer = setTimeout(() => {
    updateTimer = undefined;
    void appUpdate?.check().catch((err) => {
      logger.warn('update', '自动检查应用更新失败', err);
    });
    void plugins?.checkUpdates().catch((err) => {
      logger.warn('update', '自动检查插件更新失败', err);
    });
    rescheduleUpdateTimer();
  }, interval);
  updateTimer.unref();
}

const lastDownloads = new Map<string, string>();

/** 独立派发下载进度增量（走 `download:delta`，绝不触发 `workspace:delta` 或 `app:invalidated`）。 */
function emitDownloadDeltas(): void {
  if (!manager || !workspaceStream) return;
  const current = manager.downloads();
  const activeIds = new Set<string>();
  for (const item of current) {
    activeIds.add(item.downloadId);
    const json = JSON.stringify(item);
    if (lastDownloads.get(item.downloadId) !== json) {
      lastDownloads.set(item.downloadId, json);
      workspaceStream.emitDownloadDelta(item);
    }
  }
  for (const id of lastDownloads.keys()) {
    if (!activeIds.has(id)) lastDownloads.delete(id);
  }
}

const START_HIDDEN = process.env.WARREN_BACKGROUND === '1' || process.argv.includes('--background');

/** 将主进程状态变更交由 `WorkspaceStream` 50ms 窗口净变化合批。 */
const markWorkspaceDirty = (reason?: string): void => {
  workspaceStream?.markAllDirty(reason);
};
const broadcastAppInvalidated = (event: AppInvalidationEvent): void => broadcast('app:invalidated', event);
const broadcastWorkspaceDelta = (delta: WorkspaceDelta): void => {
  if (window && !window.isDestroyed()) safeSend(window.webContents, 'workspace:delta', delta);
};
const applyWorkspaceChangeHint = (hint: WorkspaceChangeHint): void => {
  if (!workspaceStream) return;
  switch (hint.kind) {
    case 'env':
      workspaceStream.markEnvChanged(hint.envId, hint.reason);
      break;
    case 'envRemoved':
      workspaceStream.markEnvRemoved(hint.envId, hint.reason);
      break;
    case 'group':
      workspaceStream.markGroupChanged(hint.groupId, hint.reason);
      break;
    case 'groupRemoved':
      workspaceStream.markGroupRemoved(hint.groupId, hint.reason);
      break;
    case 'selection':
      workspaceStream.markSelectionChanged(hint.reason);
      break;
    case 'domainPrefs':
      broadcastAppInvalidated({ scope: 'domainPrefs', ...(hint.envId ? { envId: hint.envId } : {}) });
      break;
    case 'all':
      workspaceStream.markAllDirty(hint.reason);
      break;
  }
};
const broadcastPluginChanged = (reason?: string): void => broadcast('plugin:changed', reason ? { reason } : {});

/** 代理认证挑战从对应环境的代理 URL 凭据段解析；未配置凭据则拒绝，禁止静默放行裸奔。 */
function resolveProxyCredential(host: string, port?: number): { username: string; password: string } | null {
  return resolveProxyCredentialFromUrls(
    store.list().map((env) => env.proxy),
    host,
    port,
  );
}

function resolveNativeScheme(theme: AppSettings['theme']): 'dark' | 'light' {
  if (theme === 'light') return 'light';
  if (theme === 'dark') return 'dark';
  return nativeTheme.shouldUseDarkColors ? 'dark' : 'light';
}

function resolveMainFrameBackground(settings: AppSettings): string {
  const scheme = resolveNativeScheme(settings.theme);
  return resolveSkinPalette(settings.skin ?? DEFAULT_SKIN_ID, scheme, settings.skinOverrides).frame;
}

/** 仅创建主窗对象与原生事件监听，暂不加载渲染层；待 IPC 路由就绪后再调用 `loadMainWindow`。 */
function createMainWindow(initialSettings: AppSettings): BrowserWindow {
  const startBackground = START_HIDDEN;
  const startInactive = startBackground || process.env.WARREN_START_INACTIVE === '1';
  const win = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1024,
    minHeight: 640,
    show: !startInactive,
    backgroundColor: resolveMainFrameBackground(initialSettings),
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 14, y: 12 },
    icon: assetPath('icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });

  if (startInactive) {
    win.once('ready-to-show', () => {
      if (win.isDestroyed()) return;
      if (startBackground) manager?.hideWindow();
      else win.showInactive();
    });
  }

  win.webContents.on('before-input-event', (event, input) => {
    if (handlePluginShortcutInput(event, input)) return;
    const shortcut = browserShortcut(input);
    if (!shortcut) return;
    event.preventDefault();
    win.webContents.send('browser:shortcut', shortcut);
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isOpenableExternalUrl(url)) void import('electron').then(({ shell }) => shell.openExternal(url));
    return { action: 'deny' };
  });

  win.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame) return;
    logger.error('renderer', `主窗口加载失败 (${errorCode} ${errorDescription})`, { validatedURL });
    console.error('[main] renderer did-fail-load:', errorCode, errorDescription, validatedURL);
  });

  win.on('close', (event) => {
    if (quitting) return;
    event.preventDefault();
    popoverHost?.close(undefined, 'host');
    tooltipHost?.hide();
    void tooltipHost?.setTargetUrl('', null);
    manager?.hideWindow();
  });

  win.on('resize', () => {
    overlayHost?.syncBounds();
  });

  return win;
}

function loadMainWindow(win: BrowserWindow): void {
  if (MAIN_WINDOW_VITE_DEV_SERVER_URL) {
    void win.loadURL(MAIN_WINDOW_VITE_DEV_SERVER_URL);
  } else {
    void win.loadURL(appShellUrl());
  }
}

const pluginShortcutRegistry = new PluginShortcutRegistry();
const shouldEmitPluginShortcut = createShortcutDeduper(80);

function emitPluginShortcut(match: PluginShortcutMatchPayload): void {
  if (!shouldEmitPluginShortcut(match)) return;
  window?.webContents.send('plugin:shortcut', match);
}

function handlePluginShortcutInput(event: Electron.Event, input: Electron.Input): boolean {
  if (input.isAutoRepeat) return false;
  const match = pluginShortcutRegistry.matchInput(input);
  if (!match) return false;
  event.preventDefault();
  emitPluginShortcut(match);
  return true;
}

function syncPluginShortcuts(): void {
  if (!plugins) return;
  void plugins
    .list()
    .then((items) => {
      const updated = pluginShortcutRegistry.update(
        items.map((item) => ({
          id: item.id,
          enabled: item.enabled,
          surfaces: item.contributes.surfaces,
        })),
      );
      if (updated.warnings.length > 0) {
        logger.warn('plugin-shortcuts', updated.warnings.join('；'));
      }
      if (updated.changed) {
        installMenu();
      }
    })
    .catch((err) => {
      logger.warn('plugin-shortcuts', '同步插件快捷键失败', err);
    });
}

function installMenu(): void {
  const pluginBindings = pluginShortcutRegistry.bindings();
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        label: app.name,
        submenu: [
          { role: 'about', label: `关于 ${app.name}` },
          { type: 'separator' },
          { role: 'services', label: '服务' },
          { type: 'separator' },
          { role: 'hide', label: `隐藏 ${app.name}` },
          { role: 'hideOthers', label: '隐藏其他' },
          { role: 'unhide', label: '全部显示' },
          { type: 'separator' },
          { role: 'quit', label: `退出 ${app.name}` },
        ],
      },
      {
        label: '编辑',
        submenu: [
          { role: 'undo' },
          { role: 'redo' },
          { type: 'separator' },
          { role: 'cut' },
          { role: 'copy' },
          { role: 'paste' },
          { role: 'selectAll' },
        ],
      },
      {
        label: '浏览器',
        submenu: [
          ...BROWSER_MENU_SHORTCUTS.map(({ shortcut, accelerator, label }) => ({
            label,
            accelerator,
            click: () => window?.webContents.send('browser:shortcut', shortcut),
          })),
          ...(pluginBindings.length > 0
            ? [
                { type: 'separator' as const },
                ...pluginBindings.map((binding) => ({
                  label: binding.title,
                  accelerator: binding.accelerator,
                  click: () =>
                    emitPluginShortcut({
                      pluginId: binding.pluginId,
                      surfaceId: binding.surfaceId,
                      kind: binding.kind,
                      ...(binding.command ? { command: binding.command } : {}),
                    }),
                })),
              ]
            : []),
        ],
      },
      { label: '显示', submenu: [{ role: 'togglefullscreen' }] },
      { label: '窗口', submenu: [{ role: 'minimize' }, { role: 'zoom' }, { type: 'separator' }, { role: 'front' }] },
    ]),
  );
}

function showMainWindow(): void {
  if (!window || window.isDestroyed()) return;
  if (manager) {
    manager.showWindow(true);
    return;
  }
  if (process.platform === 'darwin') app.dock?.show();
  window.show();
  window.focus();
}

function syncPowerSaveBlocker(): void {
  const active = Boolean(manager?.hasRunningEnvironments() || manager?.hasActiveAgentLease());
  if (active && suspensionBlocker === undefined) {
    suspensionBlocker = powerSaveBlocker.start('prevent-app-suspension');
  } else if (!active && suspensionBlocker !== undefined) {
    powerSaveBlocker.stop(suspensionBlocker);
    suspensionBlocker = undefined;
  }
}

function installTray(): void {
  if (tray) return;
  const icon = nativeImage.createFromPath(assetPath('tray-icon.png'));
  if (process.platform === 'darwin') icon.setTemplateImage(true);
  tray = new Tray(icon);
  tray.setToolTip('Warren');
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: '显示 Warren', click: showMainWindow },
      { type: 'separator' },
      {
        label: '退出 Warren',
        click: () => {
          quitting = true;
          app.quit();
        },
      },
    ]),
  );
  tray.on('click', showMainWindow);
}

app.whenReady().then(async () => {
  if (process.platform === 'darwin' && !app.isPackaged) {
    app.dock?.setIcon(assetPath('icon.png'));
  }

  app.on('login', (event, _webContents, _details, authInfo, callback) => {
    if (!authInfo.isProxy) return;
    const resolved = resolveProxyCredential(authInfo.host, authInfo.port);
    if (!resolved) return;
    event.preventDefault();
    callback(resolved.username, resolved.password);
  });

  session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
    callback(permission === 'clipboard-read' || permission === 'clipboard-sanitized-write');
  });

  await store.load();

  const safetyEval = evaluateStartupSafety({
    homeDir: paths.home,
    argv: process.argv,
    env: process.env,
    recordAttempt: true,
  });
  safeModeStatus = {
    active: safetyEval.active,
    ...(safetyEval.reason ? { reason: safetyEval.reason } : {}),
    consecutiveUnreadyBoots: safetyEval.consecutiveUnreadyBoots,
    ...(safetyEval.detail ? { detail: safetyEval.detail } : {}),
  };
  if (safeModeStatus.active) {
    logger.warn('startup-safety', safeModeStatus.detail ?? '安全模式已启用');
    store.record(makeEvent('core.safe_mode', safeModeStatus.detail ?? 'safe mode active', 'system'));
  }

  registerAppProtocol({
    protocol,
    rootDir: path.join(__dirname, `../renderer/${MAIN_WINDOW_VITE_NAME}`),
  });

  const pluginProtocol = registerPluginProtocol({
    protocol,
    getPlugins: () => plugins,
  });

  const startupEnv = captureStartupEnvSnapshot(process.env);
  const initialSettings = store.appSettings();
  // 同步 Electron nativeTheme，确保 macOS 原生右键菜单、对话框与窗口外观始终跟随应用明暗模式
  nativeTheme.themeSource = initialSettings.theme ?? 'dark';
  window = createMainWindow(initialSettings);
  layers = new WindowLayerManager(window, initialSettings.pageBorderRadius === false ? 0 : 8);
  const surfaceLoadUrl = (surface: 'overlay' | 'popover' | 'tooltip') => {
    if (MAIN_WINDOW_VITE_DEV_SERVER_URL) {
      const devUrl = new URL(MAIN_WINDOW_VITE_DEV_SERVER_URL);
      devUrl.searchParams.set('surface', surface);
      return { devUrl: devUrl.toString() };
    }
    return { devUrl: appShellUrl(surface) };
  };
  overlayHost = new OverlayHost({
    window,
    layers,
    preloadPath: path.join(__dirname, 'preload.cjs'),
    loadUrl: surfaceLoadUrl,
    onBeforeOpen: () => {
      const focusedWc = webContents.getFocusedWebContents();
      const layout = manager?.layout();
      restoreOverlayFocusToPage = Boolean(
        layout?.viewVisible &&
        focusedWc &&
        !focusedWc.isDestroyed() &&
        focusedWc !== window?.webContents &&
        focusedWc !== overlayHost?.webContents &&
        !popoverHost?.isOwnedWebContents(focusedWc) &&
        focusedWc !== tooltipHost?.webContents,
      );
    },
    onResolved: () => {
      const shouldFocusPage = restoreOverlayFocusToPage;
      restoreOverlayFocusToPage = false;
      if (!window || window.isDestroyed()) return;
      if (shouldFocusPage && layers?.viewVisible()) {
        manager?.focusDisplayedPage();
      } else if (!window.webContents.isDestroyed()) {
        window.webContents.focus();
      }
    },
    onClosed: () => {
      plugins?.approvalGate.notifyOverlayClosed();
    },
  });
  popoverHost = new PopoverHost({
    mainWindow: window,
    preloadPath: path.join(__dirname, 'preload.cjs'),
    loadUrl: surfaceLoadUrl,
    onAction: (event) => {
      if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) {
        window.webContents.send('popover:action', event);
      }
    },
    onDismissed: (payload) => {
      if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) {
        window.webContents.send('popover:dismissed', payload);
      }
    },
    onBeforeReload: (webContentsId) => {
      plugins?.revokeCapabilityTokensForWebContents(webContentsId);
    },
  });
  tooltipHost = new TooltipHost({
    mainWindow: window,
    preloadPath: path.join(__dirname, 'preload.cjs'),
    loadUrl: surfaceLoadUrl,
  });

  installTray();
  installMenu();
  manager = new EnvironmentManager(
    store,
    window,
    () => {
      markWorkspaceDirty();
      syncPowerSaveBlocker();
    },
    {
      layers,
      startupEnv,
      onWorkspaceChange: (hint) => {
        applyWorkspaceChangeHint(hint);
        syncPowerSaveBlocker();
      },
      onDomainPrefsChanged: (envId) => {
        broadcastAppInvalidated({ scope: 'domainPrefs', envId });
      },
      onPagePrefsChanged: (envId) => {
        broadcastAppInvalidated({ scope: 'pagePrefs', ...(envId ? { envId } : {}) });
      },
      onTargetUrl: (payload) => {
        if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) {
          window.webContents.send('browser:targetUrl', payload);
        }
        const layout = manager?.layout();
        const viewport = layout?.viewVisible ? (manager?.pageBounds() ?? layout.viewport) : null;
        void tooltipHost?.setTargetUrl(payload.url, viewport);
      },
      onFindResult: (result) => {
        if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) {
          window.webContents.send('browser:findResult', result);
        }
        popoverHost?.broadcast('browser:findResult', result);
      },
      onSurfaceStateChange: (state) => {
        broadcast('window:surfaceStateChanged', state);
      },
      onDownloadsChanged: () => {
        emitDownloadDeltas();
      },
      onPluginShortcutInput: (event, input) => handlePluginShortcutInput(event, input),
      onBusEvent: (event) => plugins?.dispatchEvent(event),
    },
  );
  manager.attachSurfaceWindow(window, { startHidden: START_HIDDEN });
  workspaceStream = new WorkspaceStream({
    source: {
      listEnvironments: () => manager.list(),
      listGroups: () => manager.listGroups(),
      getSelectedId: () => manager.selectedId() ?? null,
      getLatestEventCursor: () => store.latestEventCursor(),
    },
    emitDelta: (delta) => broadcastWorkspaceDelta(delta),
    emitDownloadDelta: (payload) => broadcast('download:delta', payload),
  });
  store.setEventListener((cursor) => {
    workspaceStream?.notifyEventRecorded(cursor, 'event');
  });
  manager.applySettings(initialSettings, { respectEnvOverrides: true, force: true });
  manager.setShieldTheme(resolveNativeScheme(initialSettings.theme));
  nativeTheme.on('updated', () => {
    const currentSettings = store.appSettings();
    if (currentSettings.theme === 'system') {
      const scheme = resolveNativeScheme('system');
      manager?.setShieldTheme(scheme);
      if (window && !window.isDestroyed()) {
        window.setBackgroundColor(resolveMainFrameBackground(currentSettings));
      }
    }
  });

  // 隔离数据目录（如测试/QA 显式覆写 WARREN_HOME）禁止自动覆写用户全局 home 下的 Agent Skill，避免冲掉正式插件索引
  const isIsolatedCoreDir = path.resolve(coreDir) !== path.join(os.homedir(), '.warren');
  let skillSyncTimer: ReturnType<typeof setTimeout> | undefined;
  const scheduleSkillSync = (): void => {
    if (isIsolatedCoreDir) return;
    if (skillSyncTimer) clearTimeout(skillSyncTimer);
    skillSyncTimer = setTimeout(() => {
      skillSyncTimer = undefined;
      void plugins
        .skillEntries()
        .then((entries) => refreshSkills(os.homedir(), skillSourceDir(), entries))
        .catch((err: unknown) => {
          console.warn('[main] scheduleSkillSync failed:', err);
        });
    }, 300);
    skillSyncTimer.unref();
  };

  const approvalGate = new PluginApprovalGate({
    isHeadless: () => START_HIDDEN || !window || window.isDestroyed(),
    isWindowVisible: () => Boolean(window && !window.isDestroyed() && window.isVisible() && !window.isMinimized()),
    waitWindowVisible: (timeoutMs, signal) =>
      new Promise<boolean>((resolve) => {
        if (!window || window.isDestroyed()) return resolve(false);
        if (window.isVisible() && !window.isMinimized()) return resolve(true);
        let settled = false;
        const done = (ok: boolean) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          window?.off('show', onVisible);
          window?.off('restore', onVisible);
          resolve(ok);
        };
        const onVisible = () => {
          if (window && !window.isDestroyed() && window.isVisible() && !window.isMinimized()) done(true);
        };
        const onAbort = () => done(false);
        const timer = setTimeout(() => done(false), timeoutMs);
        timer.unref();
        signal?.addEventListener('abort', onAbort, { once: true });
        window.on('show', onVisible);
        window.on('restore', onVisible);
      }),
    notifyHiddenWindow: (title, body) => {
      try {
        if (Notification.isSupported()) {
          new Notification({ title, body }).show();
        }
      } catch (err) {
        console.warn('[main] system notification unavailable:', err);
      }
      if (process.platform === 'darwin') {
        app.dock?.bounce('informational');
      }
    },
    isOverlayOpen: () => Boolean(overlayHost?.isOpen),
    openApprovalOverlay: (request) => overlayHost?.open<boolean>(request) ?? Promise.resolve(null),
    cancelApprovalOverlay: (nonce) => {
      overlayHost?.cancelApproval(nonce);
    },
  });

  plugins = new PluginHost({
    root: path.join(coreDir, 'plugins'),
    manager,
    store,
    db: store.database,
    appVersion: app.getVersion(),
    safeMode: safeModeStatus.active,
    approvalGate,
    onSignal: (pluginId, channel, payload) => {
      window?.webContents.send('plugin:signal', { pluginId, channel, payload });
      popoverHost?.broadcast('plugin:signal', { pluginId, channel, payload });
    },
    onChange: () => {
      pluginProtocol.invalidate();
      broadcastPluginChanged();
      scheduleSkillSync();
      syncPluginShortcuts();
    },
  });
  // app.whenReady() 后注入 safeStorage 并执行一次性存量明文秘密迁移（H4）
  try {
    plugins.setSecretCipher(createSafeStorageCipher(safeStorage));
  } catch (error) {
    logger.warn('secret-cipher', '初始化 safeStorage 加密迁移失败', error);
  }
  // 第一阶段轻加载（仅读注册表并标记 starting），不阻塞主窗加载与 IPC 注册
  await plugins.loadState();
  pluginProtocol.invalidate();
  syncPluginShortcuts();

  memoryMonitor = new MemoryMonitor({
    getWindow: () => window,
    getOverlayHost: () => overlayHost,
    getPopoverHost: () => popoverHost,
    getTooltipHost: () => tooltipHost,
    getManager: () => manager,
    getPlugins: () => plugins,
    store,
  });
  memoryMonitor.configure({ softLimitMb: initialSettings.memorySoftLimitMb });
  memoryMonitor.start();

  const appVersion = app.getVersion();
  const releaseChannel: ReleaseChannel =
    process.env.WARREN_RELEASE_CHANNEL === 'preview' || isPreviewReleaseName(appVersion) ? 'preview' : 'stable';

  const bootUpdateResult = await reconcilePendingUpdateOnBoot({
    homeDir: paths.home,
    currentVersion: appVersion,
    ...(app.isPackaged ? { currentAppBundlePath: findAppBundlePath(process.execPath) } : {}),
  });
  if (bootUpdateResult.cleanupError) {
    logger.warn('update', '清理上一版本备份目录失败', bootUpdateResult.cleanupError);
  }

  // IPC 路由必须在主窗口 loadURL/loadFile 之前注册，结构性消除冷启动 No handler registered 竞态
  registerIpcRoutes({
    getWindow: () => window,
    getOverlayHost: () => overlayHost,
    getPopoverHost: () => popoverHost,
    getTooltipHost: () => tooltipHost,
    getManager: () => manager,
    getPlugins: () => plugins,
    getMemoryMonitor: () => memoryMonitor,
    getAppUpdate: () => appUpdate,
    store,
    startupEnv,
    homeDir: paths.home,
    coreDir,
    skillSourceDir,
    getWorkspaceSnapshot: () => workspaceStream!.snapshot(),
    broadcastAppInvalidated,
    broadcastPluginChanged,
    rescheduleUpdateTimer,
    getReleaseChannel: () => releaseChannel,
    prepareForUpdateRelaunch,
    getSafeModeStatus: () => safeModeStatus,
    relaunchSafeMode: () => relaunchWithSafeMode(true),
    exitSafeModeAndRelaunch: () => relaunchWithSafeMode(false),
  });
  syncPowerSaveBlocker();

  window.webContents.once('did-finish-load', () => {
    bootStabilityTimer?.cancel();
    bootStabilityTimer = createBootStabilityTimer({ homeDir: paths.home });
  });

  loadMainWindow(window);

  // Overlay / Popover 改为首次触发按需懒创建，避免冷启动常驻 3 个空闲渲染进程占用 ~450MB 内存，
  // 且打开后在空闲 3 分钟由 MemoryMonitor 自动回收。

  rpc = new RpcServer(manager, store, {
    plugins,
    memoryMonitor,
    skillSourceDir: skillSourceDir(),
    homeDir: os.homedir(),
    appVersion,
  });
  await rpc.listen();

  store.record(makeEvent('core.ready', `core ready on pid ${process.pid}`));
  scheduleSkillSync();

  appUpdate = new AppUpdate({
    currentVersion: appVersion,
    updatesDir: path.join(paths.home, 'updates'),
    channel: releaseChannel,
    isPackaged: app.isPackaged,
    expectedTeamId: process.env.WARREN_EXPECTED_TEAM_ID || process.env.APPLE_TEAM_ID,
  });
  rescheduleUpdateTimer();
  if (app.isPackaged && (store.appSettings().updateInterval ?? '24h') !== 'off') {
    void appUpdate.check().catch((err) => {
      logger.warn('update', '启动检查应用更新失败', err);
    });
    void plugins.checkUpdates().catch((err) => {
      logger.warn('update', '启动检查插件更新失败', err);
    });
  }

  // 第二阶段：后台有界并发激活已启用插件，期间任何 plugin:rpc / run 均通过 waitReady 透明衔接
  const hasWhistleManaged = store
    .listConfigs()
    .some((env) => env.proxyOwnerPlugin === WHISTLE_PLUGIN_ID || env.caOwnerPlugin === WHISTLE_PLUGIN_ID);
  const pluginBootTask = plugins
    .activateEnabled({ notify: true })
    .then(async () => {
      pluginProtocol.invalidate();
      scheduleSkillSync();
      const recovered = await recoverDeadWhistleProxies({
        safeMode: safeModeStatus.active,
        listEnvironments: () => store.listConfigs(),
        getPluginState: async () => {
          const items = await plugins.list();
          const whistle = items.find((item) => item.id === WHISTLE_PLUGIN_ID);
          return {
            installed: Boolean(whistle),
            enabled: Boolean(whistle?.enabled),
            status: whistle?.status ?? 'disabled',
          };
        },
        revertManagedConfigs: (pluginId, envIds) => manager.revertPluginManagedConfigs(pluginId, envIds),
        recordRecovered: (envIds, reason) => {
          store.record(
            makeEvent(
              'plugin.proxyRecovered',
              `冷恢复回退 ${WHISTLE_PLUGIN_ID} 托管代理（${reason}）: ${envIds.join('、')}`,
              'system',
            ),
          );
        },
      });
      if (recovered.length > 0) markWorkspaceDirty('dead-proxy-recovery');
    })
    .catch((error) => {
      console.error('[plugins] 后台激活异常:', error);
    });

  // S2-P2-1：存在 Whistle 托管环境时先等冷恢复结算再恢复运行态环境，避免首屏 ERR_PROXY_CONNECTION_FAILED
  if (hasWhistleManaged) {
    void pluginBootTask.finally(() => {
      void restoreRunningEnvironments();
    });
  } else {
    void restoreRunningEnvironments();
  }
});

async function restoreRunningEnvironments(): Promise<void> {
  if (process.env.WARREN_RESTORE === '0') return;
  const snapshot = store.runningSnapshot();
  if (!snapshot.running.length) return;
  const restored = await manager.restoreRunning(snapshot.running, snapshot.selected);
  if (!restored.length) return;
  store.record(makeEvent('core.recovered', `崩溃恢复：拉起 ${restored.join('、')}`, 'system'));
  markWorkspaceDirty();
}

app.on('window-all-closed', () => {
  if (quitting) app.quit();
});

app.on('activate', () => {
  showMainWindow();
});

let cleanedUp = false;
let cleaningUp = false;

async function gracefulShutdown(): Promise<void> {
  quitting = true;
  store.setEventListener(undefined);
  workspaceStream?.dispose();
  workspaceStream = undefined;
  lastDownloads.clear();
  if (updateTimer) {
    clearTimeout(updateTimer);
    updateTimer = undefined;
  }
  memoryMonitor?.stop();
  memoryMonitor = undefined;
  overlayHost?.destroy();
  popoverHost?.destroy();
  tooltipHost?.destroy();
  tray?.destroy();
  tray = undefined;
  if (suspensionBlocker !== undefined) {
    powerSaveBlocker.stop(suspensionBlocker);
    suspensionBlocker = undefined;
  }
  try {
    // 严格顺序：等待插件 dispose（停止托管 Whistle 等子进程）→ 关闭环境视图 → 关闭 RPC socket → 关库
    await Promise.race([
      (async () => {
        await plugins?.dispose().catch(() => undefined);
        manager?.shutdown();
        await rpc?.close().catch(() => undefined);
      })(),
      new Promise<void>((resolve) => setTimeout(resolve, 4000)),
    ]);
  } finally {
    closeDatabases();
  }
}

app.on('before-quit', (event) => {
  if (cleanedUp) return;
  event.preventDefault();
  if (cleaningUp) return;
  cleaningUp = true;
  void gracefulShutdown().finally(() => {
    cleanedUp = true;
    app.exit(0);
  });
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    if (cleaningUp || cleanedUp) return;
    app.quit();
  });
}
