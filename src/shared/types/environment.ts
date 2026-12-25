import type { ApprovalMode, ControlOwner, Creator, EnvironmentStatus, SpaceId, ViewportPresetId } from './common.ts';

/** 标签或环境的内存编辑脏状态（零内容采集：只表达是否可能存在未提交编辑）。 */
export type EditDirtiness = 'clean' | 'edited' | 'unknown';

/** 显式运行体生命周期阶段（与标签加载状态、控制权正交解耦）。 */
export type EnvRunPhase =
  | 'stopped'
  | 'queued'
  | 'starting'
  | 'ready'
  | 'hibernating'
  | 'dormant'
  | 'waking'
  | 'stopping'
  | 'failed'
  | 'removed';

export interface EnvironmentRuntimeDetail {
  readonly phase: EnvRunPhase;
  readonly runId: string | null;
  readonly revision: number;
  readonly since: string;
  /** 若失败或来自休眠，标明回退基态以便重试不丢休眠现场。 */
  readonly fallbackBase?: 'stopped' | 'dormant';
  readonly failureStage?: 'quota' | 'session' | 'proxy' | 'views' | 'restore';
  readonly reason?: string;
  readonly retryable: boolean;
}

/**
 * 一个标签的运行态。
 *
 * 标签活在 Environment 里面：同一个 Environment 的所有标签共用它的
 * session / 代理 / 登录态。跨 IPC 边界，所以放 shared。
 */
export interface TabState {
  id: string;
  /** 这个标签属于哪个 Space。两个 Space 共享 Environment 的 Session。 */
  space: SpaceId;
  title: string;
  url: string;
  /**
   * 图标，**data URL**（不是远程地址）。
   *
   * 渲染层 CSP 只允许 `img-src 'self' data:`，而且图标要走环境自己的 session
   * （代理 / Cookie）去取，所以由主进程取好再转成 data URL 传过来。
   */
  favicon?: string;
  loading: boolean;
  audible: boolean;
  /** 人把这个标签静音了没。`audible` 是页面在响，这个是我们的开关。 */
  muted: boolean;
  /** 是否处于标签级休眠/惰性占位态（已释放 WebContentsView 与渲染进程，点击或操作时透明重载）。 */
  sleeping?: boolean;
  /** 单调递增的稳定短引用（如 `t1`, `t2`），关掉其他标签也不会像数字序号那样漂移。 */
  shortRef?: string;
  /** 标签打开来源（区分人工、Agent 与页面弹窗，支持 `tab close --agent-only` 安全清理）。 */
  openedBy?: 'human' | 'agent' | 'popup';
  /**
   * 主框架加载失败的原因（`did-fail-load`）。导航重新开始时清掉。
   *
   * 页面挂了但标签还在，所以这是**标签级**的字段：环境从激活标签派生出一个 `error`，
   * 界面才能说清「它在跑，但页面是坏的」。
   */
  error?: string;
  /** 主框架文档代际版本，导航提交、reload 或标签重建时递增（向后兼容旧 fixture）。 */
  documentVersion?: number;
  /** 标签当前内存编辑脏状态（仅枚举跃迁，零输入内容采集）。 */
  editDirtiness?: EditDirtiness;
  createdAt: string;
}

/** 创建环境的跨进程输入契约（createdBy 由服务端按 IPC/RPC 通道强绑定）。 */
export interface CreateEnvironmentInput {
  id: string;
  name?: string;
  proxy?: string;
  startUrl?: string;
  headed?: boolean;
  groupId?: string | null;
  operationId?: string;
}

/** 标签寻址：1-based 序号（和 ⌘1..9 一致）、稳定短引用 `t1` 或 tabId。IPC / CLI / UI 共用。 */
export type TabRef = number | string;

/**
 * 分组。只影响界面的组织方式，不影响运行时——
 * 环境与代理的隔离关系不因分组改变。
 */
export interface Group {
  id: string;
  name: string;
  /** 分组在侧栏中的排序，升序 */
  order: number;
  collapsed: boolean;
  createdAt: string;
  updatedAt: string;
}

