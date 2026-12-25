/**
 * 插件前端运行时（PA2 / PA3）：
 * - 统一使用保留版本前缀 URL `warren-plugin://<id>/_v/<rev>/<app>`，换版或 `409` 自动清理缓存重拉；
 * - 主窗口按 `(pluginId, rev, hasUiMount)` 增量缓存，异步 `await register(api)` 并保存 `cleanup`；
 * - `app.settings` 为动态 getter，确保跳过重跑 `register` 后仍读最新设置；
 * - `PopoverRoot` 走 `mode: 'popover'` 仅按需加载当前 `onlyPluginId` 且 `envBadge` 为 no-op；
 * - `rpc / hostRead / openTab / highlight / openForm` 一律绑定主进程签发的 `capabilityToken`（绝不自报 `pluginId`）。
 */
import { useEffect, useRef } from 'react';
import * as React from 'react';
import { toast } from 'sonner';
import { hostEnvApi } from '@/lib/host-bridge';
import {
  openPluginPage,
  openSettings,
  requestPluginInspector,
  requestPluginPopover,
  type BuiltinSettingsSection,
} from '@/state/navigation-store';
import {
  beginPluginLoad,
  clearPluginBadgeSurface,
  prunePluginBadges,
  registerPluginBadgeSurface,
  setPluginEnvBadge,
  type PluginEnvBadge,
} from '@/lib/plugin-badges';
import {
  emptyRegistry,
  type PluginAppApi,
  type PluginCommandBarAction,
  type PluginInspectorTab,
  type PluginPopoverSurface,
  type PluginRailPage,
  type PluginRegistry,
  type PluginSettingsSection,
  type PluginStatusBadge,
} from '@/lib/plugin-sdk-types';
import { PLUGIN_UI } from '@/lib/plugin-ui';
import type {
  InstalledPlugin,
  OverlayFormRequest,
  OverlayFormValues,
  PluginSettingValue,
  PluginSignal,
} from '@shared/types';

function isPopoverWindow(): boolean {
  if (typeof window === 'undefined') return false;
  return new URLSearchParams(window.location.search).get('surface') === 'popover';
}

const ALLOWED_PLUGIN_SETTINGS_SECTIONS: ReadonlySet<BuiltinSettingsSection> = new Set([
  'general',
  'browser',
  'memory',
  'agent',
  'plugins',
  'diagnostics',
]);

export function isAllowedPluginSettingsSection(section: string): section is BuiltinSettingsSection {
  return ALLOWED_PLUGIN_SETTINGS_SECTIONS.has(section as BuiltinSettingsSection);
}

/** 订阅插件后端推来的信号。插件组件里直接调它。 */
export function usePluginSignal(pluginId: string, channel: string, handler: (payload: unknown) => void): void {
  const ref = useRef(handler);
  useEffect(() => {
    ref.current = handler;
  });
  useEffect(
    () =>
      hostEnvApi.onPluginSignal((signal: PluginSignal) => {
        if (signal.pluginId === pluginId && signal.channel === channel) ref.current(signal.payload);
      }),
    [pluginId, channel],
  );
}

async function callPluginRpc<T>(capabilityToken: string, method: string, input?: unknown): Promise<T> {
  const response = await hostEnvApi.pluginRpc(capabilityToken, method, input);
  if (!response.ok) {
    throw Object.assign(new Error(response.message ?? '插件调用失败'), { code: response.code });
  }
  return response.result as T;
}

async function callHostRead<T>(
  capabilityToken: string,
  method: string,
  environmentId?: string,
  args?: unknown[],
): Promise<T> {
  const response = await hostEnvApi.pluginHostRead(capabilityToken, method, environmentId, args);
  if (!response.ok) {
    throw Object.assign(new Error(response.message ?? '宿主只读调用失败'), { code: response.code });
  }
  return response.result as T;
}

/** 模块级最新插件设置表与订阅者集合：供 `app.settings` 与 `app.useSettings()` 在热推送期间实时响应。 */
const latestSettingsByPlugin = new Map<string, PluginSettingValue[]>();
const settingsSubscribers = new Map<string, Set<(values: PluginSettingValue[]) => void>>();

