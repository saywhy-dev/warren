import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PopoverRoot } from '@/app/popover-root';
import { TooltipProvider } from '@/components/ui/tooltip';
import { EnvironmentAddressBar } from '@/features/environments/environment-address-bar';
import { BrowserPanel } from '@/features/settings/browser-panel';
import { StageEmptyPlaceholder, TargetUrlPreviewPill } from '@/features/environments/stage-overlays';
import { formatLocalDateTime, formatLocalTime } from '@/lib/format';
import { formatUiError } from '@/lib/labels';
import { PLUGIN_UI } from '@/lib/plugin-ui';
import { applyTheme, applyThemePreference, useStandaloneThemeSync } from '@/lib/theme';
import { capturePointerDrag, copyText, isImeEvent } from '@/lib/utils';
import { getEnvironmentSnapshot, refreshEnvironments, retryLoadEnvironments } from '@/state/environment-store';
import type { PopoverId } from '@shared/types';
import { installMockEnvApi } from './setup';

describe('PLUGIN_UI 导出契约与 base-ui 安全渲染防线（B-02 P0）', () => {
  beforeEach(() => {
    installMockEnvApi();
  });

  it('PLUGIN_UI 必含 DropdownMenuGroup、SelectGroup 与 isImeEvent', () => {
    expect(typeof PLUGIN_UI.DropdownMenuGroup).toBe('function');
    expect(typeof PLUGIN_UI.DropdownMenuLabel).toBe('function');
    expect(typeof PLUGIN_UI.SelectGroup).toBe('function');
    expect(typeof PLUGIN_UI.SelectLabel).toBe('function');
    expect(typeof PLUGIN_UI.isImeEvent).toBe('function');
  });

  it('DropdownMenuLabel 置于 DropdownMenuGroup 内渲染不抛 MenuGroupContext 异常', () => {
    const {
      DropdownMenu,
      DropdownMenuContent,
      DropdownMenuGroup,
      DropdownMenuItem,
      DropdownMenuLabel,
      DropdownMenuTrigger,
    } = PLUGIN_UI;

    render(
      <DropdownMenu defaultOpen>
        <DropdownMenuTrigger>打开菜单</DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuGroup>
            <DropdownMenuLabel>分组标题</DropdownMenuLabel>
            <DropdownMenuItem>菜单项</DropdownMenuItem>
          </DropdownMenuGroup>
        </DropdownMenuContent>
      </DropdownMenu>,
    );

    expect(screen.getByText('分组标题')).toBeTruthy();
    expect(screen.getByText('菜单项')).toBeTruthy();
  });

  it('SelectLabel 置于 SelectGroup 内渲染不崩', () => {
    const { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } = PLUGIN_UI;

    render(
      <Select defaultValue="a" defaultOpen>
        <SelectTrigger>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectGroup>
            <SelectLabel>分组选项</SelectLabel>
            <SelectItem value="a">选项 A</SelectItem>
          </SelectGroup>
        </SelectContent>
      </Select>,
    );

    expect(screen.getByText('分组选项')).toBeTruthy();
    expect(screen.getAllByText('选项 A').length).toBeGreaterThan(0);
  });
});

