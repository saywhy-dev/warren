import { useSyncExternalStore } from 'react';
import { toast } from 'sonner';
import { loadPluginApps } from '@/lib/plugin-runtime';
import { formatUiError } from '@/lib/labels';
import { emptyRegistry, type PluginRegistry } from '@/lib/plugin-sdk-types';
import { applyThemePreference, type ApplyThemeOptions } from '@/lib/theme';
import { DEVTOOLS_BOTTOM_SIZE, DEVTOOLS_RIGHT_SIZE } from '@shared/devtools-layout';
import { DEFAULT_SKIN_ID } from '@shared/skin';
import type { AppSettings, InstalledPlugin } from '@shared/types';
import { hostEnvApi } from '@/lib/host-bridge';

export interface PluginStoreSnapshot {
  plugins: InstalledPlugin[];
  settings: AppSettings;
  registry: PluginRegistry;
  loaded: boolean;
  loadError: string | null;
}

const DEFAULT_SETTINGS: AppSettings = {
  controlPolicy: 'ask',
  pluginPolicy: 'ask',
  accessMode: 'full-access',
  fullAccessOptions: {
    unrestrictedFill: true,
    pluginExec: true,
    devLinkAndLan: true,
    respectRevoked: true,
  },
  theme: 'dark',
  skin: DEFAULT_SKIN_ID,
  skinOverrides: {},
  compactTopbar: false,
  pageBorderRadius: true,
  devtoolsDefaultDock: 'right',
  devtoolsDefaultViewport: 'auto',
  devtoolsRightSize: DEVTOOLS_RIGHT_SIZE.default,
  devtoolsBottomSize: DEVTOOLS_BOTTOM_SIZE.default,
  maxRunning: 8,
  idleHibernateMinutes: 10,
  memorySoftLimitMb: 6144,
  tabSleepMinutes: 20,
  lazyRestoreTabs: true,
  throttleBackgroundTabs: true,
  lruEvictAction: 'hibernate',
  pinnedEnvIds: [],
  leaseTtlMs: 60_000,
  showControlPill: true,
  updateInterval: '24h',
};

let state: PluginStoreSnapshot = {
  plugins: [],
  settings: DEFAULT_SETTINGS,
  registry: emptyRegistry(),
  loaded: false,
  loadError: null,
};

let started = false;
let themeCleanup: () => void = () => {};
let refreshSeq = 0;
let settingsSeq = 0;
let pinQueue: Promise<unknown> = Promise.resolve();
const listeners = new Set<() => void>();

export function resetPluginStoreForTests(): void {
  refreshSeq += 1;
  settingsSeq += 1;
  pinQueue = Promise.resolve();
  started = false;
  themeCleanup();
  themeCleanup = () => {};
  state = {
    plugins: [],
    settings: DEFAULT_SETTINGS,
    registry: emptyRegistry(),
    loaded: false,
    loadError: null,
  };
  emit();
}

function emit(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  ensurePluginStoreStarted();
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function syncTheme(settings: AppSettings, options?: ApplyThemeOptions): void {
  themeCleanup();
  themeCleanup = applyThemePreference(
    settings.theme ?? 'dark',
    settings.skin ?? DEFAULT_SKIN_ID,
    settings.skinOverrides,
    options,
  );
}

export async function refreshSettingsOnly(): Promise<void> {
  if (typeof window === 'undefined' || !hostEnvApi) return;
  const reqSettingsSeq = ++settingsSeq;
  const settings = await hostEnvApi.settings();
  if (reqSettingsSeq !== settingsSeq) return;
  syncTheme(settings);
  state = { ...state, settings };
  emit();
}

export async function refreshPluginsAndSettings(reloadPlugins = true): Promise<void> {
  if (typeof window === 'undefined' || !hostEnvApi) return;
  const seq = ++refreshSeq;
  const reqSettingsSeq = ++settingsSeq;
  try {
    const [plugins, settings] = await Promise.all([
      reloadPlugins ? hostEnvApi.plugins() : Promise.resolve(state.plugins),
      hostEnvApi.settings(),
    ]);
    if (!Array.isArray(plugins) || !settings) return;
    const registry = reloadPlugins
      ? await loadPluginApps(plugins, {
          onRevisionConflict: () => {
            void refreshPluginsAndSettings(true);
          },
        })
      : state.registry;
    if (seq !== refreshSeq) return;
    const nextSettings = reqSettingsSeq === settingsSeq ? settings : state.settings;
    if (reqSettingsSeq === settingsSeq) syncTheme(nextSettings);
    state = {
      plugins,
      settings: nextSettings,
      registry,
      loaded: true,
      loadError: null,
    };
    emit();
  } catch (error) {
    console.error('[plugin-store] 刷新插件状态失败:', error);
    if (seq === refreshSeq) {
      state = {
        ...state,
        loadError: formatUiError(error, '加载插件状态失败'),
      };
      emit();
    }
  }
}

export function ensurePluginStoreStarted(): void {
  if (started || typeof window === 'undefined' || !hostEnvApi) return;
  started = true;
  void refreshPluginsAndSettings(true);
  hostEnvApi.onPluginChanged((payload) => {
    if (payload?.reason === 'settings') {
      void refreshSettingsOnly();
      return;
    }
    void refreshPluginsAndSettings(true);
  });
}

export function getPluginSnapshot(): PluginStoreSnapshot {
  return state;
}

export function usePluginState(): PluginStoreSnapshot {
  return useSyncExternalStore(subscribe, getPluginSnapshot, getPluginSnapshot);
}

async function commitSettings(patch: Partial<AppSettings>, themeOptions?: ApplyThemeOptions): Promise<AppSettings> {
  const reqSettingsSeq = ++settingsSeq;
  const next = await hostEnvApi.setSettings(patch);
  if (reqSettingsSeq === settingsSeq) {
    const shouldAnimate =
      themeOptions?.animate ??
      (patch.theme !== undefined || patch.skin !== undefined || patch.skinOverrides !== undefined);
    syncTheme(next, { ...themeOptions, animate: shouldAnimate });
    state = { ...state, settings: next };
    emit();
  }
  return next;
}

function setEnvPinned(envId: string, pinned: boolean, envName?: string): Promise<boolean> {
  const label = envName || envId;
  const run = async (): Promise<boolean> => {
    try {
      await hostEnvApi.setEnvPinned(envId, pinned);
      const currentPinned = state.settings.pinnedEnvIds ?? [];
      const nextPinned = pinned
        ? currentPinned.includes(envId)
          ? currentPinned
          : [...currentPinned, envId]
        : currentPinned.filter((id) => id !== envId);
      state = { ...state, settings: { ...state.settings, pinnedEnvIds: nextPinned } };
      emit();
      toast.success(pinned ? `已固定「${label}」（免自动休眠与 LRU 回收）` : `已取消固定「${label}」`);
      return true;
    } catch (error) {
      toast.error(pinned ? '固定环境失败' : '取消固定环境失败', {
        description: formatUiError(error),
      });
      return false;
    }
  };
  const next = pinQueue.then(run, run);
  pinQueue = next;
  return next;
}

export const pluginActions = {
  updateSettings: commitSettings,
  setSettings: commitSettings,
  setEnvPinned,
  refreshAll: () => refreshPluginsAndSettings(true),
  runAction: async (pluginId: string, command: string, environmentId: string): Promise<boolean> => {
    try {
      await hostEnvApi.pluginRun(pluginId, command, environmentId);
      return true;
    } catch (error) {
      toast.error('插件动作执行失败', {
        description: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  },
};
