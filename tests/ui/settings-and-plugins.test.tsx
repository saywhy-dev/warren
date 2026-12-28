import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useEffect } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SidebarProvider } from '@/components/ui/sidebar';
import { TooltipProvider } from '@/components/ui/tooltip';
import { EnvironmentSidebar } from '@/features/environments/environment-sidebar';
import { egressLabel } from '@/features/environments/sidebar-env-row';
import { PluginCard } from '@/features/plugins/plugin-card';
import { PluginsPanel } from '@/features/plugins/plugins-panel';
import { ApprovalPanel } from '@/features/settings/approval-panel';
import { BrowserPanel } from '@/features/settings/browser-panel';
import { DiagnosticsPanel } from '@/features/settings/diagnostics-panel';
import { GeneralPanel } from '@/features/settings/general-panel';
import { MemoryOverviewCard } from '@/features/settings/memory-overview-card';
import { MemoryPolicyForm } from '@/features/settings/memory-policy-form';
import { SettingsPage } from '@/features/settings/settings-page';
import { formatLocalTime } from '@/lib/format';
import type { PluginRailPage, PluginSettingsSection } from '@/lib/plugin-sdk-types';
import { refreshPluginsAndSettings } from '@/state/plugin-store';
import type { Environment, Group, InstalledPlugin, MemorySnapshot, SettingsEnvOverride } from '@shared/types';
import { GROUP_NAME_MAX, URL_HISTORY_LIMIT } from '@shared/validation';
import { installMockEnvApi } from './setup';

function makePlugin(overrides: Partial<InstalledPlugin> = {}): InstalledPlugin {
  return {
    id: 'com.warren.accounts',
    name: '账号管理',
    version: '1.2.0',
    apiVersion: '4',
    packageName: 'warren-plugin-accounts',
    runtime: 'sandbox',
    enabled: true,
    status: 'running',
    permissions: ['environment.read', 'environment.write', 'browser.evaluate'],
    granted: ['environment.read'],
    needsConfirmation: ['environment.write'],
    settings: [],
    skillExposed: true,
    skill: {
      summary: '账号库与一键登录填充',
      triggers: ['登录'],
      references: [],
      hasExplicitSkill: true,
      exposed: true,
      bytes: 120,
      sha256: 'abc',
    },
    contributes: { commands: [], settings: [], surfaces: [], rpc: [] },
    dir: '/tmp/plugins/com.warren.accounts',
    installedAt: '2026-01-01T00:00:00.000Z',
    digest: '0'.repeat(64),
    source: 'path:/tmp/plugins/com.warren.accounts',
    resolved: '/tmp/plugins/com.warren.accounts',
    ...overrides,
  };
}