describe('公共交互与展示原语（utils / theme / format / labels）', () => {
  beforeEach(() => {
    installMockEnvApi();
  });

  it('isImeEvent 覆盖 React nativeEvent.isComposing、原生 isComposing、keyCode=229 与 Process', () => {
    expect(isImeEvent({ nativeEvent: { isComposing: true } })).toBe(true);
    expect(isImeEvent({ isComposing: true })).toBe(true);
    expect(isImeEvent({ keyCode: 229 })).toBe(true);
    expect(isImeEvent({ key: 'Process' })).toBe(true);
    expect(isImeEvent({ key: 'Enter', keyCode: 13, isComposing: false })).toBe(false);
    expect(isImeEvent(null)).toBe(false);
  });

  it('copyText 在成功与异常时均返回布尔且不抛未捕获拒绝', async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    expect(await copyText('hello')).toBe(true);
    expect(writeText).toHaveBeenCalledWith('hello');

    writeText.mockRejectedValueOnce(new Error('denied'));
    expect(await copyText('fail')).toBe(false);
  });

  it('capturePointerDrag 调用 setPointerCapture / releasePointerCapture 并完整清理监听', () => {
    const el = document.createElement('div');
    const setPointerCapture = vi.fn();
    const releasePointerCapture = vi.fn();
    const hasPointerCapture = vi.fn(() => true);
    el.setPointerCapture = setPointerCapture;
    el.releasePointerCapture = releasePointerCapture;
    el.hasPointerCapture = hasPointerCapture;

    const onMove = vi.fn();
    const onEnd = vi.fn();
    const stop = capturePointerDrag({ pointerId: 42, currentTarget: el, target: el }, { onMove, onEnd });

    expect(setPointerCapture).toHaveBeenCalledWith(42);
    fireEvent.pointerMove(window, { pointerId: 42, clientX: 120, clientY: 80 });
    expect(onMove).toHaveBeenCalledTimes(1);

    fireEvent.pointerUp(window, { pointerId: 42, clientX: 120, clientY: 80 });
    expect(releasePointerCapture).toHaveBeenCalledWith(42);
    expect(onEnd).toHaveBeenCalledWith(expect.anything(), false);

    // 幂等清理后不再触发
    stop();
    fireEvent.pointerMove(window, { pointerId: 42, clientX: 200, clientY: 80 });
    expect(onMove).toHaveBeenCalledTimes(1);
  });

  it('theme.ts：sweepSeq 竞态与双捕 ready/finished 根治 E-01，applyThemePreference 支持跳过动画', async () => {
    let rejectReady1!: (err: Error) => void;
    let rejectFinished1!: (err: Error) => void;
    let resolveFinished2!: () => void;

    const startViewTransition = vi
      .fn()
      .mockImplementationOnce((cb: () => void) => {
        cb();
        return {
          ready: new Promise<void>((_, reject) => {
            rejectReady1 = reject;
          }),
          finished: new Promise<void>((_, reject) => {
            rejectFinished1 = reject;
          }),
        };
      })
      .mockImplementationOnce((cb: () => void) => {
        cb();
        return {
          ready: Promise.resolve(),
          finished: new Promise<void>((resolve) => {
            resolveFinished2 = resolve;
          }),
        };
      });

    Object.defineProperty(document, 'startViewTransition', {
      configurable: true,
      writable: true,
      value: startViewTransition,
    });

    try {
      applyTheme('light', 'neutral', {}, { animate: true });
      expect(document.documentElement.dataset.themeSweep).toBe('active');

      // 连续第二次切换触发前一次中止
      applyTheme('dark', 'paper', {}, { animate: true });
      rejectReady1(new Error('AbortError'));
      rejectFinished1(new Error('AbortError'));
      await Promise.resolve();
      await Promise.resolve();
      // 旧事务拒绝绝不可误清最新事务的 data-theme-sweep
      expect(document.documentElement.dataset.themeSweep).toBe('active');

      resolveFinished2();
      await waitFor(() => {
        expect(document.documentElement.dataset.themeSweep).toBeUndefined();
      });

      // applyThemePreference({ animate: false }) 跳过 ViewTransition
      startViewTransition.mockClear();
      applyThemePreference('light', { animate: false });
      expect(startViewTransition).not.toHaveBeenCalled();
      expect(document.documentElement.dataset.theme).toBe('light');
    } finally {
      delete (document as unknown as Record<string, unknown>).startViewTransition;
    }
  });

  it('useStandaloneThemeSync 仅响应 onAppInvalidated(settings)，去重非 settings 与 onPluginChanged 冗余拉取', async () => {
    const onPluginChanged = vi.fn(() => () => {});
    const mocks = installMockEnvApi({
      onPluginChanged,
    });

    function Probe() {
      useStandaloneThemeSync(true);
      return null;
    }

    render(<Probe />);
    await waitFor(() => expect(mocks.api.settings).toHaveBeenCalledTimes(1));
    expect(onPluginChanged).not.toHaveBeenCalled();

    // domainPrefs / pagePrefs 变更忽略
    act(() => mocks.emitAppInvalidated({ scope: 'domainPrefs', envId: 'alpha' }));
    act(() => mocks.emitAppInvalidated({ scope: 'pagePrefs', envId: 'alpha' }));
    expect(mocks.api.settings).toHaveBeenCalledTimes(1);

    // 仅 settings scope 响应
    act(() => mocks.emitAppInvalidated({ scope: 'settings' }));
    await waitFor(() => expect(mocks.api.settings).toHaveBeenCalledTimes(2));
  });

  it('BrowserPanel 仅响应 onAppInvalidated(domainPrefs)，忽略 settings 与 pagePrefs', async () => {
    const domainPrefs = vi.fn(async () => []);
    const mocks = installMockEnvApi({ domainPrefs });
    render(<BrowserPanel active />);
    await waitFor(() => expect(domainPrefs).toHaveBeenCalledTimes(1));

    act(() => mocks.emitAppInvalidated({ scope: 'settings' }));
    act(() => mocks.emitAppInvalidated({ scope: 'pagePrefs', envId: 'alpha' }));
    expect(domainPrefs).toHaveBeenCalledTimes(1);

    act(() => mocks.emitAppInvalidated({ scope: 'domainPrefs', envId: 'alpha' }));
    await waitFor(() => expect(domainPrefs).toHaveBeenCalledTimes(2));
  });

  it('PopoverRoot 在 plugin-popover 打开态收到 app:invalidated(settings) 时热刷新主题与皮肤', async () => {
    let currentTheme: 'dark' | 'light' = 'dark';
    const settingsFn = vi.fn(async () => ({
      controlPolicy: 'ask' as const,
      pluginPolicy: 'ask' as const,
      theme: currentTheme,
      skin: 'neutral',
    }));
    const mocks = installMockEnvApi({
      settings: settingsFn,
      plugins: vi.fn(async () => []),
      getPopoverState: vi.fn(async () => ({
        id: 'plugin-popover' as const,
        props: { pluginId: 'com.acme.demo', surfaceId: 'main', space: 'person' as const, url: 'https://example.com' },
      })),
    });

    render(<PopoverRoot />);
    await waitFor(() => expect(document.documentElement.dataset.theme).toBe('dark'));
    const initialCalls = settingsFn.mock.calls.length;

    currentTheme = 'light';
    act(() => mocks.emitAppInvalidated({ scope: 'settings' }));
    await waitFor(() => {
      expect(settingsFn.mock.calls.length).toBeGreaterThan(initialCalls);
      expect(document.documentElement.dataset.theme).toBe('light');
    });
  });

  it('formatLocalTime / formatLocalDateTime 按本地时区输出，formatUiError 剥离内部术语', () => {
    const sample = new Date(2026, 4, 9, 8, 5, 7);
    expect(formatLocalTime(sample)).toBe('08:05:07');
    expect(formatLocalDateTime(sample)).toBe('2026-05-09 08:05:07');
    expect(formatLocalTime('invalid-date')).toBe('');

    expect(
      formatUiError(
        new Error("Error invoking remote method 'env:start': Error: ENV_NOT_RUNNING: environment alpha is not running"),
      ),
    ).toBe('该环境尚未启动，请先启动后再操作');
    expect(formatUiError(new Error('TAB_GONE: 标签已关闭（请运行 warren tab list alpha 重新选择）'))).toBe(
      '标签已关闭',
    );
  });
});

