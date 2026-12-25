import type { PageKey } from './target.ts';

/** ---------------------------------------------------------------------------
// 插件清单、运行时、挂载点与事件总线
// --------------------------------------------------------------------------- */

/** 插件运行时。`sandbox` 是 vm 里的能力插件，`host` 是独立 Node 进程里的全权插件。 */
export type PluginRuntime = 'sandbox' | 'host';

/** 插件状态机。`starting` 表示后台激活中，`needs-configuration` 由插件自己抛 NeedsConfiguration 触发，`incompatible` 表示版本/API 不兼容但保留卡片供检查更新或卸载。 */
export type PluginStatus = 'disabled' | 'starting' | 'running' | 'error' | 'needs-configuration' | 'incompatible';

/** 插件权威信任层级（仅后端计算下发）。 */
export type PluginTrustTier = 'official' | 'third-party' | 'dev';

export type PluginSettingType = 'string' | 'number' | 'boolean' | 'select' | 'secret';

export interface PluginSettingDescriptor {
  key: string;
  type: PluginSettingType;
  label: string;
  description?: string;
  default?: string | number | boolean;
  /** type=select 的候选值 */
  options?: string[];
  /** 为 true 时修改该设置触发 worker 重启；默认 false 走无感 IPC 热推送（`host.settings.onChange`）。 */
  reloadOnChange?: boolean;
}

/** 设置项的当前值。secret 永远只有 configured，没有 value。 */
export interface PluginSettingValue {
  key: string;
  label: string;
  type: PluginSettingType;
  description?: string;
  options?: string[];
  value?: string | number | boolean;
  configured: boolean;
  /** 仅当主进程解密失败时置 true（热路径 list() 永不主动触发解密）。 */
  decryptionFailed?: boolean;
  /** 安全存储不可用且库中存在未迁移存量明文 secret 时置 true，供 UI 告警。 */
  plaintextReadOnly?: boolean;
}

/** 插件声明要挂到界面的位置。界面由 warren 自己的组件渲染，插件只声明。 */
export type PluginSurfaceKind =
  | 'railPage'
  | 'settingsSection'
  | 'envAction'
  | 'inspectorTab'
  | 'envBadge'
  | 'popover'
  | 'commandBarAction'
  | 'statusBadge';

export interface PluginSurfaceDecl {
  kind: PluginSurfaceKind;
  id: string;
  title: string;
  description?: string;
  icon?: string;
  /** kind=envAction 时：点击后执行的插件命令 */
  command?: string;
  /** kind=railPage 时：`warren-plugin://<id>/<path>` 的路径段 */
  path?: string;
  /** 可选快捷键提示（例如 commandBarAction / popover） */
  shortcut?: string;
  /** 仅 inspectorTab：停机环境是否仍可打开（默认 true；显式设为 false 允许离线打开）。 */
  requiresRunning?: boolean;
}

export interface PluginCommandDecl {
  name: string;
  summary: string;
  /** 可选单命令超时毫秒数（1000..300000；省略时使用宿主默认超时）。 */
  timeoutMs?: number;
  /** 可选标准 JSON Schema（Draft-07 / 2020-12，<=16 KiB，禁远端 $ref）用于入参校验与文档生成（PC1）。 */
  inputSchema?: Record<string, unknown>;
}

/** 插件卸载/销毁原因，透传给插件 `dispose(ctx)` 供其区分热重载/升级与真正关闭/停用。 */
export type PluginDisposeReason = 'shutdown' | 'reload' | 'update' | 'disable' | 'error';

export interface PluginContributes {
  commands: PluginCommandDecl[];
  settings: PluginSettingDescriptor[];
  surfaces: PluginSurfaceDecl[];
  /** 插件前端允许调用的后端方法白名单 */
  rpc: string[];
}

export interface PluginSkillDecl {
  /** 包内相对路径，默认指向插件的 SKILL.md */
  entry: string;
  /** 给主 Skill 索引表用的一句话摘要（≤240 字符） */
  summary?: string;
  /** 触发场景/关键词，帮助外部 Agent 决定何时按需读取本插件 Skill */
  triggers?: string[];
  /** 可选附带参考文档（包内相对路径，最多 8 个） */
  references?: string[];
}

