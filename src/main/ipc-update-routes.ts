/**
 * 应用更新与“最后一公里”安装 IPC 路由（零顶层运行时 `import electron`，便于 `node --test` 直测）。
 *
 * - `app:updateStatus` / `app:checkUpdate` / `app:downloadUpdate` / `app:cancelUpdate`
 * - `app:prepareInstallUpdate`：聚合运行态活跃风险（运行中环境、活跃 Agent 租约、未保存脏标签）
 *   + 目标版本不兼容已启用插件预警 + macOS `.app` 同卷原子替换可行性；
 * - `app:applyDownloadedUpdate`：未通过预检且未显式 `confirmForceClose: true` 时拒绝杀进程重启；
 *   受限环境自动退化为打开安装包所在目录引导手动替换；
 * - `app:revealDownloadedUpdate`：打开已下载更新包所在目录。
 */
import type {
  AppUpdateApplyResult,
  AppUpdateInstallPreflight,
  AppUpdateStatus,
  Environment,
  InstalledPlugin,
} from '../shared/types.ts';
import {
  evaluateAutoReplaceEligibility,
  prepareAndLaunchMacAtomicUpdate,
  type LaunchMacAtomicUpdateOptions,
  type LaunchMacAtomicUpdateResult,
} from './updates/app-install-mac.ts';
import { clearBlockedVersion, readUpdateBootState } from './updates/boot-receipt.ts';
import { findIncompatiblePluginsForTarget } from './updates/plugin-compat-check.ts';
import type { AppUpdate } from './updates/app-update.ts';

export type ShellHandleRegistrar = <A extends unknown[]>(channel: string, fn: (...args: A) => unknown) => void;

export interface UpdateIpcRoutesDeps {
  readonly homeDir: string;
  readonly getAppUpdate?: () => AppUpdate | undefined;
  readonly getCurrentVersion: () => string;
  readonly getChannel?: () => 'stable' | 'preview';
  readonly isPackaged?: () => boolean;
  readonly execPath?: string;
  readonly platform?: NodeJS.Platform;
  readonly listEnvironments: () => ReadonlyArray<Pick<Environment, 'id' | 'status' | 'editDirtiness'>>;
  readonly hasRunningEnvironments: () => boolean;
  readonly hasActiveAgentLease: () => boolean;
  readonly listPlugins: () => Promise<
    ReadonlyArray<Pick<InstalledPlugin, 'id' | 'name' | 'version' | 'enabled' | 'dir'>>
  >;
  readonly readRawPluginPackage?: (dir: string) => Promise<unknown>;
  readonly revealItemInFolder?: (filePath: string) => boolean | Promise<boolean>;
  readonly launchAtomicUpdate?: (options: LaunchMacAtomicUpdateOptions) => Promise<LaunchMacAtomicUpdateResult>;
  readonly prepareForUpdateRelaunch?: () => Promise<void> | void;
  readonly checkParentWritable?: (parentDir: string) => boolean;
}

export interface UpdateIpcHandlers {
  updateStatus: () => AppUpdateStatus;
  checkUpdate: () => Promise<AppUpdateStatus>;
  downloadUpdate: () => Promise<AppUpdateStatus>;
  cancelUpdate: () => AppUpdateStatus;
  prepareInstallUpdate: () => Promise<AppUpdateInstallPreflight>;
  applyDownloadedUpdate: (options?: { confirmForceClose?: boolean }) => Promise<AppUpdateApplyResult>;
  revealDownloadedUpdate: () => Promise<{ opened: boolean; path?: string; error?: string }>;
}

function enrichStatusWithBootState(homeDir: string, raw: AppUpdateStatus): AppUpdateStatus {
  const bootState = readUpdateBootState(homeDir);
  const blockedVersion = bootState.blockedVersion;
  const matchesBlocked = Boolean(blockedVersion && raw.latest?.version === blockedVersion);
  return {
    ...raw,
    ...(matchesBlocked ? { available: false } : {}),
    ...(bootState.lastReceipt ? { bootReceipt: bootState.lastReceipt } : {}),
    ...(blockedVersion ? { blockedVersion } : {}),
  };
}

function buildEmptyPreflight(overrides: Partial<AppUpdateInstallPreflight>): AppUpdateInstallPreflight {
  return {
    ready: false,
    canAutoReplaceApp: false,
    runningEnvironments: 0,
    hasRunningEnvironments: false,
    hasActiveAgentLease: false,
    dirtyEnvironmentIds: [],
    incompatiblePlugins: [],
    hasRisks: false,
    riskReasons: [],
    ...overrides,
  };
}

