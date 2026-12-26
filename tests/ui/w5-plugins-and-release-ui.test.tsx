import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { toast } from 'sonner';
import { TooltipProvider } from '@/components/ui/tooltip';
import { PluginsPanel } from '@/features/plugins/plugins-panel';
import { AgentPanel } from '@/features/settings/agent-panel';
import { GeneralPanel } from '@/features/settings/general-panel';
import { refreshPluginsAndSettings } from '@/state/plugin-store';
import type {
  AppUpdateStatus,
  CliLauncherStatus,
  InstalledPlugin,
  OfficialPluginCatalogItem,
  OfficialPluginPreview,
} from '@shared/types';
import { installMockEnvApi } from './setup';

const WHISTLE_ITEM: OfficialPluginCatalogItem = {
  id: 'com.warren.whistle',
  name: 'Whistle 代理',
  taskTitle: '调试网络流量与本地代理',
  taskSummary: '为指定环境托管隔离的 Whistle 本地代理，支持抓包、Mock 与请求重放。',
  version: '0.3.2',
  apiVersion: '4',
  packageName: 'warren-plugin-whistle',
  archiveFileName: 'com.warren.whistle-0.3.2.tgz',
  sha256: '20b01fabc549241963aabd3198026957c41f8c31350295d758e3c66b0249360b',
  bytes: 3_943_137,
  runtime: 'host',
  permissions: ['environment.read', 'environment.write', 'storage.write', 'rpc.serve', 'ui.mount', 'browser.navigate'],
  dataDirRelative: 'core/plugin-data/com.warren.whistle',
  whenToUse: '需要在隔离浏览器环境中抓包排障、Mock 接口或注入延迟/错误码时。',
  whenNotToUse: '仅需浏览器内置 DevTools 网络面板做一次性查看时。',
  securityNotes: [
    'runtime 为 "host"：以独立全权 Node 本地进程运行（并非安全沙箱）。',
    '绑定环境后流量会经过本地代理端口，并写入及信任本地 CA 根证书（trusted-ca.pem）。',
  ],
  uninstallRegularImpact: '停止运行、撤销授权、恢复被接管代理为直连，并保留 core/plugin-data/com.warren.whistle。',
  uninstallPurgeImpact: '物理删除 core/plugin-data/com.warren.whistle、插件 KV/设置与日志。',
};

const ACCOUNTS_ITEM: OfficialPluginCatalogItem = {
  id: 'com.warren.accounts',
  name: '账号管理',
  taskTitle: '管理测试与开发账号',
  taskSummary: '保存测试或可丢弃开发账号，支持站点匹配与自动填充；Agent 通道不返回明文。',
  version: '0.2.0',
  apiVersion: '4',
  packageName: 'warren-plugin-account-manager',
  archiveFileName: 'com.warren.accounts-0.2.0.tgz',
  sha256: '1fbd0a57398c4eccb3a1463e3addacad4a45af6586b62dfae8826a6caf4956a0',
  bytes: 70_065,
  runtime: 'sandbox',
  permissions: ['environment.read', 'storage.write', 'rpc.serve', 'vault.fill', 'ui.mount', 'browser.input'],
  dataDirRelative: 'core/plugin-data/com.warren.accounts',
  whenToUse: '需要为测试环境与可丢弃开发账号做站点匹配与自动填充时。',
  whenNotToUse: '高敏生产账号或银行/企业 SSO 主账号——请改用内置加密 Vault。',
  securityNotes: [
    'runtime 为 "sandbox"：运行在 node:vm 中（挡误用与越权，不挡恶意代码）。',
    '未配置域名时按 Agent-first 策略打标 unrestricted（「未设域名限制」）。',
  ],
  plaintextWarning:
    '账号、密码、TOTP 与备注以明文保存在独立目录 core/plugin-data/com.warren.accounts/data.db（不接系统加密 Vault），仅限可丢弃测试/开发账号使用。',
  vaultAlternativeNote: '高敏生产凭据请改用系统加密 Vault（safeStorage / macOS Keychain 加密，无 reveal 明文通道）。',
  uninstallRegularImpact: '停止运行、撤销授权与密钥，并保留 core/plugin-data/com.warren.accounts/data.db。',
  uninstallPurgeImpact: '物理删除 core/plugin-data/com.warren.accounts（含明文 data.db）、设置与日志。',
};