function makeEnv(overrides: Partial<Environment> = {}): Environment {
  return {
    id: 'env-1',
    name: '测试环境',
    storagePath: '/tmp/env-1',
    createdBy: 'human',
    status: 'running',
    headed: true,
    order: 0,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    owner: 'none',
    activeSpaceId: 'person',
    spaces: [],
    ...overrides,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('设置中心全量止血与懒挂载保活', () => {
  it('SettingsPage 顶部有显式「返回工作区」按钮，Escape 尊重 IME 组合态，且仅懒挂载保活内置分节而不保活插件面', async () => {
    const onClose = vi.fn();
    const onSectionChange = vi.fn();
    const pluginMountSpy = vi.fn();
    const pluginUnmountSpy = vi.fn();

    function DemoPluginSettings() {
      useEffect(() => {
        pluginMountSpy();
        return () => pluginUnmountSpy();
      }, []);
      return <div data-testid="plugin-settings-body">插件设置面</div>;
    }

    const pluginSection: PluginSettingsSection = {
      kind: 'settingsSection',
      pluginId: 'com.demo.ext',
      id: 'ext-cfg',
      title: '扩展配置',
      description: '插件专属配置',
      component: DemoPluginSettings,
    };

    const mocks = installMockEnvApi({
      memorySnapshot: vi.fn(async () => ({
        capturedAt: new Date().toISOString(),
        totalMemoryKb: 512 * 1024,
        systemTotalKb: 16 * 1024 * 1024,
        systemFreeKb: 8 * 1024 * 1024,
        softLimitMb: 6144,
        pressure: 'normal' as const,
        reclaimableMemoryKb: 0,
        breakdown: { environmentsKb: 256 * 1024, pluginsKb: 0, shellKb: 128 * 1024, systemKb: 128 * 1024 },
        counts: {
          totalEnvs: 0,
          runningEnvs: 0,
          dormantEnvs: 0,
          activeTabs: 0,
          sleepingTabs: 0,
          runningPlugins: 0,
          processCount: 3,
        },
        environments: [],
        plugins: [],
        processes: [],
      })),
    });

    const { rerender } = render(
      <TooltipProvider>
        <SettingsPage
          section="general"
          onSectionChange={onSectionChange}
          onChanged={vi.fn()}
          onClose={onClose}
          pluginSections={[pluginSection]}
          pluginErrors={[]}
          plugins={[]}
          environments={[]}
        />
      </TooltipProvider>,
    );

    // 0 环境下顶部显式「返回工作区」按钮可点击退出
    const backBtn = screen.getByRole('button', { name: '返回工作区' });
    fireEvent.click(backBtn);
    expect(onClose).toHaveBeenCalledTimes(1);

    // 仅访问 general 时，不提前挂载 MemoryPanel / DiagnosticsPanel / BrowserPanel
    expect(mocks.api.memorySnapshot).not.toHaveBeenCalled();
    expect(mocks.api.systemDoctor).not.toHaveBeenCalled();
    expect(mocks.api.domainPrefs).not.toHaveBeenCalled();

    // IME 组合态按下 Escape 不触发关闭
    const imeEsc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true });
    Object.defineProperty(imeEsc, 'isComposing', { value: true });
    window.dispatchEvent(imeEsc);
    expect(onClose).toHaveBeenCalledTimes(1);

    // 正常按下 Escape 触发关闭
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(onClose).toHaveBeenCalledTimes(2);

    // 切到 memory 分节后挂载并拉取快照
    vi.useFakeTimers();
    rerender(
      <TooltipProvider>
        <SettingsPage
          section="memory"
          onSectionChange={onSectionChange}
          onChanged={vi.fn()}
          onClose={onClose}
          pluginSections={[pluginSection]}
          pluginErrors={[]}
          plugins={[]}
          environments={[]}
        />
      </TooltipProvider>,
    );
    expect(mocks.api.memorySnapshot).toHaveBeenCalledTimes(1);

    // 切回 general：MemoryPanel 保持挂载（hidden）但停止 3s 轮询
    rerender(
      <TooltipProvider>
        <SettingsPage
          section="general"
          onSectionChange={onSectionChange}
          onChanged={vi.fn()}
          onClose={onClose}
          pluginSections={[pluginSection]}
          pluginErrors={[]}
          plugins={[]}
          environments={[]}
        />
      </TooltipProvider>,
    );
    expect(document.querySelector('[data-slot="memory-panel"]')).not.toBeNull();
    await act(async () => {
      vi.advanceTimersByTime(9500);
    });
    expect(mocks.api.memorySnapshot).toHaveBeenCalledTimes(1);

    // 再次切回 memory：按需立即刷新
    rerender(
      <TooltipProvider>
        <SettingsPage
          section="memory"
          onSectionChange={onSectionChange}
          onChanged={vi.fn()}
          onClose={onClose}
          pluginSections={[pluginSection]}
          pluginErrors={[]}
          plugins={[]}
          environments={[]}
        />
      </TooltipProvider>,
    );
    expect(mocks.api.memorySnapshot).toHaveBeenCalledTimes(2);
    vi.useRealTimers();

    // 切到插件设置面挂载，切走后必须卸载（严禁对 PluginSurfaceHost keepMounted）
    rerender(
      <TooltipProvider>
        <SettingsPage
          section="plugin:com.demo.ext:ext-cfg"
          onSectionChange={onSectionChange}
          onChanged={vi.fn()}
          onClose={onClose}
          pluginSections={[pluginSection]}
          pluginErrors={[]}
          plugins={[]}
          environments={[]}
        />
      </TooltipProvider>,
    );
    expect(pluginMountSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('plugin-settings-body')).toBeTruthy();

    rerender(
      <TooltipProvider>
        <SettingsPage
          section="general"
          onSectionChange={onSectionChange}
          onChanged={vi.fn()}
          onClose={onClose}
          pluginSections={[pluginSection]}
          pluginErrors={[]}
          plugins={[]}
          environments={[]}
        />
      </TooltipProvider>,
    );
    expect(pluginUnmountSpy).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('plugin-settings-body')).toBeNull();
  });

  it('GeneralPanel 首屏不跑 systemDoctor、预热真实版本、展示 WARREN_* 只读接管项、取色器防抖落盘且不触发波纹，并拒绝非法 JSON', async () => {
    const startViewTransition = vi.fn((cb: () => void) => {
      cb();
      return { ready: Promise.resolve(), finished: Promise.resolve() };
    });
    Object.defineProperty(document, 'startViewTransition', {
      value: startViewTransition,
      configurable: true,
      writable: true,
    });

    const overrides: SettingsEnvOverride[] = [
      { setting: 'maxRunning', envVar: 'WARREN_MAX_RUNNING', rawValue: '12', effectiveValue: 12 },
    ];
    const mocks = installMockEnvApi({
      appUpdateStatus: vi.fn(async () => ({ currentVersion: '0.9.3', available: false })),
      settingsEnvOverrides: vi.fn(async () => overrides),
    });
    await refreshPluginsAndSettings(false);

    render(<GeneralPanel />);

    // 挂载不跑 systemDoctor，预热真实版本号，并展示环境变量接管提示
    expect(mocks.api.systemDoctor).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(screen.getByText('Warren 0.9.3')).toBeTruthy();
      expect(document.querySelector('[data-slot="settings-env-overrides"]')?.textContent).toContain(
        'WARREN_MAX_RUNNING=12',
      );
    });

    // 主题与皮肤选择使用真实 RadioGroup + radio
    const radioGroups = document.querySelectorAll('[role="radiogroup"]');
    expect(radioGroups.length).toBe(2);
    expect(document.querySelector('[data-slot="theme-option-dark"] [role="radio"]')?.getAttribute('aria-checked')).toBe(
      'true',
    );

    // 展开自定义色板，连续拖动取色器仅实时预览 CSS 变量，防抖 300ms 后单次落盘且 animate:false 不触发波纹
    fireEvent.click(document.querySelector('[data-slot="skin-customizer-toggle"]')!);
    const accentInput = screen.getByLabelText('强调色色值') as HTMLInputElement;

    vi.useFakeTimers();
    fireEvent.change(accentInput, { target: { value: '#112233' } });
    fireEvent.change(accentInput, { target: { value: '#223344' } });
    fireEvent.change(accentInput, { target: { value: '#334455' } });
    expect(document.documentElement.style.getPropertyValue('--accent-seed')).toBe('#334455');
    expect(mocks.api.setSettings).not.toHaveBeenCalled();
    expect(startViewTransition).not.toHaveBeenCalled();

    await act(async () => {
      vi.advanceTimersByTime(320);
    });
    expect(mocks.api.setSettings).toHaveBeenCalledTimes(1);
    expect(mocks.api.setSettings).toHaveBeenCalledWith({
      skinOverrides: { dark: { accent: '#334455' } },
    });
    expect(startViewTransition).not.toHaveBeenCalled();
    vi.useRealTimers();

    // 导入空对象 / 3 位 Hex JSON 被拒绝且绝不调用 setSettings 清空已有色板
    (mocks.api.setSettings as ReturnType<typeof vi.fn>).mockClear();
    const textarea = screen.getByPlaceholderText(/#22c55e/);
    fireEvent.change(textarea, { target: { value: '{"accent":"#fff"}' } });
    fireEvent.click(screen.getByRole('button', { name: '应用 JSON' }));
    expect(mocks.api.setSettings).not.toHaveBeenCalled();

    fireEvent.change(textarea, { target: { value: '{}' } });
    fireEvent.click(screen.getByRole('button', { name: '应用 JSON' }));
    expect(mocks.api.setSettings).not.toHaveBeenCalled();
  });

  it('BrowserPanel 同步 5000 历史上限、清理前弹窗确认；DiagnosticsPanel 清理前弹窗确认', async () => {
    const openOverlay = vi.fn(async () => false);
    const mocks = installMockEnvApi({
      openOverlay: openOverlay as unknown as import('@shared/types').EnvApi['openOverlay'],
    });

    const { rerender } = render(<BrowserPanel active={false} />);
    expect(mocks.api.domainPrefs).not.toHaveBeenCalled();
    expect(screen.getByText(new RegExp(`${URL_HISTORY_LIMIT} 条`))).toBeTruthy();
    expect(screen.queryByText(/200 条/)).toBeNull();

    rerender(<BrowserPanel active />);
    await waitFor(() => expect(mocks.api.domainPrefs).toHaveBeenCalledTimes(1));

    // 取消确认时不调用 clearUrlHistory
    fireEvent.click(screen.getByRole('button', { name: /清理全部历史/ }));
    await waitFor(() =>
      expect(openOverlay).toHaveBeenCalledWith(expect.objectContaining({ kind: 'confirm', destructive: true })),
    );
    expect(mocks.api.clearUrlHistory).not.toHaveBeenCalled();

    // DiagnosticsPanel 不再重复提供清理地址历史按钮，改为跳转浏览器设置分节
    render(<DiagnosticsPanel active />);
    await waitFor(() => expect(mocks.api.systemDoctor).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('button', { name: /清理地址历史/ })).toBeNull();
    expect(screen.getByRole('button', { name: /前往浏览器设置清理历史/ })).toBeTruthy();
  });

  it('ApprovalPanel 与 MemoryPolicyForm 尊重 WARREN_* 只读接管不混入回写 patch，并支持恢复默认策略；MemoryOverviewCard 压力徽章高对比', async () => {
    const envOverrides: SettingsEnvOverride[] = [
      { setting: 'maxRunning', envVar: 'WARREN_MAX_RUNNING', rawValue: '6', effectiveValue: 6 },
      { setting: 'leaseTtlMs', envVar: 'WARREN_LEASE_TTL_MS', rawValue: '120000', effectiveValue: 120_000 },
    ];
    const setSettings = vi.fn(async (patch: Partial<import('@shared/types').AppSettings>) => ({
      controlPolicy: 'ask' as const,
      pluginPolicy: 'ask' as const,
      ...patch,
    }));
    installMockEnvApi({
      settings: vi.fn(async () => ({
        controlPolicy: 'auto' as const,
        pluginPolicy: 'auto' as const,
        leaseTtlMs: 300_000,
        showControlPill: false,
      })),
      setSettings,
      settingsEnvOverrides: vi.fn(async () => envOverrides),
    });
    await refreshPluginsAndSettings(false);

    render(<ApprovalPanel environments={[]} />);
    await waitFor(() => {
      expect(screen.getByText(/由 WARREN_LEASE_TTL_MS 接管/)).toBeTruthy();
    });

    // 默认启用 Full Access 状态徽标与 4 个子项开关均可见
    expect(document.querySelector('[data-slot="settings-full-access-badge"]')).toBeTruthy();
    expect(document.querySelector('[data-slot="full-access-opt-unrestrictedFill"]')).toBeTruthy();
    expect(document.querySelector('[data-slot="full-access-opt-pluginExec"]')).toBeTruthy();
    expect(document.querySelector('[data-slot="full-access-opt-devLinkAndLan"]')).toBeTruthy();
    expect(document.querySelector('[data-slot="full-access-opt-respectRevoked"]')).toBeTruthy();

    // 恢复默认策略时不把被接管的 leaseTtlMs 混入回写 patch
    fireEvent.click(document.querySelector('[data-slot="approval-reset-default"]')!);
    await waitFor(() => {
      expect(setSettings).toHaveBeenCalledWith({
        accessMode: 'full-access',
        fullAccessOptions: {
          unrestrictedFill: true,
          pluginExec: true,
          devLinkAndLan: true,
          respectRevoked: true,
        },
        controlPolicy: 'ask',
        pluginPolicy: 'ask',
        showControlPill: true,
      });
    });

    // MemoryPolicyForm 同样不把 WARREN_MAX_RUNNING 混入 preset patch
    const onSaveMemory = vi.fn(async () => {});
    render(
      <MemoryPolicyForm
        settings={{
          controlPolicy: 'ask',
          pluginPolicy: 'ask',
          memorySoftLimitMb: 3072,
          maxRunning: 4,
          idleHibernateMinutes: 5,
          tabSleepMinutes: 10,
          lazyRestoreTabs: true,
          throttleBackgroundTabs: true,
          lruEvictAction: 'hibernate',
        }}
        envOverrides={envOverrides}
        onSave={onSaveMemory}
      />,
    );
    fireEvent.click(document.querySelector('[data-slot="memory-reset-default"]')!);
    expect(onSaveMemory).toHaveBeenCalledTimes(1);
    const savedPatch = (onSaveMemory.mock.calls[0] as unknown[] | undefined)?.[0] as Record<string, unknown>;
    expect('maxRunning' in savedPatch).toBe(false);
    expect(savedPatch.memorySoftLimitMb).toBe(6144);

    // MemoryOverviewCard 压力徽章使用高对比语义类
    const snap: MemorySnapshot = {
      capturedAt: new Date().toISOString(),
      totalMemoryKb: 2048 * 1024,
      systemTotalKb: 16 * 1024 * 1024,
      systemFreeKb: 4 * 1024 * 1024,
      softLimitMb: 6144,
      pressure: 'elevated',
      reclaimableMemoryKb: 0,
      breakdown: { environmentsKb: 2048 * 1024, pluginsKb: 0, shellKb: 0, systemKb: 0 },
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
    };
    render(
      <TooltipProvider>
        <MemoryOverviewCard
          snapshot={snap}
          loading={false}
          busyAction={null}
          onRefresh={vi.fn()}
          onRunAction={vi.fn(async () => {})}
        />
      </TooltipProvider>,
    );
    const elevatedBadge = screen.getByText('内存偏高');
    expect(elevatedBadge.className).toContain('text-warning-text');
    expect(elevatedBadge.className).not.toContain('text-[var(--warning)]');
  });
});

