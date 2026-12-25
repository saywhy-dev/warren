import { createRef } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import { EnvironmentFleetWall } from '@/features/environments/environment-fleet-wall';
import { EnvironmentStage } from '@/features/environments/environment-stage';
import { setInspectorDock, setInspectorOpen, setInspectorTab } from '@/state/navigation-store';
import type { BrowserShortcut, DownloadItemInfo, Environment, EnvironmentSpace, EnvApi } from '@shared/types';
import { installMockEnvApi } from './setup';

type PluginShortcutPayload = Parameters<Parameters<EnvApi['onPluginShortcut']>[0]>[0];

function makeSpaces(envId: string, options?: { agentOwner?: 'none' | 'agent' | 'human' }): EnvironmentSpace[] {
  const now = '2026-12-26T00:00:00.000Z';
  return [
    {
      id: 'person',
      label: '我的空间',
      owner: 'human',
      activeTabId: `${envId}-p1`,
      tabs: [
        {
          id: `${envId}-p1`,
          space: 'person',
          title: `我的页 ${envId}`,
          url: `https://example.com/${envId}/person`,
          loading: false,
          audible: false,
          muted: false,
          documentVersion: 1,
          createdAt: now,
        },
      ],
    },
    {
      id: 'agent',
      label: 'Agent 空间',
      owner: options?.agentOwner ?? 'none',
      activeTabId: `${envId}-a1`,
      tabs: [
        {
          id: `${envId}-a1`,
          space: 'agent',
          title: `Agent 页 ${envId}`,
          url: `https://example.com/${envId}/agent`,
          loading: false,
          audible: false,
          muted: false,
          documentVersion: 1,
          createdAt: now,
        },
      ],
    },
  ];
}

function makeEnv(id: string, overrides: Partial<Environment> = {}): Environment {
  const now = '2026-12-26T00:00:00.000Z';
  return {
    id,
    name: `Env ${id}`,
    storagePath: `/tmp/warren-${id}`,
    createdBy: 'human',
    status: 'running',
    headed: true,
    order: 0,
    createdAt: now,
    updatedAt: now,
    owner: 'none',
    activeSpaceId: 'person',
    spaces: makeSpaces(id),
    ...overrides,
  };
}

function makeStageProps(current: Environment, overrides: Record<string, unknown> = {}) {
  return {
    current,
    events: [],
    snapshot: null,
    snapshotLoading: false,
    onRefreshSnapshot: vi.fn(),
    cookies: [],
    cookiesLoading: false,
    cookiesError: undefined,
    onReadCookies: vi.fn(),
    consoleEntries: [],
    networkEntries: [],
    netRules: [],
    netHits: [],
    onNetRuleToggle: vi.fn(),
    stageRef: createRef<HTMLDivElement>(),
    nav: {
      url: `https://example.com/${current.id}/person`,
      loading: false,
      canGoBack: false,
      canGoForward: false,
    },
    onNavigate: vi.fn(),
    onStart: vi.fn(),
    onStartAndNavigate: vi.fn(),
    onTabSelect: vi.fn(),
    onTabClose: vi.fn(),
    onTabCreate: vi.fn(),
    onTabReopen: vi.fn(),
    onTakeover: vi.fn(),
    onRelease: vi.fn(),
    onFinishSession: vi.fn(),
    onApproveControl: vi.fn(),
    onRejectControl: vi.fn(),
    onSelectSpace: vi.fn(),
    onTogglePin: vi.fn(),
    ...overrides,
  };
}

function getCardOrderIds(container: HTMLElement): string[] {
  return [...container.querySelectorAll<HTMLElement>('[data-slot="fleet-card"][data-env-id]')].map(
    (el) => el.dataset.envId ?? '',
  );
}

