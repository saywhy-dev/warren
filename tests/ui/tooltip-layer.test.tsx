import { act, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  NativeTooltip,
  TooltipRoot,
  clampShift,
  normalizeTooltipLayerState,
  targetUrlPlacement,
  tooltipPlacement,
} from '@/app/tooltip-root';
import type { OverlayTooltipRequest, TooltipLayerState } from '@shared/types';
import { installMockEnvApi } from './setup';

const ANCHOR = { x: 100, y: 200, width: 40, height: 20 };
const VIEWPORT = { x: 300, y: 120, width: 1000, height: 700 };

function styleFor(side: OverlayTooltipRequest['side']) {
  return tooltipPlacement({ anchor: ANCHOR, side }) as Record<string, string | number>;
}

describe('原生 tooltip 层（双独立槽：悬停提示 + 顶层链接预览）', () => {
  beforeEach(() => {
    installMockEnvApi();
  });

  it('按方位把锚点矩形换算成浮层坐标', () => {
    expect(styleFor('right')).toMatchObject({ left: 148, top: 210, transform: 'translateY(-50%)' });
    expect(styleFor('left')).toMatchObject({ left: 92, top: 210, transform: 'translate(-100%, -50%)' });
    expect(styleFor('bottom')).toMatchObject({ left: 120, top: 228, transform: 'translateX(-50%)' });
    expect(styleFor('top')).toMatchObject({ left: 120, top: 192, transform: 'translate(-50%, -100%)' });
  });

  it('按网页视口左下角换算链接预览胶囊坐标', () => {
    expect(targetUrlPlacement(VIEWPORT)).toEqual({
      left: 306,
      top: 814,
      maxWidth: 650,
      transform: 'translateY(-100%)',
    });
  });

  it('规范化兼容新双槽载荷与旧单槽载荷', () => {
    const req: OverlayTooltipRequest = { anchor: ANCHOR, side: 'right', label: '旧格式' };
    expect(normalizeTooltipLayerState(req)).toEqual({ tooltip: req, targetUrl: null });
    expect(normalizeTooltipLayerState(null)).toEqual({ tooltip: null, targetUrl: null });
    expect(
      normalizeTooltipLayerState({
        tooltip: req,
        targetUrl: { url: 'https://example.com', viewport: VIEWPORT },
      }),
    ).toEqual({
      tooltip: req,
      targetUrl: { url: 'https://example.com', viewport: VIEWPORT },
    });
  });

  it('渲染 label、副说明与快捷键，且不接收鼠标事件', () => {
    const { container } = render(
      <NativeTooltip
        request={{
          anchor: ANCHOR,
          side: 'right',
          label: 'React',
          description: '运行中 · 直连',
          shortcut: '⌘K',
        }}
      />,
    );
    expect(screen.getByText('React')).toBeTruthy();
    expect(screen.getByText('运行中 · 直连')).toBeTruthy();
    expect(screen.getByText('⌘K')).toBeTruthy();
    expect(container.firstElementChild?.className).toContain('pointer-events-none');
    expect(container.querySelector('[data-slot="native-tooltip"]')).toBeTruthy();
  });

  it('双独立槽共存并对链接预览胶囊应用 redactUrl 凭据与令牌脱敏', () => {
    const { container, rerender } = render(
      <NativeTooltip
        request={{ anchor: ANCHOR, side: 'right', label: '设置' }}
        targetUrl={{
          url: 'https://ghp_secret123@api.example.com/auth?token=abc999&page=1',
          viewport: VIEWPORT,
        }}
      />,
    );
    expect(container.querySelector('[data-slot="native-tooltip"]')).toBeTruthy();
    const pill = container.querySelector('[data-slot="target-url-preview"]')!;
    expect(pill).toBeTruthy();
    expect(pill.textContent).not.toContain('ghp_secret123');
    expect(pill.textContent).not.toContain('abc999');
    expect(pill.textContent).toContain('api.example.com');

    // 清空 tooltip 槽位后，targetUrl 槽位仍独立保留
    rerender(<NativeTooltip request={null} targetUrl={{ url: 'https://example.com/docs', viewport: VIEWPORT }} />);
    expect(container.querySelector('[data-slot="native-tooltip"]')).toBeNull();
    expect(container.querySelector('[data-slot="target-url-preview"]')?.textContent).toBe('https://example.com/docs');
  });

  it('TooltipRoot 接收双槽广播并独立刷新两槽', async () => {
    let pushState: ((payload: unknown) => void) | undefined;
    installMockEnvApi({
      getTooltipState: vi.fn(
        async () =>
          ({
            tooltip: null,
            targetUrl: { url: 'https://user:pass@example.com/path', viewport: VIEWPORT },
          }) as unknown as OverlayTooltipRequest,
      ),
      onTooltipState: vi.fn((cb) => {
        pushState = cb as (payload: unknown) => void;
        return () => {
          pushState = undefined;
        };
      }),
    });

    const { container } = render(<TooltipRoot />);
    await waitFor(() => {
      expect(container.querySelector('[data-slot="target-url-preview"]')).not.toBeNull();
    });
    expect(container.querySelector('[data-slot="target-url-preview"]')?.textContent).not.toContain('pass');

    act(() => {
      const next: TooltipLayerState = {
        tooltip: { anchor: ANCHOR, side: 'top', label: '刷新' },
        targetUrl: { url: 'https://example.com/next', viewport: VIEWPORT },
      };
      pushState?.(next);
    });
    expect(screen.getByText('刷新')).toBeTruthy();
    expect(container.querySelector('[data-slot="target-url-preview"]')?.textContent).toBe('https://example.com/next');
  });

  it('贴边时把浮层推回可视区', () => {
    const inside = { left: 100, top: 100, right: 200, bottom: 130 };
    expect(clampShift(inside, 1440, 920)).toEqual({ dx: 0, dy: 0 });

    // 右边缘溢出 29px → 左移 29px；下边缘溢出 10px → 上移 10px
    const overflow = { left: 1380, top: 900, right: 1469, bottom: 1110 };
    expect(clampShift(overflow, 1440, 920)).toEqual({ dx: -33, dy: -194 });
  });

  it('双槽都为空时不渲染任何东西', () => {
    const { container } = render(<NativeTooltip request={null} targetUrl={null} />);
    expect(container.innerHTML).toBe('');
  });
});
