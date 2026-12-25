import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import { SettingsPage, type SettingsSection } from '@/features/settings/settings-page';
import { HONEST_HIBERNATE_SUMMARY } from '@/lib/labels';
import { resetNavigationStoreForTests } from '@/state/navigation-store';
import { refreshPluginsAndSettings } from '@/state/plugin-store';
import type { BuiltinSettingsSection, Environment, SettingsEnvOverride } from '@shared/types';
import { installMockEnvApi } from './setup';

const ALL_BUILTIN_SECTIONS: BuiltinSettingsSection[] = [
  'general',
  'browser',
  'memory',
  'agent',
  'plugins',
  'diagnostics',
];

function makeEnv(id: string): Environment {
  return {
    id,
    name: `测试环境 ${id}`,
    storagePath: `/tmp/${id}`,
    createdBy: 'human',
    status: 'running',
    headed: true,
    order: 0,
    owner: 'none',
    activeSpaceId: 'person',
    spaces: [],
    createdAt: '2026-12-25T00:00:00.000Z',
    updatedAt: '2026-12-25T00:00:00.000Z',
  };
}

function StatefulSettingsHarness({
  initialSection = 'general',
  environments = [makeEnv('env-1')],
  onSectionChangeSpy,
}: {
  initialSection?: SettingsSection;
  environments?: Environment[];
  onSectionChangeSpy?: (section: SettingsSection) => void;
}) {
  const [section, setSection] = useState<SettingsSection>(initialSection);
  return (
    <TooltipProvider>
      <SettingsPage
        section={section}
        onSectionChange={(next) => {
          onSectionChangeSpy?.(next);
          setSection(next);
        }}
        onChanged={vi.fn()}
        onClose={vi.fn()}
        pluginSections={[]}
        pluginErrors={[]}
        plugins={[]}
        environments={environments}
      />
    </TooltipProvider>
  );
}

/** 从真实 DOM 中提取每个 [data-setting-id] 容器自身的标题文本（优先直接标题元素，剥离括号后计数/状态说明）。 */
function extractSettingTitleFromDom(el: HTMLElement): string {
  const id = el.getAttribute('data-setting-id') ?? '';
  if (id === 'memory.overview' || id === 'memory.attribution' || id === 'plugins.manager') {
    return el.querySelector('.sr-only')?.textContent?.trim() ?? '';
  }
  if (id === 'general.update-version') {
    return el.querySelector('[data-slot="item-title"] .sr-only')?.textContent?.trim() ?? '';
  }
  const heading = el.querySelector('h3');
  if (heading && el.contains(heading) && !heading.closest('[data-setting-id]')?.isSameNode(el) === false) {
    const firstSpan = heading.querySelector('span > span');
    const raw = (firstSpan?.textContent ?? heading.textContent ?? '').trim();
    return raw.replace(/（[^）]*）$/u, '').trim();
  }
  const itemTitle = el.querySelector('[data-slot="item-title"]');
  if (itemTitle && itemTitle.closest('[data-setting-id]') === el) {
    const primarySpan = itemTitle.querySelector('span');
    const raw = (primarySpan?.textContent ?? itemTitle.textContent ?? '').trim();
    // 对“高级自定义色板（JSON）（默认 · 深色）”只去掉运行态皮肤后缀，保留稳定标题
    if (id === 'general.skin-customizer') {
      return raw.replace(/（[^）]*·[^）]*）$/u, '').trim();
    }
    return raw.replace(/（\d+）$/u, '').trim();
  }
  const ownLabel = [...el.querySelectorAll('span.font-medium')].find(
    (node) => node.closest('[data-setting-id]') === el,
  );
  return (ownLabel?.textContent ?? '').replace(/（\d+）$/u, '').trim();
}

