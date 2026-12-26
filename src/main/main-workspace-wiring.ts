/**
 * 主进程启动装配纯逻辑辅助（零运行时 `electron` 依赖，供 `main.ts` 与无头单测共用）。
 *
 * 将下载增量去重、工作区变更提示路由、皮肤背景/明暗判定、安全模式状态/重启参数、
 * 应用菜单模板构建及浮层地址生成等纯函数从 `main.ts` 拆出，降低壳层体积并提升覆盖率。
 */
import type { MenuItemConstructorOptions } from 'electron';
import { DEFAULT_SKIN_ID, resolveSkinPalette } from '../shared/skin.ts';
import type {
  AppInvalidationEvent,
  AppSettings,
  InstalledPlugin,
  PluginStatus,
  SafeModeStatus,
} from '../shared/types.ts';
import { BROWSER_MENU_SHORTCUTS } from './browser-shortcuts.ts';
import type { WorkspaceChangeHint } from './environments.ts';
import type { PluginShortcutBinding, PluginShortcutMatchPayload } from './plugins/shortcut-registry.ts';
import { isPreviewReleaseName, type ReleaseChannel } from './updates/compare.ts';

export interface DownloadDeltaTarget<T extends { downloadId: string }> {
  emitDownloadDelta(item: T): void;
}

export function createDownloadDeltaEmitter<T extends { downloadId: string }>(deps: {
  getDownloads: () => T[] | undefined;
  emitDownloadDelta: (item: T) => void;
}): { emit: () => void; reset: () => void } {
  const lastDownloads = new Map<string, string>();
  const emit = (): void => {
    const current = deps.getDownloads();
    if (!current) return;
    const activeIds = new Set<string>();
    for (const item of current) {
      activeIds.add(item.downloadId);
      const json = JSON.stringify(item);
      if (lastDownloads.get(item.downloadId) !== json) {
        lastDownloads.set(item.downloadId, json);
        deps.emitDownloadDelta(item);
      }
    }
    for (const id of lastDownloads.keys()) {
      if (!activeIds.has(id)) lastDownloads.delete(id);
    }
  };
  return {
    emit,
    reset: () => lastDownloads.clear(),
  };
}

export interface WorkspaceHintTarget {
  markEnvChanged(envId: string, reason?: string): void;
  markEnvRemoved(envId: string, reason?: string): void;
  markGroupChanged(groupId: string, reason?: string): void;
  markGroupRemoved(groupId: string, reason?: string): void;
  markSelectionChanged(reason?: string): void;
  markAllDirty(reason?: string): void;
}

export function applyWorkspaceChangeHint(
  workspaceStream: WorkspaceHintTarget | undefined,
  hint: WorkspaceChangeHint,
  broadcastAppInvalidated: (event: AppInvalidationEvent) => void,
): void {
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
}

export function resolveNativeScheme(theme: AppSettings['theme'], shouldUseDarkColors: boolean): 'dark' | 'light' {
  if (theme === 'light') return 'light';
  if (theme === 'dark') return 'dark';
  return shouldUseDarkColors ? 'dark' : 'light';
}

export function resolveMainFrameBackground(settings: AppSettings, shouldUseDarkColors: boolean): string {
  const scheme = resolveNativeScheme(settings.theme, shouldUseDarkColors);
  return resolveSkinPalette(settings.skin ?? DEFAULT_SKIN_ID, scheme, settings.skinOverrides).frame;
}

export function buildSafeModeStatus(safetyEval: SafeModeStatus): SafeModeStatus {
  return {
    active: safetyEval.active,
    ...(safetyEval.reason ? { reason: safetyEval.reason } : {}),
    consecutiveUnreadyBoots: safetyEval.consecutiveUnreadyBoots,
    ...(safetyEval.detail ? { detail: safetyEval.detail } : {}),
  };
}

export function buildSafeModeRelaunchArgs(argv: readonly string[], enable: boolean): string[] {
  const nextArgs = argv.slice(1).filter((arg) => arg !== '--safe-mode');
  if (enable) nextArgs.push('--safe-mode');
  return nextArgs;
}

export function resolveReleaseChannel(appVersion: string, envChannel?: string): ReleaseChannel {
  return envChannel === 'preview' || isPreviewReleaseName(appVersion) ? 'preview' : 'stable';
}

export function buildSurfaceLoadUrl(
  surface: 'overlay' | 'popover' | 'tooltip',
  devServerUrl: string | undefined,
  shellUrl: (surface: 'overlay' | 'popover' | 'tooltip') => string,
): { devUrl: string } {
  if (devServerUrl) {
    const devUrl = new URL(devServerUrl);
    devUrl.searchParams.set('surface', surface);
    return { devUrl: devUrl.toString() };
  }
  return { devUrl: shellUrl(surface) };
}

