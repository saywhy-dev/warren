import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApprovalCard } from '@/app/overlay-dialogs';
import { PluginSurfaceHost } from '@/app/plugin-surfaces';
import { TooltipProvider } from '@/components/ui/tooltip';
import { PluginCard } from '@/features/plugins/plugin-card';
import { PluginsPanel } from '@/features/plugins/plugins-panel';
import { MemoryAttributionTabs } from '@/features/settings/memory-attribution-tabs';
import {
  loadPluginApps,
  pluginStyleUrl,
  resetPluginRuntimeForTests,
  setPluginBundleLoaderForTests,
} from '@/lib/plugin-runtime';
import type { PluginAppApi } from '@/lib/plugin-sdk-types';
import { PLUGIN_UI } from '@/lib/plugin-ui';
import type { InstalledPlugin, MemorySnapshot } from '@shared/types';
import { installMockEnvApi } from './setup';

function makePlugin(overrides: Partial<InstalledPlugin> = {}): InstalledPlugin {
  return {
    id: 'com.acme.style',
    name: '样式插件',
    version: '1.0.0',
    apiVersion: '4',
    packageName: 'warren-plugin-style',
    runtime: 'sandbox',
    enabled: true,
    status: 'running',
    app: 'app.js',
    styles: ['ui/style.css'],
    permissions: ['environment.read', 'browser.navigate', 'ui.mount'],
    granted: ['environment.read', 'ui.mount'],
    needsConfirmation: [],
    skillExposed: false,
    contributes: {
      commands: [],
      settings: [],
      surfaces: [{ kind: 'railPage', id: 'main', title: '主页' }],
      rpc: [],
    },
    settings: [],
    dir: '/tmp/com.acme.style',
    installedAt: '2026-01-01T00:00:00.000Z',
    digest: 'abc123',
    devRev: 'dev-1',
    source: 'path:/tmp/com.acme.style',
    resolved: '/tmp/com.acme.style',
    ...overrides,
  };
}

afterEach(() => {
  resetPluginRuntimeForTests();
});

