import { readFileSync } from 'node:fs';
import path from 'node:path';
import * as React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { PluginBoundary } from '@/app/plugin-surfaces';
import { CommandBarCard } from '@/app/overlay-command-bar';
import { OverlayRoot } from '@/app/overlay-root';
import { EnvironmentInspector } from '@/features/environments/environment-inspector';
import { PluginCard } from '@/features/plugins/plugin-card';
import { PluginsPanel } from '@/features/plugins/plugins-panel';
import { PLUGIN_UI } from '@/lib/plugin-ui';
import type { PluginInspectorTab } from '@/lib/plugin-sdk-types';
import { getPluginSnapshot, refreshPluginsAndSettings, resetPluginStoreForTests } from '@/state/plugin-store';
import type { Environment, InstalledPlugin } from '@shared/types';
import type { OverlayRequest } from '../../src/shared/types.ts';
import registerAccountsPlugin from '../../plugins/account-manager/app.js';
import { createAccountUiContext } from '../../plugins/account-manager/ui/shared.js';
import { installMockEnvApi } from './setup';
import registerWhistlePlugin from '../../plugins/whistle/app.js';
import { createLineNumberEditor } from '../../plugins/whistle/ui/line-number-editor.js';
import { formatLayerLabel } from '../../plugins/whistle/ui/preset-labels.js';
import { DOCTOR_CHECK_LABELS } from '../../plugins/whistle/ui/tab-doctor.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');

function makeEnv(status: Environment['status']): Environment {
  return {
    id: 'env-1',
    name: '测试环境',
    status,
    storagePath: '/tmp/env-1',
    owner: 'none',
    createdAt: '2026-01-01T00:00:00.000Z',
  } as Environment;
}

function makePlugin(overrides: Partial<InstalledPlugin> = {}): InstalledPlugin {
  return {
    id: 'com.test.demo',
    name: '示例插件',
    version: '1.0.0',
    apiVersion: '4',
    packageName: 'warren-demo',
    runtime: 'sandbox',
    permissions: ['ui.mount', 'storage.write'],
    granted: ['ui.mount', 'storage.write'],
    needsConfirmation: [],
    enabled: true,
    skillExposed: false,
    status: 'running',
    contributes: { commands: [], settings: [], surfaces: [], rpc: [] },
    settings: [
      {
        key: 'endpoint',
        label: '服务地址',
        type: 'string',
        description: '用于连接自定义后端接口地址',
        value: 'https://api.example.com',
        configured: true,
      },
      {
        key: 'apiKey',
        label: '接口密钥',
        type: 'secret',
        description: '仅经安全录入层加密保存',
        configured: true,
      },
    ],
    dir: '/plugins/demo',
    installedAt: '2026-01-01T00:00:00.000Z',
    digest: 'abc',
    source: 'path:/demo',
    resolved: '/demo',
    ...overrides,
  };
}

function createMockPluginApp(options: {
  rpcImpl: (method: string, params?: Record<string, unknown>) => Promise<unknown>;
  shortcuts?: Record<string, string>;
  environments?: Array<Record<string, unknown>>;
}) {
  const surfaces = {
    railPage: new Map<string, { id: string; component: React.ComponentType<Record<string, unknown>> }>(),
    inspectorTab: new Map<string, { id: string; component: React.ComponentType<Record<string, unknown>> }>(),
    popover: new Map<string, { id: string; component: React.ComponentType<Record<string, unknown>> }>(),
    statusBadge: new Map<string, { id: string; component: React.ComponentType<Record<string, unknown>> }>(),
    settingsSection: new Map<string, { id: string; component: React.ComponentType<Record<string, unknown>> }>(),
  };
  const rpcCall = vi.fn(options.rpcImpl);
  const notify = vi.fn();
  const app = {
    h: React.createElement,
    React,
    ui: PLUGIN_UI,
    shortcuts: options.shortcuts,
    rpc: { call: rpcCall },
    host: {
      environment: { list: vi.fn(async () => options.environments ?? []) },
      browser: { info: vi.fn(async () => ({ url: 'https://target.example.com/login' })) },
    },
    shell: {
      notify,
      openTab: vi.fn(async () => {}),
      highlight: vi.fn(async () => {}),
      openForm: vi.fn(async () => null),
    },
    useSignal: vi.fn(),
    surfaces: {
      railPage: (spec: { id: string; component: React.ComponentType<Record<string, unknown>> }) =>
        surfaces.railPage.set(spec.id, spec),
      inspectorTab: (spec: { id: string; component: React.ComponentType<Record<string, unknown>> }) =>
        surfaces.inspectorTab.set(spec.id, spec),
      popover: (spec: { id: string; component: React.ComponentType<Record<string, unknown>> }) =>
        surfaces.popover.set(spec.id, spec),
      statusBadge: (spec: { id: string; component: React.ComponentType<Record<string, unknown>> }) =>
        surfaces.statusBadge.set(spec.id, spec),
      settingsSection: (spec: { id: string; component: React.ComponentType<Record<string, unknown>> }) =>
        surfaces.settingsSection.set(spec.id, spec),
      commandBarAction: vi.fn(),
    },
  };
  return { app, surfaces, rpcCall, notify };
}

