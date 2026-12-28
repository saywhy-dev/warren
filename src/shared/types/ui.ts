import type { BuiltinSettingsSection, SpaceId, ViewportPresetId, ViewportRect } from './common.ts';
import type { Environment, UrlHistoryEntry } from './environment.ts';
import type { PageKey, PreviewPurpose, TargetAbsentReason } from './target.ts';

/**
 * 应用自有的浏览器快捷键。
 *
 * `devtools` / `inspector` / `find` / `zoom*` 等由主进程统一收集（页面 `before-input-event`
 * 与应用菜单加速键双通道归一），渲染层与协调器只认 shortcut 本身。
 */
export type BrowserShortcut =
  | 'devtools'
  | 'inspector'
  | 'newTab'
  | 'closeTab'
  | 'reopenTab'
  | 'reload'
  | 'hardReload'
  | 'focusAddress'
  | 'commandBar'
  | 'find'
  | 'findNext'
  | 'findPrev'
  | 'zoomIn'
  | 'zoomOut'
  | 'zoomReset'
  | 'print'
  | 'savePage'
  | 'toggleSplit'
  | 'fleetWall'
  | { selectTab: number };

export interface NativeMenuItem {
  id?: string;
  label?: string;
  type?: 'normal' | 'separator' | 'checkbox' | 'submenu';
  enabled?: boolean;
  checked?: boolean;
  accelerator?: string;
  submenu?: NativeMenuItem[];
}

/** 顶层菜单项的数字徽标（检查器等处的计数提示）。 */
export interface OverlayMenuBadge {
  text: string;
  tone?: 'neutral' | 'danger';
  /** 危险徽标前是否加状态圆点（对齐检查器标签页的控制台错误样式）。 */
  dot?: boolean;
}

/** `OverlayHost` 顶层菜单项：只传可序列化数据，由 `?surface=overlay` 自己绘制。 */
export interface OverlayMenuItem {
  id: string;
  label: string;
  checked?: boolean;
  disabled?: boolean;
  badge?: OverlayMenuBadge;
  /** 插件伴随项：声明插件身份以绘制品牌字形（不传 React 节点）。 */
  plugin?: { pluginId: string; icon?: string };
}

export interface OverlayMenuGroup {
  label?: string;
  items: OverlayMenuItem[];
}

/**
 * 主窗浮层菜单：由 `OverlayHost` 画在原生 `WebContentsView` 之上，避免侧栏 / 顶栏 / 检查器里的
 * DOM 菜单越过边界后被页面视图遮住。选择结果经 `overlay:resolve` 回传选项 id，取消回传 null。
 */
export interface OverlayMenuRequest {
  kind: 'menu';
  /** 触发元素在窗口内容区内的矩形（CSS px，与主窗渲染层同一坐标系）。 */
  anchor: { x: number; y: number; width: number; height: number };
  align?: 'start' | 'end';
  side?: 'bottom' | 'top';
  /** 可选固定宽度（px）；缺省按内容自适应并钳制在 176–280px。 */
  width?: number;
  groups: OverlayMenuGroup[];
}

export interface OverlayFormOption {
  value: string;
  label: string;
}

/**
 * 声明式表单字段：插件只描述字段，宿主自己画。
 * 校验与裁剪见 `shared/form-schema.ts`（IPC 入口的唯一真相）。
 */
export type OverlayFormField =
  | {
      type: 'text';
      key: string;
      label: string;
      placeholder?: string;
      initial?: string;
      required?: boolean;
      maxLength?: number;
    }
  | {
      type: 'textarea';
      key: string;
      label: string;
      placeholder?: string;
      initial?: string;
      required?: boolean;
      maxLength?: number;
    }
  | {
      type: 'number';
      key: string;
      label: string;
      initial?: number;
      min?: number;
      max?: number;
      step?: number;
      required?: boolean;
    }
  | { type: 'select'; key: string; label: string; initial?: string; options: OverlayFormOption[] }
  | { type: 'switch'; key: string; label: string; description?: string; initial?: boolean }
  | { type: 'checkbox'; key: string; label: string; description?: string; initial?: boolean };

/** text / textarea / select 给字符串，number 给数字（空且非必填时为空串），switch / checkbox 给布尔。 */
export type OverlayFormValues = Record<string, string | number | boolean>;

import type { PluginApprovalActionKind } from './plugin.ts';

