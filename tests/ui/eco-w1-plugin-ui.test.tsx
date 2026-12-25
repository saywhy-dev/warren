import type * as React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { PluginBoundary } from '@/app/plugin-surfaces';
import { PluginAttentionBanner } from '@/features/plugins/plugin-attention-banner';
import { PluginPreviewDialog } from '@/features/plugins/plugin-preview-dialog';
import { PluginTrustBadge } from '@/features/plugins/plugin-trust-badge';
import { PluginsPanel } from '@/features/plugins/plugins-panel';
import type { InstalledPlugin, PluginSourcePreview } from '@shared/types';
import { installMockEnvApi } from './setup';

function makePlugin(overrides: Partial<InstalledPlugin> = {}): InstalledPlugin {
  return {
    id: 'com.test.sample',
    name: '示例插件',
    version: '1.0.0',
    apiVersion: '4',
    packageName: 'warren-plugin-sample',
    runtime: 'sandbox',
    permissions: ['environment.read'],
    granted: ['environment.read'],
    needsConfirmation: [],
    enabled: false,
    skillExposed: true,
    status: 'disabled',
    contributes: { commands: [], settings: [], surfaces: [], rpc: [] },
    settings: [],
    dir: '/tmp/sample',
    installedAt: new Date().toISOString(),
    digest: 'abc',
    source: 'path:/tmp/sample',
    resolved: '/tmp/sample',
    ...overrides,
  };
}

function makePreview(overrides: Partial<PluginSourcePreview> = {}): PluginSourcePreview {
  return {
    id: 'com.test.third',
    name: '第三方示例',
    version: '1.0.0',
    apiVersion: '4',
    packageName: 'third-sample',
    runtime: 'sandbox',
    hasApp: false,
    source: 'git:https://example.com/repo.git#v1.0.0',
    resolved: 'b'.repeat(40),
    digest: 'c'.repeat(64),
    trustTier: 'third-party',
    permissions: ['environment.read', 'network.fetch'],
    confirmPermissions: ['network.fetch'],
    deniedPermissions: [],
    compatible: true,
    alreadyInstalled: false,
    ...overrides,
  };
}