function notifySettingsSubscribers(pluginId: string, values: PluginSettingValue[]): void {
  const subs = settingsSubscribers.get(pluginId);
  if (!subs || subs.size === 0) return;
  for (const listener of [...subs]) {
    listener(values);
  }
}

interface RegistrySlice {
  railPages: PluginRailPage[];
  settingsSections: PluginSettingsSection[];
  inspectorTabs: PluginInspectorTab[];
  popovers: PluginPopoverSurface[];
  commandBarActions: PluginCommandBarAction[];
  statusBadges: PluginStatusBadge[];
}

function emptySlice(): RegistrySlice {
  return {
    railPages: [],
    settingsSections: [],
    inspectorTabs: [],
    popovers: [],
    commandBarActions: [],
    statusBadges: [],
  };
}

interface MountedEntry {
  key: string;
  rev: string;
  hasUiMount: boolean;
  capabilityToken: string;
  slice: RegistrySlice;
  styleEls: HTMLLinkElement[];
  cleanup?: () => unknown;
}

export type PluginLoadMode = 'main' | 'popover';

export interface LoadPluginAppsOptions {
  mode?: PluginLoadMode;
  onlyPluginId?: string;
  /** 检测到 409 版本失配冲突时触发单轮重拉回调（带防环冷却保护）。 */
  onRevisionConflict?: (pluginId: string) => void;
}

const mountedByMode = new Map<PluginLoadMode, Map<string, MountedEntry>>();

function mountedMapFor(mode: PluginLoadMode): Map<string, MountedEntry> {
  let map = mountedByMode.get(mode);
  if (!map) {
    map = new Map<string, MountedEntry>();
    mountedByMode.set(mode, map);
  }
  return map;
}

function collectSurfaceShortcuts(plugin: InstalledPlugin): Readonly<Record<string, string>> {
  const map: Record<string, string> = {};
  for (const surface of plugin.contributes.surfaces) {
    if (surface.shortcut && (surface.kind === 'popover' || surface.kind === 'commandBarAction')) {
      if (surface.kind === 'popover' || !map[surface.id]) {
        map[surface.id] = surface.shortcut;
      }
    }
  }
  return Object.freeze(map);
}