describe('G1-W6 四大渲染层交互不变量', () => {
  beforeEach(() => {
    localStorage.clear();
    setInspectorOpen(false);
    setInspectorDock('right');
    setInspectorTab('events');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('不变量 ①：EnvironmentFleetWall 悬停/聚焦冻结重排，离开并失焦后立即恢复最新优先级顺序', () => {
    installMockEnvApi();
    const env1 = makeEnv('e1', { order: 0 });
    const env2 = makeEnv('e2', { order: 1 });
    const baseProps = {
      onOpenEnvironment: vi.fn(),
      onStart: vi.fn(),
      onHibernate: vi.fn(),
      onTakeover: vi.fn(),
      onRelease: vi.fn(),
      onClose: vi.fn(),
    };

    const { container, rerender } = render(<EnvironmentFleetWall environments={[env1, env2]} {...baseProps} />);
    expect(getCardOrderIds(container)).toEqual(['e1', 'e2']);

    const card2 = container.querySelector<HTMLElement>('[data-slot="fleet-card"][data-env-id="e2"]');
    expect(card2).not.toBeNull();

    // 悬停卡片 e2 → 锁定当前顺序
    fireEvent.pointerEnter(card2!);

    const env2Attention = makeEnv('e2', {
      order: 1,
      controlSummary: {
        state: 'awaiting-approval',
        writeOwner: 'none',
        canAgentRecover: 'needs-approval',
        callerLabel: 'Agent-A',
      },
    });
    rerender(<EnvironmentFleetWall environments={[env1, env2Attention]} {...baseProps} />);
    expect(getCardOrderIds(container)).toEqual(['e1', 'e2']);

    // 悬停离开 → 解除锁定，e2 立刻升至 attention 桶排在 e1 之前
    fireEvent.pointerLeave(card2!);
    expect(getCardOrderIds(container)).toEqual(['e2', 'e1']);

    // 聚焦卡片 e1 → 再次锁定顺序
    const card1 = container.querySelector<HTMLElement>('[data-slot="fleet-card"][data-env-id="e1"]');
    expect(card1).not.toBeNull();
    fireEvent.focus(card1!);

    const env2IdleAgain = makeEnv('e2', { order: 1 });
    rerender(<EnvironmentFleetWall environments={[env1, env2IdleAgain]} {...baseProps} />);
    expect(getCardOrderIds(container)).toEqual(['e2', 'e1']);

    // 焦点离开卡片 e1 → 解除锁定，恢复 e1 在 e2 之前
    fireEvent.blur(card1!, { relatedTarget: null });
    expect(getCardOrderIds(container)).toEqual(['e1', 'e2']);
  });

  it('不变量 ②：EnvironmentStage 面板/横幅独占互斥，检查器拖拽尺寸写入并恢复 localStorage', async () => {
    const devToolsState = { open: false, dock: 'right' as const, size: 420 };
    installMockEnvApi({
      getDevToolsState: vi.fn(async () => ({ ...devToolsState })),
      openDevTools: vi.fn(async () => {
        devToolsState.open = true;
      }),
      closeDevTools: vi.fn(async () => {
        devToolsState.open = false;
      }),
    });

    // ① 窄容器下右侧 Inspector + 右侧 DevTools 触发独占互斥
    setInspectorOpen(true);
    setInspectorDock('right');
    const env = makeEnv('e1', {
      activeSpaceId: 'agent',
      owner: 'human',
      spaces: makeSpaces('e1', { agentOwner: 'human' }),
      controlSummary: {
        state: 'human-takeover',
        writeOwner: 'human',
        canAgentRecover: 'blocked-by-takeover',
      },
    });
    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.dataset.slot === 'stage-container') {
        return { width: 900, height: 700, top: 0, left: 0, right: 900, bottom: 700, x: 0, y: 0, toJSON: () => ({}) };
      }
      if (this.dataset.slot === 'stage-placeholder') {
        return { width: 520, height: 680, top: 0, left: 0, right: 520, bottom: 680, x: 0, y: 0, toJSON: () => ({}) };
      }
      return { width: 320, height: 40, top: 0, left: 0, right: 320, bottom: 40, x: 0, y: 0, toJSON: () => ({}) };
    });

    const { container, unmount } = render(
      <TooltipProvider>
        <EnvironmentStage {...makeStageProps(env)} />
      </TooltipProvider>,
    );

    // 横幅互斥：human-takeover-bar 显示时，不重复显示 agent-control-bar
    expect(container.querySelector('[data-slot="human-takeover-bar"]')).not.toBeNull();
    expect(container.querySelector('[data-slot="agent-control-bar"]')).toBeNull();

    // 右侧检查器调整宽度 → 持久化到 localStorage
    const resizer = screen.getByRole('separator', { name: '调整右侧工作台宽度' });
    fireEvent.keyDown(resizer, { key: 'ArrowLeft' });
    const persistedWidth = Number(localStorage.getItem('warren.inspector.width'));
    expect(persistedWidth).toBeGreaterThan(360);

    // 底部检查器调整高度 → 持久化到 localStorage
    act(() => {
      setInspectorDock('bottom');
    });
    const bottomResizer = await screen.findByRole('separator', { name: '调整底部检查器高度' });
    fireEvent.keyDown(bottomResizer, { key: 'ArrowUp' });
    const persistedHeight = Number(localStorage.getItem('warren.inspector.height'));
    expect(persistedHeight).toBeGreaterThan(300);

    // 重新挂载后验证从 localStorage 恢复
    unmount();
    act(() => {
      setInspectorDock('right');
      setInspectorOpen(true);
    });
    const remount = render(
      <TooltipProvider>
        <EnvironmentStage {...makeStageProps(env)} />
      </TooltipProvider>,
    );
    const pane = remount.container.querySelector<HTMLElement>('[data-slot="inspector-pane"]');
    expect(pane?.style.width).toBe(`${persistedWidth}px`);

    // 切回右侧打开 DevTools（窄屏冲突）→ 自动收起右侧检查器并弹出互斥提示条
    const dtButton = remount.container.querySelector<HTMLButtonElement>('[data-slot="devtools-toggle"]');
    expect(dtButton).not.toBeNull();
    await act(async () => {
      fireEvent.click(dtButton!);
    });
    await waitFor(() => {
      expect(remount.container.querySelector('[data-slot="inspector-pane"]')).toBeNull();
    });
    expect(remount.container.querySelector('[data-slot="panel-exclusivity-bar"]')).not.toBeNull();

    rectSpy.mockRestore();
  });

  it('不变量 ③：stageReplaced 阻断浏览器/插件快捷键，停止态 Enter 受 isImeEvent 保护', () => {
    let browserShortcutCb: ((shortcut: BrowserShortcut) => void) | null = null;
    let pluginShortcutCb: ((payload: PluginShortcutPayload) => void) | null = null;
    const mock = installMockEnvApi({
      onBrowserShortcut: vi.fn((cb: (shortcut: BrowserShortcut) => void) => {
        browserShortcutCb = cb;
        return () => {
          browserShortcutCb = null;
        };
      }),
      onPluginShortcut: vi.fn((cb: (payload: PluginShortcutPayload) => void) => {
        pluginShortcutCb = cb;
        return () => {
          pluginShortcutCb = null;
        };
      }),
    });

    const onStart = vi.fn();
    const onTabCreate = vi.fn();
    const onTabClose = vi.fn();
    const onNavigate = vi.fn();
    const stoppedEnv = makeEnv('e1', { status: 'stopped' });

    const { rerender } = render(
      <TooltipProvider>
        <EnvironmentStage
          {...makeStageProps(makeEnv('e1'), {
            stageReplaced: true,
            onStart,
            onTabCreate,
            onTabClose,
            onNavigate,
            pluginPopovers: [
              { pluginId: 'p1', id: 'pop1', title: 'Pop', icon: 'Sparkles', pinned: true, width: 300, height: 240 },
            ],
          })}
        />
      </TooltipProvider>,
    );

    act(() => {
      browserShortcutCb?.('newTab');
      browserShortcutCb?.('closeTab');
      browserShortcutCb?.('reload');
      browserShortcutCb?.('inspector');
      browserShortcutCb?.('find');
      pluginShortcutCb?.({ kind: 'popover', pluginId: 'p1', surfaceId: 'pop1' });
    });

    expect(onTabCreate).not.toHaveBeenCalled();
    expect(onTabClose).not.toHaveBeenCalled();
    expect(onNavigate).not.toHaveBeenCalled();
    expect(mock.api.openPopover).not.toHaveBeenCalled();

    // stageReplaced=true 且停止态时按 Enter 也不得启动
    fireEvent.keyDown(window, { key: 'Enter' });
    expect(onStart).not.toHaveBeenCalled();

    // 切回舞台（stageReplaced=false）后，IME 组合态 Enter 被拦截，正常 Enter 才触发 onStart
    rerender(
      <TooltipProvider>
        <EnvironmentStage {...makeStageProps(stoppedEnv, { stageReplaced: false, onStart })} />
      </TooltipProvider>,
    );

    fireEvent.keyDown(window, { key: 'Enter', isComposing: true });
    fireEvent.keyDown(window, { key: 'Enter', keyCode: 229 });
    fireEvent.keyDown(window, { key: 'Process' });
    expect(onStart).not.toHaveBeenCalled();

    fireEvent.keyDown(window, { key: 'Enter' });
    expect(onStart).toHaveBeenCalledTimes(1);
    expect(onStart).toHaveBeenCalledWith('e1');
  });

  it('不变量 ④：downloadDeltaVersion 异步刷新防回退竞态（双向新 delta 不被旧列表覆盖）', async () => {
    let resolveInitialDownloads!: (list: DownloadItemInfo[]) => void;
    let resolveSecondDownloads!: (list: DownloadItemInfo[]) => void;
    let callCount = 0;

    const mock = installMockEnvApi({
      downloads: vi.fn(() => {
        callCount += 1;
        if (callCount === 1) {
          return new Promise<DownloadItemInfo[]>((resolve) => {
            resolveInitialDownloads = resolve;
          });
        }
        return new Promise<DownloadItemInfo[]>((resolve) => {
          resolveSecondDownloads = resolve;
        });
      }),
    });

    const baseDownload = (state: DownloadItemInfo['state']): DownloadItemInfo => ({
      downloadId: 'dl-1',
      envId: 'e1',
      url: 'https://example.com/file.zip',
      filename: 'file.zip',
      savePath: '/tmp/file.zip',
      state,
      receivedBytes: state === 'completed' ? 100 : 20,
      totalBytes: 100,
      startedAt: '2026-12-26T00:00:00.000Z',
    });

    const { container, rerender } = render(
      <TooltipProvider>
        <EnvironmentStage {...makeStageProps(makeEnv('e1'))} />
      </TooltipProvider>,
    );

    // 方向 A：旧请求返回前，先到达 progressing delta → 旧 completed 列表结算后不得回退灭灯
    act(() => {
      mock.emitDownloadDelta({
        download: baseDownload('progressing'),
      });
    });

    await act(async () => {
      resolveInitialDownloads([baseDownload('completed')]);
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(container.querySelector('[data-slot="downloads-active-dot"]')).not.toBeNull();
    });

    // 方向 B：切换 URL 触发新一轮拉取，返回前先到达 completed delta → 旧 progressing 列表不得回退亮灯
    rerender(
      <TooltipProvider>
        <EnvironmentStage
          {...makeStageProps(makeEnv('e1'), {
            nav: {
              url: 'https://example.com/e1/person?step=2',
              loading: false,
              canGoBack: true,
              canGoForward: false,
            },
          })}
        />
      </TooltipProvider>,
    );

    act(() => {
      mock.emitDownloadDelta({
        download: baseDownload('completed'),
      });
    });
    await waitFor(() => {
      expect(container.querySelector('[data-slot="downloads-active-dot"]')).toBeNull();
    });

    await act(async () => {
      resolveSecondDownloads([baseDownload('progressing')]);
      await Promise.resolve();
    });
    expect(container.querySelector('[data-slot="downloads-active-dot"]')).toBeNull();
  });
});
