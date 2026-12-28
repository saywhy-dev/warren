import { createRef } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import { EnvironmentInspector } from '@/features/environments/environment-inspector';
import { EnvironmentStage } from '@/features/environments/environment-stage';
import {
  ConsoleInspectorPanel,
  EventsInspectorPanel,
  NetRulesPanel,
  NetworkInspectorPanel,
  REDACTED_VALUE,
  SnapshotInspectorPanel,
  isSensitiveHeaderName,
  redactHeaders,
  type NetworkEntryDetail,
} from '@/features/environments/inspector-panels';
import { StorageInspectorPanel } from '@/features/environments/storage-inspector-panel';
import { formatLocalTime } from '@/lib/format';
import { hostEnvApi } from '@/lib/host-bridge';
import { setInspectorDock, setInspectorOpen, setInspectorTab } from '@/state/navigation-store';
import type { Environment, EventRecord, OverlayMenuRequest } from '@shared/types';
import { installMockEnvApi } from './setup';

function makeRunningEnv(): Environment {
  const now = '2026-12-25T00:00:00.000Z';
  return {
    id: 'env-1',
    name: 'Dev Workspace',
    storagePath: '/tmp/env-1',
    createdBy: 'human',
    status: 'running',
    headed: true,
    order: 0,
    createdAt: now,
    updatedAt: now,
    owner: 'none',
    activeSpaceId: 'person',
    spaces: [
      {
        id: 'person',
        label: '我的',
        owner: 'none',
        tabs: [
          {
            id: 't1',
            space: 'person',
            url: 'https://example.com/dashboard',
            title: 'Dashboard',
            loading: false,
            audible: false,
            muted: false,
            createdAt: now,
          },
        ],
      },
    ],
  };
}

function makeSampleRequests(): NetworkEntryDetail[] {
  return [
    {
      id: 1,
      method: 'GET',
      url: 'https://api.example.com/v1/profile?fields=basic',
      status: 200,
      resourceType: 'fetch',
      at: '2026-12-25T01:02:03.000Z',
      durationMs: 42,
      requestHeaders: {
        Authorization: 'Bearer super-secret-jwt-value',
        Cookie: 'sid=plaintext-cookie-secret',
        'X-API-Key': 'sk-live-secret-key',
        'X-Access-Token': 'tok-plaintext-value',
        Accept: 'application/json',
      },
      responseHeaders: {
        'Set-Cookie': 'session=secret-set-cookie; HttpOnly',
        'Content-Type': 'application/json; charset=utf-8',
      },
      requestSummary: '{"scope":"profile"}',
      responseSummary: '{"ok":true}',
    },
    {
      id: 2,
      method: 'POST',
      url: 'https://api.example.com/v1/orders',
      status: 502,
      resourceType: 'xhr',
      at: '2026-12-25T01:02:05.000Z',
      durationMs: 318,
      error: 'net::ERR_BAD_GATEWAY',
    },
    {
      id: 3,
      method: 'GET',
      url: 'https://cdn.example.com/assets/app.css',
      status: 200,
      resourceType: 'stylesheet',
      at: '2026-12-25T01:02:01.000Z',
      durationMs: 12,
    },
  ];
}

function makeSampleEvents(): EventRecord[] {
  return [
    {
      id: 'ev-1',
      environmentId: 'env-1',
      actor: 'agent',
      type: 'browser.click',
      message: 'agent clicked submit button on https://example.com/dashboard',
      createdAt: '2026-12-25T01:02:03.000Z',
    },
    {
      id: 'ev-2',
      environmentId: 'env-1',
      actor: 'human',
      type: 'nav.goto',
      message: 'human goto https://example.com/settings on env-1',
      createdAt: '2026-12-25T01:02:08.000Z',
    },
  ];
}

