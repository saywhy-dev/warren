import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  EnvironmentFleetWall,
  middleEllipsis,
  type FleetWallViewState,
} from '@/features/environments/environment-fleet-wall';
import type { ControlSummary, Environment, EnvironmentSpace, EnvironmentThumbnailItem } from '@shared/types';
import { installMockEnvApi } from './setup';

function makeSpaces(
  envId: string,
  options?: { agentOwner?: 'none' | 'agent' | 'human'; agentSessionActive?: boolean },
): EnvironmentSpace[] {
  const now = '2026-12-25T07:00:00.000Z';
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
      ...(options?.agentSessionActive
        ? {
            agentSession: {
              sessionId: `sess-${envId}`,
              active: true,
              phase: 'thinking' as const,
              label: 'Codex',
              startedAt: 1,
              lastActivityAt: 2,
              actionCount: 2,
            },
          }
        : {}),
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
  const now = '2026-12-25T07:00:00.000Z';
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
    spaces: makeSpaces(id),
    ...overrides,
  };
}

function makeControlSummary(overrides: Partial<ControlSummary>): ControlSummary {
  return {
    state: 'idle',
    writeOwner: 'none',
    canAgentRecover: 'auto',
    ...overrides,
  };
}

describe('W3 · F12 巡检优先级分层、F14 RadioGroup 键盘/读屏无障碍、F18 细分控制态', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('F12：middleEllipsis 保留首尾并按码点安全切分，顶栏无重复统计 badge', () => {
    expect(middleEllipsis('短名称', 10, 6)).toBe('短名称');
    expect(middleEllipsis('华东跨境运营门店-统一前缀-037', 6, 4)).toBe('华东跨境运营…-037');
    expect(middleEllipsis('👨‍👩‍👧‍👦跨境电商门店超长名称编号037', 4, 3)).toBe('👨‍👩‍👧‍👦跨境电…037');

    installMockEnvApi();
    render(
      <EnvironmentFleetWall
        environments={[makeEnv('e1'), makeEnv('e2', { status: 'dormant' })]}
        onOpenEnvironment={vi.fn()}
        onStart={vi.fn()}
        onHibernate={vi.fn()}
        onTakeover={vi.fn()}
        onRelease={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const header = document.querySelector('[data-slot="fleet-wall"] header')!;
    expect(header.textContent).not.toContain('运行');
    expect(header.textContent).not.toContain('休眠/停机');
  });

  it('F12：50 同长前缀压测中 037 异常置顶、卡头可见尾号 037、45 停机走紧凑行无 16:10 空框、搜索 049 自动展开', () => {
    installMockEnvApi();
    const envs: Environment[] = Array.from({ length: 50 }, (_, idx) => {
      const num = String(idx + 1).padStart(3, '0');
      const id = `store-${num}`;
      const name = `华东跨境运营门店-统一前缀-${num}`;

      if (num === '037') {
        return makeEnv(id, {
          name,
          status: 'running',
          order: idx,
          activeSpaceId: 'agent',
          owner: 'none',
          spaces: makeSpaces(id, { agentSessionActive: true }),
          controlSummary: makeControlSummary({
            state: 'inactive-warning',
            sessionId: 'sess-037',
            writeOwner: 'none',
            callerLabel: 'Codex',
            currentOrLastAction: 'click #submit-order',
            inactiveMs: 7 * 60_000,
            isLongInactive: true,
          }),
        });
      }

      if (idx < 4) {
        return makeEnv(id, {
          name,
          status: 'running',
          order: idx,
          ...(idx === 0
            ? {
                owner: 'agent',
                controlSummary: makeControlSummary({
                  state: 'acting',
                  sessionId: `sess-${num}`,
                  writeOwner: 'agent',
                  callerLabel: 'Codex',
                  currentOrLastAction: 'fill #email',
                }),
              }
            : {}),
        });
      }

      return makeEnv(id, {
        name,
        status: idx % 2 === 0 ? 'dormant' : 'stopped',
        order: idx,
        spaces: [],
      });
    });

    render(
      <EnvironmentFleetWall
        environments={envs}
        onOpenEnvironment={vi.fn()}
        onStart={vi.fn()}
        onHibernate={vi.fn()}
        onTakeover={vi.fn()}
        onRelease={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    // F12 + F16 + G5：总数准确为 50；活跃任务存在且停机/休眠 > 6 时停机区默认折叠，挂载卡片严格受虚拟化上界约束
    expect(document.querySelector('[data-slot="fleet-filter-all"]')?.closest('label')?.textContent).toContain('50');
    const cards = [...document.querySelectorAll<HTMLElement>('[data-slot="fleet-card"]')];
    expect(cards.length).toBeGreaterThan(0);
    expect(cards.length).toBeLessThan(50);

    // 037 排在最顶部第一张需人工处理卡，卡头可见尾号 037
    expect(cards[0]?.dataset.envId).toBe('store-037');
    expect(cards[0]?.dataset.tier).toBe('attention');
    expect(cards[0]?.querySelector('[data-slot="fleet-card-short-id"]')?.textContent).toContain('037');
    expect(cards[0]?.querySelector('[data-slot="fleet-card-name"]')?.textContent).toContain('037');
    expect(cards[0]?.querySelector('[data-slot="fleet-attention-reason"]')?.textContent).toContain('长时间无活动');
    expect(cards[0]?.querySelector('[data-slot="fleet-attention-reason"]')?.textContent).toContain(
      'click #submit-order',
    );

    // 45 个停机/休眠环境默认折叠仅挂载组头（零 16:10 空占位画框）
    const toggle = document.querySelector<HTMLButtonElement>('[data-slot="fleet-inactive-toggle"]')!;
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.textContent).toContain('45');
    expect(document.querySelectorAll('[data-slot="fleet-group-inactive"] [data-slot="fleet-card"]')).toHaveLength(0);

    // 展开停机区后仍按行虚拟化挂载紧凑行、零 16:10 空占位画框
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    const compactRows = [
      ...document.querySelectorAll<HTMLElement>('[data-slot="fleet-group-inactive"] [data-slot="fleet-card"]'),
    ];
    expect(compactRows.length).toBeGreaterThan(0);
    expect(compactRows.length).toBeLessThan(45);
    for (const row of compactRows) {
      expect(row.dataset.density).toBe('compact');
      expect(row.querySelector('.aspect-\\[16\\/10\\]')).toBeNull();
    }

    // 再次折叠停机区后，搜索 049 必须自动展开并滚动挂载直达 store-049
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(document.querySelector('[data-env-id="store-049"]')).toBeNull();

    const searchInput = screen.getByRole('textbox', { name: '筛选巡检环境' });
    fireEvent.change(searchInput, { target: { value: '049' } });
    expect(document.querySelector('[data-slot="fleet-inactive-toggle"]')?.getAttribute('aria-expanded')).toBe('true');
    const target049 = document.querySelector<HTMLElement>('[data-env-id="store-049"]');
    expect(target049).not.toBeNull();
    expect(target049?.dataset.density).toBe('compact');
  });

  it('F14：RadioGroup 支持 ArrowRight/ArrowLeft 循环漫游与同步筛选，aria-live 播报且轮询抓图不刷屏', async () => {
    vi.useFakeTimers();
    const mocks = installMockEnvApi();
    let captureRound = 0;
    mocks.captureThumbnails.mockImplementation(async () => {
      captureRound += 1;
      const item: EnvironmentThumbnailItem = {
        envId: 'run-a',
        space: 'person',
        dataUrl: `data:image/png;base64,FRAME_${captureRound}`,
        capturedAt: Date.now(),
      };
      return [item];
    });

    const envs = [
      makeEnv('run-a', { status: 'running' }),
      makeEnv('attn-b', { status: 'error', error: '代理连接失败', spaces: [] }),
      makeEnv('sleep-c', { status: 'dormant', spaces: [] }),
    ];

    render(
      <EnvironmentFleetWall
        environments={envs}
        onOpenEnvironment={vi.fn()}
        onStart={vi.fn()}
        onHibernate={vi.fn()}
        onTakeover={vi.fn()}
        onRelease={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const group = screen.getByRole('radiogroup', { name: '筛选巡检任务' });
    expect(group).toBeTruthy();

    const liveStatus = screen.getByRole('status');
    expect(liveStatus.getAttribute('data-slot')).toBe('fleet-live-status');
    expect(liveStatus.getAttribute('aria-live')).toBe('polite');
    expect(liveStatus.textContent).toBe('全部：共 3 个环境');

    // 观察 DOM 文本变更，确认定时缩略图轮询绝不修改 aria-live 内容
    const liveMutations: string[] = [];
    const observer = new MutationObserver(() => {
      liveMutations.push(liveStatus.textContent ?? '');
    });
    observer.observe(liveStatus, { childList: true, characterData: true, subtree: true });

    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      vi.advanceTimersByTime(16_000);
      await Promise.resolve();
    });
    expect(mocks.captureThumbnails.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(liveMutations).toHaveLength(0);
    vi.useRealTimers();

    // 聚焦全部 -> ArrowRight / ArrowDown 依次切换，ArrowLeft / ArrowUp 反向循环，并同步更新 aria-checked / activeElement / aria-live
    const order = ['all', 'attention', 'agent', 'running', 'inactive'] as const;
    const radioOf = (id: (typeof order)[number]) =>
      document.querySelector<HTMLElement>(`[data-slot="fleet-filter-${id}"]`)!;

    const pressKey = async (
      from: (typeof order)[number],
      key: string,
      expected: (typeof order)[number],
      expectedText?: string,
    ) => {
      fireEvent.keyDown(radioOf(from), { key });
      await waitFor(() => {
        expect(document.activeElement).toBe(radioOf(expected));
        expect(radioOf(expected).getAttribute('aria-checked')).toBe('true');
        if (expectedText) {
          expect(liveStatus.textContent).toBe(expectedText);
        }
      });
    };

    act(() => {
      radioOf('all').focus();
    });
    expect(document.activeElement).toBe(radioOf('all'));
    expect(radioOf('all').getAttribute('aria-checked')).toBe('true');

    await pressKey('all', 'ArrowRight', 'attention', '需人工处理：共 1 个环境');
    expect(document.querySelectorAll('[data-slot="fleet-card"]')).toHaveLength(1);

    // 零结果项（Agent 任务）同样可正常聚焦选中查看空态，不设 disabled 堵死方向键回路
    await pressKey('attention', 'ArrowRight', 'agent', 'Agent 任务：共 0 个环境');
    expect(document.querySelectorAll('[data-slot="fleet-card"]')).toHaveLength(0);

    await pressKey('agent', 'ArrowDown', 'running');
    await pressKey('running', 'ArrowRight', 'inactive');

    // 末项继续 ArrowRight 循环回首项
    await pressKey('inactive', 'ArrowRight', 'all', '全部：共 3 个环境');

    // 首项 ArrowLeft / ArrowUp 反向循环回末项与上一项
    await pressKey('all', 'ArrowLeft', 'inactive');
    await pressKey('inactive', 'ArrowUp', 'running');

    observer.disconnect();
  });

  it('F14：焦点守护——卡片因状态移除离开列表或休眠确认框取消后，焦点不掉回 document.body', async () => {
    installMockEnvApi();
    const envA = makeEnv('env-a', { name: '门店 A' });
    const envB = makeEnv('env-b', { name: '门店 B', editDirtiness: 'edited' });

    const { rerender } = render(
      <EnvironmentFleetWall
        environments={[envA, envB]}
        onOpenEnvironment={vi.fn()}
        onStart={vi.fn()}
        onHibernate={vi.fn()}
        onTakeover={vi.fn()}
        onRelease={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    // 1. 聚焦 env-b 休眠按钮打开确认框，取消后焦点回到触发按钮
    const hibernateBtn = document.querySelector<HTMLButtonElement>(
      '[data-env-id="env-b"] [data-slot="fleet-hibernate-button"]',
    )!;
    act(() => {
      hibernateBtn.focus();
    });
    fireEvent.click(hibernateBtn);
    await waitFor(() => {
      expect(document.querySelector('[data-slot="dirty-hibernate-dialog"]')).not.toBeNull();
    });
    fireEvent.click(document.querySelector('[data-slot="dirty-hibernate-cancel"]')!);
    await waitFor(() => {
      expect(document.querySelector('[data-slot="dirty-hibernate-dialog"]')).toBeNull();
      expect(document.activeElement).toBe(hibernateBtn);
    });

    // 2. 聚焦 env-a 预览并移除 env-a，焦点落到相邻 env-b 而不是 document.body
    const previewA = document.querySelector<HTMLButtonElement>(
      '[data-env-id="env-a"] [data-slot="fleet-card-preview"]',
    )!;
    act(() => {
      previewA.focus();
    });
    expect(document.activeElement).toBe(previewA);

    rerender(
      <EnvironmentFleetWall
        environments={[envB]}
        onOpenEnvironment={vi.fn()}
        onStart={vi.fn()}
        onHibernate={vi.fn()}
        onTakeover={vi.fn()}
        onRelease={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement).toBe(
      document.querySelector('[data-env-id="env-b"] [data-slot="fleet-card-preview"]'),
    );

    // 3. 移除列表中最后一张卡片 env-b，焦点安全回退至当前激活的筛选单选项（不落 document.body）
    rerender(
      <EnvironmentFleetWall
        environments={[]}
        onOpenEnvironment={vi.fn()}
        onStart={vi.fn()}
        onHibernate={vi.fn()}
        onTakeover={vi.fn()}
        onRelease={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement).toBe(document.querySelector('[data-slot="fleet-filter-all"]'));
  });

  it('F18：细分控制态精确显示 acting / locked-standby / waiting-next-step / inactive-warning / human-takeover 及独立结束托管按钮', () => {
    installMockEnvApi();
    const onEndSession = vi.fn();
    const onTakeover = vi.fn();
    const envs: Environment[] = [
      makeEnv('e-acting', {
        owner: 'agent',
        activeSpaceId: 'agent',
        spaces: makeSpaces('e-acting', { agentOwner: 'agent', agentSessionActive: true }),
        controlSummary: makeControlSummary({
          state: 'acting',
          sessionId: 's1',
          writeOwner: 'agent',
          callerLabel: 'Codex',
          currentOrLastAction: 'click #pay',
        }),
      }),
      makeEnv('e-locked', {
        owner: 'agent',
        activeSpaceId: 'agent',
        spaces: makeSpaces('e-locked', { agentOwner: 'agent', agentSessionActive: true }),
        controlSummary: makeControlSummary({
          state: 'locked-standby',
          sessionId: 's2',
          writeOwner: 'agent',
          callerLabel: 'Claude',
        }),
      }),
      makeEnv('e-waiting', {
        owner: 'none',
        activeSpaceId: 'agent',
        spaces: makeSpaces('e-waiting', { agentSessionActive: true }),
        controlSummary: makeControlSummary({
          state: 'waiting-next-step',
          sessionId: 's3',
          writeOwner: 'none',
          callerLabel: 'Codex',
          currentOrLastAction: 'snapshot',
        }),
      }),
      makeEnv('e-inactive', {
        owner: 'none',
        activeSpaceId: 'agent',
        spaces: makeSpaces('e-inactive', { agentSessionActive: true }),
        controlSummary: makeControlSummary({
          state: 'inactive-warning',
          sessionId: 's4',
          writeOwner: 'none',
          callerLabel: 'Codex',
          currentOrLastAction: 'goto /checkout',
          inactiveMs: 360_000,
          isLongInactive: true,
        }),
      }),
      makeEnv('e-human', {
        owner: 'human',
        activeSpaceId: 'agent',
        spaces: makeSpaces('e-human', { agentOwner: 'human' }),
        controlSummary: makeControlSummary({
          state: 'human-takeover',
          writeOwner: 'human',
          canAgentRecover: 'blocked-by-takeover',
        }),
      }),
    ];

    render(
      <EnvironmentFleetWall
        environments={envs}
        onOpenEnvironment={vi.fn()}
        onStart={vi.fn()}
        onHibernate={vi.fn()}
        onTakeover={onTakeover}
        onRelease={vi.fn()}
        onEndSession={onEndSession}
        onClose={vi.fn()}
      />,
    );

    const card = (id: string) => document.querySelector<HTMLElement>(`[data-env-id="${id}"]`)!;

    expect(card('e-acting').querySelector('[data-slot="fleet-control-state"]')?.textContent).toContain('操作中');
    expect(card('e-acting').querySelector('[data-slot="fleet-control-detail"]')?.textContent).toContain('Codex');
    expect(card('e-acting').querySelector('[data-slot="fleet-control-detail"]')?.textContent).toContain('click #pay');

    expect(card('e-locked').querySelector('[data-slot="fleet-control-state"]')?.textContent).toContain('已锁定待命');

    expect(card('e-waiting').querySelector('[data-slot="fleet-control-state"]')?.textContent).toContain('等待下一步');
    expect(card('e-waiting').querySelector('[data-slot="fleet-control-detail"]')?.textContent).toContain(
      '已释放瞬时锁，保留托管',
    );

    expect(card('e-inactive').dataset.tier).toBe('attention');
    expect(card('e-inactive').querySelector('[data-slot="fleet-control-state"]')?.textContent).toContain(
      '长时间无活动',
    );
    expect(card('e-inactive').querySelector('[data-slot="fleet-attention-reason"]')?.textContent).toContain(
      'goto /checkout',
    );
    const endBtn = card('e-inactive').querySelector<HTMLButtonElement>('[data-slot="fleet-end-session-button"]')!;
    fireEvent.click(endBtn);
    expect(onEndSession).toHaveBeenCalledWith('e-inactive');

    expect(card('e-human').querySelector('[data-slot="fleet-control-state"]')?.textContent).toContain('人工接管中');
    expect(card('e-human').querySelector('[data-slot="fleet-release-button"]')).not.toBeNull();
  });

  it('F12/F18：awaiting-approval 置顶并渲染批准/拒绝按钮，且支持往返状态保持与悬停防跳位', async () => {
    installMockEnvApi();
    const onApproveControl = vi.fn();
    const onRejectControl = vi.fn();

    const envAwait = makeEnv('env-await', {
      owner: 'none',
      activeSpaceId: 'agent',
      spaces: makeSpaces('env-await', { agentSessionActive: true }),
      controlSummary: makeControlSummary({
        state: 'awaiting-approval',
        writeOwner: 'none',
        callerLabel: 'Codex',
        currentOrLastAction: '提交付款表单',
        canAgentRecover: 'needs-approval',
      }),
    });
    const envNormal = makeEnv('env-normal', { status: 'running', order: 1 });
    const envWarn = makeEnv('env-warn', {
      status: 'running',
      order: 2,
      activeSpaceId: 'agent',
      spaces: makeSpaces('env-warn', { agentSessionActive: true }),
      controlSummary: makeControlSummary({
        state: 'inactive-warning',
        writeOwner: 'none',
        inactiveMs: 360_000,
        isLongInactive: true,
      }),
    });

    // 1. awaiting-approval 排在最顶部，批准与拒绝按钮准确触发回调
    const view1 = render(
      <EnvironmentFleetWall
        environments={[envNormal, envWarn, envAwait]}
        onOpenEnvironment={vi.fn()}
        onStart={vi.fn()}
        onHibernate={vi.fn()}
        onTakeover={vi.fn()}
        onRelease={vi.fn()}
        onApproveControl={onApproveControl}
        onRejectControl={onRejectControl}
        onClose={vi.fn()}
      />,
    );

    const orderedIds = [...document.querySelectorAll<HTMLElement>('[data-slot="fleet-card"]')].map(
      (el) => el.dataset.envId,
    );
    expect(orderedIds).toEqual(['env-await', 'env-warn', 'env-normal']);
    const awaitCard = document.querySelector<HTMLElement>('[data-env-id="env-await"]')!;
    fireEvent.click(awaitCard.querySelector('[data-slot="fleet-approve-control-button"]')!);
    fireEvent.click(awaitCard.querySelector('[data-slot="fleet-reject-control-button"]')!);
    expect(onApproveControl).toHaveBeenCalledWith('env-await');
    expect(onRejectControl).toHaveBeenCalledWith('env-await');

    // 2. 悬停防跳位：鼠标停在 env-normal 上时，env-warn 升为 awaiting-approval 不瞬间换位；移开后立刻重排
    const normalCard = document.querySelector<HTMLElement>('[data-env-id="env-normal"]')!;
    fireEvent.pointerEnter(normalCard);
    expect(document.querySelector('[data-slot="fleet-wall"]')?.getAttribute('data-order-locked')).toBe('true');

    const envNormalPromoted = makeEnv('env-normal', {
      status: 'running',
      order: 1,
      controlSummary: makeControlSummary({
        state: 'awaiting-approval',
        writeOwner: 'none',
        callerLabel: 'Claude',
        canAgentRecover: 'needs-approval',
      }),
    });
    view1.rerender(
      <EnvironmentFleetWall
        environments={[envNormalPromoted, envWarn, envAwait]}
        onOpenEnvironment={vi.fn()}
        onStart={vi.fn()}
        onHibernate={vi.fn()}
        onTakeover={vi.fn()}
        onRelease={vi.fn()}
        onApproveControl={onApproveControl}
        onRejectControl={onRejectControl}
        onClose={vi.fn()}
      />,
    );
    expect(
      [...document.querySelectorAll<HTMLElement>('[data-slot="fleet-card"]')].map((el) => el.dataset.envId),
    ).toEqual(['env-await', 'env-warn', 'env-normal']);

    fireEvent.pointerLeave(document.querySelector<HTMLElement>('[data-env-id="env-normal"]')!);
    await waitFor(() => {
      expect(document.querySelector('[data-slot="fleet-wall"]')?.getAttribute('data-order-locked')).toBeNull();
      expect(
        [...document.querySelectorAll<HTMLElement>('[data-slot="fleet-card"]')].map((el) => el.dataset.envId),
      ).toEqual(['env-await', 'env-normal', 'env-warn']);
    });
    view1.unmount();

    // 3. 往返状态保持：筛选 / 搜索词 / 滚动偏移在卸载再重挂后完整恢复
    let savedState: FleetWallViewState = {
      filter: 'all',
      query: '',
      inactiveExpanded: true,
      scrollTop: 0,
      focusedEnvId: null,
    };
    const handleStateChange = (next: FleetWallViewState) => {
      savedState = next;
    };

    const sleepEnv = makeEnv('env-sleep', { status: 'dormant', spaces: [] });
    const firstMount = render(
      <EnvironmentFleetWall
        environments={[envAwait, envNormal, sleepEnv]}
        initialViewState={savedState}
        onViewStateChange={handleStateChange}
        onOpenEnvironment={vi.fn()}
        onStart={vi.fn()}
        onHibernate={vi.fn()}
        onTakeover={vi.fn()}
        onRelease={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    fireEvent.click(document.querySelector('[data-slot="fleet-filter-running"]')!);
    const searchInput = screen.getByRole('textbox', { name: '筛选巡检环境' });
    fireEvent.change(searchInput, { target: { value: 'env-' } });
    const scroller = document.querySelector<HTMLDivElement>('[data-slot="fleet-wall"] .overflow-auto')!;
    Object.defineProperty(scroller, 'scrollTop', { value: 180, writable: true, configurable: true });
    fireEvent.scroll(scroller);
    firstMount.unmount();

    expect(savedState.filter).toBe('running');
    expect(savedState.query).toBe('env-');
    expect(savedState.scrollTop).toBe(180);

    render(
      <EnvironmentFleetWall
        environments={[envAwait, envNormal, sleepEnv]}
        initialViewState={savedState}
        onViewStateChange={handleStateChange}
        onOpenEnvironment={vi.fn()}
        onStart={vi.fn()}
        onHibernate={vi.fn()}
        onTakeover={vi.fn()}
        onRelease={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(document.querySelector('[data-slot="fleet-filter-running"]')?.getAttribute('aria-checked')).toBe('true');
    expect((screen.getByRole('textbox', { name: '筛选巡检环境' }) as HTMLInputElement).value).toBe('env-');
    const restoredScroller = document.querySelector<HTMLDivElement>('[data-slot="fleet-wall"] .overflow-auto')!;
    expect(restoredScroller.scrollTop).toBe(180);
  });
});
