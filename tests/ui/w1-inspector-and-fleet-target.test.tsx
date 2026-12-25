import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from 'sonner';
import { App } from '@/app/App';
import { TooltipProvider } from '@/components/ui/tooltip';
import { EnvironmentFleetWall } from '@/features/environments/environment-fleet-wall';
import { EnvironmentInspector } from '@/features/environments/environment-inspector';
import { refreshEnvironments } from '@/state/environment-store';
import { openEnvironments, setInspectorOpen, setInspectorTab } from '@/state/navigation-store';
import { configureTelemetryTarget, getTelemetrySnapshot, telemetryActions } from '@/state/telemetry-store';
import { formatLocalTime } from '@/lib/format';
import type { Environment, EnvironmentSpace, EnvironmentThumbnailItem } from '@shared/types';
import { installControllableMethod } from './helpers/controllable-bridge';
import { installMockEnvApi } from './setup';

function makeSpaces(options?: {
  personUrl?: string;
  personTitle?: string;
  personVersion?: number;
  agentTabs?: EnvironmentSpace['tabs'];
  agentOwner?: 'none' | 'agent' | 'human';
  agentSessionActive?: boolean;
}): EnvironmentSpace[] {
  const now = '2026-12-25T06:00:00.000Z';
  const defaultAgentTabs: EnvironmentSpace['tabs'] = [
    {
      id: 'a1',
      space: 'agent',
      title: 'Agent Tab',
      url: 'https://example.com/agent',
      loading: false,
      audible: false,
      muted: false,
      documentVersion: 1,
      createdAt: now,
    },
  ];
  const agentTabs = options?.agentTabs ?? defaultAgentTabs;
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
          title: options?.personTitle ?? 'Person Tab',
          url: options?.personUrl ?? 'https://example.com/person',
          loading: false,
          audible: false,
          muted: false,
          documentVersion: options?.personVersion ?? 1,
          createdAt: now,
        },
      ],
    },
    {
      id: 'agent',
      label: 'Agent 空间',
      owner: options?.agentOwner ?? 'none',
      activeTabId: agentTabs[0]?.id,
      ...(options?.agentSessionActive
        ? {
            agentSession: {
              active: true,
              phase: 'thinking' as const,
              label: 'Codex',
              startedAt: 1,
              lastActivityAt: 2,
              actionCount: 2,
            },
          }
        : {}),
      tabs: agentTabs,
    },
  ];
}

function makeEnv(id: string, overrides: Partial<Environment> = {}): Environment {
  const now = '2026-12-25T06:00:00.000Z';
  return {
    id,
    name: `环境 ${id}`,
    storagePath: `/tmp/warren-${id}`,
    createdBy: 'human',
    status: 'running',
    headed: true,
    order: 0,
    createdAt: now,
    updatedAt: now,
    owner: 'none',
    title: '顶层 Person 标题',
    currentUrl: 'https://example.com/person',
    activeSpaceId: 'person',
    spaces: makeSpaces(),
    ...overrides,
  };
}

