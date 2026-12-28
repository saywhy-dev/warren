import { createRef } from 'react';
import { act, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '@/app/App';
import { TooltipProvider } from '@/components/ui/tooltip';
import { EnvironmentStage } from '@/features/environments/environment-stage';
import { getNavigationSnapshot, setInspectorDock, setInspectorOpen, setInspectorTab } from '@/state/navigation-store';
import { refreshSettingsOnly, resetPluginStoreForTests } from '@/state/plugin-store';
import type { ControlOwner, ControlSummary, Environment, SpaceId } from '@shared/types';
import { installMockEnvApi } from './setup';

function makeEnv(options: { activeSpaceId?: SpaceId; agentOwner?: ControlOwner } = {}): Environment {
  const now = '2026-12-25T00:00:00.000Z';
  const activeSpaceId = options.activeSpaceId ?? 'agent';
  const agentOwner = options.agentOwner ?? 'none';
  return {
    id: 'env-1',
    name: 'Demo',
    storagePath: '/tmp/env-1',
    createdBy: 'human',
    status: 'running',
    headed: true,
    order: 0,
    createdAt: now,
    updatedAt: now,
    owner: agentOwner,
    activeSpaceId,
    spaces: [
      {
        id: 'person',
        label: '我的',
        owner: 'none',
        tabs: [
          {
            id: 'p1',
            space: 'person',
            url: 'https://example.com/person',
            title: 'Person',
            loading: false,
            audible: false,
            muted: false,
            createdAt: now,
          },
        ],
      },
      {
        id: 'agent',
        label: 'Agent',
        owner: agentOwner,
        tabs: [
          {
            id: 'a1',
            space: 'agent',
            url: 'https://example.com/agent',
            title: 'Agent',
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

describe('Wave 3：悬浮灵动岛避让锚点、人工接管轻提示条与检查器轨迹事件', () => {
  beforeEach(() => {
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

  it('EnvironmentStage 展开底部检查器时切至 top-right-compact，收起/切右侧/最大化时恢复 bottom-center', async () => {
    const mocks = installMockEnvApi();

    render(
      <TooltipProvider>
        <EnvironmentStage
          current={makeEnv()}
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
      expect(mocks.setShieldDockAnchor).toHaveBeenLastCalledWith('bottom-center');
    });

    act(() => {
      setInspectorOpen(true);
    });
    await waitFor(() => {
      expect(mocks.setShieldDockAnchor).toHaveBeenLastCalledWith('top-right-compact');
    });

    // 最大化检查器时不再需要避让条
    fireEvent.click(document.querySelector('[data-slot="inspector-maximize-toggle"]')!);
    await waitFor(() => {
      expect(mocks.setShieldDockAnchor).toHaveBeenLastCalledWith('bottom-center');
    });

    // 取消最大化后再次进入 top-right-compact
    fireEvent.click(document.querySelector('[data-slot="inspector-maximize-toggle"]')!);
    await waitFor(() => {
      expect(mocks.setShieldDockAnchor).toHaveBeenLastCalledWith('top-right-compact');
    });

    // 切到右侧停靠恢复 bottom-center
    act(() => {
      setInspectorDock('right');
    });
    await waitFor(() => {
      expect(mocks.setShieldDockAnchor).toHaveBeenLastCalledWith('bottom-center');
    });

    // 切回底部停靠再进 top-right-compact，最后收起恢复 bottom-center
    act(() => {
      setInspectorDock('bottom');
    });
    await waitFor(() => {
      expect(mocks.setShieldDockAnchor).toHaveBeenLastCalledWith('top-right-compact');
    });

    act(() => {
      setInspectorOpen(false);
    });
    await waitFor(() => {
      expect(mocks.setShieldDockAnchor).toHaveBeenLastCalledWith('bottom-center');
    });
  });

  it('人工接管态在舞台顶部渲染极简「交还给 Agent」提示条，其余状态不显示', () => {
    const mocks = installMockEnvApi();
    const onRelease = vi.fn();
    const baseProps = {
      events: [],
      snapshotLoading: false,
      onRefreshSnapshot: vi.fn(),
      onReadCookies: vi.fn(),
      consoleEntries: [],
      networkEntries: [],
      netRules: [],
      netHits: [],
      onNetRuleToggle: vi.fn(),
      stageRef: createRef<HTMLDivElement>(),
      onStart: vi.fn(),
      onStartAndNavigate: vi.fn(),
      onTabSelect: vi.fn(),
      onTabClose: vi.fn(),
      onTabCreate: vi.fn(),
      onTabReopen: vi.fn(),
      onNavigate: vi.fn(),
    };

    const { rerender } = render(
      <TooltipProvider>
        <EnvironmentStage
          {...baseProps}
          current={makeEnv({ activeSpaceId: 'agent', agentOwner: 'none' })}
          onRelease={onRelease}
        />
      </TooltipProvider>,
    );
    expect(document.querySelector('[data-slot="human-takeover-bar"]')).toBeNull();

    rerender(
      <TooltipProvider>
        <EnvironmentStage
          {...baseProps}
          current={makeEnv({ activeSpaceId: 'person', agentOwner: 'human' })}
          onRelease={onRelease}
        />
      </TooltipProvider>,
    );
    expect(document.querySelector('[data-slot="human-takeover-bar"]')).toBeNull();

    rerender(
      <TooltipProvider>
        <EnvironmentStage
          {...baseProps}
          current={makeEnv({ activeSpaceId: 'agent', agentOwner: 'human' })}
          onRelease={onRelease}
        />
      </TooltipProvider>,
    );
    expect(document.querySelector('[data-slot="human-takeover-bar"]')?.textContent).toContain('你正在接管 Agent 空间');
    fireEvent.click(document.querySelector('[data-slot="human-takeover-release"]')!);
    expect(onRelease).toHaveBeenCalledWith('env-1');

    // 未传 onRelease 时直接回退调用 hostEnvApi.release
    rerender(
      <TooltipProvider>
        <EnvironmentStage {...baseProps} current={makeEnv({ activeSpaceId: 'agent', agentOwner: 'human' })} />
      </TooltipProvider>,
    );
    fireEvent.click(document.querySelector('[data-slot="human-takeover-release"]')!);
    expect(mocks.api.release).toHaveBeenCalledWith('env-1', 'agent');
  });

  it('App 响应 onOpenInspector 事件时自动展开检查器并切至 events Tab', async () => {
    const mocks = installMockEnvApi({
      list: vi.fn(async () => [makeEnv()]),
      selected: vi.fn(async () => 'env-1'),
    });
    setInspectorTab('network');
    setInspectorOpen(false);

    render(<App />);
    await waitFor(() => {
      expect(mocks.api.onOpenInspector).toHaveBeenCalled();
    });

    act(() => {
      mocks.emitOpenInspector({ envId: 'env-1', tab: 'events' });
    });
    await waitFor(() => {
      expect(getNavigationSnapshot().inspectorOpen).toBe(true);
      expect(getNavigationSnapshot().inspectorTab).toBe('events');
    });
  });

  it('Agent 空间且胶囊开启时仅在 awaiting-approval / inactive-warning 显示顶部横幅；我的空间或胶囊关闭时保留', async () => {
    resetPluginStoreForTests();
    const mocks = installMockEnvApi();
    const baseProps = {
      events: [],
      snapshotLoading: false,
      onRefreshSnapshot: vi.fn(),
      onReadCookies: vi.fn(),
      consoleEntries: [],
      networkEntries: [],
      netRules: [],
      netHits: [],
      onNetRuleToggle: vi.fn(),
      stageRef: createRef<HTMLDivElement>(),
      onStart: vi.fn(),
      onStartAndNavigate: vi.fn(),
      onTabSelect: vi.fn(),
      onTabClose: vi.fn(),
      onTabCreate: vi.fn(),
      onTabReopen: vi.fn(),
      onNavigate: vi.fn(),
    };
    const withSummary = (space: SpaceId, summary: ControlSummary): Environment => ({
      ...makeEnv({ activeSpaceId: space, agentOwner: summary.writeOwner }),
      controlSummary: summary,
    });

    const hiddenStates: ControlSummary[] = [
      { state: 'acting', writeOwner: 'agent', callerLabel: 'CLI', canAgentRecover: 'auto' },
      { state: 'locked-standby', writeOwner: 'agent', callerLabel: 'CLI', canAgentRecover: 'auto' },
      { state: 'waiting-next-step', writeOwner: 'none', inactiveMs: 5_000, canAgentRecover: 'auto' },
    ];
    const { rerender } = render(
      <TooltipProvider>
        <EnvironmentStage {...baseProps} current={withSummary('agent', hiddenStates[0]!)} />
      </TooltipProvider>,
    );
    for (const summary of hiddenStates) {
      rerender(
        <TooltipProvider>
          <EnvironmentStage {...baseProps} current={withSummary('agent', summary)} />
        </TooltipProvider>,
      );
      expect(document.querySelector('[data-slot="agent-control-bar"]')).toBeNull();
    }

    // awaiting-approval 与 inactive-warning 在 Agent 空间且胶囊开启时仍保留
    for (const summary of [
      {
        state: 'awaiting-approval',
        writeOwner: 'none',
        callerLabel: 'Codex',
        canAgentRecover: 'needs-approval',
      } satisfies ControlSummary,
      {
        state: 'inactive-warning',
        writeOwner: 'none',
        inactiveMs: 320_000,
        isLongInactive: true,
        canAgentRecover: 'auto',
      } satisfies ControlSummary,
    ]) {
      rerender(
        <TooltipProvider>
          <EnvironmentStage {...baseProps} current={withSummary('agent', summary)} />
        </TooltipProvider>,
      );
      expect(document.querySelector('[data-slot="agent-control-bar"]')?.getAttribute('data-control-state')).toBe(
        summary.state,
      );
    }

    // 我的空间下 acting 仍显示顶部横幅（此时灵动岛不可见）
    rerender(
      <TooltipProvider>
        <EnvironmentStage {...baseProps} current={withSummary('person', hiddenStates[0]!)} />
      </TooltipProvider>,
    );
    expect(document.querySelector('[data-slot="agent-control-bar"]')?.getAttribute('data-control-state')).toBe(
      'acting',
    );

    // 关闭 showControlPill 后，Agent 空间下 acting 也必须显示顶部横幅作为控制入口
    const defaultSettings = await mocks.api.settings();
    vi.mocked(mocks.api.settings).mockResolvedValueOnce({ ...defaultSettings, showControlPill: false });
    await act(async () => {
      await refreshSettingsOnly();
    });
    rerender(
      <TooltipProvider>
        <EnvironmentStage {...baseProps} current={withSummary('agent', hiddenStates[0]!)} />
      </TooltipProvider>,
    );
    expect(document.querySelector('[data-slot="agent-control-bar"]')?.getAttribute('data-control-state')).toBe(
      'acting',
    );
    resetPluginStoreForTests();
  });
});