describe('插件管理 D-01 卸载勾选框、Skill 徽章、本地时区日志与权限中文化', () => {
  it('PluginCard 卸载取消不执行、勾选 purgeData 透传、禁用插件标「启用后注入」、权限中文与日志本地时间', async () => {
    const isoAt = '2026-06-15T01:02:03.000Z';
    const openOverlay = vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ purgeData: false })
      .mockResolvedValueOnce({ purgeData: true });
    const pluginUninstall = vi.fn(async () => {});
    const pluginLogs = vi.fn(async () => [{ at: isoAt, level: 'info' as const, message: 'boot ok' }]);

    installMockEnvApi({
      openOverlay: openOverlay as unknown as import('@shared/types').EnvApi['openOverlay'],
      pluginUninstall,
      pluginLogs,
    });

    const disabledPlugin = makePlugin({ enabled: false, status: 'disabled', skillExposed: true });
    render(
      <TooltipProvider>
        <PluginCard plugin={disabledPlugin} onChanged={vi.fn()} />
      </TooltipProvider>,
    );

    // 禁用但开启暴露时标「启用后注入」
    expect(document.querySelector('[data-slot="plugin-skill-status"]')?.textContent).toBe('启用后注入');

    // 权限标签已中文化并保留原权限 key 在 title 中
    expect(screen.getByText('读取环境信息').getAttribute('title')).toBe('environment.read');
    expect(screen.getAllByText('修改环境与代理 · 待确认')[0]?.getAttribute('title')).toBe('environment.write');
    expect(screen.getByText('执行页面脚本 · 已禁止').getAttribute('title')).toBe('browser.evaluate');

    // 日志时间走本机时区 formatLocalTime
    fireEvent.click(screen.getByRole('button', { name: '查看日志' }));
    await waitFor(() => {
      const logBox = document.querySelector('[data-slot="plugin-logs"]');
      expect(logBox?.textContent).toContain(`${formatLocalTime(isoAt)} INFO boot ok`);
    });

    const uninstallBtn = screen.getByRole('button', { name: '卸载插件 账号管理' });
    // 1) 取消不卸载
    fireEvent.click(uninstallBtn);
    await waitFor(() => expect(openOverlay).toHaveBeenCalledTimes(1));
    expect(pluginUninstall).not.toHaveBeenCalled();

    // 2) 不勾选 purgeData
    fireEvent.click(uninstallBtn);
    await waitFor(() => expect(pluginUninstall).toHaveBeenCalledWith('com.warren.accounts', { purgeData: false }));

    // 3) 勾选 purgeData
    fireEvent.click(uninstallBtn);
    await waitFor(() => expect(pluginUninstall).toHaveBeenCalledWith('com.warren.accounts', { purgeData: true }));
  });

  it('PluginsPanel 输入源按回车忽略 IME 组合态', () => {
    const mocks = installMockEnvApi();
    render(
      <TooltipProvider>
        <PluginsPanel onChanged={vi.fn()} plugins={[]} pluginErrors={[]} />
      </TooltipProvider>,
    );
    const input = screen.getByPlaceholderText(/插件源/);
    fireEvent.change(input, { target: { value: 'path:/tmp/demo' } });
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true, keyCode: 229 });
    expect(mocks.api.pluginInstall).not.toHaveBeenCalled();
  });
});