function createApi(
  plugin: InstalledPlugin,
  slice: RegistrySlice,
  generation: number,
  mode: PluginLoadMode,
): PluginAppApi {
  const token = plugin.capabilityToken ?? '';
  const shortcuts = collectSurfaceShortcuts(plugin);
  const declared = new Set(plugin.contributes.surfaces.map((surface) => `${surface.kind}:${surface.id}`));
  const accept = (kind: string, id: string): void => {
    if (!declared.has(`${kind}:${id}`)) {
      throw Object.assign(new Error(`插件注册了清单未声明的面 ${kind}/${id}`), {
        code: 'PLUGIN_SURFACE_UNDECLARED',
      });
    }
  };

  return {
    pluginId: plugin.id,
    React,
    h: React.createElement,
    Fragment: React.Fragment,
    ui: PLUGIN_UI,
    rpc: { call: (method, input) => callPluginRpc(token, method, input) },
    host: {
      environment: {
        list: () => callHostRead(token, 'environment.list'),
        get: (id) => callHostRead(token, 'environment.get', undefined, [id]),
        activeContext: () => callHostRead(token, 'environment.activeContext'),
      },
      browser: {
        info: (environmentId, options) => callHostRead(token, 'browser.info', environmentId, options ? [options] : []),
      },
    },
    shortcuts,
    shell: {
      closePopover: () => hostEnvApi.closePopover('plugin-popover'),
      resizePopover: (size) => hostEnvApi.updatePopover('plugin-popover', { size }),
      openPopover: (surfaceId, options) => {
        requestPluginPopover(plugin.id, surfaceId, options);
      },
      openPage: (surfaceId) => {
        const targetId = surfaceId ?? plugin.contributes.surfaces.find((s) => s.kind === 'railPage')?.id;
        if (!targetId) return;
        if (!declared.has(`railPage:${targetId}`)) {
          console.warn(`[plugin:${plugin.id}] 拒绝跳转未声明的 railPage: ${targetId}`);
          return;
        }
        if (isPopoverWindow()) {
          void hostEnvApi.dispatchPopoverAction({
            id: 'plugin-popover',
            action: 'openPluginPage',
            payload: { pluginId: plugin.id, surfaceId: targetId },
          });
          void hostEnvApi.closePopover('plugin-popover');
          return;
        }
        openPluginPage(plugin.id, targetId);
      },
      openSettings: (section?: BuiltinSettingsSection) => {
        if (section && !isAllowedPluginSettingsSection(section)) {
          console.warn(`[plugin:${plugin.id}] 拒绝跳转非法设置分节: ${String(section)}`);
          return;
        }
        if (isPopoverWindow()) {
          void hostEnvApi.dispatchPopoverAction({
            id: 'plugin-popover',
            action: 'openSettings',
            payload: { section },
          });
          void hostEnvApi.closePopover('plugin-popover');
          return;
        }
        openSettings(section);
      },
      openInspectorTab: (surfaceId) => {
        const targetId = surfaceId ?? plugin.contributes.surfaces.find((s) => s.kind === 'inspectorTab')?.id;
        if (!targetId) return;
        if (isPopoverWindow()) {
          void hostEnvApi.dispatchPopoverAction({
            id: 'plugin-popover',
            action: 'openInspectorTab',
            payload: { pluginId: plugin.id, surfaceId: targetId },
          });
          void hostEnvApi.closePopover('plugin-popover');
          return;
        }
        requestPluginInspector(plugin.id, targetId);
      },
      // H1：openTab / highlight 统一走主进程凭 capabilityToken 鉴权（禁渲染层越权启环境或跳特权页）
      openTab: async (environmentId, url, space = 'person') => {
        await hostEnvApi.pluginShellOpenTab(token, environmentId, url, space);
      },
      highlight: async (environmentId, selector, space = 'person') => {
        await hostEnvApi.pluginShellHighlight(token, environmentId, selector, space);
      },
      notify: (kind, title, description) => {
        if (isPopoverWindow()) {
          void hostEnvApi.dispatchPopoverAction({
            id: 'plugin-popover',
            action: 'toast',
            payload: { kind, title, description },
          });
          return;
        }
        if (kind === 'error') toast.error(title, description ? { description } : undefined);
        else if (kind === 'info') toast.info(title, description ? { description } : undefined);
        else toast.success(title, description ? { description } : undefined);
      },
      openForm: async (request) => {
        if (isPopoverWindow()) {
          throw Object.assign(new Error('独立浮窗不能用宿主表单'), { code: 'PLUGIN_FORM_UNSUPPORTED_SURFACE' });
        }
        const {
          kind: _ignored,
          pluginSource: _ignoredSource,
          ...payload
        } = request as OverlayFormRequest & {
          pluginSource?: unknown;
        };
        void _ignored;
        void _ignoredSource;
        return hostEnvApi.pluginOpenForm(token, payload);
      },
    },
    get settings() {
      return latestSettingsByPlugin.get(plugin.id) ?? plugin.settings;
    },
    useSettings: () => {
      const [values, setValues] = React.useState(latestSettingsByPlugin.get(plugin.id) ?? plugin.settings);
      React.useEffect(() => {
        const current = latestSettingsByPlugin.get(plugin.id);
        if (current) setValues(current);
        let subs = settingsSubscribers.get(plugin.id);
        if (!subs) {
          subs = new Set();
          settingsSubscribers.set(plugin.id, subs);
        }
        const listener = (next: PluginSettingValue[]) => setValues(next);
        subs.add(listener);
        return () => {
          subs?.delete(listener);
          if (subs && subs.size === 0) settingsSubscribers.delete(plugin.id);
        };
      }, []);
      const refresh = React.useCallback(async () => {
        const list = await hostEnvApi.plugins();
        const own = list.find((item) => item.id === plugin.id);
        if (own) {
          latestSettingsByPlugin.set(plugin.id, own.settings);
          notifySettingsSubscribers(plugin.id, own.settings);
          setValues(own.settings);
        }
      }, []);
      return { values, isLoading: false, refresh };
    },
    useSignal: (channel, handler) => usePluginSignal(plugin.id, channel, handler),
    log: (message) => console.info(`[plugin:${plugin.id}] ${message}`),
    surfaces: {
      railPage: (surface) => {
        accept('railPage', surface.id);
        slice.railPages.push({ ...surface, kind: 'railPage', pluginId: plugin.id });
      },
      settingsSection: (surface) => {
        accept('settingsSection', surface.id);
        slice.settingsSections.push({
          ...surface,
          kind: 'settingsSection',
          pluginId: plugin.id,
        });
      },
      inspectorTab: (surface) => {
        accept('inspectorTab', surface.id);
        const decl = plugin.contributes.surfaces.find((s) => s.kind === 'inspectorTab' && s.id === surface.id);
        const requiresRunning = surface.requiresRunning ?? decl?.requiresRunning;
        slice.inspectorTabs.push({
          ...surface,
          ...(requiresRunning !== undefined ? { requiresRunning } : {}),
          kind: 'inspectorTab',
          pluginId: plugin.id,
        });
      },
      popover: (surface) => {
        accept('popover', surface.id);
        slice.popovers.push({ ...surface, kind: 'popover', pluginId: plugin.id });
      },
      commandBarAction: (surface) => {
        accept('commandBarAction', surface.id);
        slice.commandBarActions.push({ ...surface, kind: 'commandBarAction', pluginId: plugin.id });
      },
      statusBadge: (surface) => {
        accept('statusBadge', surface.id);
        slice.statusBadges.push({ ...surface, kind: 'statusBadge', pluginId: plugin.id });
      },
      envBadge: (surface) => {
        accept('envBadge', surface.id);
        // Popover 子窗模式：envBadge 返回无副作用 no-op setter
        if (mode === 'popover') {
          return {
            set: () => {},
            clear: () => {},
          };
        }
        registerPluginBadgeSurface(plugin.id, generation, surface.id);
        return {
          set: (envId, badge: PluginEnvBadge | null) =>
            setPluginEnvBadge(plugin.id, generation, surface.id, envId, badge),
          clear: () => clearPluginBadgeSurface(plugin.id, generation, surface.id),
        };
      },
    },
  };
}

