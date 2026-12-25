import { cleanup } from '@testing-library/react';
import { afterEach, vi } from 'vitest';
import { resetEnvironmentStoreForTests } from '@/state/environment-store';
import { resetNavigationStoreForTests } from '@/state/navigation-store';
import { resetPluginStoreForTests } from '@/state/plugin-store';
import { resetTelemetryStoreForTests } from '@/state/telemetry-store';
import type {
  AppSettings,
  CliLauncherStatus,
  ConsoleEntry,
  CreateEnvironmentInput,
  EnvApi,
  DownloadDeltaPayload,
  Environment,
  EventsPage,
  Group,
  InstalledPlugin,
  MemorySnapshot,
  NavigationState,
  NetworkEntry,
  OfficialPluginCatalogItem,
  OpenInspectorPayload,
  PageKey,
  PopoverActionEvent,
  PreviewCaptureMode,
  PreviewRequest,
  SnapshotRequestOptions,
  SpaceId,
  SpaceLayoutMode,
  SystemDiagnosticsReport,
  TabRef,
  TabState,
  TelemetryCursorPage,
  TelemetryEnvStats,
  TelemetryHealthState,
  WindowSurfaceState,
  WorkspaceDelta,
  WorkspaceSnapshot,
} from '@shared/types';

export interface MockEnvApiControls {
  api: EnvApi;
  openPopover: ReturnType<typeof vi.fn>;
  updatePopover: ReturnType<typeof vi.fn>;
  closePopover: ReturnType<typeof vi.fn>;
  dispatchPopoverAction: ReturnType<typeof vi.fn>;
  historySuggest: ReturnType<typeof vi.fn>;
  popupMenu: ReturnType<typeof vi.fn>;
  openOverlay: ReturnType<typeof vi.fn>;
  showTooltip: ReturnType<typeof vi.fn>;
  hideTooltip: ReturnType<typeof vi.fn>;
  setShieldDockAnchor: ReturnType<typeof vi.fn>;
  setSpaceLayoutMode: ReturnType<typeof vi.fn>;
  setSplitViewport: ReturnType<typeof vi.fn>;
  captureThumbnails: ReturnType<typeof vi.fn>;
  emitPopoverAction: (event: PopoverActionEvent) => void;
  emitOpenInspector: (payload: OpenInspectorPayload) => void;
  emitSpaceLayoutMode: (mode: SpaceLayoutMode) => void;
  emitWorkspaceDelta: (delta: WorkspaceDelta) => void;
  emitDownloadDelta: (delta: DownloadDeltaPayload) => void;
  emitEnvDelta: (payload?: { reason?: string }) => Promise<void>;
  emitWindowSurfaceState: (state: WindowSurfaceState) => void;
}

const DEFAULT_SETTINGS: AppSettings = {
  controlPolicy: 'ask',
  pluginPolicy: 'ask',
  theme: 'dark',
  skin: 'neutral',
  skinOverrides: {},
  compactTopbar: false,
  pageBorderRadius: true,
  devtoolsDefaultDock: 'right',
  devtoolsDefaultViewport: 'auto',
  devtoolsRightSize: 420,
  devtoolsBottomSize: 300,
  maxRunning: 8,
  idleHibernateMinutes: 10,
  memorySoftLimitMb: 6144,
  tabSleepMinutes: 20,
  lazyRestoreTabs: true,
  throttleBackgroundTabs: true,
  lruEvictAction: 'hibernate',
  pinnedEnvIds: [],
  leaseTtlMs: 60_000,
  showControlPill: true,
};

const DEFAULT_MEMORY_SNAPSHOT = (): MemorySnapshot => ({
  capturedAt: new Date().toISOString(),
  totalMemoryKb: 512 * 1024,
  systemTotalKb: 16 * 1024 * 1024,
  systemFreeKb: 8 * 1024 * 1024,
  softLimitMb: 6144,
  pressure: 'normal',
  reclaimableMemoryKb: 0,
  breakdown: {
    environmentsKb: 256 * 1024,
    pluginsKb: 64 * 1024,
    shellKb: 96 * 1024,
    systemKb: 96 * 1024,
  },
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
});

