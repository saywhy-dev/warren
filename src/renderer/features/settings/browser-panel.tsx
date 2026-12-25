import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Icon } from '@/components/icons';
import { Button, IconButton } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemTitle,
  SettingsSection,
} from '@/components/ui/item-group';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { formatUiError } from '@/lib/labels';
import { cn } from '@/lib/utils';
import { setSettingsSection } from '@/state/navigation-store';
import { pluginActions, usePluginState } from '@/state/plugin-store';
import { getSettingMeta, settingTargetClass } from './settings-registry';
import type { DevToolsDockMode, DomainPref, ViewportPresetId } from '@shared/types';
import { hostEnvApi } from '@/lib/host-bridge';

const DOCK_META = getSettingMeta('browser.devtools-dock');
const VIEWPORT_META = getSettingMeta('browser.devtools-viewport');
const MEMORY_SHORTCUT_META = getSettingMeta('browser.memory-shortcut');
const DOMAIN_PREFS_META = getSettingMeta('browser.domain-prefs');
const URL_HISTORY_META = getSettingMeta('browser.url-history');

const DOCK_LABELS: Record<DevToolsDockMode, string> = {
  right: '右侧停靠（默认）',
  bottom: '底部停靠',
  detach: '独立窗口',
};

const VIEWPORT_LABELS: Record<ViewportPresetId, string> = {
  auto: '自适应舞台尺寸（默认）',
  'desktop-1440': '桌面 · 1440×900',
  'laptop-1280': '笔电 · 1280×800',
  'mobile-390': '手机 · 390×844',
};

interface BrowserPanelProps {
  /** 是否处于当前可见设置分节；false 时暂停订阅与拉取，切回 true 时按需刷新。 */
  active?: boolean;
}

