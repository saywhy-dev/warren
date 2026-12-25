import { createRef, useState } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { toast } from 'sonner';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '@/app/App';
import { PopoverRoot } from '@/app/popover-root';
import { SidebarProvider } from '@/components/ui/sidebar';
import { TooltipProvider } from '@/components/ui/tooltip';
import { EnvironmentFleetWall, type EnvironmentFleetWallHandle } from '@/features/environments/environment-fleet-wall';
import { EnvironmentInspector } from '@/features/environments/environment-inspector';
import { EnvironmentSidebar, type EnvironmentSidebarHandle } from '@/features/environments/environment-sidebar';
import { DiagnosticsPanel } from '@/features/settings/diagnostics-panel';
import { getEnvironmentSnapshot, getWorkspaceClientSnapshot } from '@/state/environment-store';
import { configureTelemetryTarget, getTelemetrySnapshot, telemetryActions } from '@/state/telemetry-store';
import type {
  ConsoleEntry,
  Environment,
  EnvironmentSpace,
  Group,
  PopoverState,
  TelemetryEnvStats,
  TelemetryHealthState,
  WindowSurfaceState,
  WorkspaceDelta,
  WorkspaceSnapshot,
} from '@shared/types';
import { WorkspaceStream } from '../../src/main/env/workspace-stream.ts';
import { installMockEnvApi } from './setup';