describe('地址栏弹窗关闭同步 / IME 与首屏加载失败重试', () => {
  beforeEach(() => {
    installMockEnvApi();
  });

  it('地址栏订阅 onPopoverDismissed 清除残留联想态，且 IME 回车不误触发导航', async () => {
    let dismissedCb: ((payload: { id: PopoverId; reason: string }) => void) | undefined;
    const onNavigate = vi.fn();
    const mocks = installMockEnvApi({
      onPopoverDismissed: vi.fn((cb) => {
        dismissedCb = cb;
        return () => {
          dismissedCb = undefined;
        };
      }),
    });
    mocks.historySuggest.mockResolvedValue([
      { url: 'https://example.com', title: 'Example', visitCount: 3, lastVisitedAt: '2026-12-01T00:00:00.000Z' },
    ]);

    render(
      <TooltipProvider>
        <EnvironmentAddressBar
          envId="alpha"
          spaceId="person"
          url="https://example.com"
          loading={false}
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

    const input = screen.getByRole('combobox', { name: '地址栏' });
    fireEvent.focus(input);
    await waitFor(() => expect(mocks.openPopover).toHaveBeenCalledTimes(1));

    // 主进程 dismiss 后清除本地激活态，再次输入应重新 openPopover 而非无效 updatePopover
    act(() => dismissedCb?.({ id: 'address-suggest', reason: 'blur' }));
    fireEvent.change(input, { target: { value: 'https://example.org' } });
    await waitFor(() => expect(mocks.openPopover).toHaveBeenCalledTimes(2));

    // IME 回车不触发导航
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 });
    expect(onNavigate).not.toHaveBeenCalled();
  });

  it('首屏环境加载失败暴露 error 并支持重试恢复，主窗 TargetUrlPreviewPill 收敛为空避免遮挡重复', async () => {
    const list = vi
      .fn()
      .mockRejectedValueOnce(new Error("Error invoking remote method 'env:list': Error: sqlite busy"))
      .mockResolvedValue([]);
    installMockEnvApi({ list });

    await refreshEnvironments();
    expect(getEnvironmentSnapshot().ready).toBe(true);
    expect(getEnvironmentSnapshot().error).toBe('sqlite busy');

    const { container } = render(
      <>
        <StageEmptyPlaceholder
          running={false}
          locked={false}
          activeSpaceId="person"
          onStart={vi.fn()}
          onTabCreate={vi.fn()}
        />
        <TargetUrlPreviewPill url="https://example.com" />
      </>,
    );

    expect(screen.getByText('环境列表加载失败')).toBeTruthy();
    expect(container.querySelector('[data-slot="stage-load-error"]')?.textContent).toBe('sqlite busy');
    expect(container.querySelector('[data-slot="target-url-preview"]')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /重试加载/ }));
    await waitFor(() => {
      expect(getEnvironmentSnapshot().error).toBeUndefined();
    });
    await retryLoadEnvironments();
    expect(getEnvironmentSnapshot().error).toBeUndefined();
  });
});