function collectRiskReasons(params: {
  runningEnvironments: number;
  hasRunningEnvironments: boolean;
  hasActiveAgentLease: boolean;
  dirtyEnvironmentIds: string[];
  incompatiblePluginsCount: number;
}): string[] {
  const reasons: string[] = [];
  if (params.hasRunningEnvironments || params.runningEnvironments > 0) {
    reasons.push(`当前有 ${Math.max(1, params.runningEnvironments)} 个正在运行的隔离环境`);
  }
  if (params.hasActiveAgentLease) {
    reasons.push('存在活跃的 Agent 控制权租约，强制退出将中断当前任务');
  }
  if (params.dirtyEnvironmentIds.length > 0) {
    reasons.push(`以下环境存在未保存的页面编辑：${params.dirtyEnvironmentIds.join('、')}`);
  }
  if (params.incompatiblePluginsCount > 0) {
    reasons.push(`升级后有 ${params.incompatiblePluginsCount} 个已启用插件将进入不兼容态`);
  }
  return reasons;
}

/** 构造可独立无头单测的应用更新 IPC 处理器集合。 */
export function createUpdateIpcHandlers(deps: UpdateIpcRoutesDeps): UpdateIpcHandlers {
  const fallbackStatus = (): AppUpdateStatus => ({
    currentVersion: deps.getCurrentVersion(),
    available: false,
  });

  const updateStatus = (): AppUpdateStatus => {
    const raw = deps.getAppUpdate?.()?.status() ?? fallbackStatus();
    return enrichStatusWithBootState(deps.homeDir, raw);
  };

  const checkUpdate = async (): Promise<AppUpdateStatus> => {
    const updater = deps.getAppUpdate?.();
    if (!updater) {
      return enrichStatusWithBootState(deps.homeDir, {
        ...fallbackStatus(),
        error: '更新检查还没初始化',
      });
    }
    clearBlockedVersion(deps.homeDir);
    const raw = await updater.check();
    return enrichStatusWithBootState(deps.homeDir, raw);
  };

  const downloadUpdate = async (): Promise<AppUpdateStatus> => {
    const updater = deps.getAppUpdate?.();
    if (!updater) {
      return enrichStatusWithBootState(deps.homeDir, {
        ...fallbackStatus(),
        error: '更新检查还没初始化',
      });
    }
    const current = updater.status();
    const bootState = readUpdateBootState(deps.homeDir);
    if (bootState.blockedVersion && current.latest?.version === bootState.blockedVersion) {
      return enrichStatusWithBootState(deps.homeDir, {
        ...current,
        error: `版本 v${bootState.blockedVersion} 上次安装未生效，已阻止自动重复下载；请先手动点击「检查更新」`,
      });
    }
    const raw = await updater.download();
    return enrichStatusWithBootState(deps.homeDir, raw);
  };

  const cancelUpdate = (): AppUpdateStatus => {
    const updater = deps.getAppUpdate?.();
    if (!updater) {
      return enrichStatusWithBootState(deps.homeDir, {
        ...fallbackStatus(),
        error: '更新检查还没初始化',
      });
    }
    return enrichStatusWithBootState(deps.homeDir, updater.cancelDownload());
  };

  const prepareInstallUpdate = async (): Promise<AppUpdateInstallPreflight> => {
    const rawStatus = deps.getAppUpdate?.()?.status() ?? fallbackStatus();
    const downloadedPath = rawStatus.downloaded?.path;
    const targetVersion = rawStatus.latest?.version;
    const bootState = readUpdateBootState(deps.homeDir);

    if (!downloadedPath || !targetVersion) {
      return buildEmptyPreflight({
        error: '尚未下载完成可安装的更新包',
      });
    }

    if (bootState.blockedVersion && bootState.blockedVersion === targetVersion) {
      return buildEmptyPreflight({
        targetVersion,
        downloadedPath,
        error: `版本 v${targetVersion} 上次安装未生效，已阻止重复安装；请先手动点击「检查更新」`,
      });
    }

    const envs = deps.listEnvironments();
    const runningEnvironments = envs.filter((env) => env.status === 'running').length;
    const hasRunningEnvironments = deps.hasRunningEnvironments() || runningEnvironments > 0;
    const hasActiveAgentLease = deps.hasActiveAgentLease();
    const dirtyEnvironmentIds = envs
      .filter((env) => env.editDirtiness === 'edited' || env.editDirtiness === 'unknown')
      .map((env) => env.id);

    const installedPlugins = await deps.listPlugins();
    const incompatiblePlugins = await findIncompatiblePluginsForTarget(
      installedPlugins.map((item) => ({
        id: item.id,
        name: item.name,
        version: item.version,
        enabled: item.enabled,
        dir: item.dir,
      })),
      targetVersion,
      deps.readRawPluginPackage ? { readRawPackage: deps.readRawPluginPackage } : undefined,
    );

    const eligibility = evaluateAutoReplaceEligibility({
      platform: deps.platform,
      isPackaged: deps.isPackaged?.() ?? false,
      execPath: deps.execPath ?? process.execPath,
      targetVersion,
      targetTag: rawStatus.latest?.tag,
      channel: deps.getChannel?.() ?? rawStatus.channel,
      verifiedTeamId: rawStatus.downloaded?.verifiedTeamId,
      checkParentWritable: deps.checkParentWritable,
    });

    const riskReasons = collectRiskReasons({
      runningEnvironments,
      hasRunningEnvironments,
      hasActiveAgentLease,
      dirtyEnvironmentIds,
      incompatiblePluginsCount: incompatiblePlugins.length,
    });

    return {
      ready: true,
      targetVersion,
      downloadedPath,
      canAutoReplaceApp: eligibility.canAutoReplaceApp,
      ...(eligibility.fallbackReason ? { fallbackReason: eligibility.fallbackReason } : {}),
      runningEnvironments,
      hasRunningEnvironments,
      hasActiveAgentLease,
      dirtyEnvironmentIds,
      incompatiblePlugins,
      hasRisks: riskReasons.length > 0,
      riskReasons,
    };
  };

  const revealDownloadedUpdate = async (): Promise<{ opened: boolean; path?: string; error?: string }> => {
    const downloadedPath = deps.getAppUpdate?.()?.status().downloaded?.path;
    if (!downloadedPath) {
      return { opened: false, error: '尚未下载完成可打开的更新包' };
    }
    if (!deps.revealItemInFolder) {
      return { opened: false, path: downloadedPath, error: '当前宿主不支持打开安装包目录' };
    }
    const opened = await deps.revealItemInFolder(downloadedPath);
    return opened
      ? { opened: true, path: downloadedPath }
      : { opened: false, path: downloadedPath, error: '未能打开安装包所在目录' };
  };

  const applyDownloadedUpdate = async (options?: { confirmForceClose?: boolean }): Promise<AppUpdateApplyResult> => {
    const preflight = await prepareInstallUpdate();
    if (!preflight.ready || !preflight.downloadedPath || !preflight.targetVersion) {
      return {
        ok: false,
        mode: 'blocked',
        preflight,
        message: preflight.error ?? '更新包尚未准备就绪，无法安装',
      };
    }

    if (preflight.hasRisks && options?.confirmForceClose !== true) {
      return {
        ok: false,
        mode: 'blocked',
        preflight,
        message: `检测到安装前风险（${preflight.riskReasons.join('；')}），请先确认强制关闭后重试`,
      };
    }

    if (!preflight.canAutoReplaceApp) {
      const revealed = deps.revealItemInFolder
        ? Boolean(await deps.revealItemInFolder(preflight.downloadedPath))
        : false;
      return {
        ok: true,
        mode: 'manual-fallback',
        preflight,
        revealed,
        message: preflight.fallbackReason ?? '当前环境不支持自动就地替换，已打开安装包所在目录',
      };
    }

    const rawStatus = deps.getAppUpdate?.()?.status() ?? fallbackStatus();
    const launch = deps.launchAtomicUpdate ?? prepareAndLaunchMacAtomicUpdate;
    const result = await launch({
      homeDir: deps.homeDir,
      fromVersion: deps.getCurrentVersion(),
      targetVersion: preflight.targetVersion,
      targetTag: rawStatus.latest?.tag,
      channel: deps.getChannel?.() ?? rawStatus.channel,
      verifiedTeamId: rawStatus.downloaded?.verifiedTeamId,
      zipPath: preflight.downloadedPath,
      expectedSha256: rawStatus.downloaded?.sha256,
      execPath: deps.execPath ?? process.execPath,
      isPackaged: deps.isPackaged?.() ?? false,
      platform: deps.platform,
      checkParentWritable: deps.checkParentWritable,
    });

    if (!result.ok) {
      return {
        ok: false,
        mode: 'error',
        preflight,
        message: result.fallbackReason,
      };
    }

    await deps.prepareForUpdateRelaunch?.();
    return {
      ok: true,
      mode: 'auto-replace',
      preflight,
      message: `更新包 v${preflight.targetVersion} 已就绪，正在退出并替换应用…`,
    };
  };

  return {
    updateStatus,
    checkUpdate,
    downloadUpdate,
    cancelUpdate,
    prepareInstallUpdate,
    applyDownloadedUpdate,
    revealDownloadedUpdate,
  };
}

/** 将应用更新 IPC 通道全部挂载至经 `isAuthorizedShellSender` 鉴权的 `handleShell`。 */
export function registerUpdateIpcRoutes(handleShell: ShellHandleRegistrar, deps: UpdateIpcRoutesDeps): void {
  const handlers = createUpdateIpcHandlers(deps);
  handleShell('app:updateStatus', () => handlers.updateStatus());
  handleShell('app:checkUpdate', () => handlers.checkUpdate());
  handleShell('app:downloadUpdate', () => handlers.downloadUpdate());
  handleShell('app:cancelUpdate', () => handlers.cancelUpdate());
  handleShell('app:prepareInstallUpdate', () => handlers.prepareInstallUpdate());
  handleShell('app:applyDownloadedUpdate', (options?: { confirmForceClose?: boolean }) =>
    handlers.applyDownloadedUpdate(options),
  );
  handleShell('app:revealDownloadedUpdate', () => handlers.revealDownloadedUpdate());
}
