import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ErrorBoundary } from '@/app/error-boundary';
import { CommandBarCard } from '@/app/overlay-command-bar';
import { EditEnvCard } from '@/app/overlay-dialogs';
import { FormCard } from '@/app/overlay-form';
import { SidebarProvider } from '@/components/ui/sidebar';
import { TooltipProvider } from '@/components/ui/tooltip';
import { EnvironmentAddressBar } from '@/features/environments/environment-address-bar';
import { EnvironmentSidebar } from '@/features/environments/environment-sidebar';
import { EnvironmentSpaceSwitcher } from '@/features/environments/environment-space-switcher';
import { EnvironmentTabstrip } from '@/features/environments/environment-tabstrip';
import { openEnvironmentContextMenu, openGroupContextMenu } from '@/features/environments/sidebar-menus';
import { formatIdleSeconds, formatLimitMb } from '@/lib/format';
import { statusLabel } from '@/lib/labels';
import { beginPluginLoad, getPluginBadgeSnapshot, prunePluginBadges, setPluginEnvBadge } from '@/lib/plugin-badges';
import type { Environment, Group, NativeMenuItem, TabState } from '@shared/types';
import { installMockEnvApi } from './setup';

function makeEnv(overrides: Partial<Environment> = {}): Environment {
  return {
    id: 'env-1',
    name: '主账号',
    storagePath: '/tmp/env-1',
    createdBy: 'human',
    status: 'stopped',
    headed: true,
    order: 0,
    createdAt: '2026-12-26T00:00:00.000Z',
    updatedAt: '2026-12-26T00:00:00.000Z',
    owner: 'none',
    activeSpaceId: 'person',
    spaces: [
      { id: 'person', label: '我的', owner: 'none', tabs: [] },
      { id: 'agent', label: 'Agent', owner: 'none', tabs: [] },
    ],
    ...overrides,
  };
}

function makeTab(id: string, title: string, patch: Partial<TabState> = {}): TabState {
  return {
    id,
    url: `https://example.com/${id}`,
    title,
    loading: false,
    audible: false,
    muted: false,
    space: 'person',
    createdAt: '2026-12-26T00:00:00.000Z',
    ...patch,
  };
}