export interface OverlayFormRequest {
  kind: 'form';
  title: string;
  description?: string;
  submitLabel?: string;
  cancelLabel?: string;
  destructive?: boolean;
  /** 谁在问：显示成标题下的一行小字（插件名），用来防冒充。 */
  source?: string;
  /** 主进程按 `capabilityToken` 强制写入的真实插件来源横幅（不可被插件覆盖）。 */
  pluginSource?: { id: string; name: string };
  fields: OverlayFormField[];
}

export interface UnrestrictedFillApprovalMeta {
  origin: string;
  frameOrigin?: string;
  frameId?: string;
  accountId?: string;
  accountName?: string;
  space: SpaceId;
  tabId?: string;
  documentVersion?: number;
  fieldKinds?: string[];
}

export interface PluginApprovalOverlayRequest {
  kind: 'pluginApproval';
  approvalNonce: string;
  actionKind: PluginApprovalActionKind;
  pluginId: string;
  pluginName: string;
  title: string;
  summary: string;
  /** 顶部不可折叠红色风险警示文案（B1 / M10）。 */
  riskWarnings: string[];
  source?: string;
  sourceChanged?: boolean;
  oldDigest?: string;
  newDigest?: string;
  permissions?: string[];
  isDevLink?: boolean;
  unrestrictedFillMeta?: UnrestrictedFillApprovalMeta;
  details: Array<{ label: string; value: string }>;
}

export interface SecretInputOverlayRequest {
  kind: 'secret-input';
  title: string;
  description?: string;
  label: string;
  configured?: boolean;
  decryptionFailed?: boolean;
  target: { kind: 'plugin-secret'; pluginId: string; key: string };
}

/**
 * 主窗 DOM 的位置提示，由 `OverlayHost` 画在原生顶层。
 *
 * DOM 弹层永远压在网页视图下方，所以 tooltip 必须走这一层：浮层只负责画，
 * 命中测试交回下面（原生层对 tooltip 开启 ignoreMouseEvents）。
 */
export type OverlayTooltipSide = 'top' | 'right' | 'bottom' | 'left';

export interface OverlayTooltipRequest {
  /** 触发元素在窗口内容区内的矩形（CSS px，与主窗渲染层同一坐标系）。 */
  anchor: { x: number; y: number; width: number; height: number };
  side: OverlayTooltipSide;
  label: string;
  description?: string;
  shortcut?: string;
}

/** 原生顶层左下角链接悬停预览胶囊状态（与网页视口坐标系一致，免受 WebContentsView 遮挡）。 */
export interface TargetUrlPreviewState {
  url: string;
  viewport: ViewportRect;
}

/** TooltipHost 双独立槽广播载荷：悬停提示与链接预览彼此独立生命周期，任一非空即保持子窗可见。 */
export interface TooltipLayerState {
  tooltip: OverlayTooltipRequest | null;
  targetUrl: TargetUrlPreviewState | null;
}

export type OverlayCommandBarResult =
  | { command: 'openSettings'; section?: string }
  | { command: 'openPluginPage'; pluginId: string; surfaceId: string }
  | { command: 'openPluginPopover'; pluginId: string; surfaceId: string }
  | { command: 'openPluginInspectorTab'; pluginId: string; surfaceId: string }
  | { command: 'triggerPluginCommandBarAction'; pluginId: string; surfaceId: string; environmentId?: string }
  | { command: 'pluginRunCommand'; pluginId: string; pluginCommand: string; environmentId?: string }
  | { command: string; section?: string; pluginId?: string; surfaceId?: string; environmentId?: string };

export type OverlayRequest =
  | { kind: 'create-env'; initialGroupId?: string }
  | { kind: 'edit-env'; environment: Environment }
  | { kind: 'confirm'; title: string; description: string; confirmLabel?: string; destructive?: boolean }
  | { kind: 'command-bar'; initialQuery?: string }
  | OverlayMenuRequest
  | PluginApprovalOverlayRequest
  | SecretInputOverlayRequest
  | OverlayFormRequest;

export type PopoverPlacement = 'bottom-start' | 'bottom-end' | 'top-end' | 'top-start';

export interface PopoverPropsMap {
  'address-suggest': { query: string; entries: UrlHistoryEntry[]; highlighted: number; width: number };
  'find-in-page': { envId: string; space: SpaceId; initialQuery?: string };
  downloads: { envId?: string };
  viewport: { envId: string; space: SpaceId; preset: ViewportPresetId };
  'memory-quick': Record<string, never>;
  'plugin-popover': {
    pluginId: string;
    surfaceId: string;
    environmentId?: string;
    space: SpaceId;
    url: string;
    tabId?: string;
    documentVersion?: number;
    pageKey?: PageKey;
    layoutMode?: SpaceLayoutMode;
  };
}

