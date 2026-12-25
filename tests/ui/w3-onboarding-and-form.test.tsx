import { createRef } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { toast } from 'sonner';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '@/app/App';
import { CreateEnvCard } from '@/app/overlay-dialogs';
import { TooltipProvider } from '@/components/ui/tooltip';
import { EnvironmentStage } from '@/features/environments/environment-stage';
import { SplitStagePane } from '@/features/environments/split-stage-pane';
import { StageEmptyPlaceholder } from '@/features/environments/stage-overlays';
import { environmentActions, refreshEnvironments } from '@/state/environment-store';
import { nextAvailableEnvironmentId, suggestEnvironmentId, type ControlSummary, type Environment } from '@shared/types';
import { ENVIRONMENT_ID_MAX, PROXY_URL_MAX, START_URL_MAX, validateProxyUrl } from '@shared/validation';
import { installMockEnvApi } from './setup';

function makeEnv(id: string, overrides: Partial<Environment> = {}): Environment {
  const now = '2026-12-25T07:00:00.000Z';
  return {
    id,
    name: id,
    storagePath: `/tmp/warren-${id}`,
    createdBy: 'human',
    status: 'stopped',
    headed: true,
    order: 0,
    owner: 'none',
    activeSpaceId: 'person',
    spaces: [],
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeRunningEnv(id: string, controlSummary?: ControlSummary): Environment {
  const now = '2026-12-25T07:00:00.000Z';
  return makeEnv(id, {
    name: '协作环境',
    status: 'running',
    owner: controlSummary?.writeOwner ?? 'none',
    activeSpaceId: 'person',
    activeTabId: 'p1',
    controlSummary,
    spaces: [
      {
        id: 'person',
        label: '我的空间',
        owner: 'none',
        activeTabId: 'p1',
        tabs: [
          {
            id: 'p1',
            space: 'person',
            title: '我的页面',
            url: 'warren://demo/?role=person',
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
        owner: controlSummary?.writeOwner ?? 'none',
        activeTabId: 'a1',
        agentSession:
          controlSummary && controlSummary.state !== 'idle' && controlSummary.state !== 'human-takeover'
            ? {
                sessionId: controlSummary.sessionId ?? 'sess-1',
                active: true,
                phase: controlSummary.state === 'acting' ? 'acting' : 'thinking',
                label: controlSummary.callerLabel ?? 'Agent CLI',
                startedAt: controlSummary.startedAt ?? Date.now() - 360_000,
                lastActivityAt: controlSummary.lastActivityAt ?? Date.now() - 310_000,
                lastAction: controlSummary.currentOrLastAction,
                actionCount: 3,
              }
            : undefined,
        tabs: [
          {
            id: 'a1',
            space: 'agent',
            title: 'Agent 沙盘',
            url: 'warren://demo/?role=agent',
            loading: false,
            audible: false,
            muted: false,
            documentVersion: 2,
            createdAt: now,
          },
        ],
      },
    ],
  });
}

function renderStage(props: Partial<Parameters<typeof EnvironmentStage>[0]> = {}) {
  return render(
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
        onStart={vi.fn()}
        onStartAndNavigate={vi.fn()}
        onTabSelect={vi.fn()}
        onTabClose={vi.fn()}
        onTabCreate={vi.fn()}
        onTabReopen={vi.fn()}
        onNavigate={vi.fn()}
        {...props}
      />
    </TooltipProvider>,
  );
}

describe('W3 F10：7 态舞台、空库协作示例与连接诊断', () => {
  beforeEach(() => {
    installMockEnvApi();
  });

  it('区分 loading / load-error / empty-workspace / no-selection / stopped / dormant / running 7 种舞台状态', () => {
    const onRetry = vi.fn();
    const { rerender } = render(
      <StageEmptyPlaceholder
        ready={false}
        environmentCount={0}
        running={false}
        locked={false}
        activeSpaceId="person"
        onStart={vi.fn()}
        onTabCreate={vi.fn()}
      />,
    );
    expect(document.querySelector('[data-stage-state="loading"]')).not.toBeNull();
    expect(document.querySelector('[data-slot="stage-demo-button"]')).toBeNull();

    // load-error 绝不伪装成 empty-workspace
    rerender(
      <StageEmptyPlaceholder
        ready
        environmentCount={0}
        loadError="SQLite I/O 异常"
        onRetryLoad={onRetry}
        running={false}
        locked={false}
        activeSpaceId="person"
        onStart={vi.fn()}
        onTabCreate={vi.fn()}
      />,
    );
    expect(document.querySelector('[data-stage-state="load-error"]')).not.toBeNull();
    expect(document.querySelector('[data-stage-state="empty-workspace"]')).toBeNull();
    expect(document.querySelector('[data-slot="stage-load-error"]')?.textContent).toContain('SQLite I/O 异常');
    fireEvent.click(document.querySelector('[data-slot="stage-retry-load-button"]')!);
    expect(onRetry).toHaveBeenCalledTimes(1);

    // empty-workspace 只讲一句核心价值，不重复刷「还没有环境」
    rerender(
      <StageEmptyPlaceholder
        ready
        environmentCount={0}
        running={false}
        locked={false}
        activeSpaceId="person"
        onStart={vi.fn()}
        onTabCreate={vi.fn()}
      />,
    );
    expect(document.querySelector('[data-stage-state="empty-workspace"]')).not.toBeNull();
    expect(screen.getByText(/把浏览器任务放心交给 AI：共享登录态、双空间独立操作、随时一键接管/)).toBeTruthy();
    expect(document.body.textContent).not.toContain('还没有环境');
    expect(document.querySelector('[data-slot="stage-demo-button"]')).not.toBeNull();
    expect(document.querySelector('[data-slot="stage-connect-agent-button"]')).not.toBeNull();
    expect(document.querySelector('[data-slot="stage-create-env-button"]')).not.toBeNull();

    // no-selection
    rerender(
      <StageEmptyPlaceholder
        ready
        environmentCount={2}
        running={false}
        locked={false}
        activeSpaceId="person"
        onStart={vi.fn()}
        onTabCreate={vi.fn()}
      />,
    );
    expect(document.querySelector('[data-stage-state="no-selection"]')).not.toBeNull();
    expect(screen.getByText('请从左侧选择一个环境')).toBeTruthy();

    // stopped：展示名称、ID、网络出口摘要、启动/编辑/固定
    const stoppedEnv = makeEnv('shop-eu-01', {
      name: '欧洲门店',
      proxy: 'http://alice:SuperSecret@eu.proxy.local:8899',
    });
    rerender(
      <StageEmptyPlaceholder
        current={stoppedEnv}
        running={false}
        locked={false}
        activeSpaceId="person"
        onStart={vi.fn()}
        onTabCreate={vi.fn()}
        onTogglePin={vi.fn()}
      />,
    );
    expect(document.querySelector('[data-stage-state="stopped"]')).not.toBeNull();
    expect(document.querySelector('[data-slot="stage-env-id"]')?.textContent).toBe('shop-eu-01');
    expect(document.body.textContent).toContain('eu.proxy.local:8899');
    expect(document.body.textContent).not.toContain('SuperSecret');
    expect(document.querySelector('[data-slot="stage-start-button"]')).not.toBeNull();
    expect(document.querySelector('[data-slot="stage-edit-button"]')).not.toBeNull();
    expect(document.querySelector('[data-slot="stage-pin-button"]')).not.toBeNull();

    // dormant：诚实重载边界
    rerender(
      <StageEmptyPlaceholder
        current={{ ...stoppedEnv, status: 'dormant' }}
        running={false}
        locked={false}
        activeSpaceId="person"
        onStart={vi.fn()}
        onTabCreate={vi.fn()}
        onTogglePin={vi.fn()}
      />,
    );
    expect(document.querySelector('[data-stage-state="dormant"]')).not.toBeNull();
    expect(document.body.textContent).toContain('页面会重新加载');

    // running (empty tab)
    rerender(
      <StageEmptyPlaceholder
        current={{ ...stoppedEnv, status: 'running' }}
        running
        locked={false}
        activeSpaceId="person"
        onStart={vi.fn()}
        onTabCreate={vi.fn()}
      />,
    );
    expect(document.querySelector('[data-stage-state="running"]')).not.toBeNull();
    expect(screen.getByText('这个空间还没有标签')).toBeTruthy();
  });

  it('App 首屏拉取未完成前展示 loading，拉取返回空数组后进入 empty-workspace', async () => {
    let resolveList!: (envs: Environment[]) => void;
    const list = vi.fn(
      () =>
        new Promise<Environment[]>((resolve) => {
          resolveList = resolve;
        }),
    );
    installMockEnvApi({ list });
    render(<App />);

    expect(document.querySelector('[data-stage-state="loading"]')).not.toBeNull();
    expect(document.querySelector('[data-slot="address-bar"]')).toBeNull();
    expect(document.querySelector('[data-slot="stage-demo-button"]')).toBeNull();

    await act(async () => {
      resolveList([]);
    });
    await waitFor(() => {
      expect(document.querySelector('[data-stage-state="empty-workspace"]')).not.toBeNull();
    });
  });

  it('empty-workspace 隐藏无目标地址栏工具条，并支持触发协作示例（含失败反馈）与连接诊断', async () => {
    const demoEnv = makeRunningEnv('warren-demo');
    let demoShouldFail = true;
    const runOnboardingDemo = vi.fn(async () => {
      if (demoShouldFail) throw new Error('CAPACITY_BLOCKED: 并发运行环境已达上限');
      return {
        envId: 'warren-demo',
        personUrl: 'warren://demo/?role=person&env=warren-demo',
        agentUrl: 'warren://demo/?role=agent&env=warren-demo',
        sessionId: 'demo-sess-1',
      };
    });
    const list = vi.fn(async () => (demoShouldFail ? [] : [demoEnv]));
    const selected = vi.fn(async () => (demoShouldFail ? null : 'warren-demo'));
    const select = vi.fn(async () => {});
    const remove = vi.fn(async () => {});
    const cleanupOnboardingDemo = vi.fn(async (id?: string) => ({ removed: true, envId: id ?? 'warren-demo' }));
    const agentConnectionDiagnostics = vi.fn(async (envId?: string) => ({
      cliEntryPath: '/Applications/Warren.app/bin/warren.mjs',
      socketPath: '/Users/demo/.warren/runtime/envd.sock',
      socketListening: true,
      appVersion: '0.3.5',
      skillsInstalledCount: 2,
      sampleCommands: [`node "/Applications/Warren.app/bin/warren.mjs" browser snapshot ${envId ?? 'warren-demo'} -i`],
    }));

    installMockEnvApi({
      list,
      selected,
      select,
      remove,
      runOnboardingDemo,
      cleanupOnboardingDemo,
      agentConnectionDiagnostics,
    });
    await refreshEnvironments();
    render(<App />);

    await waitFor(() => {
      expect(document.querySelector('[data-stage-state="empty-workspace"]')).not.toBeNull();
    });
    // 无目标地址栏工具条在 0 环境时隐藏
    expect(document.querySelector('[data-slot="address-bar"]')).toBeNull();

    // 点击「连接已有 Agent」展开实时诊断，明确区分本地演示与外部 CLI
    fireEvent.click(document.querySelector('[data-slot="stage-connect-agent-button"]')!);
    await waitFor(() => {
      expect(agentConnectionDiagnostics).toHaveBeenCalledTimes(1);
      expect(document.querySelector('[data-slot="agent-diagnostics-card"]')).not.toBeNull();
    });
    expect(document.querySelector('[data-slot="diag-demo-badge"]')?.textContent).toBe('未运行');
    expect(document.querySelector('[data-slot="diag-external-badge"]')?.textContent).toContain('Socket 已监听');
    expect(document.querySelector('[data-slot="diag-skills-count"]')?.textContent).toContain('2 个');
    expect(document.querySelector('[data-slot="diag-app-version"]')?.textContent).toBe('0.3.5');

    // 点击「创建并启动协作示例」：失败时原地清晰提示原因
    fireEvent.click(document.querySelector('[data-slot="stage-demo-button"]')!);
    await waitFor(() => {
      expect(runOnboardingDemo).toHaveBeenCalledTimes(1);
      expect(document.querySelector('[data-slot="stage-demo-error"]')?.textContent).toContain('并发运行环境已达上限');
    });

    // 重试成功：自动刷新选中示例环境并展示引导横幅与清理入口
    demoShouldFail = false;
    fireEvent.click(screen.getByRole('button', { name: '重试示例' }));
    await waitFor(() => {
      expect(runOnboardingDemo).toHaveBeenCalledTimes(2);
      expect(select).toHaveBeenCalledWith('warren-demo');
      expect(document.querySelector('[data-slot="onboarding-demo-banner"]')).not.toBeNull();
    });
    expect(document.querySelector('[data-slot="onboarding-demo-banner"]')?.textContent).toContain(
      '已在本地沙盘完成一次示例标记',
    );
    expect(document.querySelector('[data-slot="address-bar"]')).not.toBeNull();

    fireEvent.click(document.querySelector('[data-slot="demo-cleanup-button"]')!);
    await waitFor(() => {
      expect(cleanupOnboardingDemo).toHaveBeenCalledWith('warren-demo');
    });
  });

  it('runOnboardingDemo 失败且 warren-demo 停留在 stopped 态时仍展示错误提示与重试入口并触发 toast.error', async () => {
    const toastErrorSpy = vi.spyOn(toast, 'error').mockImplementation(() => '');
    const runOnboardingDemo = vi.fn(async () => {
      throw new Error('CAPACITY_BLOCKED: 并发运行环境已达上限');
    });
    installMockEnvApi({ runOnboardingDemo });

    const outcome = await environmentActions.runOnboardingDemo();
    expect(outcome.ok).toBe(false);
    expect(toastErrorSpy).toHaveBeenCalledWith(
      '创建并启动协作示例失败',
      expect.objectContaining({ description: expect.stringContaining('并发运行环境已达上限') }),
    );

    const stoppedDemo = makeEnv('warren-demo', { name: '协作示例', status: 'stopped' });
    render(
      <StageEmptyPlaceholder
        current={stoppedDemo}
        running={false}
        locked={false}
        activeSpaceId="person"
        onStart={vi.fn()}
        onTabCreate={vi.fn()}
      />,
    );
    expect(document.querySelector('[data-stage-state="stopped"]')).not.toBeNull();
    expect(document.querySelector('[data-slot="stage-demo-error"]')?.textContent).toContain('并发运行环境已达上限');
    expect(screen.getByRole('button', { name: '重试示例' })).toBeTruthy();
    toastErrorSpy.mockRestore();
  });
});

describe('W3 F11：新建表单默认留空、中文友好 ID、冲突避重、IME 与长度边界', () => {
  beforeEach(() => {
    installMockEnvApi();
  });

  it('默认 startUrl 为空（透传 undefined），且「北京门店01」与「上海门店01」自动生成互异合法 ID', async () => {
    const create = vi.fn(async (input: { id: string; startUrl?: string }) => makeEnv(input.id));
    installMockEnvApi({ create });

    render(<CreateEnvCard />);
    const startUrlInput = screen.getByLabelText('启动 URL') as HTMLInputElement;
    expect(startUrlInput.value).toBe('');
    expect(startUrlInput.placeholder).toContain('warren://newtab');

    const nameInput = screen.getByLabelText('环境名称') as HTMLInputElement;
    const idInput = screen.getByLabelText('环境 ID（唯一标识）') as HTMLInputElement;

    fireEvent.change(nameInput, { target: { value: '北京门店01' } });
    const beijingId = idInput.value;
    expect(beijingId).toBe(suggestEnvironmentId('北京门店01'));

    fireEvent.change(nameInput, { target: { value: '上海门店01' } });
    const shanghaiId = idInput.value;
    expect(shanghaiId).toBe(suggestEnvironmentId('上海门店01'));
    expect(shanghaiId).not.toBe(beijingId);

    fireEvent.click(screen.getByRole('button', { name: '创建' }));
    await waitFor(() => {
      expect(create).toHaveBeenCalledWith(
        expect.objectContaining({
          id: shanghaiId,
          name: '上海门店01',
          startUrl: undefined,
        }),
      );
    });
  });

  it('同名冲突即时提示并可一键换用可用标识；手动修改 ID 后不再被改名覆盖且支持恢复自动生成', async () => {
    const existingId = suggestEnvironmentId('北京门店01');
    installMockEnvApi({
      list: vi.fn(async () => [makeEnv(existingId, { name: '北京门店01' })]),
    });

    render(<CreateEnvCard />);
    const nameInput = screen.getByLabelText('环境名称') as HTMLInputElement;
    const idInput = screen.getByLabelText('环境 ID（唯一标识）') as HTMLInputElement;

    fireEvent.change(nameInput, { target: { value: '北京门店01' } });
    await waitFor(() => {
      expect(document.querySelector('[data-slot="env-id-conflict"]')).not.toBeNull();
    });
    expect(document.querySelector('[data-slot="env-id-conflict"]')?.textContent).toContain(existingId);

    // 一键换一个可用标识，冲突立即解除
    fireEvent.click(document.querySelector('[data-slot="env-id-pick-available"]')!);
    const expectedNext = nextAvailableEnvironmentId(existingId, [existingId]);
    expect(idInput.value).toBe(expectedNext);
    expect(document.querySelector('[data-slot="env-id-conflict"]')).toBeNull();

    // 手动覆盖 ID 后再改名称不覆写
    fireEvent.change(idInput, { target: { value: 'manual-custom-id' } });
    fireEvent.change(nameInput, { target: { value: '广州旗舰店' } });
    expect(idInput.value).toBe('manual-custom-id');

    // 点击「恢复自动生成」后立即跟随当前名称
    fireEvent.click(document.querySelector('[data-slot="env-id-reset-auto"]')!);
    expect(idInput.value).toBe(suggestEnvironmentId('广州旗舰店'));

    // IME 组合期间不提前切换建议 ID，compositionend 后才同步
    const preImeId = idInput.value;
    fireEvent.compositionStart(nameInput);
    fireEvent.change(nameInput, { target: { value: 'shenzhen' } });
    expect(idInput.value).toBe(preImeId);
    fireEvent.change(nameInput, { target: { value: '深圳门店' } });
    fireEvent.compositionEnd(nameInput);
    await act(async () => {});
    expect(idInput.value).toBe(suggestEnvironmentId('深圳门店'));
  });

  it('超长 ID / 代理 / 启动 URL 明确报错且不静默截断，阻止提交', () => {
    const mocks = installMockEnvApi();
    render(<CreateEnvCard />);

    const idInput = screen.getByLabelText('环境 ID（唯一标识）') as HTMLInputElement;
    const proxyInput = screen.getByLabelText('代理') as HTMLInputElement;
    const startUrlInput = screen.getByLabelText('启动 URL') as HTMLInputElement;

    const longId = 'a'.repeat(ENVIRONMENT_ID_MAX + 5);
    const longProxy = `http://example.com:${'1'.repeat(PROXY_URL_MAX)}`;
    const longUrl = `https://example.com/${'x'.repeat(START_URL_MAX)}`;

    fireEvent.change(idInput, { target: { value: longId } });
    fireEvent.change(proxyInput, { target: { value: longProxy } });
    fireEvent.change(startUrlInput, { target: { value: longUrl } });

    expect(idInput.value).toBe(longId);
    expect(proxyInput.value).toBe(longProxy);
    expect(startUrlInput.value).toBe(longUrl);
    expect(document.querySelector('[data-slot="env-id-too-long"]')?.textContent).toContain(String(ENVIRONMENT_ID_MAX));
    expect(document.querySelector('[data-slot="env-proxy-too-long"]')?.textContent).toContain(String(PROXY_URL_MAX));
    expect(document.querySelector('[data-slot="env-start-url-too-long"]')?.textContent).toContain(
      String(START_URL_MAX),
    );

    const submitBtn = screen.getByRole('button', { name: '创建' }) as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(true);
    fireEvent.click(submitBtn);
    expect(mocks.api.create).not.toHaveBeenCalled();
  });

  it('表单输入含密码的非法代理 URL 提交报错时回显脱敏为 [REDACTED]，绝不泄漏明文密码', async () => {
    const create = vi.fn(async (input: { id: string; proxy?: string }) => {
      validateProxyUrl(input.proxy);
      return makeEnv(input.id);
    });
    installMockEnvApi({ create });

    render(<CreateEnvCard />);
    fireEvent.change(screen.getByLabelText('环境名称'), { target: { value: '代理脱敏验证' } });
    fireEvent.change(screen.getByLabelText('代理'), {
      target: { value: 'http://user:my secret@127.0.0.1:8080' },
    });
    fireEvent.click(screen.getByRole('button', { name: '创建' }));

    await waitFor(() => {
      expect(create).toHaveBeenCalledTimes(1);
      const alert = screen.getByRole('alert');
      expect(alert.textContent).toContain('[REDACTED]');
      expect(alert.textContent).not.toContain('my secret');
    });
  });
});

describe('W3 F18 舞台侧：细分控制态与「由我接管页面」vs「仅结束本次托管」双动作', () => {
  beforeEach(() => {
    installMockEnvApi();
  });

  it('在 inactive-warning 下展示长时间无活动提醒，并分别验证接管与仅结束托管精确动作', () => {
    const onTakeover = vi.fn();
    const onFinishSession = vi.fn();
    const onSelectSpace = vi.fn();
    const env = makeRunningEnv('collab-1', {
      state: 'inactive-warning',
      sessionId: 'sess-warn',
      writeOwner: 'none',
      callerLabel: '外部 CLI',
      currentOrLastAction: 'browser.click #submit',
      inactiveMs: 312_000,
      isLongInactive: true,
      canAgentRecover: 'auto',
    });

    renderStage({
      current: env,
      onTakeover,
      onFinishSession,
      onSelectSpace,
    });

    const bar = document.querySelector('[data-slot="agent-control-bar"]');
    expect(bar).not.toBeNull();
    expect(bar?.getAttribute('data-control-state')).toBe('inactive-warning');
    expect(bar?.textContent).toContain('长时间无活动');
    expect(bar?.textContent).toContain('browser.click #submit');
    expect(bar?.textContent).toContain('5 分钟前');

    // 点击「仅结束本次托管」只触发 finishSession，绝不切换当前 Person 页或调用 takeover
    fireEvent.click(document.querySelector('[data-slot="agent-control-finish"]')!);
    expect(onFinishSession).toHaveBeenCalledTimes(1);
    expect(onFinishSession).toHaveBeenCalledWith('collab-1');
    expect(onTakeover).not.toHaveBeenCalled();
    expect(onSelectSpace).not.toHaveBeenCalled();

    // 点击「由我接管页面」触发 takeover 并携带 Agent 活跃页 expectedKey
    fireEvent.click(document.querySelector('[data-slot="agent-control-takeover"]')!);
    expect(onTakeover).toHaveBeenCalledTimes(1);
    expect(onTakeover).toHaveBeenCalledWith('collab-1', {
      expectedKey: { envId: 'collab-1', spaceId: 'agent', tabId: 'a1', documentVersion: 2 },
    });
  });

  it('区分等待批准 / 操作中 / 已锁定待命 / 等待下一步 / 人工接管中，并在 SplitStagePane 支持双动作', () => {
    const cases: Array<{ summary: ControlSummary; text: string }> = [
      {
        summary: {
          state: 'awaiting-approval',
          writeOwner: 'none',
          callerLabel: 'Codex',
          currentOrLastAction: '请求操作结账页',
          canAgentRecover: 'needs-approval',
        },
        text: '等待批准',
      },
      {
        summary: {
          state: 'acting',
          writeOwner: 'agent',
          callerLabel: 'Claude',
          currentOrLastAction: '填写收货地址',
          canAgentRecover: 'auto',
        },
        text: '操作中',
      },
      {
        summary: {
          state: 'locked-standby',
          writeOwner: 'agent',
          callerLabel: 'CLI-1',
          canAgentRecover: 'auto',
        },
        text: '已锁定待命',
      },
      {
        summary: {
          state: 'waiting-next-step',
          writeOwner: 'none',
          currentOrLastAction: '读取订单列表',
          inactiveMs: 12_000,
          canAgentRecover: 'auto',
        },
        text: '等待下一步',
      },
      {
        summary: {
          state: 'human-takeover',
          writeOwner: 'human',
          canAgentRecover: 'blocked-by-takeover',
        },
        text: '人工接管中',
      },
    ];

    const { rerender } = renderStage({ current: makeRunningEnv('s1', cases[0]!.summary) });
    for (const item of cases) {
      rerender(
        <TooltipProvider>
          <EnvironmentStage
            current={makeRunningEnv('s1', item.summary)}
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
      const bar = document.querySelector('[data-slot="agent-control-bar"]');
      expect(bar?.getAttribute('data-control-state')).toBe(item.summary.state);
      expect(bar?.textContent).toContain(item.text);
      if (item.summary.state === 'human-takeover') {
        expect(bar?.textContent).toContain('无法继续写入');
      }
    }

    const onFinish = vi.fn();
    const onTakeover = vi.fn();
    render(
      <SplitStagePane
        current={makeRunningEnv('split-1', {
          state: 'inactive-warning',
          writeOwner: 'none',
          currentOrLastAction: 'snapshot',
          inactiveMs: 360_000,
          isLongInactive: true,
          canAgentRecover: 'auto',
        })}
        onStart={vi.fn()}
        onTabCreate={vi.fn()}
        onTakeover={onTakeover}
        onFinishSession={onFinish}
      />,
    );
    expect(document.querySelector('[data-slot="split-agent-warning"]')?.textContent).toContain('长时间无活动');
    fireEvent.click(document.querySelector('[data-slot="split-agent-finish"]')!);
    expect(onFinish).toHaveBeenCalledWith('split-1');
    fireEvent.click(document.querySelector('[data-slot="split-agent-takeover"]')!);
    expect(onTakeover).toHaveBeenCalledWith('split-1', {
      expectedKey: { envId: 'split-1', spaceId: 'agent', tabId: 'a1', documentVersion: 2 },
    });
  });

  it('awaiting-approval 展示并触发批准/拒绝按钮，且跨 60s 接管态保持栏位并区分 blocked-by-takeover 与 auto', () => {
    const onApprove = vi.fn();
    const onReject = vi.fn();
    const awaitingEnv = makeRunningEnv('approve-1', {
      state: 'awaiting-approval',
      writeOwner: 'none',
      callerLabel: 'Codex',
      currentOrLastAction: '提交订单',
      canAgentRecover: 'needs-approval',
    });

    const stageView = renderStage({
      current: awaitingEnv,
      onApproveControl: onApprove,
      onRejectControl: onReject,
    });
    fireEvent.click(document.querySelector('[data-slot="agent-control-approve-control"]')!);
    fireEvent.click(document.querySelector('[data-slot="agent-control-reject-control"]')!);
    expect(onApprove).toHaveBeenCalledWith('approve-1');
    expect(onReject).toHaveBeenCalledWith('approve-1');

    // 模拟 60s 写锁到期后 owner === 'none'，但 controlSummary.state === 'human-takeover'
    const expiredTakeoverBlocked = makeRunningEnv('takeover-1', {
      state: 'human-takeover',
      writeOwner: 'none',
      canAgentRecover: 'blocked-by-takeover',
    });
    expiredTakeoverBlocked.activeSpaceId = 'agent';
    expiredTakeoverBlocked.owner = 'none';
    expiredTakeoverBlocked.spaces[1]!.owner = 'none';

    stageView.rerender(
      <TooltipProvider>
        <EnvironmentStage
          current={expiredTakeoverBlocked}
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
    expect(document.querySelector('[data-slot="human-takeover-bar"]')?.textContent).toContain('无法继续写入');

    const expiredTakeoverAuto = makeRunningEnv('takeover-2', {
      state: 'human-takeover',
      writeOwner: 'none',
      canAgentRecover: 'auto',
    });
    expiredTakeoverAuto.activeSpaceId = 'agent';
    expiredTakeoverAuto.owner = 'none';
    expiredTakeoverAuto.spaces[1]!.owner = 'none';

    stageView.rerender(
      <TooltipProvider>
        <EnvironmentStage
          current={expiredTakeoverAuto}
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
    expect(document.querySelector('[data-slot="human-takeover-bar"]')?.textContent).toContain(
      '自动允许策略，Agent 下次请求将自动恢复控制',
    );
    stageView.unmount();

    const splitApprove = vi.fn();
    const splitReject = vi.fn();
    render(
      <SplitStagePane
        current={awaitingEnv}
        onStart={vi.fn()}
        onTabCreate={vi.fn()}
        onApproveControl={splitApprove}
        onRejectControl={splitReject}
      />,
    );
    fireEvent.click(document.querySelector('[data-slot="split-agent-approve-control"]')!);
    fireEvent.click(document.querySelector('[data-slot="split-agent-reject-control"]')!);
    expect(splitApprove).toHaveBeenCalledWith('approve-1');
    expect(splitReject).toHaveBeenCalledWith('approve-1');
  });
});