interface LoadedBundle {
  key: string;
  register: (app: PluginAppApi) => unknown;
}

/**
 * 保留前缀 `/_v/<rev>/<app>` 精确失效 ES Module Map（PA3 / M3）：
 * 换版时清除旧 key，且若遇到 `409 Conflict` 直接清理缓存待重新挂载。
 */
const bundleCache = new Map<string, Promise<LoadedBundle>>();

export function pluginBundleUrl(pluginId: string, revision: string, entry: string): string {
  const cleanEntry = entry.replace(/^\/+/, '');
  return `warren-plugin://${pluginId}/_v/${encodeURIComponent(revision)}/${cleanEntry}`;
}

export function pluginStyleUrl(pluginId: string, revision: string, cssPath: string): string {
  const clean = cssPath
    .replace(/\\/g, '/')
    .replace(/^(?:\.\/)+/, '')
    .replace(/^\/+/, '');
  return `warren-plugin://${pluginId}/_v/${encodeURIComponent(revision)}/${clean}`;
}

function removePluginStyleElements(pluginId?: string): void {
  if (typeof document === 'undefined' || !document.head) return;
  const links = document.head.querySelectorAll<HTMLLinkElement>('link[data-warren-plugin-style]');
  for (const link of links) {
    if (!pluginId || link.getAttribute('data-warren-plugin-style') === pluginId) {
      link.remove();
    }
  }
}

function injectPluginStyles(pluginId: string, revision: string, styles: string[] | undefined): HTMLLinkElement[] {
  removePluginStyleElements(pluginId);
  if (typeof document === 'undefined' || !document.head || !styles || styles.length === 0) return [];
  const created: HTMLLinkElement[] = [];
  for (const cssPath of styles) {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = pluginStyleUrl(pluginId, revision, cssPath);
    link.setAttribute('data-warren-plugin-style', pluginId);
    link.setAttribute('data-warren-plugin-rev', revision);
    document.head.appendChild(link);
    created.push(link);
  }
  return created;
}

