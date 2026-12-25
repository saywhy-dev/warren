import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AppTitlebar } from '@/app/app-titlebar';
import { PopoverRoot } from '@/app/popover-root';
import { PluginBrandGlyph } from '@/components/identity-glyphs';
import { PanelResizer } from '@/components/ui/panel-resizer';
import { SidebarProvider } from '@/components/ui/sidebar';
import { Switch } from '@/components/ui/switch';
import { TooltipProvider } from '@/components/ui/tooltip';
import { EnvironmentInspector } from '@/features/environments/environment-inspector';
import { EnvironmentSidebar } from '@/features/environments/environment-sidebar';
import { EnvironmentTabstrip } from '@/features/environments/environment-tabstrip';
import { GeneralPanel } from '@/features/settings/general-panel';
import { applyTheme } from '@/lib/theme';
import { refreshPluginsAndSettings } from '@/state/plugin-store';
import { POPOVER_WINDOW_PAD } from '@shared/popover-sizing';
import { BUILTIN_SKINS } from '@shared/skin';
import type { Environment, TabState } from '@shared/types';
import { installMockEnvApi } from './setup';

function makeEnv(): Environment {
  return {
    id: 'alpha',
    name: 'Alpha Workspace',
    storagePath: '/tmp/alpha',
    createdBy: 'human',
    status: 'running',
    headed: true,
    order: 0,
    createdAt: '2026-11-27T00:00:00.000Z',
    updatedAt: '2026-11-27T00:00:00.000Z',
    owner: 'none',
    activeSpaceId: 'person',
    spaces: [{ id: 'person', label: '我的', owner: 'none', tabs: [] }],
  };
}

function makeTab(id: string, title: string): TabState {
  return {
    id,
    url: `https://example.com/${id}`,
    title,
    loading: false,
    audible: false,
    muted: false,
    space: 'person',
    createdAt: '2026-11-27T00:00:00.000Z',
  };
}

