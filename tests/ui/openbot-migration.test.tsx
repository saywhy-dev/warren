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

    const neutralOption = document.querySelector<HTMLElement>('[data-slot="skin-option-neutral"]')!;
    const neutralRadio = neutralOption.querySelector<HTMLElement>('[role="radio"]')!;
    expect(neutralRadio.getAttribute('aria-checked')).toBe('true');
    expect(neutralRadio.hasAttribute('data-checked')).toBe(true);

    const paperOption = document.querySelector<HTMLElement>('[data-slot="skin-option-paper"]')!;
    fireEvent.click(paperOption);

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

  it('PanelResizer 通过 setPointerCapture 捕获指针，并在 lostpointercapture 时清理拖拽态 (A-06)', () => {
    const onResize = vi.fn();
    const onResizeEnd = vi.fn();
    render(
      <PanelResizer
        label="捕获测试"
        controls="sidebar"
        direction="left"
        value={200}
        defaultValue={248}
        min={176}
        max={400}
        onResize={onResize}
        onResizeEnd={onResizeEnd}
      />,
    );

    const handle = screen.getByRole('separator', { name: '捕获测试' });
    const setCap = vi.fn();
    const releaseCap = vi.fn();
    Object.defineProperty(handle, 'setPointerCapture', { value: setCap, configurable: true });
    Object.defineProperty(handle, 'releasePointerCapture', { value: releaseCap, configurable: true });
    Object.defineProperty(handle, 'hasPointerCapture', { value: () => true, configurable: true });

    fireEvent.pointerDown(handle, { button: 0, pointerId: 7, clientX: 100 });
    expect(setCap).toHaveBeenCalledWith(7);
    expect(handle.dataset.dragging).toBe('true');

    fireEvent.pointerMove(window, { pointerId: 7, clientX: 140 });
    expect(onResize).toHaveBeenCalledWith(240);

    handle.dispatchEvent(new Event('lostpointercapture'));
    expect(handle.dataset.dragging).toBeUndefined();
    expect(onResizeEnd).toHaveBeenCalledWith(240);
    expect(releaseCap).toHaveBeenCalledWith(7);
  });

  it('Switch 拖拽过半直接提交且不误触发后续 click，lostpointercapture 时回滚 (A-06/B-20)', () => {
    const onChange = vi.fn();
    render(<Switch aria-label="拖拽开关" defaultChecked={false} onCheckedChange={onChange} />);

    const sw = screen.getByRole('switch', { name: '拖拽开关' });
    const setCap = vi.fn();
    Object.defineProperty(sw, 'setPointerCapture', { value: setCap, configurable: true });

    // 先测 lostpointercapture 取消：不改变状态
    fireEvent.pointerDown(sw, { button: 0, pointerId: 3, clientX: 0 });
    expect(setCap).toHaveBeenCalledWith(3);
    fireEvent.pointerMove(window, { pointerId: 3, clientX: 12 });
    sw.dispatchEvent(new Event('lostpointercapture'));
    expect(onChange).not.toHaveBeenCalled();

    // 正常拖拽过半并松手：仅提交一次，且紧随的合成 click 被吞掉
    fireEvent.pointerDown(sw, { button: 0, pointerId: 4, clientX: 0 });
    fireEvent.pointerMove(window, { pointerId: 4, clientX: 14 });
    fireEvent.pointerUp(window, { pointerId: 4, clientX: 14 });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(sw.getAttribute('aria-checked')).toBe('true');

    fireEvent.click(sw);
    expect(onChange).toHaveBeenCalledTimes(1);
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

  it('PluginBrandGlyph 采用静态 Microsoft Fluent Color 全彩图标，且多实例渐变 id 互相隔离', () => {
    const { rerender } = render(
      <div>
        <PluginBrandGlyph pluginId="com.warren.whistle" icon="Globe" />
        <PluginBrandGlyph pluginId="com.warren.whistle" icon="Globe" />
      </div>,
    );

    const icons = document.querySelectorAll<SVGElement>('[data-slot="plugin-brand-icon"]');
    expect(icons).toHaveLength(2);
    expect(icons[0].dataset.iconSet).toBe('fluent-color');
    expect(icons[0].dataset.fluentIcon).toBe('globe-24');
    expect(icons[0].getAttribute('class') ?? '').not.toContain('kubai');

    const gradIds0 = [...icons[0].querySelectorAll('linearGradient, radialGradient')].map((el) => el.id);
    const gradIds1 = [...icons[1].querySelectorAll('linearGradient, radialGradient')].map((el) => el.id);
    expect(gradIds0.length).toBeGreaterThan(0);
    expect(new Set([...gradIds0, ...gradIds1]).size).toBe(gradIds0.length + gradIds1.length);
    const fillRef = icons[0].querySelector('path')?.getAttribute('fill') ?? '';
    const refId = /^url\(#(.+)\)$/.exec(fillRef)?.[1];
    expect(refId && gradIds0.includes(refId)).toBe(true);

    rerender(<PluginBrandGlyph pluginId="com.warren.accounts" icon="User" variant="chip" size={32} />);

    const chip = document.querySelector<HTMLElement>('[data-slot="plugin-brand-chip"]')!;
    const svg = chip.querySelector('svg')!;
    expect(chip.dataset.iconSet).toBe('fluent-color');
    expect(chip.dataset.fluentIcon).toBe('person-key-24');
    expect(svg.getAttribute('width')).toBe('32');
    expect(svg.getAttribute('height')).toBe('32');
    expect(svg.getAttribute('class') ?? '').not.toContain('kubai');
  });

  it('AppTitlebar 在 Agent 思考托管常驻态下不再渲染重复 control-pill，空间切换器保留脉冲指示', () => {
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
        />
      </TooltipProvider>,
    );

    expect(document.querySelector('[data-slot="control-pill"]')).toBeNull();
    const agentSwitch = document.querySelector<HTMLElement>('[data-space="agent"]')!;
    expect(agentSwitch.title).toContain('Codex 思考中');
    expect(agentSwitch.querySelector('[data-slot="status-dot"]')?.className).toContain('animate-pulse');
  });
});
