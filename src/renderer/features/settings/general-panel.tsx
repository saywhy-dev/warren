import { useCallback, useEffect, useRef, useState, type MouseEvent, type PointerEvent } from 'react';
import { toast } from 'sonner';
import { Icon } from '@/components/icons';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemTitle,
  SettingsSection,
} from '@/components/ui/item-group';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { formatEnvOverrideEffective, formatSettingValue, formatUiError } from '@/lib/labels';
import { applyThemePreference, useResolvedTheme, type ApplyThemeOptions } from '@/lib/theme';
import { cn, copyText } from '@/lib/utils';
import { pluginActions, usePluginState } from '@/state/plugin-store';
import {
  BUILTIN_SKINS,
  DEFAULT_SKIN_ID,
  SKIN_COLOR_META,
  hasSkinOverrides,
  resolveSkinDefinition,
  resolveSkinPalette,
  validateSkinOverridesInput,
  type SkinColorKey,
  type SkinColorOverrides,
  type SkinColorPalette,
} from '@shared/skin';
import { getSettingMeta, settingTargetClass } from './settings-registry';
import type { AppSettings, AppUpdateStatus, SettingsEnvOverride, ThemePreference, UpdateInterval } from '@shared/types';
import { hostEnvApi } from '@/lib/host-bridge';

const THEME_META = getSettingMeta('general.theme');
const SKIN_META = getSettingMeta('general.skin');
const CUSTOMIZER_META = getSettingMeta('general.skin-customizer');
const SKIN_JSON_META = getSettingMeta('general.skin-json');
const COMPACT_TOPBAR_META = getSettingMeta('general.compact-topbar');
const PAGE_RADIUS_META = getSettingMeta('general.page-radius');
const ENV_OVERRIDES_META = getSettingMeta('general.env-overrides');
const UPDATES_META = getSettingMeta('general.updates');
const UPDATE_INTERVAL_META = getSettingMeta('general.update-interval');
const UPDATE_VERSION_META = getSettingMeta('general.update-version');
const DATA_DIR_META = getSettingMeta('general.data-dir');

const UPDATE_INTERVALS: Array<{ value: UpdateInterval; label: string }> = [
  { value: 'off', label: '关闭自动检查' },
  { value: '6h', label: '每 6 小时' },
  { value: '24h', label: '每天' },
  { value: '7d', label: '每周' },
];

const THEME_OPTIONS: Array<{ value: ThemePreference; label: string; hint: string }> = [
  { value: 'dark', label: '深色', hint: '低噪中性暗色工作台（默认）' },
  { value: 'light', label: '浅色', hint: '柔白清爽日间配色' },
  { value: 'system', label: '跟随系统', hint: '随系统深浅外观自动切换' },
];

const ENV_OVERRIDE_LABEL: Record<SettingsEnvOverride['setting'], string> = {
  maxRunning: '同时运行环境上限',
  idleHibernateMinutes: '闲置自动休眠时长',
  leaseTtlMs: '单次操作可保留控制权多久',
};

const COLOR_DEBOUNCE_MS = 300;
let cachedDataDir = '';

function formatBytes(bytes: number): string {
  const safe = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  if (safe < 1024) return `${Math.round(safe)} B`;
  if (safe < 1024 * 1024) return `${(safe / 1024).toFixed(1)} KB`;
  return `${(safe / (1024 * 1024)).toFixed(1)} MB`;
}

function MiniSkinCanvas({ palette }: { palette: SkinColorPalette }) {
  return (
    <span className="flex flex-1 gap-1 p-1.5" style={{ backgroundColor: palette.frame }}>
      <span
        className="flex flex-1 gap-1 overflow-hidden rounded-[4px] border p-1"
        style={{ backgroundColor: palette.canvas, borderColor: `${palette.border}66` }}
      >
        <span className="flex w-5 flex-col gap-1 rounded-[2px] p-0.5" style={{ backgroundColor: palette.sidebar }}>
          <span
            className="block h-1 w-full rounded-full"
            style={{ backgroundColor: palette.textMuted, opacity: 0.6 }}
          />
          <span
            className="block h-1 w-2/3 rounded-full"
            style={{ backgroundColor: palette.textMuted, opacity: 0.35 }}
          />
        </span>
        <span className="flex flex-1 flex-col gap-1">
          <span className="h-1.5 w-7 rounded-full" style={{ backgroundColor: palette.accent }} />
          <span
            className="flex-1 rounded-[3px] border"
            style={{ backgroundColor: palette.surface, borderColor: `${palette.border}55` }}
          />
        </span>
      </span>
    </span>
  );
}

