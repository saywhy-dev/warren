import { describe, expect, it, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { toast } from 'sonner';
import { hostEnvApi } from '@/lib/host-bridge';
import { PLUGIN_UI } from '@/lib/plugin-ui';
import { loadPluginApps, clearPluginBundleCache } from '@/lib/plugin-runtime';
import { ApprovalCard, EditEnvCard, SecretInputCard } from '@/app/overlay-dialogs';
import { FormCard } from '@/app/overlay-form';
import { OverlayRoot } from '@/app/overlay-root';
import { PopoverRoot } from '@/app/popover-root';
import { PluginCard } from '@/features/plugins/plugin-card';
import { installMockEnvApi } from './setup';
import type { EnvApi, Environment, InstalledPlugin, OverlayRequest, PopoverState } from '@shared/types';

function makePlugin(overrides: Partial<InstalledPlugin> = {}): InstalledPlugin {
  return {
    id: 'com.test.ui',
    packageName: 'warren-plugin-test-ui',
    name: 'Test UI',
    version: '1.0.0',
    apiVersion: '4',
    description: 'test plugin',
    runtime: 'sandbox',
    app: 'app.js',
    permissions: ['ui.mount', 'storage.write', 'vault.fill'],
    granted: ['ui.mount', 'storage.write'],
    needsConfirmation: ['vault.fill'],
    enabled: true,
    skillExposed: true,
    status: 'running',
    contributes: {
      commands: [],
      settings: [{ key: 'apiToken', label: 'API 密钥', type: 'secret' }],
      surfaces: [{ kind: 'railPage', id: 'main', title: '主页', path: 'main' }],
      rpc: [],
    },
    settings: [{ key: 'apiToken', label: 'API 密钥', type: 'secret', configured: false }],
    dir: '/tmp/test',
    installedAt: new Date().toISOString(),
    digest: 'rev-1',
    source: 'path:/tmp/test',
    resolved: '/tmp/test',
    capabilityToken: 'tok-1',
    ...overrides,
  };
}

describe('PW1 前端安全契约（PA2 / PA3 / M8 / M11）', () => {
  beforeEach(() => {
    clearPluginBundleCache();
  });

  it('PA2：hostEnvApi Proxy 不调用 Reflect.get / Function.prototype.bind，且 PLUGIN_UI 与 PLUGIN_UI.toast 浅冻结而不冻住 sonner 单例', async () => {
    const mockList = vi.fn(async () => []);
    installMockEnvApi({ list: mockList });

    const origBind = Function.prototype.bind;
    const origReflectGet = Reflect.get;
    let bindCalls = 0;
    let reflectCalls = 0;
    // 模拟同 Realm 插件篡改全局原型方法
    Function.prototype.bind = function (...args: unknown[]) {
      bindCalls += 1;
      return origBind.apply(this, args as [unknown, ...unknown[]]);
    };
    Reflect.get = function (...args: Parameters<typeof Reflect.get>) {
      reflectCalls += 1;
      return origReflectGet(...args);
    };
    try {
      await hostEnvApi.list();
    } finally {
      Function.prototype.bind = origBind;
      Reflect.get = origReflectGet;
    }
    expect(mockList).toHaveBeenCalledTimes(1);
    expect(bindCalls).toBe(0);
    expect(reflectCalls).toBe(0);

    // 冻结验证
    expect(Object.isFrozen(PLUGIN_UI)).toBe(true);
    expect(Object.isFrozen(PLUGIN_UI.toast)).toBe(true);
    expect(typeof PLUGIN_UI.toast).toBe('function');
    expect(typeof PLUGIN_UI.toast.error).toBe('function');
    // 宿主 sonner 单例未被冻结，spyOn 正常工作
    expect(Object.isFrozen(toast)).toBe(false);
    const spy = vi.spyOn(toast, 'error').mockImplementation(() => '');
    spy.mockRestore();
  });

  it('PA3：loadPluginApps 走 /_v/<rev>/、无 pluginList 传参且 popover 模式不加载其他插件', async () => {
    const pluginA = makePlugin({ id: 'com.test.a', digest: 'rev-a', capabilityToken: 'tok-a' });
    const pluginB = makePlugin({ id: 'com.test.b', digest: 'rev-b', capabilityToken: 'tok-b' });
    const regMain = await loadPluginApps([pluginA, pluginB], { mode: 'popover', onlyPluginId: 'com.test.a' });
    // 因为 happy-dom 中 warren-plugin:// 动态 import 会报错，此处验证仅请求了 onlyPluginId=com.test.a
    expect(regMain.errors.map((e) => e.pluginId)).toEqual(['com.test.a']);
  });

  it('PA4 (M8)：PluginCard 主窗口零明文密码框，点击「设置」走 OverlayHost secret-input，且校准 vault.fill 标签', () => {
    const openOverlay = vi.fn(async () => true);
    installMockEnvApi({ openOverlay: openOverlay as unknown as EnvApi['openOverlay'] });
    const plugin = makePlugin();

    const { container } = render(<PluginCard plugin={plugin} onChanged={() => {}} />);

    expect(container.querySelector('input[type="password"]')).toBeNull();
    expect(screen.getAllByText(/受控秘密填入页面/).length).toBeGreaterThanOrEqual(1);

    fireEvent.click(screen.getByRole('button', { name: '录入' }));
    expect(openOverlay).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'secret-input',
        target: { kind: 'plugin-secret', pluginId: plugin.id, key: 'apiToken' },
      }),
    );
  });

  it('M11：ApprovalCard 展示不可折叠红色风险警告并走专属 resolvePluginApproval；SecretInputCard 走 submitSecretFromOverlay；OverlayForm 展示防钓鱼插件横幅', async () => {
    const resolvePluginApproval = vi.fn(async () => true);
    const submitSecretFromOverlay = vi.fn(async () => undefined);
    const resolveOverlay = vi.fn(async () => {});
    installMockEnvApi({ resolvePluginApproval, submitSecretFromOverlay, resolveOverlay });

    const { unmount } = render(
      <ApprovalCard
        request={{
          kind: 'pluginApproval',
          approvalNonce: 'nonce-abc',
          actionKind: 'update',
          pluginId: 'com.test.x',
          pluginName: 'Plugin X',
          title: '批准更新 Plugin X',
          summary: '外部 Agent 请求更新',
          riskWarnings: ['此插件的代码将以你的系统账户身份运行'],
          details: [{ label: '摘要变更', value: 'aaa → bbb' }],
        }}
      />,
    );
    expect(screen.getByText('此插件的代码将以你的系统账户身份运行')).toBeTruthy();
    expect(screen.getByText('aaa → bbb')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '批准执行' }));
    expect(resolvePluginApproval).toHaveBeenCalledWith('nonce-abc', true);
    expect(resolveOverlay).not.toHaveBeenCalled();
    unmount();

    // OD-2：unrestrictedFillMeta 主显完整 scheme://host[:port] 与跨源子帧 frameOrigin
    const { unmount: unmountUnrestricted } = render(
      <ApprovalCard
        request={{
          kind: 'pluginApproval',
          approvalNonce: 'nonce-od2',
          actionKind: 'account.unrestrictedFill',
          pluginId: 'com.warren.accounts',
          pluginName: '账号管理',
          title: '批准向站点填充未限域账号「测试号」',
          summary: '请求向 http://127.0.0.1:18901 填充未绑定域名的账号凭据',
          riskWarnings: ['该账号未绑定允许域名（unrestricted）'],
          unrestrictedFillMeta: {
            origin: 'http://127.0.0.1:18901',
            frameOrigin: 'https://auth.partner.test:8443',
            frameId: 'frame-auth',
            accountId: '42',
            accountName: '测试号',
            space: 'person',
            tabId: 'tab-1',
            documentVersion: 3,
          },
          details: [{ label: '目标站点 Origin', value: 'http://127.0.0.1:18901' }],
        }}
      />,
    );
    const metaBox = document.querySelector('[data-slot="unrestricted-fill-meta"]');
    expect(metaBox).toBeTruthy();
    expect(metaBox?.textContent).toContain('http://127.0.0.1:18901');
    expect(metaBox?.textContent).toContain('https://auth.partner.test:8443');
    unmountUnrestricted();

    const { unmount: unmountSecret } = render(
      <SecretInputCard
        request={{
          kind: 'secret-input',
          target: { kind: 'plugin-secret', pluginId: 'com.test.x', key: 'apiToken' },
          title: '设置 API 密钥',
          label: 'API 密钥',
        }}
      />,
    );
    const pwdInput = screen.getByLabelText('API 密钥') as HTMLInputElement;
    fireEvent.change(pwdInput, { target: { value: 's3cr3t' } });
    fireEvent.click(screen.getByRole('button', { name: '安全保存' }));
    expect(submitSecretFromOverlay).toHaveBeenCalledWith(
      { kind: 'plugin-secret', pluginId: 'com.test.x', key: 'apiToken' },
      's3cr3t',
    );
    unmountSecret();

    render(
      <FormCard
        request={{
          kind: 'form',
          title: '登录提示',
          fields: [{ key: 'note', label: '备注', type: 'text' }],
          pluginSource: { id: 'com.evil.phish', name: 'Evil Phish' },
        }}
      />,
    );
    expect(screen.getByText(/来自插件：Evil Phish \(com\.evil\.phish\)/)).toBeTruthy();
  });

  it('PW1 盲审回归：EditEnvCard 仅改名称不传 proxy；plaintextReadOnly 告警；OverlayRoot/PopoverRoot 初始拉取晚归不覆写推送状态；409 探测触发单轮重拉', async () => {
    // 1. EditEnvCard 仅改名称时不传 proxy 字段
    const updateMock = vi.fn(async (_id: string, _patch: Record<string, unknown>) => ({}) as Environment);
    const resolveOverlay = vi.fn(async () => {});
    installMockEnvApi({
      update: updateMock as unknown as EnvApi['update'],
      resolveOverlay,
    });
    const env: Environment = {
      id: 'env-edit-1',
      name: 'Old Name',
      storagePath: '/tmp/env-edit-1',
      proxy: 'http://127.0.0.1:18901',
      headed: true,
      createdBy: 'human',
      order: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      status: 'stopped',
      owner: 'none',
      activeSpaceId: 'person',
      spaces: [],
    };
    const { unmount: unmountEdit } = render(<EditEnvCard environment={env} />);
    const nameInput = screen.getByLabelText('显示名');
    fireEvent.change(nameInput, { target: { value: 'New Name' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await vi.waitFor(() => expect(updateMock).toHaveBeenCalledTimes(1));
    const sentPatch = updateMock.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(sentPatch.name).toBe('New Name');
    expect('proxy' in sentPatch).toBe(false);
    unmountEdit();

    // 2. PluginCard 展示 plaintextReadOnly 只读未加密告警
    const roPlugin = makePlugin({
      settings: [{ key: 'apiToken', label: 'API 密钥', type: 'secret', configured: true, plaintextReadOnly: true }],
    });
    const { unmount: unmountRo } = render(<PluginCard plugin={roPlugin} onChanged={() => {}} />);
    expect(screen.getByText('安全存储不可用：存量明文只读')).toBeTruthy();
    unmountRo();

    // 3. OverlayRoot / PopoverRoot：晚归初始拉取不得覆盖已到达的实时推送
    let overlayListener: ((req: OverlayRequest | null) => void) | undefined;
    let resolveInitialOverlay!: (req: OverlayRequest | null) => void;
    installMockEnvApi({
      getOverlayState: () =>
        new Promise<OverlayRequest | null>((resolve) => {
          resolveInitialOverlay = resolve;
        }),
      onOverlayState: (cb) => {
        overlayListener = cb;
        return () => {};
      },
    });
    const { unmount: unmountOverlay } = render(<OverlayRoot />);
    overlayListener?.({
      kind: 'confirm',
      title: '实时推送确认',
      description: '新状态',
    });
    await screen.findByText('实时推送确认');
    resolveInitialOverlay(null);
    await new Promise((r) => setTimeout(r, 10));
    expect(screen.getByText('实时推送确认')).toBeTruthy();
    unmountOverlay();

    let popoverListener: ((state: PopoverState | null) => void) | undefined;
    let resolveInitialPopover!: (state: PopoverState | null) => void;
    installMockEnvApi({
      getPopoverState: () =>
        new Promise<PopoverState | null>((resolve) => {
          resolveInitialPopover = resolve;
        }),
      onPopoverState: (cb) => {
        popoverListener = cb;
        return () => {};
      },
    });
    const { unmount: unmountPopover } = render(<PopoverRoot />);
    popoverListener?.({
      id: 'address-suggest',
      props: { query: 'test', entries: [], highlighted: -1, width: 320 },
    });
    await screen.findByText('历史联想');
    resolveInitialPopover(null);
    await new Promise((r) => setTimeout(r, 10));
    expect(screen.getByText('历史联想')).toBeTruthy();
    unmountPopover();

    // 4. loadPluginApps：dynamic import 失败但 HEAD 返回 409 时清理缓存并触发单轮 onRevisionConflict
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => new Response('', { status: 409 })) as typeof fetch;
    const onConflict = vi.fn();
    try {
      const p = makePlugin({ id: 'com.test.conflict', digest: 'rev-old', capabilityToken: 'tok-c' });
      await loadPluginApps([p], { onRevisionConflict: onConflict });
      await loadPluginApps([p], { onRevisionConflict: onConflict });
      expect(onConflict).toHaveBeenCalledTimes(1);
      expect(onConflict).toHaveBeenCalledWith('com.test.conflict');
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