describe('Wave Δ-4 宿主插件契约与错误恢复回归', () => {
  it('EnvironmentInspector 在停机环境放行 requiresRunning: false 的插件抽屉，其余仍禁用 (E-05 / D-20)', () => {
    const pluginTabs: PluginInspectorTab[] = [
      {
        kind: 'inspectorTab',
        pluginId: 'com.warren.accounts',
        id: 'site-accounts',
        title: '账号',
        requiresRunning: false,
        component: () => <div>offline-panel</div>,
      },
      {
        kind: 'inspectorTab',
        pluginId: 'com.test.live',
        id: 'live-tab',
        title: '在线调试',
        component: () => <div>live-panel</div>,
      },
    ];

    render(
      <EnvironmentInspector
        current={makeEnv('stopped')}
        events={[]}
        snapshotLoading={false}
        consoleEntries={[]}
        networkEntries={[]}
        netRules={[]}
        netHits={[]}
        onNetRuleToggle={vi.fn()}
        activeTab="events"
        onTabChange={vi.fn()}
        onRefreshSnapshot={vi.fn()}
        pluginTabs={pluginTabs}
        environmentId="env-1"
      />,
    );

    const offlineTrigger = screen.getByRole('tab', { name: '账号' }) as HTMLButtonElement;
    const onlineTrigger = screen.getByRole('tab', { name: '在线调试' }) as HTMLButtonElement;
    expect(offlineTrigger.disabled).toBe(false);
    expect(offlineTrigger.getAttribute('aria-disabled')).not.toBe('true');
    expect(
      onlineTrigger.disabled ||
        onlineTrigger.getAttribute('aria-disabled') === 'true' ||
        onlineTrigger.hasAttribute('data-disabled'),
    ).toBe(true);
  });

  it('EnvironmentInspector 停机时若 activeTab 指向未声明 requiresRunning:false 的插件 Tab，回退 events 且不挂载面板 (P2-1)', () => {
    const pluginTabs: PluginInspectorTab[] = [
      {
        kind: 'inspectorTab',
        pluginId: 'com.test.live',
        id: 'live-tab',
        title: '在线调试',
        component: () => <div data-testid="live-panel">live-panel</div>,
      },
    ];

    render(
      <EnvironmentInspector
        current={makeEnv('stopped')}
        events={[]}
        snapshotLoading={false}
        consoleEntries={[]}
        networkEntries={[]}
        netRules={[]}
        netHits={[]}
        onNetRuleToggle={vi.fn()}
        activeTab="plugin:com.test.live:live-tab"
        onTabChange={vi.fn()}
        onRefreshSnapshot={vi.fn()}
        pluginTabs={pluginTabs}
        environmentId="env-1"
      />,
    );

    expect(screen.queryByTestId('live-panel')).toBeNull();
    const eventsTab = screen.getByRole('tab', { name: 'Agent 轨迹' });
    expect(eventsTab.getAttribute('aria-selected')).toBe('true');
  });

  it('CommandBarCard 执行带 surface.command 的插件动作时先 resolveOverlay 释放槽位，不直接调 pluginRun (P1-A)', async () => {
    const callOrder: string[] = [];
    const resolveOverlay = vi.fn(async () => {
      callOrder.push('resolveOverlay');
    });
    const pluginRun = vi.fn(async () => {
      callOrder.push('pluginRun');
      return { pluginId: 'com.unofficial.demo', command: 'runJob', result: null };
    });

    installMockEnvApi({
      list: async () => [makeEnv('running')],
      groups: async () => [],
      plugins: async () => [
        makePlugin({
          id: 'com.unofficial.demo',
          name: '第三方插件',
          contributes: {
            commands: [{ name: 'runJob', summary: '执行任务' }],
            settings: [],
            surfaces: [
              {
                kind: 'commandBarAction',
                id: 'run-job',
                title: '运行示例任务',
                command: 'runJob',
              },
            ],
            rpc: [],
          },
        }),
      ],
      resolveOverlay,
      pluginRun,
    });

    render(<CommandBarCard />);
    const item = await screen.findByText('运行示例任务');
    fireEvent.click(item);
    await waitFor(() => expect(resolveOverlay).toHaveBeenCalledTimes(1));
    expect(resolveOverlay).toHaveBeenCalledWith({
      command: 'pluginRunCommand',
      pluginId: 'com.unofficial.demo',
      pluginCommand: 'runJob',
    });
    expect(pluginRun).not.toHaveBeenCalled();
    expect(callOrder).toEqual(['resolveOverlay']);
  });

  it('OverlayRoot 连续接收同 kind 同标题表单时递增 seq 切换 cardKey，不残留旧输入草稿 (P2-2)', async () => {
    let listener: ((req: OverlayRequest | null) => void) | undefined;
    installMockEnvApi({
      onOverlayState: (cb) => {
        listener = cb;
        return () => {
          listener = undefined;
        };
      },
      getOverlayState: async () => null,
    });

    render(<OverlayRoot />);
    const sameForm = {
      kind: 'form' as const,
      title: '重命名',
      fields: [{ type: 'text' as const, key: 'name', label: '名称', initial: '默认' }],
    };

    act(() => listener?.(sameForm));
    const input1 = (await screen.findByLabelText('名称')) as HTMLInputElement;
    fireEvent.change(input1, { target: { value: '草稿一' } });
    expect(input1.value).toBe('草稿一');

    act(() => listener?.({ ...sameForm }));
    const input2 = (await screen.findByLabelText('名称')) as HTMLInputElement;
    expect(input2.value).toBe('默认');
  });

  it('plugin-store 暴露 loadError 并在重试成功后清除；PluginsPanel 支持一键重载与查看日志 (D-21)', async () => {
    const pluginsFn = vi.fn().mockRejectedValueOnce(new Error('IPC 加载异常')).mockResolvedValueOnce([]);
    const settingsFn = vi.fn().mockResolvedValue({
      controlPolicy: 'ask',
      pluginPolicy: 'ask',
      theme: 'dark',
    });
    const reloadFn = vi.fn().mockResolvedValue({});
    const logsFn = vi
      .fn()
      .mockResolvedValue([{ at: '2026-01-01T01:02:03.000Z', level: 'error', message: 'bundle syntax error' }]);

    installMockEnvApi({
      plugins: pluginsFn,
      settings: settingsFn,
      onPluginChanged: () => () => {},
      pluginReload: reloadFn,
      pluginLogs: logsFn,
    });

    try {
      resetPluginStoreForTests();
      await refreshPluginsAndSettings(true);
      expect(getPluginSnapshot().loadError).toContain('IPC 加载异常');

      await refreshPluginsAndSettings(true);
      expect(getPluginSnapshot().loadError).toBeNull();

      const onChanged = vi.fn();
      render(
        <PluginsPanel
          onChanged={onChanged}
          plugins={[]}
          loadError="首屏插件状态加载失败"
          pluginErrors={[{ pluginId: 'com.bad.ui', message: 'SyntaxError' }]}
        />,
      );

      expect(screen.getByText('首屏插件状态加载失败')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: /重试加载/ }));
      expect(onChanged).toHaveBeenCalledTimes(1);

      fireEvent.click(screen.getByRole('button', { name: /一键重载/ }));
      await waitFor(() => expect(reloadFn).toHaveBeenCalledWith('com.bad.ui'));

      fireEvent.click(screen.getByRole('button', { name: /查看日志/ }));
      await waitFor(() => expect(screen.getByText(/bundle syntax error/)).toBeTruthy());
    } finally {
      resetPluginStoreForTests();
    }
  });

  it('PluginCard 常驻内联显示 setting.description；PluginBoundary 使用组件库 Button (D-21 / D-18)', () => {
    render(<PluginCard plugin={makePlugin()} onChanged={vi.fn()} />);
    expect(screen.getByText('用于连接自定义后端接口地址')).toBeTruthy();
    expect(screen.getByText('仅经安全录入层加密保存')).toBeTruthy();

    const Boom = () => {
      throw new Error('boom');
    };
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      render(
        <PluginBoundary pluginId="com.test.boom" title="崩溃面">
          <Boom />
        </PluginBoundary>,
      );
      const retryBtn = screen.getByRole('button', { name: '重试渲染' });
      expect(retryBtn.getAttribute('data-slot')).toBe('button');
    } finally {
      spy.mockRestore();
    }
  });
});

