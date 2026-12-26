import type {
  ConsoleEntry,
  CookieSummary,
  NavigationAction,
  NavigationState,
  NetHit,
  NetRule,
  NetworkEntry,
  TelemetryCursorPage,
  TelemetryEnvStats,
  TelemetryHealthState,
} from './browser.ts';
import type { ApprovalMode, DevToolsDockMode, SpaceId, ViewportPresetId, ViewportRect } from './common.ts';
import type {
  CreateEnvironmentInput,
  DomainPref,
  Environment,
  EventRecord,
  EventsPage,
  Group,
  TabRef,
  TabState,
  UrlHistoryEntry,
  WorkspaceDelta,
  WorkspaceSnapshot,
} from './environment.ts';
import type { PageKey, PreviewRequest, SnapshotRequestOptions, VersionedSnapshotResult } from './target.ts';
import type {
  InstalledPlugin,
  OfficialPluginCatalogItem,
  OfficialPluginPreview,
  PluginDevUnlinkResult,
  PluginInstallOptions,
  PluginLogEntry,
  PluginRpcResponse,
  PluginShortcutPayload,
  PluginSignal,
  PluginSkillDocument,
  PluginSourcePreview,
  PluginUninstallResult,
  SafeModeStatus,
} from './plugin.ts';
import type {
  AgentSkillStatus,
  AppSettings,
  AppUpdateApplyResult,
  AppUpdateInstallPreflight,
  AppUpdateStatus,
  CliInstallResult,
  CliLauncherStatus,
  SettingsEnvOverride,
  SystemDiagnosticsReport,
} from './settings.ts';

export type { SettingsEnvOverride };
import type { MemorySnapshot } from './memory.ts';
import type {
  BrowserShortcut,
  DownloadDeltaPayload,
  DownloadItemInfo,
  EnvironmentThumbnailItem,
  FindInPageResult,
  NativeMenuItem,
  OpenInspectorPayload,
  OverlayRequest,
  OverlayFormRequest,
  OverlayFormValues,
  OverlayTooltipRequest,
  TooltipLayerState,
  PopoverActionEvent,
  PopoverId,
  PopoverOpenOptions,
  PopoverState,
  PopoverUpdateOptions,
  PreviewCaptureMode,
  ShieldDockAnchor,
  SpaceLayoutMode,
  SplitViewportRects,
  WindowSurfaceState,
} from './ui.ts';

export interface RpcRequest {
  id: string;
  method: string;
  params?: Record<string, unknown>;
}

/**
 * lease 被拒的原因。
 *
 * `ENV_NOT_LEASED` / `CONTROL_REVOKED` 这两个码以前盖住五种情况，agent 分不清「重取」还是「等人交还」。
 * 错误码保持不变（老调用方在用），额外带这个 reason。出现在 RPC 边界上，所以放 shared。
 */
export type LeaseDenialReason = 'never_leased' | 'expired' | 'superseded' | 'user_takeover' | 'wrong_space';

export interface RpcErrorDetails {
  /** 给人类或 Agent 看的简明纠错提示。 */
  hint?: string;
  /** 单条合法可执行的 `warren ...` 自愈命令。 */
  remedy?: string;
  /** 结构化上下文（如 `availableOptions`、`blocker`、`truncation` 等，严禁包含凭据明文）。 */
  data?: Record<string, unknown>;
}

export interface RpcResponse {
  id: string;
  ok: boolean;
  result?: unknown;
  error?: {
    code: string;
    message: string;
    retryable?: boolean;
    /** 只有 lease 类错误带。 */
    reason?: LeaseDenialReason;
    /** 只有 `reason === 'expired'` 带：过期时刻（epoch ms）。 */
    expiredAt?: number;
    /** 机器可读的自愈指引与结构化诊断详情。 */
    details?: RpcErrorDetails;
  };
}

// ---------------------------------------------------------------------------
// preload 暴露给渲染层的 IPC 面
// ---------------------------------------------------------------------------