export interface PluginSkillSummary {
  entry?: string;
  summary: string;
  triggers: string[];
  references: string[];
  hasExplicitSkill: boolean;
  exposed: boolean;
  bytes: number;
  sha256: string;
}

export interface PluginSkillDocument extends PluginSkillSummary {
  pluginId: string;
  pluginName: string;
  version: string;
  markdown: string;
}

export interface InstalledPlugin {
  id: string;
  name: string;
  version: string;
  apiVersion: string;
  /** npm 包名；插件代码的唯一来源 */
  packageName: string;
  description?: string;
  /** runtime=sandbox 的后端入口 */
  server?: string;
  runtime: PluginRuntime;
  /** runtime=host 时的子进程入口 */
  host?: string;
  /** 插件前端 bundle（P1 的挂载页面靠它） */
  app?: string;
  /** 可选前端样式表（最多 4 个包内相对 `.css` 路径，随 `/_v/<rev>/` 注入） */
  styles?: string[];
  icon?: string;
  permissions: string[];
  granted: string[];
  /** 用户显式撤销的 confirm 层权限（压过 `pluginPolicy='auto'`）。 */
  revoked?: string[];
  needsConfirmation: string[];
  enabled: boolean;
  /** 是否允许将该插件的 Skill 自动注入到外部 Agent 的 Warren Skill 目录（默认 true）。 */
  skillExposed: boolean;
  /** 插件自带或兜底生成的 Skill 摘要（元数据，不含完整正文）。 */
  skill?: PluginSkillSummary;
  status: PluginStatus;
  statusDetail?: string;
  /** 不兼容原因（当 status === 'incompatible' 时填充）。 */
  incompatibleReason?: string;
  /** 由后端权威计算的信任层级（官方验签 / 开发直链 / 第三方未审核）。 */
  trustTier?: PluginTrustTier;
  /** 因连续崩溃熔断自动停用时的原因说明。 */
  autoDisabledReason?: string;
  contributes: PluginContributes;
  settings: PluginSettingValue[];
  dir: string;
  installedAt: string;
  /** 插件目录内容的 sha256（安装时算，加载时校验） */
  digest: string;
  /** 安装源：path: / npm: / git: */
  source: string;
  /** 实际解析结果：版本号 / commit / 绝对路径 */
  resolved: string;
  /** 本地开发直链路径（PC3：`warren plugin dev`，卸载时绝不删除该目录）。 */
  devLinkPath?: string;
  /** 开发模式内存版本号（如 `dev-1`），用于前端/样式无重启热刷新。 */
  devRev?: string;
  /** 最近一次崩溃记录（用于 UI 展示）。 */
  crashed?: { count: number; lastAt: number; reason: 'timeout' | 'exit'; message: string };
  /** 安装源上比已装版本更新的版本。没有就是还没查到，或来源不是可比较的版本。 */
  updateAvailable?: { version: string; resolved: string };
  /** 主进程按 `(webContentsId, pluginId, rev)` 签发的能力令牌（防混淆代理；RPC/CLI 列表不含此字段）。 */
  capabilityToken?: string;
}

export interface PluginLogEntry {
  at: string;
  level: 'debug' | 'info' | 'warn' | 'error';
  message: string;
}

/** 插件后端推给渲染层的即时消息（不落盘，前端收到后自己重新取数）。 */
export interface PluginSignal {
  pluginId: string;
  channel: string;
  payload: unknown;
}

export interface PluginRpcResponse {
  ok: boolean;
  result?: unknown;
  code?: string;
  message?: string;
}

/**
 * 插件 rpc 的**调用方**。
 *
 * 出现在 RPC 边界上（渲染层经 `plugin:rpc` IPC 是 `ui`，CLI / agent 经 `plugin.rpc`
 * 是 `agent`），所以放 shared。插件可以用它做「只给人看的通道」——
 * 账号插件的 `reveal` 就只允许 `ui`，agent 通道永远拿不到明文。
 *
 * 这不是安全边界（同用户的进程本来就能调 IPC），它防的是「agent 顺手把明文写进上下文」。
 */
