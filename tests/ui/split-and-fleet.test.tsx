import { createRef } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '@/app/App';
import { TooltipProvider } from '@/components/ui/tooltip';
import { EnvironmentFleetWall } from '@/features/environments/environment-fleet-wall';
import { EnvironmentSpaceSwitcher } from '@/features/environments/environment-space-switcher';
import { EnvironmentStage } from '@/features/environments/environment-stage';
import { refreshEnvironments } from '@/state/environment-store';
import { openEnvironments, setInspectorDock, setInspectorOpen } from '@/state/navigation-store';
import { redactProxyUrl, redactUrl } from '@shared/redact';
import type { BrowserShortcut, Environment, EnvironmentThumbnailItem, EnvironmentSpace } from '@shared/types';
import { installMockEnvApi } from './setup';

function makeSpaces(overrides?: {
  agentOwner?: 'none' | 'agent' | 'human';
  agentSessionActive?: boolean;
  personUrl?: string;
  agentUrl?: string;
}): EnvironmentSpace[] {
  const now = '2026-12-25T00:00:00.000Z';
  return [
    {
      id: 'person',
      label: '我的空间',
      owner: 'human',
      activeTabId: 'p1',
      tabs: [
        {
          id: 'p1',
          space: 'person',
          url: overrides?.personUrl ?? 'https://example.com/person?token=secret-p',
          title: 'Person Tab',
          loading: false,
          audible: false,
          muted: false,
          createdAt: now,
        },
      ],
    },
    {
      id: 'agent',
      label: 'Agent 空间',
      owner: overrides?.agentOwner ?? 'none',
      activeTabId: 'a1',
      ...(overrides?.agentSessionActive
        ? {
            agentSession: {
              active: true,
              phase: 'acting' as const,
              label: 'Codex',
              startedAt: 1,
              lastActivityAt: 2,
              actionCount: 3,
            },
          }
        : {}),
      tabs: [
        {
          id: 'a1',
          space: 'agent',
          url: overrides?.agentUrl ?? 'https://example.com/agent',
          title: 'Agent Tab',
          loading: false,
          audible: false,
          muted: false,
          createdAt: now,
        },
      ],
    },
  ];
}

function makeEnv(id: string, overrides: Partial<Environment> = {}): Environment {
  const now = '2026-12-25T00:00:00.000Z';
  return {
    id,
    name: id,
    storagePath: `/tmp/warren-${id}`,
    createdBy: 'human',
    status: 'running',
    headed: true,
    order: 0,
    createdAt: now,
    updatedAt: now,
    owner: 'none',
    activeSpaceId: 'person',
    spaces: makeSpaces(),
    ...overrides,
  };
}

function mockRect(el: Element, width: number, height: number, x = 0, y = 0): void {
  vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({
    x,
    y,
    left: x,
    top: y,
    right: x + width,
    bottom: y + height,
    width,
    height,
    toJSON: () => ({}),
  });
}

