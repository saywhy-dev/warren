import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { toast } from 'sonner';
import { describe, expect, it, vi } from 'vitest';
import { App } from '@/app/App';
import { MemoryQuickView } from '@/app/popover-root';
import { TooltipProvider } from '@/components/ui/tooltip';
import { SidebarProvider } from '@/components/ui/sidebar';
import { EnvironmentFleetWall } from '@/features/environments/environment-fleet-wall';
import { EnvironmentSidebar } from '@/features/environments/environment-sidebar';
import { StageEmptyPlaceholder } from '@/features/environments/stage-overlays';
import { ApprovalPanel } from '@/features/settings/approval-panel';
import { GeneralPanel } from '@/features/settings/general-panel';
import { MemoryPanel } from '@/features/settings/memory-panel';
import { MemoryPolicyForm } from '@/features/settings/memory-policy-form';
import { formatUiError, HONEST_HIBERNATE_SUMMARY } from '@/lib/labels';
import { refreshEnvironments } from '@/state/environment-store';
import { refreshPluginsAndSettings } from '@/state/plugin-store';
import { installMockEnvApi } from './setup';
import type { AppSettings, Environment, MemorySnapshot, SettingsEnvOverride } from '@shared/types';

function makeEnv(id: string, overrides: Partial<Environment> = {}): Environment {
  return {
    id,
    name: `环境 ${id}`,
    status: 'running',
    storagePath: `/tmp/${id}`,
    createdBy: 'human',
    headed: true,
    owner: 'none',
    order: 0,
    activeSpaceId: 'person',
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
            title: '表单页',
            url: 'https://form.test/draft',
            loading: false,
            audible: false,
            muted: false,
            createdAt: '2026-12-25T00:00:00.000Z',
          },
        ],
      },
      {
        id: 'agent',
        label: 'Agent 空间',
        owner: 'none',
        tabs: [],
      },
    ],
    createdAt: '2026-12-25T00:00:00.000Z',
    updatedAt: '2026-12-25T00:00:00.000Z',
    ...overrides,
  };
}