describe('Wave 2A：底部结构化检查器、停靠持久化与 DevTools 共存', () => {
  beforeEach(() => {
    localStorage.removeItem('warren.inspector.dock');
    localStorage.removeItem('warren.inspector.height');
    localStorage.removeItem('warren.inspector.tab');
    localStorage.removeItem('warren.inspector.width');
    localStorage.removeItem('warren.panelExclusivityHintCount');
    setInspectorOpen(false);
    setInspectorDock('bottom');
    setInspectorTab('events');
  });

  afterEach(() => {
    setInspectorOpen(false);
    setInspectorDock('bottom');
    setInspectorTab('events');
    vi.restoreAllMocks();
  });

  it('默认底部停靠、支持拖拽/键盘/双击重置高度并持久化，一键切换右侧停靠且可恢复', async () => {
    const mocks = installMockEnvApi({
      getDevToolsState: vi.fn(async () => ({ open: true, dock: 'right' as const, size: 420 })),
    });
    const onMaximized = vi.fn();
    setInspectorOpen(true);

    render(
      <TooltipProvider>
        <EnvironmentStage
          current={makeRunningEnv()}
          events={makeSampleEvents()}
          snapshotLoading={false}
          onRefreshSnapshot={vi.fn()}
          onReadCookies={vi.fn()}
          consoleEntries={[]}
          networkEntries={makeSampleRequests()}
          netRules={[]}
          netHits={[]}
          onNetRuleToggle={vi.fn()}
          stageRef={createRef<HTMLDivElement>()}
          onInspectorMaximizedChange={onMaximized}
          onStart={vi.fn()}
          onStartAndNavigate={vi.fn()}
          onTabSelect={vi.fn()}
          onTabClose={vi.fn()}
          onTabCreate={vi.fn()}
          onTabReopen={vi.fn()}
          onNavigate={vi.fn()}
        />
      </TooltipProvider>,
    );

    const container = document.querySelector<HTMLElement>('[data-slot="stage-container"]')!;
    const pane = document.querySelector<HTMLElement>('[data-slot="inspector-pane"]')!;
    expect(container.dataset.inspectorDock).toBe('bottom');
    expect(container.className).toContain('flex-col');
    expect(pane.dataset.dock).toBe('bottom');
    expect(pane.style.height).toBe('300px');
    expect(pane.className).toContain('border-t');
    expect(document.querySelector('[data-slot="panel-exclusivity-bar"]')).toBeNull();

    // 底部拖拽手柄：键盘微调 + 拖拽 + 双击复位 300px
    const handle = screen.getByRole('separator', { name: '调整底部检查器高度' });
    expect(handle.getAttribute('aria-orientation')).toBe('horizontal');

    fireEvent.keyDown(handle, { key: 'ArrowUp' });
    expect(pane.style.height).toBe('316px');
    expect(localStorage.getItem('warren.inspector.height')).toBe('316');

    fireEvent.pointerDown(handle, { button: 0, clientY: 500 });
    fireEvent.pointerMove(window, { clientY: 440 });
    fireEvent.pointerUp(window, { clientY: 440 });
    expect(pane.style.height).toBe('376px');
    expect(localStorage.getItem('warren.inspector.height')).toBe('376');

    fireEvent.doubleClick(handle);
    expect(pane.style.height).toBe('300px');
    expect(localStorage.getItem('warren.inspector.height')).toBe('300');

    // 最大化隐藏 stageRef 并通知外层
    fireEvent.click(document.querySelector('[data-slot="inspector-maximize-toggle"]')!);
    expect(onMaximized).toHaveBeenCalledWith(true);
    fireEvent.click(document.querySelector('[data-slot="inspector-maximize-toggle"]')!);
    expect(onMaximized).toHaveBeenLastCalledWith(false);

    // 等待 DevTools 右侧已打开状态同步完成
    await waitFor(() => {
      expect(mocks.api.getDevToolsState).toHaveBeenCalled();
    });

    // 一键切到右侧停靠：持久化到 localStorage，且窄容器下触发右-右互斥并提示
    const dockToggle = document.querySelector<HTMLButtonElement>('[data-slot="inspector-dock-toggle"]')!;
    expect(dockToggle.dataset.dock).toBe('bottom');
    fireEvent.click(dockToggle);

    expect(container.dataset.inspectorDock).toBe('right');
    expect(container.className).toContain('flex-row');
    expect(localStorage.getItem('warren.inspector.dock')).toBe('right');
    expect(mocks.api.closeDevTools).toHaveBeenCalledWith('env-1', 'person');
    expect(document.querySelector('[data-slot="panel-exclusivity-bar"]')).not.toBeNull();

    // 点击提示条「改用底部停靠并行查看」切回底部共存
    fireEvent.click(document.querySelector('[data-slot="panel-exclusivity-bottom-dock"]')!);
    expect(container.dataset.inspectorDock).toBe('bottom');
    expect(localStorage.getItem('warren.inspector.dock')).toBe('bottom');
    expect(document.querySelector('[data-slot="panel-exclusivity-bar"]')).toBeNull();

    // 持久化恢复：重新加载 navigation-store 模块应读回 localStorage 的 right
    localStorage.setItem('warren.inspector.dock', 'right');
    vi.resetModules();
    const freshStore = await import('@/state/navigation-store');
    expect(freshStore.getNavigationSnapshot().inspectorDock).toBe('right');
    freshStore.setInspectorDock('bottom');
  });

  it('底部检查器展开时不会踢掉右侧停靠的 Chrome DevTools', async () => {
    const mocks = installMockEnvApi({
      getDevToolsState: vi.fn(async () => ({ open: true, dock: 'right' as const, size: 420 })),
    });
    let shortcutHandler: ((shortcut: string) => void) | undefined;
    mocks.api.onBrowserShortcut = vi.fn((cb) => {
      shortcutHandler = cb as (shortcut: string) => void;
      return () => {};
    });

    render(
      <TooltipProvider>
        <EnvironmentStage
          current={makeRunningEnv()}
          events={[]}
          snapshotLoading={false}
          onRefreshSnapshot={vi.fn()}
          onReadCookies={vi.fn()}
          consoleEntries={[]}
          networkEntries={[]}
          netRules={[]}
          netHits={[]}
          onNetRuleToggle={vi.fn()}
          stageRef={createRef<HTMLDivElement>()}
          onStart={vi.fn()}
          onStartAndNavigate={vi.fn()}
          onTabSelect={vi.fn()}
          onTabClose={vi.fn()}
          onTabCreate={vi.fn()}
          onTabReopen={vi.fn()}
          onNavigate={vi.fn()}
        />
      </TooltipProvider>,
    );

    await waitFor(() => {
      expect(mocks.api.getDevToolsState).toHaveBeenCalled();
    });

    act(() => {
      shortcutHandler?.('inspector');
    });

    expect(document.querySelector('[data-slot="inspector-pane"]')).not.toBeNull();
    expect(mocks.api.closeDevTools).not.toHaveBeenCalled();
    expect(document.querySelector('[data-slot="panel-exclusivity-bar"]')).toBeNull();
  });

  it('结构化检查器头部展示 6 个内置标签、错误计数高亮及分隔符后的动态随页插件分组', () => {
    render(
      <TooltipProvider>
        <EnvironmentInspector
          current={makeRunningEnv()}
          events={makeSampleEvents()}
          snapshotLoading={false}
          consoleEntries={[
            { level: 'error', message: 'boom', line: 1, source: 'app.js', at: '2026-12-25T01:00:00.000Z' },
          ]}
          networkEntries={makeSampleRequests()}
          netRules={[]}
          netHits={[]}
          onNetRuleToggle={vi.fn()}
          activeTab="network"
          onTabChange={vi.fn()}
          onRefreshSnapshot={vi.fn()}
          pluginTabs={[
            {
              kind: 'inspectorTab',
              pluginId: 'com.warren.accounts',
              id: 'site-accounts',
              title: '账号',
              icon: 'User',
              component: () => <div>accounts stub</div>,
            },
            {
              kind: 'inspectorTab',
              pluginId: 'com.warren.whistle',
              id: 'env-proxy',
              title: 'Whistle',
              icon: 'Globe',
              component: () => <div>whistle stub</div>,
            },
          ]}
          dock="bottom"
          onToggleDock={vi.fn()}
          onClose={vi.fn()}
        />
      </TooltipProvider>,
    );

    const tabs = [...document.querySelectorAll('[data-slot="tabs-trigger"]')].map((el) => el.textContent?.trim());
    expect(tabs.slice(0, 6)).toEqual(['Agent 轨迹', '快照', '控制台1', '网络请求1', '拦截规则', '存储']);
    expect(document.querySelector('[data-slot="inspector-console-errors"]')?.textContent).toBe('1');
    expect(document.querySelector('[data-slot="inspector-network-errors"]')?.textContent).toBe('1');
    expect(document.querySelector('[data-slot="inspector-plugin-group"]')?.textContent).toContain('随页');
    expect(tabs.slice(6)).toEqual(['账号', 'Whistle']);
  });

  it('NetworkInspectorPanel 宽屏 Master-Detail 支持筛选、详情切换、跳转规则，并对敏感头强制 [REDACTED]', () => {
    expect(isSensitiveHeaderName('Authorization')).toBe(true);
    expect(isSensitiveHeaderName('Cookie')).toBe(true);
    expect(isSensitiveHeaderName('Set-Cookie')).toBe(true);
    expect(isSensitiveHeaderName('X-API-Key')).toBe(true);
    expect(isSensitiveHeaderName('X-Access-Token')).toBe(true);
    expect(isSensitiveHeaderName('Content-Type')).toBe(false);
    expect(redactHeaders({ Authorization: 'Bearer abc', Accept: 'application/json' })).toEqual([
      { name: 'Authorization', value: REDACTED_VALUE, redacted: true },
      { name: 'Accept', value: 'application/json', redacted: false },
    ]);

    const onOpenRules = vi.fn();
    const { rerender } = render(
      <NetworkInspectorPanel entries={makeSampleRequests()} wide onOpenRules={onOpenRules} />,
    );

    const root = document.querySelector<HTMLElement>('[data-slot="network-inspector-panel"]')!;
    expect(root.dataset.layout).toBe('master-detail');
    expect(document.querySelectorAll('[data-slot="network-row"]')).toHaveLength(3);

    // 切换选中含敏感头的 profile 请求（倒序后顺序为 id=3, id=2, id=1）
    const profileRow = [...document.querySelectorAll<HTMLButtonElement>('[data-slot="network-row"]')].find((el) =>
      el.textContent?.includes('/v1/profile'),
    )!;
    fireEvent.click(profileRow);

    const detail = document.querySelector<HTMLElement>('[data-slot="network-detail-pane"]')!;
    expect(detail.textContent).toContain('https://api.example.com/v1/profile?fields=basic');
    expect(detail.textContent).toContain('application/json');
    expect(detail.textContent).toContain(REDACTED_VALUE);
    expect(detail.textContent).not.toContain('super-secret-jwt-value');
    expect(detail.textContent).not.toContain('plaintext-cookie-secret');
    expect(detail.textContent).not.toContain('sk-live-secret-key');
    expect(detail.textContent).not.toContain('tok-plaintext-value');
    expect(detail.textContent).not.toContain('secret-set-cookie');

    fireEvent.click(document.querySelector('[data-slot="network-open-rules"]')!);
    expect(onOpenRules).toHaveBeenCalledTimes(1);

    // 过滤 4xx/5xx
    fireEvent.click(document.querySelector('[data-slot="network-filter-errors"]')!);
    expect(document.querySelectorAll('[data-slot="network-row"]')).toHaveLength(1);
    expect(detail.textContent).toContain('502');
    expect(detail.textContent).toContain('net::ERR_BAD_GATEWAY');

    // 过滤 XHR/Fetch
    fireEvent.click(document.querySelector('[data-slot="network-filter-xhr"]')!);
    expect(document.querySelectorAll('[data-slot="network-row"]')).toHaveLength(2);

    // 搜索关键词过滤
    fireEvent.change(document.querySelector('[data-slot="network-filter-input"]')!, { target: { value: 'profile' } });
    expect(document.querySelectorAll('[data-slot="network-row"]')).toHaveLength(1);

    // 右侧窄抽屉态回落紧凑单列
    rerender(<NetworkInspectorPanel entries={makeSampleRequests()} wide={false} onOpenRules={onOpenRules} />);
    expect(document.querySelector<HTMLElement>('[data-slot="network-inspector-panel"]')?.dataset.layout).toBe(
      'compact',
    );
    expect(document.querySelector('[data-slot="network-detail-pane"]')).toBeNull();
  });

  it('底部检查器高度受动态上限 Math.max(240, floor(containerHeight * 0.65)) 约束', async () => {
    const rectSpy = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const isStageContainer = this.getAttribute('data-slot') === 'stage-container';
      return {
        width: 1200,
        height: isStageContainer ? 600 : 0,
        top: 0,
        left: 0,
        right: 1200,
        bottom: isStageContainer ? 600 : 0,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      };
    });

    setInspectorOpen(true);
    render(
      <TooltipProvider>
        <EnvironmentStage
          current={makeRunningEnv()}
          events={[]}
          snapshotLoading={false}
          onRefreshSnapshot={vi.fn()}
          onReadCookies={vi.fn()}
          consoleEntries={[]}
          networkEntries={[]}
          netRules={[]}
          netHits={[]}
          onNetRuleToggle={vi.fn()}
          stageRef={createRef<HTMLDivElement>()}
          onStart={vi.fn()}
          onStartAndNavigate={vi.fn()}
          onTabSelect={vi.fn()}
          onTabClose={vi.fn()}
          onTabCreate={vi.fn()}
          onTabReopen={vi.fn()}
          onNavigate={vi.fn()}
        />
      </TooltipProvider>,
    );

    const handle = screen.getByRole('separator', { name: '调整底部检查器高度' });
    const pane = document.querySelector<HTMLElement>('[data-slot="inspector-pane"]')!;
    await waitFor(() => {
      expect(handle.getAttribute('aria-valuemax')).toBe('390');
    });
    fireEvent.keyDown(handle, { key: 'Home' });
    expect(pane.style.height).toBe('390px');
    expect(localStorage.getItem('warren.inspector.height')).toBe('390');

    fireEvent.keyDown(handle, { key: 'End' });
    expect(pane.style.height).toBe('180px');
    expect(localStorage.getItem('warren.inspector.height')).toBe('180');
    rectSpy.mockRestore();
  });

  it('EventsInspectorPanel 宽屏展示时间轴与右侧完整消息详情，窄态回落单列', () => {
    const onToggleExpand = vi.fn();
    const { rerender } = render(
      <EventsInspectorPanel
        totalCount={2}
        events={makeSampleEvents()}
        actorFilter="all"
        query=""
        expandedEventId="ev-2"
        wide
        onActorFilterChange={vi.fn()}
        onQueryChange={vi.fn()}
        onToggleExpand={onToggleExpand}
      />,
    );

    expect(document.querySelector('[data-slot="events-timeline-list"]')).not.toBeNull();
    const detail = document.querySelector<HTMLElement>('[data-slot="events-detail-pane"]')!;
    expect(detail.textContent).toContain('human goto https://example.com/settings on env-1');
    expect(detail.textContent).toContain('ev-2');

    rerender(
      <EventsInspectorPanel
        totalCount={2}
        events={makeSampleEvents()}
        actorFilter="all"
        query=""
        expandedEventId={null}
        wide={false}
        onActorFilterChange={vi.fn()}
        onQueryChange={vi.fn()}
        onToggleExpand={onToggleExpand}
      />,
    );
    expect(document.querySelector('[data-slot="events-detail-pane"]')).toBeNull();
  });

  it('Wave 3：右侧抽屉支持鼠标滚轮横向滚动、溢出快切菜单与跨插件 tab.id 命名空间隔离', async () => {
    const onTabChange = vi.fn();
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    render(
      <TooltipProvider>
        <EnvironmentInspector
          current={makeRunningEnv()}
          events={makeSampleEvents()}
          snapshotLoading={false}
          consoleEntries={[]}
          networkEntries={[]}
          netRules={[]}
          netHits={[]}
          onNetRuleToggle={vi.fn()}
          activeTab="plugin:com.warren.alpha:shared"
          onTabChange={onTabChange}
          onRefreshSnapshot={vi.fn()}
          pluginTabs={[
            {
              kind: 'inspectorTab',
              pluginId: 'com.warren.alpha',
              id: 'shared',
              title: 'Alpha 同名面板',
              icon: 'Plug',
              component: () => <div data-testid="alpha-panel">alpha body</div>,
            },
            {
              kind: 'inspectorTab',
              pluginId: 'com.warren.beta',
              id: 'shared',
              title: 'Beta 同名面板',
              icon: 'Globe',
              component: () => <div data-testid="beta-panel">beta body</div>,
            },
          ]}
          dock="right"
          onToggleDock={vi.fn()}
          onClose={vi.fn()}
        />
      </TooltipProvider>,
    );

    // 跨插件同 tab.id 不报 React duplicate key 错误，且正确展示 Alpha 面板内容
    expect(screen.getByTestId('alpha-panel')).toBeTruthy();
    const duplicateKeyCalls = errorSpy.mock.calls.filter((args) =>
      args.some((arg) => String(arg).includes('same key')),
    );
    expect(duplicateKeyCalls).toHaveLength(0);

    // 右侧抽屉 TabsList 鼠标垂直滚轮转为横向 scrollLeft
    const tabsList = document.querySelector<HTMLElement>('[data-slot="tabs-list"]')!;
    Object.defineProperty(tabsList, 'scrollWidth', { value: 520, configurable: true });
    Object.defineProperty(tabsList, 'clientWidth', { value: 260, configurable: true });
    tabsList.scrollLeft = 0;
    fireEvent.wheel(tabsList, { deltaY: 96, deltaX: 0 });
    expect(tabsList.scrollLeft).toBe(96);

    // 点击溢出快切菜单，验证改走 OverlayHost 顶层 menu 且包含全部 6 个内置 + 2 个插件项（含品牌字形元信息）
    const openOverlayMock = vi.mocked(hostEnvApi.openOverlay);
    openOverlayMock.mockResolvedValueOnce('plugin:com.warren.beta:shared');
    const overflowTrigger = document.querySelector<HTMLButtonElement>('[data-slot="inspector-tab-overflow-trigger"]')!;
    fireEvent.click(overflowTrigger);
    await waitFor(() => {
      expect(openOverlayMock).toHaveBeenCalledTimes(1);
      expect(onTabChange).toHaveBeenCalledWith('plugin:com.warren.beta:shared');
    });
    const req = openOverlayMock.mock.calls[0]?.[0] as OverlayMenuRequest;
    expect(req.kind).toBe('menu');
    expect(req.align).toBe('end');
    expect(req.groups).toHaveLength(2);
    expect(req.groups[0]?.items).toHaveLength(6);
    expect(req.groups[1]?.items).toEqual([
      expect.objectContaining({
        id: 'plugin:com.warren.alpha:shared',
        label: 'Alpha 同名面板',
        checked: true,
        plugin: { pluginId: 'com.warren.alpha', icon: 'Plug' },
      }),
      expect.objectContaining({
        id: 'plugin:com.warren.beta:shared',
        label: 'Beta 同名面板',
        checked: false,
        plugin: { pluginId: 'com.warren.beta', icon: 'Globe' },
      }),
    ]);
    errorSpy.mockRestore();
  });

  it('Wave 3：ConsoleInspectorPanel、NetRulesPanel 与 NetworkInspectorPanel 统一本地时区、copyText 反馈与 IME 防护', async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    const sampleIso = '2026-12-25T03:04:05.000Z';
    const expectedLocal = formatLocalTime(sampleIso);

    render(
      <div>
        <ConsoleInspectorPanel
          wide
          entries={[
            { id: 1, level: 'error', message: 'Fatal crash', line: 10, source: 'a.js', at: sampleIso },
            { id: 2, level: 'warn', message: 'Slow query', line: 20, source: 'b.js', at: sampleIso },
            { id: 3, level: 'debug', message: 'Trace tick', line: 30, source: 'c.js', at: sampleIso },
          ]}
        />
        <NetRulesPanel
          rules={[]}
          hits={[{ at: sampleIso, method: 'GET', url: 'https://api.test/x', status: 200, action: 'passthrough' }]}
          onToggle={vi.fn()}
        />
        <NetworkInspectorPanel entries={makeSampleRequests()} wide />
      </div>,
    );

    expect(document.querySelector('[data-slot="console-row-time"]')?.textContent).toBe(expectedLocal);
    expect(document.querySelector('[data-slot="net-hit-time"]')?.textContent).toBe(expectedLocal);

    // 级别过滤：日志（包含 debug/info/log）与警告
    fireEvent.click(document.querySelector('[data-slot="console-filter-log"]')!);
    expect(document.querySelectorAll('[data-slot="console-row"]')).toHaveLength(1);
    fireEvent.click(document.querySelector('[data-slot="console-filter-warn"]')!);
    expect(document.querySelectorAll('[data-slot="console-row"]')).toHaveLength(1);
    fireEvent.click(document.querySelector('[data-slot="console-clear-filter"]')!);
    expect(document.querySelectorAll('[data-slot="console-row"]')).toHaveLength(3);

    // 复制命令与网络请求 URL 均走 copyText 并展示勾选反馈
    fireEvent.click(document.querySelector('[data-slot="net-rule-copy-cmd"]')!);
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(`warren net rule add <env> --match='*/api/*' --mock='{"id":1}'`);
      expect(document.querySelector('[data-slot="net-rule-copy-cmd"] [data-icon="Check"]')).not.toBeNull();
    });

    fireEvent.click(document.querySelector('[data-slot="network-copy-url"]')!);
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith('https://cdn.example.com/assets/app.css');
      expect(document.querySelector('[data-slot="network-copy-url"]')?.textContent).toContain('已复制');
    });
  });

  it('Wave 3：底部检查器 + 底部 DevTools 共享垂直预算不压垮网页，且 localStorage 异常与首屏加载错误均有安全兜底', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const storageGetSpy = vi.spyOn(localStorage, 'getItem').mockImplementation(() => {
      throw new Error('storage blocked');
    });
    const rectSpy = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const isStageContainer = this.getAttribute('data-slot') === 'stage-container';
      return {
        width: 1200,
        height: isStageContainer ? 560 : 0,
        top: 0,
        left: 0,
        right: 1200,
        bottom: isStageContainer ? 560 : 0,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      };
    });

    installMockEnvApi({
      getDevToolsState: vi.fn(async () => ({ open: true, dock: 'bottom' as const, size: 320 })),
    });
    setInspectorDock('bottom');
    setInspectorOpen(true);

    const onRetryLoad = vi.fn();
    const { rerender } = render(
      <TooltipProvider>
        <EnvironmentStage
          current={makeRunningEnv()}
          events={[]}
          snapshotLoading={false}
          onRefreshSnapshot={vi.fn()}
          onReadCookies={vi.fn()}
          consoleEntries={[]}
          networkEntries={[]}
          netRules={[]}
          netHits={[]}
          onNetRuleToggle={vi.fn()}
          stageRef={createRef<HTMLDivElement>()}
          onStart={vi.fn()}
          onStartAndNavigate={vi.fn()}
          onTabSelect={vi.fn()}
          onTabClose={vi.fn()}
          onTabCreate={vi.fn()}
          onTabReopen={vi.fn()}
          onNavigate={vi.fn()}
        />
      </TooltipProvider>,
    );

    // 560px 容器下双底栏同开（300 + 320）按 computeBottomVerticalBudget 缩放至 195px + 199px，保住 160px 网页区
    await waitFor(() => {
      const pane = document.querySelector<HTMLElement>('[data-slot="inspector-pane"]')!;
      expect(pane.style.height).toBe('195px');
    });
    expect(warnSpy).toHaveBeenCalled();

    // 首屏加载失败透传给 StageEmptyPlaceholder 并可点击重试
    rerender(
      <TooltipProvider>
        <EnvironmentStage
          current={undefined}
          events={[]}
          snapshotLoading={false}
          onRefreshSnapshot={vi.fn()}
          onReadCookies={vi.fn()}
          consoleEntries={[]}
          networkEntries={[]}
          netRules={[]}
          netHits={[]}
          onNetRuleToggle={vi.fn()}
          stageRef={createRef<HTMLDivElement>()}
          loadError="主进程 SQLite 繁忙"
          onRetryLoad={onRetryLoad}
          onStart={vi.fn()}
          onStartAndNavigate={vi.fn()}
          onTabSelect={vi.fn()}
          onTabClose={vi.fn()}
          onTabCreate={vi.fn()}
          onTabReopen={vi.fn()}
          onNavigate={vi.fn()}
        />
      </TooltipProvider>,
    );

    expect(document.querySelector('[data-slot="stage-load-error"]')?.textContent).toContain('主进程 SQLite 繁忙');
    fireEvent.click(document.querySelector('[data-slot="stage-retry-load-button"]')!);
    expect(onRetryLoad).toHaveBeenCalledTimes(1);

    storageGetSpy.mockRestore();
    rectSpy.mockRestore();
    warnSpy.mockRestore();
  });

  it('G1-W1 契约锁死：Console/Network 超 120 条截断提示、控制台单行复制与 Snapshot/Storage 渲染', async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    const baseAt = '2026-12-25T05:00:00.000Z';
    const manyConsole = Array.from({ length: 125 }, (_, i) => ({
      id: i + 1,
      level: i === 124 ? 'error' : 'log',
      message: `msg-${i + 1}`,
      line: i + 1,
      source: 'bundle.js',
      at: baseAt,
    }));
    const manyNetwork: NetworkEntryDetail[] = Array.from({ length: 123 }, (_, i) => ({
      id: i + 1,
      method: 'GET',
      url: `https://api.example.com/item/${i + 1}`,
      status: i === 122 ? 500 : 200,
      resourceType: 'fetch',
      at: baseAt,
    }));
    const onRefreshSnapshot = vi.fn();
    const onRefreshCookies = vi.fn();

    render(
      <div>
        <ConsoleInspectorPanel entries={manyConsole} />
        <NetworkInspectorPanel entries={manyNetwork} />
        <SnapshotInspectorPanel
          loading={false}
          running
          snapshot={{
            url: 'https://example.com',
            title: 'Demo Page',
            nodes: [{ role: 'button', name: '提交', backendNodeId: 101 }],
          }}
          onRefresh={onRefreshSnapshot}
        />
        <StorageInspectorPanel
          cookies={[{ name: 'sid', domain: 'example.com', path: '/', secure: true, httpOnly: true, session: false }]}
          onRefresh={onRefreshCookies}
        />
      </div>,
    );

    expect(document.querySelector('[data-slot="console-truncated-hint"]')?.textContent).toContain('120 / 共 125 条');
    expect(document.querySelectorAll('[data-slot="console-row"]')).toHaveLength(120);
    expect(document.querySelector('[data-slot="network-truncated-hint"]')?.textContent).toContain('120 / 共 123 条');
    expect(document.querySelectorAll('[data-slot="network-row"]')).toHaveLength(120);

    // 最新一条（倒序第一行）复制按钮写入带级别与来源的完整文本
    fireEvent.click(document.querySelectorAll('[data-slot="console-copy-row"]')[0]!);
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith('[error] msg-125 (bundle.js:125)');
    });

    // Snapshot & Storage 基础渲染
    expect(screen.getByText(/Demo Page · 1 个节点/)).toBeTruthy();
    expect(screen.getByText('提交')).toBeTruthy();
    expect(screen.getByText('sid')).toBeTruthy();
    expect(screen.getByText('共 1 条 Cookie 元数据')).toBeTruthy();
  });
});
