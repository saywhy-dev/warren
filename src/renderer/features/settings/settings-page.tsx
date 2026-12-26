import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { PluginSurfaceHost } from '@/app/plugin-surfaces';
import { PluginBrandGlyph } from '@/components/identity-glyphs';
import { Icon, type IconName } from '@/components/icons';
import { Badge } from '@/components/ui/badge';
import { Button, IconButton } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { PluginsPanel } from '@/features/plugins/plugins-panel';
import { AgentPanel } from '@/features/settings/agent-panel';
import { ApprovalPanel } from '@/features/settings/approval-panel';
import { BrowserPanel } from '@/features/settings/browser-panel';
import { DiagnosticsPanel } from '@/features/settings/diagnostics-panel';
import { GeneralPanel } from '@/features/settings/general-panel';
import { MemoryPanel } from '@/features/settings/memory-panel';
import {
  BUILTIN_SECTION_TITLES,
  getSettingMeta,
  searchSettingsControls,
  settingTargetClass,
  type SettingAdvancedGroup,
} from '@/features/settings/settings-registry';
import type { PluginSettingsSection } from '@/lib/plugin-sdk-types';
import { cn, isImeEvent } from '@/lib/utils';
import { setSettingsQuery, useNavigationState, type SettingsSection } from '@/state/navigation-store';
import { cardSurfaceClass } from '@/theme/surface';
import type { Environment, InstalledPlugin, PageKey, SpaceId, SpaceLayoutMode } from '@shared/types';
import { hostEnvApi } from '@/lib/host-bridge';

export type { SettingsSection };

const SECTION_TRIGGER_CLASS =
  'min-h-8 h-auto! flex-none justify-start gap-2 px-3 py-1.5 text-left text-[13px] data-active:bg-surface-selected! data-active:hover:bg-surface-selected! dark:data-active:bg-control-hover! dark:data-active:hover:bg-control-hover! [&>svg]:text-muted-foreground hover:[&>svg]:text-foreground data-active:[&>svg]:text-foreground';

const HIGHLIGHT_DURATION_MS = 2400;

const FOCUSABLE_SELECTOR = [
  'button:not([disabled]):not([aria-disabled="true"])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[role="radio"]:not([aria-disabled="true"])',
  '[role="switch"]:not([aria-disabled="true"])',
  '[role="combobox"]:not([aria-disabled="true"])',
  'a[href]',
  'summary',
].join(', ');

const PLUGINS_META = getSettingMeta('plugins.manager');

interface SectionRenderContext {
  active: boolean;
  onChanged: () => void;
  plugins: InstalledPlugin[];
  pluginErrors: Array<{ pluginId: string; message: string }>;
  pluginLoadError: string | null;
  environments: Environment[];
  expandPaletteNonce: number | null;
  expandMemoryNonce: number | null;
  onEnvOverridesChange: (hasAny: boolean) => void;
}

interface SectionDescriptor {
  id: SettingsSection;
  group: '界面与浏览' | '自动化与安全' | '扩展与维护';
  title: string;
  subtitle: string;
  icon: IconName;
  pluginSection?: PluginSettingsSection;
  render: (ctx: SectionRenderContext) => ReactNode;
}