export type AgentSessionPhase = 'acting' | 'thinking';

export type AgentControlState =
  | 'awaiting-approval'
  | 'acting'
  | 'locked-standby'
  | 'waiting-next-step'
  | 'inactive-warning'
  | 'human-takeover'
  | 'idle';

export interface ControlEndedSummary {
  readonly reason: 'finished' | 'human-ended' | 'human-takeover';
  readonly label?: string;
  readonly lastAction?: string;
  readonly at: number;
}

/** 由 `LeaseCoordinator` 与 `EnvironmentManager.#decorate` 单源派生的控制权细分摘要。 */
export interface ControlSummary {
  readonly state: AgentControlState;
  readonly sessionId?: string;
  readonly writeOwner: ControlOwner;
  readonly callerLabel?: string;
  readonly currentOrLastAction?: string;
  readonly startedAt?: number;
  readonly lastActivityAt?: number;
  readonly inactiveMs?: number;
  readonly isLongInactive?: boolean;
  readonly lastEndedSummary?: ControlEndedSummary;
  readonly canAgentRecover: 'auto' | 'needs-approval' | 'blocked-by-takeover';
}

/**
 * Agent Space 的显式托管会话态（与底层瞬时写锁 Lease 正交解耦）：
 * - AI 首次发起 Agent 写操作时自动进入，单条命令结束释放写锁时保持常驻并切为 `thinking`；
 * - 仅当 AI 主动调用 `env.finish` / 显式 `env.release`，或人手动点击「结束」/「接管」时退出。
 */
export interface AgentSessionState {
  /** 唯一托管会话代际 ID（运行时由 LeaseCoordinator 始终生成并填充，防迟到 finish/release 误关新会话）。 */
  sessionId?: string;
  active: boolean;
  phase: AgentSessionPhase;
  label: string;
  startedAt: number;
  lastActivityAt: number;
  lastAction?: string;
  actionCount: number;
}