function makeInstalledPlugin(overrides: Partial<InstalledPlugin> = {}): InstalledPlugin {
  return {
    id: 'com.warren.whistle',
    name: 'Whistle 代理',
    version: '0.3.2',
    apiVersion: '4',
    packageName: 'warren-plugin-whistle',
    runtime: 'host',
    enabled: true,
    status: 'running',
    permissions: ['environment.read', 'environment.write'],
    granted: ['environment.read', 'environment.write'],
    needsConfirmation: [],
    settings: [],
    skillExposed: true,
    contributes: { commands: [], settings: [], surfaces: [], rpc: [] },
    dir: '/tmp/plugins/com.warren.whistle',
    installedAt: '2026-12-25T00:00:00.000Z',
    digest: '0'.repeat(64),
    source: 'official:com.warren.whistle',
    resolved: '/tmp/plugins/com.warren.whistle',
    ...overrides,
  };
}

function makeCliStatus(overrides: Partial<CliLauncherStatus> = {}): CliLauncherStatus {
  return {
    launcherPath: '/Users/test/.local/bin/warren',
    installed: false,
    managedByWarren: false,
    conflictExistingFile: false,
    brokenTarget: false,
    targetAppExecPath: '',
    targetCliScriptPath: '',
    currentAppExecPath: '/Applications/Warren.app/Contents/MacOS/Warren',
    currentCliScriptPath: '/Applications/Warren.app/Contents/Resources/bin/warren.mjs',
    inPath: true,
    pathSnippet: 'export PATH="$HOME/.local/bin:$PATH"',
    ...overrides,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('W5 F22 UI: 官方任务插件目录、零副作用预览、高级源折叠与透明分级卸载', () => {
  it('展示双官方用例卡（含 Whistle host 与 Account Manager 明文警示/Vault 对比），预览取消零安装，确认后离线安装且不绕过授权', async () => {
    const successSpy = vi.spyOn(toast, 'success');
    const previewOfficialPlugin = vi.fn(async (id: string): Promise<OfficialPluginPreview> => {
      const item = id === WHISTLE_ITEM.id ? WHISTLE_ITEM : ACCOUNTS_ITEM;
      return {
        item,
        archiveExists: true,
        sha256Verified: true,
        apiCompatible: true,
        hostApiVersion: '4',
        alreadyInstalled: false,
      };
    });
    const installOfficialPlugin = vi.fn(async (id: string) =>
      makeInstalledPlugin({ id, enabled: false, status: 'disabled' }),
    );
    const onChanged = vi.fn();

    const mocks = installMockEnvApi({
      officialPlugins: vi.fn(async () => [WHISTLE_ITEM, ACCOUNTS_ITEM]),
      previewOfficialPlugin,
      installOfficialPlugin,
    });

    render(
      <TooltipProvider>
        <PluginsPanel onChanged={onChanged} plugins={[]} pluginErrors={[]} />
      </TooltipProvider>,
    );

    await waitFor(() => {
      expect(document.querySelectorAll('[data-slot="official-plugin-card"]').length).toBe(2);
    });
    expect(document.querySelector('[data-slot="official-plugins-toggle"]')?.getAttribute('aria-expanded')).toBe('true');

    const whistleCard = document.querySelector<HTMLElement>(
      '[data-slot="official-plugin-card"][data-plugin-id="com.warren.whistle"]',
    )!;
    expect(whistleCard.textContent).toContain('调试网络流量与本地代理');
    expect(whistleCard.textContent).toContain('runtime: "host"');
    expect(whistleCard.textContent).toContain('trusted-ca.pem');
    expect(whistleCard.textContent).toContain('适用场景：');
    expect(whistleCard.textContent).toContain('不适用场景：');

    const accountsCard = document.querySelector<HTMLElement>(
      '[data-slot="official-plugin-card"][data-plugin-id="com.warren.accounts"]',
    )!;
    expect(accountsCard.textContent).toContain('管理测试与开发账号');
    expect(accountsCard.textContent).toContain('runtime: "sandbox"');
    expect(accountsCard.querySelector('[data-slot="official-plugin-plaintext-warning"]')?.textContent).toContain(
      'core/plugin-data/com.warren.accounts/data.db',
    );
    expect(accountsCard.textContent).toContain('Vault');

    // 高级自定义源默认收起，点击可展开
    const advancedToggle = document.querySelector<HTMLButtonElement>('[data-slot="advanced-plugin-source-toggle"]')!;
    expect(advancedToggle.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(advancedToggle);
    await waitFor(() => {
      expect(advancedToggle.getAttribute('aria-expanded')).toBe('true');
    });

    // 1) 点 Whistle 预览 → 断言零副作用信息完整 → 点取消零安装调用
    fireEvent.click(whistleCard.querySelector<HTMLButtonElement>('[data-slot="official-plugin-preview-button"]')!);
    await waitFor(() => {
      expect(previewOfficialPlugin).toHaveBeenCalledWith('com.warren.whistle');
      expect(document.querySelector('[data-slot="official-plugin-preview-dialog"]')).not.toBeNull();
    });
    const dialog1 = document.querySelector<HTMLElement>('[data-slot="official-plugin-preview-dialog"]')!;
    expect(dialog1.textContent).toContain('已通过校验');
    expect(dialog1.textContent).toContain('插件 v4 / 宿主 v4');
    expect(dialog1.textContent).toContain('core/plugin-data/com.warren.whistle');
    expect(dialog1.textContent).toContain('常规卸载（默认）：');
    expect(dialog1.textContent).toContain('彻底卸载并销毁数据：');

    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    await waitFor(() => {
      expect(document.querySelector('[data-slot="official-plugin-preview-dialog"]')).toBeNull();
    });
    expect(installOfficialPlugin).toHaveBeenCalledTimes(0);
    expect(mocks.api.pluginInstall).toHaveBeenCalledTimes(0);

    // 2) 点 Account Manager 预览 → 含 unrestricted 未绑域名说明 → 点确认离线安装
    fireEvent.click(accountsCard.querySelector<HTMLButtonElement>('[data-slot="official-plugin-preview-button"]')!);
    await waitFor(() => {
      expect(previewOfficialPlugin).toHaveBeenCalledWith('com.warren.accounts');
      expect(document.querySelector('[data-slot="official-plugin-preview-dialog"]')).not.toBeNull();
    });
    const dialog2 = document.querySelector<HTMLElement>('[data-slot="official-plugin-preview-dialog"]')!;
    expect(dialog2.textContent).toContain('unrestricted');
    expect(dialog2.textContent).toContain('core/plugin-data/com.warren.accounts/data.db');

    fireEvent.click(dialog2.querySelector<HTMLButtonElement>('[data-slot="official-plugin-confirm-install"]')!);
    await waitFor(() => {
      expect(installOfficialPlugin).toHaveBeenCalledWith('com.warren.accounts');
      expect(onChanged).toHaveBeenCalledTimes(1);
      expect(successSpy).toHaveBeenCalledWith('已离线安装（默认停用，请核对权限后启用）');
    });
  });

  it('已安装的官方插件显示「已安装 vX.Y.Z」，SHA-256 校验失败时禁止确认安装', async () => {
    installMockEnvApi({
      officialPlugins: vi.fn(async () => [WHISTLE_ITEM, ACCOUNTS_ITEM]),
      previewOfficialPlugin: vi.fn(async (): Promise<OfficialPluginPreview> => ({
        item: ACCOUNTS_ITEM,
        archiveExists: true,
        sha256Verified: false,
        apiCompatible: false,
        hostApiVersion: '4',
        alreadyInstalled: false,
      })),
    });

    render(
      <TooltipProvider>
        <PluginsPanel onChanged={vi.fn()} plugins={[makeInstalledPlugin({ version: '0.3.2' })]} pluginErrors={[]} />
      </TooltipProvider>,
    );

    await waitFor(() => {
      const toggle = document.querySelector<HTMLButtonElement>('[data-slot="official-plugins-toggle"]');
      expect(toggle?.getAttribute('aria-expanded')).toBe('false');
      const whistleCard = document.querySelector(
        '[data-slot="official-plugin-card"][data-plugin-id="com.warren.whistle"]',
      );
      expect(whistleCard?.querySelector('[data-slot="official-plugin-installed-badge"]')?.textContent).toBe(
        '已安装 v0.3.2',
      );
    });

    const officialToggle = document.querySelector<HTMLButtonElement>('[data-slot="official-plugins-toggle"]')!;
    fireEvent.click(officialToggle);
    await waitFor(() => {
      expect(officialToggle.getAttribute('aria-expanded')).toBe('true');
    });

    const accountsCard = document.querySelector<HTMLElement>(
      '[data-slot="official-plugin-card"][data-plugin-id="com.warren.accounts"]',
    )!;
    fireEvent.click(accountsCard.querySelector<HTMLButtonElement>('[data-slot="official-plugin-preview-button"]')!);
    await waitFor(() => {
      const confirmBtn = document.querySelector<HTMLButtonElement>('[data-slot="official-plugin-confirm-install"]');
      expect(confirmBtn).not.toBeNull();
      expect(confirmBtn?.disabled).toBe(true);
    });
    expect(document.querySelector('[data-slot="official-plugin-preview-dialog"]')?.textContent).toContain('校验失败');
  });

  it('分级卸载保持原生 overlay 契约：默认常规卸载回报恢复代理，勾选彻底销毁返回 residualPaths 时展示残留告警与 openDataDir 入口', async () => {
    const successSpy = vi.spyOn(toast, 'success');
    const warningSpy = vi.spyOn(toast, 'warning');
    const openOverlay = vi.fn().mockResolvedValueOnce({ purgeData: false }).mockResolvedValueOnce({ purgeData: true });
    const pluginUninstall = vi
      .fn()
      .mockResolvedValueOnce({ removedCode: true, purgedData: false, restoredProxyEnvIds: ['env-a'] })
      .mockResolvedValueOnce({ removedCode: true, purgedData: true, residualPaths: ['/tmp/locked.db'] });
    const openDataDir = vi.fn(async () => ({ opened: true }));

    installMockEnvApi({
      openOverlay: openOverlay as unknown as import('@shared/types').EnvApi['openOverlay'],
      pluginUninstall,
      openDataDir,
    });

    render(
      <TooltipProvider>
        <PluginsPanel onChanged={vi.fn()} plugins={[makeInstalledPlugin()]} pluginErrors={[]} />
      </TooltipProvider>,
    );

    const uninstallBtn = screen.getByRole('button', { name: '卸载插件 Whistle 代理' });

    // 1) 常规卸载（默认 purgeData=false），验证分级说明文案与恢复代理提示
    fireEvent.click(uninstallBtn);
    await waitFor(() => {
      expect(openOverlay).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'form',
          destructive: true,
          submitLabel: '卸载',
          description: expect.stringContaining('core/plugin-data/com.warren.whistle'),
          fields: [
            expect.objectContaining({
              type: 'checkbox',
              key: 'purgeData',
              initial: false,
            }),
          ],
        }),
      );
      expect(pluginUninstall).toHaveBeenCalledWith('com.warren.whistle', { purgeData: false });
      expect(successSpy).toHaveBeenCalledWith(
        '已卸载插件「Whistle 代理」',
        expect.objectContaining({ description: expect.stringContaining('env-a') }),
      );
    });

    // 2) 彻底卸载（purgeData=true）返回 residualPaths 时，持久渲染告警并提供 openDataDir 按钮
    fireEvent.click(uninstallBtn);
    await waitFor(() => {
      expect(pluginUninstall).toHaveBeenCalledWith('com.warren.whistle', { purgeData: true });
      const alert = document.querySelector('[data-slot="plugin-uninstall-residuals"]');
      expect(alert).not.toBeNull();
      expect(alert?.textContent).toContain('/tmp/locked.db');
      expect(warningSpy).toHaveBeenCalled();
    });

    fireEvent.click(document.querySelector<HTMLButtonElement>('[data-slot="plugin-uninstall-open-data-dir"]')!);
    await waitFor(() => {
      expect(openDataDir).toHaveBeenCalledTimes(1);
    });
  });
});