describe('Wave Δ-4 双官方插件 UI 体验与契约回归', () => {
  it('account-manager: Intl.Segmenter 首字、密码上限 128、快捷新建密码掩码、动态快捷键、推荐环境展开与分页', async () => {
    const mock = createMockPluginApp({ rpcImpl: async () => ({ matches: [] }) });
    const ctx = createAccountUiContext(mock.app);
    expect(ctx.siteInitialOf({ name: '👨‍👩‍👧‍👦Family' })).toBe('👨‍👩‍👧‍👦');

    const sharedSrc = readFileSync(path.join(REPO_ROOT, 'plugins/account-manager/ui/shared.js'), 'utf8');
    expect(sharedSrc).toContain('max: 128');
    expect(sharedSrc).not.toMatch(/setState\(\(prev\) => \{[\s\S]{0,160}fetchCode\(\)/);

    const accounts120 = Array.from({ length: 120 }, (_, i) => ({
      id: i + 1,
      name: `账号-${i + 1}`,
      url: `https://site-${i + 1}.example.com`,
      username: `u${i + 1}@example.com`,
      hasPassword: true,
      hasTotp: false,
      extraFieldKeys: [],
      tags: '',
      note: '',
      envIds: [],
      selectors: {},
      urls: [],
      allowedHosts: [],
      displayAliases: [],
      appHints: [],
      manualVerificationHint: '',
      pinned: false,
      useCount: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }));
    const envs6 = Array.from({ length: 6 }, (_, i) => ({
      id: `env-${i + 1}`,
      name: `环境-${i + 1}`,
      status: 'running',
      currentUrl: 'https://other.example.com',
    }));

    const pageEnv = createMockPluginApp({
      shortcuts: { 'quick-autofill': '⌥⇧K' },
      environments: envs6,
      rpcImpl: async (method) => {
        if (method === 'list') return { accounts: accounts120 };
        if (method === 'match') return { matches: [] };
        return {};
      },
    });
    registerAccountsPlugin(pageEnv.app);
    const AccountsPage = pageEnv.surfaces.railPage.get('accounts')!.component;
    render(React.createElement(AccountsPage, { environmentId: 'env-1' }));

    await waitFor(() => expect(screen.getByText('导入 JSON / CSV')).toBeTruthy());
    expect(screen.getByRole('button', { name: '显示更多（剩余 20 条）' })).toBeTruthy();
    expect(screen.getByRole('button', { name: /填充到 环境-1 \(⌥⇧K\)/ })).toBeTruthy();
    expect(screen.queryByText(/⇧⌘L/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /展开全部（共 6 个推荐环境）/ }));
    expect(screen.getByText('环境-6')).toBeTruthy();

    // 快捷新建密码框默认 type="password" + 显隐切换
    const QuickPopover = pageEnv.surfaces.popover.get('quick-autofill')!.component;
    const popView = render(React.createElement(QuickPopover, { environmentId: 'env-1', url: 'https://example.com' }));
    fireEvent.click(await waitFor(() => popView.getByRole('button', { name: '新建' })));
    const pwdInput = popView.getByPlaceholderText('输入或随机生成') as HTMLInputElement;
    expect(pwdInput.type).toBe('password');
    fireEvent.click(popView.getByRole('button', { name: '显示密码' }));
    expect(pwdInput.type).toBe('text');
    popView.unmount();

    // popover 零低对比原始 CSS 变量与 limit: 100 对齐
    const popSrc = readFileSync(path.join(REPO_ROOT, 'plugins/account-manager/ui/popover.js'), 'utf8');
    expect(popSrc).toContain('limit: 100');
    expect(popSrc).not.toContain('--theme-accent');
    expect(popSrc).not.toContain('var(--warning)');
  });

  it('whistle: 窗口化行号编辑器、无 opacity-0 删除键、无 /tmp、Headers 内联错误、中文化诊断与 BIND_NONE', async () => {
    const { LineNumberEditor } = createLineNumberEditor({
      h: React.createElement,
      React,
      Textarea: PLUGIN_UI.Textarea,
      cn: PLUGIN_UI.cn,
    });
    const bigText = Array.from({ length: 1000 }, (_, i) => `rule-${i + 1}`).join('\n');
    const { container } = render(
      React.createElement(LineNumberEditor, {
        value: bigText,
        ariaLabel: '大规则编辑',
        placeholder: '',
        onKeyDown: () => {},
        onChange: () => {},
      }),
    );
    const editorRoot = container.querySelector('[data-slot="whistle-code-editor"]')!;
    expect(editorRoot.getAttribute('data-windowed')).toBe('true');
    // 1000 行文本只挂载可见窗口内的行号 DOM，远小于 1000
    expect(editorRoot.querySelectorAll('[aria-hidden="true"] div').length).toBeLessThan(200);

    expect(formatLayerLabel({ id: 'api', kind: 'backendMap' })).toBe('api · 后端映射');
    expect(DOCTOR_CHECK_LABELS['https-capture']).toBe('HTTPS 解密抓包');

    const tabRulesSrc = readFileSync(path.join(REPO_ROOT, 'plugins/whistle/ui/tab-rules.js'), 'utf8');
    const tabPresetsSrc = readFileSync(path.join(REPO_ROOT, 'plugins/whistle/ui/tab-presets.js'), 'utf8');
    const trafficSrc = readFileSync(path.join(REPO_ROOT, 'plugins/whistle/ui/traffic-doctor.js'), 'utf8');
    const sharedSrc = readFileSync(path.join(REPO_ROOT, 'plugins/whistle/ui/shared.js'), 'utf8');
    const popSrc = readFileSync(path.join(REPO_ROOT, 'plugins/whistle/ui/popover.js'), 'utf8');
    const proxyPageSrc = readFileSync(path.join(REPO_ROOT, 'plugins/whistle/ui/proxy-page.js'), 'utf8');

    expect(tabRulesSrc).not.toContain('opacity-0');
    expect(tabPresetsSrc).not.toContain('opacity-0');
    expect(trafficSrc).not.toContain("'/tmp'");
    expect(trafficSrc).toContain('grid-cols-2 gap-2 border-t border-border pt-2.5 sm:grid-cols-3 xl:grid-cols-5');
    expect(sharedSrc).not.toContain("SelectItem, { value: '' }");
    expect(popSrc).not.toContain('var(--warning)');
    expect(proxyPageSrc).not.toContain('instances.length > 1');

    // TrafficTab Headers JSON 非法时展示内联错误而非抛 SyntaxError
    const instance = { storage: 'solo', port: 8899, alive: true, version: '2.10.15', rules: [] };
    const entry = {
      entryId: 'r1',
      method: 'GET',
      url: 'https://api.example.com/ping',
      status: 200,
      requestHeaders: { accept: '*/*' },
      responseHeaders: {},
      responseBody: 'ok',
      timings: { total: 18 },
      matchedRules: [],
    };
    const whEnv = createMockPluginApp({
      rpcImpl: async (method) => {
        if (method === 'list') return { instances: [instance], stale: [], environments: [], w2: 'w2' };
        if (method === 'agentStatus') return { https: true, rules: { disabled: false } };
        if (method === 'rules') return { rules: [] };
        if (method === 'traffic') return { entries: [entry] };
        return {};
      },
    });
    registerWhistlePlugin(whEnv.app);
    const ProxyPage = whEnv.surfaces.railPage.get('proxy')!.component;
    render(React.createElement(ProxyPage, {}));
    // 单实例也显示 storage 名
    await waitFor(() => expect(screen.getByText('solo')).toBeTruthy());

    fireEvent.click(screen.getByText('Traffic 实时抓包'));
    fireEvent.click(await screen.findByText('编辑并重放（带 Diff）'));
    const headersBox = (await screen.findByDisplayValue(/accept/)) as HTMLTextAreaElement;
    fireEvent.change(headersBox, { target: { value: '{broken-json' } });
    fireEvent.click(screen.getByRole('button', { name: /执行重放并对比/ }));
    await waitFor(() => expect(screen.getByText(/Headers JSON 格式错误/)).toBeTruthy());
  });
});
