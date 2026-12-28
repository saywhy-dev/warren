import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { OverlayRoot } from '@/app/overlay-root';
import { SidebarProvider } from '@/components/ui/sidebar';
import { TooltipProvider } from '@/components/ui/tooltip';
import { EnvironmentSidebar } from '@/features/environments/environment-sidebar';
import { hostEnvApi } from '@/lib/host-bridge';
import type { OverlayMenuRequest } from '@shared/types';
import { installMockEnvApi } from './setup';

const SAMPLE_MENU: OverlayMenuRequest = {
  kind: 'menu',
  anchor: { x: 140, y: 12, width: 28, height: 28 },
  align: 'end',
  side: 'bottom',
  width: 176,
  groups: [
    {
      label: '组织方式',
      items: [
        { id: 'group:group', label: '按分组', checked: true },
        { id: 'group:status', label: '按状态', checked: false },
        { id: 'group:disabled', label: '不可用', disabled: true },
      ],
    },
    {
      label: '插件面板',
      items: [
        {
          id: 'plugin:com.warren.alpha:panel',
          label: 'Alpha 面板',
          badge: { text: '3', tone: 'danger', dot: true },
          plugin: { pluginId: 'com.warren.alpha', icon: 'Globe' },
        },
      ],
    },
  ],
};

function mockOverlayState(request: OverlayMenuRequest) {
  vi.mocked(hostEnvApi.getOverlayState).mockResolvedValue(request);
}

describe('OverlayHost 顶层菜单（kind: menu）', () => {
  beforeEach(() => {
    installMockEnvApi();
  });

  it('渲染分组、选中态、禁用态、徽标与插件图标，且不挂载模态半透明遮罩', async () => {
    mockOverlayState(SAMPLE_MENU);
    render(<OverlayRoot />);
    const menu = await screen.findByRole('menu');
    expect(document.querySelector('[data-slot="overlay-root"]')).toBeNull();
    expect(menu.dataset.positioned).toBe('true');
    expect(screen.getByText('组织方式')).toBeTruthy();
    expect(screen.getByText('插件面板')).toBeTruthy();
    expect(screen.getByText('3')).toBeTruthy();

    const checkedItem = screen.getByRole('menuitemradio', { name: '按分组' });
    expect(checkedItem.getAttribute('aria-checked')).toBe('true');
    const disabledItem = screen.getByRole('menuitemradio', { name: '不可用' }) as HTMLButtonElement;
    expect(disabledItem.disabled).toBe(true);
    expect(disabledItem.getAttribute('aria-disabled')).toBe('true');

    fireEvent.click(disabledItem);
    expect(hostEnvApi.resolveOverlay).not.toHaveBeenCalled();
  });

  it('支持键盘方向键跳过禁用项、Home/End、Enter 确认与 Escape/Tab 取消', async () => {
    mockOverlayState(SAMPLE_MENU);
    const { unmount } = render(<OverlayRoot />);
    await screen.findByRole('menu');

    // 初始高亮已选中的 group:group → ArrowDown 移到 group:status
    fireEvent.keyDown(window, { key: 'ArrowDown' });
    // 再按一次跳过禁用的 group:disabled，落到插件项
    fireEvent.keyDown(window, { key: 'ArrowDown' });
    fireEvent.keyDown(window, { key: 'Enter' });
    await waitFor(() => expect(hostEnvApi.resolveOverlay).toHaveBeenCalledWith('plugin:com.warren.alpha:panel'));
    unmount();

    installMockEnvApi();
    mockOverlayState(SAMPLE_MENU);
    const second = render(<OverlayRoot />);
    await screen.findByRole('menu');
    fireEvent.keyDown(window, { key: 'End' });
    fireEvent.keyDown(window, { key: 'Home' });
    fireEvent.keyDown(window, { key: ' ' });
    await waitFor(() => expect(hostEnvApi.resolveOverlay).toHaveBeenCalledWith('group:group'));
    second.unmount();

    installMockEnvApi();
    mockOverlayState(SAMPLE_MENU);
    const third = render(<OverlayRoot />);
    await screen.findByRole('menu');
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(hostEnvApi.resolveOverlay).toHaveBeenCalledWith(null));
    third.unmount();

    installMockEnvApi();
    mockOverlayState(SAMPLE_MENU);
    render(<OverlayRoot />);
    await screen.findByRole('menu');
    fireEvent.keyDown(window, { key: 'Tab' });
    await waitFor(() => expect(hostEnvApi.resolveOverlay).toHaveBeenCalledWith(null));
  });

  it('点击透明背景关闭，点击菜单项回传 id', async () => {
    mockOverlayState(SAMPLE_MENU);
    const { unmount } = render(<OverlayRoot />);
    await screen.findByRole('menu');
    fireEvent.click(screen.getByRole('button', { name: '关闭菜单' }));
    await waitFor(() => expect(hostEnvApi.resolveOverlay).toHaveBeenCalledWith(null));
    unmount();

    installMockEnvApi();
    mockOverlayState(SAMPLE_MENU);
    render(<OverlayRoot />);
    await screen.findByRole('menu');
    fireEvent.click(screen.getByRole('menuitemradio', { name: '按状态' }));
    await waitFor(() => expect(hostEnvApi.resolveOverlay).toHaveBeenCalledWith('group:status'));
  });

  it('侧栏组织与排序按钮改走 OverlayHost 顶层菜单并应用返回结果', async () => {
    window.localStorage.clear();
    const openOverlayMock = vi.mocked(hostEnvApi.openOverlay);
    openOverlayMock
      .mockResolvedValueOnce('group:status')
      .mockResolvedValueOnce('sort:recent')
      .mockResolvedValueOnce(null);

    render(
      <TooltipProvider>
        <SidebarProvider>
          <EnvironmentSidebar
            environments={[]}
            groups={[]}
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

    const trigger = document.querySelector<HTMLButtonElement>('[data-slot="sidebar-organize-trigger"]')!;
    fireEvent.click(trigger);
    await waitFor(() => {
      expect(openOverlayMock).toHaveBeenCalledTimes(1);
    });
    const firstReq = openOverlayMock.mock.calls[0]?.[0] as OverlayMenuRequest;
    expect(firstReq.kind).toBe('menu');
    expect(firstReq.align).toBe('end');
    expect(firstReq.width).toBe(176);
    expect(firstReq.groups[0]?.items[0]?.checked).toBe(true);
    expect(firstReq.groups[1]?.items[0]?.checked).toBe(true);

    // 再次打开时应反映刚切换的按状态分组，并选择最近活跃排序
    fireEvent.click(trigger);
    await waitFor(() => {
      expect(openOverlayMock).toHaveBeenCalledTimes(2);
    });
    const secondReq = openOverlayMock.mock.calls[1]?.[0] as OverlayMenuRequest;
    expect(secondReq.groups[0]?.items.find((item) => item.id === 'group:status')?.checked).toBe(true);

    // 第三次打开时验证两个维度都已持久化生效
    fireEvent.click(trigger);
    await waitFor(() => {
      expect(openOverlayMock).toHaveBeenCalledTimes(3);
    });
    const thirdReq = openOverlayMock.mock.calls[2]?.[0] as OverlayMenuRequest;
    expect(thirdReq.groups[0]?.items.find((item) => item.id === 'group:status')?.checked).toBe(true);
    expect(thirdReq.groups[1]?.items.find((item) => item.id === 'sort:recent')?.checked).toBe(true);
  });
});