function ThemePreviewThumb({
  mode,
  darkPalette,
  lightPalette,
}: {
  mode: ThemePreference;
  darkPalette: SkinColorPalette;
  lightPalette: SkinColorPalette;
}) {
  if (mode === 'system') {
    return (
      <span
        aria-hidden
        className="flex aspect-[1.65] w-full overflow-hidden rounded-[var(--radius-lg)] border border-border-grouped bg-sheet transition-transform duration-120 ease-out group-active/choice:scale-[0.97]"
      >
        <MiniSkinCanvas palette={darkPalette} />
        <span className="w-px shrink-0 bg-border-grouped" />
        <MiniSkinCanvas palette={lightPalette} />
      </span>
    );
  }
  const palette = mode === 'dark' ? darkPalette : lightPalette;
  return (
    <span
      aria-hidden
      className="flex aspect-[1.65] w-full overflow-hidden rounded-[var(--radius-lg)] border border-border-grouped bg-sheet transition-transform duration-120 ease-out group-active/choice:scale-[0.97]"
    >
      <MiniSkinCanvas palette={palette} />
    </span>
  );
}

interface GeneralPanelProps {
  /** 来自设置搜索直达「高级自定义色板（JSON）」的受控展开信号。 */
  expandPaletteNonce?: number | null;
  /** 通知外层设置页当前是否存在活跃或非法的启动环境变量提示项。 */
  onEnvOverridesChange?: (hasAny: boolean) => void;
}

