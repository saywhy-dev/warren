import type { SnapshotResult } from './browser.ts';
import type { SpaceId } from './common.ts';

/** 唯一标识某一运行代际下、某一空间标签内的具体主文档版本。 */
export interface PageKey {
  readonly envId: string;
  /** 每次环境启动、休眠后唤醒或删后同 ID 重建时单调递增（或新 UUID）；兼容过渡期允许省略。 */
  readonly runId?: string;
  readonly spaceId: SpaceId;
  readonly tabId: string;
  /** 主框架导航提交、同 URL reload、前进后退、页内 hash/history 导航或惰性标签重建时 +1。 */
  readonly documentVersion: number;
  /** 当检查器显式锁定子帧时附带该 OOPIF/frame 会话代际；默认主文档可省略。 */
  readonly frameScope?: string;
}

export type TargetAbsentReason =
  | 'no-env-selected'
  | 'env-stopped'
  | 'env-starting'
  | 'env-dormant'
  | 'env-error'
  | 'space-has-no-tab'
  | 'tab-sleeping'
  | 'target-destroyed';

export type ResolvedTarget =
  | {
      readonly status: 'present';
      readonly key: PageKey;
      readonly url: string;
      readonly title: string;
      readonly loadState: 'loading' | 'loaded' | 'failed';
      readonly editDirtiness: 'clean' | 'edited' | 'unknown';
    }
  | {
      readonly status: 'absent';
      readonly envId?: string;
      readonly spaceId?: SpaceId;
      readonly reason: TargetAbsentReason;
    };

/** 主进程向工作台输出的权威视图目标投影。 */
export interface WorkspaceView {
  readonly layoutMode: 'single' | 'split';
  /** 当前挂载在可见槽位的目标（single 1 项，split 固定左 person 右 agent）。 */
  readonly visibleSlots: ReadonlyArray<{
    readonly slot: 'primary' | 'secondary';
    readonly spaceId: SpaceId;
    readonly target: ResolvedTarget;
  }>;
  /** 顶部主地址栏与导航按钮绑定的目标槽。 */
  readonly toolbarTarget: ResolvedTarget;
  /** 当前键盘/输入焦点所在槽。 */
  readonly focusedSpace: SpaceId;
  /** Agent 写入与巡检「AI 活跃」默认指向的目标（绝不回退到 Person）。 */
  readonly agentActiveTarget: ResolvedTarget;
  /** 检查器当前绑定的观察目标（单面跟可见空间；双面默认主栏，允许用户在检查器头显式切换 Person / Agent）。 */
  readonly inspectorTarget: ResolvedTarget;
}

/** 快照、缩略图等跨进程异步采集结果的统一信封。 */
export interface CapturedArtifact<TPayload> {
  readonly requestId: string;
  readonly actualKey: PageKey;
  readonly capturedAt: string;
  readonly payload: TPayload;
}

/** 渲染层请求带代际校验快照时的可选参数。 */
export interface SnapshotRequestOptions {
  readonly expectedKey?: Partial<PageKey>;
  readonly requestId?: string;
}

/** 向后兼容既有 `SnapshotResult` 的带目标来源快照返回值。 */
export type VersionedSnapshotResult = SnapshotResult & {
  actualKey?: PageKey;
  capturedAt?: string;
  requestId?: string;
  targetChanged?: boolean;
};

/** 巡检缩略图抓取意图：区分 Agent 任务页与工作台当前页，避免跨空间误取。 */
export type PreviewPurpose = 'agent-task' | 'workspace-current';

/** 按业务意图与目标代际描述的缩略图抓取请求。 */
export interface PreviewRequest {
  readonly envId: string;
  readonly purpose?: PreviewPurpose;
  readonly expectedSpace?: SpaceId;
  readonly expectedKey?: Partial<PageKey>;
  readonly requestId?: string;
}