const BUILTIN_SECTIONS: SectionDescriptor[] = [
  {
    id: 'general',
    group: '界面与浏览',
    title: BUILTIN_SECTION_TITLES.general,
    subtitle: '切换深浅模式与配色皮肤、调整顶栏密度与视图圆角、检查更新与管理数据目录。',
    icon: 'Sliders',
    render: ({ expandPaletteNonce, onEnvOverridesChange }) => (
      <GeneralPanel expandPaletteNonce={expandPaletteNonce} onEnvOverridesChange={onEnvOverridesChange} />
    ),
  },
  {
    id: 'browser',
    group: '界面与浏览',
    title: BUILTIN_SECTION_TITLES.browser,
    subtitle: '设置开发者工具默认停靠方式、默认视口以及按域偏好与地址历史。',
    icon: 'Code',
    render: ({ active }) => <BrowserPanel active={active} />,
  },
  {
    id: 'memory',
    group: '界面与浏览',
    title: BUILTIN_SECTION_TITLES.memory,
    subtitle: '查看按进程去重的内存占用、按环境或标签休眠、配置自动回收与并发上限。',
    icon: 'Zap',
    render: ({ active, expandMemoryNonce }) => <MemoryPanel active={active} expandAdvancedNonce={expandMemoryNonce} />,
  },
  {
    id: 'agent',
    group: '自动化与安全',
    title: BUILTIN_SECTION_TITLES.agent,
    subtitle: '配置允许 AI 何时接管页面、单次控制权保留时长、舞台控制胶囊与 Skill 同步。',
    icon: 'Robot',
    render: ({ environments }) => (
      <div className="flex flex-col gap-5">
        <ApprovalPanel environments={environments} />
        <AgentPanel />
      </div>
    ),
  },
  {
    id: 'plugins',
    group: '扩展与维护',
    title: BUILTIN_SECTION_TITLES.plugins,
    subtitle: '安装、启停、重载插件，批准待确认权限，检索插件运行日志。',
    icon: 'Plug',
    render: ({ onChanged, plugins, pluginErrors, pluginLoadError }) => (
      <div data-setting-id={PLUGINS_META.id} tabIndex={-1} className={settingTargetClass}>
        <span className="sr-only">{PLUGINS_META.title}</span>
        <PluginsPanel onChanged={onChanged} plugins={plugins} pluginErrors={pluginErrors} loadError={pluginLoadError} />
      </div>
    ),
  },
  {
    id: 'diagnostics',
    group: '扩展与维护',
    title: BUILTIN_SECTION_TITLES.diagnostics,
    subtitle: '执行全局健康自检（Doctor）、导出脱敏报告、查看运行时与数据目录。',
    icon: 'Activity',
    render: ({ active }) => <DiagnosticsPanel active={active} />,
  },
];

const GROUP_ORDER: Array<SectionDescriptor['group']> = ['界面与浏览', '自动化与安全', '扩展与维护'];

interface SearchOriginSnapshot {
  prevSection: SettingsSection;
  prevScrollTop: number;
  prevFocusSettingId: string | null;
}

interface PendingJump {
  kind: 'control' | 'plugin';
  id: string;
  section: SettingsSection;
  intentId: number;
}

interface UnifiedSearchResult {
  key: string;
  kind: 'control' | 'plugin';
  id: string;
  section: SettingsSection;
  sectionTitle: string;
  title: string;
  description: string;
  advancedGroup?: SettingAdvancedGroup;
}

