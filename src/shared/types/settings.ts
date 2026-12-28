// ---------------------------------------------------------------------------
// 审批策略与应用设置（docs/APPROVAL-EMBED-MEMORY-PLAN.md）
// ---------------------------------------------------------------------------

import type { SkinColorOverrides } from '../skin.ts';
import type { DevToolsDockMode, ViewportPresetId } from './common.ts';
import type { LruEvictAction } from './memory.ts';

/**
 * 全局控制权策略。
 *
 * - `ask`：人持控制权时，agent 的写操作报 ENV_BUSY（默认，也是本项目一贯的行为）
 * - `agent-created`：**AI 建的环境**上，agent 可以直接从人手里接管
 * - `auto`：任何环境上 agent 都能接管
 */
export type ControlPolicy = 'ask' | 'agent-created' | 'auto';

/** 插件能力确认策略。`auto` = confirm 层的权限视同已授予。 */
export type PluginPolicy = 'ask' | 'auto';

/** 全局审批档位。`full-access` 下按子项免审，同时保持全链路脱敏与 5 个 denied 硬红线。 */
export type AccessMode = 'standard' | 'full-access';

/** Full Access 模式下的细粒度放宽开关（仅桌面设置 IPC 可写）。 */
export interface FullAccessOptions {
  /** 未限域账号填充（account.unrestrictedFill）是否免弹审批卡。 */
  unrestrictedFill: boolean;
  /** agent-rpc 可执行代码 install/enable/update、host config.set、purgeData 卸载与 ui-governance 是否免审。 */
  pluginExec: boolean;
  /** devLink 挂载开发目录与 com.warren.whistle::allowLanListen=true 是否免审。 */
  devLinkAndLan: boolean;
  /** 即便处于 Full Access 也尊重用户在插件卡显式撤销的 confirm 权限（revoked）。 */
  respectRevoked: boolean;
}

export type ThemePreference = 'dark' | 'light' | 'system';

/** 自动检查更新的间隔。`off` 只保留手动检查。 */
export type UpdateInterval = 'off' | '6h' | '24h' | '7d';

/**
 * 应用级设置。
 *
 * **只有界面（IPC）能写** —— agent 能给自己放行的话，审批这道门就等于不存在。
 * CLI / RPC 只能读。见 docs/APPROVAL-EMBED-MEMORY-PLAN.md §3.4。
 */
export interface AppSettings {
  controlPolicy: ControlPolicy;
  pluginPolicy: PluginPolicy;
  /** 全局审批档位（默认 `full-access`；脱敏始终默认启用且 Agent 通道不可关闭）。 */
  accessMode?: AccessMode;
  /** Full Access 模式下的细粒度子开关。 */
  fullAccessOptions?: FullAccessOptions;
  theme?: ThemePreference;
  /** 配色皮肤 ID（仅影响配色板，不改变基础结构 Token）。 */
  skin?: string;
  /** 可选配色微调覆写（仅允许 12 个 Hex 配色键，任何结构键均会被忽略）。 */
  skinOverrides?: SkinColorOverrides;
  compactTopbar?: boolean;
  pageBorderRadius?: boolean;
  devtoolsDefaultDock?: DevToolsDockMode;
  devtoolsDefaultViewport?: ViewportPresetId;
  devtoolsRightSize?: number;
  devtoolsBottomSize?: number;
  maxRunning?: number;
  idleHibernateMinutes?: number;
  /** 内存软水位阈值（MB，0 = 不限；超出后按压力策略优先休眠后台非保护环境）。 */
  memorySoftLimitMb?: number;
  /** 后台非激活标签闲置自动睡眠阈值（分钟，0 = 关闭）。 */
  tabSleepMinutes?: number;
  /** 启动或唤醒环境时仅实例化当前激活标签，其余保持休眠占位。 */
  lazyRestoreTabs?: boolean;
  /** 后台不可见且无 Agent 租约的标签启用 Chromium 降频。 */
  throttleBackgroundTabs?: boolean;
  /** 并发运行环境达到上限时的 LRU 动作：优先休眠（保无缝唤醒）或直接停止。 */
  lruEvictAction?: LruEvictAction;
  /** 永不自动休眠/回收的环境 ID 白名单。 */
  pinnedEnvIds?: string[];
  leaseTtlMs?: number;
  showControlPill?: boolean;
  /** 应用与插件共用的自动检查间隔。 */
  updateInterval?: UpdateInterval;
}

/** 被环境变量接管的设置项元信息（只读展示，支持非法覆盖回退告警与毫秒精度）。 */
export interface SettingsEnvOverride {
  /** 被环境变量接管的 AppSettings 字段名。 */
  setting: 'maxRunning' | 'idleHibernateMinutes' | 'leaseTtlMs';
  /** 接管该字段的环境变量名。 */
  envVar: 'WARREN_MAX_RUNNING' | 'WARREN_IDLE_MS' | 'WARREN_LEASE_TTL_MS';
  /** 环境变量原始字符串值。 */
  rawValue: string;
  /** 实际生效值（与对应 AppSettings 字段单位一致）。 */
  effectiveValue: number;
  /** 环境变量值非法而回退至存储/默认值时为 true。 */
  isInvalid?: boolean;
  /** 环境变量值非法时的中文原因说明。 */
  invalidReason?: string;
  /** 毫秒精度生效值（供 UI 展示如 `WARREN_IDLE_MS=45000`）。 */
  effectiveMs?: number;
}

/** 单项配置的来源层级：默认 / SQLite 已存 / 启动环境变量覆盖。 */
export type SettingSource = 'default' | 'stored' | 'env-override';

export type EffectiveSettingEnvVar = SettingsEnvOverride['envVar'];