export function mapPluginShortcutEntries(items: readonly InstalledPlugin[]) {
  return items.map((item) => ({
    id: item.id,
    enabled: item.enabled,
    surfaces: item.contributes.surfaces,
  }));
}

export function buildApplicationMenuTemplate(deps: {
  appName: string;
  pluginBindings: readonly PluginShortcutBinding[];
  onBrowserShortcut: (shortcut: string) => void;
  onPluginShortcut: (payload: PluginShortcutMatchPayload) => void;
}): MenuItemConstructorOptions[] {
  const { appName, pluginBindings, onBrowserShortcut, onPluginShortcut } = deps;
  return [
    {
      label: appName,
      submenu: [
        { role: 'about', label: `关于 ${appName}` },
        { type: 'separator' },
        { role: 'services', label: '服务' },
        { type: 'separator' },
        { role: 'hide', label: `隐藏 ${appName}` },
        { role: 'hideOthers', label: '隐藏其他' },
        { role: 'unhide', label: '全部显示' },
        { type: 'separator' },
        { role: 'quit', label: `退出 ${appName}` },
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
          click: () => onBrowserShortcut(shortcut),
        })),
        ...(pluginBindings.length > 0
          ? [
              { type: 'separator' as const },
              ...pluginBindings.map((binding) => ({
                label: binding.title,
                accelerator: binding.accelerator,
                click: () =>
                  onPluginShortcut({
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
  ];
}

export interface VisibilityWaitWindowLike {
  isDestroyed(): boolean;
  isVisible(): boolean;
  isMinimized(): boolean;
  on(event: 'show' | 'restore', listener: () => void): unknown;
  off(event: 'show' | 'restore', listener: () => void): unknown;
}

export function waitForWindowVisible(
  getWindow: () => VisibilityWaitWindowLike | undefined,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const win = getWindow();
    if (!win || win.isDestroyed()) return resolve(false);
    if (win.isVisible() && !win.isMinimized()) return resolve(true);
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      win.off('show', onVisible);
      win.off('restore', onVisible);
      resolve(ok);
    };
    const onVisible = () => {
      const current = getWindow();
      if (current && !current.isDestroyed() && current.isVisible() && !current.isMinimized()) done(true);
    };
    const onAbort = () => done(false);
    const timer = setTimeout(() => done(false), timeoutMs);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
    win.on('show', onVisible);
    win.on('restore', onVisible);
  });
}

export interface SendTargetLike {
  isDestroyed(): boolean;
  send(channel: string, payload?: unknown): void;
}

export interface BroadcastTargets {
  main?: SendTargetLike;
  overlay?: SendTargetLike;
  tooltip?: SendTargetLike;
  popoverBroadcast?: (channel: string, payload?: unknown) => void;
}

export function safeSend(wc: SendTargetLike | undefined, channel: string, payload?: unknown): void {
  if (!wc || wc.isDestroyed()) return;
  if (payload === undefined) wc.send(channel);
  else wc.send(channel, payload);
}

export function broadcastToTargets(targets: BroadcastTargets, channel: string, payload?: unknown): void {
  safeSend(targets.main, channel, payload);
  safeSend(targets.overlay, channel, payload);
  safeSend(targets.tooltip, channel, payload);
  if (payload === undefined) {
    targets.popoverBroadcast?.(channel);
  } else {
    targets.popoverBroadcast?.(channel, payload);
  }
}

export async function runBootWhistleRecovery(deps: {
  whistlePluginId: string;
  safeMode: boolean;
  listEnvironments: () => Array<{ id: string; proxyOwnerPlugin?: string; caOwnerPlugin?: string }>;
  listPlugins: () => Promise<Array<{ id: string; enabled: boolean; status: PluginStatus }>>;
  revertManagedConfigs: (pluginId: string, envIds?: readonly string[]) => Promise<string[]>;
  recordRecovered: (envIds: readonly string[], reason: string) => void;
  recover: (input: {
    safeMode: boolean;
    listEnvironments: () => Array<{ id: string; proxyOwnerPlugin?: string; caOwnerPlugin?: string }>;
    getPluginState: () => Promise<{ installed: boolean; enabled: boolean; status: PluginStatus }>;
    revertManagedConfigs: (pluginId: string, envIds?: readonly string[]) => Promise<string[]>;
    recordRecovered: (envIds: readonly string[], reason: string) => void;
  }) => Promise<string[]>;
}): Promise<string[]> {
  return deps.recover({
    safeMode: deps.safeMode,
    listEnvironments: deps.listEnvironments,
    getPluginState: async () => {
      const items = await deps.listPlugins();
      const whistle = items.find((item) => item.id === deps.whistlePluginId);
      return {
        installed: Boolean(whistle),
        enabled: Boolean(whistle?.enabled),
        status: whistle?.status ?? 'disabled',
      };
    },
    revertManagedConfigs: deps.revertManagedConfigs,
    recordRecovered: deps.recordRecovered,
  });
}
