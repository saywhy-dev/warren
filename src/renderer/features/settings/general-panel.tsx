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
import type { AppSettings, AppUpdateStatus, SettingsEnvOverride, ThemePreference, UpdateInterval } from '@shared/types';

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
  maxRunning: '并发运行环境上限',
  idleHibernateMinutes: '后台环境闲置休眠',
  leaseTtlMs: 'Agent Lease 默认租约时长',
};

const COLOR_DEBOUNCE_MS = 300;
let cachedDataDir = '';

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

export function GeneralPanel() {
  const { settings } = usePluginState();
  const resolvedScheme = useResolvedTheme();
  const [dataDir, setDataDir] = useState<string>(() => cachedDataDir);
  const [loadingDataDir, setLoadingDataDir] = useState(false);
  const [savingKey, setSavingKey] = useState<string>();
  const [customizerOpen, setCustomizerOpen] = useState(false);
  const [jsonDraft, setJsonDraft] = useState('');
  const [previewOverrides, setPreviewOverrides] = useState<SkinColorOverrides | null>(null);
  const [envOverrides, setEnvOverrides] = useState<SettingsEnvOverride[]>([]);
  const [update, setUpdate] = useState<AppUpdateStatus>();
  const [checking, setChecking] = useState(false);
  const [downloading, setDownloading] = useState(false);

  const lastOriginRef = useRef<{ x: number; y: number } | undefined>(undefined);
  const lastCommittedSettingsRef = useRef<AppSettings>(settings);
  const pendingOverridesRef = useRef<SkinColorOverrides | null>(null);
  const commitTimerRef = useRef<number | null>(null);
  const colorSaveSeqRef = useRef(0);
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
    void window.envApi
      .appUpdateStatus()
      .then((status) => {
        if (!cancelled && status) setUpdate(status);
      })
      .catch((error) => {
        console.warn('[general-panel] 读取应用版本失败:', formatUiError(error));
      });

    const readEnvOverrides = window.envApi.settingsEnvOverrides;
    if (typeof readEnvOverrides === 'function') {
      void readEnvOverrides()
        .then((list) => {
          if (!cancelled && Array.isArray(list)) setEnvOverrides(list);
        })
        .catch((error) => {
          console.warn('[general-panel] 读取环境变量接管项失败:', formatUiError(error));
        });
    }

    return () => {
      cancelled = true;
    };
  }, []);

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
    previewCleanupRef.current?.();
    previewCleanupRef.current = null;
    setPreviewOverrides(null);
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
    try {
      const saved = await pluginActions.setSettings({ skinOverrides: toSave }, { animate: false });
      lastCommittedSettingsRef.current = saved;
      if (seq === colorSaveSeqRef.current) {
        setPreviewOverrides(null);
      }
    } catch (error) {
      if (seq === colorSaveSeqRef.current) {
        setPreviewOverrides(null);
        rollbackToCommittedTheme();
      }
      toast.error('保存配色失败', { description: formatUiError(error) });
    }
  }, [rollbackToCommittedTheme]);

  const checkUpdate = async () => {
    setChecking(true);
    try {
      setUpdate(await window.envApi.appCheckUpdate());
      await window.envApi.pluginCheckUpdates();
    } catch (error) {
      toast.error('检查更新失败', { description: formatUiError(error) });
    } finally {
      setChecking(false);
    }
  };

  const downloadUpdate = async () => {
    setDownloading(true);
    try {
      const next = await window.envApi.appDownloadUpdate();
      setUpdate(next);
      if (next.downloaded) toast.success('安装包已下载并校验', { description: next.downloaded.path });
      else if (next.error) toast.error('下载更新失败', { description: next.error });
    } catch (error) {
      toast.error('下载更新失败', { description: formatUiError(error) });
    } finally {
      setDownloading(false);
    }
  };

  const loadDataDirOnDemand = async () => {
    if (cachedDataDir) {
      setDataDir(cachedDataDir);
      return;
    }
    setLoadingDataDir(true);
    try {
      const report = await window.envApi.systemDoctor();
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
      await window.envApi.openDataDir();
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
    setPreviewOverrides(nextOverrides);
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
      <SettingsSection title="外观模式" description="深浅模式将在主工作台、浮层对话框与悬浮窗卡片间实时同步。">
        <ItemGroup>
          <RadioGroup
            aria-label="外观模式"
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

      <SettingsSection
        title={
          <span className="inline-flex items-center gap-2">
            <span>配色皮肤</span>
            <Badge variant="outline">仅色板可配 · 结构规范锁定</Badge>
          </span>
        }
        description="皮肤层独立可抽离，仅替换 12 色色板；控件尺寸、圆角、字号与动效均由基础 Token 统一锁定。"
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
            aria-label="配色皮肤"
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
                      {[preview.frame, preview.canvas, preview.surface, preview.accent, preview.text].map((hex, i) => (
                        <span
                          key={i}
                          className="h-2 flex-1 rounded-[2px] border border-border-strong"
                          style={{ backgroundColor: hex }}
                        />
                      ))}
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

          <Collapsible open={customizerOpen} onOpenChange={setCustomizerOpen}>
            <Item size="compact">
              <ItemContent>
                <ItemTitle>
                  <Icon name="Palette" className="size-3.5 text-muted-foreground" />
                  <span>
                    自定义色板微调（当前：{activeSkinDef.name} · {resolvedScheme === 'dark' ? '深色' : '浅色'}）
                  </span>
                  {customized && <Badge variant="primary-light">已微调</Badge>}
                </ItemTitle>
                <ItemDescription>
                  拖动取色器实时预览，松手或停止 300ms 后自动落盘；自动拦截任何非颜色 Token。
                </ItemDescription>
              </ItemContent>
              <ItemActions>
                <CollapsibleTrigger render={<Button size="xs" variant="outline" data-slot="skin-customizer-toggle" />}>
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

                <div className="flex flex-col gap-2 border-t border-border pt-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[12px] font-medium text-foreground">配色 JSON 导入 / 导出</span>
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
        </ItemGroup>
      </SettingsSection>

      <SettingsSection title="工作台密度与视图">
        <ItemGroup>
          <Item>
            <ItemContent>
              <ItemTitle>紧凑顶栏密度</ItemTitle>
              <ItemDescription>降低顶栏与地址栏高度至 34px，为网页留出更多纵向可视区。</ItemDescription>
            </ItemContent>
            <ItemActions>
              <Switch
                aria-label="紧凑顶栏密度"
                checked={Boolean(settings.compactTopbar)}
                disabled={savingKey === 'compactTopbar'}
                onCheckedChange={(checked) => void patch('compactTopbar', { compactTopbar: checked })}
              />
            </ItemActions>
          </Item>

          <Item>
            <ItemContent>
              <ItemTitle>网页与 DevTools 视图圆角</ItemTitle>
              <ItemDescription>为原生网页与开发者工具应用 8px 圆角裁切，与主卡片边缘和谐贴合。</ItemDescription>
            </ItemContent>
            <ItemActions>
              <Switch
                aria-label="网页与 DevTools 视图圆角"
                checked={settings.pageBorderRadius ?? true}
                disabled={savingKey === 'pageBorderRadius'}
                onCheckedChange={(checked) => void patch('pageBorderRadius', { pageBorderRadius: checked })}
              />
            </ItemActions>
          </Item>
        </ItemGroup>
      </SettingsSection>

      {envOverrides.length > 0 && (
        <SettingsSection
          title={
            <span className="inline-flex items-center gap-2">
              <span>环境变量接管项</span>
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
                    <Badge variant={ov.isInvalid ? 'warning' : 'secondary'}>{ov.isInvalid ? '已忽略' : '已接管'}</Badge>
                  </ItemActions>
                </Item>
              );
            })}
          </ItemGroup>
        </SettingsSection>
      )}

      <SettingsSection
        title="更新"
        description="应用检查 GitHub Release，插件检查各自安装源。下载包仅保存到数据目录，不在运行时替换自身。"
        actions={
          <Button size="sm" variant="outline" disabled={checking} onClick={() => void checkUpdate()}>
            <Icon name="Refresh" /> {checking ? '检查中…' : '检查更新'}
          </Button>
        }
      >
        <ItemGroup>
          <Item>
            <ItemContent>
              <ItemTitle>自动检查</ItemTitle>
              <ItemDescription>关闭后仅在手动点击「检查更新」时查询。开发态不自动检查。</ItemDescription>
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
          <Item>
            <ItemContent>
              <ItemTitle>Warren {update?.currentVersion ?? '—'}</ItemTitle>
              <ItemDescription>
                {update?.error
                  ? update.error
                  : update?.available
                    ? `可更新到 ${update.latest?.version}`
                    : update?.checkedAt
                      ? '已是最新'
                      : '尚未检查更新'}
              </ItemDescription>
              {update?.downloaded && (
                <ItemDescription className="truncate font-mono">已下载 {update.downloaded.path}</ItemDescription>
              )}
            </ItemContent>
            <ItemActions>
              {update?.available && (
                <Button
                  size="sm"
                  disabled={downloading || !update.latest?.sha256}
                  onClick={() => void downloadUpdate()}
                >
                  {downloading ? '下载中…' : update.downloaded ? '重新下载' : '下载'}
                </Button>
              )}
            </ItemActions>
          </Item>
        </ItemGroup>
      </SettingsSection>

      <SettingsSection title="本地数据目录">
        <ItemGroup>
          <Item>
            <ItemContent>
              <ItemTitle>数据根目录（WARREN_HOME）</ItemTitle>
              <ItemDescription className="truncate font-mono text-foreground/90">
                {dataDir || '~/.warren'}
              </ItemDescription>
              <ItemDescription>保存隔离环境 Session、SQLite 与插件数据。</ItemDescription>
            </ItemContent>
            <ItemActions>
              {!dataDir && (
                <Button size="sm" variant="ghost" disabled={loadingDataDir} onClick={() => void loadDataDirOnDemand()}>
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
  );
}