export interface EffectiveSettingEntry<T> {
  readonly storedValue: T;
  readonly effectiveValue: T;
  readonly source: SettingSource;
  readonly envVarName?: EffectiveSettingEnvVar;
  readonly rawEnvValue?: string;
  /** 若环境变量格式非法，说明回退至存储值的原因，不静默篡改用户存储值。 */
  readonly invalidReason?: string;
  readonly isInvalid?: boolean;
  /** 毫秒级运行时精度（如 `WARREN_IDLE_MS=45000`）。 */
  readonly effectiveMs?: number;
}

export interface EffectiveSettingsEntries {
  readonly maxRunning: EffectiveSettingEntry<number>;
  readonly idleHibernateMinutes: EffectiveSettingEntry<number>;
  readonly idleMs: EffectiveSettingEntry<number>;
  readonly leaseTtlMs: EffectiveSettingEntry<number>;
}

/** 存储值、生效值与启动环境变量覆盖明细的单一解析快照。 */
export interface ResolvedEffectiveSettings {
  readonly stored: AppSettings;
  readonly effective: AppSettings;
  /** 运行时毫秒级闲置休眠阈值（0 = 关闭；保留非整分钟毫秒精度，如 45_000）。 */
  readonly effectiveIdleMs: number;
  /** 运行时并发运行环境上限（0 = 不限制；允许环境变量传入 > 32 的正整数）。 */
  readonly effectiveMaxRunning: number;
  /** 运行时默认租约时长（毫秒，区间 [30_000, 600_000]）。 */
  readonly effectiveLeaseTtlMs: number;
  readonly entries: EffectiveSettingsEntries;
  readonly overrides: SettingsEnvOverride[];
}

export interface SystemDiagnosticCheck {
  id: string;
  label: string;
  status: 'ok' | 'warn' | 'error';
  detail: string;
}

export interface SystemDiagnosticsReport {
  generatedAt: string;
  appVersion: string;
  electronVersion: string;
  nodeVersion: string;
  platform: string;
  dataDir: string;
  checks: SystemDiagnosticCheck[];
}

export interface AppReleaseInfo {
  version: string;
  tag: string;
  zipName: string;
  zipUrl: string;
  sha256?: string;
}

/** 重启后对上一次自动更新尝试的验真回执。 */
export interface AppUpdateBootReceipt {
  readonly status: 'updated' | 'failed';
  readonly fromVersion: string;
  readonly targetVersion: string;
  readonly currentVersion: string;
  readonly recordedAt: string;
  readonly message: string;
  readonly blockedVersion?: string;
}

/** 升级到目标版本后将进入不兼容态的已启用插件预警。 */
export interface AppUpdateIncompatiblePluginWarning {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly engineRange?: string;
  readonly reason: string;
}

/** 安装已下载更新包前的双重预检结果（运行态风险 + 插件兼容 + 自动替换可行性）。 */
export interface AppUpdateInstallPreflight {
  readonly ready: boolean;
  readonly targetVersion?: string;
  readonly downloadedPath?: string;
  readonly canAutoReplaceApp: boolean;
  readonly fallbackReason?: string;
  readonly runningEnvironments: number;
  readonly hasRunningEnvironments: boolean;
  readonly hasActiveAgentLease: boolean;
  readonly dirtyEnvironmentIds: string[];
  readonly incompatiblePlugins: AppUpdateIncompatiblePluginWarning[];
  readonly hasRisks: boolean;
  readonly riskReasons: string[];
  readonly error?: string;
}

/** 应用更新安装触发结果。 */
export interface AppUpdateApplyResult {
  readonly ok: boolean;
  readonly mode: 'auto-replace' | 'manual-fallback' | 'blocked' | 'error';
  readonly preflight: AppUpdateInstallPreflight;
  readonly message: string;
  readonly revealed?: boolean;
}

/** 应用更新检查的当前结果。下载只落到 WARREN_HOME/updates，不替换正在运行的应用。 */
export interface AppUpdateStatus {
  currentVersion: string;
  channel?: 'stable' | 'preview';
  checkedAt?: string;
  latest?: AppReleaseInfo;
  available: boolean;
  downloading?: boolean;
  progressBytes?: number;
  totalBytes?: number;
  cancelled?: boolean;
  downloaded?: { path: string; bytes: number; sha256?: string; verifiedTeamId?: string };
  error?: string;
  bootReceipt?: AppUpdateBootReceipt;
  blockedVersion?: string;
}

export interface CliLauncherStatus {
  readonly launcherPath: string;
  readonly installed: boolean;
  readonly managedByWarren: boolean;
  readonly conflictExistingFile: boolean;
  readonly brokenTarget: boolean;
  readonly targetAppExecPath: string;
  readonly targetCliScriptPath: string;
  readonly currentAppExecPath: string;
  readonly currentCliScriptPath: string;
  readonly inPath: boolean;
  readonly pathSnippet: string;
}

export interface CliInstallResult {
  readonly ok: boolean;
  readonly launcherPath: string;
  readonly conflict?: boolean;
  readonly message: string;
  readonly status: CliLauncherStatus;
}

/** 自带 Skill 在一个 agent 目录里的状态。跨 IPC 边界，所以放这里。 */
export interface AgentSkillStatus {
  id: string;
  label: string;
  /** 装到哪儿（绝对路径，界面上要显示给人看） */
  path: string;
  installed: boolean;
  /** 与当前合成版 SKILL.md（含已启用插件）的 SHA-256 是否一致 */
  upToDate?: boolean;
  /** 已安装版本的 SHA-256 摘要 */
  sha256?: string;
  /** 当前已注入的启用插件 Skill 列表 */
  enabledPlugins?: Array<{ id: string; name: string; version: string; skillSha: string }>;
}