describe('W1 · F02 检查器防串页与 F03 巡检墙同源目标', () => {
  beforeEach(() => {
    installMockEnvApi();
    configureTelemetryTarget({
      envId: undefined,
      running: false,
      space: 'person',
      activeTabId: undefined,
      documentVersion: undefined,
      inspectorOpen: false,
      inspectorTab: 'events',
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('F02：同环境 Person→Agent、换标签、同 URL documentVersion+1 清空旧快照；迟到旧成功/旧失败零串页', async () => {
    const snapHandle = installControllableMethod('snapshot');
    const toastErrorSpy = vi.spyOn(toast, 'error').mockImplementation(() => '');

    try {
      configureTelemetryTarget({
        envId: 'env-1',
        running: true,
        space: 'person',
        activeTabId: 'p1',
        documentVersion: 1,
        inspectorOpen: true,
        inspectorTab: 'snapshot',
      });

      // 1) 发起 Person(p1, v1) 快照 A（暂不返回）
      const reqA = telemetryActions.readSnapshot('env-1', 'person');
      expect(getTelemetrySnapshot().snapshotLoading).toBe(true);
      expect(snapHandle.calls[0]?.args[2]?.expectedKey).toEqual({
        envId: 'env-1',
        spaceId: 'person',
        tabId: 'p1',
        documentVersion: 1,
      });

      // 切换到 Agent(a1, v1)：同步清空快照并终止旧 loading
      configureTelemetryTarget({
        envId: 'env-1',
        running: true,
        space: 'agent',
        activeTabId: 'a1',
        documentVersion: 1,
        inspectorOpen: true,
        inspectorTab: 'snapshot',
      });
      expect(getTelemetrySnapshot().snapshot).toBeUndefined();
      expect(getTelemetrySnapshot().snapshotLoading).toBe(false);

      // 发起 Agent(a1, v1) 快照 B（保持 pending）
      const reqB = telemetryActions.readSnapshot('env-1', 'agent');
      expect(getTelemetrySnapshot().snapshotLoading).toBe(true);

      // 旧请求 A 迟到成功返回：绝不覆盖 B 或提前关掉 B 的 loading
      snapHandle.resolve(0, {
        url: 'https://example.com/person',
        title: 'Person Old',
        nodes: [{ role: 'heading', name: 'Person Old' }],
        actualKey: { envId: 'env-1', spaceId: 'person', tabId: 'p1', documentVersion: 1 },
        capturedAt: '2026-12-25T06:00:01.000Z',
      });
      await reqA;
      expect(getTelemetrySnapshot().snapshot).toBeUndefined();
      expect(getTelemetrySnapshot().snapshotLoading).toBe(true);

      // 新请求 B 正常完成
      snapHandle.resolve(1, {
        url: 'https://example.com/agent',
        title: 'Agent Fresh',
        nodes: [{ role: 'heading', name: 'Agent Fresh' }],
        actualKey: { envId: 'env-1', spaceId: 'agent', tabId: 'a1', documentVersion: 1 },
        capturedAt: '2026-12-25T06:00:02.000Z',
      });
      await reqB;
      expect(getTelemetrySnapshot().snapshot?.title).toBe('Agent Fresh');
      expect(getTelemetrySnapshot().snapshotLoading).toBe(false);

      // 2) 同空间换标签 a1 -> a2：同步清空旧树；发起请求 C 并验证旧请求迟到失败零污染
      configureTelemetryTarget({
        envId: 'env-1',
        running: true,
        space: 'agent',
        activeTabId: 'a2',
        documentVersion: 1,
        inspectorOpen: true,
        inspectorTab: 'snapshot',
      });
      expect(getTelemetrySnapshot().snapshot).toBeUndefined();
      const reqC = telemetryActions.readSnapshot('env-1', 'agent');

      // 同 URL 重载（a2, v1 -> v2）：同步清空旧树并让旧请求 C 迟到 reject
      configureTelemetryTarget({
        envId: 'env-1',
        running: true,
        space: 'agent',
        activeTabId: 'a2',
        documentVersion: 2,
        inspectorOpen: true,
        inspectorTab: 'snapshot',
      });
      expect(getTelemetrySnapshot().snapshot).toBeUndefined();
      expect(getTelemetrySnapshot().snapshotLoading).toBe(false);

      const reqD = telemetryActions.readSnapshot('env-1', 'agent');
      expect(getTelemetrySnapshot().snapshotLoading).toBe(true);
      expect(snapHandle.calls[3]?.args[2]?.expectedKey?.documentVersion).toBe(2);

      // 旧请求 C 迟到失败返回：不得触发 toast、不得写 snapshotError、不得关掉 D 的 loading
      snapHandle.reject(2, new Error('TARGET_CHANGED: old tab'));
      await reqC;
      expect(toastErrorSpy).not.toHaveBeenCalled();
      expect(getTelemetrySnapshot().snapshotError).toBeUndefined();
      expect(getTelemetrySnapshot().snapshotLoading).toBe(true);

      snapHandle.resolve(3, {
        url: 'https://example.com/agent-v2',
        title: 'Agent Reloaded',
        nodes: [{ role: 'button', name: '提交' }],
        actualKey: { envId: 'env-1', spaceId: 'agent', tabId: 'a2', documentVersion: 2 },
        capturedAt: '2026-12-25T06:00:05.000Z',
      });
      await reqD;
      expect(getTelemetrySnapshot().snapshot?.title).toBe('Agent Reloaded');
      expect(getTelemetrySnapshot().snapshotLoading).toBe(false);
    } finally {
      snapHandle.restore();
    }
  });

  it('F02：检查器动态显示来源空间、采集时刻、刷新文案与全环境标签范围提示', () => {
    const capturedAt = '2026-12-25T06:20:05.000Z';
    const expectedClock = formatLocalTime(capturedAt);
    const env = makeEnv('env-1');

    const { rerender } = render(
      <TooltipProvider>
        <EnvironmentInspector
          current={env}
          events={[]}
          snapshot={{
            url: 'https://example.com/person',
            title: '我的页面',
            nodes: [{ role: 'heading', name: '我的页面' }],
            actualKey: { envId: 'env-1', spaceId: 'person', tabId: 'p1', documentVersion: 1 },
            capturedAt,
          }}
          snapshotLoading={false}
          consoleEntries={[]}
          networkEntries={[]}
          netRules={[]}
          netHits={[]}
          onNetRuleToggle={vi.fn()}
          activeTab="snapshot"
          onTabChange={vi.fn()}
          onRefreshSnapshot={vi.fn()}
          space="person"
          activeTabId="p1"
          documentVersion={1}
        />
      </TooltipProvider>,
    );

    expect(screen.getByRole('button', { name: '刷新我的空间快照' })).toBeTruthy();
    const sourceText = document.querySelector('[data-slot="inspector-snapshot-source"]')?.textContent ?? '';
    expect(sourceText).toContain('我的空间');
    expect(sourceText).toContain(`采集于 ${expectedClock}`);
    expect(document.body.textContent).toContain('我的页面');

    // 切换为 Agent 空间但仍传入旧 Person 快照：立即隐藏旧节点树并提示失效
    rerender(
      <TooltipProvider>
        <EnvironmentInspector
          current={env}
          events={[]}
          snapshot={{
            url: 'https://example.com/person',
            title: '我的页面',
            nodes: [{ role: 'heading', name: '我的页面' }],
            actualKey: { envId: 'env-1', spaceId: 'person', tabId: 'p1', documentVersion: 1 },
            capturedAt,
          }}
          snapshotLoading={false}
          consoleEntries={[]}
          networkEntries={[]}
          netRules={[]}
          netHits={[]}
          onNetRuleToggle={vi.fn()}
          activeTab="snapshot"
          onTabChange={vi.fn()}
          onRefreshSnapshot={vi.fn()}
          space="agent"
          activeTabId="a1"
          documentVersion={1}
        />
      </TooltipProvider>,
    );
    expect(screen.getByRole('button', { name: '刷新 Agent 快照' })).toBeTruthy();
    expect(document.querySelector('[data-slot="inspector-snapshot-source"]')?.textContent).toContain(
      '页面已切换或更新',
    );
    expect(document.body.textContent).not.toContain('我的页面');

    // Console 与 Network 页签显式标明「当前环境全部标签」
    rerender(
      <TooltipProvider>
        <EnvironmentInspector
          current={env}
          events={[]}
          snapshotLoading={false}
          consoleEntries={[]}
          networkEntries={[]}
          netRules={[]}
          netHits={[]}
          onNetRuleToggle={vi.fn()}
          activeTab="console"
          onTabChange={vi.fn()}
          onRefreshSnapshot={vi.fn()}
          space="agent"
        />
      </TooltipProvider>,
    );
    expect(document.querySelector('[data-slot="inspector-scope-banner"]')?.textContent).toContain('当前环境全部标签');

    rerender(
      <TooltipProvider>
        <EnvironmentInspector
          current={env}
          events={[]}
          snapshotLoading={false}
          consoleEntries={[]}
          networkEntries={[]}
          netRules={[]}
          netHits={[]}
          onNetRuleToggle={vi.fn()}
          activeTab="network"
          onTabChange={vi.fn()}
          onRefreshSnapshot={vi.fn()}
          space="agent"
        />
      </TooltipProvider>,
    );
    expect(document.querySelector('[data-slot="inspector-scope-banner"]')?.textContent).toContain('当前环境全部标签');
  });

  it('F03：巡检墙 AI 活跃锁定 agent 目标、空 Agent 占位、全部视图 Person 不裸露接管、连续两次失败提示过期与重试', async () => {
    const mocks = installMockEnvApi();
    const resolvers: Array<(items: EnvironmentThumbnailItem[]) => void> = [];
    mocks.captureThumbnails.mockImplementation(
      () =>
        new Promise<EnvironmentThumbnailItem[]>((resolve) => {
          resolvers.push(resolve);
        }),
    );

    const onOpenEnvironment = vi.fn();
    const onTakeover = vi.fn();
    const env = makeEnv('env-1', {
      owner: 'agent',
      activeSpaceId: 'person',
      title: 'Person 顶层标题',
      currentUrl: 'https://example.com/person',
      spaces: makeSpaces({
        personUrl: 'https://example.com/person',
        personTitle: 'Person Page',
        agentOwner: 'agent',
        agentSessionActive: true,
      }),
    });
    const emptyAgentEnv = makeEnv('env-empty-agent', {
      owner: 'agent',
      activeSpaceId: 'person',
      spaces: makeSpaces({
        personUrl: 'https://example.com/person-only',
        personTitle: 'Person Only',
        agentOwner: 'agent',
        agentSessionActive: true,
        agentTabs: [],
      }),
    });

    render(
      <EnvironmentFleetWall
        environments={[env, emptyAgentEnv]}
        selected={undefined}
        onOpenEnvironment={onOpenEnvironment}
        onStart={vi.fn()}
        onHibernate={vi.fn()}
        onTakeover={onTakeover}
        onRelease={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    // 「全部」视图展示 Person 空间时：明确标「我的空间」，不裸露接管按钮，提供「查看 Agent 页」
    const allCard = document.querySelector<HTMLElement>('[data-env-id="env-1"]')!;
    expect(allCard.dataset.targetSpace).toBe('person');
    expect(allCard.querySelector('[data-slot="fleet-card-space"]')?.textContent).toContain('我的空间');
    expect(allCard.querySelector('[data-slot="fleet-takeover-button"]')).toBeNull();
    expect(allCard.querySelector('[data-slot="fleet-view-agent-button"]')).not.toBeNull();

    // 结束首轮「全部」抓拍（先等待首轮 windowSurfaceState 微任务落定），切到「AI 活跃」
    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      resolvers[0]?.([]);
      await Promise.resolve();
    });

    fireEvent.click(document.querySelector('[data-slot="fleet-view-agent-button"]')!);
    await waitFor(() => {
      expect(mocks.captureThumbnails).toHaveBeenCalledTimes(2);
    });

    // 「AI 活跃」必须发送 purpose:'agent-task', expectedSpace:'agent'（空 Agent 不抓 Person）
    expect(mocks.captureThumbnails.mock.calls[1]?.[0]).toEqual([
      {
        envId: 'env-1',
        purpose: 'agent-task',
        expectedSpace: 'agent',
        expectedKey: { envId: 'env-1', spaceId: 'agent', tabId: 'a1', documentVersion: 1 },
      },
    ]);

    // 有 Agent 页的卡片锁定 agent 标题/URL/空间徽章；空 Agent 卡片显式显示暂无活动页面占位
    const agentCard = document.querySelector<HTMLElement>('[data-env-id="env-1"]')!;
    expect(agentCard.dataset.targetSpace).toBe('agent');
    expect(agentCard.querySelector('[data-slot="fleet-card-space"]')?.textContent).toContain('Agent 空间');
    expect(agentCard.querySelector('[data-slot="fleet-card-url"]')?.textContent).toContain('Agent Tab');
    expect(agentCard.querySelector('[data-slot="fleet-card-url"]')?.textContent).toContain('https://example.com/agent');
    expect(agentCard.querySelector('[data-slot="fleet-card-url"]')?.textContent).not.toContain('/person');

    const emptyCard = document.querySelector<HTMLElement>('[data-env-id="env-empty-agent"]')!;
    expect(emptyCard.querySelector('[data-slot="fleet-agent-empty"]')?.textContent).toContain('Agent 空间暂无活动页面');
    expect(emptyCard.querySelector('[data-slot="fleet-takeover-button"]')).toBeNull();
    expect(emptyCard.querySelector('img')).toBeNull();

    // 接管透传当前目标 expectedKey
    fireEvent.click(agentCard.querySelector('[data-slot="fleet-takeover-button"]')!);
    expect(onTakeover).toHaveBeenCalledWith('env-1', {
      expectedKey: { envId: 'env-1', spaceId: 'agent', tabId: 'a1', documentVersion: 1 },
    });

    // 空 Agent 卡点击进入同样先切到 agent Space
    fireEvent.click(emptyCard.querySelector('[data-slot="fleet-card-preview"]')!);
    await waitFor(() => {
      expect(mocks.api.spaceSelect).toHaveBeenCalledWith('env-empty-agent', 'agent');
      expect(onOpenEnvironment).toHaveBeenCalledWith('env-empty-agent');
    });

    // 点击进入锁定 agent 空间（先 await spaceSelect 再 onOpenEnvironment）
    fireEvent.click(agentCard.querySelector('[data-slot="fleet-card-preview"]')!);
    await waitFor(() => {
      expect(mocks.api.spaceSelect).toHaveBeenCalledWith('env-1', 'agent');
      expect(onOpenEnvironment).toHaveBeenCalledWith('env-1');
    });

    // 第 1 次抓拍成功，并验证错空间响应会被忽略
    const capturedAt = Date.parse('2026-12-25T06:30:00.000Z');
    await act(async () => {
      resolvers[1]?.([
        {
          envId: 'env-1',
          space: 'person',
          tabId: 'p1',
          documentVersion: 1,
          actualKey: { envId: 'env-1', spaceId: 'person', tabId: 'p1', documentVersion: 1 },
          dataUrl: 'data:image/png;base64,WRONG_PERSON',
          capturedAt,
        },
        {
          envId: 'env-1',
          space: 'agent',
          tabId: 'a1',
          documentVersion: 1,
          actualKey: { envId: 'env-1', spaceId: 'agent', tabId: 'a1', documentVersion: 1 },
          dataUrl: 'data:image/png;base64,AGENT_OK',
          capturedAt,
        },
      ]);
      await Promise.resolve();
    });
    expect(agentCard.querySelector<HTMLImageElement>('img')?.src).toContain('AGENT_OK');
    expect(agentCard.querySelector<HTMLImageElement>('img')?.src).not.toContain('WRONG_PERSON');
    expect(agentCard.querySelector('[data-slot="fleet-card-stale"]')).toBeNull();

    // 连续第 1 次失败（整批 IPC reject）：保留图但标 stale 且累计失败次数
    fireEvent.click(document.querySelector('[data-slot="fleet-refresh-button"]')!);
    await act(async () => {
      resolvers[2]?.([
        {
          envId: 'env-1',
          space: 'agent',
          tabId: 'a1',
          documentVersion: 1,
          actualKey: { envId: 'env-1', spaceId: 'agent', tabId: 'a1', documentVersion: 1 },
          error: 'capture timeout',
          capturedAt: capturedAt + 1000,
        },
      ]);
      await Promise.resolve();
    });
    expect(agentCard.querySelector<HTMLImageElement>('img')?.src).toContain('AGENT_OK');
    expect(agentCard.querySelector('[data-slot="fleet-card-stale"]')).not.toBeNull();

    // 连续第 2 次整批 IPC reject：显式显示「画面未更新 · 上次采集于 ...」与重试入口
    mocks.captureThumbnails.mockRejectedValueOnce(new Error('IPC_CHANNEL_BUSY'));
    fireEvent.click(document.querySelector('[data-slot="fleet-refresh-button"]')!);
    await waitFor(() => {
      const staleBanner = agentCard.querySelector('[data-slot="fleet-card-stale"]');
      expect(staleBanner?.textContent).toContain(`画面未更新 · 上次采集于 ${formatLocalTime(capturedAt)}`);
    });
    const retryBtn = agentCard.querySelector<HTMLButtonElement>('[data-slot="fleet-card-retry"]')!;
    expect(retryBtn).not.toBeNull();
    fireEvent.click(retryBtn);
    await waitFor(() => {
      expect(mocks.captureThumbnails).toHaveBeenCalledTimes(5);
    });

    // 重试成功后清空过期横幅
    await act(async () => {
      resolvers[3]?.([
        {
          envId: 'env-1',
          space: 'agent',
          tabId: 'a1',
          documentVersion: 1,
          actualKey: { envId: 'env-1', spaceId: 'agent', tabId: 'a1', documentVersion: 1 },
          dataUrl: 'data:image/png;base64,AGENT_RECOVERED',
          capturedAt: capturedAt + 5000,
        },
      ]);
      await Promise.resolve();
    });
    expect(agentCard.querySelector<HTMLImageElement>('img')?.src).toContain('AGENT_RECOVERED');
    expect(agentCard.querySelector('[data-slot="fleet-card-stale"]')).toBeNull();
  });

  it('F02：真实挂载 App 切换 Person → Agent 空间后，首拍快照 expectedKey.documentVersion 为精确数值', async () => {
    const personEnv = makeEnv('env-switch', {
      activeSpaceId: 'person',
      activeTabId: 'p1',
      spaces: makeSpaces({
        personVersion: 4,
        agentTabs: [
          {
            id: 'a1',
            space: 'agent',
            title: 'Agent V9',
            url: 'https://example.com/agent',
            loading: false,
            audible: false,
            muted: false,
            documentVersion: 9,
            createdAt: '2026-12-25T06:00:00.000Z',
          },
        ],
      }),
    });
    const agentEnv: Environment = {
      ...personEnv,
      activeSpaceId: 'agent',
      activeTabId: 'a1',
    };

    let currentEnv = personEnv;
    const listMock = vi.fn(async () => [currentEnv]);
    installMockEnvApi({
      list: listMock,
      selected: vi.fn(async () => 'env-switch'),
    });
    const snapCtrl = installControllableMethod('snapshot');

    try {
      openEnvironments();
      setInspectorOpen(true);
      setInspectorTab('snapshot');
      await refreshEnvironments();
      render(<App />);

      await waitFor(() => expect(screen.getByRole('button', { name: '刷新我的空间快照' })).toBeTruthy());

      // 切换到 Agent 空间并刷新环境列表触发真实父子 useEffect 时序
      currentEnv = agentEnv;
      await act(async () => {
        await refreshEnvironments();
      });

      const refreshAgentBtn = await screen.findByRole('button', { name: '刷新 Agent 快照' });
      fireEvent.click(refreshAgentBtn);

      await waitFor(() => expect(snapCtrl.calls).toHaveLength(1));
      expect(snapCtrl.calls[0]?.args[0]).toBe('env-switch');
      expect(snapCtrl.calls[0]?.args[1]).toBe('agent');
      expect(snapCtrl.calls[0]?.args[2]?.expectedKey).toEqual({
        envId: 'env-switch',
        spaceId: 'agent',
        tabId: 'a1',
        documentVersion: 9,
      });

      // 若响应缺少 actualKey，必须视为无效快照并报错
      await act(async () => {
        snapCtrl.resolve(0, {
          url: 'https://example.com/agent',
          title: 'Untrusted',
          nodes: [],
        });
      });
      await waitFor(() => {
        expect(getTelemetrySnapshot().snapshot).toBeUndefined();
        expect(getTelemetrySnapshot().snapshotError).toContain('页面已切换或更新');
      });
    } finally {
      snapCtrl.restore();
      setInspectorOpen(false);
    }
  });
});
