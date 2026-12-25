import { hostEnvApi } from '@/lib/host-bridge';
import type { StatusDotTone } from '@/components/ui/status-dot';
import { redactUrl } from '@shared/redact';
import type {
  AgentControlState,
  Environment,
  EnvironmentThumbnailItem,
  SpaceId,
  TabState,
  TargetAbsentReason,
} from '@shared/types';

export type FleetFilter = 'all' | 'attention' | 'agent' | 'running' | 'inactive';

export interface FleetWallViewState {
  filter: FleetFilter;
  query: string;
  inactiveExpanded: boolean;
  scrollTop: number;
  focusedEnvId: string | null;
}

export type BucketKey = 'attention' | 'agent' | 'running' | 'inactive';
export type FrozenOrder = Record<BucketKey, string[]>;

const FLEET_FILTERS: readonly FleetFilter[] = ['all', 'attention', 'agent', 'running', 'inactive'];
export const REFRESH_INTERVAL_MS = 8_000;
const TRAILING_TOKEN_RE = /([-_\s#]+[A-Za-z0-9]{1,8})$/;
const TRAILING_DIGITS_RE = /[-_\s#]*(\d{1,6})$/;
export const DEFAULT_FLEET_WIDTH = 1280;
export const DEFAULT_FLEET_HEIGHT = 690;
export const FLEET_PADDING_X = 32;
export const FLEET_PADDING_TOP = 16;
export const FLEET_PADDING_BOTTOM = 16;
export const FLEET_SECTION_HEADER_HEIGHT = 28;
export const FLEET_SECTION_HEADER_GAP = 8;
export const FLEET_SECTION_GAP = 20;
export const FLEET_PREVIEW_ROW_GAP = 12;
const FLEET_COMPACT_ROW_HEIGHT = 52;
export const FLEET_COMPACT_ROW_GAP = 6;
export const FLEET_OVERSCAN_ROWS = 2;
export const INACTIVE_AUTO_COLLAPSE_THRESHOLD = 6;

export interface EnvironmentFleetWallHandle {
  scrollToEnv: (id: string) => void;
}

export interface FleetVirtualRow {
  key: string;
  tier: BucketKey;
  kind: 'grid' | 'compact';
  top: number;
  absTop: number;
  height: number;
  cols: number;
  envs: Environment[];
}

export interface FleetSectionLayout {
  tier: BucketKey;
  top: number;
  bodyTop: number;
  bodyHeight: number;
  cols: number;
  rows: FleetVirtualRow[];
}

export interface FleetEnvLocation {
  tier: BucketKey;
  row: FleetVirtualRow;
  colIndex: number;
}

export interface CardTargetInfo {
  space: SpaceId;
  tab?: TabState;
  keySig: string;
  absentReason?: TargetAbsentReason;
  title: string;
  url: string;
}

export interface ControlPresentation {
  state: AgentControlState;
  label: string;
  detail?: string;
  callerLabel?: string;
  badgeVariant: 'warning' | 'info' | 'secondary' | 'success';
}

export interface PriorityBuckets {
  attention: Environment[];
  agent: Environment[];
  running: Environment[];
  inactive: Environment[];
}

const BUCKET_KEYS: readonly BucketKey[] = ['attention', 'agent', 'running', 'inactive'];

export function computeFleetGridCols(tier: 'attention' | 'agent' | 'running', containerWidth: number): number {
  if (tier === 'attention') {
    if (containerWidth >= 1280) return 3;
    if (containerWidth >= 768) return 2;
    return 1;
  }
  if (containerWidth >= 1536) return 4;
  if (containerWidth >= 1280) return 3;
  if (containerWidth >= 768) return 2;
  return 1;
}

function computePreviewCardHeight(containerWidth: number, cols: number): number {
  const innerWidth = Math.max(240, containerWidth - FLEET_PADDING_X);
  const colWidth = Math.max(180, (innerWidth - Math.max(0, cols - 1) * FLEET_PREVIEW_ROW_GAP) / Math.max(1, cols));
  return Math.max(280, Math.round((colWidth * 10) / 16) + 128);
}

export function estimateFleetRowHeight(
  tier: 'attention' | 'agent' | 'running',
  envs: readonly Environment[],
  containerWidth: number,
  cols: number,
): number {
  const innerWidth = Math.max(240, containerWidth - FLEET_PADDING_X);
  const colWidth = Math.max(180, (innerWidth - Math.max(0, cols - 1) * FLEET_PREVIEW_ROW_GAP) / Math.max(1, cols));
  const basePreview = computePreviewCardHeight(containerWidth, cols);
  if (tier === 'attention') {
    const hasRunning = envs.some((env) => env.status === 'running');
    const maxReasons = envs.reduce((acc, env) => Math.max(acc, getAttentionReasons(env).length), 1);
    const previewPart = hasRunning ? Math.round((colWidth * 10) / 16) : 40;
    const footerWrapBuffer = colWidth < 380 || containerWidth < 640 ? 64 : 28;
    return Math.max(hasRunning ? basePreview : 188, previewPart + 124 + maxReasons * 24 + footerWrapBuffer);
  }
  const hasControlDetail = envs.some((env) => Boolean(resolveControlPresentation(env).detail));
  const narrowWrapBuffer = colWidth < 360 || containerWidth < 640 ? 44 : 0;
  return basePreview + narrowWrapBuffer + (hasControlDetail ? 20 : 0);
}

export function estimateCompactRowHeight(containerWidth: number): number {
  return containerWidth < 640 ? 92 : FLEET_COMPACT_ROW_HEIGHT;
}

export function hasWindowSurfaceStateApi(): boolean {
  return typeof window !== 'undefined' && typeof hostEnvApi?.windowSurfaceState === 'function';
}

export function isFleetFilter(value: unknown): value is FleetFilter {
  return typeof value === 'string' && FLEET_FILTERS.includes(value as FleetFilter);
}

const graphemeSegmenter: Intl.Segmenter | null =
  typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    : null;

function splitGraphemes(text: string): string[] {
  if (graphemeSegmenter) {
    return Array.from(graphemeSegmenter.segment(text), (item) => item.segment);
  }
  return Array.from(text);
}

/**
 * 首尾保留、中间省略纯函数（按字素簇切分，避免撕裂代理对与 ZWJ 复合 Emoji）。
 * 用于超长同前缀环境名的高辨识度展示。
 */
export function middleEllipsis(name: string, maxHead = 10, maxTail = 6): string {
  const graphemes = splitGraphemes(name);
  if (maxHead < 0 || maxTail < 0) return name;
  if (graphemes.length <= maxHead + maxTail + 1) return name;
  const head = graphemes.slice(0, maxHead).join('');
  const tail = maxTail === 0 ? '' : graphemes.slice(-maxTail).join('');
  return `${head}…${tail}`;
}

/**
 * 将名称拆成 `head + tail` 两段（恒满足 `head + tail === name`）：
 * 窄宽下由 CSS 让 `head` 省略而 `tail` 保持 `shrink-0` 完整可见，实现响应式中间省略且不破坏完整文本语义。
 */
export function splitNameTail(name: string, fallbackTailChars = 6): { head: string; tail: string } {
  const graphemes = splitGraphemes(name);
  if (graphemes.length <= fallbackTailChars + 4) {
    return { head: name, tail: '' };
  }
  const match = TRAILING_TOKEN_RE.exec(name);
  if (match && match[1]) {
    const token = match[1];
    const tokenGraphemes = splitGraphemes(token);
    if (graphemes.length - tokenGraphemes.length >= 4) {
      return {
        head: name.slice(0, name.length - token.length),
        tail: token,
      };
    }
  }
  return {
    head: graphemes.slice(0, graphemes.length - fallbackTailChars).join(''),
    tail: graphemes.slice(graphemes.length - fallbackTailChars).join(''),
  };
}

/** 提取用于在卡头前置展示的短 ID / 尾号徽章，避免 50 个同前缀环境只靠 hover 区分。 */
export function extractEnvShortBadge(env: Environment): string {
  const digitMatch = TRAILING_DIGITS_RE.exec(env.name.trim());
  if (digitMatch && digitMatch[1]) {
    return `#${digitMatch[1]}`;
  }
  if (env.id.length <= 10) return env.id;
  const segments = env.id.split('-').filter(Boolean);
  const last = segments[segments.length - 1] ?? env.id;
  return last.length <= 8 ? last : last.slice(-6);
}

function formatDurationCompact(ms?: number): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return '';
  if (ms < 60_000) return `${Math.max(1, Math.floor(ms / 1000))} 秒`;
  const totalMinutes = Math.floor(ms / 60_000);
  if (totalMinutes < 60) return `${totalMinutes} 分钟`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes > 0 ? `${hours} 小时 ${minutes} 分钟` : `${hours} 小时`;
}

export function getAttentionReasons(env: Environment): string[] {
  const reasons: string[] = [];
  const cs = env.controlSummary;
  if (cs?.state === 'awaiting-approval') {
    reasons.push(cs.callerLabel ? `等待人工批准控制权（${cs.callerLabel}）` : '等待人工批准控制权');
  }
  if (cs?.state === 'inactive-warning') {
    const elapsed = formatDurationCompact(cs.inactiveMs);
    const lastAction = cs.currentOrLastAction ? `上次动作：${cs.currentOrLastAction}` : '尚无新动作记录';
    reasons.push(`长时间无活动${elapsed ? `（${elapsed}）` : ''} · ${lastAction}`);
  }
  if (env.runtime?.failureStage === 'quota') {
    reasons.push(env.runtime.reason ? `容量受阻：${env.runtime.reason}` : '容量受阻：并发运行槽位已满');
  } else if (env.status === 'error' || env.error || env.runtime?.phase === 'failed') {
    reasons.push(env.error || env.runtime?.reason || '运行异常或启动失败，需排查');
  }
  if (env.editDirtiness === 'edited') {
    reasons.push('存在未提交编辑（自动休眠已保护）');
  }
  return reasons;
}

export function needsAttention(env: Environment): boolean {
  return getAttentionReasons(env).length > 0;
}

function attentionSeverity(env: Environment): number {
  const cs = env.controlSummary;
  if (cs?.state === 'awaiting-approval') return 0;
  if (env.runtime?.failureStage === 'quota' || env.status === 'error' || env.error || env.runtime?.phase === 'failed') {
    return 1;
  }
  if (cs?.state === 'inactive-warning') return 2;
  if (env.editDirtiness === 'edited') return 3;
  return 4;
}

export function isAgentOperating(env: Environment): boolean {
  if (env.status !== 'running') return false;
  const state = env.controlSummary?.state;
  if (state === 'human-takeover' || state === 'idle') return false;
  if (
    state === 'awaiting-approval' ||
    state === 'acting' ||
    state === 'locked-standby' ||
    state === 'waiting-next-step' ||
    state === 'inactive-warning'
  ) {
    return true;
  }
  return env.owner === 'agent' || Boolean(env.agentSession?.active);
}

function isControlTierEnv(env: Environment): boolean {
  return isAgentOperating(env) || (env.status === 'running' && env.controlSummary?.state === 'human-takeover');
}

export function hasManagedControlSession(env: Environment): boolean {
  if (env.status !== 'running') return false;
  const state = env.controlSummary?.state;
  return (
    state === 'waiting-next-step' ||
    state === 'inactive-warning' ||
    state === 'acting' ||
    state === 'locked-standby' ||
    state === 'awaiting-approval' ||
    Boolean(env.agentSession?.active)
  );
}

export function isInactive(env: Environment): boolean {
  return env.status === 'dormant' || env.status === 'stopped' || env.status === 'error';
}

function resolveSummaryControlPresentation(cs: NonNullable<Environment['controlSummary']>): ControlPresentation {
  switch (cs.state) {
    case 'awaiting-approval':
      return {
        state: 'awaiting-approval',
        label: '等待人工批准',
        callerLabel: cs.callerLabel,
        detail: cs.currentOrLastAction ? `请求动作：${cs.currentOrLastAction}` : '等待桌面端确认控制权',
        badgeVariant: 'warning',
      };
    case 'inactive-warning': {
      const elapsed = formatDurationCompact(cs.inactiveMs);
      const lastAction = cs.currentOrLastAction ? `上次动作：${cs.currentOrLastAction}` : '尚无新动作记录';
      return {
        state: 'inactive-warning',
        label: '长时间无活动',
        callerLabel: cs.callerLabel,
        detail: `${lastAction}${elapsed ? ` · 已 ${elapsed}` : ''}`,
        badgeVariant: 'warning',
      };
    }
    case 'acting':
      return {
        state: 'acting',
        label: cs.currentOrLastAction ? `操作中 · ${cs.currentOrLastAction}` : '操作中',
        callerLabel: cs.callerLabel,
        detail: cs.callerLabel
          ? `调用方：${cs.callerLabel}${cs.currentOrLastAction ? ` · 当前动作：${cs.currentOrLastAction}` : ''}`
          : undefined,
        badgeVariant: 'info',
      };
    case 'locked-standby':
      return {
        state: 'locked-standby',
        label: '已锁定待命',
        callerLabel: cs.callerLabel,
        detail: cs.callerLabel ? `调用方：${cs.callerLabel} · 持锁无在途命令` : '持锁无在途命令',
        badgeVariant: 'info',
      };
    case 'waiting-next-step':
      return {
        state: 'waiting-next-step',
        label: '等待下一步',
        callerLabel: cs.callerLabel,
        detail: cs.currentOrLastAction
          ? `已释放瞬时锁，保留托管 · 上次：${cs.currentOrLastAction}`
          : '已释放瞬时锁，保留托管',
        badgeVariant: 'secondary',
      };
    case 'human-takeover':
      return {
        state: 'human-takeover',
        label: '人工接管中',
        callerLabel: cs.callerLabel,
        detail:
          cs.canAgentRecover === 'blocked-by-takeover' ? '已由人工接管，Agent 暂停写入' : '人工接管中，可随时交还',
        badgeVariant: 'success',
      };
    case 'idle':
      return { state: 'idle', label: '空闲', badgeVariant: 'secondary' };
  }
}

export function resolveControlPresentation(env: Environment): ControlPresentation {
  if (env.controlSummary) {
    return resolveSummaryControlPresentation(env.controlSummary);
  }
  if (env.status === 'running' && env.agentSession?.active) {
    if (env.agentSession.phase === 'thinking') {
      return {
        state: 'waiting-next-step',
        label: '等待下一步',
        callerLabel: env.agentSession.label,
        detail: env.agentSession.lastAction
          ? `已释放瞬时锁，保留托管 · 上次：${env.agentSession.lastAction}`
          : '已释放瞬时锁，保留托管',
        badgeVariant: 'secondary',
      };
    }
    return {
      state: 'acting',
      label: env.agentSession.lastAction ? `操作中 · ${env.agentSession.lastAction}` : '操作中',
      callerLabel: env.agentSession.label,
      detail: env.agentSession.label ? `调用方：${env.agentSession.label}` : undefined,
      badgeVariant: 'info',
    };
  }
  if (env.status === 'running' && env.owner === 'agent') {
    return {
      state: 'locked-standby',
      label: '已锁定待命',
      callerLabel: env.leaseLabel,
      detail: env.leaseLabel ? `调用方：${env.leaseLabel} · 持锁无在途命令` : undefined,
      badgeVariant: 'info',
    };
  }
  if (env.status === 'running' && env.owner === 'human') {
    return {
      state: 'human-takeover',
      label: '人工接管中',
      badgeVariant: 'success',
    };
  }
  return { state: 'idle', label: '空闲', badgeVariant: 'secondary' };
}

export function partitionByPriority(envs: readonly Environment[]): PriorityBuckets {
  const buckets: PriorityBuckets = {
    attention: [],
    agent: [],
    running: [],
    inactive: [],
  };
  for (const env of envs) {
    if (needsAttention(env)) {
      buckets.attention.push(env);
    } else if (isControlTierEnv(env)) {
      buckets.agent.push(env);
    } else if (env.status === 'running' || env.status === 'starting') {
      buckets.running.push(env);
    } else {
      buckets.inactive.push(env);
    }
  }
  buckets.attention.sort((a, b) => attentionSeverity(a) - attentionSeverity(b) || a.order - b.order);
  return buckets;
}

export function applyFrozenOrder(buckets: PriorityBuckets, frozen: FrozenOrder): PriorityBuckets {
  const envMap = new Map<string, Environment>();
  const placed = new Set<string>();
  for (const key of BUCKET_KEYS) {
    for (const env of buckets[key]) envMap.set(env.id, env);
  }
  const result: PriorityBuckets = { attention: [], agent: [], running: [], inactive: [] };
  for (const key of BUCKET_KEYS) {
    for (const id of frozen[key]) {
      const env = envMap.get(id);
      if (env && !placed.has(id)) {
        result[key].push(env);
        placed.add(id);
      }
    }
  }
  for (const key of BUCKET_KEYS) {
    for (const env of buckets[key]) {
      if (!placed.has(env.id)) {
        result[key].push(env);
        placed.add(env.id);
      }
    }
  }
  return result;
}

export function envStatusTone(env: Environment): StatusDotTone {
  if (env.error || env.status === 'error' || env.runtime?.phase === 'failed') return 'error';
  if (env.controlSummary?.state === 'awaiting-approval' || env.controlSummary?.state === 'inactive-warning') {
    return 'warning';
  }
  if (isAgentOperating(env)) return 'info';
  if (env.status === 'running') return 'success';
  if (env.status === 'dormant' || env.status === 'starting') return 'warning';
  return 'idle';
}

export function spaceDisplayName(space: SpaceId): string {
  return space === 'agent' ? 'Agent 空间' : '我的空间';
}

export function thumbCacheKey(envId: string, space: SpaceId): string {
  return `${envId}:${space}`;
}

export function itemPageKeySig(item: EnvironmentThumbnailItem): string {
  if (item.actualKey) {
    return `${item.actualKey.envId}|${item.actualKey.spaceId}|${item.actualKey.tabId}|${item.actualKey.documentVersion}`;
  }
  if (item.tabId) {
    return `${item.envId}|${item.space}|${item.tabId}|${item.documentVersion ?? 1}`;
  }
  return '';
}

export function absentLabel(reason?: TargetAbsentReason): string {
  if (reason === 'tab-sleeping') return 'Agent 页面休眠中';
  return 'Agent 空间暂无活动页面';
}

function resolveSpaceTabTarget(
  env: Environment,
  space: SpaceId,
  spaceObj?: Environment['spaces'][number],
): CardTargetInfo {
  if (space === 'agent' && env.status !== 'running') {
    return { space: 'agent', keySig: '', absentReason: 'env-stopped', title: '', url: '' };
  }
  if (!spaceObj || spaceObj.tabs.length === 0) {
    return { space, keySig: '', absentReason: 'space-has-no-tab', title: '', url: '' };
  }
  const tab = spaceObj.activeTabId ? spaceObj.tabs.find((item) => item.id === spaceObj.activeTabId) : spaceObj.tabs[0];
  if (!tab) {
    return { space, keySig: '', absentReason: 'target-destroyed', title: '', url: '' };
  }
  if (tab.sleeping) {
    return { space, tab, keySig: '', absentReason: 'tab-sleeping', title: tab.title, url: '' };
  }
  return {
    space,
    tab,
    keySig: `${env.id}|${space}|${tab.id}|${tab.documentVersion ?? 1}`,
    title: tab.title,
    url: tab.url,
  };
}

/**
 * 解析巡检卡片的唯一权威目标（图、文、徽章、进入/接管同源）：
 * - 在「Agent 任务」筛选下强锁定 `agent` Space，绝不回退读取 `person` 或顶层 `env.title/currentUrl`；
 * - 其他视图下绑定 `env.activeSpaceId`，仅在无 `spaces` 结构（停机/休眠/旧夹具）时读顶层标题与 URL。
 */
export function resolveCardTarget(env: Environment, filter: FleetFilter): CardTargetInfo {
  const targetSpace: SpaceId = filter === 'agent' ? 'agent' : (env.activeSpaceId ?? 'person');
  const hasSpaces = Array.isArray(env.spaces) && env.spaces.length > 0;
  const spaceObj = env.spaces?.find((item) => item.id === targetSpace);

  if (targetSpace === 'agent' || hasSpaces) {
    return resolveSpaceTabTarget(env, targetSpace, spaceObj);
  }
  return {
    space: targetSpace,
    keySig: '',
    title: env.title ?? '',
    url: env.currentUrl || env.startUrl || '',
  };
}

export function formatSafeCardDisplay(target: CardTargetInfo): { text: string; title: string } {
  if (target.space === 'agent' && target.absentReason) {
    const msg = absentLabel(target.absentReason);
    return { text: msg, title: msg };
  }
  const safeUrl = target.url ? redactUrl(target.url) : '未打开页面';
  const text = target.title ? `${target.title} · ${safeUrl}` : safeUrl;
  return { text, title: text };
}

export function shouldClearOnFailure(item: EnvironmentThumbnailItem): boolean {
  return Boolean(item.targetAbsentReason) || item.error === 'TARGET_CHANGED';
}

export function countDirtyTabs(env: Environment): number {
  const tabs = env.spaces.length > 0 ? env.spaces.flatMap((space) => space.tabs) : (env.tabs ?? []);
  const dirtyCount = tabs.filter((tab) => tab.editDirtiness === 'edited' || tab.editDirtiness === 'unknown').length;
  return dirtyCount > 0 ? dirtyCount : 1;
}