describe('W2 F04 UI：环境变量覆盖锁定真实生效值与非法覆盖告警', () => {
  it('有效覆盖 WARREN_MAX_RUNNING=2（存储 8）与 WARREN_IDLE_MS=45000（存储 10）时锁定控件并展示真实生效值与来源', async () => {
    const overrides: SettingsEnvOverride[] = [
      {
        setting: 'maxRunning',
        envVar: 'WARREN_MAX_RUNNING',
        rawValue: '2',
        effectiveValue: 2,
      },
      {
        setting: 'idleHibernateMinutes',
        envVar: 'WARREN_IDLE_MS',
        rawValue: '45000',
        effectiveValue: 1,
        effectiveMs: 45_000,
      },
    ];
    const storedSettings: AppSettings = {
      controlPolicy: 'ask',
      pluginPolicy: 'ask',
      maxRunning: 8,
      idleHibernateMinutes: 10,
      memorySoftLimitMb: 6144,
      tabSleepMinutes: 20,
      lazyRestoreTabs: true,
      throttleBackgroundTabs: true,
      lruEvictAction: 'hibernate',
      pinnedEnvIds: [],
    };
    const onSave = vi.fn(async () => {});

    const { unmount } = render(<MemoryPolicyForm settings={storedSettings} envOverrides={overrides} onSave={onSave} />);

    const toggle = document.querySelector<HTMLButtonElement>('[data-slot="memory-advanced-toggle"]')!;
    expect(toggle.textContent).toContain('45 秒（45000 ms）');
    fireEvent.click(toggle);

    const maxTrigger = document.querySelector<HTMLButtonElement>('[data-slot="memory-max-running"]')!;
    const idleTrigger = document.querySelector<HTMLButtonElement>('[data-slot="memory-idle-hibernate"]')!;
    expect(maxTrigger.disabled).toBe(true);
    expect(idleTrigger.disabled).toBe(true);
    expect(maxTrigger.textContent).toContain('最多 2 个环境');
    expect(idleTrigger.textContent).toContain('45 秒（45000 ms）');

    const maxLockNote = document.querySelector('[data-slot="env-override-lock-maxRunning"]')!.textContent!;
    expect(maxLockNote).toContain('WARREN_MAX_RUNNING=2');
    expect(maxLockNote).toContain('8 个环境');

    const idleLockNote = document.querySelector('[data-slot="env-override-lock-idleHibernateMinutes"]')!.textContent!;
    expect(idleLockNote).toContain('WARREN_IDLE_MS=45000');
    expect(idleLockNote).toContain('45 秒（45000 ms）');
    expect(idleLockNote).toContain('10 分钟');

    installMockEnvApi({
      settings: vi.fn(async () => storedSettings),
      settingsEnvOverrides: vi.fn(async () => overrides),
    });
    unmount();
    await refreshPluginsAndSettings(false);
    render(<GeneralPanel />);

    await waitFor(() => {
      const box = document.querySelector('[data-slot="settings-env-overrides"]')?.textContent ?? '';
      expect(box).toContain('WARREN_MAX_RUNNING=2');
      expect(box).toContain('2 个环境');
      expect(box).toContain('8 个环境');
      expect(box).toContain('WARREN_IDLE_MS=45000');
      expect(box).toContain('45 秒（45000 ms）');
      expect(box).toContain('10 分钟');
    });
  });

  it('非法覆盖（isInvalid: true）不锁定用户存储值控件，展示 invalidReason 告警，且允许保存该字段', async () => {
    const invalidOverrides: SettingsEnvOverride[] = [
      {
        setting: 'maxRunning',
        envVar: 'WARREN_MAX_RUNNING',
        rawValue: 'abc',
        effectiveValue: 8,
        isInvalid: true,
        invalidReason: '须为非负整数',
      },
      {
        setting: 'idleHibernateMinutes',
        envVar: 'WARREN_IDLE_MS',
        rawValue: '-5',
        effectiveValue: 10,
        isInvalid: true,
        invalidReason: '不能为负数',
      },
      {
        setting: 'leaseTtlMs',
        envVar: 'WARREN_LEASE_TTL_MS',
        rawValue: '100',
        effectiveValue: 60_000,
        isInvalid: true,
        invalidReason: '必须在 30000–600000 ms 之间',
      },
    ];
    const storedSettings: AppSettings = {
      controlPolicy: 'ask',
      pluginPolicy: 'ask',
      maxRunning: 8,
      idleHibernateMinutes: 10,
      memorySoftLimitMb: 6144,
      tabSleepMinutes: 20,
      lazyRestoreTabs: true,
      throttleBackgroundTabs: true,
      lruEvictAction: 'hibernate',
      leaseTtlMs: 60_000,
      pinnedEnvIds: [],
    };
    const setSettings = vi.fn(async (patch: Partial<AppSettings>) => ({ ...storedSettings, ...patch }));
    installMockEnvApi({
      settings: vi.fn(async () => storedSettings),
      setSettings,
      settingsEnvOverrides: vi.fn(async () => invalidOverrides),
    });
    await refreshPluginsAndSettings(false);

    const { unmount } = render(
      <TooltipProvider>
        <MemoryPanel />
      </TooltipProvider>,
    );

    await waitFor(() => {
      expect(document.querySelector('[data-slot="memory-advanced-toggle"]')).not.toBeNull();
    });
    fireEvent.click(document.querySelector<HTMLButtonElement>('[data-slot="memory-advanced-toggle"]')!);

    await waitFor(() => {
      expect(document.querySelector('[data-slot="env-override-invalid-maxRunning"]')).not.toBeNull();
    });

    const maxTrigger = document.querySelector<HTMLButtonElement>('[data-slot="memory-max-running"]')!;
    const idleTrigger = document.querySelector<HTMLButtonElement>('[data-slot="memory-idle-hibernate"]')!;
    expect(maxTrigger.disabled).toBe(false);
    expect(idleTrigger.disabled).toBe(false);
    expect(maxTrigger.textContent).toContain('最多 8 个环境');
    expect(idleTrigger.textContent).toContain('10 分钟');

    expect(document.querySelector('[data-slot="env-override-invalid-maxRunning"]')?.textContent).toContain(
      '须为非负整数',
    );
    expect(document.querySelector('[data-slot="env-override-invalid-idleHibernateMinutes"]')?.textContent).toContain(
      '不能为负数',
    );

    // 非法覆盖不得被 MemoryPanel 当作锁死项剥离：切预设时 maxRunning / idleHibernateMinutes 应随 patch 下发
    fireEvent.click(document.querySelector('[data-slot="memory-preset"][data-preset="eco"]')!);
    await waitFor(() => {
      expect(setSettings).toHaveBeenCalledWith(
        expect.objectContaining({
          maxRunning: 4,
          idleHibernateMinutes: 5,
        }),
      );
    });

    unmount();
    render(<ApprovalPanel environments={[]} />);
    await waitFor(() => {
      expect(document.querySelector('[data-slot="env-override-invalid-leaseTtlMs"]')?.textContent).toContain(
        '必须在 30000–600000 ms 之间',
      );
    });
    const leaseTrigger = document.querySelector<HTMLButtonElement>('[data-slot="approval-lease-ttl"]')!;
    expect(leaseTrigger).not.toBeNull();
    expect(leaseTrigger.disabled).toBe(false);
    expect(leaseTrigger.getAttribute('aria-disabled')).not.toBe('true');
    fireEvent.click(leaseTrigger);
    const threeMinutesOption = await waitFor(() => screen.getByRole('option', { name: '3 分钟' }));
    fireEvent.pointerMove(threeMinutesOption);
    fireEvent.pointerDown(threeMinutesOption);
    fireEvent.mouseDown(threeMinutesOption);
    fireEvent.pointerUp(threeMinutesOption);
    fireEvent.mouseUp(threeMinutesOption);
    fireEvent.click(threeMinutesOption);
    await waitFor(() => {
      expect(setSettings).toHaveBeenCalledWith({ leaseTtlMs: 180_000 });
    });
  });
});