export function pluginRevisionOf(plugin: Pick<InstalledPlugin, 'devRev' | 'digest' | 'version'>): string {
  return plugin.devRev || plugin.digest || plugin.version;
}

export function clearPluginBundleCache(pluginId?: string): void {
  if (!pluginId) {
    bundleCache.clear();
    return;
  }
  const prefix = `${pluginId}@`;
  for (const key of [...bundleCache.keys()]) {
    if (key.startsWith(prefix)) bundleCache.delete(key);
  }
}

const conflictRetryTimestamps = new Map<string, number>();
const CONFLICT_RETRY_COOLDOWN_MS = 2_000;

async function probeRevisionConflict(url: string, errorMessage: string): Promise<boolean> {
  if (/\b409\b|revision conflict/i.test(errorMessage)) return true;
  if (typeof fetch !== 'function') return false;
  try {
    const resp = await fetch(url, { method: 'HEAD', cache: 'no-store' });
    return resp.status === 409;
  } catch (err) {
    console.warn(
      '[plugin-runtime] probeRevisionConflict HEAD failed:',
      err instanceof Error ? err.message : String(err),
    );
    return false;
  }
}

let bundleLoaderForTests: ((plugin: InstalledPlugin) => Promise<{ default?: unknown; register?: unknown }>) | undefined;

export function setPluginBundleLoaderForTests(
  loader?: (plugin: InstalledPlugin) => Promise<{ default?: unknown; register?: unknown }>,
): void {
  bundleLoaderForTests = loader;
}

async function loadBundle(plugin: InstalledPlugin): Promise<LoadedBundle> {
  const revision = pluginRevisionOf(plugin);
  const key = `${plugin.id}@${revision}`;
  const cached = bundleCache.get(key);
  if (cached) return cached;

  const promise = (async (): Promise<LoadedBundle> => {
    const url = pluginBundleUrl(plugin.id, revision, plugin.app!);
    let module: { default?: unknown; register?: unknown };
    try {
      // @vite-ignore：运行时协议 URL，Vite 不能静态分析
      module = bundleLoaderForTests
        ? await bundleLoaderForTests(plugin)
        : ((await import(/* @vite-ignore */ url)) as {
            default?: unknown;
            register?: unknown;
          });
    } catch (error) {
      const msg = (error as Error)?.message ?? String(error);
      if (await probeRevisionConflict(url, msg)) {
        clearPluginBundleCache(plugin.id);
        throw Object.assign(new Error(`409 revision conflict: ${plugin.id}@${revision}`), {
          code: 'PLUGIN_REVISION_CONFLICT',
        });
      }
      throw error;
    }
    const register = (module.default ?? module.register) as ((app: PluginAppApi) => unknown) | undefined;
    if (typeof register !== 'function') {
      throw new Error('插件前端必须 default 导出一个 register(app) 函数');
    }
    return { key, register };
  })();

  bundleCache.set(key, promise);
  promise.catch(() => bundleCache.delete(key));
  return promise;
}

function appendSlice(registry: PluginRegistry, slice: RegistrySlice): void {
  registry.railPages.push(...slice.railPages);
  registry.settingsSections.push(...slice.settingsSections);
  registry.inspectorTabs.push(...slice.inspectorTabs);
  registry.popovers.push(...slice.popovers);
  registry.statusBadges.push(...slice.statusBadges);
  for (const action of slice.commandBarActions) {
    const idx = registry.commandBarActions.findIndex(
      (item) => item.pluginId === action.pluginId && item.id === action.id,
    );
    if (idx >= 0) registry.commandBarActions[idx] = action;
    else registry.commandBarActions.push(action);
  }
}

export function resetPluginRuntimeForTests(): void {
  bundleLoaderForTests = undefined;
  bundleCache.clear();
  latestSettingsByPlugin.clear();
  settingsSubscribers.clear();
  mountedByMode.clear();
  conflictRetryTimestamps.clear();
  removePluginStyleElements();
}

interface PluginLoadTarget {
  plugin: InstalledPlugin;
  rev: string;
  key: string;
  reused?: MountedEntry;
}