describe('W5 F24.2 UI: AgentPanel 独立 warren 命令行启动器安装与诊断', () => {
  it('未安装态支持一键安装', async () => {
    const installCliLauncher = vi.fn(async () => ({
      ok: true,
      launcherPath: '/Users/test/.local/bin/warren',
      message: '已安装命令行启动器',
      status: makeCliStatus({ installed: true, managedByWarren: true }),
    }));
    installMockEnvApi({
      cliLauncherStatus: vi.fn(async () => makeCliStatus()),
      installCliLauncher,
    });

    render(<AgentPanel />);
    await waitFor(() => {
      expect(document.querySelector('[data-slot="cli-launcher-install"]')).not.toBeNull();
    });
    expect(document.querySelector('[data-setting-id="agent.cli-launcher"]')?.textContent).toContain(
      'ELECTRON_RUN_AS_NODE=1',
    );

    fireEvent.click(document.querySelector<HTMLButtonElement>('[data-slot="cli-launcher-install"]')!);
    await waitFor(() => {
      expect(installCliLauncher).toHaveBeenCalledWith(undefined);
      expect(document.querySelector('[data-slot="cli-launcher-status-badge"]')?.textContent).toBe('已安装且正常');
      expect(document.querySelector('[data-slot="cli-launcher-uninstall"]')).not.toBeNull();
    });
  });

  it('conflictExistingFile 醒目警示且不渲染覆盖安装或修复按钮', async () => {
    installMockEnvApi({
      cliLauncherStatus: vi.fn(async () =>
        makeCliStatus({ installed: true, managedByWarren: false, conflictExistingFile: true }),
      ),
    });

    render(<AgentPanel />);
    await waitFor(() => {
      expect(document.querySelector('[data-slot="cli-launcher-conflict"]')).not.toBeNull();
    });
    expect(document.querySelector('[data-slot="cli-launcher-install"]')).toBeNull();
    expect(document.querySelector('[data-slot="cli-launcher-repair"]')).toBeNull();
    expect(document.querySelector('[data-slot="cli-launcher-uninstall"]')).toBeNull();
  });

  it('brokenTarget 支持一键修复链接', async () => {
    const installCliLauncher = vi.fn(async () => ({
      ok: true,
      launcherPath: '/Users/test/.local/bin/warren',
      message: '已修复命令行链接',
      status: makeCliStatus({ installed: true, managedByWarren: true, brokenTarget: false }),
    }));
    installMockEnvApi({
      cliLauncherStatus: vi.fn(async () =>
        makeCliStatus({
          installed: true,
          managedByWarren: true,
          brokenTarget: true,
          targetAppExecPath: '/Old/Warren.app/Contents/MacOS/Warren',
        }),
      ),
      installCliLauncher,
    });

    render(<AgentPanel />);
    await waitFor(() => {
      expect(document.querySelector('[data-slot="cli-launcher-broken"]')).not.toBeNull();
      expect(document.querySelector('[data-slot="cli-launcher-repair"]')).not.toBeNull();
    });

    fireEvent.click(document.querySelector<HTMLButtonElement>('[data-slot="cli-launcher-repair"]')!);
    await waitFor(() => {
      expect(installCliLauncher).toHaveBeenCalledWith({ forceOverwriteWarren: true });
      expect(document.querySelector('[data-slot="cli-launcher-status-badge"]')?.textContent).toBe('已安装且正常');
    });
  });

  it('已受管安装且 !inPath 时提示 PATH 配置、支持复制与安全卸载', async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    const uninstallCliLauncher = vi.fn(async () => ({
      ok: true,
      launcherPath: '/Users/test/.local/bin/warren',
      message: '已卸载命令行启动器',
      status: makeCliStatus({ installed: false, managedByWarren: false, inPath: false }),
    }));
    installMockEnvApi({
      cliLauncherStatus: vi.fn(async () => makeCliStatus({ installed: true, managedByWarren: true, inPath: false })),
      uninstallCliLauncher,
    });

    render(<AgentPanel />);
    await waitFor(() => {
      expect(document.querySelector('[data-slot="cli-launcher-path-hint"]')).not.toBeNull();
    });
    expect(document.querySelector('[data-slot="cli-launcher-path-hint"]')?.textContent).toContain(
      'export PATH="$HOME/.local/bin:$PATH"',
    );

    fireEvent.click(document.querySelector<HTMLButtonElement>('[data-slot="cli-launcher-copy-path"]')!);
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith('export PATH="$HOME/.local/bin:$PATH"');
    });

    fireEvent.click(document.querySelector<HTMLButtonElement>('[data-slot="cli-launcher-uninstall"]')!);
    await waitFor(() => {
      expect(uninstallCliLauncher).toHaveBeenCalledWith('/Users/test/.local/bin/warren');
      expect(document.querySelector('[data-slot="cli-launcher-status-badge"]')?.textContent).toBe('未安装');
    });
  });
});