export function GeneralPanel({ expandPaletteNonce = null, onEnvOverridesChange }: GeneralPanelProps = {}) {
  const { settings } = usePluginState();
  const resolvedScheme = useResolvedTheme();
  const [dataDir, setDataDir] = useState<string>(() => cachedDataDir);
  const [loadingDataDir, setLoadingDataDir] = useState(false);
  const [savingKey, setSavingKey] = useState<string>();
  const [customizerOpen, setCustomizerOpen] = useState(false);
  const [handledExpandNonce, setHandledExpandNonce] = useState<number | null>(null);
  if (expandPaletteNonce !== null && expandPaletteNonce !== handledExpandNonce) {
    setHandledExpandNonce(expandPaletteNonce);
    if (!customizerOpen) setCustomizerOpen(true);
  }
  const [colorSaveStatus, setColorSaveStatus] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const [jsonDraft, setJsonDraft] = useState('');
  const [previewOverrides, setPreviewOverrides] = useState<SkinColorOverrides | null>(null);
  const [envOverrides, setEnvOverrides] = useState<SettingsEnvOverride[]>([]);
  const [update, setUpdate] = useState<AppUpdateStatus>();
  const [checking, setChecking] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [cancellingUpdate, setCancellingUpdate] = useState(false);

  const lastOriginRef = useRef<{ x: number; y: number } | undefined>(undefined);
  const lastCommittedSettingsRef = useRef<AppSettings>(settings);
  const pendingOverridesRef = useRef<SkinColorOverrides | null>(null);
  const failedColorOverridesRef = useRef<SkinColorOverrides | null>(null);
  const commitTimerRef = useRef<number | null>(null);
  const colorSaveSeqRef = useRef(0);
  const downloadSeqRef = useRef(0);
  const previewCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    lastCommittedSettingsRef.current = settings;
  }, [settings]);

  const activeSkinId = settings.skin ?? DEFAULT_SKIN_ID;
  const activeSkinDef = resolveSkinDefinition(activeSkinId);
  const effectiveOverrides = previewOverrides ?? settings.skinOverrides;
  const darkPalette = resolveSkinPalette(activeSkinId, 'dark', effectiveOverrides);
  const lightPalette = resolveSkinPalette(activeSkinId, 'light', effectiveOverrides);
  const currentPalette = resolvedScheme === 'light' ? lightPalette : darkPalette;
  const customized = hasSkinOverrides(effectiveOverrides);

  // 挂载仅做轻量版本预热与只读环境变量接管检查，绝不在首屏跑重型 systemDoctor()
  useEffect(() => {
    let cancelled = false;
    void hostEnvApi
      .appUpdateStatus()
      .then((status) => {
        if (!cancelled && status) setUpdate(status);
      })
      .catch((error) => {
        console.warn('[general-panel] 读取应用版本失败:', formatUiError(error));
      });

    const readEnvOverrides = hostEnvApi.settingsEnvOverrides;
    if (typeof readEnvOverrides === 'function') {
      void readEnvOverrides()
        .then((list) => {
          if (!cancelled && Array.isArray(list)) {
            setEnvOverrides(list);
            onEnvOverridesChange?.(list.length > 0);
          }
        })
        .catch((error) => {
          console.warn('[general-panel] 读取环境变量接管项失败:', formatUiError(error));
        });
    }

    return () => {
      cancelled = true;
    };
  }, [onEnvOverridesChange]);

  useEffect(() => {
    return () => {
      if (commitTimerRef.current !== null) {
        window.clearTimeout(commitTimerRef.current);
        commitTimerRef.current = null;
      }
      previewCleanupRef.current?.();
      previewCleanupRef.current = null;
      const pending = pendingOverridesRef.current;
      pendingOverridesRef.current = null;
      if (pending) {
        const committed = lastCommittedSettingsRef.current;
        void pluginActions.setSettings({ skinOverrides: pending }, { animate: false }).catch((error) => {
          applyThemePreference(committed.theme ?? 'dark', committed.skin ?? DEFAULT_SKIN_ID, committed.skinOverrides, {
            animate: false,
          });
          console.warn('[general-panel] 卸载前落盘配色失败:', formatUiError(error));
        });
      }
    };
  }, []);

  const recordOrigin = (event: PointerEvent<HTMLElement>) => {
    if (event.clientX > 0 || event.clientY > 0) {
      lastOriginRef.current = { x: event.clientX, y: event.clientY };
    }
  };

  const consumeOrigin = (): { x: number; y: number } | undefined => {
    const origin = lastOriginRef.current;
    lastOriginRef.current = undefined;
    return origin;
  };

  const cancelPendingColorPreview = useCallback(() => {
    colorSaveSeqRef.current += 1;
    if (commitTimerRef.current !== null) {
      window.clearTimeout(commitTimerRef.current);
      commitTimerRef.current = null;
    }
    pendingOverridesRef.current = null;
    failedColorOverridesRef.current = null;
    previewCleanupRef.current?.();
    previewCleanupRef.current = null;
    setPreviewOverrides(null);
    setColorSaveStatus('idle');
  }, []);

  const rollbackToCommittedTheme = useCallback(() => {
    const committed = lastCommittedSettingsRef.current;
    applyThemePreference(committed.theme ?? 'dark', committed.skin ?? DEFAULT_SKIN_ID, committed.skinOverrides, {
      animate: false,
    });
  }, []);

  const patch = async (
    key: string,
    next: Parameters<typeof pluginActions.setSettings>[0],
    themeOptions?: ApplyThemeOptions,
  ): Promise<{ ok: true; settings: AppSettings } | { ok: false; error: unknown }> => {
    setSavingKey(key);
    try {
      const saved = await pluginActions.setSettings(next, themeOptions);
      lastCommittedSettingsRef.current = saved;
      return { ok: true, settings: saved };
    } catch (error) {
      if (next.theme !== undefined || next.skin !== undefined || next.skinOverrides !== undefined) {
        rollbackToCommittedTheme();
      }
      toast.error('保存设置失败', {
        description: formatUiError(error),
      });
      return { ok: false, error };
    } finally {
      setSavingKey(undefined);
    }
  };

  const flushPendingColorOverrides = useCallback(async () => {
    const toSave = pendingOverridesRef.current;
    if (!toSave) return;
    pendingOverridesRef.current = null;
    if (commitTimerRef.current !== null) {
      window.clearTimeout(commitTimerRef.current);
      commitTimerRef.current = null;
    }
    previewCleanupRef.current?.();
    previewCleanupRef.current = null;
    const seq = ++colorSaveSeqRef.current;
    setColorSaveStatus('saving');
    try {
      const saved = await pluginActions.setSettings({ skinOverrides: toSave }, { animate: false });
      lastCommittedSettingsRef.current = saved;
      if (seq === colorSaveSeqRef.current) {
        failedColorOverridesRef.current = null;
        setPreviewOverrides(null);
        setColorSaveStatus('saved');
      }
    } catch (error) {
      if (seq === colorSaveSeqRef.current) {
        failedColorOverridesRef.current = toSave;
        setPreviewOverrides(null);
        setColorSaveStatus('error');
        rollbackToCommittedTheme();
      }
      toast.error('保存配色失败', { description: formatUiError(error) });
    }
  }, [rollbackToCommittedTheme]);

  const retryFailedColorSave = useCallback(async () => {
    const toRetry = failedColorOverridesRef.current;
    if (!toRetry) return;
    pendingOverridesRef.current = toRetry;
    await flushPendingColorOverrides();
  }, [flushPendingColorOverrides]);

  const checkUpdate = async () => {
    setChecking(true);
    try {
      setUpdate(await hostEnvApi.appCheckUpdate());
      await hostEnvApi.pluginCheckUpdates();
    } catch (error) {
      toast.error('检查更新失败', { description: formatUiError(error) });
    } finally {
      setChecking(false);
    }
  };

  const downloadUpdate = async () => {
    const seq = ++downloadSeqRef.current;
    setDownloading(true);
    setUpdate((prev) => (prev ? { ...prev, downloading: true, cancelled: false, error: undefined } : prev));
    try {
      const next = await hostEnvApi.appDownloadUpdate();
      if (seq !== downloadSeqRef.current) return;
      setUpdate(next);
      if (next.downloaded) toast.success('安装包已下载并校验', { description: next.downloaded.path });
      else if (next.cancelled) toast.success('已取消下载');
      else if (next.error) toast.error('下载更新失败', { description: next.error });
    } catch (error) {
      if (seq !== downloadSeqRef.current) return;
      toast.error('下载更新失败', { description: formatUiError(error) });
    } finally {
      if (seq === downloadSeqRef.current) setDownloading(false);
    }
  };

  const cancelUpdate = async () => {
    if (cancellingUpdate) return;
    downloadSeqRef.current += 1;
    setCancellingUpdate(true);
    try {
      const next = await hostEnvApi.appCancelUpdate();
      setUpdate(next);
      setDownloading(false);
      toast.success('已取消下载');
    } catch (error) {
      toast.error('取消下载失败', { description: formatUiError(error) });
    } finally {
      setCancellingUpdate(false);
    }
  };

  const loadDataDirOnDemand = async () => {
    if (cachedDataDir) {
      setDataDir(cachedDataDir);
      return;
    }
    setLoadingDataDir(true);
    try {
      const report = await hostEnvApi.systemDoctor();
      cachedDataDir = report.dataDir;
      setDataDir(report.dataDir);
    } catch (error) {
      toast.error('获取数据目录路径失败', { description: formatUiError(error) });
    } finally {
      setLoadingDataDir(false);
    }
  };

  const openDataDir = async () => {
    try {
      await hostEnvApi.openDataDir();
    } catch (error) {
      toast.error('打开数据目录失败', { description: formatUiError(error) });
    }
  };

  const previewSingleColor = (colorKey: SkinColorKey, hex: string) => {
    const base = pendingOverridesRef.current ?? settings.skinOverrides;
    const nextOverrides: SkinColorOverrides = {
      ...base,
      [resolvedScheme]: {
        ...base?.[resolvedScheme],
        [colorKey]: hex.toLowerCase(),
      },
    };
    pendingOverridesRef.current = nextOverrides;
    failedColorOverridesRef.current = null;
    setPreviewOverrides(nextOverrides);
    setColorSaveStatus('saving');
    previewCleanupRef.current?.();
    previewCleanupRef.current = applyThemePreference(settings.theme ?? 'dark', activeSkinId, nextOverrides, {
      animate: false,
    });

    if (commitTimerRef.current !== null) {
      window.clearTimeout(commitTimerRef.current);
    }
    commitTimerRef.current = window.setTimeout(() => {
      commitTimerRef.current = null;
      void flushPendingColorOverrides();
    }, COLOR_DEBOUNCE_MS);
  };

  const resetSkinOverrides = async (event: MouseEvent<HTMLButtonElement>) => {
    cancelPendingColorPreview();
    const result = await patch(
      'skinOverrides',
      { skinOverrides: {} },
      { animate: true, origin: { x: event.clientX, y: event.clientY } },
    );
    if (!result.ok) return;
    setJsonDraft('');
    toast.success('已恢复当前皮肤默认色板');
  };

  const exportCurrentPaletteJson = async () => {
    const payload = JSON.stringify({ dark: darkPalette, light: lightPalette }, null, 2);
    setJsonDraft(payload);
    const copied = await copyText(payload);
    if (copied) {
      toast.success('已复制当前 12 色皮肤配置到剪贴板');
    } else {
      toast.error('复制失败，请手动从下方输入框复制');
    }
  };

  const applyJsonOverrides = async () => {
    const checked = validateSkinOverridesInput(jsonDraft);
    if (!checked.ok) {
      toast.error('皮肤配置校验失败', { description: checked.error });
      return;
    }
    cancelPendingColorPreview();
    const result = await patch('skinOverrides', { skinOverrides: checked.overrides }, { animate: false });
    if (!result.ok) return;
    if (checked.ignoredKeys.length > 0) {
      toast.warning('已应用合法配色，非配色字段已拦截', {
        description: `皮肤仅允许改色板，已忽略：${checked.ignoredKeys.slice(0, 4).join(', ')}`,
      });
    } else {
      toast.success('已应用自定义配色');
    }
  };

  return (
    <div className="flex flex-col gap-6">
      <div data-setting-id={THEME_META.id} tabIndex={-1} className={settingTargetClass}>
        <SettingsSection title={THEME_META.title} description={THEME_META.description}>
          <ItemGroup>
            <RadioGroup
              aria-label={THEME_META.title}
              value={settings.theme ?? 'dark'}
              disabled={savingKey === 'theme'}
              onValueChange={(value) => {
                const nextTheme = value as ThemePreference;
                if (nextTheme === (settings.theme ?? 'dark')) return;
                const origin = consumeOrigin();
                void patch('theme', { theme: nextTheme }, origin ? { animate: true, origin } : { animate: true });
              }}
              className="grid grid-cols-3 gap-4 px-4 pt-4 pb-3.5"
            >
              {THEME_OPTIONS.map((option) => {
                const active = (settings.theme ?? 'dark') === option.value;
                return (
                  <label
                    key={option.value}
                    data-slot={`theme-option-${option.value}`}
                    data-checked={active ? 'true' : undefined}
                    onPointerDown={recordOrigin}
                    className={cn(
                      'group/choice flex cursor-pointer flex-col items-center gap-2 rounded-[var(--radius-md)] outline-none',
                      savingKey === 'theme' && 'pointer-events-none opacity-[0.42]',
                    )}
                  >
                    <ThemePreviewThumb mode={option.value} darkPalette={darkPalette} lightPalette={lightPalette} />
                    <span className="text-[13px] leading-[18px] font-medium text-foreground">{option.label}</span>
                    <RadioGroupItem
                      value={option.value}
                      aria-label={option.label}
                      className="size-5 data-checked:border-accent-seed data-checked:bg-accent-seed data-checked:text-on-accent"
                    />
                  </label>
                );
              })}
            </RadioGroup>
          </ItemGroup>
        </SettingsSection>
      </div>

      <div data-setting-id={SKIN_META.id} tabIndex={-1} className={settingTargetClass}>
        <SettingsSection
          title={
            <span className="inline-flex items-center gap-2">
              <span>{SKIN_META.title}</span>
              <Badge variant="outline">仅调整配色</Badge>
            </span>
          }
          description={SKIN_META.description}
          actions={
            customized ? (
              <Button size="xs" variant="ghost" onClick={(event) => void resetSkinOverrides(event)}>
                恢复默认色板
              </Button>
            ) : null
          }
        >
          <ItemGroup>
            <RadioGroup
              aria-label={SKIN_META.title}
              data-slot="skin-picker"
              value={activeSkinId}
              disabled={savingKey === 'skin'}
              onValueChange={(value) => {
                const nextSkin = String(value);
                if (nextSkin === activeSkinId && !customized) return;
                cancelPendingColorPreview();
                const origin = consumeOrigin();
                void patch(
                  'skin',
                  { skin: nextSkin, skinOverrides: {} },
                  origin ? { animate: true, origin } : { animate: true },
                );
              }}
              className="grid grid-cols-2 gap-3.5 px-4 pt-4 pb-3.5 sm:grid-cols-4"
            >
              {BUILTIN_SKINS.map((skin) => {
                const active = activeSkinId === skin.id;
                const preview = skin[resolvedScheme];
                return (
                  <label
                    key={skin.id}
                    title={skin.description}
                    data-slot={`skin-option-${skin.id}`}
                    data-checked={active ? 'true' : undefined}
                    onPointerDown={recordOrigin}
                    className={cn(
                      'group/choice flex cursor-pointer flex-col items-center gap-2 rounded-[var(--radius-md)] outline-none',
                      savingKey === 'skin' && 'pointer-events-none opacity-[0.42]',
                    )}
                  >
                    <span
                      aria-hidden
                      className="flex aspect-[1.65] w-full flex-col justify-between overflow-hidden rounded-[var(--radius-md)] border border-border-grouped p-1.5 transition-transform duration-120 ease-out group-active/choice:scale-[0.97]"
                      style={{ backgroundColor: preview.frame }}
                    >
                      <span
                        className="flex flex-1 gap-1 overflow-hidden rounded-[4px] border p-1"
                        style={{ backgroundColor: preview.canvas, borderColor: `${preview.border}66` }}
                      >
                        <span
                          className="flex w-4 flex-col gap-1 rounded-[2px] p-0.5"
                          style={{ backgroundColor: preview.sidebar }}
                        >
                          <span
                            className="block h-1 w-full rounded-full"
                            style={{ backgroundColor: preview.textMuted, opacity: 0.65 }}
                          />
                          <span
                            className="block h-1 w-2/3 rounded-full"
                            style={{ backgroundColor: preview.textMuted, opacity: 0.35 }}
                          />
                        </span>
                        <span className="flex flex-1 flex-col gap-1">
                          <span className="h-1.5 w-6 rounded-full" style={{ backgroundColor: preview.accent }} />
                          <span
                            className="flex-1 rounded-[3px] border"
                            style={{ backgroundColor: preview.surface, borderColor: `${preview.border}55` }}
                          />
                        </span>
                      </span>
                      <span className="mt-1 flex w-full items-center gap-1">
                        {[preview.frame, preview.canvas, preview.surface, preview.accent, preview.text].map(
                          (hex, i) => (
                            <span
                              key={i}
                              className="h-2 flex-1 rounded-[2px] border border-border-strong"
                              style={{ backgroundColor: hex }}
                            />
                          ),
                        )}
                      </span>
                    </span>
                    <span className="text-[13px] leading-[18px] font-medium text-foreground">{skin.name}</span>
                    <RadioGroupItem
                      value={skin.id}
                      aria-label={skin.name}
                      className="size-5 data-checked:border-accent-seed data-checked:bg-accent-seed data-checked:text-on-accent"
                    />
                  </label>
                );
              })}
            </RadioGroup>

            <div data-setting-id={CUSTOMIZER_META.id} tabIndex={-1} className={settingTargetClass}>
              <Collapsible open={customizerOpen} onOpenChange={setCustomizerOpen}>
                <Item size="compact">
                  <ItemContent>
                    <ItemTitle>
                      <Icon name="Palette" className="size-3.5 text-muted-foreground" />
                      <span>
                        {CUSTOMIZER_META.title}（{activeSkinDef.name} · {resolvedScheme === 'dark' ? '深色' : '浅色'}）
                      </span>
                      {customized && <Badge variant="primary-light">已微调</Badge>}
                    </ItemTitle>
                    <ItemDescription>{CUSTOMIZER_META.description}</ItemDescription>
                  </ItemContent>
                  <ItemActions>
                    {colorSaveStatus === 'saving' && (
                      <span data-slot="skin-save-status" className="text-[11px] text-muted-foreground">
                        正在保存…
                      </span>
                    )}
                    {colorSaveStatus === 'saved' && (
                      <span data-slot="skin-save-status" className="text-[11px] text-muted-foreground">
                        已自动保存
                      </span>
                    )}
                    {colorSaveStatus === 'error' && (
                      <button
                        type="button"
                        data-slot="skin-save-retry"
                        onClick={() => void retryFailedColorSave()}
                        className="text-[11px] font-medium text-danger-text hover:underline"
                      >
                        未保存，点击重试
                      </button>
                    )}
                    <CollapsibleTrigger
                      render={<Button size="xs" variant="outline" data-slot="skin-customizer-toggle" />}
                    >
                      {customizerOpen ? '收起色板' : '配置色板'}
                    </CollapsibleTrigger>
                  </ItemActions>
                </Item>

                <CollapsibleContent>
                  <div className="flex flex-col gap-3.5 bg-canvas/50 p-3.5">
                    <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                      {SKIN_COLOR_META.map((field) => {
                        const value = currentPalette[field.key];
                        return (
                          <label
                            key={field.key}
                            className="flex cursor-pointer items-center justify-between gap-2 rounded-[var(--radius-md)] border border-border bg-grouped px-2.5 py-2 hover:bg-surface-hover"
                            title={field.description}
                          >
                            <span className="flex min-w-0 flex-col">
                              <span className="truncate text-[12px] font-medium text-foreground">{field.label}</span>
                              <span className="font-mono text-[10px] uppercase text-muted-foreground">{value}</span>
                            </span>
                            <input
                              type="color"
                              aria-label={`${field.label}色值`}
                              value={value}
                              onChange={(event) => previewSingleColor(field.key, event.target.value)}
                              onBlur={() => void flushPendingColorOverrides()}
                              onPointerUp={() => void flushPendingColorOverrides()}
                              className="h-6 w-7 shrink-0 cursor-pointer rounded-[4px] border border-border-strong bg-transparent p-0"
                            />
                          </label>
                        );
                      })}
                    </div>

                    <div
                      data-setting-id={SKIN_JSON_META.id}
                      tabIndex={-1}
                      className={cn(settingTargetClass, 'flex flex-col gap-2 border-t border-border pt-3')}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[12px] font-medium text-foreground">{SKIN_JSON_META.title}</span>
                        <div className="flex items-center gap-1.5">
                          <Button size="xs" variant="ghost" onClick={() => void exportCurrentPaletteJson()}>
                            <Icon name="Copy" className="size-3.5" /> 复制当前色板
                          </Button>
                          <Button
                            size="xs"
                            variant="outline"
                            disabled={!jsonDraft.trim()}
                            onClick={() => void applyJsonOverrides()}
                          >
                            应用 JSON
                          </Button>
                        </div>
                      </div>
                      <Textarea
                        value={jsonDraft}
                        onChange={(event) => setJsonDraft(event.target.value)}
                        placeholder='{"dark": {"accent": "#22c55e"}, "light": {"accent": "#16a34a"}}'
                        rows={3}
                        className="resize-none font-mono text-[11px]"
                      />
                    </div>
                  </div>
                </CollapsibleContent>
              </Collapsible>
            </div>
          </ItemGroup>
        </SettingsSection>
      </div>

      <SettingsSection title="工作台密度与视图">
        <ItemGroup>
          <Item data-setting-id={COMPACT_TOPBAR_META.id} tabIndex={-1} className={settingTargetClass}>
            <ItemContent>
              <ItemTitle>{COMPACT_TOPBAR_META.title}</ItemTitle>
              <ItemDescription>{COMPACT_TOPBAR_META.description}</ItemDescription>
            </ItemContent>
            <ItemActions>
              <Switch
                aria-label={COMPACT_TOPBAR_META.title}
                checked={Boolean(settings.compactTopbar)}
                disabled={savingKey === 'compactTopbar'}
                onCheckedChange={(checked) => void patch('compactTopbar', { compactTopbar: checked })}
              />
            </ItemActions>
          </Item>

          <Item data-setting-id={PAGE_RADIUS_META.id} tabIndex={-1} className={settingTargetClass}>
            <ItemContent>
              <ItemTitle>{PAGE_RADIUS_META.title}</ItemTitle>
              <ItemDescription>{PAGE_RADIUS_META.description}</ItemDescription>
            </ItemContent>
            <ItemActions>
              <Switch
                aria-label={PAGE_RADIUS_META.title}
                checked={settings.pageBorderRadius ?? true}
                disabled={savingKey === 'pageBorderRadius'}
                onCheckedChange={(checked) => void patch('pageBorderRadius', { pageBorderRadius: checked })}
              />
            </ItemActions>
          </Item>
        </ItemGroup>
      </SettingsSection>

      {envOverrides.length > 0 && (
        <div data-setting-id={ENV_OVERRIDES_META.id} tabIndex={-1} className={settingTargetClass}>
          <SettingsSection
            title={
              <span className="inline-flex items-center gap-2">
                <span>{ENV_OVERRIDES_META.title}</span>
                <Badge variant="warning">
                  {envOverrides.some((ov) => !ov.isInvalid) ? '只读 · 启动参数优先生效' : '存在非法环境变量（已忽略）'}
                </Badge>
              </span>
            }
            description={
              envOverrides.some((ov) => !ov.isInvalid)
                ? '有效启动环境变量（WARREN_*）会锁定对应设置项并优先生效；非法变量将被忽略并保留用户设置值。'
                : '以下启动环境变量格式非法，已被忽略；当前仍按已保存的用户设置值生效。'
            }
          >
            <ItemGroup data-slot="settings-env-overrides">
              {envOverrides.map((ov) => {
                const label = ENV_OVERRIDE_LABEL[ov.setting];
                const storedText = formatSettingValue(ov.setting, settings[ov.setting]);
                const effectiveText = formatEnvOverrideEffective(ov);
                const rawDisplay = ov.rawValue || '""';
                return (
                  <Item key={ov.setting} size="compact" data-invalid={ov.isInvalid ? 'true' : undefined}>
                    <ItemContent>
                      <ItemTitle>
                        <span>{label}</span>
                        <Badge variant="outline" className="font-mono text-[10px]">
                          {ov.envVar}={rawDisplay}
                        </Badge>
                      </ItemTitle>
                      {ov.isInvalid ? (
                        <ItemDescription className="text-warning-text">
                          非法环境变量已被忽略{ov.invalidReason ? `：${ov.invalidReason}` : ''}
                          ；当前仍按已保存的用户值 {storedText} 生效。
                        </ItemDescription>
                      ) : (
                        <ItemDescription>
                          当前生效值：{effectiveText}（已由启动环境变量 {ov.envVar}={rawDisplay} 锁定；已保存的用户值{' '}
                          {storedText} 将在移除该环境变量重启后生效）
                        </ItemDescription>
                      )}
                    </ItemContent>
                    <ItemActions>
                      <Badge variant={ov.isInvalid ? 'warning' : 'secondary'}>
                        {ov.isInvalid ? '已忽略' : '已接管'}
                      </Badge>
                    </ItemActions>
                  </Item>
                );
              })}
            </ItemGroup>
          </SettingsSection>
        </div>
      )}

      <div data-setting-id={UPDATES_META.id} tabIndex={-1} className={settingTargetClass}>
        <SettingsSection
          title={UPDATES_META.title}
          description={UPDATES_META.description}
          actions={
            <Button size="sm" variant="outline" disabled={checking} onClick={() => void checkUpdate()}>
              <Icon name="Refresh" /> {checking ? '检查中…' : '检查更新'}
            </Button>
          }
        >
          <ItemGroup>
            <Item data-setting-id={UPDATE_INTERVAL_META.id} tabIndex={-1} className={settingTargetClass}>
              <ItemContent>
                <ItemTitle>{UPDATE_INTERVAL_META.title}</ItemTitle>
                <ItemDescription>{UPDATE_INTERVAL_META.description}</ItemDescription>
              </ItemContent>
              <ItemActions>
                <Select
                  value={settings.updateInterval ?? '24h'}
                  onValueChange={(value) => void patch('updateInterval', { updateInterval: value as UpdateInterval })}
                >
                  <SelectTrigger className="w-36">
                    <SelectValue>
                      {(value) => UPDATE_INTERVALS.find((item) => item.value === value)?.label ?? '每天'}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    {UPDATE_INTERVALS.map((item) => (
                      <SelectItem key={item.value} value={item.value}>
                        {item.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </ItemActions>
            </Item>
            {(() => {
              const isDownloading = downloading || Boolean(update?.downloading);
              const progressBytes = update?.progressBytes ?? 0;
              const totalBytes = update?.totalBytes;
              const hasTotal = typeof totalBytes === 'number' && Number.isFinite(totalBytes) && totalBytes > 0;
              const percent = hasTotal ? Math.min(100, Math.round((progressBytes / totalBytes) * 100)) : undefined;
              return (
                <Item data-setting-id={UPDATE_VERSION_META.id} tabIndex={-1} className={settingTargetClass}>
                  <ItemContent>
                    <ItemTitle>
                      <span className="sr-only">{UPDATE_VERSION_META.title}</span>
                      <span>Warren {update?.currentVersion ?? '—'}</span>
                      {update?.channel === 'preview' && (
                        <Badge variant="warning" data-slot="app-update-channel-badge">
                          预览构建
                        </Badge>
                      )}
                    </ItemTitle>
                    <ItemDescription>
                      {update?.error
                        ? update.error
                        : isDownloading
                          ? '正在下载更新包…'
                          : update?.available
                            ? `可更新到 ${update.latest?.version}`
                            : update?.checkedAt
                              ? '已是最新'
                              : '尚未检查更新'}
                    </ItemDescription>
                    {!isDownloading && update?.cancelled && (
                      <ItemDescription data-slot="app-update-cancelled">
                        已取消下载（临时文件已清理，可随时重新下载）
                      </ItemDescription>
                    )}
                    {isDownloading && (
                      <div data-slot="app-update-progress" className="mt-1.5 flex w-full max-w-sm flex-col gap-1">
                        <div className="flex items-center justify-between gap-2 text-[11px] tabular-nums text-muted-foreground">
                          <span>
                            {hasTotal
                              ? `${formatBytes(progressBytes)} / ${formatBytes(totalBytes)}`
                              : `已下载 ${formatBytes(progressBytes)}`}
                          </span>
                          {percent !== undefined && <span>{percent}%</span>}
                        </div>
                        <div className="h-1.5 w-full overflow-hidden rounded-full bg-control">
                          <div
                            className={cn(
                              'h-full rounded-full bg-accent-seed transition-all duration-150 motion-reduce:transition-none',
                              !hasTotal && 'w-1/3 animate-pulse',
                            )}
                            style={hasTotal ? { width: `${percent}%` } : undefined}
                          />
                        </div>
                      </div>
                    )}
                    {update?.downloaded && (
                      <ItemDescription className="truncate font-mono">已下载 {update.downloaded.path}</ItemDescription>
                    )}
                  </ItemContent>
                  <ItemActions>
                    {isDownloading ? (
                      <Button
                        size="sm"
                        variant="outline"
                        data-slot="app-update-cancel"
                        disabled={cancellingUpdate}
                        onClick={() => void cancelUpdate()}
                      >
                        {cancellingUpdate ? '取消中…' : '取消下载'}
                      </Button>
                    ) : (
                      update?.available && (
                        <Button size="sm" disabled={!update.latest?.sha256} onClick={() => void downloadUpdate()}>
                          {update.downloaded ? '重新下载' : '下载'}
                        </Button>
                      )
                    )}
                  </ItemActions>
                </Item>
              );
            })()}
          </ItemGroup>
        </SettingsSection>
      </div>

      <div data-setting-id={DATA_DIR_META.id} tabIndex={-1} className={settingTargetClass}>
        <SettingsSection title={DATA_DIR_META.title}>
          <ItemGroup>
            <Item>
              <ItemContent>
                <ItemTitle>数据根目录（WARREN_HOME）</ItemTitle>
                <ItemDescription className="truncate font-mono text-foreground/90">
                  {dataDir || '~/.warren'}
                </ItemDescription>
                <ItemDescription>{DATA_DIR_META.description}</ItemDescription>
              </ItemContent>
              <ItemActions>
                {!dataDir && (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={loadingDataDir}
                    onClick={() => void loadDataDirOnDemand()}
                  >
                    {loadingDataDir ? '读取中…' : '查看实际路径'}
                  </Button>
                )}
                <Button size="sm" variant="outline" onClick={() => void openDataDir()}>
                  <Icon name="FolderOpen" /> 打开目录
                </Button>
              </ItemActions>
            </Item>
          </ItemGroup>
        </SettingsSection>
      </div>
    </div>
  );
}