function findBySettingId(root: HTMLElement | null, id: string): HTMLElement | null {
  if (!root) return null;
  const escaped = id.replace(/["\\]/g, '\\$&');
  return root.querySelector<HTMLElement>(`[data-setting-id="${escaped}"]`);
}

const SettingsSectionPanel = memo(function SettingsSectionPanel({
  descriptor,
  renderCtx,
  active,
}: {
  descriptor: SectionDescriptor;
  renderCtx: Omit<SectionRenderContext, 'active'>;
  active: boolean;
}) {
  const content = descriptor.render({ ...renderCtx, active });
  return descriptor.pluginSection ? (
    <div data-slot="settings-plugin-panel" tabIndex={-1} className="outline-none">
      {content}
    </div>
  ) : (
    content
  );
});

interface Props {
  section: SettingsSection;
  onSectionChange: (section: SettingsSection) => void;
  onChanged: () => void;
  onClose?: () => void;
  pluginSections?: PluginSettingsSection[];
  pluginErrors?: Array<{ pluginId: string; message: string }>;
  pluginLoadError?: string | null;
  plugins?: InstalledPlugin[];
  environments?: Environment[];
  activeEnvironmentId?: string;
  activeSpace?: SpaceId;
  activeTabId?: string;
  activeDocumentVersion?: number;
  activePageKey?: PageKey;
  layoutMode?: SpaceLayoutMode;
}

export function SettingsPage({
  section,
  onSectionChange,
  onChanged,
  onClose,
  pluginSections = [],
  pluginErrors = [],
  pluginLoadError = null,
  plugins = [],
  environments = [],
  activeEnvironmentId,
  activeSpace,
  activeTabId,
  activeDocumentVersion,
  activePageKey,
  layoutMode,
}: Props) {
  const { settingsQuery } = useNavigationState();
  const pageRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const prevSnapshotRef = useRef<SearchOriginSnapshot | null>(null);
  const jumpIntentSeqRef = useRef(0);
  const highlightTimerRef = useRef<number | null>(null);
  const rafRef = useRef<number | null>(null);
  const highlightedElRef = useRef<HTMLElement | null>(null);

  const [hasEnvOverrides, setHasEnvOverrides] = useState(false);
  const [activeResultIndex, setActiveResultIndex] = useState(0);
  const [pendingJump, setPendingJump] = useState<PendingJump | null>(null);
  const [restoreOriginState, setRestoreOriginState] = useState<{
    scrollTop: number;
    focusSettingId: string | null;
    restoreTarget: 'search' | 'origin';
    nonce: number;
  } | null>(null);
  const [paletteExpandNonce, setPaletteExpandNonce] = useState<number | null>(null);
  const [memoryExpandNonce, setMemoryExpandNonce] = useState<number | null>(null);
  const expandCounterRef = useRef(0);
  const restoreCounterRef = useRef(0);

  const clearHighlightDom = useCallback(() => {
    if (highlightTimerRef.current !== null) {
      window.clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = null;
    }
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (highlightedElRef.current) {
      highlightedElRef.current.removeAttribute('data-highlighted');
      highlightedElRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      clearHighlightDom();
    };
  }, [clearHighlightDom]);

  // 冷启动停留在非「通用与外观」分区时也主动查询环境变量接管状态，确保搜索可直接命中 general.env-overrides
  useEffect(() => {
    let cancelled = false;
    const readEnvOverrides = hostEnvApi.settingsEnvOverrides;
    if (typeof readEnvOverrides !== 'function') return;
    void readEnvOverrides()
      .then((list) => {
        if (!cancelled && Array.isArray(list)) {
          setHasEnvOverrides(list.length > 0);
        }
      })
      .catch((error) => {
        console.warn(
          '[settings-page] 初始化环境变量接管状态失败:',
          error instanceof Error ? error.message : String(error),
        );
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const allSections = useMemo<SectionDescriptor[]>(() => {
    const dynamic: SectionDescriptor[] = pluginSections.map((pluginSection) => ({
      id: `plugin:${pluginSection.pluginId}:${pluginSection.id}`,
      group: '扩展与维护',
      title: pluginSection.title,
      subtitle: pluginSection.description || `扩展「${pluginSection.pluginId}」专属配置`,
      icon: 'Plug',
      pluginSection,
      render: () => (
        <PluginSurfaceHost
          pluginId={pluginSection.pluginId}
          title={pluginSection.title}
          Component={pluginSection.component}
          props={{
            pluginId: pluginSection.pluginId,
            ...(activeEnvironmentId ? { environmentId: activeEnvironmentId } : {}),
            ...(activeSpace ? { space: activeSpace } : {}),
            ...(activeTabId ? { tabId: activeTabId } : {}),
            ...(activeDocumentVersion !== undefined ? { documentVersion: activeDocumentVersion } : {}),
            ...(activePageKey ? { pageKey: activePageKey } : {}),
            ...(layoutMode ? { layoutMode } : {}),
          }}
        />
      ),
    }));
    const list = [...BUILTIN_SECTIONS];
    const idx = list.findIndex((item) => item.id === 'plugins');
    list.splice(idx + 1, 0, ...dynamic);
    return list;
  }, [pluginSections, activeEnvironmentId, activeSpace, activeTabId, activeDocumentVersion, activePageKey, layoutMode]);

  const effectiveSection = allSections.some((item) => item.id === section) ? section : (allSections[0]?.id ?? section);

  const trimmedQuery = settingsQuery.trim();
  const normalizedQuery = trimmedQuery.toLowerCase();

  const availableOptionalIds = useMemo(() => {
    const set = new Set<string>();
    if (hasEnvOverrides) set.add('general.env-overrides');
    return set;
  }, [hasEnvOverrides]);

  const unifiedResults = useMemo<UnifiedSearchResult[]>(() => {
    if (!trimmedQuery) return [];
    const controlMatches = searchSettingsControls(trimmedQuery, { availableOptionalIds }).map<UnifiedSearchResult>(
      ({ item, sectionTitle }) => ({
        key: `control:${item.id}`,
        kind: 'control',
        id: item.id,
        section: item.section,
        sectionTitle,
        title: item.title,
        description: item.description,
        advancedGroup: item.advancedGroup,
      }),
    );

    const pluginMatches: UnifiedSearchResult[] = [];
    for (const pluginSection of pluginSections) {
      const desc = pluginSection.description || `扩展「${pluginSection.pluginId}」专属配置`;
      const hay = `${pluginSection.pluginId} ${pluginSection.title} ${desc} 插件 扩展`.toLowerCase();
      if (hay.includes(normalizedQuery)) {
        const secId: SettingsSection = `plugin:${pluginSection.pluginId}:${pluginSection.id}`;
        pluginMatches.push({
          key: `plugin:${secId}`,
          kind: 'plugin',
          id: secId,
          section: secId,
          sectionTitle: BUILTIN_SECTION_TITLES.plugins,
          title: pluginSection.title,
          description: desc,
        });
      }
    }

    return [...controlMatches, ...pluginMatches];
  }, [trimmedQuery, normalizedQuery, availableOptionalIds, pluginSections]);

  const filteredSections = useMemo(() => {
    if (!trimmedQuery) return allSections;
    const matchedSectionIds = new Set(unifiedResults.map((entry) => entry.section));
    return allSections.filter((item) => matchedSectionIds.has(item.id));
  }, [allSections, trimmedQuery, unifiedResults]);

  const clampedActiveIndex =
    unifiedResults.length === 0 ? -1 : Math.min(Math.max(activeResultIndex, 0), unifiedResults.length - 1);

  const [visitedSections, setVisitedSections] = useState<ReadonlySet<SettingsSection>>(
    () => new Set([effectiveSection]),
  );
  if (!visitedSections.has(effectiveSection)) {
    const next = new Set(visitedSections);
    next.add(effectiveSection);
    setVisitedSections(next);
  }

  const captureOriginIfNeeded = useCallback(() => {
    if (prevSnapshotRef.current) return;
    const activeEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const focusedSetting = activeEl?.closest<HTMLElement>('[data-setting-id]')?.getAttribute('data-setting-id') ?? null;
    prevSnapshotRef.current = {
      prevSection: effectiveSection,
      prevScrollTop: scrollContainerRef.current?.scrollTop ?? 0,
      prevFocusSettingId: focusedSetting,
    };
  }, [effectiveSection]);

  const clearSearch = useCallback(
    (restoreTarget: 'search' | 'origin' = 'origin') => {
      jumpIntentSeqRef.current += 1;
      clearHighlightDom();
      setPendingJump(null);
      setActiveResultIndex(0);
      setSettingsQuery('');

      const origin = prevSnapshotRef.current;
      prevSnapshotRef.current = null;
      if (origin) {
        if (origin.prevSection !== effectiveSection) {
          onSectionChange(origin.prevSection);
        }
        restoreCounterRef.current += 1;
        setRestoreOriginState({
          scrollTop: origin.prevScrollTop,
          focusSettingId: origin.prevFocusSettingId,
          restoreTarget,
          nonce: restoreCounterRef.current,
        });
      } else if (restoreTarget === 'search') {
        searchRef.current?.focus();
      }
    },
    [clearHighlightDom, effectiveSection, onSectionChange],
  );

  const selectSearchResult = useCallback(
    (entry: UnifiedSearchResult) => {
      jumpIntentSeqRef.current += 1;
      const intentId = jumpIntentSeqRef.current;
      clearHighlightDom();

      if (entry.advancedGroup === 'custom-palette') {
        expandCounterRef.current += 1;
        setPaletteExpandNonce(expandCounterRef.current);
      } else if (entry.advancedGroup === 'memory-advanced') {
        expandCounterRef.current += 1;
        setMemoryExpandNonce(expandCounterRef.current);
      }

      setRestoreOriginState(null);
      setPendingJump({
        kind: entry.kind,
        id: entry.id,
        section: entry.section,
        intentId,
      });

      if (entry.section !== effectiveSection) {
        onSectionChange(entry.section);
      }
    },
    [clearHighlightDom, effectiveSection, onSectionChange],
  );

  useEffect(() => {
    if (!pendingJump || pendingJump.section !== effectiveSection) return;
    if (pendingJump.intentId !== jumpIntentSeqRef.current) return;

    const applyFocusAndHighlight = (attempt: number) => {
      if (pendingJump.intentId !== jumpIntentSeqRef.current) return;
      if (pendingJump.kind === 'plugin') {
        const panel = pageRef.current?.querySelector<HTMLElement>('[data-slot="settings-plugin-panel"]');
        panel?.scrollIntoView?.({ block: 'start' });
        panel?.focus({ preventScroll: true });
        return;
      }

      const target = findBySettingId(pageRef.current, pendingJump.id);
      if (!target) {
        if (attempt < 4) {
          rafRef.current = requestAnimationFrame(() => applyFocusAndHighlight(attempt + 1));
        }
        return;
      }

      if (highlightedElRef.current && highlightedElRef.current !== target) {
        highlightedElRef.current.removeAttribute('data-highlighted');
      }
      target.setAttribute('data-highlighted', 'true');
      highlightedElRef.current = target;
      target.scrollIntoView?.({ block: 'center' });

      const focusTarget = target.querySelector<HTMLElement>(FOCUSABLE_SELECTOR);
      if (focusTarget) {
        const candidates = [...target.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)];
        let focused = false;
        for (const candidate of candidates) {
          if (candidate.hasAttribute('disabled') || candidate.hasAttribute('data-disabled')) continue;
          candidate.focus({ preventScroll: true });
          if (document.activeElement === candidate) {
            focused = true;
            break;
          }
        }
        if (!focused) {
          target.focus({ preventScroll: true });
        }
      } else {
        target.focus({ preventScroll: true });
      }

      highlightTimerRef.current = window.setTimeout(() => {
        if (pendingJump.intentId === jumpIntentSeqRef.current && highlightedElRef.current === target) {
          target.removeAttribute('data-highlighted');
          highlightedElRef.current = null;
        }
      }, HIGHLIGHT_DURATION_MS);
    };

    applyFocusAndHighlight(0);
    return () => {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [pendingJump, effectiveSection]);

  useEffect(() => {
    if (!restoreOriginState) return;
    const scroller = scrollContainerRef.current;
    if (scroller) {
      scroller.scrollTop = restoreOriginState.scrollTop;
    }
    if (restoreOriginState.restoreTarget === 'origin' && restoreOriginState.focusSettingId) {
      const originTarget = findBySettingId(pageRef.current, restoreOriginState.focusSettingId);
      if (originTarget) {
        originTarget.focus({ preventScroll: true });
        return;
      }
    }
    searchRef.current?.focus();
  }, [restoreOriginState, effectiveSection]);

  useEffect(() => {
    const isEditableFocusTarget = (target: EventTarget | null): target is HTMLElement => {
      if (!(target instanceof HTMLElement)) return false;
      if (target.isContentEditable) return true;
      const tag = target.tagName.toLowerCase();
      if (tag === 'textarea' || tag === 'select') return true;
      if (tag === 'input') {
        const type = (target as HTMLInputElement).type?.toLowerCase() ?? 'text';
        return !['button', 'submit', 'reset', 'checkbox', 'radio', 'range', 'color', 'file'].includes(type);
      }
      return Boolean(target.closest('[contenteditable="true"], [contenteditable=""]'));
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (isImeEvent(event) || event.key !== 'Escape' || event.defaultPrevented) return;
      // 子对话框、下拉选择或弹出菜单打开时，把 Esc 留给子浮层消费；排除页内常驻搜索结果列表
      if (
        document.querySelector(
          '[role="dialog"], [role="alertdialog"], [data-slot="select-content"][data-open], [role="listbox"][data-open]:not([data-inline-results="true"]), [role="menu"][data-open], [data-popup-open]',
        )
      ) {
        return;
      }
      if (settingsQuery.trim()) {
        event.preventDefault();
        clearSearch('origin');
        return;
      }
      const editableTarget = isEditableFocusTarget(event.target)
        ? event.target
        : isEditableFocusTarget(document.activeElement)
          ? document.activeElement
          : null;
      if (editableTarget) {
        event.preventDefault();
        editableTarget.blur();
        return;
      }
      onClose?.();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [settingsQuery, onClose, clearSearch]);

  const handleEnvOverridesChange = useCallback((hasAny: boolean) => {
    setHasEnvOverrides(hasAny);
  }, []);

  const activeDescriptor = allSections.find((item) => item.id === effectiveSection);
  const baseRenderCtx = useMemo(
    () => ({
      onChanged,
      plugins,
      pluginErrors,
      pluginLoadError,
      environments,
      expandPaletteNonce: paletteExpandNonce,
      expandMemoryNonce: memoryExpandNonce,
      onEnvOverridesChange: handleEnvOverridesChange,
    }),
    [
      onChanged,
      plugins,
      pluginErrors,
      pluginLoadError,
      environments,
      paletteExpandNonce,
      memoryExpandNonce,
      handleEnvOverridesChange,
    ],
  );
  const noSearchMatches = Boolean(trimmedQuery) && unifiedResults.length === 0;

  return (
    <div ref={pageRef} data-slot="settings-page" className="flex h-full min-h-0 flex-col bg-canvas">
      <Tabs
        orientation="vertical"
        value={effectiveSection}
        onValueChange={(value) => onSectionChange(value as SettingsSection)}
        className="min-h-0 flex-1 gap-0"
      >
        <div className="flex w-[clamp(160px,24vw,220px)] shrink-0 flex-col border-r border-border bg-sheet-inset/55">
          <div className="flex flex-col gap-2 px-3 pt-3 pb-2">
            {onClose && (
              <Button
                size="sm"
                variant="ghost"
                data-slot="settings-back"
                onClick={onClose}
                className="-mx-1 w-[calc(100%+0.5rem)] justify-start gap-1.5 px-2 text-xs text-muted-foreground hover:text-foreground"
              >
                <Icon name="ChevronLeft" className="size-3.5" />
                <span>返回工作区</span>
              </Button>
            )}
            <div className="relative">
              <Icon
                name="Search"
                className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-muted-foreground"
              />
              <Input
                ref={searchRef}
                size="md"
                value={settingsQuery}
                onChange={(event) => {
                  const next = event.target.value;
                  if (next.trim() && !trimmedQuery) {
                    captureOriginIfNeeded();
                  }
                  if (!next.trim()) {
                    clearSearch('search');
                    return;
                  }
                  setSettingsQuery(next);
                  setActiveResultIndex(0);
                }}
                onKeyDown={(event) => {
                  if (isImeEvent(event)) return;
                  if (event.key === 'Escape' && settingsQuery) {
                    event.preventDefault();
                    event.stopPropagation();
                    clearSearch('origin');
                    return;
                  }
                  if (!trimmedQuery || unifiedResults.length === 0) return;
                  if (event.key === 'ArrowDown') {
                    event.preventDefault();
                    setActiveResultIndex((prev) => (prev + 1) % unifiedResults.length);
                    return;
                  }
                  if (event.key === 'ArrowUp') {
                    event.preventDefault();
                    setActiveResultIndex((prev) => (prev - 1 + unifiedResults.length) % unifiedResults.length);
                    return;
                  }
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    const picked = unifiedResults[clampedActiveIndex >= 0 ? clampedActiveIndex : 0];
                    if (picked) selectSearchResult(picked);
                  }
                }}
                placeholder="搜索设置…"
                aria-label="搜索设置"
                className="rounded-full border-0 bg-control pr-7 pl-8 text-xs hover:bg-control-active focus-visible:bg-control-active focus-visible:[box-shadow:inset_0_0_0_1px_var(--border-grouped)]"
              />
              {settingsQuery && (
                <IconButton
                  variant="ghost"
                  size="icon-xs"
                  aria-label="清空搜索"
                  onClick={() => clearSearch('search')}
                  className="absolute top-1/2 right-1.5 -translate-y-1/2 rounded-full"
                >
                  <Icon name="X" className="size-3" />
                </IconButton>
              )}
            </div>
            <p
              aria-live="polite"
              data-slot="settings-search-count"
              className={trimmedQuery ? 'mt-0.5 px-1 text-[11px] text-muted-foreground' : 'sr-only'}
            >
              {trimmedQuery ? `匹配 ${unifiedResults.length} 项` : ''}
            </p>
          </div>
          <TabsList
            variant="pill"
            className="h-auto! w-full flex-1 flex-col items-stretch justify-start gap-4 overflow-y-auto bg-transparent px-3 pt-1 pb-3"
          >
            {GROUP_ORDER.map((groupName) => {
              const items = filteredSections.filter((item) => item.group === groupName);
              if (items.length === 0) return null;
              return (
                <div key={groupName} className="flex flex-col gap-1">
                  <span className="px-3 pb-0.5 text-[length:var(--font-size-micro)] font-medium tracking-wider text-muted-foreground">
                    {groupName}
                  </span>
                  {items.map((item) => (
                    <TabsTrigger
                      key={item.id}
                      value={item.id}
                      data-settings-section={item.id}
                      className={SECTION_TRIGGER_CLASS}
                    >
                      {item.pluginSection ? (
                        <PluginBrandGlyph
                          pluginId={item.pluginSection.pluginId}
                          icon={item.pluginSection.icon}
                          size={15}
                        />
                      ) : (
                        <Icon name={item.icon} className="size-3.5 shrink-0 opacity-80" />
                      )}
                      <span className="truncate">{item.title}</span>
                    </TabsTrigger>
                  ))}
                </div>
              );
            })}
            {noSearchMatches && <p className="px-3 py-4 text-xs text-muted-foreground">没有匹配的设置项</p>}
          </TabsList>
        </div>

        <div
          ref={scrollContainerRef}
          data-slot="settings-scroll-container"
          className="min-h-0 min-w-0 flex-1 overflow-y-auto px-4 py-5 sm:px-6 lg:px-8 lg:py-6"
        >
          <div className="mx-auto flex w-full max-w-3xl flex-col gap-4">
            {trimmedQuery && (
              <div className={cn(cardSurfaceClass, 'flex flex-col gap-2 p-3')}>
                {noSearchMatches ? (
                  <div className="flex flex-col items-start gap-2 py-2">
                    <p className="text-sm font-medium">没有找到包含「{trimmedQuery}」的设置项</p>
                    <p className="text-xs text-muted-foreground">
                      试试搜索「更新」「控制权」「租约」「休眠」「自定义色板」「DevTools」或「插件」。
                    </p>
                    <Button size="sm" variant="outline" onClick={() => clearSearch('search')}>
                      清空搜索
                    </Button>
                  </div>
                ) : (
                  <div
                    // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- 复合搜索结果需展示标题/分区徽章/后果说明，原生 select 无法承载富内容
                    role="listbox"
                    data-inline-results="true"
                    data-slot="settings-search-results"
                    aria-label="匹配的设置项"
                    className="flex max-h-64 flex-col gap-1 overflow-y-auto"
                  >
                    {unifiedResults.map((entry, index) => {
                      const active = index === clampedActiveIndex;
                      return (
                        <button
                          key={entry.key}
                          type="button"
                          // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- listbox 子项需保留 button 交互与富内容排版
                          role="option"
                          aria-selected={active}
                          data-slot="settings-search-result"
                          data-result-id={entry.id}
                          data-active-result={active ? 'true' : undefined}
                          onMouseEnter={() => setActiveResultIndex(index)}
                          onClick={() => selectSearchResult(entry)}
                          className={cn(
                            'flex w-full flex-col gap-0.5 rounded-[var(--radius-md)] px-3 py-2 text-left outline-none transition-colors',
                            active ? 'bg-surface-selected text-foreground' : 'hover:bg-surface-hover',
                          )}
                        >
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-xs font-medium">{entry.title}</span>
                            <Badge variant="outline" className="text-[10px]">
                              {entry.sectionTitle}
                            </Badge>
                            {entry.advancedGroup && (
                              <Badge variant="secondary" className="text-[10px]">
                                高级
                              </Badge>
                            )}
                          </div>
                          <span className="line-clamp-1 text-[11px] text-muted-foreground">{entry.description}</span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            <div className={cn('flex flex-col gap-4', noSearchMatches && 'hidden')}>
              {activeDescriptor && (
                <div className="flex flex-col gap-1 border-b border-border pb-3">
                  <div className="flex items-center gap-2">
                    <span className="text-[11px] text-muted-foreground">{activeDescriptor.group}</span>
                    <span className="text-[11px] text-muted-foreground">/</span>
                    <h2 className="text-base font-medium">{activeDescriptor.title}</h2>
                  </div>
                  <p className="text-xs text-muted-foreground">{activeDescriptor.subtitle}</p>
                </div>
              )}

              {allSections.map((item) => {
                const isActive = item.id === effectiveSection;
                // 仅对已访问过的内置分节懒挂载保活；严禁对插件 PluginSurfaceHost 无条件 keepMounted
                const keepMounted = !item.pluginSection && visitedSections.has(item.id);
                const shouldRenderBody = isActive || keepMounted;
                return (
                  <TabsContent key={item.id} value={item.id} keepMounted={keepMounted}>
                    {shouldRenderBody ? (
                      <SettingsSectionPanel descriptor={item} renderCtx={baseRenderCtx} active={isActive} />
                    ) : null}
                  </TabsContent>
                );
              })}
            </div>
          </div>
        </div>
      </Tabs>
    </div>
  );
}