describe('W5 F24.3 UI: GeneralPanel 流式更新进度、预览渠道标识与取消下载', () => {
  it('预览渠道显示徽章，下载中展示字节进度并可取消下载且防止迟到返回覆盖', async () => {
    const initialStatus: AppUpdateStatus = {
      currentVersion: '0.4.0-preview.1',
      channel: 'preview',
      available: true,
      downloading: true,
      progressBytes: 2048,
      totalBytes: 8192,
      latest: {
        version: '0.4.1-preview.1',
        tag: 'v0.4.1-preview.1',
        zipName: 'Warren-0.4.1-preview.1-arm64.zip',
        zipUrl: 'https://example.invalid/update.zip',
        sha256: 'a'.repeat(64),
      },
    };
    const appCancelUpdate = vi.fn(async (): Promise<AppUpdateStatus> => ({
      ...initialStatus,
      downloading: false,
      cancelled: true,
      progressBytes: 0,
    }));

    installMockEnvApi({
      appUpdateStatus: vi.fn(async () => initialStatus),
      appCancelUpdate,
    });
    await refreshPluginsAndSettings(false);

    render(<GeneralPanel />);

    await waitFor(() => {
      expect(document.querySelector('[data-slot="app-update-channel-badge"]')?.textContent).toBe('预览构建');
      expect(document.querySelector('[data-slot="app-update-progress"]')?.textContent).toContain('2.0 KB / 8.0 KB');
      expect(document.querySelector('[data-slot="app-update-progress"]')?.textContent).toContain('25%');
      expect(document.querySelector('[data-slot="app-update-cancel"]')).not.toBeNull();
    });

    fireEvent.click(document.querySelector<HTMLButtonElement>('[data-slot="app-update-cancel"]')!);
    await waitFor(() => {
      expect(appCancelUpdate).toHaveBeenCalledTimes(1);
      expect(document.querySelector('[data-slot="app-update-cancelled"]')?.textContent).toContain(
        '已取消下载（临时文件已清理，可随时重新下载）',
      );
      expect(document.querySelector('[data-slot="app-update-cancel"]')).toBeNull();
    });
  });

  it('点击下载后立即取消，迟到的 appDownloadUpdate 结果不得覆盖已取消状态', async () => {
    let resolveDownload!: (status: AppUpdateStatus) => void;
    const baseStatus: AppUpdateStatus = {
      currentVersion: '0.4.0',
      available: true,
      latest: {
        version: '0.4.1',
        tag: 'v0.4.1',
        zipName: 'Warren-0.4.1-arm64.zip',
        zipUrl: 'https://example.invalid/update.zip',
        sha256: 'b'.repeat(64),
      },
    };
    const appDownloadUpdate = vi.fn(
      () =>
        new Promise<AppUpdateStatus>((resolve) => {
          resolveDownload = resolve;
        }),
    );
    const appCancelUpdate = vi.fn(async (): Promise<AppUpdateStatus> => ({
      ...baseStatus,
      downloading: false,
      cancelled: true,
    }));

    installMockEnvApi({
      appUpdateStatus: vi.fn(async () => baseStatus),
      appDownloadUpdate,
      appCancelUpdate,
    });
    await refreshPluginsAndSettings(false);

    render(<GeneralPanel />);

    await waitFor(() => {
      expect(screen.getByRole('button', { name: '下载' })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('button', { name: '下载' }));
    await waitFor(() => {
      expect(document.querySelector('[data-slot="app-update-cancel"]')).not.toBeNull();
    });

    fireEvent.click(document.querySelector<HTMLButtonElement>('[data-slot="app-update-cancel"]')!);
    await waitFor(() => {
      expect(document.querySelector('[data-slot="app-update-cancelled"]')).not.toBeNull();
    });

    // 迟到的旧下载响应到达，不得将已取消状态覆写为已完成
    resolveDownload({
      ...baseStatus,
      downloading: false,
      downloaded: { path: '/tmp/late.zip', bytes: 1024 },
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(document.querySelector('[data-slot="app-update-cancelled"]')).not.toBeNull();
    expect(document.body.textContent).not.toContain('/tmp/late.zip');
  });
});