export type PopoverId = keyof PopoverPropsMap;

export interface PopoverGeometry {
  anchorRect: ViewportRect;
  size: { width: number; height: number };
  placement?: PopoverPlacement;
  /** 地址栏联想设为 false，避免抢走输入框键盘焦点；⌘F 查找条设为 true 接收打字。 */
  focusable?: boolean;
  beyondWindow?: boolean;
}

export type PopoverOpenOptions = {
  [K in PopoverId]: PopoverGeometry & { id: K; props: PopoverPropsMap[K] };
}[PopoverId];

export type PopoverUpdateOptions<K extends PopoverId = PopoverId> = Partial<PopoverGeometry> & {
  props?: Partial<PopoverPropsMap[K]>;
};

export type PopoverState = {
  [K in PopoverId]: { id: K; props: PopoverPropsMap[K] };
}[PopoverId];

export type PopoverActionEvent =
  | { id: 'address-suggest'; action: 'hover'; payload: number }
  | { id: 'address-suggest'; action: 'pick'; payload: string }
  | { id: 'viewport'; action: 'preset'; payload: ViewportPresetId }
  | { id: 'memory-quick'; action: 'openMemoryPanel' }
  | { id: 'plugin-popover'; action: 'openPluginPage'; payload: { pluginId: string; surfaceId: string } }
  | { id: 'plugin-popover'; action: 'openInspectorTab'; payload: { pluginId: string; surfaceId: string } }
  | { id: 'plugin-popover'; action: 'openSettings'; payload: { section?: BuiltinSettingsSection } }
  | {
      id: 'plugin-popover';
      action: 'toast';
      payload: { kind: 'success' | 'error' | 'info'; title: string; description?: string };
    };

export interface FindInPageResult {
  envId: string;
  requestId: number;
  activeMatchOrdinal: number;
  matches: number;
  finalUpdate: boolean;
}

export interface DownloadItemInfo {
  downloadId: string;
  envId: string;
  filename: string;
  url: string;
  savePath: string;
  state: 'progressing' | 'completed' | 'cancelled' | 'interrupted';
  receivedBytes: number;
  totalBytes: number;
  startedAt: string;
}

/** 悬浮液态玻璃 Agent 灵动岛的避让锚点。 */
export type ShieldDockAnchor = 'bottom-center' | 'top-right-compact';

/** 原生灵动岛触发打开环境检查器的事件载荷。 */
export interface OpenInspectorPayload {
  envId: string;
  tab: 'events' | 'snapshot' | 'console' | 'network' | 'rules' | 'storage';
}

/** 舞台空间布局模式：单面视图或人机双面同屏（我的空间 + Agent 空间）。 */
export type SpaceLayoutMode = 'single' | 'split';

/** 双面同屏时左右两个原生槽位的实测矩形。 */
export interface SplitViewportRects {
  primary: ViewportRect;
  secondary: ViewportRect;
}

/** 主进程向渲染层同步的原生窗口可见表面状态（含单调代际）。 */
export interface WindowSurfaceState {
  readonly visible: boolean;
  readonly minimized: boolean;
  readonly surfaceVisible: boolean;
  readonly generation: number;
}

/** 缩略图抓拍请求模式：自动轮询受退避与可见集约束，手动刷新可跳过退避。 */
export type PreviewCaptureMode = 'auto-poll' | 'user-manual-refresh';

/** 独立下载进度增量事件（不污染工作台环境增量流）。 */
export interface DownloadDeltaPayload {
  readonly download: DownloadItemInfo;
  readonly revision?: number;
}

/** 实时巡检墙按需缩略图抓拍结果。 */
export interface EnvironmentThumbnailItem {
  envId: string;
  space: SpaceId;
  dataUrl?: string;
  capturedAt: number;
  error?: string;
  tabId?: string;
  documentVersion?: number;
  actualKey?: PageKey;
  title?: string;
  url?: string;
  purpose?: PreviewPurpose;
  targetAbsentReason?: TargetAbsentReason;
  skippedReason?: 'WINDOW_HIDDEN' | 'BACKOFF' | 'SUPERSEDED';
  stale?: boolean;
  consecutiveFailures?: number;
}
