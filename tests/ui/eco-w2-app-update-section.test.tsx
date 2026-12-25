import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GeneralPanel } from '@/features/settings/general-panel';
import { refreshPluginsAndSettings } from '@/state/plugin-store';
import type { AppUpdateApplyResult, AppUpdateInstallPreflight, AppUpdateStatus } from '@shared/types';
import { installMockEnvApi } from './setup';

describe('Eco-W2 UI: AppUpdateSection 启动回执、升级预检确认与退化目录指引', () => {
  beforeEach(() => {
    installMockEnvApi();
  });

  it('保留既有更新设置 data-setting-id 锚点，并展示重启后的 bootReceipt 横幅', async () => {
    const status: AppUpdateStatus = {
      currentVersion: '0.5.0',
      channel: 'stable',
      available: false,
      checkedAt: '2026-12-26T00:00:00.000Z',
      bootReceipt: {
        status: 'updated',
        fromVersion: '0.4.0',
        targetVersion: '0.5.0',
        currentVersion: '0.5.0',
        recordedAt: '2026-12-26T00:00:00.000Z',
        message: '已成功更新至 v0.5.0',
      },
    };
    installMockEnvApi({
      appUpdateStatus: vi.fn(async () => status),
    });
    await refreshPluginsAndSettings(false);

    render(<GeneralPanel />);

    await waitFor(() => {
      const banner = document.querySelector('[data-slot="app-update-boot-receipt"]');
      expect(banner?.getAttribute('data-status')).toBe('updated');
      expect(banner?.textContent).toContain('已成功更新至 v0.5.0');
    });

    expect(document.querySelector('[data-setting-id="general.updates"]')).not.toBeNull();
    expect(document.querySelector('[data-setting-id="general.update-interval"]')).not.toBeNull();
    expect(document.querySelector('[data-setting-id="general.update-version"]')).not.toBeNull();
  });

  it('存在运行中环境、租约、脏页与不兼容插件时弹出确认框，确认后传 confirmForceClose: true', async () => {
    const status: AppUpdateStatus = {
      currentVersion: '0.4.0',
      channel: 'stable',
      available: true,
      latest: {
        version: '0.5.0',
        tag: 'v0.5.0',
        zipName: 'Warren-darwin-arm64-0.5.0.zip',
        zipUrl: 'https://example.invalid/update.zip',
        sha256: 'c'.repeat(64),
      },
      downloaded: {
        path: '/tmp/Warren-darwin-arm64-0.5.0.zip',
        bytes: 1024,
        verifiedTeamId: 'TEAM123456',
      },
    };
    const preflight: AppUpdateInstallPreflight = {
      ready: true,
      targetVersion: '0.5.0',
      downloadedPath: status.downloaded!.path,
      canAutoReplaceApp: true,
      runningEnvironments: 2,
      hasRunningEnvironments: true,
      hasActiveAgentLease: true,
      dirtyEnvironmentIds: ['checkout-env'],
      incompatiblePlugins: [
        {
          id: 'legacy-plugin',
          name: '老旧插件',
          version: '0.9.0',
          engineRange: '<0.5.0',
          reason: '插件要求 warren <0.5.0，升级到 0.5.0 后将进入不兼容态',
        },
      ],
      hasRisks: true,
      riskReasons: ['运行中环境', '活跃租约', '脏页', '不兼容插件'],
    };
    const appPrepareInstallUpdate = vi.fn(async () => preflight);
    const appApplyDownloadedUpdate = vi.fn(async (): Promise<AppUpdateApplyResult> => ({
      ok: true,
      mode: 'auto-replace',
      preflight,
      message: '更新包 v0.5.0 已就绪，正在退出并替换应用…',
    }));

    installMockEnvApi({
      appUpdateStatus: vi.fn(async () => status),
      appPrepareInstallUpdate,
      appApplyDownloadedUpdate,
    });
    await refreshPluginsAndSettings(false);

    render(<GeneralPanel />);

    await waitFor(() => {
      expect(document.querySelector('[data-slot="app-update-install"]')).not.toBeNull();
    });

    fireEvent.click(document.querySelector<HTMLButtonElement>('[data-slot="app-update-install"]')!);

    await waitFor(() => {
      expect(appPrepareInstallUpdate).toHaveBeenCalledTimes(1);
      const dialog = document.querySelector('[data-slot="app-update-preflight-dialog"]');
      expect(dialog).not.toBeNull();
      expect(dialog?.textContent).toContain('2 个运行中环境');
      expect(dialog?.textContent).toContain('活跃 Agent 控制权租约');
      expect(dialog?.textContent).toContain('checkout-env');
      expect(dialog?.textContent).toContain('老旧插件');
    });

    fireEvent.click(document.querySelector<HTMLButtonElement>('[data-slot="app-update-confirm-install"]')!);

    await waitFor(() => {
      expect(appApplyDownloadedUpdate).toHaveBeenCalledWith({ confirmForceClose: true });
    });
  });

  it('canAutoReplaceApp === false 时展示退化原因并提供「打开安装包目录」主动作', async () => {
    const status: AppUpdateStatus = {
      currentVersion: '0.4.0',
      channel: 'stable',
      available: true,
      latest: {
        version: '0.5.0',
        tag: 'v0.5.0',
        zipName: 'Warren-darwin-arm64-0.5.0.zip',
        zipUrl: 'https://example.invalid/update.zip',
        sha256: 'd'.repeat(64),
      },
      downloaded: {
        path: '/tmp/Warren-darwin-arm64-0.5.0.zip',
        bytes: 1024,
      },
    };
    const appRevealDownloadedUpdate = vi.fn(async () => ({ opened: true, path: status.downloaded!.path }));
    installMockEnvApi({
      appUpdateStatus: vi.fn(async () => status),
      appPrepareInstallUpdate: vi.fn(async () => ({
        ready: true,
        targetVersion: '0.5.0',
        downloadedPath: status.downloaded!.path,
        canAutoReplaceApp: false,
        fallbackReason: '当前应用运行在只读挂载卷（/Volumes/...）内，请先拖入「应用程序」目录后再更新',
        runningEnvironments: 0,
        hasRunningEnvironments: false,
        hasActiveAgentLease: false,
        dirtyEnvironmentIds: [],
        incompatiblePlugins: [],
        hasRisks: false,
        riskReasons: [],
      })),
      appRevealDownloadedUpdate,
    });
    await refreshPluginsAndSettings(false);

    render(<GeneralPanel />);

    await waitFor(() => {
      expect(document.querySelector('[data-slot="app-update-install"]')).not.toBeNull();
    });

    fireEvent.click(document.querySelector<HTMLButtonElement>('[data-slot="app-update-install"]')!);

    await waitFor(() => {
      const dialog = document.querySelector('[data-slot="app-update-preflight-dialog"]');
      expect(dialog?.textContent).toContain('/Volumes/...');
      expect(screen.getByRole('button', { name: '打开安装包目录' })).toBeTruthy();
    });

    fireEvent.click(document.querySelector<HTMLButtonElement>('[data-slot="app-update-reveal-folder"]')!);
    await waitFor(() => {
      expect(appRevealDownloadedUpdate).toHaveBeenCalledTimes(1);
    });
  });

  it('无风险且可自动替换时直接调用 appApplyDownloadedUpdate({ confirmForceClose: false })', async () => {
    const status: AppUpdateStatus = {
      currentVersion: '0.4.0',
      channel: 'stable',
      available: true,
      latest: {
        version: '0.5.0',
        tag: 'v0.5.0',
        zipName: 'Warren-darwin-arm64-0.5.0.zip',
        zipUrl: 'https://example.invalid/update.zip',
        sha256: 'e'.repeat(64),
      },
      downloaded: {
        path: '/tmp/Warren-darwin-arm64-0.5.0.zip',
        bytes: 1024,
        verifiedTeamId: 'TEAM123456',
      },
    };
    const preflight: AppUpdateInstallPreflight = {
      ready: true,
      targetVersion: '0.5.0',
      downloadedPath: status.downloaded!.path,
      canAutoReplaceApp: true,
      runningEnvironments: 0,
      hasRunningEnvironments: false,
      hasActiveAgentLease: false,
      dirtyEnvironmentIds: [],
      incompatiblePlugins: [],
      hasRisks: false,
      riskReasons: [],
    };
    const appApplyDownloadedUpdate = vi.fn(async (): Promise<AppUpdateApplyResult> => ({
      ok: true,
      mode: 'auto-replace',
      preflight,
      message: '更新包 v0.5.0 已就绪，正在退出并替换应用…',
    }));

    installMockEnvApi({
      appUpdateStatus: vi.fn(async () => status),
      appPrepareInstallUpdate: vi.fn(async () => preflight),
      appApplyDownloadedUpdate,
    });
    await refreshPluginsAndSettings(false);

    render(<GeneralPanel />);

    await waitFor(() => {
      expect(document.querySelector('[data-slot="app-update-install"]')).not.toBeNull();
    });

    fireEvent.click(document.querySelector<HTMLButtonElement>('[data-slot="app-update-install"]')!);

    await waitFor(() => {
      expect(appApplyDownloadedUpdate).toHaveBeenCalledWith({ confirmForceClose: false });
      expect(document.querySelector('[data-slot="app-update-preflight-dialog"]')).toBeNull();
    });
  });

  it('blockedVersion === latest.version 时禁用「安装更新并重启」按钮', async () => {
    const status: AppUpdateStatus = {
      currentVersion: '0.4.0',
      channel: 'stable',
      available: false,
      blockedVersion: '0.5.0',
      latest: {
        version: '0.5.0',
        tag: 'v0.5.0',
        zipName: 'Warren-darwin-arm64-0.5.0.zip',
        zipUrl: 'https://example.invalid/update.zip',
        sha256: 'f'.repeat(64),
      },
      downloaded: {
        path: '/tmp/Warren-darwin-arm64-0.5.0.zip',
        bytes: 1024,
        verifiedTeamId: 'TEAM123456',
      },
    };

    installMockEnvApi({
      appUpdateStatus: vi.fn(async () => status),
    });
    await refreshPluginsAndSettings(false);

    render(<GeneralPanel />);

    await waitFor(() => {
      const btn = document.querySelector<HTMLButtonElement>('[data-slot="app-update-install"]');
      expect(btn).not.toBeNull();
      expect(btn?.disabled).toBe(true);
    });
  });
});