export interface PluginUninstallOptions {
  /** 为 true 时一并删除插件数据目录、KV/设置表与插件日志；默认 false 仅卸载代码并撤销密钥与授权。 */
  purgeData?: boolean;
}

export interface AppInvalidationEvent {
  scope: 'settings' | 'domainPrefs' | 'pagePrefs';
  envId?: string;
}

export interface EnvApi {
  /**
   * 宿主平台。渲染层用它决定要不要给 macOS 红绿灯留位——窗口是
   * `titleBarStyle: 'hiddenInset'`，红绿灯浮在内容上，不留位就会被盖住。
   */
  readonly platform: NodeJS.Platform;
  list(): Promise<Environment[]>;
  workspaceSnapshot(): Promise<WorkspaceSnapshot>;
  onWorkspaceDelta(callback: (delta: WorkspaceDelta) => void): () => void;
  onDownloadDelta(callback: (delta: DownloadDeltaPayload) => void): () => void;
  windowSurfaceState(): Promise<WindowSurfaceState>;
  onWindowSurfaceState(callback: (state: WindowSurfaceState) => void): () => void;
  create(input: CreateEnvironmentInput): Promise<Environment>;
  start(id: string): Promise<Environment>;
  stop(id: string): Promise<void>;
  /** 休眠指定运行中环境（释放渲染进程，保留 Cookie / Session 与标签快照）。 */
  hibernate(
    id: string,
    options?: { discardUnsaved?: boolean; confirmToken?: string },
  ): Promise<{ ok: boolean; blockedReason?: string; dirtyTabCount?: number; confirmToken?: string }>;
  /** 一键休眠所有可回收的后台运行中环境（不碰当前选中、Agent 持权或已 Pin 环境）。 */
  hibernateBackground(): Promise<{ hibernated: string[]; count: number }>;
  /** 从休眠态唤醒指定环境。 */
  wake(id: string): Promise<{ ok: boolean }>;
  /** 清理指定环境的 HTTP 缓存（保留 Cookie、LocalStorage 与登录态）。 */
  clearEnvCache(id: string): Promise<{ ok: boolean }>;
  /** 清理所有已初始化环境 Session 的 HTTP 缓存（保留登录态）。 */
  clearAllCaches(): Promise<{ cleared: number }>;
  remove(id: string): Promise<void>;
  update(
    id: string,
    patch: {
      name?: string;
      proxy?: string | null;
      startUrl?: string;
      headed?: boolean;
      /** `null` = 恢复「跟随全局」。**只有这条 IPC 能带它**（计划 §3.4）。 */
      approval?: ApprovalMode | null;
    },
  ): Promise<Environment>;
  /** 审批策略。读谁都行；写只有这条 IPC —— RPC 那边没有写通道。 */
  settings(): Promise<AppSettings>;
  setSettings(patch: Partial<AppSettings>): Promise<AppSettings>;
  setEnvPinned(id: string, pinned: boolean): Promise<Environment>;
  /** 读取当前被 `WARREN_*` 环境变量接管的设置字段元信息（只读）。 */
  settingsEnvOverrides?(): Promise<SettingsEnvOverride[]>;
  moveToGroup(id: string, groupId?: string): Promise<Environment>;
  groups(): Promise<Group[]>;
  groupCreate(name: string): Promise<Group>;
  groupRename(id: string, name: string): Promise<Group>;
  groupRemove(id: string): Promise<{ detached: number }>;
  groupCollapse(id: string, collapsed: boolean): Promise<Group>;
  select(id: string): Promise<void>;
  selected(): Promise<string | null>;
  takeover(id: string, space?: SpaceId, options?: { expectedKey?: Partial<PageKey> }): Promise<unknown>;
  release(id: string, space?: SpaceId): Promise<void>;
  /** 人工或界面显式结束 Agent 空间托管会话态并撤除蒙层。 */
  finishAgentSession(id: string): Promise<void>;
  /** 运行离线双空间协作演示（`warren://demo`，零外网资源、走标准 LeaseCoordinator + BrowserController 通道）。 */
  runOnboardingDemo(options?: { envId?: string }): Promise<{
    envId: string;
    personUrl: string;
    agentUrl: string;
    sessionId?: string;
  }>;
  /** 安全清理内置离线演示环境（拒绝非演示环境 ID）。 */
  cleanupOnboardingDemo(id?: string): Promise<{ removed: boolean; envId?: string }>;
  /** 批准等待人工确认的 Agent 控制权申请。 */
  approveAgentControl(id: string): Promise<{ approved: boolean }>;
  /** 拒绝等待人工确认的 Agent 控制权申请。 */
  rejectAgentControl(id: string): Promise<{ rejected: boolean }>;
  /** 读取本地 CLI 路径、Socket 监听状态、版本、已安装 Skill 数与代入环境 ID 的 F01 示例命令。 */
  agentConnectionDiagnostics(envId?: string): Promise<{
    cliEntryPath: string;
    socketPath: string;
    socketListening: boolean;
    appVersion: string;
    skillsInstalledCount: number;
    sampleCommands: string[];
  }>;
  events(id?: string): Promise<EventRecord[]>;
  eventsPage(options?: { envId?: string; beforeId?: number; afterId?: number; limit?: number }): Promise<EventsPage>;
  snapshot(id: string, space: SpaceId, options?: SnapshotRequestOptions): Promise<VersionedSnapshotResult>;
  console(id: string): Promise<ConsoleEntry[]>;
  consolePage(id: string, options?: { sinceId?: number; limit?: number }): Promise<TelemetryCursorPage<ConsoleEntry>>;
  network(id: string): Promise<NetworkEntry[]>;
  networkPage(id: string, options?: { sinceId?: number; limit?: number }): Promise<TelemetryCursorPage<NetworkEntry>>;
  telemetryStats(id: string): Promise<TelemetryEnvStats>;
  clearEnvTelemetry(id: string): Promise<TelemetryEnvStats>;
  retryTelemetryWrites(): Promise<TelemetryHealthState>;
  /** 当前环境的 cookie 元数据（没有值）。检查器的「存储」页用。 */
  cookies(id: string): Promise<CookieSummary[]>;
  /** 网络拦截：规则表 + 命中数（读，不需要控制权）。 */
  netRules(id: string): Promise<{ rules: NetRule[]; hits: number; recording: boolean; replaying: boolean }>;
  netHits(id: string, limit?: number): Promise<NetHit[]>;
  /** 人在界面上开关规则。写操作，走主进程的写门控。 */
  netRuleSet(id: string, ruleId: string, enabled: boolean): Promise<NetRule>;
  navState(id: string, space: SpaceId): Promise<NavigationState | null>;
  humanNavigate(id: string, space: SpaceId, action: NavigationAction): Promise<NavigationState>;
  /** 所有环境共用的地址历史联想。空 query 返回最近访问。 */
  historySuggest(query: string, limit?: number): Promise<UrlHistoryEntry[]>;
  /** 打开或切换该环境当前标签的 Chrome DevTools（支持停靠或独立窗）。 */
  openDevTools(id: string, space: SpaceId, dock?: DevToolsDockMode): Promise<void>;
  closeDevTools(id: string, space: SpaceId): Promise<void>;
  setDevToolsDock(dock: DevToolsDockMode, size?: number): Promise<void>;
  getDevToolsState(): Promise<{ open: boolean; dock: DevToolsDockMode; size: number }>;
  findInPage(
    id: string,
    space: SpaceId,
    text: string,
    options?: { forward?: boolean; findNext?: boolean },
  ): Promise<void>;
  stopFindInPage(id: string, space: SpaceId): Promise<void>;
  onFindResult(callback: (result: FindInPageResult) => void): () => void;
  setZoom(id: string, space: SpaceId, mode: 'in' | 'out' | 'reset' | number): Promise<{ factor: number }>;
  getZoom(id: string, space: SpaceId): Promise<{ factor: number }>;
  setViewportPreset(id: string, space: SpaceId, preset: ViewportPresetId): Promise<{ preset: ViewportPresetId }>;
  getViewportPreset(id: string, space: SpaceId): Promise<{ preset: ViewportPresetId }>;
  onTargetUrl(callback: (payload: { envId: string; url: string }) => void): () => void;
  downloads(id?: string): Promise<DownloadItemInfo[]>;
  revealDownload(downloadId: string): Promise<void>;
  printPage(id: string, space: SpaceId): Promise<void>;
  savePage(id: string, space: SpaceId): Promise<{ saved: boolean; path?: string }>;
  highlightElement(id: string, space: SpaceId, target?: string): Promise<void>;
  popupMenu(items: NativeMenuItem[], position?: { x: number; y: number }): Promise<string | null>;
  openOverlay<T = unknown>(request: OverlayRequest): Promise<T | null>;
  getOverlayState(): Promise<OverlayRequest | null>;
  resolveOverlay(result: unknown): Promise<void>;
  /** 专属审批确认通道（仅独立 OverlayHost webContents + 一次性 nonce 有效）。 */
  resolvePluginApproval(nonce: string, approved: boolean): Promise<boolean>;
  /** 独立 OverlayHost 秘密录入提交（明文零字节经过主窗 JS）。 */
  submitSecretFromOverlay(
    target: { kind: 'plugin-secret'; pluginId: string; key: string },
    value: string,
  ): Promise<void>;
  onOverlayState(callback: (request: OverlayRequest | null) => void): () => void;
  onOverlayClosed(callback: () => void): () => void;
  /** 主窗 foreground tooltip：画在原生 overlay 层，命中测试穿透回网页。 */
  showTooltip(request: OverlayTooltipRequest): Promise<void>;
  hideTooltip(): Promise<void>;
  getTooltipState(): Promise<TooltipLayerState | null>;
  onTooltipState(callback: (request: TooltipLayerState | null) => void): () => void;
  openPopover(options: PopoverOpenOptions): Promise<void>;
  updatePopover<K extends PopoverId>(id: K, options: PopoverUpdateOptions<K>): Promise<void>;
  closePopover(id?: PopoverId): Promise<void>;
  getPopoverState(): Promise<PopoverState | null>;
  dispatchPopoverAction(event: PopoverActionEvent): Promise<void>;
  onPopoverState(callback: (payload: PopoverState | null) => void): () => void;
  onPopoverAction(callback: (event: PopoverActionEvent) => void): () => void;
  onPopoverDismissed(callback: (payload: { id: PopoverId; reason: string }) => void): () => void;
  onBrowserShortcut(callback: (shortcut: BrowserShortcut) => void): () => void;
  onPluginShortcut(callback: (payload: PluginShortcutPayload) => void): () => void;
  spaceSelect(id: string, space: SpaceId): Promise<void>;
  tabCreate(id: string, space: SpaceId, url?: string, activate?: boolean): Promise<TabState>;
  tabSelect(id: string, space: SpaceId, ref: TabRef): Promise<TabState>;
  tabReload(
    id: string,
    space: SpaceId,
    ref: TabRef,
    options?: { hard?: boolean; expectedDocumentVersion?: number },
  ): Promise<TabState>;
  tabClose(id: string, space: SpaceId, ref: TabRef): Promise<void>;
  /** 关掉除这个标签以外的全部（右键菜单「关闭其他」）。 */
  tabCloseOthers(id: string, space: SpaceId, ref: TabRef): Promise<void>;
  /** 关掉这个标签右边的全部（右键菜单「关闭右侧」）。 */
  tabCloseRight(id: string, space: SpaceId, ref: TabRef): Promise<void>;
  /** 拖拽排序：把第 from 个（0-based）挪到第 to 个。 */
  tabReorder(id: string, space: SpaceId, from: number, to: number): Promise<TabState[]>;
  /** ⌘⇧T：重新打开最近关掉的那个标签。 */
  tabReopen(id: string, space: SpaceId): Promise<TabState>;
  /** 静音开关。不是页面内容变更，所以不受控制权限制。 */
  tabMute(id: string, space: SpaceId, ref: TabRef, muted: boolean): Promise<TabState>;
  /** 休眠指定非激活标签（释放 WebContentsView 与渲染进程，点击时自动重载）。 */
  tabSleep(id: string, space: SpaceId, ref: TabRef): Promise<{ ok: boolean }>;
  /** 释放指定环境（或全部运行中环境）内可安全休眠的非激活标签。 */
  sleepIdleTabs(id?: string): Promise<{ slept: number }>;
  domainPrefs(envId?: string): Promise<DomainPref[]>;
  clearDomainPref(envId: string, origin: string): Promise<{ removed: boolean }>;
  clearUrlHistory(): Promise<{ cleared: number }>;
  systemDoctor(): Promise<SystemDiagnosticsReport>;
  /** 读取按 PID 去重后的全局实时内存快照。 */
  memorySnapshot(): Promise<MemorySnapshot>;
  /** 回收空闲隐藏状态的预热浮层（Overlay / Popover），下次触发时按需重建。 */
  reclaimShellSurfaces(): Promise<{ reclaimed: number }>;
  openDataDir(): Promise<{ opened: boolean }>;
  appUpdateStatus(): Promise<AppUpdateStatus>;
  appCheckUpdate(): Promise<AppUpdateStatus>;
  appDownloadUpdate(): Promise<AppUpdateStatus>;
  appCancelUpdate(): Promise<AppUpdateStatus>;
  appPrepareInstallUpdate(): Promise<AppUpdateInstallPreflight>;
  appApplyDownloadedUpdate(options?: { confirmForceClose?: boolean }): Promise<AppUpdateApplyResult>;
  appRevealDownloadedUpdate(): Promise<{ opened: boolean; path?: string; error?: string }>;
  cliLauncherStatus(targetPath?: string): Promise<CliLauncherStatus>;
  installCliLauncher(options?: { targetPath?: string; forceOverwriteWarren?: boolean }): Promise<CliInstallResult>;
  uninstallCliLauncher(targetPath?: string): Promise<CliInstallResult>;
  /** 自带 Skill 在各个 agent 目录里的安装状态（见 src/main/agent-integration.ts）。 */
  agentSkills(): Promise<AgentSkillStatus[]>;
  /** 把自带 Skill（含已启用插件 Skill）装进指定的 agent 目录。返回落盘路径。 */
  agentInstallSkill(targetId: string): Promise<{ path: string; sha256?: string }>;
  /** 刷新所有已安装但过期的 Agent Skill 目录。 */
  agentRefreshSkills(): Promise<Array<{ id: string; path: string; sha256: string }>>;
  plugins(): Promise<InstalledPlugin[]>;
  officialPlugins(): Promise<OfficialPluginCatalogItem[]>;
  previewOfficialPlugin(id: string): Promise<OfficialPluginPreview>;
  installOfficialPlugin(id: string): Promise<InstalledPlugin>;
  pluginEnable(id: string): Promise<InstalledPlugin>;
  pluginDisable(id: string): Promise<void>;
  pluginUninstall(id: string, options?: PluginUninstallOptions): Promise<PluginUninstallResult | void>;
  pluginGrant(id: string, permissions: string[]): Promise<InstalledPlugin>;
  pluginRevoke(id: string, permissions: string[]): Promise<InstalledPlugin>;
  pluginDevLink(dir?: string): Promise<InstalledPlugin | { cancelled: boolean; plugin?: InstalledPlugin }>;
  pluginDevUnlink(id: string): Promise<PluginDevUnlinkResult>;
  pluginInstall(
    source?: string,
    options?: PluginInstallOptions,
  ): Promise<{ cancelled: boolean; plugin?: InstalledPlugin }>;
  pluginPreviewSource?(source: string): Promise<PluginSourcePreview>;
  safeModeStatus?(): Promise<SafeModeStatus>;
  relaunchSafeMode?(): Promise<{ ok: boolean }>;
  exitSafeModeAndRelaunch?(): Promise<{ ok: boolean }>;
  pluginReload(id: string): Promise<InstalledPlugin>;
  pluginCheckUpdates(): Promise<InstalledPlugin[]>;
  pluginUpdate(id: string): Promise<InstalledPlugin>;
  pluginLogs(id: string, limit?: number): Promise<PluginLogEntry[]>;
  pluginConfigSet(id: string, key: string, value: string): Promise<InstalledPlugin>;
  pluginSetSkillExposed(id: string, exposed: boolean): Promise<InstalledPlugin>;
  pluginReadSkill(id: string): Promise<PluginSkillDocument>;
  /** 调插件后端的方法（凭 capabilityToken 鉴权反查真实 pluginId，防跨插件混淆代理）。 */
  pluginRpc(token: string, method: string, input?: unknown): Promise<PluginRpcResponse>;
  /** 插件前端只读宿主能力的窄通道（凭 capabilityToken 鉴权）。 */
  pluginHostRead(token: string, method: string, environmentId?: string, args?: unknown[]): Promise<PluginRpcResponse>;
  /** 插件外壳开页（主进程按 capabilityToken 强制校验 browser.navigate / http(s) / environment.write）。 */
  pluginShellOpenTab(token: string, environmentId: string, url: string, space?: SpaceId): Promise<TabState>;
  /** 插件外壳高亮元素（主进程按 capabilityToken 强制校验 browser.dom.read）。 */
  pluginShellHighlight(token: string, environmentId: string, selector?: string, space?: SpaceId): Promise<void>;
  /** 插件请求宿主原生表单（主进程按 capabilityToken 强制注入来源横幅防钓鱼）。 */
  pluginOpenForm(
    token: string,
    request: Omit<OverlayFormRequest, 'kind' | 'pluginSource'>,
  ): Promise<OverlayFormValues | null>;
  /** 跑插件的一次性命令（环境菜单里的插件动作走这条）。 */
  pluginRun(
    id: string,
    command: string,
    environmentId?: string,
  ): Promise<{ pluginId: string; command: string; result: unknown }>;
  onPluginSignal(cb: (signal: PluginSignal) => void): () => void;
  setViewport(v: ViewportRect): Promise<void>;
  /** 切换单面 / 人机双面同屏原生视图编排模式，并返回主进程实际生效的权威模式。 */
  setSpaceLayoutMode(mode: SpaceLayoutMode): Promise<{ mode: SpaceLayoutMode }>;
  /** 订阅主进程广播的权威 `spaceLayoutMode` 变更。 */
  onSpaceLayoutMode(callback: (mode: SpaceLayoutMode) => void): () => void;
  /** 上报双面同屏左右两个原生槽位的实测矩形（primary=我的空间，secondary=Agent 空间）。 */
  setSplitViewport(rects: SplitViewportRects): Promise<void>;
  /** 按需抓拍运行中环境当前活跃标签缩略图（仅复用 capturePage，无常驻后台定时器）。 */
  captureThumbnails(
    requests?: ReadonlyArray<string | PreviewRequest>,
    options?: { mode?: PreviewCaptureMode },
  ): Promise<EnvironmentThumbnailItem[]>;
  /**
   * 让开 / 收回原生页面视图。原生 `WebContentsView` 永远画在渲染层 DOM 之上，
   * 所以渲染层一开右键菜单 / 下拉 / 对话框，压到页面区域的部分会被它盖住。
   * 渲染层检测到重叠时调这里藏起来，关掉再放回去。
   */
  setViewVisible(visible: boolean): Promise<void>;
  /** 同步原生 Agent 灵动岛避让锚点（底部检查器展开时切至右上紧凑条）。 */
  setShieldDockAnchor(anchor: ShieldDockAnchor): Promise<void>;
  /** 订阅原生灵动岛发出的打开环境检查器事件。 */
  onOpenInspector(callback: (payload: OpenInspectorPayload) => void): () => void;
  onAppInvalidated(cb: (event: AppInvalidationEvent) => void): () => void;
  onPluginChanged(cb: (payload: { reason?: string }) => void): () => void;
}