describe('W3 F13: 设置控件级注册表、跨分区直达高亮、高级块展开与人话文案', () => {
  const originalScrollIntoView = Element.prototype.scrollIntoView;
  let scrollIntoViewSpy: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    resetNavigationStoreForTests();
    scrollIntoViewSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoViewSpy as unknown as typeof Element.prototype.scrollIntoView;
    const overrides: SettingsEnvOverride[] = [
      { setting: 'maxRunning', envVar: 'WARREN_MAX_RUNNING', rawValue: '4', effectiveValue: 4 },
    ];
    installMockEnvApi({
      appUpdateStatus: vi.fn(async () => ({ currentVersion: '1.2.3', available: false })),
      settingsEnvOverrides: vi.fn(async () => overrides),
      memorySnapshot: vi.fn(async () => ({
        capturedAt: '2026-12-25T00:00:00.000Z',
        totalMemoryKb: 512 * 1024,
        systemTotalKb: 16 * 1024 * 1024,
        systemFreeKb: 8 * 1024 * 1024,
        softLimitMb: 6144,
        pressure: 'normal' as const,
        reclaimableMemoryKb: 0,
        breakdown: { environmentsKb: 256 * 1024, pluginsKb: 0, shellKb: 128 * 1024, systemKb: 128 * 1024 },
        counts: {
          totalEnvs: 1,
          runningEnvs: 1,
          dormantEnvs: 0,
          activeTabs: 1,
          sleepingTabs: 0,
          runningPlugins: 0,
          processCount: 2,
        },
        environments: [],
        plugins: [],
        processes: [],
      })),
    });
    await refreshPluginsAndSettings(false);
  });

  afterEach(() => {
    vi.useRealTimers();
    resetNavigationStoreForTests();
    Element.prototype.scrollIntoView = originalScrollIntoView;
  });

  it(
    '反漂移：依次渲染全部 6 个内置分区（含展开高级块），从真实 DOM 提取每个 [data-setting-id] 与标题，全部可搜到并直达聚焦高亮',
    { timeout: 15_000 },
    async () => {
      const overrides: SettingsEnvOverride[] = [
        { setting: 'maxRunning', envVar: 'WARREN_MAX_RUNNING', rawValue: '4', effectiveValue: 4 },
      ];
      const mocks = installMockEnvApi({
        appUpdateStatus: vi.fn(async () => ({ currentVersion: '1.2.3', available: false })),
        settingsEnvOverrides: vi.fn(async () => overrides),
      });
      await refreshPluginsAndSettings(false);

      const discovered: Array<{ section: BuiltinSettingsSection; id: string; title: string }> = [];
      const seenIds = new Set<string>();

      // 第一阶段：逐个渲染全部内置分区并展开所有高级折叠区，从真实 DOM 采集设置项
      for (const sec of ALL_BUILTIN_SECTIONS) {
        const view = render(<StatefulSettingsHarness initialSection={sec} />);
        if (sec === 'general') {
          await waitFor(() => {
            expect(document.querySelector('[data-setting-id="general.env-overrides"]')).not.toBeNull();
          });
          const customizerToggle = document.querySelector<HTMLButtonElement>('[data-slot="skin-customizer-toggle"]')!;
          fireEvent.click(customizerToggle);
          await waitFor(() => {
            expect(document.querySelector('[data-setting-id="general.skin-json"]')).not.toBeNull();
          });
        }
        if (sec === 'memory') {
          const advToggle = document.querySelector<HTMLButtonElement>('[data-slot="memory-advanced-toggle"]')!;
          fireEvent.click(advToggle);
          await waitFor(() => {
            expect(document.querySelector('[data-setting-id="memory.idle-hibernate"]')).not.toBeNull();
          });
        }

        const nodes = [...document.querySelectorAll<HTMLElement>('[data-setting-id]')];
        expect(nodes.length).toBeGreaterThan(0);
        for (const el of nodes) {
          const id = el.getAttribute('data-setting-id')!;
          if (seenIds.has(id)) continue;
          seenIds.add(id);
          const title = extractSettingTitleFromDom(el);
          expect(title, `DOM 控件 ${id} 缺少可提取标题`).not.toBe('');
          discovered.push({ section: sec, id, title });
        }
        view.unmount();
        resetNavigationStoreForTests();
      }

      expect(discovered.length).toBeGreaterThanOrEqual(30);

      // 第二阶段：冷启动直接从 diagnostics 分区开始（不预先访问 general），断言全部 DOM 项（含 general.env-overrides）可搜到并直达
      render(<StatefulSettingsHarness initialSection="diagnostics" />);
      await waitFor(() => {
        expect(mocks.api.settingsEnvOverrides).toHaveBeenCalled();
        expect(document.querySelector('[data-setting-id="general.env-overrides"]')).toBeNull();
      });

      const search = screen.getByRole('textbox', { name: '搜索设置' });
      for (const entry of discovered) {
        fireEvent.change(search, { target: { value: entry.title } });
        const results = [...document.querySelectorAll<HTMLButtonElement>('[data-slot="settings-search-result"]')];
        expect(results.length, `搜索「${entry.title}」（${entry.id}）应命中至少 1 项`).toBeGreaterThanOrEqual(1);

        const exact = results.find((btn) => btn.getAttribute('data-result-id') === entry.id);
        expect(exact, `搜索「${entry.title}」的结果列表应包含 ${entry.id}`).toBeTruthy();

        fireEvent.click(exact!);
        await waitFor(() => {
          const target = document.querySelector<HTMLElement>(`[data-setting-id="${entry.id}"]`);
          expect(target, `点选 ${entry.id} 后目标节点必须挂载`).not.toBeNull();
          expect(target?.getAttribute('data-highlighted'), `${entry.id} 未高亮`).toBe('true');
          const active = document.activeElement;
          expect(
            target?.contains(active) || active === target,
            `${entry.id} 焦点未落入目标节点，当前 activeElement=${active?.tagName}:${active?.getAttribute('data-slot') ?? active?.getAttribute('data-setting-id') ?? active?.className}`,
          ).toBe(true);
        });
      }

      expect(scrollIntoViewSpy).toHaveBeenCalledWith({ block: 'center' });
      expect(mocks.api.setSettings).toHaveBeenCalledTimes(0);

      // 额外校验 4 个含 .sr-only 注册表标题的设置项，使用真实可见文本也能直接搜索命中
      const visibleTextCases: Array<{ query: string; expectedId: string }> = [
        { query: '总内存', expectedId: 'memory.overview' },
        { query: '环境占用', expectedId: 'memory.attribution' },
        { query: '插件管理', expectedId: 'plugins.manager' },
        { query: 'Warren', expectedId: 'general.update-version' },
      ];
      for (const tc of visibleTextCases) {
        fireEvent.change(search, { target: { value: tc.query } });
        expect(
          document.querySelector(`[data-slot="settings-search-result"][data-result-id="${tc.expectedId}"]`),
          `真实可见文本「${tc.query}」应命中 ${tc.expectedId}`,
        ).not.toBeNull();
      }
    },
  );

  it('冷启动初始停留在 diagnostics 分区时直接输入 WARREN_MAX_RUNNING 即可命中并直达 general.env-overrides', async () => {
    const overrides: SettingsEnvOverride[] = [
      { setting: 'maxRunning', envVar: 'WARREN_MAX_RUNNING', rawValue: '4', effectiveValue: 4 },
    ];
    const mocks = installMockEnvApi({
      settingsEnvOverrides: vi.fn(async () => overrides),
    });
    await refreshPluginsAndSettings(false);

    render(<StatefulSettingsHarness initialSection="diagnostics" />);
    await waitFor(() => {
      expect(mocks.api.settingsEnvOverrides).toHaveBeenCalledTimes(1);
    });
    expect(document.querySelector('[data-setting-id="general.env-overrides"]')).toBeNull();

    const search = screen.getByRole('textbox', { name: '搜索设置' });
    fireEvent.change(search, { target: { value: 'WARREN_MAX_RUNNING' } });

    await waitFor(() => {
      expect(
        document.querySelector('[data-slot="settings-search-result"][data-result-id="general.env-overrides"]'),
      ).not.toBeNull();
    });

    fireEvent.click(
      document.querySelector<HTMLButtonElement>(
        '[data-slot="settings-search-result"][data-result-id="general.env-overrides"]',
      )!,
    );
    await waitFor(() => {
      const target = document.querySelector<HTMLElement>('[data-setting-id="general.env-overrides"]');
      expect(target).not.toBeNull();
      expect(target?.getAttribute('data-highlighted')).toBe('true');
      expect(target?.contains(document.activeElement) || document.activeElement === target).toBe(true);
    });
  });

  it('高频别名直达：更新/检查更新/自动检查/控制权/租约/Lease/休眠/自定义色板全部跨分区命中展开，且零写入 IPC', async () => {
    const mocks = installMockEnvApi({
      appUpdateStatus: vi.fn(async () => ({ currentVersion: '1.2.3', available: false })),
    });
    await refreshPluginsAndSettings(false);

    const cases: Array<{ start: BuiltinSettingsSection; query: string; expectedId: string; expectedSection: string }> =
      [
        { start: 'diagnostics', query: '更新', expectedId: 'general.updates', expectedSection: 'general' },
        { start: 'browser', query: '检查更新', expectedId: 'general.updates', expectedSection: 'general' },
        { start: 'memory', query: '自动检查', expectedId: 'general.update-interval', expectedSection: 'general' },
        { start: 'general', query: '控制权', expectedId: 'agent.control-policy', expectedSection: 'agent' },
        { start: 'general', query: '租约', expectedId: 'agent.lease-ttl', expectedSection: 'agent' },
        { start: 'diagnostics', query: 'Lease', expectedId: 'agent.lease-ttl', expectedSection: 'agent' },
        { start: 'general', query: '休眠', expectedId: 'memory.idle-hibernate', expectedSection: 'memory' },
        { start: 'agent', query: '自定义色板', expectedId: 'general.skin-customizer', expectedSection: 'general' },
        { start: 'agent', query: '配色 JSON', expectedId: 'general.skin-json', expectedSection: 'general' },
      ];

    for (const tc of cases) {
      const sectionSpy = vi.fn();
      const view = render(<StatefulSettingsHarness initialSection={tc.start} onSectionChangeSpy={sectionSpy} />);
      const search = screen.getByRole('textbox', { name: '搜索设置' });
      fireEvent.change(search, { target: { value: tc.query } });

      const option = document.querySelector<HTMLButtonElement>(
        `[data-slot="settings-search-result"][data-result-id="${tc.expectedId}"]`,
      );
      expect(option, `从 ${tc.start} 搜索「${tc.query}」必须出现 ${tc.expectedId}`).not.toBeNull();

      fireEvent.click(option!);
      await waitFor(() => {
        const target = document.querySelector<HTMLElement>(`[data-setting-id="${tc.expectedId}"]`);
        expect(target).not.toBeNull();
        expect(target?.getAttribute('data-highlighted')).toBe('true');
        expect(target?.contains(document.activeElement) || document.activeElement === target).toBe(true);
      });

      // 校验高级折叠区已自动展开
      if (tc.expectedId === 'memory.idle-hibernate') {
        expect(document.querySelector('[data-slot="memory-advanced-toggle"]')?.getAttribute('aria-expanded')).toBe(
          'true',
        );
      }
      if (tc.expectedId === 'general.skin-customizer' || tc.expectedId === 'general.skin-json') {
        expect(document.querySelector('[data-slot="skin-customizer-toggle"]')?.getAttribute('aria-expanded')).toBe(
          'true',
        );
      }

      if (tc.start !== tc.expectedSection) {
        expect(sectionSpy).toHaveBeenCalledWith(tc.expectedSection);
      }

      // 按 Escape 清空搜索并切回原分区
      fireEvent.keyDown(window, { key: 'Escape', bubbles: true });
      await waitFor(() => {
        const blocker = document.querySelector(
          '[role="dialog"], [role="alertdialog"], [data-slot="select-content"][data-open], [role="listbox"][data-open]:not([data-inline-results="true"]), [role="menu"][data-open], [data-popup-open]',
        );
        expect(
          (search as HTMLInputElement).value,
          `query=${tc.query} blocker=${blocker?.outerHTML?.slice(0, 220)}`,
        ).toBe('');
        const activeTab = document.querySelector('[data-slot="settings-page"] [role="tab"][aria-selected="true"]');
        expect(activeTab?.getAttribute('data-settings-section')).toBe(tc.start);
      });

      view.unmount();
      resetNavigationStoreForTests();
    }

    expect(mocks.api.setSettings).toHaveBeenCalledTimes(0);
  });

  it('键盘上下箭头 + Enter 直达 + Escape 恢复原分区与 scrollTop + aria-live 计数播报 + 0 匹配清空按钮', async () => {
    const mocks = installMockEnvApi();
    await refreshPluginsAndSettings(false);

    render(<StatefulSettingsHarness initialSection="diagnostics" />);
    const scroller = document.querySelector<HTMLDivElement>('[data-slot="settings-page"] .overflow-y-auto.px-8')!;
    Object.defineProperty(scroller, 'scrollTop', { value: 240, writable: true, configurable: true });

    const search = screen.getByRole('textbox', { name: '搜索设置' });
    const countRegion = document.querySelector('[data-slot="settings-search-count"]')!;
    expect(countRegion.getAttribute('aria-live')).toBe('polite');

    // 输入「更新」，检查播报计数
    fireEvent.change(search, { target: { value: '更新' } });
    expect(countRegion.textContent).toMatch(/匹配 [1-9]\d* 项/);

    // ArrowDown 切换选中项，ArrowUp 切回
    const results = [...document.querySelectorAll<HTMLButtonElement>('[data-slot="settings-search-result"]')];
    expect(results.length).toBeGreaterThanOrEqual(2);
    expect(results[0]?.getAttribute('aria-selected')).toBe('true');

    fireEvent.keyDown(search, { key: 'ArrowDown' });
    expect(results[1]?.getAttribute('aria-selected')).toBe('true');

    fireEvent.keyDown(search, { key: 'ArrowUp' });
    expect(results[0]?.getAttribute('aria-selected')).toBe('true');

    const firstId = results[0]!.getAttribute('data-result-id')!;
    fireEvent.keyDown(search, { key: 'Enter' });

    await waitFor(() => {
      const target = document.querySelector<HTMLElement>(`[data-setting-id="${firstId}"]`);
      expect(target?.getAttribute('data-highlighted')).toBe('true');
    });

    // 模拟滚动偏移变化后按 Escape 恢复原分区与 scrollTop=240
    scroller.scrollTop = 900;
    fireEvent.keyDown(window, { key: 'Escape', bubbles: true });
    await waitFor(() => {
      const activeTab = document.querySelector('[data-slot="settings-page"] [role="tab"][aria-selected="true"]');
      expect(activeTab?.getAttribute('data-settings-section')).toBe('diagnostics');
      expect(scroller.scrollTop).toBe(240);
    });

    // 0 匹配播报 + 一键「清空搜索」
    fireEvent.change(search, { target: { value: '___绝对不存在的设置词___' } });
    expect(countRegion.textContent).toBe('匹配 0 项');
    const resetBtns = screen.getAllByRole('button', { name: '清空搜索' });
    const emptyStateResetBtn = resetBtns.find((btn) => btn.getAttribute('data-slot') !== 'icon-button')!;
    expect(emptyStateResetBtn).toBeTruthy();
    fireEvent.click(emptyStateResetBtn);
    expect((search as HTMLInputElement).value).toBe('');
    expect(mocks.api.setSettings).toHaveBeenCalledTimes(0);
  });

  it('快速连续点选多条结果时仅最新一条保持高亮并获得焦点，且 2.4s 后高亮自动褪去', async () => {
    installMockEnvApi();
    await refreshPluginsAndSettings(false);

    render(<StatefulSettingsHarness initialSection="diagnostics" />);
    const search = screen.getByRole('textbox', { name: '搜索设置' });
    fireEvent.change(search, { target: { value: '更新' } });

    const btnA = document.querySelector<HTMLButtonElement>(
      '[data-slot="settings-search-result"][data-result-id="general.updates"]',
    )!;
    const btnB = document.querySelector<HTMLButtonElement>(
      '[data-slot="settings-search-result"][data-result-id="general.update-interval"]',
    )!;

    vi.useFakeTimers();
    fireEvent.click(btnA);
    fireEvent.click(btnB);

    await act(async () => {
      await Promise.resolve();
    });

    const targetA = document.querySelector<HTMLElement>('[data-setting-id="general.updates"]')!;
    const targetB = document.querySelector<HTMLElement>('[data-setting-id="general.update-interval"]')!;
    expect(targetA.getAttribute('data-highlighted')).toBeNull();
    expect(targetB.getAttribute('data-highlighted')).toBe('true');
    expect(targetB.contains(document.activeElement) || document.activeElement === targetB).toBe(true);

    await act(async () => {
      vi.advanceTimersByTime(2500);
    });
    expect(targetB.getAttribute('data-highlighted')).toBeNull();
  });

  it('文案去工程师黑话并完整保留 W2 诚实休眠边界提示', async () => {
    installMockEnvApi();
    await refreshPluginsAndSettings(false);

    const view1 = render(<StatefulSettingsHarness initialSection="general" />);
    expect(document.body.textContent).not.toContain('基础 Token 统一锁定');
    expect(document.body.textContent).not.toContain('结构规范锁定');
    expect(document.body.textContent).not.toContain('停止 300ms 后自动落盘');
    expect(screen.getByText(/高级自定义色板（JSON）/)).toBeTruthy();
    view1.unmount();
    resetNavigationStoreForTests();

    const view2 = render(<StatefulSettingsHarness initialSection="agent" />);
    expect(screen.getByText('允许 AI 何时接管页面操作')).toBeTruthy();
    expect(screen.getByText('单次操作可保留控制权多久')).toBeTruthy();
    expect(document.body.textContent).not.toContain('控制权审批门控');
    expect(document.body.textContent).not.toContain('Agent Lease 默认租约时长');
    view2.unmount();
    resetNavigationStoreForTests();

    render(<StatefulSettingsHarness initialSection="memory" />);
    expect(document.body.textContent).toContain(HONEST_HIBERNATE_SUMMARY);
  });
});