const DEFAULT_DIAGNOSTICS: SystemDiagnosticsReport = {
  generatedAt: new Date().toISOString(),
  appVersion: '0.2.0',
  electronVersion: '45.5.0',
  nodeVersion: '24.22.0',
  platform: 'darwin-arm64',
  dataDir: '/Users/test/.warren',
  checks: [],
};

const EMPTY_TAB: TabState = {
  id: 'tab-1',
  url: 'about:blank',
  title: '新标签页',
  loading: false,
  audible: false,
  muted: false,
  space: 'person',
  createdAt: new Date().toISOString(),
};

const EMPTY_NAV: NavigationState = {
  url: 'about:blank',
  canGoBack: false,
  canGoForward: false,
  loading: false,
};

const EMPTY_ENV = (id = 'mock-env'): Environment => ({
  id,
  name: id,
  storagePath: `/tmp/${id}`,
  createdBy: 'human',
  status: 'stopped',
  headed: true,
  order: 0,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  owner: 'none',
  activeSpaceId: 'person',
  spaces: [],
});

const EMPTY_GROUP = (name = '分组'): Group => ({
  id: 'grp-1',
  name,
  collapsed: false,
  order: 0,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
});

const EMPTY_PLUGIN = (id = 'com.warren.mock'): InstalledPlugin => ({
  id,
  name: id,
  version: '0.1.0',
  apiVersion: '4',
  packageName: id,
  runtime: 'sandbox',
  enabled: false,
  status: 'disabled',
  permissions: [],
  granted: [],
  needsConfirmation: [],
  settings: [],
  skillExposed: false,
  contributes: { commands: [], settings: [], surfaces: [], rpc: [] },
  dir: `/tmp/plugins/${id}`,
  installedAt: new Date().toISOString(),
  digest: '0'.repeat(64),
  source: `path:/tmp/plugins/${id}`,
  resolved: `/tmp/plugins/${id}`,
});

const EMPTY_OFFICIAL_PLUGIN = (id = 'com.warren.mock'): OfficialPluginCatalogItem => ({
  id,
  name: id,
  taskTitle: id,
  taskSummary: '',
  version: '0.1.0',
  apiVersion: '4',
  packageName: id,
  archiveFileName: `${id}-0.1.0.tgz`,
  sha256: '0'.repeat(64),
  bytes: 0,
  runtime: 'sandbox',
  permissions: [],
  dataDirRelative: `core/plugin-data/${id}`,
  whenToUse: '',
  whenNotToUse: '',
  securityNotes: [],
  uninstallRegularImpact: '',
  uninstallPurgeImpact: '',
});

const DEFAULT_CLI_LAUNCHER_STATUS = (targetPath = '/Users/test/.local/bin/warren'): CliLauncherStatus => ({
  launcherPath: targetPath,
  installed: false,
  managedByWarren: false,
  conflictExistingFile: false,
  brokenTarget: false,
  targetAppExecPath: '',
  targetCliScriptPath: '',
  currentAppExecPath: '/Applications/Warren.app/Contents/MacOS/Warren',
  currentCliScriptPath: '/Applications/Warren.app/Contents/Resources/bin/warren.mjs',
  inPath: false,
  pathSnippet: 'export PATH="$HOME/.local/bin:$PATH"',
});

const noopUnsub = () => () => {};

const DEFAULT_SURFACE_STATE = (): WindowSurfaceState => ({
  visible: true,
  minimized: false,
  surfaceVisible: true,
  generation: 1,
});

function createMockStreamId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return '00000000-0000-4000-8000-000000000001';
}

const DEFAULT_WORKSPACE_SNAPSHOT = (streamId = createMockStreamId()): WorkspaceSnapshot => ({
  streamId,
  revision: 1,
  environments: [],
  groups: [],
  selectedId: null,
  latestEventCursor: 0,
});

const DEFAULT_TELEMETRY_HEALTH = (): TelemetryHealthState => ({
  droppedWrites: 0,
  pruneFailures: 0,
  circuitOpen: false,
  retryable: false,
});