export type PluginRpcCaller = 'ui' | 'agent';

/** 插件管理动作来源（区分桌面可信 UI 与 Agent RPC）。 */
export type PluginAdminCaller = 'trusted-ui' | 'agent-rpc';

export type PluginApprovalActionKind =
  | 'install'
  | 'enable'
  | 'disable'
  | 'update'
  | 'config.set'
  | 'uninstall'
  | 'grant'
  | 'revoke'
  | 'setSkillExposed'
  | 'devLink'
  | 'ui-governance'
  | 'account.unrestrictedFill';

export type PluginBusEventType =
  | 'nav.committed'
  | 'lease.changed'
  | 'tab.created'
  | 'tab.activated'
  | 'space.switched'
  | 'env.status'
  | 'env.removed'
  | 'net.hit';

/** 插件浏览器域固定末尾目标选项（PB1）。 */
export interface PluginBrowserTargetOptions {
  environmentId?: string;
  space?: 'person' | 'agent';
  tabId?: string;
  expectedKey?: Partial<PageKey>;
}

/** 动态插件快捷键触发载荷（PB3）。 */
export interface PluginShortcutPayload {
  pluginId: string;
  surfaceId: string;
  kind: 'popover' | 'commandBarAction';
  command?: string;
}

export interface PluginEventFilter {
  environmentId?: string;
  types?: PluginBusEventType[];
}

export interface PluginBusEvent {
  type: PluginBusEventType;
  environmentId: string;
  at: string;
  payload: Record<string, unknown>;
}

export interface OfficialPluginCatalogItem {
  readonly id: string;
  readonly name: string;
  readonly taskTitle: string;
  readonly taskSummary: string;
  readonly version: string;
  readonly apiVersion: string;
  readonly packageName: string;
  readonly archiveFileName: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly runtime: PluginRuntime;
  readonly permissions: string[];
  readonly dataDirRelative: string;
  readonly whenToUse: string;
  readonly whenNotToUse: string;
  readonly securityNotes: string[];
  readonly plaintextWarning?: string;
  readonly vaultAlternativeNote?: string;
  readonly uninstallRegularImpact: string;
  readonly uninstallPurgeImpact: string;
}

export interface OfficialPluginPreview {
  readonly item: OfficialPluginCatalogItem;
  readonly archiveExists: boolean;
  readonly sha256Verified: boolean;
  readonly apiCompatible: boolean;
  readonly hostApiVersion: string;
  readonly alreadyInstalled: boolean;
  readonly installedVersion?: string;
}

export interface PluginUninstallResult {
  readonly removedCode: boolean;
  readonly purgedData: boolean;
  readonly restoredProxyEnvIds?: string[];
  readonly residualPaths?: string[];
}

export interface PluginDevUnlinkResult {
  readonly unlinked: boolean;
  readonly restoredManaged: boolean;
  readonly plugin?: InstalledPlugin;
}

/** 第三方/本地/git 插件源装前零副作用预览摘要。 */
export interface PluginSourcePreview {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly apiVersion: string;
  readonly packageName: string;
  readonly description?: string;
  readonly runtime: PluginRuntime;
  readonly hasApp: boolean;
  readonly source: string;
  readonly resolved: string;
  readonly digest: string;
  readonly trustTier: PluginTrustTier;
  readonly permissions: string[];
  readonly confirmPermissions: string[];
  readonly deniedPermissions: string[];
  readonly compatible: boolean;
  readonly incompatibleReason?: string;
  readonly alreadyInstalled: boolean;
  readonly installedVersion?: string;
  readonly installedResolved?: string;
  readonly gitTagMoved?: {
    readonly previousSha: string;
    readonly nextSha: string;
    readonly ref?: string;
  };
}

/** 宿主安全模式状态（不修改 SQLite `plugins.enabled`）。 */
export interface SafeModeStatus {
  readonly active: boolean;
  readonly reason?: 'cli' | 'env' | 'flag-file' | 'boot-crash-loop';
  readonly consecutiveUnreadyBoots: number;
  readonly detail?: string;
}

export interface PluginInstallOptions {
  readonly expectedDigest?: string;
  readonly allowTagMove?: boolean;
}