function collectManifestActions(plugin: InstalledPlugin, registry: PluginRegistry): void {
  for (const surface of plugin.contributes.surfaces) {
    if (surface.kind === 'envAction' && surface.command) {
      registry.envActions.push({
        pluginId: plugin.id,
        id: surface.id,
        title: surface.title,
        icon: surface.icon,
        command: surface.command,
      });
    } else if (surface.kind === 'commandBarAction' && surface.command) {
      const exists = registry.commandBarActions.some((item) => item.pluginId === plugin.id && item.id === surface.id);
      if (!exists) {
        registry.commandBarActions.push({
          kind: 'commandBarAction',
          pluginId: plugin.id,
          id: surface.id,
          title: surface.title,
          description: surface.description,
          icon: surface.icon,
          shortcut: surface.shortcut,
          command: surface.command,
        });
      }
    }
  }
}

function syncPluginSettings(plugin: InstalledPlugin): void {
  const prevSettings = latestSettingsByPlugin.get(plugin.id);
  latestSettingsByPlugin.set(plugin.id, plugin.settings);
  if (prevSettings !== plugin.settings && JSON.stringify(prevSettings) !== JSON.stringify(plugin.settings)) {
    notifySettingsSubscribers(plugin.id, plugin.settings);
  }
}

function collectPluginTargets(
  plugins: InstalledPlugin[],
  mode: PluginLoadMode,
  options: LoadPluginAppsOptions,
  mounted: Map<string, MountedEntry>,
  registry: PluginRegistry,
): { targets: PluginLoadTarget[]; liveIds: Set<string> } {
  const liveIds = new Set<string>();
  const targets: PluginLoadTarget[] = [];

  for (const plugin of plugins) {
    syncPluginSettings(plugin);
    if (options.onlyPluginId && plugin.id !== options.onlyPluginId) continue;
    if (plugin.enabled && mode === 'main') collectManifestActions(plugin, registry);
    if (!plugin.enabled || !plugin.app) continue;
    if (!plugin.granted.includes('ui.mount')) {
      registry.errors.push({ pluginId: plugin.id, message: '没有 ui.mount 权限，界面没有加载' });
      continue;
    }
    const rev = pluginRevisionOf(plugin);
    const key = `${plugin.id}@${rev}`;
    const token = plugin.capabilityToken ?? '';
    liveIds.add(plugin.id);
    const prev = mounted.get(plugin.id);
    const reused = prev && prev.rev === rev && prev.hasUiMount && prev.capabilityToken === token ? prev : undefined;
    targets.push({ plugin, rev, key, reused });
  }
  return { targets, liveIds };
}

async function cleanupUnmountedPlugins(
  mounted: Map<string, MountedEntry>,
  liveIds: Set<string>,
  mode: PluginLoadMode,
  onlyPluginId?: string,
): Promise<void> {
  for (const [id, entry] of [...mounted.entries()]) {
    if (onlyPluginId && id !== onlyPluginId) {
      if (mode === 'popover') {
        mounted.delete(id);
        for (const el of entry.styleEls) el.remove();
        removePluginStyleElements(id);
      }
      continue;
    }
    if (!liveIds.has(id)) {
      mounted.delete(id);
      bundleCache.delete(entry.key);
      for (const el of entry.styleEls) el.remove();
      removePluginStyleElements(id);
      try {
        await entry.cleanup?.();
      } catch (error) {
        console.warn(`[plugin:${id}] cleanup 失败:`, error);
      }
    }
  }
  if (mode === 'popover' && typeof document !== 'undefined' && document.head) {
    const links = document.head.querySelectorAll<HTMLLinkElement>('link[data-warren-plugin-style]');
    for (const link of links) {
      const owner = link.getAttribute('data-warren-plugin-style') ?? '';
      if (!liveIds.has(owner)) link.remove();
    }
  }
}

async function disposeMountedEntry(
  mounted: Map<string, MountedEntry>,
  pluginId: string,
  nextKey: string,
): Promise<void> {
  const prev = mounted.get(pluginId);
  if (!prev) return;
  mounted.delete(pluginId);
  if (prev.key !== nextKey) bundleCache.delete(prev.key);
  for (const el of prev.styleEls) el.remove();
  removePluginStyleElements(pluginId);
  try {
    await prev.cleanup?.();
  } catch (error) {
    console.warn(`[plugin:${pluginId}] 旧实例 cleanup 失败:`, error);
  }
}

