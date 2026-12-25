import { readFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { Switch } from '@/components/ui/switch';
import { TooltipProvider } from '@/components/ui/tooltip';
import { EnvironmentAddressBar } from '@/features/environments/environment-address-bar';
import { EnvironmentTabstrip } from '@/features/environments/environment-tabstrip';
import { ConsoleInspectorPanel, NetworkInspectorPanel } from '@/features/environments/inspector-panels';
import { StorageInspectorPanel } from '@/features/environments/storage-inspector-panel';
import { getSettingMeta } from '@/features/settings/settings-registry';
import { getPluginSnapshot, pluginActions, resetPluginStoreForTests } from '@/state/plugin-store';
import {
  configureTelemetryTarget,
  getTelemetrySnapshot,
  resetTelemetryStoreForTests,
  telemetryActions,
} from '@/state/telemetry-store';
import type { ConsoleEntry, NetworkEntry } from '@shared/types';
import { installMockEnvApi } from './setup';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');

describe('v2.1 Wave Δ-1 全量回归断言', () => {
  it('EnvironmentAddressBar 在 stageReplaced=true 或 IME 组合态下屏蔽 Cmd/Ctrl+L，无联想时清除悬空 aria-controls (A-02/B-04)', () => {
    installMockEnvApi();
    const { rerender } = render(
      <TooltipProvider>
        <EnvironmentAddressBar
          envId="env-a"
          spaceId="person"
          url="https://example.com"
          loading={false}
          editable
          running
          stageReplaced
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
          onNavigate={vi.fn()}
        />
      </TooltipProvider>,
    );

    const input = screen.getByRole('combobox', { name: '地址栏' }) as HTMLInputElement;
    expect(input.getAttribute('aria-controls')).toBeNull();

    const replacedEvt = new KeyboardEvent('keydown', { key: 'l', metaKey: true, bubbles: true, cancelable: true });
    window.dispatchEvent(replacedEvt);
    expect(replacedEvt.defaultPrevented).toBe(false);
    expect(document.activeElement).not.toBe(input);

    rerender(
      <TooltipProvider>
        <EnvironmentAddressBar
          envId="env-a"
          spaceId="person"
          url="https://example.com"
          loading={false}
          editable
          running
          stageReplaced={false}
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
          onNavigate={vi.fn()}
        />
      </TooltipProvider>,
    );

    const imeEvt = new KeyboardEvent('keydown', {
      key: 'l',
      metaKey: true,
      keyCode: 229,
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(imeEvt);
    expect(imeEvt.defaultPrevented).toBe(false);

    const normalEvt = new KeyboardEvent('keydown', { key: 'l', metaKey: true, bubbles: true, cancelable: true });
    window.dispatchEvent(normalEvt);
    expect(normalEvt.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(input);
  });

  it('EnvironmentAddressBar 在容器宽度 <520px 时自动收折插件快捷按钮与状态徽章至「页面工具」(A-04)', async () => {
    const callbacks: ResizeObserverCallback[] = [];
    const origRO = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class MockRO {
      constructor(cb: ResizeObserverCallback) {
        callbacks.push(cb);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;

    try {
      installMockEnvApi();
      render(
        <TooltipProvider>
          <EnvironmentAddressBar
            envId="env-a"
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
            pluginPopovers={[
              { pluginId: 'com.demo.p', id: 'pop', kind: 'popover', title: '快捷浮卡', component: () => null },
            ]}
            pluginStatusBadges={[
              { pluginId: 'com.demo.b', id: 'badge', kind: 'statusBadge', title: '状态徽章', component: () => null },
            ]}
            onToggleInspector={vi.fn()}
            onToggleDevTools={vi.fn()}
            onChangeDevToolsDock={vi.fn()}
            onResetZoom={vi.fn()}
            onOpenFind={vi.fn()}
            onNavigate={vi.fn()}
          />
        </TooltipProvider>,
      );

      expect(document.querySelector('[data-slot="plugin-quick-button"]')).not.toBeNull();
      expect(document.querySelector('[data-slot="plugin-status-badge"]')).not.toBeNull();

      // 模拟窄舞台 420px
      for (const cb of callbacks) {
        cb([{ contentRect: { width: 420 } } as ResizeObserverEntry], {} as ResizeObserver);
      }
      await waitFor(() => {
        expect(document.querySelector('[data-slot="address-bar"]')?.getAttribute('data-compact')).toBe('true');
      });
      expect(document.querySelector('[data-slot="plugin-quick-button"]')).toBeNull();
      expect(document.querySelector('[data-slot="plugin-status-badge"]')).toBeNull();
      expect(document.querySelector('[data-slot="page-tools-trigger"]')).not.toBeNull();
    } finally {
      globalThis.ResizeObserver = origRO;
    }
  });

  it('EnvironmentTabstrip 拖拽态在 IME 组合期按下 Escape 不取消拖拽 (B-04)', async () => {
    const onReorder = vi.fn();
    render(
      <TooltipProvider>
        <EnvironmentTabstrip
          tabs={[
            {
              id: 't1',
              shortRef: 'T1',
              space: 'person',
              url: 'https://a.test',
              title: 'A',
              loading: false,
              audible: false,
              muted: false,
              sleeping: false,
              documentVersion: 1,
              createdAt: '2026-12-26T00:00:00.000Z',
            },
            {
              id: 't2',
              shortRef: 'T2',
              space: 'person',
              url: 'https://b.test',
              title: 'B',
              loading: false,
              audible: false,
              muted: false,
              sleeping: false,
              documentVersion: 1,
              createdAt: '2026-12-26T00:00:00.000Z',
            },
          ]}
          activeTabId="t1"
          canReload
          onSelect={vi.fn()}
          onClose={vi.fn()}
          onCreate={vi.fn()}
          onReload={vi.fn()}
          onCloseOthers={vi.fn()}
          onCloseRight={vi.fn()}
          onReorder={onReorder}
          onToggleMute={vi.fn()}
        />
      </TooltipProvider>,
    );

    const scroller = document.querySelector<HTMLElement>('[data-slot="surface-tab-strip"]')!;
    const firstTab = scroller.querySelector<HTMLElement>('[data-tab-id="t1"]')!;
    fireEvent.pointerDown(firstTab, { button: 0, isPrimary: true, pointerId: 1, clientX: 10, clientY: 10 });
    fireEvent.pointerMove(window, { pointerId: 1, clientX: 40, clientY: 10 });
    expect(scroller.dataset.dragging).toBe('true');

    // IME 组合期 Escape 不应中断拖拽
    window.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', keyCode: 229, bubbles: true, cancelable: true }),
    );
    expect(scroller.dataset.dragging).toBe('true');

    // 正常 Escape 中断拖拽
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(scroller.dataset.dragging).toBeUndefined();
    // 等待拖拽取消挂出的单帧 swallowNextClick 清理完成，避免污染后续用例
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  });

  it('plugin-store setEnvPinned 通过 FIFO pinQueue 串行执行，并发点击不乱序不互覆盖 (C-07)', async () => {
    resetPluginStoreForTests();
    const order: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const setEnvPinned = vi.fn(async (id: string, pinned: boolean) => {
      order.push(`start:${id}:${pinned}`);
      if (id === 'env-1') await firstGate;
      order.push(`end:${id}:${pinned}`);
      return {
        id,
        name: id,
        storagePath: `/tmp/${id}`,
        createdBy: 'human' as const,
        status: 'stopped' as const,
        headed: true,
        order: 0,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        owner: 'none' as const,
        activeSpaceId: 'person' as const,
        spaces: [],
        isPinned: pinned,
      };
    });
    installMockEnvApi({ setEnvPinned });

    const p1 = pluginActions.setEnvPinned('env-1', true);
    const p2 = pluginActions.setEnvPinned('env-2', true);
    await Promise.resolve();
    expect(order).toEqual(['start:env-1:true']);

    releaseFirst();
    await Promise.all([p1, p2]);
    expect(order).toEqual(['start:env-1:true', 'end:env-1:true', 'start:env-2:true', 'end:env-2:true']);
    expect(getPluginSnapshot().settings.pinnedEnvIds).toEqual(['env-1', 'env-2']);
    resetPluginStoreForTests();
  });

  it('settings-registry url-history 文案不再不实声称「非隐私记录」(C-08)', () => {
    const meta = getSettingMeta('browser.url-history');
    expect(meta.description).not.toContain('非隐私记录');
    expect(meta.description).toContain('访问地址');
  });

  it('telemetry-store + StorageInspectorPanel 失败显式展示 cookiesError 与重试，不卡在「正在读取…」(D-07)', async () => {
    resetTelemetryStoreForTests();
    const cookiesMock = vi.fn().mockRejectedValueOnce(new Error('COOKIE_READ_BOOM')).mockResolvedValueOnce([]);
    installMockEnvApi({ cookies: cookiesMock });

    configureTelemetryTarget({
      envId: 'env-c',
      running: true,
      space: 'person',
      inspectorOpen: true,
      inspectorTab: 'events',
    });

    await telemetryActions.readCookies('env-c');
    expect(getTelemetrySnapshot().cookiesError).toContain('COOKIE_READ_BOOM');
    expect(getTelemetrySnapshot().cookiesLoading).toBe(false);

    const onRefresh = vi.fn();
    render(
      <StorageInspectorPanel
        cookies={undefined}
        cookiesError={getTelemetrySnapshot().cookiesError}
        onRefresh={onRefresh}
      />,
    );
    expect(screen.queryByText('正在读取…')).toBeNull();
    expect(document.querySelector('[data-slot="storage-cookies-error"]')?.textContent).toContain('COOKIE_READ_BOOM');
    fireEvent.click(document.querySelector('[data-slot="storage-cookies-retry"]')!);
    expect(onRefresh).toHaveBeenCalledTimes(1);

    // 未加载且非 loading 时正文与顶栏一致显示「尚未读取」
    render(<StorageInspectorPanel cookies={undefined} cookiesLoading={false} onRefresh={onRefresh} />);
    expect(screen.getAllByText('尚未读取').length).toBeGreaterThanOrEqual(2);
    resetTelemetryStoreForTests();
  });

  it('ConsoleInspectorPanel 与 NetworkInspectorPanel 超 120 条显式提示总数，控制台支持单行复制 (D-12)', async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });

    const logs: ConsoleEntry[] = Array.from({ length: 135 }, (_, i) => ({
      id: i + 1,
      level: 'log',
      message: `entry-${i + 1}`,
      line: 1,
      source: 'app.js',
      at: '2026-12-26T00:00:00.000Z',
    }));
    const reqs: NetworkEntry[] = Array.from({ length: 128 }, (_, i) => ({
      id: i + 1,
      method: 'GET',
      url: `https://api.example.com/item/${i + 1}`,
      status: 200,
      resourceType: 'fetch',
      at: '2026-12-26T00:00:00.000Z',
    }));

    render(
      <div>
        <ConsoleInspectorPanel entries={logs} wide />
        <NetworkInspectorPanel entries={reqs} wide />
      </div>,
    );

    expect(document.querySelector('[data-slot="console-truncated-hint"]')?.textContent).toContain('120 / 共 135 条');
    expect(document.querySelector('[data-slot="network-truncated-hint"]')?.textContent).toContain('120 / 共 128 条');

    fireEvent.click(document.querySelector('[data-slot="console-copy-row"]')!);
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith('[log] entry-135 (app.js:1)');
    });
  });

  it('Whistle UI 文件闭合 dirtyGuard、doCaptureLink 环境优先、agentError 与 rulesError (D-02/D-05/D-07)', () => {
    const proxyPage = readFileSync(path.join(REPO_ROOT, 'plugins/whistle/ui/proxy-page.js'), 'utf8');
    expect(proxyPage).toContain('switchToCreatedInstance');
    expect(proxyPage).toContain('dirtyGuard.run(');
    expect(proxyPage).toContain('environmentId: openEnvId');
    expect(proxyPage).not.toContain('onCreated: (created) => created?.storage && setSelectedStorage(created.storage)');
    expect(proxyPage).toMatch(
      /const removed = await run\(\s*\(\) => rpc\.call\('remove',[\s\S]*?if \(removed === null\) return;/,
    );

    const doctor =
      readFileSync(path.join(REPO_ROOT, 'plugins/whistle/ui/traffic-doctor.js'), 'utf8') +
      '\n' +
      readFileSync(path.join(REPO_ROOT, 'plugins/whistle/ui/tab-doctor.js'), 'utf8');
    expect(doctor).toContain('const targetEnvId = environmentId || instance.environmentId;');
    expect(doctor).toContain("'代理状态读取失败', agentError");
    expect(doctor).toMatch(/doctorRes[\s\S]*?: doctorError\s*\? null\s*: h\('p',[\s\S]*?'正在体检…'\)/);

    const inspector = readFileSync(path.join(REPO_ROOT, 'plugins/whistle/ui/inspector.js'), 'utf8');
    expect(inspector).toContain('规则读取失败：${message}');
    expect(inspector).not.toMatch(/\.catch\(\(\) => \{\s*if \(!cancelled\) setRulesView\(null\);\s*\}\)/);
  });

  it('删除 Whistle 实例失败返回 null 时保留脏状态且不重置选中实例 (S1-P1-1)', async () => {
    const proxyPage = readFileSync(path.join(REPO_ROOT, 'plugins/whistle/ui/proxy-page.js'), 'utf8');
    const match = proxyPage.match(
      /confirmLabel:\s*'移除',[\s\S]*?onConfirm:\s*(async \(\) => \{[\s\S]*?setDeleteTarget\(null\);\s*\})/,
    );
    expect(match, 'proxy-page.js 应包含删除确认 onConfirm 处理器').toBeTruthy();

    let dirty = true;
    const dirtyTabsRef = { current: { rules: true, values: false, presets: false } };
    let selectedStorage = 'inst-1';
    let deleteTarget: string | null = 'inst-1';
    const run = vi.fn(async () => null);
    const setSelectedStorage = vi.fn((next: string) => {
      selectedStorage = next;
    });
    const setDeleteTarget = vi.fn((next: string | null) => {
      deleteTarget = next;
    });
    const dirtyGuard = {
      setDirty: vi.fn((next: boolean) => {
        dirty = next;
      }),
    };

    const onConfirm = vm.runInNewContext(`(${match![1]})`, {
      deleteTarget,
      run,
      rpc: { call: async () => null },
      current: { storage: 'inst-1' },
      dirtyTabsRef,
      dirtyGuard,
      setSelectedStorage,
      setDeleteTarget,
    }) as () => Promise<void>;

    await onConfirm();
    expect(run).toHaveBeenCalledTimes(1);
    expect(dirtyTabsRef.current.rules).toBe(true);
    expect(dirty).toBe(true);
    expect(selectedStorage).toBe('inst-1');
    expect(setSelectedStorage).not.toHaveBeenCalled();
    expect(setDeleteTarget).not.toHaveBeenCalled();
  });

  it('非受控 Switch 在 defaultChecked={true} 手动关掉后变更 size 不误弹回 true (S1-P2)', () => {
    const { rerender } = render(<Switch aria-label="测试开关" defaultChecked size="default" />);
    const el = screen.getByRole('switch', { name: '测试开关' });
    expect(el.getAttribute('aria-checked')).toBe('true');

    fireEvent.click(el);
    expect(el.getAttribute('aria-checked')).toBe('false');

    rerender(<Switch aria-label="测试开关" defaultChecked size="sm" />);
    expect(screen.getByRole('switch', { name: '测试开关' }).getAttribute('aria-checked')).toBe('false');
  });

  it('窄舞台 (<520px) 停机态含纯 railPage statusBadge 时允许打开页面工具并仅禁用 find/viewport (S1-P2)', async () => {
    const popupMenu = vi.fn(
      async (_items: Array<{ id?: string; enabled?: boolean }>) => 'railPage:com.test.onlypage:main',
    );
    const onOpenPluginPage = vi.fn();
    installMockEnvApi({ popupMenu });

    const originalRO = globalThis.ResizeObserver;
    let roCallback: ((entries: Array<{ contentRect: { width: number } }>) => void) | undefined;
    globalThis.ResizeObserver = class {
      constructor(cb: typeof roCallback) {
        roCallback = cb;
      }
      observe() {
        roCallback?.([{ contentRect: { width: 420 } }]);
      }
      disconnect() {}
    } as unknown as typeof ResizeObserver;

    try {
      render(
        <TooltipProvider>
          <EnvironmentAddressBar
            envId="env-narrow"
            spaceId="person"
            url=""
            loading={false}
            running={false}
            editable={false}
            canGoBack={false}
            canGoForward={false}
            zoomFactor={1}
            viewportPreset="auto"
            inspectorOpen={false}
            devToolsOpen={false}
            devToolsDock="right"
            pluginStatusBadges={[
              { kind: 'statusBadge', pluginId: 'com.test.onlypage', id: 'badge', title: '仅管理页' },
            ]}
            pluginRailPages={[
              {
                kind: 'railPage',
                pluginId: 'com.test.onlypage',
                id: 'main',
                title: '仅管理页',
                icon: 'Plug',
                component: () => null,
              },
            ]}
            onOpenPluginPage={onOpenPluginPage}
            onNavigate={vi.fn()}
            onResetZoom={vi.fn()}
            onToggleDevTools={vi.fn()}
            onChangeDevToolsDock={vi.fn()}
            onToggleInspector={vi.fn()}
            onOpenFind={vi.fn()}
          />
        </TooltipProvider>,
      );

      const trigger = screen.getByRole('button', { name: '页面工具' }) as HTMLButtonElement;
      expect(trigger.disabled).toBe(false);
      fireEvent.click(trigger);

      await waitFor(() => expect(popupMenu).toHaveBeenCalledTimes(1));
      const items = popupMenu.mock.calls[0]?.[0] ?? [];
      expect(items.find((i) => i.id === 'find')?.enabled).toBe(false);
      expect(items.find((i) => i.id === 'viewport')?.enabled).toBe(false);
      expect(items.find((i) => i.id === 'railPage:com.test.onlypage:main')?.enabled).toBe(true);
      await waitFor(() => expect(onOpenPluginPage).toHaveBeenCalledWith('com.test.onlypage', 'main'));
    } finally {
      globalThis.ResizeObserver = originalRO;
    }
  });
});