describe('PW3 UI: 样式注入、SimpleMenu/SimpleSelect、撤销开关、开发联调与归因展示', () => {
  it('PluginSurfaceHost 渲染 data-plugin-scope，SimpleMenu 与 SimpleSelect 内建 Group+Label 无白屏', async () => {
    const onMenuAction = vi.fn();
    const onSelectChange = vi.fn();

    function DemoComponent() {
      return (
        <div>
          <PLUGIN_UI.SimpleMenu
            label="快捷分组"
            trigger={<PLUGIN_UI.Button>打开菜单</PLUGIN_UI.Button>}
            items={[{ id: 'run', label: '执行动作', onClick: onMenuAction }]}
          />
          <PLUGIN_UI.SimpleSelect
            aria-label="选择模式"
            placeholder="请选择"
            label="模式分组"
            options={[
              { value: 'fast', label: '快速' },
              { value: 'safe', label: '安全' },
            ]}
            onValueChange={onSelectChange}
          />
        </div>
      );
    }

    const { container } = render(
      <PluginSurfaceHost
        pluginId="com.acme.style"
        title="样式页"
        Component={DemoComponent}
        props={{ pluginId: 'com.acme.style' }}
      />,
    );
    expect(container.querySelector('[data-plugin-scope="com.acme.style"]')).not.toBeNull();

    // 点击 SimpleMenu 触发器并点击菜单项，确保无 MenuGroupContext 报错且触发 onClick
    fireEvent.click(screen.getByRole('button', { name: '打开菜单' }));
    await waitFor(() => expect(screen.getByText('执行动作')).toBeTruthy());
    fireEvent.click(screen.getByText('执行动作'));
    expect(onMenuAction).toHaveBeenCalledTimes(1);

    // SimpleSelect 渲染无报错
    expect(screen.getByRole('combobox', { name: '选择模式' })).toBeTruthy();
  });

  it('plugin-runtime 按 devRev 注入与清理 <link data-warren-plugin-style>', async () => {
    const pluginA = makePlugin({ id: 'com.acme.a', devRev: 'dev-1', styles: ['ui/a.css'] });
    const pluginB = makePlugin({ id: 'com.acme.b', devRev: 'dev-1', styles: ['ui/b.css'] });

    // 验证 pluginStyleUrl 走保留版本前缀 /_v/<rev>/
    expect(pluginStyleUrl('com.acme.a', 'dev-1', 'ui/a.css')).toBe('warren-plugin://com.acme.a/_v/dev-1/ui/a.css');

    // 通过 happy-dom 校验 resetPluginRuntimeForTests 清理残留样式节点
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = pluginStyleUrl(pluginA.id, pluginA.devRev!, 'ui/a.css');
    link.setAttribute('data-warren-plugin-style', pluginA.id);
    document.head.appendChild(link);
    expect(document.head.querySelectorAll('link[data-warren-plugin-style]').length).toBe(1);

    // popover 模式下传入 onlyPluginId=pluginB 时自动剔除无关插件 A 的 <link>
    await loadPluginApps([pluginB], { mode: 'popover', onlyPluginId: 'com.acme.b' });
    expect(document.head.querySelectorAll('link[data-warren-plugin-style="com.acme.a"]').length).toBe(0);
  });

  it('PluginCard 在 pluginPolicy=auto 下支持单项 confirm 权限 Switch 撤销与恢复，并展示开发关联/崩溃态', async () => {
    const pluginRevoke = vi.fn(async (id: string) => makePlugin({ id, revoked: ['browser.navigate'] }));
    const pluginGrant = vi.fn(async (id: string) =>
      makePlugin({ id, granted: ['environment.read', 'ui.mount', 'browser.navigate'] }),
    );
    const pluginDevUnlink = vi.fn(async () => ({ unlinked: true, restoredManaged: false }));
    installMockEnvApi({ pluginRevoke, pluginGrant, pluginDevUnlink });

    const devPlugin = makePlugin({
      devLinkPath: '/tmp/my-dev-plugin',
      crashed: { count: 2, lastAt: Date.now(), reason: 'exit', message: 'crash!' },
    });

    const { rerender } = render(
      <TooltipProvider>
        <PluginCard plugin={devPlugin} pluginPolicy="auto" onChanged={vi.fn()} />
      </TooltipProvider>,
    );

    expect(document.querySelector('[data-slot="plugin-dev-badge"]')?.textContent).toContain('开发热联调');
    expect(document.querySelector('[data-slot="plugin-crashed-badge"]')?.textContent).toContain('已崩溃 ×2');

    // auto 策略下 browser.navigate 初始为开启态，点击切换调用 pluginRevoke
    const permSwitch = document.querySelector(
      '[data-slot="plugin-permission-switch"][data-permission="browser.navigate"]',
    )!;
    expect(permSwitch.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(permSwitch);
    await waitFor(() => expect(pluginRevoke).toHaveBeenCalledWith('com.acme.style', ['browser.navigate']));

    // 处于 revoked 态时开关为关闭，再次点击调用 pluginGrant
    rerender(
      <TooltipProvider>
        <PluginCard plugin={{ ...devPlugin, revoked: ['browser.navigate'] }} pluginPolicy="auto" onChanged={vi.fn()} />
      </TooltipProvider>,
    );
    const revokedSwitch = document.querySelector(
      '[data-slot="plugin-permission-switch"][data-permission="browser.navigate"]',
    )!;
    expect(revokedSwitch.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(revokedSwitch);
    await waitFor(() => expect(pluginGrant).toHaveBeenCalledWith('com.acme.style', ['browser.navigate']));

    // 点击解除开发关联
    fireEvent.click(document.querySelector('[data-slot="plugin-dev-unlink"]')!);
    await waitFor(() => expect(pluginDevUnlink).toHaveBeenCalledWith('com.acme.style'));
  });

  it('PluginsPanel 提供「关联开发目录」按钮；MemoryAttributionTabs 展示守护进程数与崩溃徽章；ApprovalCard 渲染红色 devLink 警示', async () => {
    const pluginDevLink = vi.fn(async () => ({ cancelled: true }));
    installMockEnvApi({ pluginDevLink });

    render(
      <TooltipProvider>
        <PluginsPanel onChanged={vi.fn()} plugins={[]} pluginErrors={[]} />
      </TooltipProvider>,
    );
    fireEvent.click(document.querySelector('[data-slot="advanced-plugin-source-toggle"]')!);
    await waitFor(() => expect(document.querySelector('[data-slot="plugin-dev-link-button"]')).not.toBeNull());
    fireEvent.click(document.querySelector('[data-slot="plugin-dev-link-button"]')!);
    await waitFor(() => expect(pluginDevLink).toHaveBeenCalledTimes(1));

    const snap: MemorySnapshot = {
      capturedAt: new Date().toISOString(),
      totalMemoryKb: 40_000,
      reclaimableMemoryKb: 0,
      softLimitMb: 6144,
      pressure: 'normal',
      systemTotalKb: 16 * 1024 * 1024,
      systemFreeKb: 8 * 1024 * 1024,
      breakdown: { environmentsKb: 0, pluginsKb: 40_000, shellKb: 0, systemKb: 0 },
      counts: {
        totalEnvs: 0,
        runningEnvs: 0,
        dormantEnvs: 0,
        activeTabs: 0,
        sleepingTabs: 0,
        runningPlugins: 1,
        processCount: 2,
      },
      environments: [],
      plugins: [
        {
          id: 'com.warren.whistle',
          name: 'Whistle',
          runtime: 'host',
          status: 'running',
          pid: 200,
          extraPids: [301],
          crashed: { count: 1, lastAt: Date.now(), reason: 'exit', message: 'boom' },
          memoryKb: 40_000,
          cpuPercent: 0.5,
        },
      ],
      processes: [],
    };
    render(
      <TooltipProvider>
        <MemoryAttributionTabs
          snapshot={snap}
          pinnedSet={new Set()}
          busyAction={null}
          onTogglePin={vi.fn()}
          onRunAction={vi.fn()}
        />
      </TooltipProvider>,
    );
    fireEvent.click(screen.getByRole('tab', { name: /插件进程/ }));
    await waitFor(() => {
      expect(screen.getByText(/\+1 守护/)).toBeTruthy();
      expect(screen.getByText(/已崩溃 ×1/)).toBeTruthy();
    });

    render(
      <ApprovalCard
        request={{
          kind: 'pluginApproval',
          approvalNonce: 'nonce-1',
          actionKind: 'devLink',
          pluginId: 'com.acme.dev',
          pluginName: '开发插件',
          title: '批准挂载开发目录',
          summary: '测试',
          isDevLink: true,
          riskWarnings: [
            '警告：关联开发目录是持久代码执行通道！批准后，该本地目录未来的任何代码修改都将被自动热加载并以你的系统账户身份运行',
          ],
          details: [{ label: '开发目录', value: '/tmp/my-plugin' }],
        }}
      />,
    );
    expect(document.querySelector('[data-slot="plugin-approval-risk-banner"]')?.textContent).toContain(
      '持久代码执行通道',
    );
  });

  it('app.Fragment 支持 Fragment 渲染，app.useSettings() 随 loadPluginApps 热推送响应式更新，已撤销权限徽章显示「已撤销」', async () => {
    installMockEnvApi();
    let capturedFragment: unknown;
    let renderedPanel: React.ComponentType | undefined;

    setPluginBundleLoaderForTests(async () => ({
      default: (app: PluginAppApi) => {
        capturedFragment = app.Fragment;
        function SettingsView() {
          const { values } = app.useSettings();
          const greeting = values.find((item) => item.key === 'greeting')?.value ?? '';
          return app.h(app.Fragment, null, app.h('span', { 'data-slot': 'hot-greeting' }, String(greeting)));
        }
        renderedPanel = SettingsView;
        app.surfaces.railPage({
          id: 'main',
          title: '主页',
          component: SettingsView,
        });
      },
    }));

    const basePlugin = makePlugin({
      id: 'com.acme.hot',
      devRev: 'dev-1',
      settings: [{ key: 'greeting', label: '问候语', type: 'string', value: 'v1', configured: true }],
    });
    await loadPluginApps([basePlugin]);
    expect(capturedFragment).toBeDefined();

    const Panel = renderedPanel!;
    render(<Panel />);
    expect(document.querySelector('[data-slot="hot-greeting"]')?.textContent).toBe('v1');

    // 不变更 devRev，仅更新 settings，useSettings() 必须响应式重渲染
    await loadPluginApps([
      {
        ...basePlugin,
        settings: [{ key: 'greeting', label: '问候语', type: 'string', value: 'v2-hot', configured: true }],
      },
    ]);
    await waitFor(() => expect(document.querySelector('[data-slot="hot-greeting"]')?.textContent).toBe('v2-hot'));

    // 顶部权限徽章对 revoked 必须明确显示「已撤销」而非「待确认」
    render(
      <TooltipProvider>
        <PluginCard
          plugin={makePlugin({
            id: 'com.acme.revoked',
            revoked: ['browser.navigate'],
            needsConfirmation: [],
          })}
          pluginPolicy="auto"
          onChanged={vi.fn()}
        />
      </TooltipProvider>,
    );
    expect(screen.getByText('页面导航 · 已撤销')).toBeTruthy();
  });
});