function makeSpaces(envId: string): EnvironmentSpace[] {
  const now = '2026-12-25T08:00:00.000Z';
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
          title: `页面 ${envId}`,
          url: `https://example.com/${envId}`,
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
      owner: 'none',
      activeTabId: `${envId}-a1`,
      tabs: [
        {
          id: `${envId}-a1`,
          space: 'agent',
          title: `Agent ${envId}`,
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

function makeEnv(
  idx: number,
  status: Environment['status'] = 'running',
  groupId?: string,
  idPrefix = 'env',
): Environment {
  const id = `${idPrefix}-${String(idx).padStart(4, '0')}`;
  const now = '2026-12-25T08:00:00.000Z';
  return {
    id,
    name: `环境-${String(idx).padStart(4, '0')}`,
    storagePath: `/tmp/${id}`,
    createdBy: 'human',
    status,
    headed: true,
    order: idx,
    ...(groupId !== undefined ? { groupId } : {}),
    createdAt: now,
    updatedAt: now,
    owner: 'none',
    activeSpaceId: 'person',
    spaces: status === 'running' ? makeSpaces(id) : [],
  };
}

function makeGroup(id: string, name: string, order: number, collapsed = false): Group {
  const now = '2026-12-25T08:00:00.000Z';
  return { id, name, order, collapsed, createdAt: now, updatedAt: now };
}

function makeStats(
  envId: string,
  overrides: Partial<TelemetryEnvStats> = {},
  healthOverrides: Partial<TelemetryHealthState> = {},
): TelemetryEnvStats {
  return {
    envId,
    rowCount: 6_000,
    totalBytes: 12 * 1024 * 1024,
    oldestAt: '2026-12-18T08:00:00.000Z',
    truncatedCount: 0,
    lastPruneAt: '2026-12-25T07:59:00.000Z',
    backfillPending: false,
    limits: {
      perQueryLimit: 300,
      perActiveTabLimit: 300,
      perEnvMaxRows: 6_000,
      perEnvMaxBytes: 16 * 1024 * 1024,
      retentionDays: 7,
    },
    health: {
      droppedWrites: 0,
      pruneFailures: 0,
      circuitOpen: false,
      retryable: false,
      ...healthOverrides,
    },
    ...overrides,
  };
}

function mockViewportMetrics(el: HTMLElement, width: number, height: number): void {
  Object.defineProperty(el, 'clientWidth', { value: width, configurable: true });
  Object.defineProperty(el, 'clientHeight', { value: height, configurable: true });
  el.getBoundingClientRect = () =>
    ({
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: width,
      bottom: height,
      width,
      height,
      toJSON: () => ({}),
    }) as DOMRect;
}

describe('W4 · G5 虚拟挂载硬上界、F16 增量流零全表重拉、F15 六场景零抓图与 F20 遥测治理 UI', () => {
  const originalHiddenDescriptor = Object.getOwnPropertyDescriptor(Document.prototype, 'hidden');
  const originalIO = globalThis.IntersectionObserver;

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    if (originalHiddenDescriptor) {
      Object.defineProperty(document, 'hidden', originalHiddenDescriptor);
    } else {
      delete (document as { hidden?: boolean }).hidden;
    }
    if (originalIO) {
      globalThis.IntersectionObserver = originalIO;
    } else {
      delete (globalThis as { IntersectionObserver?: typeof IntersectionObserver }).IntersectionObserver;
    }
  });

  it('G5：100 条 vs 1,000 条环境在侧栏与巡检墙严守虚拟挂载硬上界（含 1280×800、1024×640、200% 缩放窄宽与 scrollToEnv）', async () => {
    installMockEnvApi();
    const groups = [makeGroup('g1', '生产集群', 0), makeGroup('g2', '测试集群', 1)];
    const envs100 = Array.from({ length: 100 }, (_, i) => makeEnv(i + 1, 'running', i % 2 === 0 ? 'g1' : 'g2'));
    const envs1000 = Array.from({ length: 1000 }, (_, i) => makeEnv(i + 1, 'running', i % 2 === 0 ? 'g1' : 'g2'));

    const sidebarRef = createRef<EnvironmentSidebarHandle>();
    const fleetRef = createRef<EnvironmentFleetWallHandle>();

    const renderBoth = (envs: Environment[]) => (
      <TooltipProvider>
        <SidebarProvider>
          <EnvironmentSidebar
            controlRef={sidebarRef}
            environments={envs}
            groups={groups}
            selected={envs[0]?.id}
            onSelect={vi.fn()}
            onStart={vi.fn()}
            onStop={vi.fn()}
            onRemove={vi.fn()}
            onTakeover={vi.fn()}
            onRelease={vi.fn()}
            onRenameGroup={vi.fn()}
            onRemoveGroup={vi.fn()}
            onToggleGroup={vi.fn()}
            onMoveToGroup={vi.fn()}
          />
        </SidebarProvider>
        <EnvironmentFleetWall
          controlRef={fleetRef}
          environments={envs}
          selected={envs[0]?.id}
          onOpenEnvironment={vi.fn()}
          onStart={vi.fn()}
          onHibernate={vi.fn()}
          onTakeover={vi.fn()}
          onRelease={vi.fn()}
          onClose={vi.fn()}
        />
      </TooltipProvider>
    );

    const view = render(renderBoth(envs100));

    // 默认 1280×800 视口下 100 条挂载数（严格同时校验上下界）
    const sidebarRows100 = document.querySelectorAll('[data-slot="sidebar-virtual-row"]').length;
    const fleetCards100 = document.querySelectorAll('[data-slot="fleet-card"]').length;
    const cols1280 = Number(document.querySelector('[data-slot="fleet-grid"]')?.getAttribute('data-visible-cols'));
    const visibleSidebarRows = Math.ceil(640 / 48) + 1;
    expect(cols1280).toBe(3);
    expect(sidebarRows100).toBeGreaterThan(0);
    expect(sidebarRows100).toBeLessThanOrEqual(visibleSidebarRows + 13);
    expect(fleetCards100).toBeGreaterThan(0);
    expect(fleetCards100).toBeLessThanOrEqual((3 + 4) * cols1280 + 1);

    // 扩容 10 倍至 1,000 条：挂载 DOM 数量必须保持常数级不线性增长
    view.rerender(renderBoth(envs1000));
    const sidebarRows1000 = document.querySelectorAll('[data-slot="sidebar-virtual-row"]').length;
    const fleetCards1000 = document.querySelectorAll('[data-slot="fleet-card"]').length;
    expect(sidebarRows1000).toBeGreaterThan(0);
    expect(sidebarRows1000).toBeLessThanOrEqual(visibleSidebarRows + 13);
    expect(fleetCards1000).toBeGreaterThan(0);
    expect(fleetCards1000).toBeLessThanOrEqual((3 + 4) * cols1280 + 1);
    expect(fleetCards1000).toBe(fleetCards100);
    expect(document.querySelector('[data-slot="fleet-filter-all"]')?.closest('label')?.textContent).toContain('1000');

    // 1024×640 响应式 resize：严格断言 cols === 2 与上下界
    const fleetScroller = document.querySelector<HTMLDivElement>('[data-slot="fleet-wall"] .overflow-auto')!;
    mockViewportMetrics(fleetScroller, 1024, 530);
    act(() => {
      window.dispatchEvent(new Event('resize'));
    });
    const cols1024 = Number(document.querySelector('[data-slot="fleet-grid"]')?.getAttribute('data-visible-cols'));
    const fleetCards1024 = document.querySelectorAll('[data-slot="fleet-card"]').length;
    expect(cols1024).toBe(2);
    expect(fleetCards1024).toBeGreaterThan(0);
    expect(fleetCards1024).toBeLessThanOrEqual((3 + 4) * cols1024 + 1);

    // 200% 缩放窄宽（640×400）响应式 resize：严格断言 cols === 1 与侧栏/巡检墙上下界
    const sidebarScroller = document.querySelector<HTMLDivElement>('[data-slot="sidebar-virtual-viewport"]')!;
    mockViewportMetrics(fleetScroller, 640, 400);
    mockViewportMetrics(sidebarScroller, 260, 400);
    act(() => {
      window.dispatchEvent(new Event('resize'));
    });
    const cols640 = Number(document.querySelector('[data-slot="fleet-grid"]')?.getAttribute('data-visible-cols'));
    const fleetCards640 = document.querySelectorAll('[data-slot="fleet-card"]').length;
    const sidebarRows640 = document.querySelectorAll('[data-slot="sidebar-virtual-row"]').length;
    expect(cols640).toBe(1);
    expect(fleetCards640).toBeGreaterThan(0);
    expect(fleetCards640).toBeLessThanOrEqual((2 + 4) * cols640 + 1);
    expect(sidebarRows640).toBeGreaterThan(0);
    expect(sidebarRows640).toBeLessThanOrEqual(Math.ceil(400 / 48) + 1 + 13);

    // 验证通过 scrollToEnv('env-0988') 可精准滚动挂载并聚焦远端条目
    await act(async () => {
      sidebarRef.current?.scrollToEnv('env-0988');
      fleetRef.current?.scrollToEnv('env-0988');
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(document.querySelector('[data-slot="sidebar-virtual-list"] [data-env-id="env-0988"]')).not.toBeNull();
      expect(document.querySelector('[data-slot="fleet-card"][data-env-id="env-0988"]')).not.toBeNull();
    });

    // 筛选至 1 条时仅挂载 1 张卡
    const searchInput = screen.getByRole('textbox', { name: '筛选巡检环境' });
    fireEvent.change(searchInput, { target: { value: 'env-0988' } });
    expect(document.querySelectorAll('[data-slot="fleet-card"]')).toHaveLength(1);
    expect(document.querySelector('[data-slot="fleet-card"]')?.getAttribute('data-env-id')).toBe('env-0988');

    // 展开 1,000 条停机紧凑行同样严格虚拟化挂载（绝不全量挂载 1,000 行）
    view.unmount();
    const inactive1000 = Array.from({ length: 1000 }, (_, i) => makeEnv(i + 1, 'stopped'));
    render(
      <EnvironmentFleetWall
        environments={inactive1000}
        onOpenEnvironment={vi.fn()}
        onStart={vi.fn()}
        onHibernate={vi.fn()}
        onTakeover={vi.fn()}
        onRelease={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    const expandedCompact = document.querySelectorAll('[data-slot="fleet-group-inactive"] [data-slot="fleet-card"]');
    expect(expandedCompact.length).toBeGreaterThan(0);
    expect(expandedCompact.length).toBeLessThan(25);
  });

  it('侧栏折叠分组 scrollToEnv 自动展开并聚焦、删除当前聚焦行不掉 document.body、巡检墙折叠 inactive scrollToEnv 自动展开并聚焦', async () => {
    installMockEnvApi();
    const toggleSpy = vi.fn();
    const sidebarRef = createRef<EnvironmentSidebarHandle>();
    const fleetRef = createRef<EnvironmentFleetWallHandle>();

    const initialEnvs = [makeEnv(1, 'running', 'g1'), makeEnv(2, 'running', 'g1'), makeEnv(3, 'running', 'g2')];
    const runningForFleet = Array.from({ length: 8 }, (_, i) => makeEnv(i + 1, 'running'));
    const stoppedForFleet = Array.from({ length: 12 }, (_, i) => makeEnv(i + 1, 'stopped', undefined, 'stop'));

    function SidebarHarness({ envs }: { envs: Environment[] }) {
      const [groups, setGroups] = useState<Group[]>([
        makeGroup('g1', '已展开', 0, false),
        makeGroup('g2', '已折叠', 1, true),
      ]);
      return (
        <TooltipProvider>
          <SidebarProvider>
            <EnvironmentSidebar
              controlRef={sidebarRef}
              environments={envs}
              groups={groups}
              selected={envs[0]?.id}
              onSelect={vi.fn()}
              onStart={vi.fn()}
              onStop={vi.fn()}
              onRemove={vi.fn()}
              onTakeover={vi.fn()}
              onRelease={vi.fn()}
              onRenameGroup={vi.fn()}
              onRemoveGroup={vi.fn()}
              onToggleGroup={(id, collapsed) => {
                toggleSpy(id, collapsed);
                setGroups((prev) => prev.map((g) => (g.id === id ? { ...g, collapsed } : g)));
              }}
              onMoveToGroup={vi.fn()}
            />
          </SidebarProvider>
        </TooltipProvider>
      );
    }

    const sidebarView = render(<SidebarHarness envs={initialEnvs} />);
    expect(document.querySelector('[data-env-id="env-0003"]')).toBeNull();

    // 跨折叠分组 scrollToEnv：自动展开 g2 -> 挂载 -> 聚焦
    await act(async () => {
      sidebarRef.current?.scrollToEnv('env-0003');
      await Promise.resolve();
    });
    expect(toggleSpy).toHaveBeenCalledWith('g2', false);
    await waitFor(() => {
      const row3 = document.querySelector<HTMLElement>('[data-env-id="env-0003"] [data-slot="list-row-main"]');
      expect(row3).not.toBeNull();
      expect(document.activeElement).toBe(row3);
    });

    // 焦点迁移保护：聚焦 env-0002 后删除它，焦点必须迁至相邻可见环境行，绝不掉回 document.body
    const row2 = document.querySelector<HTMLElement>('[data-env-id="env-0002"] [data-slot="list-row-main"]')!;
    act(() => {
      row2.focus();
    });
    expect(document.activeElement).toBe(row2);

    sidebarView.rerender(<SidebarHarness envs={[initialEnvs[0]!, initialEnvs[2]!]} />);
    await waitFor(() => {
      expect(document.activeElement).not.toBe(document.body);
      expect(document.activeElement?.closest('[data-env-id]')?.getAttribute('data-env-id')).toBe('env-0003');
    });
    sidebarView.unmount();

    // 巡检墙折叠的 inactive 分区：12 条停机 + 8 条运行 -> 默认折叠，scrollToEnv('stop-0010') 自动展开并聚焦
    render(
      <EnvironmentFleetWall
        controlRef={fleetRef}
        environments={[...runningForFleet, ...stoppedForFleet]}
        onOpenEnvironment={vi.fn()}
        onStart={vi.fn()}
        onHibernate={vi.fn()}
        onTakeover={vi.fn()}
        onRelease={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(document.querySelector('[data-slot="fleet-card"][data-env-id="stop-0010"]')).toBeNull();
    await act(async () => {
      fleetRef.current?.scrollToEnv('stop-0010');
      await Promise.resolve();
    });
    await waitFor(() => {
      const cardPreview = document.querySelector<HTMLElement>(
        '[data-slot="fleet-card"][data-env-id="stop-0010"] [data-slot="fleet-card-preview"]',
      );
      expect(cardPreview).not.toBeNull();
      expect(document.activeElement).toBe(cardPreview);
    });
  });

  it('F16：完整挂载 <App /> 接入真实 WorkspaceStream snapshot/flush，1,000 条增量零全拉且 deepStrictEqual，download:delta 实时更新舞台与下载浮窗', async () => {
    let envs: Environment[] = Array.from({ length: 1000 }, (_, i) => makeEnv(i + 1, i === 0 ? 'running' : 'stopped'));
    let groups: Group[] = [makeGroup('g-main', '默认分组', 0)];
    let selectedId: string | null = 'env-0001';
    let latestCursor = 5;
    let mocksRef: ReturnType<typeof installMockEnvApi> | null = null;
    const emittedDeltas: WorkspaceDelta[] = [];

    const stream = new WorkspaceStream({
      source: {
        listEnvironments: () => envs,
        listGroups: () => groups,
        getSelectedId: () => selectedId,
        getLatestEventCursor: () => latestCursor,
      },
      emitDelta: (delta) => {
        emittedDeltas.push(delta);
        mocksRef?.emitWorkspaceDelta(delta);
      },
      batchWindowMs: 50,
    });

    const list = vi.fn(async () => envs);
    const groupsFn = vi.fn(async () => groups);
    const selected = vi.fn(async () => selectedId);
    const events = vi.fn(async () => []);
    const eventsPage = vi.fn(async () => ({
      events: [
        {
          id: 'ev-6',
          environmentId: 'env-0002',
          type: 'nav.goto',
          actor: 'agent' as const,
          message: 'opened page',
          createdAt: '2026-12-25T08:00:00.000Z',
        },
      ],
      nextCursor: null,
      latestCursor: 6,
    }));
    const workspaceSnapshot = vi.fn(async (): Promise<WorkspaceSnapshot> => stream.snapshot());
    const downloads = vi.fn(async () => []);
    const popoverState: PopoverState = {
      id: 'downloads',
      props: { envId: 'env-0001' },
    };

    const mocks = installMockEnvApi({
      list,
      groups: groupsFn,
      selected,
      events,
      eventsPage,
      workspaceSnapshot,
      downloads,
      getPopoverState: vi.fn(async () => popoverState),
    });
    mocksRef = mocks;

    const appView = render(
      <>
        <App />
        <PopoverRoot />
      </>,
    );

    await waitFor(() => {
      expect(getEnvironmentSnapshot().environments).toHaveLength(1000);
      expect(document.querySelector('[data-slot="downloads-trigger"]')).not.toBeNull();
    });
    expect(workspaceSnapshot).toHaveBeenCalledTimes(1);
    expect(events).toHaveBeenCalledTimes(0);
    expect(eventsPage).toHaveBeenCalledTimes(0);

    // 清零计数，通过真实 WorkspaceStream.flush() 连续推送增量包
    list.mockClear();
    groupsFn.mockClear();
    selected.mockClear();
    events.mockClear();
    eventsPage.mockClear();
    workspaceSnapshot.mockClear();

    envs = envs.map((env) =>
      env.id === 'env-0002'
        ? { ...env, name: '热更新-0002', status: 'running' as const, spaces: makeSpaces('env-0002') }
        : env,
    );
    latestCursor = 6;
    stream.markEnvChanged('env-0002', 'status');
    stream.notifyEventRecorded(6, 'event');

    await act(async () => {
      expect(stream.flush()).not.toBeNull();
      await Promise.resolve();
    });

    envs = envs.map((env) => (env.id === 'env-0003' ? { ...env, name: '热更新-0003' } : env));
    stream.markEnvChanged('env-0003', 'rename');

    await act(async () => {
      expect(stream.flush()).not.toBeNull();
      await Promise.resolve();
    });

    expect(emittedDeltas).toHaveLength(2);
    expect(getEnvironmentSnapshot().environments.find((e) => e.id === 'env-0002')?.name).toBe('热更新-0002');
    expect(getEnvironmentSnapshot().environments.find((e) => e.id === 'env-0003')?.name).toBe('热更新-0003');
    expect(getWorkspaceClientSnapshot()).toStrictEqual(stream.snapshot());
    expect(list).toHaveBeenCalledTimes(0);
    expect(groupsFn).toHaveBeenCalledTimes(0);
    expect(selected).toHaveBeenCalledTimes(0);
    expect(events).toHaveBeenCalledTimes(0);
    expect(eventsPage).toHaveBeenCalledTimes(0);
    expect(workspaceSnapshot).toHaveBeenCalledTimes(0);

    // download:delta 实时更新舞台工具栏呼吸点与下载浮窗列表，且零工作台全拉
    expect(document.querySelector('[data-slot="downloads-active-dot"]')).toBeNull();
    act(() => {
      mocks.emitDownloadDelta({
        download: {
          downloadId: 'dl-1',
          envId: 'env-0001',
          filename: 'report.csv',
          url: 'https://example.com/report.csv',
          savePath: '/tmp/report.csv',
          state: 'progressing',
          receivedBytes: 1024,
          totalBytes: 4096,
          startedAt: '2026-12-25T08:00:00.000Z',
        },
        revision: 1,
      });
    });
    await waitFor(() => {
      expect(document.querySelector('[data-slot="downloads-active-dot"]')).not.toBeNull();
      expect(screen.getByText('report.csv')).toBeTruthy();
      expect(screen.getByText(/1 KB \/ 4 KB|1\.0 KB \/ 4\.0 KB|1024/)).toBeTruthy();
    });

    act(() => {
      mocks.emitDownloadDelta({
        download: {
          downloadId: 'dl-1',
          envId: 'env-0001',
          filename: 'report.csv',
          url: 'https://example.com/report.csv',
          savePath: '/tmp/report.csv',
          state: 'completed',
          receivedBytes: 4096,
          totalBytes: 4096,
          startedAt: '2026-12-25T08:00:00.000Z',
        },
        revision: 2,
      });
    });
    await waitFor(() => {
      expect(document.querySelector('[data-slot="downloads-active-dot"]')).toBeNull();
      expect(screen.getByText(/已完成/)).toBeTruthy();
    });
    expect(workspaceSnapshot).toHaveBeenCalledTimes(0);
    expect(list).toHaveBeenCalledTimes(0);

    // 模拟版本缺口（3 -> 10）单次自愈，重同步期间暂存 11->12 后与权威快照严格一致
    let resolveGapSnapshot: ((snap: WorkspaceSnapshot) => void) | undefined;
    workspaceSnapshot.mockImplementationOnce(
      () =>
        new Promise<WorkspaceSnapshot>((resolve) => {
          resolveGapSnapshot = resolve;
        }),
    );

    const authoritativeRev10Envs = envs.map((e) => (e.id === 'env-0010' ? { ...e, name: '缺口恢复-0010' } : e));
    const env11 = { ...envs[10]!, name: '缺口暂存-0011' };
    const env12 = { ...envs[11]!, name: '重同步途中-0012' };
    act(() => {
      mocks.emitWorkspaceDelta({
        streamId: stream.streamId,
        fromRevision: 10,
        toRevision: 11,
        upserts: [env11],
        removedEnvIds: [],
      });
      mocks.emitWorkspaceDelta({
        streamId: stream.streamId,
        fromRevision: 11,
        toRevision: 12,
        upserts: [env12],
        removedEnvIds: [],
      });
    });
    expect(workspaceSnapshot).toHaveBeenCalledTimes(1);

    const authoritativeRev10: WorkspaceSnapshot = {
      streamId: stream.streamId,
      revision: 10,
      environments: authoritativeRev10Envs,
      groups,
      selectedId,
      latestEventCursor: latestCursor,
    };
    const expectedFinalEnvs = authoritativeRev10Envs.map((e) => {
      if (e.id === 'env-0011') return env11;
      if (e.id === 'env-0012') return env12;
      return e;
    });

    await act(async () => {
      resolveGapSnapshot?.(authoritativeRev10);
      await Promise.resolve();
    });
    expect(workspaceSnapshot).toHaveBeenCalledTimes(1);
    expect(getWorkspaceClientSnapshot()).toStrictEqual({
      streamId: stream.streamId,
      revision: 12,
      environments: expectedFinalEnvs,
      groups,
      selectedId,
      latestEventCursor: latestCursor,
    });

    // 打开检查器「事件」页签时才按需触发 eventsPage
    await act(async () => {
      configureTelemetryTarget({
        envId: 'env-0002',
        running: true,
        space: 'person',
        inspectorOpen: true,
        inspectorTab: 'events',
      });
      await Promise.resolve();
    });
    expect(eventsPage).toHaveBeenCalledTimes(1);
    expect(getEnvironmentSnapshot().events).toHaveLength(1);

    stream.dispose();
    appView.unmount();
  });

  it('F15：后台启动首帧零抓图 IPC、WINDOW_HIDDEN 不污染缓存、六种不可见场景零抓图且恢复传 auto-poll', async () => {
    vi.useFakeTimers();

    const makeSurface = (overrides: Partial<WindowSurfaceState> = {}): WindowSurfaceState => ({
      visible: true,
      minimized: false,
      surfaceVisible: true,
      generation: 1,
      ...overrides,
    });

    let ioCallback: IntersectionObserverCallback | null = null;
    class ControllableIO {
      constructor(cb: IntersectionObserverCallback) {
        ioCallback = cb;
      }
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
      takeRecords(): IntersectionObserverEntry[] {
        return [];
      }
    }
    globalThis.IntersectionObserver = ControllableIO as unknown as typeof IntersectionObserver;

    const runA = makeEnv(1, 'running');
    const runB = makeEnv(2, 'running');
    const mocks = installMockEnvApi({
      windowSurfaceState: vi.fn(async () => makeSurface({ visible: false, surfaceVisible: false, generation: 1 })),
    });

    const view = render(
      <EnvironmentFleetWall
        environments={[runA, runB]}
        onOpenEnvironment={vi.fn()}
        onStart={vi.fn()}
        onHibernate={vi.fn()}
        onTakeover={vi.fn()}
        onRelease={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    // 场景 ①：WARREN_BACKGROUND / --background 初始 surfaceVisible: false，从第 0ms 起严格 0 次 IPC
    expect(mocks.captureThumbnails).toHaveBeenCalledTimes(0);
    await act(async () => {
      vi.advanceTimersByTime(24_000);
      await Promise.resolve();
    });
    expect(mocks.captureThumbnails).toHaveBeenCalledTimes(0);

    // 恢复可见：仅对视口交集内发 1 轮补抓（mode: 'auto-poll'），并写入有效缩略图
    mocks.captureThumbnails.mockResolvedValueOnce([
      { envId: 'env-0001', space: 'person', dataUrl: 'data:image/png;base64,GOOD', capturedAt: 100 },
      { envId: 'env-0002', space: 'person', dataUrl: 'data:image/png;base64,GOOD2', capturedAt: 100 },
    ]);
    await act(async () => {
      mocks.emitWindowSurfaceState(makeSurface({ visible: true, surfaceVisible: true, generation: 2 }));
      await Promise.resolve();
    });
    expect(mocks.captureThumbnails).toHaveBeenCalledTimes(1);
    expect(mocks.captureThumbnails).toHaveBeenCalledWith(['env-0001', 'env-0002'], { mode: 'auto-poll' });
    expect(document.querySelector<HTMLImageElement>('[data-env-id="env-0001"] img')?.src).toContain('GOOD');

    // skippedReason: 'WINDOW_HIDDEN' / 'SUPERSEDED' / 'BACKOFF' 绝不污染既有缩略图、绝不打 stale 或写入 error
    mocks.captureThumbnails.mockResolvedValueOnce([
      {
        envId: 'env-0001',
        space: 'person',
        capturedAt: 200,
        error: 'WINDOW_HIDDEN',
        skippedReason: 'WINDOW_HIDDEN',
      },
      {
        envId: 'env-0002',
        space: 'person',
        capturedAt: 200,
        error: 'SUPERSEDED',
        skippedReason: 'SUPERSEDED',
      },
    ]);
    await act(async () => {
      vi.advanceTimersByTime(8_000);
      await Promise.resolve();
    });
    expect(document.querySelector<HTMLImageElement>('[data-env-id="env-0001"] img')?.src).toContain('GOOD');
    expect(document.querySelector('[data-env-id="env-0001"] [data-slot="fleet-card-stale"]')).toBeNull();
    expect(document.querySelector<HTMLImageElement>('[data-env-id="env-0002"] img')?.src).toContain('GOOD2');
    expect(document.querySelector('[data-env-id="env-0002"] [data-slot="fleet-card-stale"]')).toBeNull();
    expect(document.querySelector('[data-env-id="env-0001"]')?.textContent).not.toContain('WINDOW_HIDDEN');

    // 场景 ②：minimized: true
    mocks.captureThumbnails.mockClear();
    await act(async () => {
      mocks.emitWindowSurfaceState(
        makeSurface({ visible: true, minimized: true, surfaceVisible: false, generation: 3 }),
      );
      await Promise.resolve();
    });
    await act(async () => {
      vi.advanceTimersByTime(24_000);
      await Promise.resolve();
    });
    expect(mocks.captureThumbnails).toHaveBeenCalledTimes(0);

    // 恢复可见
    await act(async () => {
      mocks.emitWindowSurfaceState(
        makeSurface({ visible: true, minimized: false, surfaceVisible: true, generation: 4 }),
      );
      await Promise.resolve();
    });
    expect(mocks.captureThumbnails).toHaveBeenCalledTimes(1);
    expect(mocks.captureThumbnails).toHaveBeenCalledWith(['env-0001', 'env-0002'], { mode: 'auto-poll' });

    // 场景 ③：document.visibilityState === 'hidden'
    mocks.captureThumbnails.mockClear();
    Object.defineProperty(document, 'hidden', { value: true, configurable: true });
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      vi.advanceTimersByTime(24_000);
      await Promise.resolve();
    });
    expect(mocks.captureThumbnails).toHaveBeenCalledTimes(0);
    Object.defineProperty(document, 'hidden', { value: false, configurable: true });
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
    });
    expect(mocks.captureThumbnails).toHaveBeenCalledTimes(1);
    expect(mocks.captureThumbnails).toHaveBeenCalledWith(['env-0001', 'env-0002'], { mode: 'auto-poll' });

    // 场景 ④：巡检筛选 0 结果 -> 零抓图，切回 all 恢复 auto-poll 补抓
    mocks.captureThumbnails.mockClear();
    fireEvent.click(document.querySelector('[data-slot="fleet-filter-attention"]')!);
    await act(async () => {
      vi.advanceTimersByTime(24_000);
      await Promise.resolve();
    });
    expect(mocks.captureThumbnails).toHaveBeenCalledTimes(0);
    fireEvent.click(document.querySelector('[data-slot="fleet-filter-all"]')!);
    await act(async () => {
      await Promise.resolve();
    });
    expect(mocks.captureThumbnails).toHaveBeenCalledTimes(1);
    expect(mocks.captureThumbnails).toHaveBeenCalledWith(['env-0001', 'env-0002'], { mode: 'auto-poll' });

    // 场景 ⑤：IntersectionObserver 报告卡片全部滚出视口外 -> 零抓图，仅 env-0001 回到视口传 auto-poll
    mocks.captureThumbnails.mockClear();
    const cardA = document.querySelector<HTMLElement>('[data-env-id="env-0001"]')!;
    const cardB = document.querySelector<HTMLElement>('[data-env-id="env-0002"]')!;
    act(() => {
      ioCallback?.(
        [
          { target: cardA, isIntersecting: false } as unknown as IntersectionObserverEntry,
          { target: cardB, isIntersecting: false } as unknown as IntersectionObserverEntry,
        ],
        {} as IntersectionObserver,
      );
    });
    await act(async () => {
      vi.advanceTimersByTime(24_000);
      await Promise.resolve();
    });
    expect(mocks.captureThumbnails).toHaveBeenCalledTimes(0);

    await act(async () => {
      ioCallback?.(
        [{ target: cardA, isIntersecting: true } as unknown as IntersectionObserverEntry],
        {} as IntersectionObserver,
      );
      await Promise.resolve();
    });
    expect(mocks.captureThumbnails).toHaveBeenCalledTimes(1);
    expect(mocks.captureThumbnails).toHaveBeenCalledWith(['env-0001'], { mode: 'auto-poll' });

    // 场景 ⑥：关闭巡检墙切到其他页（卸载）
    mocks.captureThumbnails.mockClear();
    view.unmount();
    await act(async () => {
      vi.advanceTimersByTime(24_000);
      await Promise.resolve();
    });
    expect(mocks.captureThumbnails).toHaveBeenCalledTimes(0);
  });

  it('F20：检查器展示截断横幅、熔断告警+重试、clearEnvTelemetry 失败/未清零禁弹假成功 Toast、内联确认不调 remove', async () => {
    const toastSuccessSpy = vi.spyOn(toast, 'success');
    const toastErrorSpy = vi.spyOn(toast, 'error');
    const env = makeEnv(1, 'running');
    const clearEnvTelemetry = vi
      .fn()
      .mockRejectedValueOnce(new Error('SQLITE_READONLY'))
      .mockResolvedValueOnce(
        makeStats(env.id, { rowCount: 12, totalBytes: 4096 }, { circuitOpen: true, droppedWrites: 5, retryable: true }),
      )
      .mockResolvedValueOnce(makeStats(env.id, { rowCount: 0, totalBytes: 0, truncatedCount: 0 }));
    const retryTelemetryWrites = vi.fn(async (): Promise<TelemetryHealthState> => ({
      droppedWrites: 0,
      pruneFailures: 0,
      circuitOpen: false,
      retryable: false,
    }));
    const remove = vi.fn(async () => {});
    const consoleEntries: ConsoleEntry[] = [
      { id: 301, level: 'log', message: 'hello budget', line: 1, source: 'app.js', at: '2026-12-25T08:00:00.000Z' },
    ];
    const consolePage = vi.fn(async (id: string) => ({
      entries: consoleEntries,
      historyTruncated: true,
      stats: makeStats(id, { truncatedCount: 42 }, { circuitOpen: true, droppedWrites: 5, retryable: true }),
    }));

    installMockEnvApi({
      consolePage,
      clearEnvTelemetry,
      retryTelemetryWrites,
      remove,
    });

    await act(async () => {
      configureTelemetryTarget({
        envId: env.id,
        running: true,
        space: 'person',
        inspectorOpen: true,
        inspectorTab: 'console',
      });
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(getTelemetrySnapshot().consoleHistoryTruncated).toBe(true);
      expect(getTelemetrySnapshot().telemetryHealth?.circuitOpen).toBe(true);
      expect(getTelemetrySnapshot().logs).toHaveLength(1);
    });

    // ① 抛错时绝不清空本地日志、绝不弹假成功 Toast
    expect(await telemetryActions.clearEnvTelemetry(env.id)).toBe(false);
    expect(getTelemetrySnapshot().logs).toHaveLength(1);
    expect(toastSuccessSpy).not.toHaveBeenCalled();
    expect(toastErrorSpy).toHaveBeenCalledTimes(1);

    // ② 返回 rowCount > 0（如库未能清零）时同样绝不清空本地日志、绝不弹假成功 Toast
    expect(await telemetryActions.clearEnvTelemetry(env.id)).toBe(false);
    expect(getTelemetrySnapshot().logs).toHaveLength(1);
    expect(toastSuccessSpy).not.toHaveBeenCalled();
    expect(toastErrorSpy).toHaveBeenCalledTimes(2);

    render(
      <TooltipProvider>
        <EnvironmentInspector
          current={env}
          events={[]}
          snapshotLoading={false}
          consoleEntries={consoleEntries}
          networkEntries={[]}
          netRules={[]}
          netHits={[]}
          onNetRuleToggle={vi.fn()}
          activeTab="console"
          onTabChange={vi.fn()}
          onRefreshSnapshot={vi.fn()}
        />
        <DiagnosticsPanel active />
      </TooltipProvider>,
    );

    const truncatedBanner = document.querySelector('[data-slot="inspector-telemetry-truncated"]')!;
    expect(truncatedBanner).not.toBeNull();
    expect(truncatedBanner.textContent).toContain('6,000 条 / 16 MiB / 7 天');

    const healthAlert = document.querySelector('[data-slot="inspector-telemetry-health-alert"]')!;
    expect(healthAlert).not.toBeNull();
    expect(healthAlert.textContent).toContain('5');
    fireEvent.click(document.querySelector('[data-slot="inspector-retry-telemetry-writes"]')!);
    await waitFor(() => {
      expect(retryTelemetryWrites).toHaveBeenCalledTimes(1);
    });

    // ③ 真实清零（rowCount === 0）：清空本地日志并弹成功 Toast，绝不误删环境 remove(envId)
    fireEvent.click(document.querySelector('[data-slot="inspector-clear-telemetry"]')!);
    const confirmBar = document.querySelector('[data-slot="inspector-clear-telemetry-confirm-bar"]')!;
    expect(confirmBar.textContent).toContain('保留环境配置、标签与登录态');
    fireEvent.click(document.querySelector('[data-slot="inspector-clear-telemetry-confirm"]')!);
    await waitFor(() => {
      expect(clearEnvTelemetry).toHaveBeenCalledTimes(3);
      expect(clearEnvTelemetry).toHaveBeenLastCalledWith(env.id);
      expect(getTelemetrySnapshot().logs).toHaveLength(0);
      expect(toastSuccessSpy).toHaveBeenCalledWith('已清空此环境诊断日志', expect.anything());
    });
    expect(remove).not.toHaveBeenCalled();

    // 诊断页展示单环境总预算规则说明
    const budgetCard = document.querySelector('[data-slot="diagnostics-telemetry-budget"]')!;
    expect(budgetCard).not.toBeNull();
    expect(budgetCard.textContent).toContain('6,000 条 / 16 MiB / 7 天');
    expect(budgetCard.textContent).toContain('停止或休眠');
  });
});
