/**
 * Electron 主进程 IPC 路由表与发送方鉴权。
 */
import electron, { type BrowserWindow, type WebContents } from 'electron';
import os from 'node:os';
import path from 'node:path';
import { normalizeFormRequest } from '../shared/form-schema.ts';
import type { Permission } from '../shared/permissions.ts';
import { redactEnvironmentProxy } from '../shared/redact.ts';
import { DEFAULT_SKIN_ID, resolveSkinPalette } from '../shared/skin.ts';
import { normalizeTooltipRequest } from '../shared/tooltip-schema.ts';
import type {
  AppInvalidationEvent,
  AppSettings,
  ApprovalMode,
  CreateEnvironmentInput,
  DevToolsDockMode,
  NativeMenuItem,
  NavigationAction,
  OverlayRequest,
  OverlayTooltipRequest,
  PageKey,
  PluginInstallOptions,
  PluginUninstallOptions,
  PopoverActionEvent,
  PopoverId,
  PopoverOpenOptions,
  PopoverUpdateOptions,
  PreviewCaptureMode,
  PreviewRequest,
  SafeModeStatus,
  ShieldDockAnchor,
  SnapshotRequestOptions,
  SpaceId,
  SpaceLayoutMode,
  SplitViewportRects,
  TabRef,
  ViewportPresetId,
  ViewportRect,
  WorkspaceSnapshot,
} from '../shared/types.ts';
import { installSkill, refreshSkills, skillStatus } from './agent-integration.ts';
import { inspectCliLauncher, installCliLauncher, uninstallCliLauncher } from './cli-launcher.ts';
import { activeSettingsEnvOverrides, sanitizeAppSettingsPatch } from './domain/approval.ts';
import {
  captureStartupEnvSnapshot,
  diffEffectiveSettings,
  resolveEffectiveSettings,
  type StartupEnvSnapshot,
} from './domain/effective-settings.ts';
import { collectAgentConnectionDiagnostics } from './demo-page.ts';
import { makeEvent, validateSetPinnedInput } from './domain/environment.ts';
import { matchesExpectedPageKey } from './env/target-resolver.ts';
import type { EnvironmentManager } from './environments.ts';
import type { MemoryMonitor } from './memory-monitor.ts';
import type { PluginHost } from './plugins/host.ts';
import type { AppUpdate } from './updates/app-update.ts';
import { registerUpdateIpcRoutes } from './ipc-update-routes.ts';
import { RUNTIME_FILE, SOCKET_PATH } from './rpc.ts';
import type { Store } from './store.ts';
import { collectSystemDiagnostics } from './system-doctor.ts';
import { popupNativeMenu } from './ui/native-menu.ts';
import type { OverlayHost } from './ui/overlay-host.ts';
import type { PopoverHost } from './ui/popover-host.ts';
import type { TooltipHost } from './ui/tooltip-host.ts';

function requireElectron(): typeof import('electron') {
  const raw: unknown = electron;
  if (typeof raw !== 'object' || raw === null) {
    throw new Error('electron runtime unavailable in current environment');
  }
  return raw as typeof import('electron');
}

interface IpcRuntimeOverrides {
  app?: Pick<Electron.App, 'isPackaged' | 'getVersion'>;
  dialog?: Pick<Electron.Dialog, 'showOpenDialog'>;
  ipcMain?: Pick<Electron.IpcMain, 'handle' | 'on'>;
  nativeTheme?: Pick<Electron.NativeTheme, 'themeSource' | 'shouldUseDarkColors'>;
  shell?: Pick<Electron.Shell, 'openPath' | 'showItemInFolder'>;
}

export interface IpcRoutesDeps {
  getWindow: () => BrowserWindow | undefined;
  getOverlayHost: () => OverlayHost | undefined;
  getPopoverHost: () => PopoverHost | undefined;
  getTooltipHost: () => TooltipHost | undefined;
  getManager: () => EnvironmentManager;
  getPlugins: () => PluginHost;
  getMemoryMonitor?: () => MemoryMonitor | undefined;
  getAppUpdate?: () => AppUpdate | undefined;
  store: Store;
  startupEnv?: StartupEnvSnapshot;
  homeDir: string;
  coreDir: string;
  skillSourceDir: () => string;
  rescheduleUpdateTimer?: () => void;
  getReleaseChannel?: () => 'stable' | 'preview';
  prepareForUpdateRelaunch?: () => Promise<void> | void;
  getWorkspaceSnapshot: () => WorkspaceSnapshot;
  broadcastAppInvalidated: (event: AppInvalidationEvent) => void;
  broadcastPluginChanged: (reason?: string) => void;
  getSafeModeStatus?: () => SafeModeStatus;
  relaunchSafeMode?: () => Promise<{ ok: boolean }>;
  exitSafeModeAndRelaunch?: () => Promise<{ ok: boolean }>;
  runtime?: IpcRuntimeOverrides;
}

export function isAuthorizedShellSender(
  sender: WebContents,
  window: BrowserWindow | undefined,
  overlayHost: OverlayHost | undefined,
  popoverHost: PopoverHost | undefined,
  tooltipHost?: TooltipHost,
): boolean {
  if (sender === window?.webContents) return true;
  if (overlayHost?.webContents && sender === overlayHost.webContents) return true;
  if (popoverHost?.isOwnedWebContents(sender)) return true;
  if (tooltipHost?.webContents && sender === tooltipHost.webContents) return true;
  return false;
}