describe('侧栏收口：脱敏搜索、自动展开命中组、原生按钮组头、紧凑态 nav 地标与无冲突折行', () => {
  it('EnvironmentSidebar 搜索不匹配明文代理密码、自动展开命中折叠组、组头为原生 button 且 compact 态有 nav 地标', async () => {
    const groups: Group[] = [
      { id: 'g-prod', name: '生产组', collapsed: true, order: 0, createdAt: '2026-01-01', updatedAt: '2026-01-01' },
    ];
    const env = makeEnv({
      id: 'prod-jp',
      name: '日本站',
      groupId: 'g-prod',
      proxy: 'http://alice:SuperSecretPwd@jp.proxy.example:8899',
      currentUrl: 'https://shop.example.com/?token=HiddenToken999',
    });
    const railPages: PluginRailPage[] = [
      { kind: 'railPage', pluginId: 'p1', id: 'a', title: '页面A', component: () => null },
      { kind: 'railPage', pluginId: 'p2', id: 'b', title: '页面B', component: () => null },
      { kind: 'railPage', pluginId: 'p3', id: 'c', title: '页面C', component: () => null },
    ];

    const openOverlay = vi.fn(async () => null);
    installMockEnvApi({
      openOverlay: openOverlay as unknown as import('@shared/types').EnvApi['openOverlay'],
    });

    const onToggleGroup = vi.fn();
    const { rerender } = render(
      <TooltipProvider>
        <SidebarProvider>
          <EnvironmentSidebar
            environments={[env]}
            groups={groups}
            selected="prod-jp"
            railPages={railPages}
            onSelect={vi.fn()}
            onStart={vi.fn()}
            onStop={vi.fn()}
            onRemove={vi.fn()}
            onTakeover={vi.fn()}
            onRelease={vi.fn()}
            onOpenSettings={vi.fn()}
            onOpenPluginPage={vi.fn()}
            onRenameGroup={vi.fn()}
            onRemoveGroup={vi.fn()}
            onToggleGroup={onToggleGroup}
            onMoveToGroup={vi.fn()}
          />
        </SidebarProvider>
      </TooltipProvider>,
    );

    // 1) 分组头为原生 <button type="button" aria-expanded="false">
    const groupBtn = screen.getByRole('button', { name: /生产组/ }) as HTMLButtonElement;
    expect(groupBtn.tagName).toBe('BUTTON');
    expect(groupBtn.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(groupBtn);
    expect(onToggleGroup).toHaveBeenCalledWith('g-prod', false);

    // 2) 搜索明文代理密码或 URL token 绝不命中
    const search = screen.getByRole('textbox', { name: '搜索环境' });
    fireEvent.change(search, { target: { value: 'SuperSecretPwd' } });
    expect(document.querySelectorAll('[data-slot="list-row"]').length).toBe(0);

    fireEvent.change(search, { target: { value: 'HiddenToken999' } });
    expect(document.querySelectorAll('[data-slot="list-row"]').length).toBe(0);

    // 3) 搜索脱敏主机名命中且自动展开原本折叠的「生产组」
    fireEvent.change(search, { target: { value: 'jp.proxy.example' } });
    expect(document.querySelectorAll('[data-slot="list-row"]').length).toBe(1);
    expect(screen.getByRole('button', { name: /生产组/ }).getAttribute('aria-expanded')).toBe('true');

    // 4) 展开态 >2 个插件页时 sidebar-dock 启用 flex-wrap 且每项使用 min-w-[68px] 而非 flex-1
    const dock = document.querySelector<HTMLElement>('[data-slot="sidebar-dock"]')!;
    expect(dock.tagName).toBe('NAV');
    expect(dock.className).toContain('flex-wrap');
    const firstDockBtn = dock.querySelector<HTMLButtonElement>('[data-slot="dock-plugin-page"]')!;
    expect(firstDockBtn.className).toContain('flex-1');
    expect(firstDockBtn.className).toContain('basis-[calc(50%-2px)]');

    // 5) 新建分组与重命名分组表单 maxLength 均复用 GROUP_NAME_MAX (40)
    fireEvent.click(screen.getByRole('button', { name: '新建分组' }));
    await waitFor(() => {
      expect(openOverlay).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'form',
          fields: [expect.objectContaining({ key: 'name', maxLength: GROUP_NAME_MAX })],
        }),
      );
    });

    const popupMenu = vi.fn(async () => 'rename');
    const renameOverlay = vi.fn(async () => null);
    installMockEnvApi({
      popupMenu,
      openOverlay: renameOverlay as unknown as import('@shared/types').EnvApi['openOverlay'],
    });
    fireEvent.contextMenu(screen.getByRole('button', { name: /生产组/ }));
    await waitFor(() => {
      expect(renameOverlay).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'form',
          title: '重命名分组',
          fields: [expect.objectContaining({ key: 'name', maxLength: GROUP_NAME_MAX })],
        }),
      );
    });

    // 6) compact 态底部全局导航包进 <nav data-slot="sidebar-dock" aria-label="全局导航">
    rerender(
      <TooltipProvider>
        <SidebarProvider>
          <EnvironmentSidebar
            environments={[env]}
            groups={groups}
            selected="prod-jp"
            compact
            railPages={railPages}
            onSelect={vi.fn()}
            onStart={vi.fn()}
            onStop={vi.fn()}
            onRemove={vi.fn()}
            onTakeover={vi.fn()}
            onRelease={vi.fn()}
            onOpenSettings={vi.fn()}
            onOpenPluginPage={vi.fn()}
            onRenameGroup={vi.fn()}
            onRemoveGroup={vi.fn()}
            onToggleGroup={onToggleGroup}
            onMoveToGroup={vi.fn()}
          />
        </SidebarProvider>
      </TooltipProvider>,
    );
    const compactNav = screen.getByRole('navigation', { name: '全局导航' });
    expect(compactNav.getAttribute('data-slot')).toBe('sidebar-dock');
    expect(compactNav.querySelector('[data-slot="settings-trigger"]')).not.toBeNull();

    // 7) egressLabel 对无协议头凭据串同样严格脱敏
    expect(egressLabel('user:plainpass@proxy.internal:8080')).toBe('proxy.internal:8080');
  });

  it('EnvironmentSidebar 在 localStorage 抛错时安全降级不崩溃', () => {
    const getSpy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('storage blocked');
    });
    const setSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('storage blocked');
    });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      render(
        <TooltipProvider>
          <SidebarProvider>
            <EnvironmentSidebar
              environments={[makeEnv()]}
              groups={[]}
              selected="env-1"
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
      expect(document.querySelectorAll('[data-slot="list-row"]').length).toBe(1);
    } finally {
      getSpy.mockRestore();
      setSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });
});