describe('W2 F06 UI：诚实休眠文案、错误码翻译、卡片/菜单/舞台直固与脏页三选一确认', () => {
  it('舞台休眠遮罩、内存设置页与巡检卡片均呈现诚实重载边界文案，并翻译 CAPACITY_BLOCKED / ENV_HAS_UNSAVED_EDITS', async () => {
    const dormantEnv = makeEnv('sleep-1', { status: 'dormant' });
    render(
      <div>
        <StageEmptyPlaceholder
          current={dormantEnv}
          running={false}
          locked={false}
          activeSpaceId="person"
          onStart={vi.fn()}
          onTabCreate={vi.fn()}
          onTogglePin={vi.fn()}
        />
        <MemoryPolicyForm settings={{ controlPolicy: 'ask', pluginPolicy: 'ask' }} onSave={vi.fn(async () => {})} />
        <EnvironmentFleetWall
          environments={[dormantEnv]}
          onOpenEnvironment={vi.fn()}
          onStart={vi.fn()}
          onHibernate={vi.fn()}
          onTakeover={vi.fn()}
          onRelease={vi.fn()}
          onClose={vi.fn()}
        />
      </div>,
    );

    // 先展开高级折叠区，确保折叠态内的休眠与阈值文案同样被覆盖校验
    const advancedToggle = document.querySelector<HTMLButtonElement>('[data-slot="memory-advanced-toggle"]')!;
    fireEvent.click(advancedToggle);
    await waitFor(() => {
      expect(advancedToggle.getAttribute('aria-expanded')).toBe('true');
      expect(document.querySelector('[data-slot="memory-idle-hibernate"]')).not.toBeNull();
    });

    expect(screen.getAllByText(HONEST_HIBERNATE_SUMMARY).length).toBeGreaterThan(0);
    expect(document.body.textContent).not.toContain('秒级');
    expect(document.body.textContent).not.toContain('完整保留');
    expect(document.body.textContent).toContain('页面会重新加载');
    expect(document.body.textContent).toContain('可能丢失');
    expect(document.querySelector('[data-slot="stage-pin-button"]')).not.toBeNull();

    expect(formatUiError('CAPACITY_BLOCKED')).toContain('上限');
    expect(formatUiError('ENV_HAS_UNSAVED_EDITS')).toContain('未提交');
  });

  it('巡检卡片与侧栏右键菜单支持直达「固定 / 取消固定」并调用原子 env:setPinned', async () => {
    const setEnvPinned = vi.fn(async (id: string, pinned: boolean) => ({ ...makeEnv(id), isPinned: pinned }));
    const popupMenu = vi.fn(async () => 'toggle-pin');
    installMockEnvApi({
      setEnvPinned,
      popupMenu,
    });
    await refreshPluginsAndSettings(false);

    const env = makeEnv('pin-env');
    const { rerender, unmount } = render(
      <EnvironmentFleetWall
        environments={[env]}
        onOpenEnvironment={vi.fn()}
        onStart={vi.fn()}
        onHibernate={vi.fn()}
        onTakeover={vi.fn()}
        onRelease={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const pinBtn = document.querySelector<HTMLButtonElement>('[data-slot="fleet-pin-button"]')!;
    expect(pinBtn.textContent).toContain('固定');
    expect(document.querySelector('[data-slot="fleet-card-pinned"]')).toBeNull();

    fireEvent.click(pinBtn);
    await waitFor(() => {
      expect(setEnvPinned).toHaveBeenCalledWith('pin-env', true);
    });

    // 主进程推送 env.isPinned=true 后卡片立即展示「已固定」并可取消固定
    rerender(
      <EnvironmentFleetWall
        environments={[{ ...env, isPinned: true }]}
        onOpenEnvironment={vi.fn()}
        onStart={vi.fn()}
        onHibernate={vi.fn()}
        onTakeover={vi.fn()}
        onRelease={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(document.querySelector('[data-slot="fleet-card-pinned"]')?.textContent).toContain('已固定');

    // 取消固定
    fireEvent.click(document.querySelector<HTMLButtonElement>('[data-slot="fleet-pin-button"]')!);
    await waitFor(() => {
      expect(setEnvPinned).toHaveBeenLastCalledWith('pin-env', false);
    });

    // 回到未固定态后模拟 setEnvPinned 失败：不错误标记为已固定，并提示错误 toast
    rerender(
      <EnvironmentFleetWall
        environments={[{ ...env, isPinned: false }]}
        onOpenEnvironment={vi.fn()}
        onStart={vi.fn()}
        onHibernate={vi.fn()}
        onTakeover={vi.fn()}
        onRelease={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    const toastErrorSpy = vi.spyOn(toast, 'error');
    const toastSuccessSpy = vi.spyOn(toast, 'success');
    toastErrorSpy.mockClear();
    toastSuccessSpy.mockClear();
    setEnvPinned.mockRejectedValueOnce(new Error('SETTINGS_WRITE_FAILED'));
    fireEvent.click(document.querySelector<HTMLButtonElement>('[data-slot="fleet-pin-button"]')!);
    await waitFor(() => {
      expect(toastErrorSpy).toHaveBeenCalledWith(
        '固定环境失败',
        expect.objectContaining({ description: expect.stringContaining('SETTINGS_WRITE_FAILED') }),
      );
    });
    expect(toastSuccessSpy).not.toHaveBeenCalled();
    expect(document.querySelector('[data-slot="fleet-card-pinned"]')).toBeNull();
    toastErrorSpy.mockRestore();
    toastSuccessSpy.mockRestore();

    // 若后端返回 env.isPinned=true 显示已固定徽章
    rerender(
      <EnvironmentFleetWall
        environments={[{ ...env, isPinned: true }]}
        onOpenEnvironment={vi.fn()}
        onStart={vi.fn()}
        onHibernate={vi.fn()}
        onTakeover={vi.fn()}
        onRelease={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(document.querySelector('[data-slot="fleet-card-pinned"]')).not.toBeNull();

    // 卸载巡检墙后再渲染侧栏，避免依赖重复节点下标
    unmount();

    // 侧栏右键菜单提供「固定环境（免自动休眠）」
    const onTogglePin = vi.fn();
    render(
      <TooltipProvider>
        <SidebarProvider>
          <EnvironmentSidebar
            environments={[env]}
            groups={[]}
            onSelect={vi.fn()}
            onStart={vi.fn()}
            onStop={vi.fn()}
            onTogglePin={onTogglePin}
            onRemove={vi.fn()}
            onTakeover={vi.fn()}
            onRelease={vi.fn()}
            onRenameGroup={vi.fn()}
            onRemoveGroup={vi.fn()}
            onToggleGroup={vi.fn()}
            onMoveToGroup={vi.fn()}
          />
        </SidebarProvider>
      </TooltipProvider>,
    );
    fireEvent.contextMenu(screen.getByText('环境 pin-env'));
    await waitFor(() => {
      const items = (popupMenu.mock.calls[0] as unknown[] | undefined)?.[0] as Array<{ id?: string; label?: string }>;
      expect(items.some((item) => item.id === 'toggle-pin' && item.label?.includes('固定'))).toBe(true);
      expect(onTogglePin).toHaveBeenCalledWith('pin-env', true, '环境 pin-env');
    });
  });

  it('巡检卡片对脏页触发手动休眠弹出三选一确认：暂不休眠 / 设为固定 / 仍要休眠（discardUnsaved）', async () => {
    const onHibernate = vi.fn();
    const setEnvPinned = vi.fn(async (id: string, pinned: boolean) => ({ ...makeEnv(id), isPinned: pinned }));
    installMockEnvApi({
      settings: vi.fn(async () => ({
        controlPolicy: 'ask' as const,
        pluginPolicy: 'ask' as const,
        pinnedEnvIds: [],
      })),
      setEnvPinned,
    });
    await refreshPluginsAndSettings(false);

    const dirtyEnv = makeEnv('dirty-1', {
      editDirtiness: 'edited',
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
              title: '草稿 1',
              url: 'https://form.test/1',
              loading: false,
              audible: false,
              muted: false,
              editDirtiness: 'edited',
              createdAt: '2026-12-25T00:00:00.000Z',
            },
            {
              id: 'p2',
              space: 'person',
              title: '草稿 2',
              url: 'https://form.test/2',
              loading: false,
              audible: false,
              muted: false,
              editDirtiness: 'edited',
              createdAt: '2026-12-25T00:00:00.000Z',
            },
          ],
        },
        { id: 'agent', label: 'Agent 空间', owner: 'none', tabs: [] },
      ],
    });

    render(
      <EnvironmentFleetWall
        environments={[dirtyEnv]}
        onOpenEnvironment={vi.fn()}
        onStart={vi.fn()}
        onHibernate={onHibernate}
        onTakeover={vi.fn()}
        onRelease={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const hibernateBtn = document.querySelector<HTMLButtonElement>('[data-slot="fleet-hibernate-button"]')!;

    // 1. 弹出确认 → 点「暂不休眠」：零 hibernate / discardUnsaved 调用
    fireEvent.click(hibernateBtn);
    await waitFor(() => {
      const dialog = document.querySelector('[data-slot="dirty-hibernate-dialog"]');
      expect(dialog?.textContent).toContain('2 个标签');
      expect(dialog?.textContent).toContain('可能丢失草稿');
    });
    fireEvent.click(document.querySelector('[data-slot="dirty-hibernate-cancel"]')!);
    await waitFor(() => {
      expect(document.querySelector('[data-slot="dirty-hibernate-dialog"]')).toBeNull();
    });
    expect(onHibernate).not.toHaveBeenCalled();

    // 2. 再次弹出 → 点「设为固定（免自动休眠）」：调原子 setEnvPinned 且不休眠
    fireEvent.click(hibernateBtn);
    await waitFor(() => {
      expect(document.querySelector('[data-slot="dirty-hibernate-pin"]')).not.toBeNull();
    });
    fireEvent.click(document.querySelector('[data-slot="dirty-hibernate-pin"]')!);
    await waitFor(() => {
      expect(setEnvPinned).toHaveBeenCalledWith('dirty-1', true);
      expect(document.querySelector('[data-slot="dirty-hibernate-dialog"]')).toBeNull();
    });
    expect(onHibernate).not.toHaveBeenCalled();

    // 3. 再次弹出 → 点「仍要休眠（放弃未保存内容）」：精确携带 { discardUnsaved: true }
    fireEvent.click(hibernateBtn);
    await waitFor(() => {
      expect(document.querySelector('[data-slot="dirty-hibernate-confirm"]')).not.toBeNull();
    });
    fireEvent.click(document.querySelector('[data-slot="dirty-hibernate-confirm"]')!);
    await waitFor(() => {
      expect(onHibernate).toHaveBeenCalledTimes(1);
      expect(onHibernate).toHaveBeenCalledWith('dirty-1', { discardUnsaved: true });
    });
  });

  it('App 中本地为 clean 但主进程 hibernate 返回 blockedReason: unsaved-edits 时同样弹出确认并精确透传 discardUnsaved', async () => {
    const cleanEnv = makeEnv('stale-clean', { editDirtiness: 'clean' });
    const hibernate = vi.fn(async (_id: string, options?: { discardUnsaved?: boolean }) => {
      if (options?.discardUnsaved) return { ok: true };
      return { ok: false, blockedReason: 'unsaved-edits', dirtyTabCount: 3 };
    });
    installMockEnvApi({
      list: vi.fn(async () => [cleanEnv]),
      selected: vi.fn(async () => cleanEnv.id),
      hibernate,
      settings: vi.fn(async () => ({
        controlPolicy: 'ask' as const,
        pluginPolicy: 'ask' as const,
        pinnedEnvIds: [],
      })),
    });
    await refreshPluginsAndSettings(false);
    await refreshEnvironments();

    render(<App />);
    await waitFor(() => {
      expect(document.querySelector('[data-slot="fleet-wall-trigger"]')).not.toBeNull();
    });

    fireEvent.click(document.querySelector('[data-slot="fleet-wall-trigger"]')!);
    await waitFor(() => {
      expect(document.querySelector('[data-slot="fleet-hibernate-button"]')).not.toBeNull();
    });

    await act(async () => {
      fireEvent.click(document.querySelector('[data-slot="fleet-hibernate-button"]')!);
    });
    await waitFor(() => {
      const dialog = document.querySelector('[data-slot="dirty-hibernate-dialog"]');
      expect(dialog?.textContent).toContain('3 个标签');
    });
    expect(hibernate).toHaveBeenCalledTimes(1);
    expect(hibernate).toHaveBeenCalledWith('stale-clean');

    fireEvent.click(document.querySelector('[data-slot="dirty-hibernate-confirm"]')!);
    await waitFor(() => {
      expect(hibernate).toHaveBeenCalledTimes(2);
      expect(hibernate).toHaveBeenLastCalledWith('stale-clean', { discardUnsaved: true });
    });
  });

  it('editDirtiness 为 unknown 的环境在巡检卡片点休眠同样拦截并弹出知情确认', async () => {
    const onHibernate = vi.fn();
    const unknownEnv = makeEnv('unknown-1', { editDirtiness: 'unknown' });
    render(
      <EnvironmentFleetWall
        environments={[unknownEnv]}
        onOpenEnvironment={vi.fn()}
        onStart={vi.fn()}
        onHibernate={onHibernate}
        onTakeover={vi.fn()}
        onRelease={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    fireEvent.click(document.querySelector('[data-slot="fleet-hibernate-button"]')!);
    await waitFor(() => {
      const dialog = document.querySelector('[data-slot="dirty-hibernate-dialog"]');
      expect(dialog?.textContent).toContain('可能未提交的页面编辑');
      expect(dialog?.textContent).toContain('无法确认状态');
    });
    expect(onHibernate).not.toHaveBeenCalled();

    fireEvent.click(document.querySelector('[data-slot="dirty-hibernate-cancel"]')!);
    await waitFor(() => {
      expect(document.querySelector('[data-slot="dirty-hibernate-dialog"]')).toBeNull();
    });
    expect(onHibernate).not.toHaveBeenCalled();
  });

  it('弹窗打开期间页面产生新编辑（tok-1 失配返回 tok-2）时弹窗保持打开并提示二次确认，再次确认携带 tok-2 成功休眠', async () => {
    const toastSuccessSpy = vi.spyOn(toast, 'success');
    toastSuccessSpy.mockClear();
    const dirtyEnv = makeEnv('reedit-env', { editDirtiness: 'edited' });
    const hibernate = vi.fn(async (_id: string, options?: { discardUnsaved?: boolean; confirmToken?: string }) => {
      if (!options?.discardUnsaved) {
        return { ok: false, blockedReason: 'unsaved-edits', dirtyTabCount: 2, confirmToken: 'tok-1' };
      }
      if (options.confirmToken === 'tok-1') {
        return { ok: false, blockedReason: 'unsaved-edits', dirtyTabCount: 4, confirmToken: 'tok-2' };
      }
      if (options.confirmToken === 'tok-2') {
        return { ok: true };
      }
      return { ok: false, blockedReason: 'unsaved-edits', dirtyTabCount: 4, confirmToken: 'tok-2' };
    });

    installMockEnvApi({
      list: vi.fn(async () => [dirtyEnv]),
      selected: vi.fn(async () => dirtyEnv.id),
      hibernate,
      settings: vi.fn(async () => ({
        controlPolicy: 'ask' as const,
        pluginPolicy: 'ask' as const,
        pinnedEnvIds: [],
      })),
    });
    await refreshPluginsAndSettings(false);
    await refreshEnvironments();

    render(<App />);
    await waitFor(() => {
      expect(document.querySelector('[data-slot="fleet-wall-trigger"]')).not.toBeNull();
    });
    fireEvent.click(document.querySelector('[data-slot="fleet-wall-trigger"]')!);
    await waitFor(() => {
      expect(document.querySelector('[data-slot="fleet-hibernate-button"]')).not.toBeNull();
    });

    // 1. 即使本地已知 edited，App 中也先预检后端拿 tok-1 再弹窗
    await act(async () => {
      fireEvent.click(document.querySelector('[data-slot="fleet-hibernate-button"]')!);
    });
    await waitFor(() => {
      const dialog = document.querySelector('[data-slot="dirty-hibernate-dialog"]');
      expect(dialog?.textContent).toContain('2 个标签');
      expect(document.querySelector('[data-slot="dirty-hibernate-reconfirm"]')).toBeNull();
    });
    expect(hibernate).toHaveBeenCalledTimes(1);
    expect(hibernate).toHaveBeenNthCalledWith(1, 'reedit-env');

    // 2. 首次确认发送 tok-1，模拟期间产生新编辑导致后端返回 tok-2：弹窗不得关闭
    await act(async () => {
      fireEvent.click(document.querySelector('[data-slot="dirty-hibernate-confirm"]')!);
    });
    await waitFor(() => {
      const reconfirm = document.querySelector('[data-slot="dirty-hibernate-reconfirm"]');
      expect(reconfirm?.textContent).toContain('确认期间页面产生了新的未保存编辑');
      expect(reconfirm?.textContent).toContain('4 个标签');
    });
    expect(document.querySelector('[data-slot="dirty-hibernate-dialog"]')).not.toBeNull();
    expect(hibernate).toHaveBeenCalledTimes(2);
    expect(hibernate).toHaveBeenNthCalledWith(2, 'reedit-env', { discardUnsaved: true, confirmToken: 'tok-1' });
    expect(toastSuccessSpy).not.toHaveBeenCalled();

    // 3. 再次确认发送最新 tok-2，成功后关闭弹窗并提示已休眠
    await act(async () => {
      fireEvent.click(document.querySelector('[data-slot="dirty-hibernate-confirm"]')!);
    });
    await waitFor(() => {
      expect(document.querySelector('[data-slot="dirty-hibernate-dialog"]')).toBeNull();
      expect(toastSuccessSpy).toHaveBeenCalledWith(expect.stringContaining('已休眠'));
    });
    expect(hibernate).toHaveBeenCalledTimes(3);
    expect(hibernate).toHaveBeenNthCalledWith(3, 'reedit-env', { discardUnsaved: true, confirmToken: 'tok-2' });
    toastSuccessSpy.mockRestore();
  });

  it('内存快捷浮窗休眠遇到脏页时展示紧凑二次确认并透传 confirmToken，期间再编辑保留确认并刷新令牌', async () => {
    const makeMemorySnapshot = (): MemorySnapshot => ({
      capturedAt: '2026-12-25T00:00:00.000Z',
      totalMemoryKb: 1024 * 1024,
      systemTotalKb: 16 * 1024 * 1024,
      systemFreeKb: 8 * 1024 * 1024,
      softLimitMb: 6144,
      pressure: 'normal',
      reclaimableMemoryKb: 512 * 1024,
      breakdown: {
        environmentsKb: 512 * 1024,
        pluginsKb: 128 * 1024,
        shellKb: 192 * 1024,
        systemKb: 192 * 1024,
      },
      counts: {
        totalEnvs: 1,
        runningEnvs: 1,
        dormantEnvs: 0,
        activeTabs: 2,
        sleepingTabs: 0,
        runningPlugins: 0,
        processCount: 4,
      },
      environments: [
        {
          id: 'quick-env',
          name: '草稿店铺',
          status: 'running',
          memoryKb: 512 * 1024,
          cpuPercent: 1.5,
          activeTabs: 2,
          sleepingTabs: 0,
          pids: [101, 102],
          idleSeconds: 12,
          pinned: false,
          reclaimable: true,
          tabs: [],
        },
      ],
      plugins: [],
      processes: [],
    });

    const hibernate = vi.fn(
      async (
        _id: string,
        options?: { discardUnsaved?: boolean; confirmToken?: string },
      ): Promise<{ ok: boolean; blockedReason?: string; dirtyTabCount?: number; confirmToken?: string }> => {
        if (!options?.discardUnsaved) {
          return { ok: false, blockedReason: 'unsaved-edits', dirtyTabCount: 2, confirmToken: 'q-tok-1' };
        }
        if (options.confirmToken === 'q-tok-1') {
          return { ok: false, blockedReason: 'unsaved-edits', dirtyTabCount: 3, confirmToken: 'q-tok-2' };
        }
        return { ok: true };
      },
    );
    const memorySnapshot = vi.fn(async () => makeMemorySnapshot());

    installMockEnvApi({
      memorySnapshot,
      hibernate,
    });

    render(
      <TooltipProvider>
        <MemoryQuickView />
      </TooltipProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText('草稿店铺')).toBeTruthy();
    });

    // 1. 首次点击休眠遇到脏页 -> 展示紧凑二次确认而非静默失败
    fireEvent.click(screen.getByRole('button', { name: '休眠' }));
    await waitFor(() => {
      const box = document.querySelector('[data-slot="memory-quick-dirty-confirm"]');
      expect(box?.textContent).toContain('有未保存编辑');
      expect(box?.textContent).toContain('2 个标签');
    });
    expect(hibernate).toHaveBeenNthCalledWith(1, 'quick-env');

    // 2. 点击取消：关闭确认，零 discardUnsaved 调用
    fireEvent.click(document.querySelector('[data-slot="memory-quick-dirty-cancel"]')!);
    await waitFor(() => {
      expect(document.querySelector('[data-slot="memory-quick-dirty-confirm"]')).toBeNull();
    });
    expect(hibernate).toHaveBeenCalledTimes(1);

    // 3. 再次点击休眠 -> 确认携带 q-tok-1 -> 失配返回 q-tok-2 保留确认并提示新编辑
    fireEvent.click(screen.getByRole('button', { name: '休眠' }));
    await waitFor(() => {
      expect(document.querySelector('[data-slot="memory-quick-dirty-confirm-btn"]')).not.toBeNull();
    });
    fireEvent.click(document.querySelector('[data-slot="memory-quick-dirty-confirm-btn"]')!);
    await waitFor(() => {
      const box = document.querySelector('[data-slot="memory-quick-dirty-confirm"]');
      expect(box?.textContent).toContain('确认期间页面产生了新的未保存编辑');
      expect(box?.textContent).toContain('3 个标签');
    });
    expect(hibernate).toHaveBeenNthCalledWith(3, 'quick-env', { discardUnsaved: true, confirmToken: 'q-tok-1' });

    // 4. 再次确认携带最新 q-tok-2 -> 休眠成功并显示反馈
    fireEvent.click(document.querySelector('[data-slot="memory-quick-dirty-confirm-btn"]')!);
    await waitFor(() => {
      expect(document.querySelector('[data-slot="memory-quick-dirty-confirm"]')).toBeNull();
      expect(document.querySelector('[data-slot="memory-quick-notice"]')?.textContent).toContain('已休眠');
    });
    expect(hibernate).toHaveBeenNthCalledWith(4, 'quick-env', { discardUnsaved: true, confirmToken: 'q-tok-2' });

    // 5. 非脏页被容量阻断时也呈现明确提示而非静默无反应
    hibernate.mockResolvedValueOnce({ ok: false, blockedReason: 'capacity' });
    fireEvent.click(screen.getByRole('button', { name: '休眠' }));
    await waitFor(() => {
      expect(document.querySelector('[data-slot="memory-quick-notice"]')?.textContent).toContain('上限');
    });
  });
});