export function BrowserPanel({ active = true }: BrowserPanelProps = {}) {
  const { settings } = usePluginState();
  const [domainPrefs, setDomainPrefs] = useState<DomainPref[]>([]);
  const [domainFilter, setDomainFilter] = useState('');
  const [clearingHistory, setClearingHistory] = useState(false);

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    const pull = () => {
      void hostEnvApi
        .domainPrefs()
        .then((list) => {
          if (!cancelled) setDomainPrefs(list);
        })
        .catch((error) => {
          console.warn('[browser-panel] 拉取按域偏好失败:', formatUiError(error));
        });
    };
    pull();
    const unsub = hostEnvApi.onAppInvalidated((event) => {
      if (event.scope === 'domainPrefs') pull();
    });
    return () => {
      cancelled = true;
      unsub();
    };
  }, [active]);

  const save = async (patch: Parameters<typeof pluginActions.setSettings>[0]) => {
    try {
      await pluginActions.setSettings(patch);
    } catch (error) {
      toast.error('保存浏览器设置失败', {
        description: formatUiError(error),
      });
    }
  };

  const clearPref = async (envId: string, origin: string) => {
    try {
      await hostEnvApi.clearDomainPref(envId, origin);
      setDomainPrefs((prev) => prev.filter((item) => !(item.envId === envId && item.origin === origin)));
    } catch (error) {
      toast.error('清除按域偏好失败', {
        description: formatUiError(error),
      });
    }
  };

  const clearHistory = async () => {
    const confirmed = await hostEnvApi.openOverlay<boolean>({
      kind: 'confirm',
      title: '清理全部地址输入历史？',
      description: '将清空跨环境的地址栏输入联想记录，此操作不可撤销。',
      confirmLabel: '清理',
      destructive: true,
    });
    if (!confirmed) return;

    setClearingHistory(true);
    try {
      const { cleared } = await hostEnvApi.clearUrlHistory();
      toast.success(`已清理 ${cleared} 条地址输入历史`);
    } catch (error) {
      toast.error('清理地址历史失败', {
        description: formatUiError(error),
      });
    } finally {
      setClearingHistory(false);
    }
  };

  const normalizedFilter = domainFilter.trim().toLowerCase();
  const filteredDomainPrefs = normalizedFilter
    ? domainPrefs.filter(
        (pref) =>
          pref.origin.toLowerCase().includes(normalizedFilter) || pref.envId.toLowerCase().includes(normalizedFilter),
      )
    : domainPrefs;

  return (
    <div className="flex flex-col gap-6">
      <SettingsSection title="开发者工具与默认视口">
        <ItemGroup>
          <div className="grid grid-cols-1 gap-4 p-4 sm:grid-cols-2">
            <div
              data-setting-id={DOCK_META.id}
              tabIndex={-1}
              className={cn(settingTargetClass, 'flex flex-col gap-1.5')}
            >
              <span className="text-xs font-medium">{DOCK_META.title}</span>
              <Select
                value={settings.devtoolsDefaultDock ?? 'right'}
                onValueChange={(value) => void save({ devtoolsDefaultDock: value as DevToolsDockMode })}
              >
                <SelectTrigger data-slot="devtools-default-dock">
                  <SelectValue>{(value) => DOCK_LABELS[value as DevToolsDockMode] ?? String(value)}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {(Object.keys(DOCK_LABELS) as DevToolsDockMode[]).map((key) => (
                    <SelectItem key={key} value={key}>
                      {DOCK_LABELS[key]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <span className="text-[11px] text-muted-foreground">{DOCK_META.description}</span>
            </div>

            <div
              data-setting-id={VIEWPORT_META.id}
              tabIndex={-1}
              className={cn(settingTargetClass, 'flex flex-col gap-1.5')}
            >
              <span className="text-xs font-medium">{VIEWPORT_META.title}</span>
              <Select
                value={settings.devtoolsDefaultViewport ?? 'auto'}
                onValueChange={(value) => void save({ devtoolsDefaultViewport: value as ViewportPresetId })}
              >
                <SelectTrigger data-slot="devtools-default-viewport">
                  <SelectValue>{(value) => VIEWPORT_LABELS[value as ViewportPresetId] ?? String(value)}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {(Object.keys(VIEWPORT_LABELS) as ViewportPresetId[]).map((key) => (
                    <SelectItem key={key} value={key}>
                      {VIEWPORT_LABELS[key]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <span className="text-[11px] text-muted-foreground">{VIEWPORT_META.description}</span>
            </div>
          </div>

          <Item data-setting-id={MEMORY_SHORTCUT_META.id} tabIndex={-1} className={settingTargetClass} size="compact">
            <ItemContent>
              <ItemTitle>{MEMORY_SHORTCUT_META.title}</ItemTitle>
              <ItemDescription>{MEMORY_SHORTCUT_META.description}</ItemDescription>
            </ItemContent>
            <ItemActions>
              <Button size="sm" variant="outline" onClick={() => setSettingsSection('memory')}>
                前往性能与内存
              </Button>
            </ItemActions>
          </Item>
        </ItemGroup>
      </SettingsSection>

      <div data-setting-id={DOMAIN_PREFS_META.id} tabIndex={-1} className={settingTargetClass}>
        <SettingsSection
          title={
            <span className="tabular-nums">
              {DOMAIN_PREFS_META.title}（{domainPrefs.length}）
            </span>
          }
          description={DOMAIN_PREFS_META.description}
        >
          <ItemGroup>
            {domainPrefs.length === 0 ? (
              <Item size="compact">
                <ItemContent>
                  <ItemDescription>还没有保存按域缩放或视口记录。</ItemDescription>
                </ItemContent>
              </Item>
            ) : (
              <>
                <div className="px-4 py-2.5">
                  <Input
                    size="sm"
                    value={domainFilter}
                    onChange={(event) => setDomainFilter(event.target.value)}
                    placeholder="按域名或环境筛选…"
                    aria-label="筛选按域浏览偏好"
                  />
                </div>
                {filteredDomainPrefs.length === 0 ? (
                  <Item size="compact">
                    <ItemContent>
                      <ItemDescription>没有匹配的站点记录。</ItemDescription>
                    </ItemContent>
                    <ItemActions>
                      <Button size="xs" variant="ghost" onClick={() => setDomainFilter('')}>
                        清空筛选
                      </Button>
                    </ItemActions>
                  </Item>
                ) : (
                  <div className="flex max-h-56 flex-col divide-y divide-border overflow-y-auto">
                    {filteredDomainPrefs.map((pref) => (
                      <div
                        key={`${pref.envId}:${pref.origin}`}
                        className="flex min-w-0 items-center gap-2 px-4 py-2 text-xs"
                      >
                        <span
                          className="max-w-[120px] shrink-0 truncate font-mono text-muted-foreground"
                          title={pref.envId}
                        >
                          {pref.envId}
                        </span>
                        <span className="min-w-0 flex-1 truncate font-mono" title={pref.origin}>
                          {pref.origin}
                        </span>
                        <span className="shrink-0 text-muted-foreground tabular-nums">
                          {Math.round(pref.zoomFactor * 100)}%
                          {pref.viewportPreset
                            ? ` · ${VIEWPORT_LABELS[pref.viewportPreset] ?? pref.viewportPreset}`
                            : ''}
                        </span>
                        <IconButton
                          title="清除此偏好"
                          aria-label={`清除 ${pref.origin}`}
                          onClick={() => void clearPref(pref.envId, pref.origin)}
                        >
                          <Icon name="Trash" />
                        </IconButton>
                      </div>
                    ))}
                  </div>
                )}
              </>
            )}
          </ItemGroup>
        </SettingsSection>
      </div>

      <div data-setting-id={URL_HISTORY_META.id} tabIndex={-1} className={settingTargetClass}>
        <SettingsSection title={URL_HISTORY_META.title}>
          <ItemGroup>
            <Item>
              <ItemContent>
                <ItemTitle>{URL_HISTORY_META.title}</ItemTitle>
                <ItemDescription>{URL_HISTORY_META.description}</ItemDescription>
              </ItemContent>
              <ItemActions>
                <Button size="sm" variant="outline" disabled={clearingHistory} onClick={() => void clearHistory()}>
                  <Icon name="Trash" /> {clearingHistory ? '清理中…' : '清理全部历史'}
                </Button>
              </ItemActions>
            </Item>
          </ItemGroup>
        </SettingsSection>
      </div>
    </div>
  );
}