function recordBundleLoadError(
  pluginId: string,
  reason: unknown,
  registry: PluginRegistry,
  onRevisionConflict?: (pluginId: string) => void,
): void {
  const msg = (reason as Error).message ?? String(reason);
  const isConflict =
    (reason as { code?: string })?.code === 'PLUGIN_REVISION_CONFLICT' || /\b409\b|revision conflict/i.test(msg);
  if (isConflict) {
    clearPluginBundleCache(pluginId);
    const now = Date.now();
    const last = conflictRetryTimestamps.get(pluginId) ?? 0;
    if (onRevisionConflict && now - last >= CONFLICT_RETRY_COOLDOWN_MS) {
      conflictRetryTimestamps.set(pluginId, now);
      onRevisionConflict(pluginId);
    }
  }
  registry.errors.push({ pluginId, message: msg });
}

/**
 * 载入「启用 + 有前端 + 拿到 ui.mount」的插件。
 * - `mode === 'main'`：增量缓存复用 `(rev, hasUiMount, capabilityToken)` 未变的插件，不重跑 `register(app)`；
 * - `mode === 'popover'`：仅按需加载 `onlyPluginId` 指定的单个插件，`envBadge` 返回 no-op。
 */
export async function loadPluginApps(
  plugins: InstalledPlugin[],
  options: LoadPluginAppsOptions = {},
): Promise<PluginRegistry> {
  const mode: PluginLoadMode = options.mode ?? 'main';
  const mounted = mountedMapFor(mode);
  const registry = emptyRegistry();
  const activeBadgePlugins = new Set<string>();
  const { targets, liveIds } = collectPluginTargets(plugins, mode, options, mounted, registry);

  await cleanupUnmountedPlugins(mounted, liveIds, mode, options.onlyPluginId);

  const toFetch = targets.filter((t) => !t.reused);
  const fetchedMap = new Map<string, PromiseSettledResult<LoadedBundle>>();
  if (toFetch.length > 0) {
    const settled = await Promise.allSettled(toFetch.map((t) => loadBundle(t.plugin)));
    for (let i = 0; i < toFetch.length; i += 1) {
      fetchedMap.set(toFetch[i]!.plugin.id, settled[i]!);
    }
  }

  for (const { plugin, rev, key, reused } of targets) {
    if (reused) {
      if (mode === 'main') activeBadgePlugins.add(plugin.id);
      appendSlice(registry, reused.slice);
      continue;
    }

    await disposeMountedEntry(mounted, plugin.id, key);
    const settled = fetchedMap.get(plugin.id)!;
    if (settled.status === 'rejected') {
      recordBundleLoadError(plugin.id, settled.reason, registry, options.onRevisionConflict);
      continue;
    }

    const slice = emptySlice();
    let styleEls: HTMLLinkElement[] = [];
    try {
      styleEls = injectPluginStyles(plugin.id, rev, plugin.styles);
      const generation = mode === 'main' ? beginPluginLoad(plugin.id, rev) : 0;
      if (mode === 'main') activeBadgePlugins.add(plugin.id);
      const maybeCleanup = await settled.value.register(createApi(plugin, slice, generation, mode));
      const cleanup = typeof maybeCleanup === 'function' ? (maybeCleanup as () => unknown) : undefined;
      mounted.set(plugin.id, {
        key,
        rev,
        hasUiMount: true,
        capabilityToken: plugin.capabilityToken ?? '',
        slice,
        styleEls,
        cleanup,
      });
      appendSlice(registry, slice);
    } catch (error) {
      for (const el of styleEls) el.remove();
      removePluginStyleElements(plugin.id);
      if (mode === 'main') activeBadgePlugins.delete(plugin.id);
      registry.errors.push({ pluginId: plugin.id, message: (error as Error).message });
    }
  }

  if (mode === 'main') prunePluginBadges(activeBadgePlugins);
  return registry;
}

export type { OverlayFormValues };