describe('Wave 4 · 双面同屏（⌘\\）与实时巡检墙（⌘E）', () => {
  beforeEach(() => {
    openEnvironments();
    Object.defineProperty(window, 'innerWidth', { value: 1440, writable: true, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 900, writable: true, configurable: true });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    openEnvironments();
  });

  it('EnvironmentSpaceSwitcher 支持三段滑动切换，且不可双面时禁用并提示 960px 门槛', () => {
    const onSelect = vi.fn();
    const onToggleSplit = vi.fn();
    const spaces = makeSpaces();

    const { rerender } = render(
      <EnvironmentSpaceSwitcher
        spaces={spaces}
        activeSpaceId="person"
        splitActive={false}
        canSplit
        onSelect={onSelect}
        onToggleSplit={onToggleSplit}
      />,
    );

    const personBtn = document.querySelector<HTMLButtonElement>('[data-space="person"]')!;
    const agentBtn = document.querySelector<HTMLButtonElement>('[data-space="agent"]')!;
    const splitBtn = document.querySelector<HTMLButtonElement>('[data-space="split"]')!;

    expect(personBtn.getAttribute('data-active')).toBe('true');
    expect(agentBtn.getAttribute('data-active')).toBeNull();
    expect(splitBtn.getAttribute('data-active')).toBeNull();
    expect(splitBtn.textContent).toContain('双面');

    fireEvent.click(splitBtn);
    expect(onToggleSplit).toHaveBeenCalledTimes(1);

    fireEvent.click(agentBtn);
    expect(onSelect).toHaveBeenCalledWith('agent');

    rerender(
      <EnvironmentSpaceSwitcher
        spaces={spaces}
        activeSpaceId="person"
        splitActive
        canSplit
        onSelect={onSelect}
        onToggleSplit={onToggleSplit}
      />,
    );
    expect(document.querySelector('[data-space="person"]')?.getAttribute('data-active')).toBeNull();
    expect(document.querySelector('[data-space="split"]')?.getAttribute('data-active')).toBe('true');

    rerender(
      <EnvironmentSpaceSwitcher
        spaces={spaces}
        activeSpaceId="person"
        splitActive={false}
        canSplit={false}
        splitDisabledReason="窗口宽度 ≥960px 可启用双面同屏"
        onSelect={onSelect}
        onToggleSplit={onToggleSplit}
      />,
    );
    const disabledSplit = document.querySelector<HTMLButtonElement>('[data-space="split"]')!;
    expect(disabledSplit.disabled).toBe(true);
    expect(disabledSplit.title).toContain('窗口宽度 ≥960px 可启用双面同屏');
  });

  it('App 双面态调用 setSpaceLayoutMode 与 setSplitViewport，并在窄屏 <960px 时自动回落单面', async () => {
    const shortcutListeners = new Set<(shortcut: BrowserShortcut) => void>();
    const env = makeEnv('alpha', {
      spaces: makeSpaces({ agentOwner: 'agent', agentSessionActive: true }),
      owner: 'agent',
    });
    const mocks = installMockEnvApi({
      list: vi.fn(async () => [env]),
      selected: vi.fn(async () => env.id),
      onBrowserShortcut: vi.fn((cb: (shortcut: BrowserShortcut) => void) => {
        shortcutListeners.add(cb);
        return () => shortcutListeners.delete(cb);
      }),
    });

    await refreshEnvironments();
    render(<App />);

    await waitFor(() => {
      expect(document.querySelector('[data-slot="space-switcher"] [data-space="split"]')).not.toBeNull();
    });

    const card = document.querySelector<HTMLElement>('[data-slot="workbench-card"]')!;
    mockRect(card, 1180, 820, 240, 40);
    act(() => {
      window.dispatchEvent(new Event('resize'));
    });

    // 通过 ⌘\ 快捷指令进入双面同屏
    act(() => {
      for (const listener of shortcutListeners) listener('toggleSplit');
    });

    await waitFor(() => {
      expect(mocks.setSpaceLayoutMode).toHaveBeenCalledWith('split');
      expect(document.querySelector('[data-slot="split-pane-person"]')).not.toBeNull();
      expect(document.querySelector('[data-slot="split-pane-agent"]')).not.toBeNull();
    });

    const personPlaceholder = document.querySelector<HTMLElement>('[data-slot="stage-placeholder-person"]')!;
    const agentPlaceholder = document.querySelector<HTMLElement>('[data-slot="stage-placeholder-agent"]')!;
    mockRect(personPlaceholder, 560, 740, 248, 120);
    mockRect(agentPlaceholder, 560, 740, 814, 120);
    act(() => {
      window.dispatchEvent(new Event('resize'));
    });

    await waitFor(() => {
      expect(mocks.setSplitViewport).toHaveBeenCalledWith({
        primary: { x: 248, y: 120, width: 560, height: 740 },
        secondary: { x: 814, y: 120, width: 560, height: 740 },
      });
    });

    // 我的空间顶部栏展示脱敏后的 URL，右侧 Agent 托管中展示接管按钮
    expect(document.querySelector('[data-slot="split-pane-header-person"]')?.textContent).not.toContain('secret-p');
    expect(document.querySelector('[data-slot="split-agent-takeover"]')).not.toBeNull();

    // 窄屏 < 960px 自动回落单面
    mockRect(card, 820, 760, 240, 40);
    act(() => {
      window.dispatchEvent(new Event('resize'));
    });

    await waitFor(() => {
      expect(mocks.setSpaceLayoutMode).toHaveBeenLastCalledWith('single');
      expect(document.querySelector('[data-slot="split-stage"]')).toBeNull();
      expect(document.querySelector('[data-slot="stage-placeholder"]')).not.toBeNull();
    });
  });

  it('⌘E 切入实时巡检墙保留左栏、隐藏原生视图，返回浏览态/卸载后停止刷新定时器', async () => {
    vi.useFakeTimers();
    const shortcutListeners = new Set<(shortcut: BrowserShortcut) => void>();
    const envs = [
      makeEnv('alpha', {
        currentUrl: 'https://alice:hunter2@app.test/dashboard?token=top-secret',
        owner: 'agent',
        agentSession: {
          active: true,
          phase: 'acting',
          label: 'Codex',
          startedAt: 1,
          lastActivityAt: 2,
          actionCount: 1,
        },
      }),
      makeEnv('beta', { status: 'dormant', currentUrl: 'https://beta.test' }),
    ];
    const mocks = installMockEnvApi({
      list: vi.fn(async () => envs),
      selected: vi.fn(async () => 'alpha'),
      onBrowserShortcut: vi.fn((cb: (shortcut: BrowserShortcut) => void) => {
        shortcutListeners.add(cb);
        return () => shortcutListeners.delete(cb);
      }),
    });
    const thumb: EnvironmentThumbnailItem = {
      envId: 'alpha',
      space: 'person',
      dataUrl: 'data:image/png;base64,AAAA',
      capturedAt: 123,
    };
    mocks.captureThumbnails.mockResolvedValue([thumb]);

    await act(async () => {
      await refreshEnvironments();
    });
    const { unmount } = render(<App />);

    // 通过侧栏按钮进入巡检墙
    const fleetBtn = document.querySelector<HTMLButtonElement>('[data-slot="fleet-wall-trigger"]')!;
    await act(async () => {
      fireEvent.click(fleetBtn);
      await Promise.resolve();
    });

    expect(document.querySelector('[data-slot="sidebar-pane"]')).not.toBeNull();
    expect(document.querySelector('[data-slot="fleet-wall"]')).not.toBeNull();
    expect(mocks.api.setViewVisible).toHaveBeenCalledWith(false);
    expect(mocks.captureThumbnails).toHaveBeenCalledTimes(1);
    expect(mocks.captureThumbnails).toHaveBeenCalledWith(['alpha']);

    // 脱敏校验：绝不露出密码或 token 明文
    const alphaUrl = document.querySelector('[data-env-id="alpha"] [data-slot="fleet-card-url"]')?.textContent ?? '';
    expect(alphaUrl).not.toContain('hunter2');
    expect(alphaUrl).not.toContain('top-secret');
    expect(alphaUrl).toContain('REDACTED');

    // 页面可见期间每 8000ms 自动刷新一次
    await act(async () => {
      vi.advanceTimersByTime(8_000);
      await Promise.resolve();
    });
    expect(mocks.captureThumbnails).toHaveBeenCalledTimes(2);

    // 卸载巡检墙（点击已选中环境卡片返回浏览态）后不再触发刷新定时器且不重复调用 select
    const alphaPreview = document.querySelector<HTMLButtonElement>(
      '[data-slot="fleet-card"][data-env-id="alpha"] [data-slot="fleet-card-preview"]',
    )!;
    await act(async () => {
      fireEvent.click(alphaPreview);
      await Promise.resolve();
    });
    expect(document.querySelector('[data-slot="fleet-wall"]')).toBeNull();
    expect(mocks.api.select).not.toHaveBeenCalled();

    // 再次进入并点击非当前环境 beta 时必须调用 select('beta')
    await act(async () => {
      for (const listener of shortcutListeners) listener('fleetWall');
      await Promise.resolve();
    });
    const betaPreview = document.querySelector<HTMLButtonElement>(
      '[data-slot="fleet-card"][data-env-id="beta"] [data-slot="fleet-card-preview"]',
    )!;
    await act(async () => {
      fireEvent.click(betaPreview);
      await Promise.resolve();
    });
    expect(document.querySelector('[data-slot="fleet-wall"]')).toBeNull();
    expect(mocks.api.select).toHaveBeenCalledWith('beta');

    const countBeforeWait = mocks.captureThumbnails.mock.calls.length;
    await act(async () => {
      vi.advanceTimersByTime(24_000);
      await Promise.resolve();
    });
    expect(mocks.captureThumbnails).toHaveBeenCalledTimes(countBeforeWait);

    // ⌘E 再次打开并直接 unmount 整个组件，同样必须清理定时器
    await act(async () => {
      for (const listener of shortcutListeners) listener('fleetWall');
      await Promise.resolve();
    });
    const countAfterReopen = mocks.captureThumbnails.mock.calls.length;
    expect(countAfterReopen).toBe(countBeforeWait + 1);
    unmount();
    await act(async () => {
      vi.advanceTimersByTime(24_000);
      await Promise.resolve();
    });
    expect(mocks.captureThumbnails).toHaveBeenCalledTimes(countAfterReopen);
  });

  it('EnvironmentFleetWall 筛选芯片、搜索词与快捷按钮正常工作', () => {
    const onOpenEnvironment = vi.fn();
    const onStart = vi.fn();
    const onTakeover = vi.fn();
    const onRelease = vi.fn();
    const onHibernate = vi.fn();
    const onClose = vi.fn();

    const envs = [
      makeEnv('run-free', { status: 'running', proxy: 'http://user:pw@proxy.test:8080' }),
      makeEnv('run-agent', { status: 'running', owner: 'agent', currentUrl: 'https://ai.test/?api_key=k123' }),
      makeEnv('run-human', { status: 'running', owner: 'human' }),
      makeEnv('sleep-env', { status: 'dormant' }),
    ];

    render(
      <EnvironmentFleetWall
        environments={envs}
        selected="run-free"
        onOpenEnvironment={onOpenEnvironment}
        onStart={onStart}
        onHibernate={onHibernate}
        onTakeover={onTakeover}
        onRelease={onRelease}
        onClose={onClose}
      />,
    );

    expect(document.querySelectorAll('[data-slot="fleet-card"]').length).toBe(4);
    expect(document.querySelector('[data-env-id="run-free"]')?.textContent).not.toContain('pw');
    expect(document.querySelector('[data-env-id="run-agent"] [data-slot="fleet-card-url"]')?.textContent).not.toContain(
      'k123',
    );

    fireEvent.click(document.querySelector('[data-slot="fleet-filter-agent"]')!);
    expect(document.querySelectorAll('[data-slot="fleet-card"]').length).toBe(1);
    fireEvent.click(document.querySelector('[data-slot="fleet-takeover-button"]')!);
    expect(onTakeover).toHaveBeenCalledWith('run-agent', {
      expectedKey: { envId: 'run-agent', spaceId: 'agent', tabId: 'a1', documentVersion: 1 },
    });

    fireEvent.click(document.querySelector('[data-slot="fleet-filter-inactive"]')!);
    expect(document.querySelectorAll('[data-slot="fleet-card"]').length).toBe(1);
    fireEvent.click(document.querySelector('[data-slot="fleet-start-button"]')!);
    expect(onStart).toHaveBeenCalledWith('sleep-env');

    fireEvent.click(document.querySelector('[data-slot="fleet-filter-running"]')!);
    fireEvent.click(document.querySelector('[data-slot="fleet-release-button"]')!);
    expect(onRelease).toHaveBeenCalledWith('run-human');

    fireEvent.change(screen.getByRole('textbox', { name: '筛选巡检环境' }), { target: { value: 'run-free' } });
    expect(document.querySelectorAll('[data-slot="fleet-card"]').length).toBe(1);
    fireEvent.click(document.querySelector('[data-slot="fleet-hibernate-button"]')!);
    expect(onHibernate).toHaveBeenCalledWith('run-free');

    fireEvent.click(document.querySelector('[data-slot="fleet-back-button"]')!);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('底部停靠 DevTools 与环境停机/重启均彻底复位 split 态，关闭或重启后绝不意外弹回', async () => {
    const shortcutListeners = new Set<(shortcut: BrowserShortcut) => void>();
    const envDeltaListeners = new Set<(payload?: { reason?: string }) => void>();
    let currentEnv = makeEnv('alpha');
    let devToolsState: { open: boolean; dock: 'right' | 'bottom' | 'detach'; size: number } = {
      open: false,
      dock: 'bottom',
      size: 300,
    };

    const mocks = installMockEnvApi({
      list: vi.fn(async () => [currentEnv]),
      selected: vi.fn(async () => currentEnv.id),
      getDevToolsState: vi.fn(async () => devToolsState),
      onBrowserShortcut: vi.fn((cb: (shortcut: BrowserShortcut) => void) => {
        shortcutListeners.add(cb);
        return () => shortcutListeners.delete(cb);
      }),
      onEnvDelta: vi.fn((cb: (payload?: { reason?: string }) => void) => {
        envDeltaListeners.add(cb);
        return () => envDeltaListeners.delete(cb);
      }),
    });

    await refreshEnvironments();
    render(<App />);

    await waitFor(() => {
      expect(document.querySelector('[data-slot="workbench-card"]')).not.toBeNull();
    });
    const card = document.querySelector<HTMLElement>('[data-slot="workbench-card"]')!;
    mockRect(card, 1180, 820, 240, 40);
    act(() => {
      window.dispatchEvent(new Event('resize'));
      for (const listener of shortcutListeners) listener('toggleSplit');
    });

    await waitFor(() => {
      expect(mocks.setSpaceLayoutMode).toHaveBeenCalledWith('split');
    });

    // 底部停靠 DevTools 打开 → 强制回落并复位 single
    devToolsState = { open: true, dock: 'bottom', size: 300 };
    act(() => {
      for (const listener of envDeltaListeners) listener({ reason: 'devtools' });
    });
    await waitFor(() => {
      expect(mocks.setSpaceLayoutMode).toHaveBeenLastCalledWith('single');
      expect(document.querySelector('[data-slot="split-stage"]')).toBeNull();
    });

    // 关闭底部 DevTools 后不得意外弹回 split，且「双面」按钮恢复可用
    devToolsState = { open: false, dock: 'bottom', size: 300 };
    act(() => {
      for (const listener of envDeltaListeners) listener({ reason: 'devtools' });
    });
    await waitFor(() => {
      const splitBtn = document.querySelector<HTMLButtonElement>('[data-space="split"]');
      expect(splitBtn?.disabled).toBe(false);
    });
    expect(document.querySelector('[data-slot="split-stage"]')).toBeNull();

    // 再次点击「双面」进入 split，然后模拟环境停机再重启，同样必须停留在 single
    fireEvent.click(document.querySelector<HTMLButtonElement>('[data-space="split"]')!);
    await waitFor(() => {
      expect(mocks.setSpaceLayoutMode).toHaveBeenLastCalledWith('split');
    });

    currentEnv = { ...currentEnv, status: 'stopped' };
    await act(async () => {
      await refreshEnvironments();
    });
    await waitFor(() => {
      expect(mocks.setSpaceLayoutMode).toHaveBeenLastCalledWith('single');
      expect(document.querySelector('[data-slot="split-stage"]')).toBeNull();
    });

    currentEnv = { ...currentEnv, status: 'running' };
    await act(async () => {
      await refreshEnvironments();
    });
    expect(document.querySelector('[data-slot="split-stage"]')).toBeNull();
  });

  it('从巡检墙点击左侧当前已选中环境返回时，先上报视口再 setViewVisible(true)，且不冗余调用 select', async () => {
    const callOrder: string[] = [];
    const env = makeEnv('alpha');
    const mocks = installMockEnvApi({
      list: vi.fn(async () => [env]),
      selected: vi.fn(async () => 'alpha'),
      setViewport: vi.fn(async () => {
        callOrder.push('setViewport');
      }),
      setViewVisible: vi.fn(async (visible: boolean) => {
        callOrder.push(`setViewVisible:${String(visible)}`);
      }),
    });

    await refreshEnvironments();
    render(<App />);

    await waitFor(() => {
      expect(document.querySelector('[data-slot="fleet-wall-trigger"]')).not.toBeNull();
    });

    const stagePlaceholder = document.querySelector<HTMLElement>('[data-slot="stage-placeholder"]')!;
    mockRect(stagePlaceholder, 1000, 720, 240, 120);

    fireEvent.click(document.querySelector<HTMLButtonElement>('[data-slot="fleet-wall-trigger"]')!);
    await waitFor(() => {
      expect(document.querySelector('[data-slot="fleet-wall"]')).not.toBeNull();
    });

    callOrder.length = 0;
    const sidebarAlpha = document.querySelector<HTMLElement>('[data-env-id="alpha"] [data-slot="list-row-main"]')!;
    fireEvent.click(sidebarAlpha);

    await waitFor(() => {
      expect(document.querySelector('[data-slot="fleet-wall"]')).toBeNull();
      expect(callOrder).toContain('setViewVisible:true');
    });
    expect(callOrder.indexOf('setViewport')).toBeGreaterThanOrEqual(0);
    expect(callOrder.indexOf('setViewport')).toBeLessThan(callOrder.indexOf('setViewVisible:true'));
    expect(mocks.api.select).not.toHaveBeenCalled();
  });

  it('EnvironmentFleetWall 具备防重入锁、停机过期缩略图清理与无 scheme 代理凭据脱敏', async () => {
    vi.useFakeTimers();
    let resolveCapture: ((items: EnvironmentThumbnailItem[]) => void) | undefined;
    const mocks = installMockEnvApi();
    mocks.captureThumbnails.mockImplementation(
      () =>
        new Promise<EnvironmentThumbnailItem[]>((resolve) => {
          resolveCapture = resolve;
        }),
    );

    const runA = makeEnv('run-a', { proxy: 'alice:topsecret@proxy.test:8080/path' });
    const runB = makeEnv('run-b', { proxy: 'http://bob:pw999@b.proxy.test:9090' });

    const { rerender } = render(
      <EnvironmentFleetWall
        environments={[runA, runB]}
        selected="run-a"
        onOpenEnvironment={vi.fn()}
        onStart={vi.fn()}
        onHibernate={vi.fn()}
        onTakeover={vi.fn()}
        onRelease={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });

    // 首次请求悬而未决期间，手动刷新与 8s 定时器都必须被防重入锁拦截
    expect(mocks.captureThumbnails).toHaveBeenCalledTimes(1);
    fireEvent.click(document.querySelector('[data-slot="fleet-refresh-button"]')!);
    await act(async () => {
      vi.advanceTimersByTime(16_000);
      await Promise.resolve();
    });
    expect(mocks.captureThumbnails).toHaveBeenCalledTimes(1);

    // 无 scheme 与有 scheme 代理均严禁露出 userinfo 凭据
    const proxyTextA = document.querySelector('[data-env-id="run-a"]')?.textContent ?? '';
    expect(proxyTextA).not.toContain('alice');
    expect(proxyTextA).not.toContain('topsecret');
    expect(proxyTextA).toContain('proxy.test:8080');

    const proxyTextB = document.querySelector('[data-env-id="run-b"]')?.textContent ?? '';
    expect(proxyTextB).not.toContain('bob');
    expect(proxyTextB).not.toContain('pw999');
    expect(proxyTextB).toContain('b.proxy.test:9090');

    await act(async () => {
      resolveCapture?.([
        { envId: 'run-a', space: 'person', dataUrl: 'data:image/png;base64,AAA', capturedAt: 1 },
        { envId: 'run-b', space: 'person', dataUrl: 'data:image/png;base64,BBB', capturedAt: 1 },
      ]);
      await Promise.resolve();
    });
    expect(document.querySelectorAll('[data-slot="fleet-card"] img').length).toBe(2);

    // run-b 停机进入休眠后，过期 dataUrl 缩略图必须立即清除
    rerender(
      <EnvironmentFleetWall
        environments={[runA, { ...runB, status: 'dormant' }]}
        selected="run-a"
        onOpenEnvironment={vi.fn()}
        onStart={vi.fn()}
        onHibernate={vi.fn()}
        onTakeover={vi.fn()}
        onRelease={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(document.querySelector('[data-env-id="run-b"] img')).toBeNull();
    expect(document.querySelector('[data-env-id="run-a"] img')).not.toBeNull();
  });

  it('主进程权威 onSpaceLayoutMode 与 setSpaceLayoutMode 返回值可立即校正前端分栏状态且不产生回环 IPC', async () => {
    const shortcutListeners = new Set<(shortcut: BrowserShortcut) => void>();
    const env = makeEnv('alpha');
    const mocks = installMockEnvApi({
      list: vi.fn(async () => [env]),
      selected: vi.fn(async () => 'alpha'),
      onBrowserShortcut: vi.fn((cb: (shortcut: BrowserShortcut) => void) => {
        shortcutListeners.add(cb);
        return () => shortcutListeners.delete(cb);
      }),
    });

    await refreshEnvironments();
    render(<App />);

    await waitFor(() => {
      expect(document.querySelector('[data-slot="workbench-card"]')).not.toBeNull();
    });
    const card = document.querySelector<HTMLElement>('[data-slot="workbench-card"]')!;
    mockRect(card, 1180, 820, 240, 40);
    act(() => {
      window.dispatchEvent(new Event('resize'));
      for (const listener of shortcutListeners) listener('toggleSplit');
    });

    await waitFor(() => {
      expect(document.querySelector('[data-slot="split-stage"]')).not.toBeNull();
      expect(mocks.setSpaceLayoutMode).toHaveBeenCalledTimes(1);
    });

    // 主进程下发权威 single（如 CLI/RPC selectSpace、stop+start 合并窗、停靠 DevTools），前端立刻退出双面且不回声 IPC
    act(() => {
      mocks.emitSpaceLayoutMode('single');
    });
    await waitFor(() => {
      expect(document.querySelector('[data-slot="split-stage"]')).toBeNull();
    });
    expect(mocks.setSpaceLayoutMode).toHaveBeenCalledTimes(1);

    // 若调用 setSpaceLayoutMode('split') 时主进程权威返回 { mode: 'single' }，前端必须立即校正回单面
    mocks.setSpaceLayoutMode.mockResolvedValueOnce({ mode: 'single' });
    fireEvent.click(document.querySelector<HTMLButtonElement>('[data-space="split"]')!);
    await waitFor(() => {
      expect(mocks.setSpaceLayoutMode).toHaveBeenCalledTimes(2);
      expect(document.querySelector('[data-slot="split-stage"]')).toBeNull();
    });
  });

  it('0×0 矩形下不抢跑 setViewVisible(true)，待拿到非零矩形上报后才显示原生视图', async () => {
    const env = makeEnv('alpha');
    const mocks = installMockEnvApi({
      list: vi.fn(async () => [env]),
      selected: vi.fn(async () => 'alpha'),
    });

    await refreshEnvironments();
    render(<App />);

    await waitFor(() => {
      expect(document.querySelector('[data-slot="stage-placeholder"]')).not.toBeNull();
    });

    // 初始 0×0 矩形下绝不抢跑调用 setViewVisible(true)
    expect(mocks.api.setViewVisible).not.toHaveBeenCalledWith(true);

    // 尺寸变为有效非零矩形并触发 resize → 先 setViewport 再 setViewVisible(true)
    const stagePlaceholder = document.querySelector<HTMLElement>('[data-slot="stage-placeholder"]')!;
    mockRect(stagePlaceholder, 1000, 720, 240, 120);
    act(() => {
      window.dispatchEvent(new Event('resize'));
    });

    await waitFor(() => {
      expect(mocks.api.setViewport).toHaveBeenCalledWith({ x: 240, y: 120, width: 1000, height: 720 });
      expect(mocks.api.setViewVisible).toHaveBeenCalledWith(true);
    });
  });

  it('在途 setSpaceLayoutMode 期间收到主进程 single 广播时，过期响应不会将前端弹回 split', async () => {
    let resolveInFlight: ((res: { mode: 'split' | 'single' }) => void) | undefined;
    const shortcutListeners = new Set<(shortcut: BrowserShortcut) => void>();
    const env = makeEnv('alpha');
    const mocks = installMockEnvApi({
      list: vi.fn(async () => [env]),
      selected: vi.fn(async () => 'alpha'),
      onBrowserShortcut: vi.fn((cb: (shortcut: BrowserShortcut) => void) => {
        shortcutListeners.add(cb);
        return () => shortcutListeners.delete(cb);
      }),
    });

    await refreshEnvironments();
    render(<App />);

    await waitFor(() => {
      expect(document.querySelector('[data-slot="workbench-card"]')).not.toBeNull();
    });
    const card = document.querySelector<HTMLElement>('[data-slot="workbench-card"]')!;
    mockRect(card, 1180, 820, 240, 40);
    act(() => {
      window.dispatchEvent(new Event('resize'));
      for (const listener of shortcutListeners) listener('toggleSplit');
    });

    await waitFor(() => {
      expect(mocks.setSpaceLayoutMode).toHaveBeenCalledWith('split');
      expect(document.querySelector('[data-slot="split-stage"]')).not.toBeNull();
    });

    // 切回 single 时挂起 IPC；在途期间收到主进程权威 single 广播，随后过期响应返回 { mode: 'split' } 也不得弹回
    mocks.setSpaceLayoutMode.mockImplementationOnce(
      () =>
        new Promise<{ mode: 'split' | 'single' }>((resolve) => {
          resolveInFlight = resolve;
        }),
    );
    fireEvent.click(document.querySelector<HTMLButtonElement>('[data-space="split"]')!);
    await waitFor(() => {
      expect(mocks.setSpaceLayoutMode).toHaveBeenLastCalledWith('single');
    });

    act(() => {
      mocks.emitSpaceLayoutMode('single');
    });
    await act(async () => {
      resolveInFlight?.({ mode: 'split' });
      await Promise.resolve();
    });

    expect(document.querySelector('[data-slot="split-stage"]')).toBeNull();
    expect(mocks.setSpaceLayoutMode).toHaveBeenCalledTimes(2);
  });

  it('巡检墙在首个 captureThumbnails 未决期间新增运行环境时，完成后立即补拉最新集合', async () => {
    vi.useFakeTimers();
    const resolvers: Array<(items: EnvironmentThumbnailItem[]) => void> = [];
    const mocks = installMockEnvApi();
    mocks.captureThumbnails.mockImplementation(
      () =>
        new Promise<EnvironmentThumbnailItem[]>((resolve) => {
          resolvers.push(resolve);
        }),
    );

    const runA = makeEnv('run-a');
    const runB = makeEnv('run-b');

    const { rerender } = render(
      <EnvironmentFleetWall
        environments={[runA]}
        selected="run-a"
        onOpenEnvironment={vi.fn()}
        onStart={vi.fn()}
        onHibernate={vi.fn()}
        onTakeover={vi.fn()}
        onRelease={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });

    expect(mocks.captureThumbnails).toHaveBeenCalledTimes(1);
    expect(mocks.captureThumbnails).toHaveBeenNthCalledWith(1, ['run-a']);

    // 请求未决期间 run-b 启动，runningIdsKey 变化入队待补拉
    rerender(
      <EnvironmentFleetWall
        environments={[runA, runB]}
        selected="run-a"
        onOpenEnvironment={vi.fn()}
        onStart={vi.fn()}
        onHibernate={vi.fn()}
        onTakeover={vi.fn()}
        onRelease={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(mocks.captureThumbnails).toHaveBeenCalledTimes(1);

    // 首个请求 resolve 后，无需等 8s 定时器即自动补拉 ['run-a', 'run-b']
    await act(async () => {
      resolvers[0]?.([{ envId: 'run-a', space: 'person', dataUrl: 'data:image/png;base64,AAA', capturedAt: 1 }]);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mocks.captureThumbnails).toHaveBeenCalledTimes(2);
    expect(mocks.captureThumbnails).toHaveBeenNthCalledWith(2, ['run-a', 'run-b']);

    await act(async () => {
      resolvers[1]?.([
        { envId: 'run-a', space: 'person', dataUrl: 'data:image/png;base64,AAA', capturedAt: 2 },
        { envId: 'run-b', space: 'person', dataUrl: 'data:image/png;base64,BBB', capturedAt: 2 },
      ]);
      await Promise.resolve();
    });
    expect(document.querySelectorAll('[data-slot="fleet-card"] img').length).toBe(2);
  });

  it('setSpaceLayoutMode 被拒返回 single 时不发陈旧 setSplitViewport/抢跑显隐；reject 时自动回滚单面', async () => {
    const shortcutListeners = new Set<(shortcut: BrowserShortcut) => void>();
    const env = makeEnv('alpha');
    const mocks = installMockEnvApi({
      list: vi.fn(async () => [env]),
      selected: vi.fn(async () => 'alpha'),
      onBrowserShortcut: vi.fn((cb: (shortcut: BrowserShortcut) => void) => {
        shortcutListeners.add(cb);
        return () => shortcutListeners.delete(cb);
      }),
    });

    await refreshEnvironments();
    render(<App />);

    await waitFor(() => {
      expect(document.querySelector('[data-slot="workbench-card"]')).not.toBeNull();
    });
    const card = document.querySelector<HTMLElement>('[data-slot="workbench-card"]')!;
    mockRect(card, 1180, 820, 240, 40);
    const stagePlaceholder = document.querySelector<HTMLElement>('[data-slot="stage-placeholder"]')!;
    mockRect(stagePlaceholder, 1000, 720, 240, 120);
    act(() => {
      window.dispatchEvent(new Event('resize'));
    });

    await waitFor(() => {
      expect(mocks.api.setViewVisible).toHaveBeenCalledWith(true);
    });
    (mocks.api.setViewVisible as ReturnType<typeof vi.fn>).mockClear();
    mocks.setSplitViewport.mockClear();

    // 1) 主进程拒绝双面返回 { mode: 'single' }：不发出陈旧 setSplitViewport，也不抢跑错模式的 setViewVisible(true)
    mocks.setSpaceLayoutMode.mockResolvedValueOnce({ mode: 'single' });
    act(() => {
      for (const listener of shortcutListeners) listener('toggleSplit');
    });
    await waitFor(() => {
      expect(mocks.setSpaceLayoutMode).toHaveBeenCalledWith('split');
      expect(document.querySelector('[data-slot="split-stage"]')).toBeNull();
    });
    expect(mocks.setSplitViewport).not.toHaveBeenCalled();

    // 2) setSpaceLayoutMode('split') 抛出异常：前端自动回滚到 single
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mocks.setSpaceLayoutMode.mockRejectedValueOnce(new Error('ipc down'));
    fireEvent.click(document.querySelector<HTMLButtonElement>('[data-space="split"]')!);
    await waitFor(() => {
      expect(document.querySelector('[data-slot="split-stage"]')).toBeNull();
    });
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('从巡检墙点击不同环境返回时，严格等待 select(targetId) 完成后再上报视口与 setViewVisible(true)', async () => {
    const order: string[] = [];
    let resolveSelect: (() => void) | undefined;
    const envs = [makeEnv('alpha'), makeEnv('beta')];
    const mocks = installMockEnvApi({
      list: vi.fn(async () => envs),
      selected: vi.fn(async () => 'alpha'),
      select: vi.fn(
        (id: string) =>
          new Promise<void>((resolve) => {
            order.push(`select-start:${id}`);
            resolveSelect = () => {
              order.push(`select-end:${id}`);
              resolve();
            };
          }),
      ),
      setViewport: vi.fn(async () => {
        order.push('setViewport');
      }),
      setViewVisible: vi.fn(async (visible: boolean) => {
        order.push(`setViewVisible:${String(visible)}`);
      }),
    });

    await refreshEnvironments();
    render(<App />);

    await waitFor(() => {
      expect(document.querySelector('[data-slot="fleet-wall-trigger"]')).not.toBeNull();
    });
    const stagePlaceholder = document.querySelector<HTMLElement>('[data-slot="stage-placeholder"]')!;
    mockRect(stagePlaceholder, 1000, 720, 240, 120);

    fireEvent.click(document.querySelector<HTMLButtonElement>('[data-slot="fleet-wall-trigger"]')!);
    await waitFor(() => {
      expect(document.querySelector('[data-slot="fleet-wall"]')).not.toBeNull();
    });

    order.length = 0;
    fireEvent.click(
      document.querySelector<HTMLButtonElement>('[data-env-id="beta"] [data-slot="fleet-card-preview"]')!,
    );
    await waitFor(() => {
      expect(mocks.api.select).toHaveBeenCalledWith('beta');
    });

    // select('beta') 尚未 resolve 前，绝不能抢跑 setViewport 或 setViewVisible(true)
    expect(order).not.toContain('setViewport');
    expect(order).not.toContain('setViewVisible:true');

    await act(async () => {
      resolveSelect?.();
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(order).toContain('setViewVisible:true');
    });
    expect(order.indexOf('select-end:beta')).toBeLessThan(order.indexOf('setViewport'));
    expect(order.indexOf('setViewport')).toBeLessThan(order.indexOf('setViewVisible:true'));
  });

  it('双面切回单面后 stageRef 重新挂载 ResizeObserver 且 stageSize 恢复实时更新', async () => {
    const observedMap = new Map<Element, ResizeObserverCallback>();
    const OriginalRO = globalThis.ResizeObserver;
    class TrackingResizeObserver {
      #cb: ResizeObserverCallback;
      constructor(cb: ResizeObserverCallback) {
        this.#cb = cb;
      }
      observe(target: Element) {
        observedMap.set(target, this.#cb);
      }
      unobserve(target: Element) {
        observedMap.delete(target);
      }
      disconnect() {
        for (const [el, cb] of observedMap) {
          if (cb === this.#cb) observedMap.delete(el);
        }
      }
    }
    vi.stubGlobal('ResizeObserver', TrackingResizeObserver);

    try {
      installMockEnvApi({
        getViewportPreset: vi.fn(async () => ({ preset: 'desktop-1440' as const })),
      });
      const env = makeEnv('alpha');
      const stageRef = createRef<HTMLDivElement>();
      const personStageRef = createRef<HTMLDivElement>();
      const agentStageRef = createRef<HTMLDivElement>();

      const renderStage = (mode: 'single' | 'split') => (
        <TooltipProvider>
          <EnvironmentStage
            current={env}
            events={[]}
            snapshotLoading={false}
            onRefreshSnapshot={vi.fn()}
            onReadCookies={vi.fn()}
            consoleEntries={[]}
            networkEntries={[]}
            netRules={[]}
            netHits={[]}
            onNetRuleToggle={vi.fn()}
            stageRef={stageRef}
            personStageRef={personStageRef}
            agentStageRef={agentStageRef}
            spaceLayoutMode={mode}
            onStart={vi.fn()}
            onStartAndNavigate={vi.fn()}
            onTabSelect={vi.fn()}
            onTabClose={vi.fn()}
            onTabCreate={vi.fn()}
            onTabReopen={vi.fn()}
            onNavigate={vi.fn()}
          />
        </TooltipProvider>
      );

      const { rerender } = render(renderStage('single'));
      const firstStageEl = document.querySelector<HTMLElement>('[data-slot="stage-placeholder"]')!;
      expect(observedMap.has(firstStageEl)).toBe(true);

      // 进入双面：单面占位卸载，旧 observer 清理
      rerender(renderStage('split'));
      expect(document.querySelector('[data-slot="stage-placeholder"]')).toBeNull();
      expect(observedMap.has(firstStageEl)).toBe(false);

      // 切回单面：新 stage-placeholder 必须被重新 observe 且尺寸变动会刷新模拟视口画布
      rerender(renderStage('single'));
      const secondStageEl = document.querySelector<HTMLElement>('[data-slot="stage-placeholder"]')!;
      expect(secondStageEl).not.toBe(firstStageEl);
      expect(observedMap.has(secondStageEl)).toBe(true);

      mockRect(secondStageEl, 980, 640, 0, 0);
      act(() => {
        const cb = observedMap.get(secondStageEl);
        cb?.([], {} as ResizeObserver);
      });

      await waitFor(() => {
        const canvas = document.querySelector<HTMLElement>('[data-slot="viewport-canvas"]');
        expect(canvas?.style.width).toBe('980px');
        expect(canvas?.style.height).toBe('640px');
      });
    } finally {
      vi.stubGlobal('ResizeObserver', OriginalRO);
    }
  });

  it('双面态下 ⌘F 按激活分屏容器正常触发 openPopover(find-in-page)', async () => {
    const shortcutListeners = new Set<(shortcut: BrowserShortcut) => void>();
    const mocks = installMockEnvApi({
      onBrowserShortcut: vi.fn((cb: (shortcut: BrowserShortcut) => void) => {
        shortcutListeners.add(cb);
        return () => shortcutListeners.delete(cb);
      }),
    });
    const personStageRef = createRef<HTMLDivElement>();
    const agentStageRef = createRef<HTMLDivElement>();

    const renderWithSpace = (activeSpaceId: 'person' | 'agent') => (
      <TooltipProvider>
        <EnvironmentStage
          current={makeEnv('alpha', { activeSpaceId })}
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
          personStageRef={personStageRef}
          agentStageRef={agentStageRef}
          spaceLayoutMode="split"
          onStart={vi.fn()}
          onStartAndNavigate={vi.fn()}
          onTabSelect={vi.fn()}
          onTabClose={vi.fn()}
          onTabCreate={vi.fn()}
          onTabReopen={vi.fn()}
          onNavigate={vi.fn()}
        />
      </TooltipProvider>
    );

    const { rerender } = render(renderWithSpace('person'));
    mockRect(document.querySelector('[data-slot="stage-placeholder-person"]')!, 500, 700, 100, 80);
    mockRect(document.querySelector('[data-slot="stage-placeholder-agent"]')!, 500, 700, 620, 80);

    act(() => {
      for (const listener of shortcutListeners) listener('find');
    });
    expect(mocks.openPopover).toHaveBeenLastCalledWith(
      expect.objectContaining({
        id: 'find-in-page',
        anchorRect: expect.objectContaining({ x: 260, y: 88 }),
        props: { envId: 'alpha', space: 'person' },
      }),
    );

    // 激活空间为 agent 时定位到右侧分屏容器
    rerender(renderWithSpace('agent'));
    mockRect(document.querySelector('[data-slot="stage-placeholder-person"]')!, 500, 700, 100, 80);
    mockRect(document.querySelector('[data-slot="stage-placeholder-agent"]')!, 500, 700, 620, 80);

    act(() => {
      for (const listener of shortcutListeners) listener('find');
    });
    expect(mocks.openPopover).toHaveBeenLastCalledWith(
      expect.objectContaining({
        id: 'find-in-page',
        anchorRect: expect.objectContaining({ x: 780, y: 88 }),
        props: { envId: 'alpha', space: 'agent' },
      }),
    );
  });

  it('macOS 输入框内 Ctrl+E / Ctrl+B 及编辑区 Cmd 快捷键不被劫持，非编辑区主修饰键生效', async () => {
    const env = makeEnv('alpha');
    installMockEnvApi({
      platform: 'darwin',
      list: vi.fn(async () => [env]),
      selected: vi.fn(async () => 'alpha'),
    });

    await refreshEnvironments();
    render(<App />);

    await waitFor(() => {
      expect(document.querySelector('[data-slot="app-frame"]')).not.toBeNull();
    });

    const appFrame = document.querySelector<HTMLElement>('[data-slot="app-frame"]')!;
    const sidebarSearch = document.querySelector<HTMLInputElement>('[data-slot="sidebar-input"]')!;
    expect(appFrame.dataset.sidebarMode).toBe('expanded');
    expect(document.querySelector('[data-slot="fleet-wall"]')).toBeNull();

    // macOS 输入框内 Ctrl+E / Ctrl+B 与 Cmd+E / Cmd+B 均不得劫持
    fireEvent.keyDown(sidebarSearch, { key: 'e', ctrlKey: true });
    fireEvent.keyDown(sidebarSearch, { key: 'b', ctrlKey: true });
    fireEvent.keyDown(sidebarSearch, { key: 'e', metaKey: true });
    fireEvent.keyDown(sidebarSearch, { key: 'b', metaKey: true });
    expect(document.querySelector('[data-slot="fleet-wall"]')).toBeNull();
    expect(appFrame.dataset.sidebarMode).toBe('expanded');

    // macOS 非编辑区 Ctrl+E / Ctrl+B 也不应触发（只认 metaKey && !ctrlKey）
    fireEvent.keyDown(window, { key: 'e', ctrlKey: true });
    fireEvent.keyDown(window, { key: 'b', ctrlKey: true });
    expect(document.querySelector('[data-slot="fleet-wall"]')).toBeNull();
    expect(appFrame.dataset.sidebarMode).toBe('expanded');

    // [role="dialog"] 内按 Cmd+E 也不得劫持
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    document.body.appendChild(dialog);
    fireEvent.keyDown(dialog, { key: 'e', metaKey: true });
    expect(document.querySelector('[data-slot="fleet-wall"]')).toBeNull();
    dialog.remove();

    // macOS 非编辑区 Cmd+E 打开巡检墙，Cmd+B 折叠侧栏
    fireEvent.keyDown(window, { key: 'e', metaKey: true });
    await waitFor(() => {
      expect(document.querySelector('[data-slot="fleet-wall"]')).not.toBeNull();
    });
    fireEvent.keyDown(window, { key: 'b', metaKey: true });
    await waitFor(() => {
      expect(appFrame.dataset.sidebarMode).toBe('compact');
    });
  });

  it('双面态人工接管隐藏顶部重复接管条、Agent 托管不锁死左侧顶栏且我的空间空 URL 不串显 currentUrl', async () => {
    const shortcutListeners = new Set<(shortcut: BrowserShortcut) => void>();
    const humanTakeoverEnv = makeEnv('alpha', {
      activeSpaceId: 'agent',
      owner: 'human',
      currentUrl: 'https://agent-only.test/secret-page',
      spaces: makeSpaces({ agentOwner: 'human' }),
    });
    let activeEnv = humanTakeoverEnv;
    installMockEnvApi({
      list: vi.fn(async () => [activeEnv]),
      selected: vi.fn(async () => 'alpha'),
      onBrowserShortcut: vi.fn((cb: (shortcut: BrowserShortcut) => void) => {
        shortcutListeners.add(cb);
        return () => shortcutListeners.delete(cb);
      }),
    });

    await refreshEnvironments();
    render(<App />);

    await waitFor(() => {
      expect(document.querySelector('[data-slot="human-takeover-bar"]')).not.toBeNull();
    });

    const card = document.querySelector<HTMLElement>('[data-slot="workbench-card"]')!;
    mockRect(card, 1180, 820, 240, 40);
    act(() => {
      window.dispatchEvent(new Event('resize'));
      for (const listener of shortcutListeners) listener('toggleSplit');
    });

    // 双面态：顶部 human-takeover-bar 消失，只保留右侧分屏面板头的「交还给 Agent」按钮
    await waitFor(() => {
      expect(document.querySelector('[data-slot="split-stage"]')).not.toBeNull();
      expect(document.querySelector('[data-slot="human-takeover-bar"]')).toBeNull();
      expect(document.querySelector('[data-slot="split-agent-release"]')).not.toBeNull();
    });

    // 切换为 Agent 托管中且 personSpace 无标签、currentUrl 指向 Agent 页面
    const emptyPersonSpaces = makeSpaces({ agentOwner: 'agent', agentSessionActive: true });
    emptyPersonSpaces[0] = { ...emptyPersonSpaces[0], tabs: [], activeTabId: undefined };
    activeEnv = makeEnv('alpha', {
      activeSpaceId: 'agent',
      owner: 'agent',
      currentUrl: 'https://agent-only.test/secret-page',
      spaces: emptyPersonSpaces,
    });
    await act(async () => {
      await refreshEnvironments();
    });

    // 1) split-pane-header-person 绝不回退串显 Agent 的 currentUrl
    expect(document.querySelector('[data-slot="split-pane-header-person"]')?.textContent).not.toContain(
      'agent-only.test',
    );
    // 2) 地址栏锚定 person 空间，不被 Agent 托管锁死（可编辑）
    const addressInput = screen.getByRole('combobox', { name: '地址栏' }) as HTMLInputElement;
    expect(addressInput.readOnly).toBe(false);
    expect(addressInput.value).not.toContain('agent-only.test');
  });

  it('detach 模式打开 DevTools 不拆掉双面；onOpenInspector 遵守右侧 DevTools 互斥', async () => {
    const shortcutListeners = new Set<(shortcut: BrowserShortcut) => void>();
    let dtState: { open: boolean; dock: 'right' | 'bottom' | 'detach'; size: number } = {
      open: false,
      dock: 'detach',
      size: 420,
    };
    const env = makeEnv('alpha');
    const mocks = installMockEnvApi({
      list: vi.fn(async () => [env]),
      selected: vi.fn(async () => 'alpha'),
      getDevToolsState: vi.fn(async () => dtState),
      onBrowserShortcut: vi.fn((cb: (shortcut: BrowserShortcut) => void) => {
        shortcutListeners.add(cb);
        return () => shortcutListeners.delete(cb);
      }),
    });

    setInspectorDock('right');
    setInspectorOpen(false);
    await refreshEnvironments();
    render(<App />);

    await waitFor(() => {
      expect(document.querySelector('[data-slot="workbench-card"]')).not.toBeNull();
    });
    const card = document.querySelector<HTMLElement>('[data-slot="workbench-card"]')!;
    mockRect(card, 1180, 820, 240, 40);
    act(() => {
      window.dispatchEvent(new Event('resize'));
      for (const listener of shortcutListeners) listener('toggleSplit');
    });

    await waitFor(() => {
      expect(document.querySelector('[data-slot="split-stage"]')).not.toBeNull();
    });

    // detach 模式下触发 DevTools 快捷键：打开独立 DevTools 但保留双面同屏，不发 single 回落
    mocks.setSpaceLayoutMode.mockClear();
    act(() => {
      for (const listener of shortcutListeners) listener('devtools');
    });
    await waitFor(() => {
      expect(mocks.api.openDevTools).toHaveBeenCalledWith('alpha', 'person');
    });
    expect(mocks.setSpaceLayoutMode).not.toHaveBeenCalledWith('single');
    expect(document.querySelector('[data-slot="split-stage"]')).not.toBeNull();

    // 切回单面并设右侧 DevTools 已开，随后由 onOpenInspector 触发打开右侧检查器 → 必须关闭冲突的右侧 DevTools
    dtState = { open: true, dock: 'right', size: 420 };
    act(() => {
      mocks.emitSpaceLayoutMode('single');
    });
    await waitFor(() => {
      expect(document.querySelector('[data-slot="split-stage"]')).toBeNull();
    });
    act(() => {
      mocks.emitOpenInspector({ envId: 'alpha', tab: 'events' });
    });
    await waitFor(() => {
      expect(mocks.api.closeDevTools).toHaveBeenCalledWith('alpha', 'person');
      expect(document.querySelector('[data-slot="inspector-pane"]')).not.toBeNull();
      expect(document.querySelector('[data-slot="panel-exclusivity-bar"]')).not.toBeNull();
    });

    setInspectorOpen(false);
    setInspectorDock('bottom');
  });

  it('setSpaceLayoutMode 退出双面（split -> single）失败时回滚至 split，且 0 环境侧栏点击设置可 toggle 返回', async () => {
    const shortcutListeners = new Set<(shortcut: BrowserShortcut) => void>();
    const env = makeEnv('alpha');
    const mocks = installMockEnvApi({
      list: vi.fn(async () => [env]),
      selected: vi.fn(async () => 'alpha'),
      onBrowserShortcut: vi.fn((cb: (shortcut: BrowserShortcut) => void) => {
        shortcutListeners.add(cb);
        return () => shortcutListeners.delete(cb);
      }),
    });

    await refreshEnvironments();
    const { unmount } = render(<App />);

    await waitFor(() => {
      expect(document.querySelector('[data-slot="workbench-card"]')).not.toBeNull();
    });
    const card = document.querySelector<HTMLElement>('[data-slot="workbench-card"]')!;
    mockRect(card, 1180, 820, 240, 40);
    act(() => {
      window.dispatchEvent(new Event('resize'));
      for (const listener of shortcutListeners) listener('toggleSplit');
    });
    await waitFor(() => {
      expect(document.querySelector('[data-slot="split-stage"]')).not.toBeNull();
    });

    // 退出双面时 IPC 抛错 → 必须回滚到 split，不卡在失败的乐观 single 态
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mocks.setSpaceLayoutMode.mockRejectedValueOnce(new Error('exit split ipc failed'));
    fireEvent.click(document.querySelector<HTMLButtonElement>('[data-space="split"]')!);
    await waitFor(() => {
      expect(warnSpy).toHaveBeenCalled();
      expect(document.querySelector('[data-slot="split-stage"]')).not.toBeNull();
    });
    warnSpy.mockRestore();

    // 0 环境时，侧栏点击设置打开、再次点击设置 toggle 返回环境视图
    unmount();
    installMockEnvApi({
      list: vi.fn(async () => []),
      selected: vi.fn(async () => null),
    });
    await refreshEnvironments();
    render(<App />);

    const settingsBtn = document.querySelector<HTMLButtonElement>('[data-slot="settings-trigger"]')!;
    fireEvent.click(settingsBtn);
    await waitFor(() => {
      expect(settingsBtn.getAttribute('aria-current')).toBe('page');
    });
    fireEvent.click(settingsBtn);
    await waitFor(() => {
      expect(settingsBtn.getAttribute('aria-current')).toBeNull();
    });
  });

  it('巡检墙瞬态抓拍失败保留旧缩略图、搜索不命中代理密码明文、runningIdsKey 归零清待补拉，且单用户名 token URL 脱敏', async () => {
    // 1) 单用户名 token URL 与代理脱敏单源校验
    expect(redactUrl('https://ghp_secret_token@github.com/org/repo?token=tok123')).toBe(
      'https://%5BREDACTED%5D@github.com/org/repo?token=%5BREDACTED%5D',
    );
    expect(redactProxyUrl('http://alice:super-secret-pw@proxy.corp:8080')).toBe('proxy.corp:8080');

    vi.useFakeTimers();
    const resolvers: Array<(items: EnvironmentThumbnailItem[]) => void> = [];
    const mocks = installMockEnvApi();
    mocks.captureThumbnails.mockImplementation(
      () =>
        new Promise<EnvironmentThumbnailItem[]>((resolve) => {
          resolvers.push(resolve);
        }),
    );

    const runEnv = makeEnv('run-sec', {
      proxy: 'http://alice:super-secret-pw@proxy.corp:8080',
      currentUrl: 'https://ghp_secret_token@github.com/org/repo?api_key=k999',
    });

    const { rerender } = render(
      <EnvironmentFleetWall
        environments={[runEnv]}
        selected="run-sec"
        onOpenEnvironment={vi.fn()}
        onStart={vi.fn()}
        onHibernate={vi.fn()}
        onTakeover={vi.fn()}
        onRelease={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });

    // 首次抓拍成功拿到有效缩略图
    await act(async () => {
      resolvers[0]?.([{ envId: 'run-sec', space: 'person', dataUrl: 'data:image/png;base64,VALID', capturedAt: 10 }]);
      await Promise.resolve();
    });
    expect(document.querySelector<HTMLImageElement>('[data-env-id="run-sec"] img')?.src).toContain('VALID');

    // URL 展示中已脱敏单用户名 token 与 api_key
    const urlText = document.querySelector('[data-env-id="run-sec"] [data-slot="fleet-card-url"]')?.textContent ?? '';
    expect(urlText).not.toContain('ghp_secret_token');
    expect(urlText).not.toContain('k999');

    // 巡检墙搜索代理密码或 URL token 明文不得命中，搜索 host 可正常命中
    const searchInput = screen.getByRole('textbox', { name: '筛选巡检环境' });
    fireEvent.change(searchInput, { target: { value: 'super-secret-pw' } });
    expect(document.querySelectorAll('[data-slot="fleet-card"]').length).toBe(0);
    fireEvent.change(searchInput, { target: { value: 'ghp_secret_token' } });
    expect(document.querySelectorAll('[data-slot="fleet-card"]').length).toBe(0);
    fireEvent.change(searchInput, { target: { value: 'proxy.corp' } });
    expect(document.querySelectorAll('[data-slot="fleet-card"]').length).toBe(1);
    fireEvent.change(searchInput, { target: { value: '' } });

    // 第二次刷新发生瞬态抓拍错误（无 dataUrl、有 error）→ 必须保留既有有效缩略图
    fireEvent.click(document.querySelector('[data-slot="fleet-refresh-button"]')!);
    await act(async () => {
      resolvers[1]?.([{ envId: 'run-sec', space: 'person', error: 'capture timeout', capturedAt: 20 }]);
      await Promise.resolve();
    });
    expect(document.querySelector<HTMLImageElement>('[data-env-id="run-sec"] img')?.src).toContain('VALID');

    // 第三次抓拍在途时再排队待补拉，随后全部运行中环境停机（runningIdsKey 归零）→ 首个 resolve 后不再补发陈旧抓拍
    fireEvent.click(document.querySelector('[data-slot="fleet-refresh-button"]')!);
    expect(mocks.captureThumbnails).toHaveBeenCalledTimes(3);
    fireEvent.click(document.querySelector('[data-slot="fleet-refresh-button"]')!);
    rerender(
      <EnvironmentFleetWall
        environments={[{ ...runEnv, status: 'stopped' }]}
        selected="run-sec"
        onOpenEnvironment={vi.fn()}
        onStart={vi.fn()}
        onHibernate={vi.fn()}
        onTakeover={vi.fn()}
        onRelease={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    await act(async () => {
      resolvers[2]?.([{ envId: 'run-sec', space: 'person', dataUrl: 'data:image/png;base64,STALE', capturedAt: 30 }]);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mocks.captureThumbnails).toHaveBeenCalledTimes(3);
    expect(document.querySelector('[data-env-id="run-sec"] img')).toBeNull();
  });
});