export interface Environment {
  id: string;
  name: string;
  status: EnvironmentStatus;
  storagePath: string;
  proxy?: string;
  /** 底层代理配置是否含内嵌账密（对外出口已剥离 `proxy` 凭据，仅供编辑框提示只写不回显）。 */
  hasProxyCredentials?: boolean;
  /** 这个环境额外信任的 CA（PEM 文件路径）。见 docs/WHISTLE-PLUGIN-PLAN.md §3.3 */
  trustedCa?: string;
  /** 谁建的。审批策略里的「AI 创建的环境自动放行」看它。 */
  createdBy: Creator;
  /** 这个环境的审批策略；undefined = 跟随全局。见 docs/APPROVAL-EMBED-MEMORY-PLAN.md §3 */
  approval?: ApprovalMode;
  startUrl?: string;
  headed: boolean;
  currentUrl?: string;
  title?: string;
  owner: ControlOwner;
  leaseId?: string;
  leaseLabel?: string;
  leaseExpiresAt?: number;
  /** Agent Space 托管运行会话态（存在即表示 AI 正在持续托管，蒙层常驻） */
  agentSession?: AgentSessionState;
  /** 控制权与托管会话细分摘要（唯一单源投影）。 */
  controlSummary?: ControlSummary;
  error?: string;
  /** 所属分组；undefined = 未分组 */
  groupId?: string;
  /** 组内排序，升序 */
  order: number;
  /** 运行中时的标签列表；未运行时 undefined */
  tabs?: TabState[];
  /** 运行中时当前激活的标签 */
  activeTabId?: string;
  /** 当前显示的 Space（主进程是唯一真相源） */
  activeSpaceId: SpaceId;
  /** 两个 Space 的运行态；环境未启动时为空数组 */
  spaces: EnvironmentSpace[];
  /** 运行体显式阶段与代际详情（供工作台精准渲染状态与失败重试）。 */
  runtime?: EnvironmentRuntimeDetail;
  /** 环境聚合的内存编辑脏状态。 */
  editDirtiness?: EditDirtiness;
  /** 是否已固定（免自动休眠/回收）。 */
  isPinned?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface EnvironmentSpace {
  id: SpaceId;
  label: string;
  owner: ControlOwner;
  /** 仅 Agent Space 在 AI 托管会话期间携带 */
  agentSession?: AgentSessionState;
  tabs: TabState[];
  activeTabId?: string;
}

/**
 * 插件前端只读 host API 的窄视图。
 *
 * **不要加** leaseId / leaseExpiresAt / storagePath / tabs：这些是主进程内部状态，
 * 插件前端只需要看环境的身份和当前页面。加字段等于改这条边界，想清楚再加。
 */
export interface HostEnvironmentSummary {
  id: string;
  name: string;
  status: EnvironmentStatus;
  proxy?: string;
  owner: ControlOwner;
  groupId?: string;
  currentUrl?: string;
  title?: string;
  error?: string;
}

export interface EnvironmentConfig {
  id: string;
  name: string;
  storagePath: string;
  proxy?: string;
  /**
   * 这个环境额外信任的 CA（PEM 文件路径）。
   *
   * 只有**这个环境**的 Session 会装 `setCertificateVerifyProc`，且只放行由这张 CA
   * 签发的叶子证书——不是「关掉证书校验」。用途是让代理的 MITM 生效（见
   * docs/WHISTLE-PLUGIN-PLAN.md §3.3）。空 = 走 Chromium 默认校验。
   */
  trustedCa?: string;
  /** 当前接管 `proxy` 的插件 ID（为空表示非插件受管）。 */
  proxyOwnerPlugin?: string;
  /** 当前接管 `trustedCa` 的插件 ID（为空表示非插件受管）。 */
  caOwnerPlugin?: string;
  /** 插件首次接管 `proxy` 前的原始值快照（用于安全回退恢复，防误置直连暴露真实出口 IP）。 */
  proxyBeforePlugin?: string;
  /** 插件首次接管 `trustedCa` 前的原始值快照。 */
  caBeforePlugin?: string;
  /** 谁建的。`env.create` 走 RPC 记 agent、走界面 IPC 记 human。 */
  createdBy: Creator;
  /** `undefined` = 跟随全局策略。**只有界面能改**（见计划 §3.4）。 */
  approval?: ApprovalMode;
  startUrl?: string;
  headed: boolean;
  groupId?: string;
  order: number;
  createdAt: string;
  updatedAt: string;
}

export interface EventRecord {
  id: string;
  environmentId?: string;
  type: string;
  actor: 'system' | 'agent' | 'human';
  message: string;
  createdAt: string;
}

/** 跨环境共享的地址历史；候选列表与主进程 SQLite 用同一形状。 */
export interface UrlHistoryEntry {
  url: string;
  visitCount: number;
  lastVisitedAt: string;
}

export interface DomainPref {
  envId: string;
  origin: string;
  zoomFactor: number;
  viewportPreset?: ViewportPresetId;
  updatedAt: string;
}

/** 站点级记忆笔记（按域名或路径前缀关联，仅存非凭据结构/流程提示）。 */
export interface SiteNote {
  site: string;
  content: string;
  updatedBy: string;
  updatedAt: string;
}

/** 工作台单调版本全量快照（含流代际 ID 与最新事件游标）。 */
export interface WorkspaceSnapshot {
  readonly streamId: string;
  readonly revision: number;
  readonly environments: Environment[];
  readonly groups: Group[];
  readonly selectedId: string | null;
  readonly latestEventCursor: number;
}

/** 工作台 50ms 窗口合并后的单调版本实体增量包。 */
export interface WorkspaceDelta {
  readonly streamId: string;
  readonly fromRevision: number;
  readonly toRevision: number;
  readonly upserts: Environment[];
  readonly removedEnvIds: string[];
  readonly groupUpserts?: Group[];
  readonly removedGroupIds?: string[];
  readonly selectedId?: string | null;
  readonly hasSelectionChange?: boolean;
  readonly latestEventCursor?: number;
  readonly reason?: string;
}

/** 按游标分页读取的事件历史响应。 */
export interface EventsPage {
  readonly events: EventRecord[];
  readonly nextCursor: number | null;
  readonly latestCursor: number;
}