describe('v2.1 Wave Δ-2 体验债与无障碍回归', () => {
  beforeEach(() => {
    installMockEnvApi();
    prunePluginBadges(new Set());
  });

  it('侧栏搜索命中分组名、零结果提供清空搜索、有分组且无孤儿环境时隐藏空「未分组 0」(A-14/A-23)', () => {
    const groups: Group[] = [
      {
        id: 'g-prod',
        name: '核心生产',
        collapsed: false,
        order: 0,
        createdAt: '2026-12-26T00:00:00.000Z',
        updatedAt: '2026-12-26T00:00:00.000Z',
      },
    ];
    const envs: Environment[] = [makeEnv({ id: 'shop-1', name: '店铺一号', groupId: 'g-prod' })];

    render(
      <TooltipProvider>
        <SidebarProvider>
          <EnvironmentSidebar
            environments={envs}
            groups={groups}
            selected="shop-1"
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
      </TooltipProvider>,
    );

    expect(screen.queryByText('未分组')).toBeNull();

    const search = screen.getByLabelText('搜索环境');
    fireEvent.change(search, { target: { value: '核心生产' } });
    expect(screen.getByText('店铺一号')).toBeTruthy();

    fireEvent.change(search, { target: { value: '不存在-xyz' } });
    const clearBtn = screen.getByRole('button', { name: '清空搜索' });
    fireEvent.click(clearBtn);
    expect(screen.getByText('店铺一号')).toBeTruthy();
  });

  it('右键菜单：停机环境禁用接管/交还且使用自然中文，空分组禁用批量操作 (A-15/A-18)', async () => {
    let envItems: NativeMenuItem[] = [];
    let groupItems: NativeMenuItem[] = [];
    const popupMenu = vi.fn(async (items: NativeMenuItem[]) => {
      if (envItems.length === 0) envItems = items;
      else groupItems = items;
      return null;
    });
    installMockEnvApi({ popupMenu });

    const fakeEvent = {
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
      clientX: 10,
      clientY: 10,
    } as unknown as React.MouseEvent;

    await openEnvironmentContextMenu(fakeEvent, makeEnv({ status: 'stopped' }), [], [], {
      onStart: vi.fn(),
      onStop: vi.fn(),
      onRemove: vi.fn(),
      onTakeover: vi.fn(),
      onRelease: vi.fn(),
      onMoveToGroup: vi.fn(),
    });

    const takeover = envItems.find((item) => item.id === 'takeover');
    const release = envItems.find((item) => item.id === 'release');
    const copyCli = envItems.find((item) => item.id === 'copy:cli');
    expect(takeover?.enabled).toBe(false);
    expect(release?.enabled).toBe(false);
    expect(takeover?.label).not.toContain('Agent Space');
    expect(copyCli?.label).toBe('复制命令行地址');

    await openGroupContextMenu(
      fakeEvent,
      {
        id: 'g-empty',
        name: '空组',
        collapsed: false,
        order: 0,
        createdAt: '2026-12-26T00:00:00.000Z',
        updatedAt: '2026-12-26T00:00:00.000Z',
      },
      [],
      {
        onStart: vi.fn(),
        onStop: vi.fn(),
        onRenameGroup: vi.fn(),
        onRemoveGroup: vi.fn(),
        onToggleGroup: vi.fn(),
      },
    );
    expect(groupItems.find((item) => item.id === 'start-all')?.enabled).toBe(false);
    expect(groupItems.find((item) => item.id === 'stop-all')?.enabled).toBe(false);
    expect(groupItems.find((item) => item.id === 'copy-cli')?.enabled).toBe(false);
  });

  it('SurfaceTab 消除 role=tab 嵌套按钮、支持方向键漫游且忽略 Backspace/Delete 误关签 (A-19)', () => {
    const onClose = vi.fn();
    render(
      <TooltipProvider>
        <EnvironmentTabstrip
          tabs={[makeTab('t1', '标签一'), makeTab('t2', '标签二')]}
          activeTabId="t1"
          canReload
          onSelect={vi.fn()}
          onClose={onClose}
          onCreate={vi.fn()}
          onReload={vi.fn()}
          onCloseOthers={vi.fn()}
          onCloseRight={vi.fn()}
          onReorder={vi.fn()}
          onToggleMute={vi.fn()}
        />
      </TooltipProvider>,
    );

    const tabs = screen.getAllByRole('tab');
    expect(tabs).toHaveLength(2);
    expect(tabs[0].querySelector('button')).toBeNull();
    expect(tabs[1].querySelector('button')).toBeNull();

    tabs[0].focus();
    fireEvent.keyDown(tabs[0], { key: 'Backspace' });
    fireEvent.keyDown(tabs[0], { key: 'Delete' });
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.keyDown(tabs[0], { key: 'ArrowRight' });
    expect(document.activeElement).toBe(tabs[1]);
    fireEvent.keyDown(tabs[1], { key: 'ArrowLeft' });
    expect(document.activeElement).toBe(tabs[0]);
  });

  it('EnvironmentSpaceSwitcher 具备 tablist/tab/aria-selected 与 tabular-nums (A-19/A-24)', () => {
    render(
      <EnvironmentSpaceSwitcher
        spaces={[
          { id: 'person', label: '我的', owner: 'none', tabs: [makeTab('t1', '一')] },
          { id: 'agent', label: 'Agent', owner: 'none', tabs: [] },
        ]}
        activeSpaceId="person"
        onSelect={vi.fn()}
        onToggleSplit={vi.fn()}
      />,
    );

    expect(screen.getByRole('tablist', { name: '环境空间' })).toBeTruthy();
    const tabs = screen.getAllByRole('tab');
    expect(tabs).toHaveLength(2);
    expect(tabs[0].getAttribute('aria-selected')).toBe('true');
    expect(tabs[1].getAttribute('aria-selected')).toBe('false');
    expect(tabs[0].innerHTML).toContain('tabular-nums');
  });

  it('地址栏 loading 时保留复制按钮，空输入回车静默收起不报错 (A-12/A-17)', () => {
    const onNavigate = vi.fn();
    render(
      <TooltipProvider>
        <EnvironmentAddressBar
          envId="env-1"
          spaceId="person"
          url="https://example.com/page"
          loading
          editable
          running
          canGoBack={false}
          canGoForward={false}
          inspectorOpen={false}
          devToolsOpen={false}
          devToolsDock="right"
          zoomFactor={1}
          viewportPreset="auto"
          onToggleInspector={vi.fn()}
          onToggleDevTools={vi.fn()}
          onChangeDevToolsDock={vi.fn()}
          onResetZoom={vi.fn()}
          onOpenFind={vi.fn()}
          onNavigate={onNavigate}
        />
      </TooltipProvider>,
    );

    expect(document.querySelector('[data-slot="copy-url-button"]')).not.toBeNull();
    const input = screen.getByRole('combobox', { name: '地址栏' });
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: '   ' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onNavigate).not.toHaveBeenCalled();
  });

  it('ZWJ Emoji 字素簇切片、已休眠词表与 NaN/整时格式化 (A-13/A-24)', () => {
    const gen = beginPluginLoad('com.test.emoji', 'd1');
    setPluginEnvBadge('com.test.emoji', gen, 's1', 'env-1', { label: '👨‍👩‍👧‍👦AB1' });
    expect(getPluginBadgeSnapshot()['com.test.emoji']?.['env-1']?.label).toBe('👨‍👩‍👧‍👦AB');

    expect(statusLabel.dormant).toBe('已休眠');
    expect(formatIdleSeconds(Number.NaN)).toBe('刚刚活跃');
    expect(formatIdleSeconds(3600)).toBe('闲置 1 小时');
    expect(formatIdleSeconds(3660)).toBe('闲置 1 小时 1 分');
    expect(formatLimitMb(Number.NaN)).toBe('不限制');
  });

  it('EditEnvCard 运行态提示修正与 ID 芯片样式、CommandBar 多词 AND 检索与 ARIA、FormCard aria-invalid/describedby、ErrorBoundary 复制按钮 (B-13/B-16/B-20/B-24/B-25)', async () => {
    const { unmount } = render(<EditEnvCard environment={makeEnv({ id: 'live-1', status: 'running' })} />);
    expect(screen.getByText(/代理修改立即生效/)).toBeTruthy();
    expect(screen.getByText('live-1').className).toContain('bg-surface-fog');
    unmount();

    installMockEnvApi({
      list: vi.fn(async () => [makeEnv({ id: 'tokyo-shop', name: '东京旗舰店', status: 'running' })]),
    });
    const cmd = render(<CommandBarCard />);
    await waitFor(() => expect(screen.getByText('东京旗舰店')).toBeTruthy());
    const input = screen.getByRole('combobox');
    expect(input.getAttribute('aria-controls')).toBe('command-bar-listbox');
    expect(screen.getByRole('listbox', { name: '命令搜索结果' })).toBeTruthy();
    fireEvent.change(input, { target: { value: '东京 tokyo' } });
    expect(screen.getByText('东京旗舰店')).toBeTruthy();
    fireEvent.change(input, { target: { value: '东京 nonexistent' } });
    expect(screen.getByText('没有匹配的命令')).toBeTruthy();
    cmd.unmount();

    const form = render(
      <FormCard
        request={{
          kind: 'form',
          title: '校验测试',
          fields: [{ type: 'text', key: 'site', label: '站点', required: true }],
        }}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: '确定' }));
    const siteInput = screen.getByLabelText('站点');
    expect(siteInput.getAttribute('aria-invalid')).toBe('true');
    const errId = siteInput.getAttribute('aria-describedby');
    expect(errId).toBeTruthy();
    expect(document.getElementById(errId!)?.textContent).toBe('必填');
    form.unmount();

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const Boom = () => {
      throw new Error('TEST_BOUNDARY_BOOM');
    };
    try {
      render(
        <ErrorBoundary>
          <Boom />
        </ErrorBoundary>,
      );
      expect(screen.getByRole('button', { name: '重试渲染' })).toBeTruthy();
      expect(screen.getByRole('button', { name: '复制错误信息' })).toBeTruthy();
    } finally {
      errSpy.mockRestore();
    }
  });
});