export function registerIpcRoutes(deps: IpcRoutesDeps): void {
  const getRuntime = () => {
    if (
      deps.runtime?.app &&
      deps.runtime?.dialog &&
      deps.runtime?.ipcMain &&
      deps.runtime?.nativeTheme &&
      deps.runtime?.shell
    ) {
      return {
        app: deps.runtime.app,
        dialog: deps.runtime.dialog,
        ipcMain: deps.runtime.ipcMain,
        nativeTheme: deps.runtime.nativeTheme,
        shell: deps.runtime.shell,
      };
    }
    const el = requireElectron();
    return {
      app: deps.runtime?.app ?? el.app,
      dialog: deps.runtime?.dialog ?? el.dialog,
      ipcMain: deps.runtime?.ipcMain ?? el.ipcMain,
      nativeTheme: deps.runtime?.nativeTheme ?? el.nativeTheme,
      shell: deps.runtime?.shell ?? el.shell,
    };
  };
  const { app, dialog, ipcMain, nativeTheme, shell } = getRuntime();
  const handle = <A extends unknown[]>(channel: string, fn: (...args: A) => unknown) => {
    ipcMain.handle(channel, (event, ...args) => {
      if (event.sender !== deps.getWindow()?.webContents) throw new Error('unauthorized sender');
      return fn(...(args as A));
    });
  };
  const handleCoreShell = <A extends unknown[]>(channel: string, fn: (...args: A) => unknown) => {
    ipcMain.handle(channel, (event, ...args) => {
      if (event.sender !== deps.getWindow()?.webContents && event.sender !== deps.getOverlayHost()?.webContents) {
        throw new Error('unauthorized sender');
      }
      return fn(...(args as A));
    });
  };
  const handleOverlayOnly = <A extends unknown[]>(channel: string, fn: (...args: A) => unknown) => {
    ipcMain.handle(channel, (event, ...args) => {
      if (event.sender !== deps.getOverlayHost()?.webContents) throw new Error('unauthorized overlay sender');
      return fn(...(args as A));
    });
  };
  const handleShell = <A extends unknown[]>(channel: string, fn: (...args: A) => unknown) => {
    ipcMain.handle(channel, (event, ...args) => {
      if (
        !isAuthorizedShellSender(
          event.sender,
          deps.getWindow(),
          deps.getOverlayHost(),
          deps.getPopoverHost(),
          deps.getTooltipHost(),
        )
      ) {
        throw new Error('unauthorized sender');
      }
      return fn(...(args as A));
    });
  };

  const startupEnv = deps.startupEnv ?? captureStartupEnvSnapshot(process.env);

  // 零载荷编辑脏状态监听：仅校验 sender 为受管环境标签 WebContents，绝不读取任何载荷参数
  ipcMain.on('page:edit-dirty', (event) => {
    const sender = event?.sender;
    if (!sender || sender.isDestroyed() || typeof sender.id !== 'number') return;
    deps.getManager().markWebContentsEdited(sender.id);
  });

  handleShell('env:list', () => deps.getManager().list().map(redactEnvironmentProxy));
  handleShell('workspace:snapshot', () => deps.getWorkspaceSnapshot());
  handleShell('window:surfaceState', () => deps.getManager().windowSurfaceState());
  handleCoreShell('env:create', (input: CreateEnvironmentInput) => {
    const groupId = typeof input.groupId === 'string' && input.groupId.trim() ? input.groupId.trim() : undefined;
    const operationId =
      typeof input.operationId === 'string' && input.operationId.trim() ? input.operationId.trim() : undefined;
    return redactEnvironmentProxy(
      deps.getManager().create({
        id: input.id,
        name: input.name,
        proxy: input.proxy,
        startUrl: input.startUrl,
        headed: input.headed,
        groupId,
        operationId,
        createdBy: 'human',
      }),
    );
  });
  handleShell('env:start', async (id: string) => redactEnvironmentProxy(await deps.getManager().start(id)));
  handleCoreShell('env:stop', (id: string) => deps.getManager().stop(id));
  handleShell('env:hibernate', (id: string, options?: { discardUnsaved?: boolean; confirmToken?: string }) =>
    deps.getManager().hibernateWithGuard(id, 'manual', {
      discardUnsaved: options?.discardUnsaved === true,
      ...(typeof options?.confirmToken === 'string' ? { confirmToken: options.confirmToken } : {}),
    }),
  );
  handleShell('env:hibernateBackground', () => {
    const hibernated = deps.getManager().hibernateBackground('manual-batch');
    return { hibernated, count: hibernated.length };
  });
  handleShell('env:wake', async (id: string) => {
    const ok = deps.getManager().wake(id);
    if (ok) await deps.getManager().ensureNetworkSynced(id);
    return { ok };
  });
  handleShell('env:clearCache', (id: string) => deps.getManager().clearCache(id));
  handleCoreShell('system:clearAllCaches', () => deps.getManager().clearAllCaches());
  handleCoreShell('env:remove', (id: string) => deps.getManager().remove(id));
  ipcMain.handle(
    'env:update',
    async (
      event,
      id: string,
      patch: {
        name?: string;
        proxy?: string | null;
        startUrl?: string;
        headed?: boolean;
        approval?: ApprovalMode | null;
      },
    ) => {
      const mainWc = deps.getWindow()?.webContents;
      const overlayWc = deps.getOverlayHost()?.webContents;
      if (event.sender !== mainWc && event.sender !== overlayWc) {
        throw new Error('unauthorized sender');
      }
      // 仅对主窗发起的 approval / proxy 修改执行二次确认（排除独立 OverlayHost 编辑弹窗自身）
      if (event.sender === mainWc && (patch.approval !== undefined || patch.proxy !== undefined)) {
        await requireUnofficialGovernanceConfirm(`修改环境 ${id} 安全/代理配置`);
      }
      return redactEnvironmentProxy(await deps.getManager().update(id, patch));
    },
  );

  // 审批策略只有界面 IPC 能写；RPC 侧故意只暴露只读 settings.get
  handleShell('settings:get', () => deps.store.appSettings());
  handleShell('settings:envOverrides', () => activeSettingsEnvOverrides(startupEnv, deps.store.appSettings()));
  const requireUnofficialGovernanceConfirm = async (label: string): Promise<void> => {
    const mainWcId = deps.getWindow()?.webContents.id;
    if (!deps.getPlugins().hasUnofficialAppMounted(mainWcId)) return;
    const appSettings = deps.store.appSettings();
    await deps.getPlugins().approvalGate.request({
      adminCaller: 'trusted-ui',
      actionKind: 'ui-governance',
      policy: appSettings.pluginPolicy ?? 'ask',
      accessMode: appSettings.accessMode ?? 'standard',
      ...(appSettings.fullAccessOptions ? { fullAccessOptions: appSettings.fullAccessOptions } : {}),
      pluginId: 'host',
      pluginName: label,
      canonicalArgs: { label },
    });
  };
  handle('settings:set', async (patch: Partial<AppSettings>) => {
    const sanitized = sanitizeAppSettingsPatch(patch);
    if (
      sanitized.controlPolicy !== undefined ||
      sanitized.pluginPolicy !== undefined ||
      sanitized.accessMode !== undefined ||
      sanitized.fullAccessOptions !== undefined
    ) {
      await requireUnofficialGovernanceConfirm('修改安全策略设置');
    }
    const prev = deps.store.appSettings();
    const next = Object.keys(sanitized).length > 0 ? deps.store.setAppSettings(sanitized) : prev;
    const prevResolved = resolveEffectiveSettings(prev, startupEnv);
    const nextResolved = resolveEffectiveSettings(next, startupEnv);
    const diff = diffEffectiveSettings(prevResolved, nextResolved);
    const mgr = deps.getManager();
    mgr.applySettings(next, {
      respectEnvOverrides: true,
      lruEvictActionExplicit: sanitized.lruEvictAction !== undefined,
    });
    if (diff.memorySoftLimitChanged) {
      deps.getMemoryMonitor?.()?.configure({ softLimitMb: next.memorySoftLimitMb });
    }
    if (diff.updateIntervalChanged) {
      deps.rescheduleUpdateTimer?.();
    }
    if (diff.themeOrSkinChanged) {
      nativeTheme.themeSource = next.theme ?? 'dark';
      const scheme: 'dark' | 'light' =
        next.theme === 'light'
          ? 'light'
          : next.theme === 'dark'
            ? 'dark'
            : nativeTheme.shouldUseDarkColors
              ? 'dark'
              : 'light';
      mgr.setShieldTheme(scheme);
      const mainWin = deps.getWindow();
      if (mainWin && !mainWin.isDestroyed()) {
        const frameBg = resolveSkinPalette(next.skin ?? DEFAULT_SKIN_ID, scheme, next.skinOverrides).frame;
        mainWin.setBackgroundColor(frameBg);
      }
    }
    deps.store.record(makeEvent('settings.updated', `应用设置更新: ${JSON.stringify(sanitized)}`, 'human'));
    deps.broadcastAppInvalidated({ scope: 'settings' });
    deps.broadcastPluginChanged('settings');
    return next;
  });
  handleShell('env:moveToGroup', (id: string, groupId?: string) =>
    redactEnvironmentProxy(deps.getManager().moveToGroup(id, groupId)),
  );
  handleShell('env:setPinned', (id: unknown, pinned: unknown) => {
    const validated = validateSetPinnedInput(id, pinned);
    return redactEnvironmentProxy(deps.getManager().setEnvPinned(validated.id, validated.pinned));
  });

  handleShell('group:list', () => deps.getManager().listGroups());
  handleCoreShell('group:create', (name: string) => deps.getManager().createGroup({ name }));
  handleCoreShell('group:rename', (id: string, name: string) => deps.getManager().renameGroup(id, name));
  handleCoreShell('group:remove', (id: string) => deps.getManager().removeGroup(id));
  handleShell('group:collapse', (id: string, collapsed: boolean) => deps.getManager().setGroupCollapsed(id, collapsed));
  handleShell('env:select', (id: string) => deps.getManager().select(id));
  handleShell('env:selectSpace', (id: string, space: SpaceId) => deps.getManager().selectSpace(id, space));
  handleShell('env:selected', () => deps.getManager().selectedId() ?? null);
  handle('env:takeover', (id: string, space: SpaceId = 'agent', options?: { expectedKey?: Partial<PageKey> }) => {
    const mgr = deps.getManager();
    const expectedKey = options?.expectedKey;
    if (expectedKey) {
      const env = mgr.get(id);
      const spaceState = env?.spaces.find((item) => item.id === space);
      const activeTab = spaceState?.activeTabId
        ? spaceState.tabs.find((tab) => tab.id === spaceState.activeTabId)
        : undefined;
      const actualKey: PageKey | undefined = activeTab
        ? {
            envId: id,
            spaceId: space,
            tabId: activeTab.id,
            documentVersion: activeTab.documentVersion ?? 1,
          }
        : undefined;
      const hasConstraints =
        expectedKey.envId !== undefined ||
        expectedKey.spaceId !== undefined ||
        expectedKey.tabId !== undefined ||
        expectedKey.documentVersion !== undefined;
      if (hasConstraints && (!actualKey || !matchesExpectedPageKey(actualKey, expectedKey))) {
        throw Object.assign(new Error('TARGET_CHANGED: 目标页面已更新，请确认新页面后再接管'), {
          code: 'TARGET_CHANGED',
        });
      }
    }
    return mgr.takeover(id, 'human', space);
  });
  handle('env:release', (id: string, _space: SpaceId = 'agent') => {
    const mgr = deps.getManager();
    const env = mgr.get(id);
    if (env?.leaseId) mgr.release(id, env.leaseId, 'human');
    else mgr.finishAgentSession(id, 'human');
  });
  handle('env:finishAgentSession', (id: string) => {
    deps.getManager().finishAgentSession(id, 'human');
  });
  handle('env:runOnboardingDemo', (options?: { envId?: string }) => deps.getManager().runOnboardingDemo(options));
  handle('env:cleanup-onboarding-demo', (id?: string) => deps.getManager().cleanupOnboardingDemo(id));
  handle('env:approve-control', (id: string) => deps.getManager().approveAgentControl(id));
  handle('env:reject-control', (id: string) => deps.getManager().rejectAgentControl(id));
  const cliEntryPath = () =>
    app.isPackaged
      ? path.join(process.resourcesPath, 'bin', 'warren.mjs')
      : path.resolve(deps.skillSourceDir(), '..', 'bin', 'warren.mjs');
  const cliLauncherOptions = (targetPath?: string) => ({
    ...(typeof targetPath === 'string' && targetPath.trim() ? { launcherPath: targetPath.trim() } : {}),
    appExecPath: process.execPath,
    cliScriptPath: cliEntryPath(),
  });

  handleShell('agent:connectionDiagnostics', async (envId?: string) => {
    const skills = await skillStatus(os.homedir(), deps.skillSourceDir(), await deps.getPlugins().skillEntries()).catch(
      () => [],
    );
    return collectAgentConnectionDiagnostics({
      cliEntryPath: cliEntryPath(),
      socketPath: SOCKET_PATH,
      appVersion: app.getVersion(),
      skillsInstalledCount: skills.filter((item) => item.installed).length,
      envId,
    });
  });
  handle('events:list', (id?: string) => deps.store.events(id));
  handleShell('events:page', (options?: { envId?: string; beforeId?: number; afterId?: number; limit?: number }) =>
    deps.store.eventsPage(options),
  );

  handleShell('tab:create', (id: string, space: SpaceId, url?: string, activate?: boolean) =>
    deps.getManager().newTab(id, url, { activate }, space),
  );
  handle('tab:select', (id: string, space: SpaceId, ref: TabRef) => deps.getManager().selectTab(id, space, ref));
  handle(
    'tab:reload',
    (id: string, space: SpaceId, ref: TabRef, options?: { hard?: boolean; expectedDocumentVersion?: number }) =>
      deps.getManager().reloadTab(id, space, ref, options),
  );
  handle('tab:close', (id: string, space: SpaceId, ref: TabRef) => deps.getManager().closeTab(id, space, ref));
  handle('tab:closeOthers', (id: string, space: SpaceId, ref: TabRef) =>
    deps.getManager().closeTabs(id, space, ref, 'others'),
  );
  handle('tab:closeRight', (id: string, space: SpaceId, ref: TabRef) =>
    deps.getManager().closeTabs(id, space, ref, 'right'),
  );
  handle('tab:reorder', (id: string, space: SpaceId, from: number, to: number) =>
    deps.getManager().reorderTab(id, space, from, to),
  );
  handle('tab:reopen', (id: string, space: SpaceId) => deps.getManager().reopenTab(id, space));
  handle('tab:mute', (id: string, space: SpaceId, ref: TabRef, muted: boolean) =>
    deps.getManager().muteTab(id, space, ref, muted),
  );
  handleShell('tab:sleep', (id: string, space: SpaceId, ref: TabRef) => ({
    ok: deps.getManager().sleepTab(id, space, ref),
  }));
  handleShell('tab:sleepIdle', (id?: string) => ({ slept: deps.getManager().sleepIdleTabs(id) }));

  handle('browser:snapshot', (id: string, space: SpaceId, options?: SnapshotRequestOptions) =>
    deps.getManager().snapshotTarget(id, space, options),
  );
  handle('browser:console', (id: string) => deps.getManager().consoleEntries(id));
  handle('browser:network', (id: string) => deps.getManager().networkEntries(id));
  handleShell('telemetry:consolePage', (id: string, options?: { sinceId?: number; limit?: number }) =>
    deps.getManager().consolePage(id, options),
  );
  handleShell('telemetry:networkPage', (id: string, options?: { sinceId?: number; limit?: number }) =>
    deps.getManager().networkPage(id, options),
  );
  handleShell('telemetry:stats', (id: string) => deps.getManager().telemetryStats(id));
  handleCoreShell('telemetry:clear', (id: string) => deps.getManager().clearEnvTelemetry(id));
  handleCoreShell('telemetry:retryWrites', () => deps.getManager().retryTelemetryWrites());
  handle('browser:cookies', (id: string) => deps.getManager().cookieNames(id));

  const humanNetWrite = <T>(id: string, fn: () => T): T => {
    if (deps.getManager().get(id)?.owner === 'agent') {
      throw new Error('ENV_BUSY: agent 正在控制该环境，等它交还后再改网络规则');
    }
    return fn();
  };
  handle('net:rules', (id: string) => deps.getManager().netRules(id));
  handle('net:hits', (id: string, limit?: number) => deps.getManager().netHits(id, limit));
  handle('net:ruleSet', (id: string, ruleId: string, enabled: boolean) =>
    humanNetWrite(id, () => deps.getManager().netSetRuleEnabled(id, ruleId, enabled, 'human')),
  );
  handle('browser:navState', (id: string, space: SpaceId) => deps.getManager().navState(id, space) ?? null);
  handleShell('browser:humanNavigate', (id: string, space: SpaceId, action: NavigationAction) =>
    deps.getManager().humanNavigate(id, action, space),
  );
  handleShell('history:suggest', (query: string, limit?: number) => deps.store.searchUrlHistory(query, limit));
  handle('layout:viewport', (viewport: ViewportRect) => {
    deps.getManager().setViewport(viewport);
  });
  handle('layout:spaceMode', (mode: SpaceLayoutMode) => {
    const safeMode: SpaceLayoutMode = mode === 'split' ? 'split' : 'single';
    return deps.getManager().setSpaceLayoutMode(safeMode);
  });
  handle('layout:splitViewport', (rects: SplitViewportRects) => {
    deps.getManager().setSplitViewport(rects);
  });
  handle(
    'env:captureThumbnails',
    (requests?: ReadonlyArray<string | PreviewRequest>, options?: { mode?: PreviewCaptureMode }) =>
      deps.getManager().captureThumbnails(requests, options),
  );
  handle('layout:viewVisible', (visible: boolean) => {
    deps.getManager().setViewVisible(visible);
    if (!visible) {
      void deps.getTooltipHost()?.setTargetUrl('', null);
    }
  });
  handle('shield:setDockAnchor', (anchor: ShieldDockAnchor) => {
    const safeAnchor: ShieldDockAnchor = anchor === 'top-right-compact' ? 'top-right-compact' : 'bottom-center';
    deps.getManager().setShieldDockAnchor(safeAnchor);
  });
  handleShell('browser:openDevTools', (id: string, space: SpaceId, dock?: DevToolsDockMode) =>
    deps.getManager().openDevTools(id, space, dock),
  );
  handleShell('browser:closeDevTools', (id: string, space: SpaceId) => deps.getManager().closeDevTools(id, space));
  handleShell('browser:setDevToolsDock', (dock: DevToolsDockMode, size?: number) =>
    deps.getManager().setDevToolsDock(dock, size),
  );
  handleShell('browser:getDevToolsState', () => deps.getManager().getDevToolsState());
  handleShell(
    'browser:findInPage',
    (id: string, space: SpaceId, text: string, options?: { forward?: boolean; findNext?: boolean }) =>
      deps.getManager().findInPage(id, space, text, options),
  );
  handleShell('browser:stopFindInPage', (id: string, space: SpaceId) => deps.getManager().stopFindInPage(id, space));
  handleShell('browser:setZoom', (id: string, space: SpaceId, mode: 'in' | 'out' | 'reset' | number) =>
    deps.getManager().setZoom(id, space, mode),
  );
  handleShell('browser:getZoom', (id: string, space: SpaceId) => deps.getManager().getZoom(id, space));
  handleShell('browser:setViewportPreset', (id: string, space: SpaceId, preset: ViewportPresetId) =>
    deps.getManager().setViewportPreset(id, space, preset),
  );
  handleShell('browser:getViewportPreset', (id: string, space: SpaceId) =>
    deps.getManager().getViewportPreset(id, space),
  );
  handleShell('browser:downloads', (id?: string) => deps.getManager().downloads(id));
  handleShell('browser:revealDownload', (downloadId: string) => deps.getManager().revealDownload(downloadId));
  handleCoreShell('browser:printPage', (id: string, space: SpaceId) => deps.getManager().printPage(id, space));
  handleCoreShell('browser:savePage', (id: string, space: SpaceId) => deps.getManager().savePageAs(id, space));
  handleShell('browser:highlight', async (id: string, space: SpaceId, target?: string) => {
    await deps
      .getManager()
      .controllerFor(id, undefined, space)
      .highlight(target ? { kind: 'selector', selector: target } : undefined);
  });

  handle('ui:popupMenu', (items: NativeMenuItem[], position?: { x: number; y: number }) => {
    const win = deps.getWindow();
    if (!win) return null;
    return popupNativeMenu(win, items, position);
  });

  handle('overlay:open', (request: OverlayRequest) => {
    // H1：硬拒渲染层通过通用 overlay:open 伪造安全审批卡（防钓鱼与顶卡 DoS）
    if (request?.kind === 'pluginApproval') {
      throw Object.assign(new Error('OVERLAY_KIND_FORBIDDEN: 禁止渲染层打开 pluginApproval 系统审批浮层'), {
        code: 'OVERLAY_KIND_FORBIDDEN',
      });
    }
    // 声明式表单是插件给的数据，必须在信任边界上校验；不合法就直接抛给调用方。
    const normalized = request?.kind === 'form' ? normalizeFormRequest(request) : request;
    // tooltip 与链接预览在顶层独立子窗口，会画在新打开的原生浮层之上；开浮层前全部收掉。
    deps.getTooltipHost()?.hideAll();
    return deps.getOverlayHost()?.open(normalized) ?? null;
  });
  handleShell('overlay:current', () => deps.getOverlayHost()?.currentState() ?? null);
  handleOverlayOnly('overlay:resolve', (result: unknown) => {
    deps.getOverlayHost()?.resolve(result);
  });
  // H1：专属审批确认通道，仅接受独立 OverlayHost webContents 发起且匹配一次性 approvalNonce
  ipcMain.handle('overlay:approvalResolve', (event, nonce: string, approved: boolean) => {
    const overlayHost = deps.getOverlayHost();
    if (!overlayHost?.webContents || event.sender !== overlayHost.webContents) {
      throw new Error('unauthorized approval sender');
    }
    if (typeof nonce !== 'string' || !nonce) return false;
    return overlayHost.resolveApproval(nonce, approved === true);
  });
  // M8：独立 OverlayHost 秘密录入提交（明文零字节经过主窗渲染进程 JS）
  ipcMain.handle(
    'overlay:submitSecret',
    async (event, target: { kind: 'plugin-secret'; pluginId: string; key: string }, value: string) => {
      const overlayHost = deps.getOverlayHost();
      if (!overlayHost?.webContents || event.sender !== overlayHost.webContents) {
        throw new Error('unauthorized secret sender');
      }
      if (
        !target ||
        target.kind !== 'plugin-secret' ||
        typeof target.pluginId !== 'string' ||
        typeof target.key !== 'string'
      ) {
        throw new Error('invalid secret target');
      }
      if (typeof value !== 'string') throw new Error('invalid secret value');
      // M8 加固：校验目标 key 在该插件清单中确实声明且 type === 'secret'
      const descriptors = await deps.getPlugins().settingDescriptors(target.pluginId);
      const desc = descriptors.find((item) => item.key === target.key);
      if (!desc || desc.type !== 'secret') {
        throw Object.assign(
          new Error(`PLUGIN_SETTING_INVALID: ${target.pluginId}.${target.key} 不是 secret 类型配置`),
          {
            code: 'PLUGIN_SETTING_INVALID',
          },
        );
      }
      await deps.getPlugins().setSetting(target.pluginId, target.key, value, { adminCaller: 'trusted-ui' });
      deps.broadcastPluginChanged('plugins');
    },
  );
  // 仅主窗（唯一有原生视图之外这层 DOM 的窗口）能发 tooltip。
  handle('tooltip:show', (request: OverlayTooltipRequest) =>
    deps.getTooltipHost()?.show(normalizeTooltipRequest(request)),
  );
  handle('tooltip:hide', () => deps.getTooltipHost()?.hide());
  handleShell('tooltip:current', () => deps.getTooltipHost()?.currentState?.() ?? null);
  handle('popover:open', (options: PopoverOpenOptions) => {
    deps.getTooltipHost()?.hideAll();
    return deps.getPopoverHost()?.open(options);
  });
  handleShell('popover:update', (id: PopoverId, options: PopoverUpdateOptions) =>
    deps.getPopoverHost()?.update(id, options),
  );
  handleShell('popover:close', (id?: PopoverId) => {
    deps.getPopoverHost()?.close(id);
  });
  handleShell('popover:current', () => deps.getPopoverHost()?.currentState() ?? null);
  handleShell('popover:action', (event: PopoverActionEvent) => {
    deps.getPopoverHost()?.emitAction(event);
  });

  handle('browser:domainPrefs', (envId?: string) => deps.store.listDomainPrefs(envId));
  handle('browser:clearDomainPref', (envId: string, origin: string) => {
    const removed = deps.store.removeDomainPref(envId, origin);
    if (removed) {
      deps.broadcastAppInvalidated({ scope: 'domainPrefs', envId });
    }
    return { removed };
  });
  handle('system:clearUrlHistory', () => ({ cleared: deps.store.clearUrlHistory() }));
  handle('system:openDataDir', async () => {
    const err = await shell.openPath(deps.homeDir);
    return { opened: err === '' };
  });
  handle('system:doctor', () =>
    collectSystemDiagnostics({
      appVersion: app.getVersion(),
      dataDir: deps.homeDir,
      coreDir: deps.coreDir,
      socketPath: SOCKET_PATH,
      runtimeFile: RUNTIME_FILE,
      skillSourceDir: deps.skillSourceDir(),
      db: deps.store.database,
      store: deps.store,
      manager: deps.getManager(),
      plugins: deps.getPlugins(),
    }),
  );
  handleShell('system:memorySnapshot', async () => {
    const monitor = deps.getMemoryMonitor?.();
    if (!monitor) throw new Error('memory monitor is not initialized');
    return monitor.snapshot();
  });
  handleShell('system:reclaimShell', () => ({
    reclaimed: deps.getMemoryMonitor?.()?.reclaimShellSurfaces(0) ?? 0,
  }));

  handle('agent:skills', async () =>
    skillStatus(os.homedir(), deps.skillSourceDir(), await deps.getPlugins().skillEntries()),
  );
  handle('agent:installSkill', async (targetId: string) =>
    installSkill(os.homedir(), deps.skillSourceDir(), targetId, await deps.getPlugins().skillEntries()),
  );
  handle('agent:refreshSkills', async () =>
    refreshSkills(os.homedir(), deps.skillSourceDir(), await deps.getPlugins().skillEntries()),
  );

  const pluginsChanged = async <T>(action: () => Promise<T>): Promise<T> => {
    const result = await action();
    deps.broadcastPluginChanged('plugins');
    return result;
  };

  const trackedSenders = new Set<number>();
  const resolveTokenPlugin = (sender: WebContents, token: string): string => {
    const resolved = deps.getPlugins().resolveCapabilityToken(sender.id, token);
    if (!resolved) {
      throw Object.assign(new Error('PLUGIN_CAPABILITY_TOKEN_INVALID: 无效或已失效的插件能力令牌'), {
        code: 'PLUGIN_CAPABILITY_TOKEN_INVALID',
      });
    }
    return resolved.pluginId;
  };
  ipcMain.handle('plugin:list', async (event) => {
    if (
      !isAuthorizedShellSender(
        event.sender,
        deps.getWindow(),
        deps.getOverlayHost(),
        deps.getPopoverHost(),
        deps.getTooltipHost(),
      )
    ) {
      throw new Error('unauthorized sender');
    }
    if (!trackedSenders.has(event.sender.id)) {
      trackedSenders.add(event.sender.id);
      const senderId = event.sender.id;
      const revokeAll = () => {
        deps.getPlugins().revokeCapabilityTokensForWebContents(senderId);
      };
      event.sender.on('did-start-navigation', (_ev, _url, _isInPlace, isMainFrame) => {
        if (isMainFrame) revokeAll();
      });
      event.sender.on('did-navigate', () => {
        revokeAll();
      });
      event.sender.on('render-process-gone', () => {
        revokeAll();
      });
      event.sender.once('destroyed', () => {
        trackedSenders.delete(senderId);
        revokeAll();
      });
    }
    const items = await deps.getPlugins().list();
    return deps.getPlugins().issueCapabilityTokens(event.sender.id, items);
  });
  handleShell('plugin:officialCatalog', () => deps.getPlugins().officialCatalog());
  handle('plugin:previewOfficial', (id: string) => deps.getPlugins().previewOfficial(id));
  handle('plugin:installOfficial', async (id: string) => {
    await requireUnofficialGovernanceConfirm(`安装官方插件 ${id}`);
    const plugin = await deps.getPlugins().installOfficial(id, { adminCaller: 'trusted-ui' });
    deps.broadcastPluginChanged('install');
    return plugin;
  });
  handle('plugin:checkUpdates', async () => {
    await deps.getPlugins().checkUpdates();
    deps.broadcastPluginChanged('plugins');
    return deps.getPlugins().list();
  });
  handle('plugin:update', async (id: string) => {
    await requireUnofficialGovernanceConfirm(`更新插件 ${id}`);
    return pluginsChanged(() => deps.getPlugins().update(id, { adminCaller: 'trusted-ui' }));
  });
  registerUpdateIpcRoutes(handleShell, {
    homeDir: deps.homeDir,
    getAppUpdate: deps.getAppUpdate,
    getCurrentVersion: () => app.getVersion(),
    getChannel: deps.getReleaseChannel,
    isPackaged: () => app.isPackaged,
    execPath: process.execPath,
    platform: process.platform,
    listEnvironments: () => deps.getManager().list(),
    hasRunningEnvironments: () => deps.getManager().hasRunningEnvironments(),
    hasActiveAgentLease: () => deps.getManager().hasActiveAgentLease(),
    listPlugins: () => deps.getPlugins().list(),
    revealItemInFolder: async (filePath: string) => {
      shell.showItemInFolder(filePath);
      return true;
    },
    prepareForUpdateRelaunch: deps.prepareForUpdateRelaunch,
  });
  handle('cli:launcherStatus', (targetPath?: string) => inspectCliLauncher(cliLauncherOptions(targetPath)));
  handle('cli:installLauncher', (options?: { targetPath?: string; forceOverwriteWarren?: boolean }) =>
    installCliLauncher({
      ...cliLauncherOptions(options?.targetPath),
      ...(typeof options?.forceOverwriteWarren === 'boolean'
        ? { forceOverwriteWarren: options.forceOverwriteWarren }
        : {}),
    }),
  );
  handle('cli:uninstallLauncher', (targetPath?: string) => uninstallCliLauncher(cliLauncherOptions(targetPath)));
  handle('plugin:enable', async (id: string) => {
    await requireUnofficialGovernanceConfirm(`启用插件 ${id}`);
    return pluginsChanged(() => deps.getPlugins().enable(id, { adminCaller: 'trusted-ui' }));
  });
  handle('plugin:disable', (id: string) => pluginsChanged(() => deps.getPlugins().disable(id)));
  handle('plugin:uninstall', async (id: string, options?: PluginUninstallOptions) => {
    if (options?.purgeData === true) {
      await requireUnofficialGovernanceConfirm(`彻底卸载并清空插件 ${id} 数据`);
    }
    return pluginsChanged(() => deps.getPlugins().uninstall(id, { ...options, adminCaller: 'trusted-ui' }));
  });
  handle('plugin:reload', (id: string) => pluginsChanged(() => deps.getPlugins().reload(id)));
  handle('plugin:grant', async (id: string, permissions: Permission[]) => {
    await requireUnofficialGovernanceConfirm(`授予插件 ${id} 权限`);
    return pluginsChanged(() => deps.getPlugins().grant(id, permissions, { adminCaller: 'trusted-ui' }));
  });
  handle('plugin:revoke', async (id: string, permissions: Permission[]) => {
    await requireUnofficialGovernanceConfirm(`撤销插件 ${id} 权限`);
    return pluginsChanged(() => deps.getPlugins().revoke(id, permissions, { adminCaller: 'trusted-ui' }));
  });
  handle('plugin:devLink', async (dir: string) => {
    return pluginsChanged(() =>
      deps.getPlugins().devLink(dir, {
        adminCaller: 'trusted-ui',
        fromNativeDialog: false,
        webContentsId: deps.getWindow()?.webContents.id,
      }),
    );
  });
  handle('plugin:devLinkFromDialog', async () => {
    await requireUnofficialGovernanceConfirm('关联本地插件开发目录');
    const win = deps.getWindow();
    if (!win) return { cancelled: true };
    const result = await dialog.showOpenDialog(win, {
      title: '选择插件开发目录（含 package.json）',
      properties: ['openDirectory'],
    });
    if (result.canceled || !result.filePaths[0]) return { cancelled: true };
    const plugin = await pluginsChanged(() =>
      deps.getPlugins().devLink(result.filePaths[0]!, {
        adminCaller: 'trusted-ui',
        fromNativeDialog: true,
        webContentsId: win.webContents.id,
      }),
    );
    return { cancelled: false, plugin };
  });
  handle('plugin:devUnlink', (id: string) =>
    pluginsChanged(() => deps.getPlugins().devUnlink(id, { adminCaller: 'trusted-ui' })),
  );
  handle('plugin:logs', (id: string, limit?: number) => deps.getPlugins().logs(id, limit));
  handle('plugin:configSet', async (id: string, key: string, value: string) => {
    await requireUnofficialGovernanceConfirm(`修改插件 ${id} 配置 ${key}`);
    return pluginsChanged(() => deps.getPlugins().setSetting(id, key, value, { adminCaller: 'trusted-ui' }));
  });
  handle('plugin:setSkillExposed', async (id: string, exposed: boolean) => {
    await requireUnofficialGovernanceConfirm(`修改插件 ${id} Skill 暴露开关`);
    return pluginsChanged(() => deps.getPlugins().setSkillExposed(id, exposed, { adminCaller: 'trusted-ui' }));
  });
  handle('plugin:readSkill', (id: string) => deps.getPlugins().readSkill(id));
  ipcMain.handle('plugin:rpc', (event, token: string, method: string, input?: unknown) => {
    if (
      !isAuthorizedShellSender(
        event.sender,
        deps.getWindow(),
        deps.getOverlayHost(),
        deps.getPopoverHost(),
        deps.getTooltipHost(),
      )
    ) {
      throw new Error('unauthorized sender');
    }
    const resolved = deps.getPlugins().resolveCapabilityToken(event.sender.id, token);
    if (!resolved) {
      return {
        ok: false,
        code: 'PLUGIN_CAPABILITY_TOKEN_INVALID',
        message: '无效或已失效的插件能力令牌',
      };
    }
    return deps.getPlugins().rpc(resolved.pluginId, method, input, { caller: 'ui' });
  });
  ipcMain.handle(
    'plugin:hostRead',
    (event, token: string, method: string, environmentId?: string, args?: unknown[]) => {
      if (
        !isAuthorizedShellSender(
          event.sender,
          deps.getWindow(),
          deps.getOverlayHost(),
          deps.getPopoverHost(),
          deps.getTooltipHost(),
        )
      ) {
        throw new Error('unauthorized sender');
      }
      const resolved = deps.getPlugins().resolveCapabilityToken(event.sender.id, token);
      if (!resolved) {
        return {
          ok: false,
          code: 'PLUGIN_CAPABILITY_TOKEN_INVALID',
          message: '无效或已失效的插件能力令牌',
        };
      }
      return deps.getPlugins().hostRead(resolved.pluginId, method, environmentId, args ?? []);
    },
  );
  // H1：app.shell.openTab / highlight 下沉主进程，凭 capabilityToken 强制权限与协议校验
  ipcMain.handle(
    'plugin:shellOpenTab',
    async (event, token: string, environmentId: string, url: string, space: SpaceId = 'person') => {
      if (
        !isAuthorizedShellSender(
          event.sender,
          deps.getWindow(),
          deps.getOverlayHost(),
          deps.getPopoverHost(),
          deps.getTooltipHost(),
        )
      ) {
        throw new Error('unauthorized sender');
      }
      const pluginId = resolveTokenPlugin(event.sender, token);
      if (space !== 'person' && space !== 'agent') {
        throw Object.assign(new Error(`BAD_REQUEST: 非法的 space 参数: ${String(space)}`), { code: 'BAD_REQUEST' });
      }
      if (!deps.getPlugins().hasPermission(pluginId, 'browser.navigate')) {
        throw Object.assign(new Error(`PLUGIN_PERMISSION_DENIED: 插件 ${pluginId} 缺少 browser.navigate 权限`), {
          code: 'PLUGIN_PERMISSION_DENIED',
        });
      }
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        throw Object.assign(new Error(`PLUGIN_URL_FORBIDDEN: 非法 URL: ${url}`), { code: 'PLUGIN_URL_FORBIDDEN' });
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw Object.assign(new Error(`PLUGIN_URL_FORBIDDEN: 仅允许 http/https 协议，拒绝 ${parsed.protocol}`), {
          code: 'PLUGIN_URL_FORBIDDEN',
        });
      }
      const mgr = deps.getManager();
      const env = mgr.get(environmentId);
      if (!env) {
        throw Object.assign(new Error(`ENV_NOT_FOUND: 找不到环境 ${environmentId}`), { code: 'ENV_NOT_FOUND' });
      }
      if (env.status !== 'running') {
        if (!deps.getPlugins().hasPermission(pluginId, 'environment.write')) {
          throw Object.assign(
            new Error(`ENV_NOT_RUNNING: 环境 ${environmentId} 未运行，且插件 ${pluginId} 缺少 environment.write 权限`),
            { code: 'ENV_NOT_RUNNING' },
          );
        }
        await mgr.start(environmentId);
      }
      return mgr.newTab(environmentId, parsed.toString(), { activate: true }, space);
    },
  );
  ipcMain.handle(
    'plugin:shellHighlight',
    async (event, token: string, environmentId: string, selector?: string, space: SpaceId = 'person') => {
      if (
        !isAuthorizedShellSender(
          event.sender,
          deps.getWindow(),
          deps.getOverlayHost(),
          deps.getPopoverHost(),
          deps.getTooltipHost(),
        )
      ) {
        throw new Error('unauthorized sender');
      }
      const pluginId = resolveTokenPlugin(event.sender, token);
      if (space !== 'person' && space !== 'agent') {
        throw Object.assign(new Error(`BAD_REQUEST: 非法的 space 参数: ${String(space)}`), { code: 'BAD_REQUEST' });
      }
      if (!deps.getPlugins().hasPermission(pluginId, 'browser.dom.read')) {
        throw Object.assign(new Error(`PLUGIN_PERMISSION_DENIED: 插件 ${pluginId} 缺少 browser.dom.read 权限`), {
          code: 'PLUGIN_PERMISSION_DENIED',
        });
      }
      await deps
        .getManager()
        .controllerFor(environmentId, undefined, space)
        .highlight(selector ? { kind: 'selector', selector } : undefined);
    },
  );
  // M11：plugin:openForm 强制注入不可覆盖的真实 pluginSource 横幅
  ipcMain.handle('plugin:openForm', async (event, token: string, request: Record<string, unknown>) => {
    if (event.sender !== deps.getWindow()?.webContents) {
      throw new Error('unauthorized sender');
    }
    const pluginId = resolveTokenPlugin(event.sender, token);
    const list = await deps.getPlugins().list();
    const meta = list.find((item) => item.id === pluginId);
    const normalized = normalizeFormRequest({ ...request, kind: 'form' });
    const withVerifiedSource = {
      ...normalized,
      pluginSource: { id: pluginId, name: meta?.name ?? pluginId },
    };
    deps.getTooltipHost()?.hideAll();
    return deps.getOverlayHost()?.open(withVerifiedSource) ?? null;
  });
  // PA3：移除 plugin:run 外层 redundant pluginsChanged 广播；H1：非官方 app 挂载时主窗发起必须二次确认
  handleShell('plugin:run', async (id: string, command: string, environmentId?: string) => {
    await requireUnofficialGovernanceConfirm(`运行插件 ${id} 命令 ${command}`);
    return deps.getPlugins().run(id, command, { environmentId: environmentId ?? '', caller: 'ui' });
  });
  handle('plugin:installSource', async (source: string, options?: PluginInstallOptions) => {
    await requireUnofficialGovernanceConfirm(`安装插件源 ${source}`);
    const plugin = await pluginsChanged(() =>
      deps.getPlugins().install(source, {
        adminCaller: 'trusted-ui',
        ...(options?.expectedDigest ? { expectedDigest: options.expectedDigest } : {}),
        ...(options?.allowTagMove ? { allowTagMove: true } : {}),
      }),
    );
    return { cancelled: false, plugin };
  });
  handle('plugin:previewSource', (source: string) => deps.getPlugins().previewSource(source));
  handleShell(
    'system:safeModeStatus',
    () => deps.getSafeModeStatus?.() ?? { active: false, consecutiveUnreadyBoots: 0 },
  );
  handle('system:relaunchSafeMode', () => deps.relaunchSafeMode?.() ?? Promise.resolve({ ok: false }));
  handle('system:exitSafeModeAndRelaunch', () => deps.exitSafeModeAndRelaunch?.() ?? Promise.resolve({ ok: false }));
  handle('plugin:installFromDialog', async () => {
    await requireUnofficialGovernanceConfirm('从本地目录安装插件');
    const win = deps.getWindow();
    if (!win) return { cancelled: true };
    const result = await dialog.showOpenDialog(win, {
      title: '选择插件包目录（含 package.json）',
      properties: ['openDirectory'],
    });
    if (result.canceled || !result.filePaths[0]) return { cancelled: true };
    const plugin = await pluginsChanged(() =>
      deps.getPlugins().install(`path:${result.filePaths[0]!}`, { adminCaller: 'trusted-ui' }),
    );
    return { cancelled: false, plugin };
  });
}