const DEFAULT_TELEMETRY_STATS = (envId: string): TelemetryEnvStats => ({
  envId,
  rowCount: 0,
  totalBytes: 0,
  oldestAt: null,
  truncatedCount: 0,
  lastPruneAt: null,
  backfillPending: false,
  limits: {
    perQueryLimit: 300,
    perActiveTabLimit: 300,
    perEnvMaxRows: 6_000,
    perEnvMaxBytes: 16 * 1024 * 1024,
    retentionDays: 7,
  },
  health: DEFAULT_TELEMETRY_HEALTH(),
});

/**
 * 严格类型化的 `EnvApi` 无头测试桩（移除盲目 Proxy 与失效影子 API 名称），
 * 若主进程/Preload `EnvApi` 增删改方法，此处将在 `tsc` 阶段即时报错。
 */
export function installMockEnvApi(overrides: Partial<EnvApi> = {}): MockEnvApiControls {
  const popoverActionListeners = new Set<(event: PopoverActionEvent) => void>();
  const openInspectorListeners = new Set<(payload: OpenInspectorPayload) => void>();
  const spaceLayoutModeListeners = new Set<(mode: SpaceLayoutMode) => void>();
  const workspaceDeltaListeners = new Set<(delta: WorkspaceDelta) => void>();
  const downloadDeltaListeners = new Set<(delta: DownloadDeltaPayload) => void>();
  const legacyEnvDeltaListeners = new Set<(payload: { reason?: string }) => void>();
  const surfaceStateListeners = new Set<(state: WindowSurfaceState) => void>();
  const mockStreamId = createMockStreamId();
  let mockRevision = 0;
  let lastWorkspaceSnapshot: WorkspaceSnapshot | null = null;

  const openPopover = vi.fn(async () => {});
  const updatePopover = vi.fn(async () => {});
  const closePopover = vi.fn(async () => {});
  const dispatchPopoverAction = vi.fn(async () => {});
  const historySuggest = vi.fn(async () => []);
  const popupMenu = vi.fn(async () => null);
  const openOverlay = vi.fn(async () => null);
  const showTooltip = vi.fn(async () => {});
  const hideTooltip = vi.fn(async () => {});
  const setShieldDockAnchor = vi.fn(async () => {});
  const setSpaceLayoutMode = vi.fn(async (mode: SpaceLayoutMode) => ({ mode }));
  const setSplitViewport = vi.fn(async () => {});
  const captureThumbnails = vi.fn(
    async (_requests?: ReadonlyArray<string | PreviewRequest>, _options?: { mode?: PreviewCaptureMode }) => [],
  );

  const listFn = overrides.list ?? vi.fn(async () => []);
  const groupsFn = overrides.groups ?? vi.fn(async () => []);
  const selectedFn = overrides.selected ?? vi.fn(async () => null);
  const eventsFn = overrides.events ?? vi.fn(async () => []);
  const consoleFn = overrides.console ?? vi.fn(async () => []);
  const networkFn = overrides.network ?? vi.fn(async () => []);

  const base = {
    platform: 'darwin',
    list: listFn,
    workspaceSnapshot:
      overrides.workspaceSnapshot ??
      vi.fn(async (): Promise<WorkspaceSnapshot> => {
        const [environments, groups, selectedId] = await Promise.all([listFn(), groupsFn(), selectedFn()]);
        mockRevision += 1;
        const snapshot: WorkspaceSnapshot = {
          ...DEFAULT_WORKSPACE_SNAPSHOT(mockStreamId),
          revision: mockRevision,
          environments,
          groups,
          selectedId,
        };
        lastWorkspaceSnapshot = snapshot;
        return snapshot;
      }),
    onWorkspaceDelta:
      overrides.onWorkspaceDelta ??
      vi.fn((cb: (delta: WorkspaceDelta) => void) => {
        workspaceDeltaListeners.add(cb);
        return () => workspaceDeltaListeners.delete(cb);
      }),
    onDownloadDelta:
      overrides.onDownloadDelta ??
      vi.fn((cb: (delta: DownloadDeltaPayload) => void) => {
        downloadDeltaListeners.add(cb);
        return () => downloadDeltaListeners.delete(cb);
      }),
    windowSurfaceState: vi.fn(async () => DEFAULT_SURFACE_STATE()),
    onWindowSurfaceState:
      overrides.onWindowSurfaceState ??
      vi.fn((cb: (state: WindowSurfaceState) => void) => {
        surfaceStateListeners.add(cb);
        return () => surfaceStateListeners.delete(cb);
      }),
    create: vi.fn(async (input: CreateEnvironmentInput) => EMPTY_ENV(input.id)),
    start: vi.fn(async (id) => ({ ...EMPTY_ENV(id), status: 'running' as const })),
    stop: vi.fn(async () => {}),
    hibernate: vi.fn(async (_id: string, _options?: { discardUnsaved?: boolean; confirmToken?: string }) => ({
      ok: true,
    })),
    hibernateBackground: vi.fn(async () => ({ hibernated: [], count: 0 })),
    wake: vi.fn(async () => ({ ok: true })),
    clearEnvCache: vi.fn(async () => ({ ok: true })),
    clearAllCaches: vi.fn(async () => ({ cleared: 0 })),
    remove: vi.fn(async () => {}),
    update: vi.fn(async (id) => EMPTY_ENV(id)),
    settings: vi.fn(async () => ({ ...DEFAULT_SETTINGS })),
    setSettings: vi.fn(async (patch) => ({ ...DEFAULT_SETTINGS, ...patch })),
    moveToGroup: vi.fn(async (id) => EMPTY_ENV(id)),
    groups: groupsFn,
    groupCreate: vi.fn(async (name) => EMPTY_GROUP(name)),
    groupRename: vi.fn(async (_id, name) => EMPTY_GROUP(name)),
    groupRemove: vi.fn(async () => ({ detached: 0 })),
    groupCollapse: vi.fn(async () => EMPTY_GROUP()),
    select: vi.fn(async () => {}),
    selected: selectedFn,
    takeover: vi.fn(async (_id: string, _space?: SpaceId, _options?: { expectedKey?: Partial<PageKey> }) => ({})),
    release: vi.fn(async () => {}),
    finishAgentSession: vi.fn(async () => {}),
    runOnboardingDemo: vi.fn(async (options?: { envId?: string }) => {
      const envId = options?.envId ?? 'warren-demo';
      return {
        envId,
        personUrl: `warren://demo/?role=person&env=${encodeURIComponent(envId)}`,
        agentUrl: `warren://demo/?role=agent&env=${encodeURIComponent(envId)}`,
      };
    }),
    cleanupOnboardingDemo: vi.fn(async (id?: string) => ({ removed: true, envId: id ?? 'warren-demo' })),
    approveAgentControl: vi.fn(async () => ({ approved: true })),
    rejectAgentControl: vi.fn(async () => ({ rejected: true })),
    agentConnectionDiagnostics: vi.fn(async (envId?: string) => {
      const target = envId ?? 'warren-demo';
      return {
        cliEntryPath: '/mock/bin/warren.mjs',
        socketPath: '/tmp/warren/envd.sock',
        socketListening: false,
        appVersion: '0.3.5',
        skillsInstalledCount: 0,
        sampleCommands: [
          'node "/mock/bin/warren.mjs" env list',
          `node "/mock/bin/warren.mjs" browser open ${target} warren://demo?role=agent --read`,
          `node "/mock/bin/warren.mjs" browser snapshot ${target} -i`,
          `node "/mock/bin/warren.mjs" env finish ${target}`,
        ],
      };
    }),
    events: eventsFn,
    eventsPage:
      overrides.eventsPage ??
      vi.fn(
        async (options?: {
          envId?: string;
          beforeId?: number;
          afterId?: number;
          limit?: number;
        }): Promise<EventsPage> => {
          const raw = await eventsFn(options?.envId);
          const limit = options?.limit ?? raw.length;
          const sliced = limit > 0 ? raw.slice(-limit) : raw;
          return {
            events: sliced,
            nextCursor: null,
            latestCursor: raw.length,
          };
        },
      ),
    snapshot: vi.fn(async (_id: string, _space: SpaceId, _options?: SnapshotRequestOptions) => ({
      url: 'about:blank',
      title: '',
      nodes: [],
    })),
    console: consoleFn,
    consolePage:
      overrides.consolePage ??
      vi.fn(
        async (
          id: string,
          options?: { sinceId?: number; limit?: number },
        ): Promise<TelemetryCursorPage<ConsoleEntry>> => {
          const raw = await consoleFn(id);
          const filtered =
            options?.sinceId !== undefined ? raw.filter((entry) => (entry.id ?? 0) > options.sinceId!) : raw;
          const entries = options?.limit !== undefined && options.limit > 0 ? filtered.slice(-options.limit) : filtered;
          return {
            entries,
            historyTruncated: false,
            stats: {
              ...DEFAULT_TELEMETRY_STATS(id),
              rowCount: raw.length,
            },
          };
        },
      ),
    network: networkFn,
    networkPage:
      overrides.networkPage ??
      vi.fn(
        async (
          id: string,
          options?: { sinceId?: number; limit?: number },
        ): Promise<TelemetryCursorPage<NetworkEntry>> => {
          const raw = await networkFn(id);
          const filtered =
            options?.sinceId !== undefined ? raw.filter((entry) => (entry.id ?? 0) > options.sinceId!) : raw;
          const entries = options?.limit !== undefined && options.limit > 0 ? filtered.slice(-options.limit) : filtered;
          return {
            entries,
            historyTruncated: false,
            stats: {
              ...DEFAULT_TELEMETRY_STATS(id),
              rowCount: raw.length,
            },
          };
        },
      ),
    telemetryStats: vi.fn(async (id: string) => DEFAULT_TELEMETRY_STATS(id)),
    clearEnvTelemetry: vi.fn(async (id: string) => DEFAULT_TELEMETRY_STATS(id)),
    retryTelemetryWrites: vi.fn(async () => DEFAULT_TELEMETRY_HEALTH()),
    cookies: vi.fn(async () => []),
    netRules: vi.fn(async () => ({ rules: [], hits: 0, recording: false, replaying: false })),
    netHits: vi.fn(async () => []),
    netRuleSet: vi.fn(async (_id, ruleId, enabled) => ({
      id: ruleId,
      enabled,
      match: { url: '*' },
      action: { type: 'passthrough' as const },
    })),
    navState: vi.fn(async () => EMPTY_NAV),
    humanNavigate: vi.fn(async () => EMPTY_NAV),
    historySuggest,
    openDevTools: vi.fn(async () => {}),
    closeDevTools: vi.fn(async () => {}),
    setDevToolsDock: vi.fn(async () => {}),
    getDevToolsState: vi.fn(async () => ({ open: false, dock: 'right' as const, size: 420 })),
    findInPage: vi.fn(async () => {}),
    stopFindInPage: vi.fn(async () => {}),
    onFindResult: vi.fn(noopUnsub),
    setZoom: vi.fn(async () => ({ factor: 1 })),
    getZoom: vi.fn(async () => ({ factor: 1 })),
    setViewportPreset: vi.fn(async (_id, _space, preset) => ({ preset })),
    getViewportPreset: vi.fn(async () => ({ preset: 'auto' as const })),
    onTargetUrl: vi.fn(noopUnsub),
    downloads: vi.fn(async () => []),
    revealDownload: vi.fn(async () => {}),
    printPage: vi.fn(async () => {}),
    savePage: vi.fn(async () => ({ saved: false })),
    highlightElement: vi.fn(async () => {}),
    popupMenu,
    openOverlay: openOverlay as EnvApi['openOverlay'],
    getOverlayState: vi.fn(async () => null),
    resolveOverlay: vi.fn(async () => {}),
    resolvePluginApproval: vi.fn(async () => true),
    submitSecretFromOverlay: vi.fn(async () => {}),
    onOverlayState: vi.fn(noopUnsub),
    showTooltip,
    hideTooltip,
    getTooltipState: vi.fn(async () => null),
    onTooltipState: vi.fn(noopUnsub),
    openPopover,
    updatePopover: updatePopover as EnvApi['updatePopover'],
    closePopover,
    getPopoverState: vi.fn(async () => null),
    dispatchPopoverAction,
    onPopoverState: vi.fn(noopUnsub),
    onPopoverAction: vi.fn((cb: (event: PopoverActionEvent) => void) => {
      popoverActionListeners.add(cb);
      return () => popoverActionListeners.delete(cb);
    }),
    onPopoverDismissed: vi.fn(noopUnsub),
    onBrowserShortcut: vi.fn(noopUnsub),
    onPluginShortcut: vi.fn(noopUnsub),
    spaceSelect: vi.fn(async () => {}),
    tabCreate: vi.fn(async () => EMPTY_TAB),
    tabSelect: vi.fn(async () => EMPTY_TAB),
    tabReload: vi.fn(
      async (
        id: string,
        space: SpaceId,
        ref: TabRef,
        _options?: { hard?: boolean; expectedDocumentVersion?: number },
      ) => {
        const envs =
          typeof window !== 'undefined' && typeof window.__WARREN_TEST_ENV_API__?.list === 'function'
            ? await window.__WARREN_TEST_ENV_API__.list()
            : [];
        const env = envs.find((item) => item.id === id);
        const spaceTabs = env?.spaces.find((item) => item.id === space)?.tabs;
        const tabs = spaceTabs ?? env?.tabs?.filter((item) => item.space === space) ?? [];
        const tab =
          typeof ref === 'number' ? tabs[ref - 1] : tabs.find((item) => item.id === ref || item.shortRef === ref);
        if (!tab) return Promise.reject(new Error('TAB_NOT_FOUND'));
        return tab;
      },
    ),
    tabClose: vi.fn(async () => {}),
    tabCloseOthers: vi.fn(async () => {}),
    tabCloseRight: vi.fn(async () => {}),
    tabReorder: vi.fn(async () => [EMPTY_TAB]),
    tabReopen: vi.fn(async () => EMPTY_TAB),
    tabMute: vi.fn(async () => EMPTY_TAB),
    tabSleep: vi.fn(async () => ({ ok: true })),
    sleepIdleTabs: vi.fn(async () => ({ slept: 0 })),
    domainPrefs: vi.fn(async () => []),
    clearDomainPref: vi.fn(async () => ({ removed: true })),
    clearUrlHistory: vi.fn(async () => ({ cleared: 0 })),
    systemDoctor: vi.fn(async () => ({ ...DEFAULT_DIAGNOSTICS })),
    memorySnapshot: vi.fn(async () => DEFAULT_MEMORY_SNAPSHOT()),
    reclaimShellSurfaces: vi.fn(async () => ({ reclaimed: 0 })),
    openDataDir: vi.fn(async () => ({ opened: true })),
    appUpdateStatus: vi.fn(async () => ({ currentVersion: '0.0.0', available: false })),
    appCheckUpdate: vi.fn(async () => ({ currentVersion: '0.0.0', available: false })),
    appDownloadUpdate: vi.fn(async () => ({ currentVersion: '0.0.0', available: false })),
    appCancelUpdate: vi.fn(async () => ({ currentVersion: '0.0.0', available: false, cancelled: true })),
    cliLauncherStatus: vi.fn(async (targetPath?: string) => DEFAULT_CLI_LAUNCHER_STATUS(targetPath)),
    installCliLauncher: vi.fn(async (options?: { targetPath?: string; forceOverwriteWarren?: boolean }) => ({
      ok: true,
      launcherPath: options?.targetPath ?? '/Users/test/.local/bin/warren',
      message: '已安装',
      status: DEFAULT_CLI_LAUNCHER_STATUS(options?.targetPath),
    })),
    uninstallCliLauncher: vi.fn(async (targetPath?: string) => ({
      ok: true,
      launcherPath: targetPath ?? '/Users/test/.local/bin/warren',
      message: '已卸载',
      status: DEFAULT_CLI_LAUNCHER_STATUS(targetPath),
    })),
    agentSkills: vi.fn(async () => []),
    agentInstallSkill: vi.fn(async () => ({ path: '/tmp/SKILL.md' })),
    agentRefreshSkills: vi.fn(async () => []),
    plugins: vi.fn(async () => []),
    officialPlugins: vi.fn(async () => []),
    previewOfficialPlugin: vi.fn(async (id: string) => ({
      item: EMPTY_OFFICIAL_PLUGIN(id),
      archiveExists: false,
      sha256Verified: false,
      apiCompatible: true,
      hostApiVersion: '4',
      alreadyInstalled: false,
    })),
    installOfficialPlugin: vi.fn(async (id: string) => EMPTY_PLUGIN(id)),
    pluginEnable: vi.fn(async (id) => ({ ...EMPTY_PLUGIN(id), enabled: true, status: 'running' as const })),
    pluginDisable: vi.fn(async () => {}),
    pluginUninstall: vi.fn(async () => {}),
    pluginGrant: vi.fn(async (id) => EMPTY_PLUGIN(id)),
    pluginRevoke: vi.fn(async (id) => EMPTY_PLUGIN(id)),
    pluginDevLink: vi.fn(async (dir?: string) => (dir ? EMPTY_PLUGIN('com.dev.mock') : { cancelled: true })),
    pluginDevUnlink: vi.fn(async () => ({ unlinked: true, restoredManaged: false })),
    pluginInstall: vi.fn(async () => ({ cancelled: true })),
    pluginReload: vi.fn(async (id) => EMPTY_PLUGIN(id)),
    pluginCheckUpdates: vi.fn(async () => []),
    pluginUpdate: vi.fn(async (id) => EMPTY_PLUGIN(id)),
    pluginLogs: vi.fn(async () => []),
    pluginConfigSet: vi.fn(async (id) => EMPTY_PLUGIN(id)),
    pluginSetSkillExposed: vi.fn(async (id) => EMPTY_PLUGIN(id)),
    pluginReadSkill: vi.fn(async (id) => ({
      pluginId: id,
      pluginName: id,
      version: '0.1.0',
      summary: '',
      triggers: [],
      references: [],
      hasExplicitSkill: false,
      exposed: false,
      markdown: '',
      bytes: 0,
      sha256: '',
    })),
    pluginRpc: vi.fn(async () => ({ ok: true as const, data: null })),
    pluginHostRead: vi.fn(async () => ({ ok: true as const, data: null })),
    pluginShellOpenTab: vi.fn(async () => EMPTY_TAB),
    pluginShellHighlight: vi.fn(async () => {}),
    pluginOpenForm: vi.fn(async () => null),
    pluginRun: vi.fn(async (id, command) => ({ pluginId: id, command, result: null })),
    onPluginSignal: vi.fn(noopUnsub),
    setViewport: vi.fn(async () => {}),
    setSpaceLayoutMode,
    onSpaceLayoutMode: vi.fn((cb: (mode: SpaceLayoutMode) => void) => {
      spaceLayoutModeListeners.add(cb);
      return () => spaceLayoutModeListeners.delete(cb);
    }),
    setSplitViewport,
    captureThumbnails,
    setViewVisible: vi.fn(async () => {}),
    setShieldDockAnchor,
    onOpenInspector: vi.fn((cb: (payload: OpenInspectorPayload) => void) => {
      openInspectorListeners.add(cb);
      return () => openInspectorListeners.delete(cb);
    }),
    onEnvDelta:
      overrides.onEnvDelta ??
      vi.fn((cb: (payload: { reason?: string }) => void) => {
        legacyEnvDeltaListeners.add(cb);
        return () => legacyEnvDeltaListeners.delete(cb);
      }),
    onPluginChanged: vi.fn(noopUnsub),
    ...overrides,
  } satisfies EnvApi;

  Object.defineProperty(window, '__WARREN_TEST_ENV_API__', {
    value: base,
    configurable: true,
    writable: true,
  });

  return {
    api: base,
    openPopover,
    updatePopover,
    closePopover,
    dispatchPopoverAction,
    historySuggest,
    popupMenu,
    openOverlay,
    showTooltip,
    hideTooltip,
    setShieldDockAnchor,
    setSpaceLayoutMode,
    setSplitViewport,
    captureThumbnails,
    emitPopoverAction: (event) => {
      for (const listener of popoverActionListeners) listener(event);
    },
    emitOpenInspector: (payload) => {
      for (const listener of openInspectorListeners) listener(payload);
    },
    emitSpaceLayoutMode: (mode) => {
      for (const listener of spaceLayoutModeListeners) listener(mode);
    },
    emitWorkspaceDelta: (delta) => {
      for (const listener of workspaceDeltaListeners) listener(delta);
    },
    emitDownloadDelta: (delta) => {
      for (const listener of downloadDeltaListeners) listener(delta);
    },
    emitEnvDelta: async (payload = {}) => {
      for (const listener of legacyEnvDeltaListeners) listener(payload);
      if (
        payload.reason === 'downloads' ||
        payload.reason === 'settings' ||
        payload.reason === 'domainPrefs' ||
        workspaceDeltaListeners.size === 0
      ) {
        return;
      }
      // 测试桩桥接：将旧 onEnvDelta 通知转为由 mock list/groups/selected 差异计算出的真实 WorkspaceDelta
      const [environments, groups, selectedId] = await Promise.all([listFn(), groupsFn(), selectedFn()]);
      const prev = lastWorkspaceSnapshot;
      const fromRevision = prev ? prev.revision : 1;
      const toRevision = Math.max(fromRevision, mockRevision) + 1;
      mockRevision = toRevision;
      const prevEnvMap = new Map((prev?.environments ?? []).map((env) => [env.id, JSON.stringify(env)]));
      const nextEnvIds = new Set(environments.map((env) => env.id));
      const upserts = environments.filter((env) => prevEnvMap.get(env.id) !== JSON.stringify(env));
      const removedEnvIds = (prev?.environments ?? []).filter((env) => !nextEnvIds.has(env.id)).map((env) => env.id);
      const prevGroupMap = new Map((prev?.groups ?? []).map((group) => [group.id, JSON.stringify(group)]));
      const nextGroupIds = new Set(groups.map((group) => group.id));
      const groupUpserts = groups.filter((group) => prevGroupMap.get(group.id) !== JSON.stringify(group));
      const removedGroupIds = (prev?.groups ?? [])
        .filter((group) => !nextGroupIds.has(group.id))
        .map((group) => group.id);
      const hasSelectionChange = prev ? prev.selectedId !== selectedId : selectedId !== null;
      const delta: WorkspaceDelta = {
        streamId: prev?.streamId ?? mockStreamId,
        fromRevision,
        toRevision,
        upserts,
        removedEnvIds,
        ...(groupUpserts.length > 0 ? { groupUpserts } : {}),
        ...(removedGroupIds.length > 0 ? { removedGroupIds } : {}),
        ...(hasSelectionChange ? { selectedId, hasSelectionChange: true } : {}),
        ...(payload.reason !== undefined ? { reason: payload.reason } : {}),
      };
      lastWorkspaceSnapshot = {
        streamId: delta.streamId,
        revision: toRevision,
        environments,
        groups,
        selectedId,
        latestEventCursor: prev?.latestEventCursor ?? 0,
      };
      for (const listener of workspaceDeltaListeners) listener(delta);
    },
    emitWindowSurfaceState: (nextState) => {
      for (const listener of surfaceStateListeners) listener(nextState);
    },
  };
}

class StubResizeObserver {
  #callback: ResizeObserverCallback;
  constructor(callback: ResizeObserverCallback) {
    this.#callback = callback;
  }
  observe(target: Element): void {
    this.#callback([{ target, contentRect: target.getBoundingClientRect() } as ResizeObserverEntry], this);
  }
  unobserve(): void {}
  disconnect(): void {}
}

if (typeof globalThis.ResizeObserver === 'undefined') {
  globalThis.ResizeObserver = StubResizeObserver as unknown as typeof ResizeObserver;
}

if (typeof window.matchMedia !== 'function') {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
}

if (typeof Element !== 'undefined' && !Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = vi.fn();
}

installMockEnvApi();

afterEach(() => {
  cleanup();
  resetEnvironmentStoreForTests();
  resetNavigationStoreForTests();
  resetPluginStoreForTests();
  resetTelemetryStoreForTests();
  installMockEnvApi();
});