describe('OpenBot 设计体系迁移与可配置配色皮肤回归测试', () => {
  beforeEach(() => {
    installMockEnvApi();
    applyTheme('dark', 'neutral', {});
  });

  it('GeneralPanel 展示全部可抽离内置配色皮肤，切换皮肤时仅更新色板变量', async () => {
    const mocks = installMockEnvApi();
    await refreshPluginsAndSettings(false);

    render(<GeneralPanel />);

    for (const skin of BUILTIN_SKINS) {
      expect(document.querySelector(`[data-slot="skin-option-${skin.id}"]`)).not.toBeNull();
    }

    const neutralBtn = document.querySelector<HTMLButtonElement>('[data-slot="skin-option-neutral"]')!;
    expect(neutralBtn.getAttribute('aria-pressed')).toBe('true');
    expect(neutralBtn.querySelector('[data-slot="choice-radio"][data-checked="true"]')).not.toBeNull();

    const paperBtn = document.querySelector<HTMLButtonElement>('[data-slot="skin-option-paper"]')!;
    fireEvent.click(paperBtn);

    await waitFor(() => {
      expect(mocks.api.setSettings).toHaveBeenCalledWith({ skin: 'paper', skinOverrides: {} });
    });

    applyTheme('dark', 'paper');
    expect(document.documentElement.dataset.skin).toBe('paper');
    expect(document.documentElement.style.getPropertyValue('--bg-canvas')).toBe('#1c1a17');
    expect(document.documentElement.style.getPropertyValue('--radius-card')).toBe('');
  });

  it('PanelResizer 支持键盘步进、双击重置与迟滞吸附紧凑态（snap）', () => {
    const onResize = vi.fn();
    const onResizeEnd = vi.fn();
    const onCompactChange = vi.fn();

    const { rerender } = render(
      <PanelResizer
        label="调整侧栏"
        controls="sidebar"
        direction="left"
        value={200}
        defaultValue={248}
        min={176}
        max={400}
        onResize={onResize}
        onResizeEnd={onResizeEnd}
        snap={{
          compactValue: 72,
          compact: false,
          collapseThreshold: 110,
          expandThreshold: 118,
          onCompactChange,
        }}
      />,
    );

    const handle = screen.getByRole('separator', { name: '调整侧栏' });
    fireEvent.keyDown(handle, { key: 'ArrowRight' });
    expect(onResize).toHaveBeenCalledWith(212);
    expect(onResizeEnd).toHaveBeenCalledWith(212);

    fireEvent.keyDown(handle, { key: 'Home' });
    expect(onCompactChange).toHaveBeenCalledWith(true);

    onResize.mockClear();
    onCompactChange.mockClear();
    rerender(
      <PanelResizer
        label="调整侧栏"
        controls="sidebar"
        direction="left"
        value={200}
        defaultValue={248}
        min={176}
        max={400}
        onResize={onResize}
        onResizeEnd={onResizeEnd}
        snap={{
          compactValue: 72,
          compact: true,
          collapseThreshold: 110,
          expandThreshold: 118,
          onCompactChange,
        }}
      />,
    );

    fireEvent.doubleClick(handle);
    expect(onCompactChange).toHaveBeenCalledWith(false);
    expect(onResize).toHaveBeenCalledWith(248);
  });

  it('Switch 具备物理弹簧结构并正确响应点击切换', () => {
    const onChange = vi.fn();
    render(<Switch aria-label="测试开关" checked={false} onCheckedChange={onChange} />);

    const sw = screen.getByRole('switch', { name: '测试开关' });
    expect(sw.querySelector('[data-slot="switch-thumb"]')).not.toBeNull();
    fireEvent.click(sw);
    expect(onChange).toHaveBeenCalled();
  });

  it('EnvironmentTabstrip 挂载凹角 TabShape 与 variant=chrome 标签', () => {
    render(
      <TooltipProvider>
        <EnvironmentTabstrip
          tabs={[makeTab('t1', '首页'), makeTab('t2', '设置')]}
          activeTabId="t1"
          canReload
          onSelect={vi.fn()}
          onClose={vi.fn()}
          onCreate={vi.fn()}
          onReload={vi.fn()}
          onCloseOthers={vi.fn()}
          onCloseRight={vi.fn()}
          onReorder={vi.fn()}
          onToggleMute={vi.fn()}
        />
      </TooltipProvider>,
    );

    expect(document.querySelector('[data-slot="tab-shape"]')).not.toBeNull();
    const tabs = document.querySelectorAll<HTMLElement>('[data-slot="surface-tab"]');
    expect(tabs).toHaveLength(2);
    expect(tabs[0].dataset.variant).toBe('chrome');
    expect(tabs[0].dataset.state).toBe('active');
  });

  it('EnvironmentInspector 使用边缘 mask-fade 标签栏，并支持最大化与关闭回调', () => {
    const onToggleMaximize = vi.fn();
    const onClose = vi.fn();

    render(
      <TooltipProvider>
        <EnvironmentInspector
          current={makeEnv()}
          events={[]}
          snapshotLoading={false}
          consoleEntries={[]}
          networkEntries={[]}
          netRules={[]}
          netHits={[]}
          onNetRuleToggle={vi.fn()}
          activeTab="events"
          onTabChange={vi.fn()}
          onRefreshSnapshot={vi.fn()}
          maximized={false}
          onToggleMaximize={onToggleMaximize}
          onClose={onClose}
        />
      </TooltipProvider>,
    );

    const tabsList = document.querySelector<HTMLElement>('[data-slot="tabs-list"]');
    expect(tabsList?.className).toContain('warren-fade-x');
    expect(tabsList?.dataset.variant).toBe('pill');
    expect(tabsList?.className).not.toContain('data-[variant=pill]:p-0');

    fireEvent.click(document.querySelector('[data-slot="inspector-maximize-toggle"]')!);
    expect(onToggleMaximize).toHaveBeenCalledTimes(1);

    fireEvent.click(document.querySelector('[data-slot="inspector-close"]')!);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('AppTitlebar 空间切换器统一锁定为 --control-height-icon（28px），常驻左轨底部 Dock 承担插件与设置高亮', () => {
    const env = makeEnv();
    env.spaces = [
      { id: 'person', label: '我的', owner: 'none', tabs: [makeTab('t1', '首页')] },
      { id: 'agent', label: 'Agent', owner: 'none', tabs: [] },
    ];
    const railPage = {
      kind: 'railPage' as const,
      pluginId: 'com.warren.accounts',
      id: 'accounts',
      title: '账号',
      icon: 'User',
      component: () => null,
    };

    const { rerender } = render(
      <TooltipProvider>
        <AppTitlebar
          environment={env}
          activeSpaceId="person"
          tabs={[makeTab('t1', '首页')]}
          activeTabId="t1"
          running
          locked={false}
          canNavigate
          onSpaceSelect={vi.fn()}
          onTabSelect={vi.fn()}
          onTabClose={vi.fn()}
          onTabCreate={vi.fn()}
          onTabReload={vi.fn()}
          onTabHardReload={vi.fn()}
          onTabCloseOthers={vi.fn()}
          onTabCloseRight={vi.fn()}
          onTabReorder={vi.fn()}
          onTabToggleMute={vi.fn()}
          onTakeover={vi.fn()}
          onRelease={vi.fn()}
        />
      </TooltipProvider>,
    );

    expect(document.querySelector('[data-slot="env-capsule"]')).toBeNull();
    expect(document.querySelector('[data-slot="global-header"]')).toBeNull();
    const spaceSwitcher = document.querySelector<HTMLElement>('[data-slot="space-switcher"]')!;
    const personBtn = spaceSwitcher.querySelector<HTMLElement>('[data-space="person"]')!;
    expect(spaceSwitcher.className).toContain('h-[var(--control-height-icon)]');
    expect(spaceSwitcher.className).toContain('[box-shadow:inset_0_0_0_1px_var(--border)]');
    expect(personBtn.className).toContain('h-full');
    expect(personBtn.className).not.toContain('h-[var(--control-size-xs)]');

    const onOpenPluginPage = vi.fn();
    const onOpenSettings = vi.fn();
    rerender(
      <TooltipProvider>
        <SidebarProvider>
          <EnvironmentSidebar
            environments={[env]}
            groups={[]}
            selected={env.id}
            activeRoute="pluginPage"
            railPages={[railPage]}
            activePluginPage={railPage}
            onSelect={vi.fn()}
            onStart={vi.fn()}
            onStop={vi.fn()}
            onRemove={vi.fn()}
            onTakeover={vi.fn()}
            onRelease={vi.fn()}
            onOpenPluginPage={onOpenPluginPage}
            onOpenSettings={onOpenSettings}
            onToggleCompact={vi.fn()}
            onRenameGroup={vi.fn()}
            onRemoveGroup={vi.fn()}
            onToggleGroup={vi.fn()}
            onMoveToGroup={vi.fn()}
          />
        </SidebarProvider>
      </TooltipProvider>,
    );

    const dockPageBtn = document.querySelector<HTMLElement>('[data-slot="dock-plugin-page"]')!;
    expect(dockPageBtn.getAttribute('aria-current')).toBe('page');
    fireEvent.click(dockPageBtn);
    expect(onOpenPluginPage).toHaveBeenCalledWith('com.warren.accounts', 'accounts');

    // 62px 紧凑态底部竖排保留插件页、设置与展开侧栏入口
    rerender(
      <TooltipProvider>
        <SidebarProvider>
          <EnvironmentSidebar
            environments={[env]}
            groups={[]}
            selected={env.id}
            compact
            activeRoute="settings"
            railPages={[railPage]}
            onSelect={vi.fn()}
            onStart={vi.fn()}
            onStop={vi.fn()}
            onRemove={vi.fn()}
            onTakeover={vi.fn()}
            onRelease={vi.fn()}
            onOpenPluginPage={onOpenPluginPage}
            onOpenSettings={onOpenSettings}
            onToggleCompact={vi.fn()}
            onRenameGroup={vi.fn()}
            onRemoveGroup={vi.fn()}
            onToggleGroup={vi.fn()}
            onMoveToGroup={vi.fn()}
          />
        </SidebarProvider>
      </TooltipProvider>,
    );
    expect(document.querySelector('[data-slot="dock-plugin-page"]')).not.toBeNull();
    expect(document.querySelector('[data-slot="settings-trigger"]')?.getAttribute('aria-current')).toBe('page');
    expect(document.querySelector('[data-slot="sidebar-toggle"]')).not.toBeNull();
  });

  it('PopoverRoot 为无系统阴影的透明浮窗预留阴影缓冲区，内存速览展示「释放标签」且点击缓冲外缘可关闭', async () => {
    const mocks = installMockEnvApi({
      getPopoverState: vi.fn(async () => ({ id: 'memory-quick' as const, props: {} })),
    });

    render(<PopoverRoot />);

    await waitFor(() => {
      expect(document.querySelector('[data-slot="memory-quick-popover"]')).not.toBeNull();
    });

    const frame = document.querySelector<HTMLElement>('[data-slot="popover-window-frame"]')!;
    expect(frame.style.padding).toBe(`${POPOVER_WINDOW_PAD}px`);
    expect(screen.getByRole('button', { name: '释放标签' })).toBeTruthy();

    fireEvent.mouseDown(document.querySelector('[data-slot="popover-backdrop"]')!);
    expect(mocks.closePopover).toHaveBeenCalledWith('memory-quick');
  });

  it('PluginBrandGlyph 采用 Kubai 方案 1：小入口渲染 Duotone，大卡片渲染 Layered', () => {
    const { rerender } = render(
      <div data-kubai-trigger="">
        <PluginBrandGlyph pluginId="com.warren.whistle" icon="Globe" />
      </div>,
    );

    const smallIcon = document.querySelector<SVGElement>('[data-slot="plugin-brand-icon"]')!;
    expect(smallIcon).not.toBeNull();
    expect(smallIcon.dataset.kubaiStyle).toBe('duotone');
    expect(smallIcon.getAttribute('class')).toContain('kubai-duotone');
    expect(smallIcon.getAttribute('class')).toContain('kubai-icon-globe');

    rerender(
      <div data-kubai-trigger="">
        <PluginBrandGlyph pluginId="com.warren.accounts" icon="User" variant="chip" size={32} />
      </div>,
    );

    const chip = document.querySelector<HTMLElement>('[data-slot="plugin-brand-chip"]')!;
    const layeredSvg = chip.querySelector('svg')!;
    expect(chip.dataset.kubaiStyle).toBe('layered');
    expect(layeredSvg.getAttribute('class')).toContain('kubai-icon-contact-book');
    expect(layeredSvg.getAttribute('class')).not.toContain('kubai-duotone');
  });

  it('AppTitlebar 在 Agent 思考托管常驻态下展示脉冲胶囊与「接管 / 结束」双按钮', () => {
    const env = makeEnv();
    env.agentSession = {
      active: true,
      phase: 'thinking',
      label: 'Codex',
      startedAt: Date.now() - 12_000,
      lastActivityAt: Date.now() - 2_000,
      actionCount: 3,
    };
    env.spaces = [
      { id: 'person', label: '我的', owner: 'human', tabs: [makeTab('t1', '首页')] },
      { id: 'agent', label: 'Agent', owner: 'none', tabs: [makeTab('t2', '任务')], agentSession: env.agentSession },
    ];
    const onTakeover = vi.fn();
    const onFinishAgentSession = vi.fn();

    render(
      <TooltipProvider>
        <AppTitlebar
          environment={env}
          activeSpaceId="agent"
          tabs={[makeTab('t2', '任务')]}
          activeTabId="t2"
          running={true}
          locked={true}
          canNavigate={false}
          onSpaceSelect={vi.fn()}
          onTabSelect={vi.fn()}
          onTabClose={vi.fn()}
          onTabCreate={vi.fn()}
          onTabReload={vi.fn()}
          onTabHardReload={vi.fn()}
          onTabCloseOthers={vi.fn()}
          onTabCloseRight={vi.fn()}
          onTabReorder={vi.fn()}
          onTabToggleMute={vi.fn()}
          onTakeover={onTakeover}
          onRelease={vi.fn()}
          onFinishAgentSession={onFinishAgentSession}
        />
      </TooltipProvider>,
    );

    const pill = document.querySelector<HTMLElement>('[data-slot="control-pill"]')!;
    expect(pill.dataset.owner).toBe('agent');
    expect(pill.dataset.phase).toBe('thinking');
    expect(pill.textContent).toContain('Codex 思考中');

    fireEvent.click(screen.getByRole('button', { name: '结束' }));
    expect(onFinishAgentSession).toHaveBeenCalledWith(env.id);

    fireEvent.click(screen.getByRole('button', { name: '接管' }));
    expect(onTakeover).toHaveBeenCalledWith(env.id);
  });
});