describe('Eco-W1 插件安全网 UI 组件', () => {
  it('PluginTrustBadge 渲染权威信任徽章并在缺失时 fail-closed 为第三方未审核', () => {
    const { rerender } = render(<PluginTrustBadge trustTier="official" />);
    expect(screen.getByText('官方内置')).toBeTruthy();

    rerender(<PluginTrustBadge trustTier="dev" />);
    expect(screen.getByText('开发链接')).toBeTruthy();

    rerender(<PluginTrustBadge trustTier="third-party" />);
    expect(screen.getByText('第三方 · 未审核')).toBeTruthy();

    rerender(<PluginTrustBadge />);
    expect(screen.getByText('第三方 · 未审核')).toBeTruthy();
  });

  it('PluginAttentionBanner 渲染安全模式、不兼容与崩溃熔断横幅并响应操作', () => {
    const onCheckUpdates = vi.fn();
    const onUninstall = vi.fn();
    const onRestoreEnable = vi.fn();
    const onExitSafeMode = vi.fn();
    const incompat = makePlugin({
      id: 'com.test.incompat',
      name: '旧插件',
      status: 'incompatible',
      incompatibleReason: 'apiVersion 3 不兼容',
    });
    const breaker = makePlugin({
      id: 'com.test.breaker',
      name: '崩插件',
      status: 'error',
      autoDisabledReason: '10s 内连续崩溃 2 次',
    });

    render(
      <PluginAttentionBanner
        plugins={[incompat, breaker]}
        safeMode={{ active: true, reason: 'boot-crash-loop', consecutiveUnreadyBoots: 2 }}
        onCheckUpdates={onCheckUpdates}
        onUninstall={onUninstall}
        onRestoreEnable={onRestoreEnable}
        onExitSafeMode={onExitSafeMode}
      />,
    );

    expect(screen.getByText(/当前处于安全模式/)).toBeTruthy();
    expect(screen.getByText(/旧插件.*不兼容/)).toBeTruthy();
    expect(screen.getByText(/崩插件.*自动熔断停用/)).toBeTruthy();

    fireEvent.click(screen.getByText('退出安全模式并重启'));
    fireEvent.click(screen.getByText('检查更新'));
    fireEvent.click(screen.getByText('恢复启用'));
    expect(onExitSafeMode).toHaveBeenCalledTimes(1);
    expect(onCheckUpdates).toHaveBeenCalledTimes(1);
    expect(onRestoreEnable).toHaveBeenCalledWith(breaker);
  });

  it('PluginPreviewDialog 在 gitTagMoved 时阻塞确认直至用户勾选核验', () => {
    const onConfirm = vi.fn();
    const preview = makePreview({
      gitTagMoved: { previousSha: 'a'.repeat(40), nextSha: 'b'.repeat(40), ref: 'v1.0.0' },
    });

    render(
      <PluginPreviewDialog preview={preview} installing={false} onClose={() => undefined} onConfirm={onConfirm} />,
    );

    expect(screen.getByText(/非安全沙箱/)).toBeTruthy();
    expect(screen.getByText(/检测到 Git Tag \/ 引用指向变更/)).toBeTruthy();
    const confirmBtn = screen.getByRole('button', { name: '确认安装' }) as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(true);

    fireEvent.click(screen.getByRole('checkbox'));
    expect(confirmBtn.disabled).toBe(false);
    fireEvent.click(confirmBtn);
    expect(onConfirm).toHaveBeenCalledWith({ expectedDigest: preview.digest, allowTagMove: true });
  });

  it('PluginBoundary 错误兜底提供「停用此插件」与「安全模式重启」逃生按钮', () => {
    const pluginDisable = vi.fn(async () => undefined);
    const relaunchSafeMode = vi.fn(async () => ({ ok: true }));
    installMockEnvApi({ pluginDisable, relaunchSafeMode });
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    function Boom(): React.ReactElement {
      throw new Error('render boom');
    }

    try {
      render(
        <PluginBoundary pluginId="com.test.boom" title="爆炸插件">
          <Boom />
        </PluginBoundary>,
      );
      expect(screen.getByText(/render boom/)).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: '停用此插件' }));
      fireEvent.click(screen.getByRole('button', { name: '安全模式重启' }));
      expect(pluginDisable).toHaveBeenCalledWith('com.test.boom');
      expect(relaunchSafeMode).toHaveBeenCalledTimes(1);
    } finally {
      errSpy.mockRestore();
    }
  });

  it('PluginsPanel 保留不兼容卡片并展示常驻信任徽章；粘贴源安装先触发 previewSource', async () => {
    const preview = makePreview();
    const pluginPreviewSource = vi.fn(async () => preview);
    const pluginInstall = vi.fn(async () => ({ cancelled: false, plugin: makePlugin({ id: preview.id }) }));
    installMockEnvApi({
      pluginPreviewSource,
      pluginInstall,
      safeModeStatus: vi.fn(async () => ({ active: false, consecutiveUnreadyBoots: 0 })),
    });

    const incompat = makePlugin({
      id: 'com.test.legacy',
      name: '历史插件',
      status: 'incompatible',
      trustTier: 'third-party',
      incompatibleReason: 'apiVersion 3 不兼容',
    });

    render(<PluginsPanel onChanged={() => undefined} plugins={[incompat]} pluginErrors={[]} />);
    expect(screen.getByText('历史插件')).toBeTruthy();
    expect(screen.getByText('不兼容')).toBeTruthy();
    expect(screen.getByText('第三方 · 未审核')).toBeTruthy();

    // P2-2: 不兼容插件卡片的启用与重载按钮必须处于禁用态
    expect((screen.getByRole('button', { name: '启用' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: '重载插件' }) as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(screen.getByText(/开发者与高级安装/));
    const input = screen.getByPlaceholderText(/输入 path:/);
    fireEvent.change(input, { target: { value: 'git:https://example.com/repo.git#v1.0.0' } });
    fireEvent.click(screen.getByRole('button', { name: /从源安装/ }));

    await waitFor(() => {
      expect(pluginPreviewSource).toHaveBeenCalledWith('git:https://example.com/repo.git#v1.0.0');
    });
    expect(pluginInstall).not.toHaveBeenCalled();
    expect(await screen.findByText(/安装前预览 · 第三方示例/)).toBeTruthy();
  });

  it('P1-2 回归: 确认安装第一个 gitTagMoved 插件后再预览第二个时 allowTagMove 默认重置为未勾选', async () => {
    const previewA = makePreview({
      id: 'com.test.tag-a',
      name: 'Tag插件A',
      source: 'git:https://example.com/a.git#v1.0.0',
      digest: '1'.repeat(64),
      gitTagMoved: { previousSha: 'a'.repeat(40), nextSha: 'b'.repeat(40), ref: 'v1.0.0' },
    });
    const previewB = makePreview({
      id: 'com.test.tag-b',
      name: 'Tag插件B',
      source: 'git:https://example.com/b.git#v2.0.0',
      digest: '2'.repeat(64),
      gitTagMoved: { previousSha: 'c'.repeat(40), nextSha: 'd'.repeat(40), ref: 'v2.0.0' },
    });
    const pluginPreviewSource = vi.fn(async (src: string) => (src.includes('/a.git') ? previewA : previewB));
    const pluginInstall = vi.fn(async () => ({ cancelled: false, plugin: makePlugin({ id: previewA.id }) }));
    installMockEnvApi({
      pluginPreviewSource,
      pluginInstall,
      safeModeStatus: vi.fn(async () => ({ active: false, consecutiveUnreadyBoots: 0 })),
    });

    render(<PluginsPanel onChanged={() => undefined} plugins={[]} pluginErrors={[]} />);
    fireEvent.click(screen.getByText(/开发者与高级安装/));
    const input = screen.getByPlaceholderText(/输入 path:/);

    // 预览并勾选安装 A
    fireEvent.change(input, { target: { value: previewA.source } });
    fireEvent.click(screen.getByRole('button', { name: /从源安装/ }));
    expect(await screen.findByText(/Tag插件A/)).toBeTruthy();
    const confirmA = screen.getByRole('button', { name: '确认安装' }) as HTMLButtonElement;
    expect(confirmA.disabled).toBe(true);
    fireEvent.click(screen.getByRole('checkbox'));
    expect(confirmA.disabled).toBe(false);
    fireEvent.click(confirmA);
    await waitFor(() => {
      expect(pluginInstall).toHaveBeenCalledWith(previewA.source, {
        expectedDigest: previewA.digest,
        allowTagMove: true,
      });
    });

    // 再预览 B：复选框必须默认为未勾选，确认安装必须为禁用态
    fireEvent.change(input, { target: { value: previewB.source } });
    fireEvent.click(screen.getByRole('button', { name: /从源安装/ }));
    expect(await screen.findByText(/Tag插件B/)).toBeTruthy();
    const confirmB = screen.getByRole('button', { name: '确认安装' }) as HTMLButtonElement;
    expect(confirmB.disabled).toBe(true);
    expect((screen.getByRole('checkbox') as HTMLElement).getAttribute('aria-checked')).toBe('false');
  });
});
