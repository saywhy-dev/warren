import {
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEvent,
  type RefObject,
} from 'react';
import { Icon } from '@/components/icons';
import { EnvIdentityAvatar } from '@/components/identity-glyphs';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { Input } from '@/components/ui/input';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { StatusDot, type StatusDotTone } from '@/components/ui/status-dot';
import { formatLocalTime } from '@/lib/format';
import { HONEST_HIBERNATE_SUMMARY, ownerLabel, statusLabel } from '@/lib/labels';
import { cn, isImeEvent } from '@/lib/utils';
import { environmentActions, type PendingDirtyHibernate } from '@/state/environment-store';
import { pluginActions, usePluginState } from '@/state/plugin-store';
import { redactProxyUrl, redactUrl } from '@shared/redact';
import type {
  AgentControlState,
  Environment,
  EnvironmentThumbnailItem,
  PageKey,
  PreviewCaptureMode,
  PreviewRequest,
  SpaceId,
  TabState,
  TargetAbsentReason,
} from '@shared/types';
import { DirtyHibernateDialog } from './dirty-hibernate-dialog';
import { hostEnvApi } from '@/lib/host-bridge';

export type FleetFilter = 'all' | 'attention' | 'agent' | 'running' | 'inactive';

export interface FleetWallViewState {
  filter: FleetFilter;
  query: string;
  inactiveExpanded: boolean;
  scrollTop: number;
  focusedEnvId: string | null;
}

type BucketKey = 'attention' | 'agent' | 'running' | 'inactive';
type FrozenOrder = Record<BucketKey, string[]>;

const FLEET_FILTERS: readonly FleetFilter[] = ['all', 'attention', 'agent', 'running', 'inactive'];
const REFRESH_INTERVAL_MS = 8_000;
const TRAILING_TOKEN_RE = /([-_\s#]+[A-Za-z0-9]{1,8})$/;
const TRAILING_DIGITS_RE = /[-_\s#]*(\d{1,6})$/;
const DEFAULT_FLEET_WIDTH = 1280;
const DEFAULT_FLEET_HEIGHT = 690;
const FLEET_PADDING_X = 32;
const FLEET_PADDING_TOP = 16;
const FLEET_PADDING_BOTTOM = 16;
const FLEET_SECTION_HEADER_HEIGHT = 28;
const FLEET_SECTION_HEADER_GAP = 8;
const FLEET_SECTION_GAP = 20;
const FLEET_PREVIEW_ROW_GAP = 12;
const FLEET_COMPACT_ROW_HEIGHT = 52;
const FLEET_COMPACT_ROW_GAP = 6;
const FLEET_OVERSCAN_ROWS = 2;
const INACTIVE_AUTO_COLLAPSE_THRESHOLD = 6;

export interface EnvironmentFleetWallHandle {
  scrollToEnv: (id: string) => void;
}

function computeFleetGridCols(tier: 'attention' | 'agent' | 'running', containerWidth: number): number {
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

function estimateFleetRowHeight(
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

function estimateCompactRowHeight(containerWidth: number): number {
  return containerWidth < 640 ? 92 : FLEET_COMPACT_ROW_HEIGHT;
}

function hasWindowSurfaceStateApi(): boolean {
  return typeof window !== 'undefined' && typeof hostEnvApi?.windowSurfaceState === 'function';
}

interface FleetVirtualRow {
  key: string;
  tier: BucketKey;
  kind: 'grid' | 'compact';
  top: number;
  absTop: number;
  height: number;
  cols: number;
  envs: Environment[];
}

interface FleetSectionLayout {
  tier: BucketKey;
  top: number;
  bodyTop: number;
  bodyHeight: number;
  cols: number;
  rows: FleetVirtualRow[];
}

interface FleetEnvLocation {
  tier: BucketKey;
  row: FleetVirtualRow;
  colIndex: number;
}

interface Props {
  environments: Environment[];
  selected?: string;
  pinnedEnvIds?: readonly string[];
  onTogglePin?: (id: string, pinned: boolean, name?: string) => void | Promise<boolean | void>;
  onOpenEnvironment: (id: string) => void;
  onStart: (id: string) => void;
  onHibernate: (id: string, options?: { discardUnsaved?: boolean; confirmToken?: string }) => void;
  /** 由上层统一调用主进程预检获取 `confirmToken` 并托管脏页确认弹窗（避免双弹窗与令牌丢失）。 */
  delegateDirtyConfirm?: boolean;
  onTakeover: (id: string, options?: { expectedKey?: Partial<PageKey> }) => void;
  /** `attention` 卡片「查看并接管」动作：若提供，则在接管成功后切回舞台目标环境。 */
  onViewAndTakeover?: (id: string, options?: { expectedKey?: Partial<PageKey> }) => void;
  onRelease: (id: string) => void;
  onApproveControl?: (id: string) => void;
  onRejectControl?: (id: string) => void;
  /** 仅结束 Agent 托管会话（不强跳 Person 页面）；省略时走 `environmentActions.finishAgentSession`。 */
  onEndSession?: (id: string) => void;
  initialViewState?: Partial<FleetWallViewState>;
  onViewStateChange?: (next: FleetWallViewState) => void;
  controlRef?: RefObject<EnvironmentFleetWallHandle | null>;
  onClose: () => void;
}

interface CardTargetInfo {
  space: SpaceId;
  tab?: TabState;
  keySig: string;
  absentReason?: TargetAbsentReason;
  title: string;
  url: string;
}

interface ControlPresentation {
  state: AgentControlState;
  label: string;
  detail?: string;
  callerLabel?: string;
  badgeVariant: 'warning' | 'info' | 'secondary' | 'success';
}

interface PriorityBuckets {
  attention: Environment[];
  agent: Environment[];
  running: Environment[];
  inactive: Environment[];
}

function isFleetFilter(value: unknown): value is FleetFilter {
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
function splitNameTail(name: string, fallbackTailChars = 6): { head: string; tail: string } {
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
function extractEnvShortBadge(env: Environment): string {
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

function getAttentionReasons(env: Environment): string[] {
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

function needsAttention(env: Environment): boolean {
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

function isAgentOperating(env: Environment): boolean {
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

function hasManagedControlSession(env: Environment): boolean {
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

function isInactive(env: Environment): boolean {
  return env.status === 'dormant' || env.status === 'stopped' || env.status === 'error';
}

function resolveControlPresentation(env: Environment): ControlPresentation {
  const cs = env.controlSummary;
  if (cs) {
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

function partitionByPriority(envs: readonly Environment[]): PriorityBuckets {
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

function envStatusTone(env: Environment): StatusDotTone {
  if (env.error || env.status === 'error' || env.runtime?.phase === 'failed') return 'error';
  if (env.controlSummary?.state === 'awaiting-approval' || env.controlSummary?.state === 'inactive-warning') {
    return 'warning';
  }
  if (isAgentOperating(env)) return 'info';
  if (env.status === 'running') return 'success';
  if (env.status === 'dormant' || env.status === 'starting') return 'warning';
  return 'idle';
}

function spaceDisplayName(space: SpaceId): string {
  return space === 'agent' ? 'Agent 空间' : '我的空间';
}

function thumbCacheKey(envId: string, space: SpaceId): string {
  return `${envId}:${space}`;
}

function itemPageKeySig(item: EnvironmentThumbnailItem): string {
  if (item.actualKey) {
    return `${item.actualKey.envId}|${item.actualKey.spaceId}|${item.actualKey.tabId}|${item.actualKey.documentVersion}`;
  }
  if (item.tabId) {
    return `${item.envId}|${item.space}|${item.tabId}|${item.documentVersion ?? 1}`;
  }
  return '';
}

function absentLabel(reason?: TargetAbsentReason): string {
  if (reason === 'tab-sleeping') return 'Agent 页面休眠中';
  return 'Agent 空间暂无活动页面';
}

/**
 * 解析巡检卡片的唯一权威目标（图、文、徽章、进入/接管同源）：
 * - 在「Agent 任务」筛选下强锁定 `agent` Space，绝不回退读取 `person` 或顶层 `env.title/currentUrl`；
 * - 其他视图下绑定 `env.activeSpaceId`，仅在无 `spaces` 结构（停机/休眠/旧夹具）时读顶层标题与 URL。
 */
function resolveCardTarget(env: Environment, filter: FleetFilter): CardTargetInfo {
  const targetSpace: SpaceId = filter === 'agent' ? 'agent' : (env.activeSpaceId ?? 'person');
  const hasSpaces = Array.isArray(env.spaces) && env.spaces.length > 0;
  const spaceObj = env.spaces?.find((item) => item.id === targetSpace);

  if (targetSpace === 'agent') {
    if (env.status !== 'running') {
      return { space: 'agent', keySig: '', absentReason: 'env-stopped', title: '', url: '' };
    }
    if (!spaceObj || spaceObj.tabs.length === 0) {
      return { space: 'agent', keySig: '', absentReason: 'space-has-no-tab', title: '', url: '' };
    }
    const tab = spaceObj.activeTabId
      ? spaceObj.tabs.find((item) => item.id === spaceObj.activeTabId)
      : spaceObj.tabs[0];
    if (!tab) {
      return { space: 'agent', keySig: '', absentReason: 'target-destroyed', title: '', url: '' };
    }
    if (tab.sleeping) {
      return { space: 'agent', tab, keySig: '', absentReason: 'tab-sleeping', title: tab.title, url: '' };
    }
    return {
      space: 'agent',
      tab,
      keySig: `${env.id}|agent|${tab.id}|${tab.documentVersion ?? 1}`,
      title: tab.title,
      url: tab.url,
    };
  }

  if (hasSpaces) {
    const tab = spaceObj?.activeTabId
      ? spaceObj.tabs.find((item) => item.id === spaceObj.activeTabId)
      : spaceObj?.tabs[0];
    if (!tab) {
      return { space: 'person', keySig: '', absentReason: 'space-has-no-tab', title: '', url: '' };
    }
    if (tab.sleeping) {
      return { space: 'person', tab, keySig: '', absentReason: 'tab-sleeping', title: tab.title, url: '' };
    }
    return {
      space: 'person',
      tab,
      keySig: `${env.id}|person|${tab.id}|${tab.documentVersion ?? 1}`,
      title: tab.title,
      url: tab.url,
    };
  }

  return {
    space: targetSpace,
    keySig: '',
    title: env.title ?? '',
    url: env.currentUrl || env.startUrl || '',
  };
}

function formatSafeCardDisplay(target: CardTargetInfo): { text: string; title: string } {
  if (target.space === 'agent' && target.absentReason) {
    const msg = absentLabel(target.absentReason);
    return { text: msg, title: msg };
  }
  const safeUrl = target.url ? redactUrl(target.url) : '未打开页面';
  const text = target.title ? `${target.title} · ${safeUrl}` : safeUrl;
  return { text, title: text };
}

function shouldClearOnFailure(item: EnvironmentThumbnailItem): boolean {
  return Boolean(item.targetAbsentReason) || item.error === 'TARGET_CHANGED';
}

function countDirtyTabs(env: Environment): number {
  const tabs = env.spaces.length > 0 ? env.spaces.flatMap((space) => space.tabs) : (env.tabs ?? []);
  const dirtyCount = tabs.filter((tab) => tab.editDirtiness === 'edited' || tab.editDirtiness === 'unknown').length;
  return dirtyCount > 0 ? dirtyCount : 1;
}

function MiddleEllipsisName({ name, onClick, className }: { name: string; onClick: () => void; className?: string }) {
  const { head, tail } = splitNameTail(name);
  return (
    <button
      type="button"
      data-slot="fleet-card-name"
      title={name}
      data-middle-ellipsis={middleEllipsis(name)}
      onClick={onClick}
      className={cn(
        'flex min-w-0 flex-1 cursor-pointer items-baseline truncate text-left text-[13px] font-medium text-foreground outline-none hover:underline focus-visible:[box-shadow:0_0_0_1px_var(--border-focus)]',
        className,
      )}
    >
      <span className="min-w-0 truncate">{head}</span>
      {tail && <span className="shrink-0 whitespace-pre">{tail}</span>}
    </button>
  );
}

/**
 * 实时巡检墙（⌘E）：
 * - 按四级任务紧急度分层：需人工处理 → Agent 任务与控制态 → 运行中空闲 → 已休眠与已停止紧凑列表行；
 * - 使用产品库 `RadioGroup` 承载互斥筛选与唯一汇总统计，支持方向键循环漫游、温和 `aria-live` 播报与焦点守护；
 * - 「Agent 任务」视图强绑定 `purpose: 'agent-task'` 与 `expectedSpace: 'agent'`，图/文/进入/接管四同源，绝不拿 Person 页顶替。
 */
function applyFrozenOrder(buckets: PriorityBuckets, frozen: FrozenOrder): PriorityBuckets {
  const envMap = new Map<string, Environment>();
  const placed = new Set<string>();
  for (const key of ['attention', 'agent', 'running', 'inactive'] as const) {
    for (const env of buckets[key]) envMap.set(env.id, env);
  }
  const result: PriorityBuckets = { attention: [], agent: [], running: [], inactive: [] };
  for (const key of ['attention', 'agent', 'running', 'inactive'] as const) {
    for (const id of frozen[key]) {
      const env = envMap.get(id);
      if (env && !placed.has(id)) {
        result[key].push(env);
        placed.add(id);
      }
    }
  }
  for (const key of ['attention', 'agent', 'running', 'inactive'] as const) {
    for (const env of buckets[key]) {
      if (!placed.has(env.id)) {
        result[key].push(env);
        placed.add(env.id);
      }
    }
  }
  return result;
}

export function EnvironmentFleetWall({
  environments,
  selected,
  pinnedEnvIds,
  onTogglePin,
  onOpenEnvironment,
  onStart,
  onHibernate,
  delegateDirtyConfirm = false,
  onTakeover,
  onViewAndTakeover,
  onRelease,
  onApproveControl,
  onRejectControl,
  onEndSession,
  initialViewState,
  onViewStateChange,
  controlRef,
  onClose,
}: Props) {
  const { settings } = usePluginState();
  const filterIdPrefix = useId();
  const [filter, setFilterState] = useState<FleetFilter>(() =>
    isFleetFilter(initialViewState?.filter) ? initialViewState.filter : 'all',
  );
  const [query, setQueryState] = useState<string>(() => initialViewState?.query ?? '');
  const [inactiveExpandedPref, setInactiveExpandedPref] = useState<boolean | null>(() =>
    initialViewState?.inactiveExpanded === undefined ? null : initialViewState.inactiveExpanded,
  );
  const [scrollTop, setScrollTop] = useState<number>(() => initialViewState?.scrollTop ?? 0);
  const [viewportSize, setViewportSize] = useState<{ width: number; height: number }>({
    width: DEFAULT_FLEET_WIDTH,
    height: DEFAULT_FLEET_HEIGHT,
  });
  const [surfaceVisible, setSurfaceVisible] = useState<boolean>(() => !hasWindowSurfaceStateApi());
  const [docHidden, setDocHidden] = useState<boolean>(() =>
    typeof document !== 'undefined' ? document.hidden : false,
  );
  const [ioHiddenIds, setIoHiddenIds] = useState<ReadonlySet<string>>(() => new Set());
  const [measuredRowHeights, setMeasuredRowHeights] = useState<Record<string, number>>({});
  const [anchorEnvIdState, setAnchorEnvIdState] = useState<string | null>(initialViewState?.focusedEnvId ?? null);
  const [pendingFocusVersion, setPendingFocusVersion] = useState(0);
  const [frozenOrder, setFrozenOrder] = useState<FrozenOrder | null>(null);
  const [thumbnails, setThumbnails] = useState<Record<string, EnvironmentThumbnailItem>>({});
  const [refreshing, setRefreshing] = useState(false);
  const [dirtyTarget, setDirtyTarget] = useState<PendingDirtyHibernate | null>(null);
  const [dirtyBusy, setDirtyBusy] = useState(false);

  const rootRef = useRef<HTMLElement>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const mountedRef = useRef(true);
  const surfaceVisibleRef = useRef(!hasWindowSurfaceStateApi());
  const surfaceInitializedRef = useRef(!hasWindowSurfaceStateApi());
  const pendingRestoreCatchupRef = useRef(false);
  const inFlightRef = useRef(false);
  const requestSeqRef = useRef(0);
  const focusedEnvIdRef = useRef<string | null>(initialViewState?.focusedEnvId ?? null);
  const hoveredEnvIdRef = useRef<string | null>(null);
  const focusedCardEnvIdRef = useRef<string | null>(null);
  const pendingFocusEnvIdRef = useRef<string | null>(null);
  const pendingScrollTargetRef = useRef<{ envId: string; focusAfter: boolean } | null>(null);
  const pendingRefreshRef = useRef<{
    payload: ReadonlyArray<string | PreviewRequest>;
    manual: boolean;
    mode?: PreviewCaptureMode;
  } | null>(null);
  const frozenOrderRef = useRef<FrozenOrder | null>(null);
  const currentBucketsRef = useRef<PriorityBuckets>({ attention: [], agent: [], running: [], inactive: [] });
  const prevVisibleIdsRef = useRef<string[]>([]);
  const dirtyTriggerRef = useRef<HTMLElement | null>(null);
  const onViewStateChangeRef = useRef(onViewStateChange);
  useEffect(() => {
    onViewStateChangeRef.current = onViewStateChange;
  }, [onViewStateChange]);
  const viewStateRef = useRef<FleetWallViewState>({
    filter: isFleetFilter(initialViewState?.filter) ? initialViewState.filter : 'all',
    query: initialViewState?.query ?? '',
    inactiveExpanded: initialViewState?.inactiveExpanded ?? false,
    scrollTop: initialViewState?.scrollTop ?? 0,
    focusedEnvId: initialViewState?.focusedEnvId ?? null,
  });
  const emitViewState = useCallback((patch: Partial<FleetWallViewState>) => {
    const next: FleetWallViewState = { ...viewStateRef.current, ...patch };
    viewStateRef.current = next;
    onViewStateChangeRef.current?.(next);
  }, []);
  const syncAnchorEnvId = useCallback(() => {
    const next = hoveredEnvIdRef.current ?? focusedCardEnvIdRef.current ?? focusedEnvIdRef.current;
    setAnchorEnvIdState((prev) => (prev === next ? prev : next));
  }, []);
  const clearOrderLock = useCallback(() => {
    if (frozenOrderRef.current !== null) {
      frozenOrderRef.current = null;
      setFrozenOrder(null);
    }
  }, []);
  const lockOrderIfNeeded = useCallback(() => {
    if (frozenOrderRef.current !== null) return;
    const snap = currentBucketsRef.current;
    const next: FrozenOrder = {
      attention: snap.attention.map((env) => env.id),
      agent: snap.agent.map((env) => env.id),
      running: snap.running.map((env) => env.id),
      inactive: snap.inactive.map((env) => env.id),
    };
    frozenOrderRef.current = next;
    setFrozenOrder(next);
  }, []);
  const unlockOrderIfIdle = useCallback(() => {
    if (hoveredEnvIdRef.current === null && focusedCardEnvIdRef.current === null) {
      clearOrderLock();
    }
  }, [clearOrderLock]);
  const setFilter = useCallback(
    (next: FleetFilter) => {
      clearOrderLock();
      setFilterState(next);
      setScrollTop(0);
      if (scrollContainerRef.current) scrollContainerRef.current.scrollTop = 0;
      emitViewState({ filter: next, scrollTop: 0 });
    },
    [clearOrderLock, emitViewState],
  );
  const setQuery = useCallback(
    (next: string) => {
      clearOrderLock();
      setQueryState(next);
      setScrollTop(0);
      if (scrollContainerRef.current) scrollContainerRef.current.scrollTop = 0;
      emitViewState({ query: next, scrollTop: 0 });
    },
    [clearOrderLock, emitViewState],
  );
  const handleToggleInactive = useCallback(
    (currentExpanded: boolean) => {
      const next = !currentExpanded;
      setInactiveExpandedPref(next);
      emitViewState({ inactiveExpanded: next });
    },
    [emitViewState],
  );
  const handleCardPointerEnter = useCallback(
    (envId: string) => {
      hoveredEnvIdRef.current = envId;
      syncAnchorEnvId();
      lockOrderIfNeeded();
    },
    [lockOrderIfNeeded, syncAnchorEnvId],
  );
  const handleCardPointerLeave = useCallback(
    (envId: string) => {
      if (hoveredEnvIdRef.current === envId) {
        hoveredEnvIdRef.current = null;
        syncAnchorEnvId();
        unlockOrderIfIdle();
      }
    },
    [unlockOrderIfIdle, syncAnchorEnvId],
  );
  const handleCardFocusCapture = useCallback(
    (envId: string) => {
      focusedEnvIdRef.current = envId;
      focusedCardEnvIdRef.current = envId;
      syncAnchorEnvId();
      emitViewState({ focusedEnvId: envId });
      lockOrderIfNeeded();
    },
    [emitViewState, lockOrderIfNeeded, syncAnchorEnvId],
  );
  const handleCardBlurCapture = useCallback(
    (envId: string, event: FocusEvent<HTMLElement>) => {
      if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
      if (focusedCardEnvIdRef.current === envId) {
        focusedCardEnvIdRef.current = null;
        syncAnchorEnvId();
        unlockOrderIfIdle();
      }
    },
    [unlockOrderIfIdle, syncAnchorEnvId],
  );
  const handleApproveControl = useCallback(
    (envId: string) => {
      if (onApproveControl) {
        onApproveControl(envId);
        return;
      }
      void environmentActions.approveAgentControl(envId);
    },
    [onApproveControl],
  );
  const handleRejectControl = useCallback(
    (envId: string) => {
      if (onRejectControl) {
        onRejectControl(envId);
        return;
      }
      void environmentActions.rejectAgentControl(envId);
    },
    [onRejectControl],
  );

  const effectivePinnedSet = useMemo(
    () => new Set(pinnedEnvIds ?? settings.pinnedEnvIds ?? []),
    [pinnedEnvIds, settings.pinnedEnvIds],
  );

  const handleTogglePin = useCallback(
    (env: Environment, currentlyPinned: boolean) => {
      if (onTogglePin) {
        void onTogglePin(env.id, !currentlyPinned, env.name);
        return;
      }
      void pluginActions.setEnvPinned(env.id, !currentlyPinned, env.name);
    },
    [onTogglePin],
  );

  const handleEndSession = useCallback(
    (envId: string) => {
      if (onEndSession) {
        onEndSession(envId);
        return;
      }
      void environmentActions.finishAgentSession(envId);
    },
    [onEndSession],
  );

  const handleHibernateClick = useCallback(
    (env: Environment, triggerEl?: HTMLElement | null) => {
      dirtyTriggerRef.current = triggerEl ?? null;
      if (!delegateDirtyConfirm && (env.editDirtiness === 'edited' || env.editDirtiness === 'unknown')) {
        setDirtyTarget({
          envId: env.id,
          envName: env.name,
          dirtyTabCount: countDirtyTabs(env),
          dirtiness: env.editDirtiness,
        });
        return;
      }
      onHibernate(env.id);
    },
    [delegateDirtyConfirm, onHibernate],
  );

  const runningEnvs = useMemo(() => environments.filter((env) => env.status === 'running'), [environments]);
  const attentionCount = useMemo(() => environments.filter(needsAttention).length, [environments]);
  const agentActiveCount = useMemo(() => environments.filter(isAgentOperating).length, [environments]);
  const inactiveCount = useMemo(() => environments.filter(isInactive).length, [environments]);

  // 订阅主进程原生窗口表面可见性（F15 五重门控之一）：首轮确认前不抢跑抓图 IPC，恢复可见时触发单轮补抓
  useEffect(() => {
    let active = true;
    let receivedPush = false;
    const applySurface = (nextSurfaceVisible: boolean) => {
      if (!active) return;
      const wasInitialized = surfaceInitializedRef.current;
      const wasVisible = surfaceVisibleRef.current;
      surfaceInitializedRef.current = true;
      surfaceVisibleRef.current = nextSurfaceVisible;
      setSurfaceVisible(nextSurfaceVisible);
      if (!nextSurfaceVisible) {
        pendingRefreshRef.current = null;
        pendingRestoreCatchupRef.current = false;
      } else if (wasInitialized && !wasVisible) {
        pendingRestoreCatchupRef.current = true;
      }
    };

    const unsub =
      typeof window !== 'undefined' && typeof hostEnvApi?.onWindowSurfaceState === 'function'
        ? hostEnvApi.onWindowSurfaceState((nextState) => {
            receivedPush = true;
            applySurface(Boolean(nextState.surfaceVisible));
          })
        : undefined;
    if (hasWindowSurfaceStateApi()) {
      void hostEnvApi
        .windowSurfaceState()
        .then((nextState) => {
          if (receivedPush) return;
          if (nextState) applySurface(Boolean(nextState.surfaceVisible));
        })
        .catch(() => {});
    }
    const onVisibility = () => {
      const hidden = document.hidden;
      setDocHidden(hidden);
      if (hidden) {
        pendingRefreshRef.current = null;
      } else {
        pendingRestoreCatchupRef.current = true;
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      active = false;
      unsub?.();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);

  // 监听滚动容器尺寸（同时监听 ResizeObserver 与 window resize，覆盖 100% / 200% 缩放与分栏拖拽）
  useEffect(() => {
    const scroller = scrollContainerRef.current;
    if (!scroller) return;
    const syncSize = () => {
      const w = scroller.clientWidth > 0 ? scroller.clientWidth : DEFAULT_FLEET_WIDTH;
      const h = scroller.clientHeight > 0 ? scroller.clientHeight : DEFAULT_FLEET_HEIGHT;
      setViewportSize((prev) => (prev.width === w && prev.height === h ? prev : { width: w, height: h }));
    };
    syncSize();
    window.addEventListener('resize', syncSize);
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(syncSize) : null;
    observer?.observe(scroller);
    return () => {
      window.removeEventListener('resize', syncSize);
      observer?.disconnect();
    };
  }, [environments.length]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return environments.filter((env) => {
      if (filter === 'attention' && !needsAttention(env)) return false;
      if (filter === 'running' && env.status !== 'running') return false;
      if (filter === 'agent' && !isAgentOperating(env)) return false;
      if (filter === 'inactive' && !isInactive(env)) return false;
      if (!q) return true;
      const target = resolveCardTarget(env, filter);
      const safeProxy = redactProxyUrl(env.proxy);
      const safeUrl = target.url ? redactUrl(target.url) : '';
      return [env.id, env.name, safeProxy, target.title, safeUrl]
        .filter(Boolean)
        .some((field) => String(field).toLowerCase().includes(q));
    });
  }, [environments, filter, query]);

  const rawBuckets = useMemo(() => partitionByPriority(filtered), [filtered]);
  const buckets = useMemo(
    () => (frozenOrder ? applyFrozenOrder(rawBuckets, frozenOrder) : rawBuckets),
    [rawBuckets, frozenOrder],
  );
  useEffect(() => {
    currentBucketsRef.current = buckets;
  }, [buckets]);

  const activeTierCount = buckets.attention.length + buckets.agent.length + buckets.running.length;
  const hasSearchInInactive = Boolean(query.trim()) && buckets.inactive.length > 0;
  const defaultInactiveExpanded = !(activeTierCount > 0 && buckets.inactive.length > INACTIVE_AUTO_COLLAPSE_THRESHOLD);
  const showInactiveRows =
    filter === 'inactive' || hasSearchInInactive || (inactiveExpandedPref ?? defaultInactiveExpanded);

  const visibleEnvIds = useMemo(
    () => [
      ...buckets.attention.map((e) => e.id),
      ...buckets.agent.map((e) => e.id),
      ...buckets.running.map((e) => e.id),
      ...(showInactiveRows ? buckets.inactive.map((e) => e.id) : []),
    ],
    [buckets, showInactiveRows],
  );

  // 行级网格虚拟布局：严格按当前容器宽度与视口高度计算偏移、真实可见集（不含 overscan）与挂载窗口
  const virtualLayout = useMemo(() => {
    const width = viewportSize.width > 0 ? viewportSize.width : DEFAULT_FLEET_WIDTH;
    const height = viewportSize.height > 0 ? viewportSize.height : DEFAULT_FLEET_HEIGHT;
    const sections: FleetSectionLayout[] = [];
    const allRows: FleetVirtualRow[] = [];
    const envLocationById = new Map<string, FleetEnvLocation>();
    let cursorTop = FLEET_PADDING_TOP;

    const pushPreviewSection = (tier: 'attention' | 'agent' | 'running', list: Environment[]) => {
      if (list.length === 0) return;
      if (sections.length > 0) cursorTop += FLEET_SECTION_GAP;
      const sectionTop = cursorTop;
      const bodyTop = sectionTop + FLEET_SECTION_HEADER_HEIGHT + FLEET_SECTION_HEADER_GAP;
      const cols = computeFleetGridCols(tier, width);
      const rows: FleetVirtualRow[] = [];
      let relTop = 0;

      for (let i = 0; i < list.length; i += cols) {
        const chunk = list.slice(i, i + cols);
        const rowKey = `${tier}:row:${i}`;
        const estimatedHeight = estimateFleetRowHeight(tier, chunk, width, cols);
        const measured = measuredRowHeights[rowKey];
        const rowHeight = measured && measured > 0 ? Math.max(measured, estimatedHeight) : estimatedHeight;
        const row: FleetVirtualRow = {
          key: rowKey,
          tier,
          kind: 'grid',
          top: relTop,
          absTop: bodyTop + relTop,
          height: rowHeight,
          cols,
          envs: chunk,
        };
        rows.push(row);
        allRows.push(row);
        for (let c = 0; c < chunk.length; c += 1) {
          envLocationById.set(chunk[c]!.id, { tier, row, colIndex: c });
        }
        relTop += rowHeight;
        if (i + cols < list.length) relTop += FLEET_PREVIEW_ROW_GAP;
      }

      sections.push({ tier, top: sectionTop, bodyTop, bodyHeight: relTop, cols, rows });
      cursorTop = bodyTop + relTop;
    };

    pushPreviewSection('attention', buckets.attention);
    pushPreviewSection('agent', buckets.agent);
    pushPreviewSection('running', buckets.running);

    if (buckets.inactive.length > 0) {
      if (sections.length > 0) cursorTop += FLEET_SECTION_GAP;
      const sectionTop = cursorTop;
      const bodyTop = sectionTop + FLEET_SECTION_HEADER_HEIGHT + (showInactiveRows ? FLEET_SECTION_HEADER_GAP : 0);
      const rows: FleetVirtualRow[] = [];
      let relTop = 0;

      if (showInactiveRows) {
        const compactEstimate = estimateCompactRowHeight(width);
        for (let i = 0; i < buckets.inactive.length; i += 1) {
          const env = buckets.inactive[i]!;
          const rowKey = `inactive:row:${env.id}`;
          const measured = measuredRowHeights[rowKey];
          const rowHeight = measured && measured > 0 ? Math.max(measured, compactEstimate) : compactEstimate;
          const row: FleetVirtualRow = {
            key: rowKey,
            tier: 'inactive',
            kind: 'compact',
            top: relTop,
            absTop: bodyTop + relTop,
            height: rowHeight,
            cols: 1,
            envs: [env],
          };
          rows.push(row);
          allRows.push(row);
          envLocationById.set(env.id, { tier: 'inactive', row, colIndex: 0 });
          relTop += rowHeight;
          if (i + 1 < buckets.inactive.length) relTop += FLEET_COMPACT_ROW_GAP;
        }
      }

      sections.push({ tier: 'inactive', top: sectionTop, bodyTop, bodyHeight: relTop, cols: 1, rows });
      cursorTop = bodyTop + relTop;
    }

    const totalHeight = cursorTop + FLEET_PADDING_BOTTOM;
    const maxScrollTop = Math.max(0, totalHeight - height);
    const clampedScrollTop = Math.min(scrollTop, maxScrollTop);
    const viewBottom = clampedScrollTop + height;

    // 真实可见行（不含上下 overscan，用于 F15 抓图门控）
    const nonOverscanVisibleIds = new Set<string>();
    const mountedRowsBySection = new Map<BucketKey, FleetVirtualRow[]>();
    const mountedEnvIds = new Set<string>();

    let firstVis = allRows.length;
    let lastVis = -1;
    for (let i = 0; i < allRows.length; i += 1) {
      const row = allRows[i]!;
      const intersects = row.absTop + row.height > clampedScrollTop && row.absTop < viewBottom;
      if (intersects) {
        if (i < firstVis) firstVis = i;
        lastVis = i;
        for (const env of row.envs) nonOverscanVisibleIds.add(env.id);
      }
    }

    if (firstVis <= lastVis) {
      const startIdx = Math.max(0, firstVis - FLEET_OVERSCAN_ROWS);
      const endIdx = Math.min(allRows.length - 1, lastVis + FLEET_OVERSCAN_ROWS);
      for (let i = startIdx; i <= endIdx; i += 1) {
        const row = allRows[i]!;
        let bucketRows = mountedRowsBySection.get(row.tier);
        if (!bucketRows) {
          bucketRows = [];
          mountedRowsBySection.set(row.tier, bucketRows);
        }
        bucketRows.push(row);
        for (const env of row.envs) mountedEnvIds.add(env.id);
      }
    }

    // 若焦点/悬停锚点卡片位于虚拟窗口外，仅单独多挂载该 1 张卡片（<= 1）
    let anchorCard: { env: Environment; location: FleetEnvLocation } | null = null;
    if (anchorEnvIdState && !mountedEnvIds.has(anchorEnvIdState)) {
      const loc = envLocationById.get(anchorEnvIdState);
      if (loc) {
        const env = loc.row.envs[loc.colIndex];
        if (env) {
          anchorCard = { env, location: loc };
          mountedEnvIds.add(env.id);
        }
      }
    }

    const defaultCols = computeFleetGridCols('running', width);
    return {
      sections,
      mountedRowsBySection,
      nonOverscanVisibleIds,
      mountedEnvIds,
      envLocationById,
      anchorCard,
      defaultCols,
      clampedScrollTop,
      viewportHeight: height,
      viewportWidth: width,
    };
  }, [buckets, showInactiveRows, viewportSize, scrollTop, anchorEnvIdState, measuredRowHeights]);

  const mountedCardKeysSig = useMemo(
    () => Array.from(virtualLayout.mountedEnvIds).sort().join(','),
    [virtualLayout.mountedEnvIds],
  );

  // 动态回填虚拟行真实渲染高度（防 attention 多原因 / 窄宽按钮折行裁切）
  useEffect(() => {
    if (typeof ResizeObserver === 'undefined') return;
    const scroller = scrollContainerRef.current;
    if (!scroller) return;
    const rowEls = [...scroller.querySelectorAll<HTMLElement>('[data-slot="fleet-virtual-row"][data-virtual-row-key]')];
    if (rowEls.length === 0) return;
    const measureRows = (targets: readonly Element[]) => {
      const updates: Array<[string, number]> = [];
      for (const target of targets) {
        const el = target as HTMLElement;
        const rowKey = el.dataset.virtualRowKey;
        if (!rowKey) continue;
        const measured = Math.ceil(el.offsetHeight || el.getBoundingClientRect().height);
        if (measured > 0) updates.push([rowKey, measured]);
      }
      if (updates.length === 0) return;
      setMeasuredRowHeights((prev) => {
        let changed = false;
        let next: Record<string, number> | null = null;
        for (const [key, height] of updates) {
          const existing = prev[key];
          if (existing === undefined || Math.abs(existing - height) >= 2) {
            if (!next) next = { ...prev };
            next[key] = height;
            changed = true;
          }
        }
        return changed && next ? next : prev;
      });
    };
    const observer = new ResizeObserver((entries) => {
      measureRows(entries.map((entry) => entry.target));
    });
    for (const el of rowEls) observer.observe(el);
    return () => observer.disconnect();
  }, [mountedCardKeysSig, viewportSize.width]);

  // 通过 IntersectionObserver 实时修正卡片几何可见性（overscan 行仍会被 nonOverscanVisibleIds 严格排除）
  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined') return;
    const scroller = scrollContainerRef.current;
    if (!scroller) return;
    const cardEls = [...scroller.querySelectorAll<HTMLElement>('[data-slot="fleet-card"][data-env-id]')];
    if (cardEls.length === 0) return;

    const observer = new IntersectionObserver(
      (entries) => {
        setIoHiddenIds((prev) => {
          let next: Set<string> | null = null;
          for (const entry of entries) {
            const envId = (entry.target as HTMLElement).dataset.envId;
            if (!envId) continue;
            const currentlyHidden = next ? next.has(envId) : prev.has(envId);
            const shouldHide = !entry.isIntersecting;
            if (shouldHide !== currentlyHidden) {
              if (!next) next = new Set(prev);
              if (shouldHide) next.add(envId);
              else next.delete(envId);
            }
          }
          return next ?? prev;
        });
      },
      { root: scroller, threshold: 0 },
    );
    for (const el of cardEls) observer.observe(el);
    return () => observer.disconnect();
  }, [mountedCardKeysSig]);

  // F15 五重交集可见抓图订阅集：surfaceVisible && 巡检页打开 && !docHidden && 筛选展开命中 && 视口真实可见（不含 overscan）
  const capturePlan = useMemo(() => {
    if (!surfaceVisible || docHidden) {
      return {
        planKey: 'hidden',
        payload: [] as ReadonlyArray<string | PreviewRequest>,
        count: 0,
        activeKeys: new Map<string, string>(),
      };
    }

    const isEnvInTrueViewport = (envId: string) =>
      virtualLayout.nonOverscanVisibleIds.has(envId) && !ioHiddenIds.has(envId);

    if (filter === 'agent') {
      const requests: PreviewRequest[] = [];
      const activeKeys = new Map<string, string>();
      for (const env of runningEnvs) {
        if (!isAgentOperating(env) || !isEnvInTrueViewport(env.id)) continue;
        const target = resolveCardTarget(env, 'agent');
        if (target.absentReason || !target.tab) continue;
        activeKeys.set(thumbCacheKey(env.id, 'agent'), target.keySig);
        requests.push({
          envId: env.id,
          purpose: 'agent-task',
          expectedSpace: 'agent',
          expectedKey: {
            envId: env.id,
            spaceId: 'agent',
            tabId: target.tab.id,
            documentVersion: target.tab.documentVersion ?? 1,
          },
        });
      }
      const planKey = `agent:${requests
        .map((req) => `${req.envId}:${req.expectedKey?.tabId ?? ''}:${req.expectedKey?.documentVersion ?? 1}`)
        .sort()
        .join(',')}`;
      return {
        planKey,
        payload: requests as ReadonlyArray<string | PreviewRequest>,
        count: requests.length,
        activeKeys,
      };
    }

    const visibleRunning = runningEnvs.filter((env) => isEnvInTrueViewport(env.id));
    const ids = visibleRunning.map((env) => env.id).sort();
    const activeKeys = new Map<string, string>();
    for (const env of visibleRunning) {
      const target = resolveCardTarget(env, filter);
      if (!target.absentReason) {
        activeKeys.set(thumbCacheKey(env.id, target.space), target.keySig);
      }
    }
    return {
      planKey: `workspace:${ids.join(',')}`,
      payload: ids as ReadonlyArray<string | PreviewRequest>,
      count: ids.length,
      activeKeys,
    };
  }, [filter, runningEnvs, surfaceVisible, docHidden, virtualLayout.nonOverscanVisibleIds, ioHiddenIds]);

  const latestActiveKeysRef = useRef<Map<string, string>>(capturePlan.activeKeys);
  const latestCapturePayloadRef = useRef<ReadonlyArray<string | PreviewRequest>>(capturePlan.payload);
  const captureOnceRef = useRef<
    (
      payload: ReadonlyArray<string | PreviewRequest>,
      options?: { manual?: boolean; mode?: PreviewCaptureMode },
    ) => Promise<void>
  >(async () => {});

  // 运行中集合收缩或目标 PageKey 变化时立即裁剪过期缩略图缓存，避免错图与内存滞留
  const activeSnapshotKey = useMemo(() => {
    const runningEntries = runningEnvs.map((env) => {
      const target = resolveCardTarget(env, filter);
      return `${thumbCacheKey(env.id, target.space)}=${target.absentReason ? 'absent' : target.keySig}`;
    });
    return `${filter}|${runningEntries.sort().join(';')}`;
  }, [runningEnvs, filter]);

  const [prevSnapshotKey, setPrevSnapshotKey] = useState(activeSnapshotKey);
  if (prevSnapshotKey !== activeSnapshotKey) {
    setPrevSnapshotKey(activeSnapshotKey);
    const liveKeys = new Map<string, string>();
    for (const env of runningEnvs) {
      for (const space of ['person', 'agent'] as const) {
        const target = resolveCardTarget(env, space === 'agent' ? 'agent' : 'all');
        if (target.space === space && !target.absentReason) {
          liveKeys.set(thumbCacheKey(env.id, space), target.keySig);
        }
      }
    }
    setThumbnails((prev) => {
      let changed = false;
      const next: Record<string, EnvironmentThumbnailItem> = {};
      for (const [key, item] of Object.entries(prev)) {
        const expectedSig = liveKeys.get(key);
        if (expectedSig === undefined) {
          changed = true;
          continue;
        }
        const itemSig = itemPageKeySig(item);
        if (itemSig && expectedSig && itemSig !== expectedSig) {
          changed = true;
          continue;
        }
        next[key] = item;
      }
      return changed ? next : prev;
    });
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      pendingRefreshRef.current = null;
      requestSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    latestActiveKeysRef.current = capturePlan.activeKeys;
    latestCapturePayloadRef.current = capturePlan.payload;
    if (capturePlan.count === 0) {
      pendingRefreshRef.current = null;
      if (surfaceInitializedRef.current && surfaceVisibleRef.current && !docHidden) {
        pendingRestoreCatchupRef.current = true;
      }
    }
  }, [capturePlan, docHidden]);

  const takePendingRefresh = useCallback((): {
    payload: ReadonlyArray<string | PreviewRequest>;
    manual: boolean;
    mode?: PreviewCaptureMode;
  } | null => {
    const next = pendingRefreshRef.current;
    pendingRefreshRef.current = null;
    return next;
  }, []);

  const captureOnce = useCallback(
    async (
      payload: ReadonlyArray<string | PreviewRequest>,
      options?: { manual?: boolean; mode?: PreviewCaptureMode },
    ) => {
      if (payload.length === 0 || !mountedRef.current) return;
      if (!options?.manual && (!surfaceVisibleRef.current || document.hidden)) return;
      if (inFlightRef.current) {
        pendingRefreshRef.current = {
          payload,
          manual: Boolean(options?.manual) || Boolean(pendingRefreshRef.current?.manual),
          mode: options?.mode ?? pendingRefreshRef.current?.mode,
        };
        return;
      }
      pendingRefreshRef.current = null;
      inFlightRef.current = true;
      const seq = ++requestSeqRef.current;
      if (options?.manual && mountedRef.current) setRefreshing(true);
      try {
        const items = options?.manual
          ? await hostEnvApi.captureThumbnails(payload, { mode: 'user-manual-refresh' })
          : options?.mode
            ? await hostEnvApi.captureThumbnails(payload, { mode: options.mode })
            : await hostEnvApi.captureThumbnails(payload);
        if (!mountedRef.current || seq !== requestSeqRef.current || !Array.isArray(items)) return;
        const allowedKeys = latestActiveKeysRef.current;
        setThumbnails((prev) => {
          const next: Record<string, EnvironmentThumbnailItem> = {};
          for (const [key, entry] of Object.entries(prev)) {
            const envId = key.slice(0, key.indexOf(':'));
            const envStillAllowed = [...allowedKeys.keys()].some((k) => k.startsWith(`${envId}:`));
            if (allowedKeys.has(key) || (!key.endsWith(':agent') && envStillAllowed)) {
              next[key] = entry;
            }
          }
          for (const item of items) {
            if (
              item.skippedReason === 'WINDOW_HIDDEN' ||
              item.skippedReason === 'SUPERSEDED' ||
              item.skippedReason === 'BACKOFF'
            ) {
              continue;
            }
            const key = thumbCacheKey(item.envId, item.space);
            if (!allowedKeys.has(key)) continue;
            const expectedSig = allowedKeys.get(key) ?? '';
            const itemSig = itemPageKeySig(item);
            if (itemSig && expectedSig && itemSig !== expectedSig) {
              delete next[key];
              continue;
            }
            const existing = next[key];
            const existingSig = existing ? itemPageKeySig(existing) : '';
            const samePage = !itemSig || !existingSig || itemSig === existingSig;
            if (item.dataUrl) {
              next[key] = {
                ...item,
                consecutiveFailures: 0,
                stale: false,
                error: undefined,
                targetAbsentReason: undefined,
              };
            } else if (shouldClearOnFailure(item)) {
              next[key] = {
                ...item,
                dataUrl: undefined,
                consecutiveFailures: (existing && samePage ? (existing.consecutiveFailures ?? 0) : 0) + 1,
                stale: true,
              };
            } else if (item.error && existing?.dataUrl && samePage) {
              next[key] = {
                ...existing,
                error: item.error,
                stale: true,
                consecutiveFailures: (existing.consecutiveFailures ?? 0) + 1,
              };
            } else {
              next[key] = {
                ...item,
                consecutiveFailures: (existing && samePage ? (existing.consecutiveFailures ?? 0) : 0) + 1,
                stale: Boolean(item.error),
              };
            }
          }
          return next;
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.warn('[fleet-wall] captureThumbnails failed:', message);
        if (mountedRef.current && seq === requestSeqRef.current) {
          const allowedKeys = latestActiveKeysRef.current;
          const requestedKeys = payload.map((entry) => {
            if (typeof entry === 'string') {
              const personKey = thumbCacheKey(entry, 'person');
              return allowedKeys.has(personKey) ? personKey : thumbCacheKey(entry, 'agent');
            }
            const space = entry.purpose === 'agent-task' ? 'agent' : (entry.expectedSpace ?? 'person');
            return thumbCacheKey(entry.envId, space);
          });
          setThumbnails((prev) => {
            let changed = false;
            const next = { ...prev };
            for (const key of requestedKeys) {
              const existing = next[key];
              if (!existing || !allowedKeys.has(key)) continue;
              changed = true;
              next[key] = {
                ...existing,
                error: message,
                stale: true,
                consecutiveFailures: (existing.consecutiveFailures ?? 0) + 1,
              };
            }
            return changed ? next : prev;
          });
        }
      } finally {
        inFlightRef.current = false;
        const pending = takePendingRefresh();
        const allowedKeys = latestActiveKeysRef.current;
        const validPending = pending
          ? pending.payload.filter((entry) => {
              if (typeof entry === 'string')
                return (
                  allowedKeys.has(thumbCacheKey(entry, 'person')) ||
                  [...allowedKeys.keys()].some((k) => k.startsWith(`${entry}:`))
                );
              const space = entry.purpose === 'agent-task' ? 'agent' : (entry.expectedSpace ?? 'person');
              return allowedKeys.has(thumbCacheKey(entry.envId, space));
            })
          : [];
        if (
          mountedRef.current &&
          pending &&
          validPending.length > 0 &&
          (pending.manual || (surfaceVisibleRef.current && !document.hidden))
        ) {
          if (options?.manual && !pending.manual) setRefreshing(false);
          void captureOnceRef.current(validPending, { manual: pending.manual, mode: pending.mode });
        } else if (options?.manual && mountedRef.current) {
          setRefreshing(false);
        }
      }
    },
    [takePendingRefresh],
  );

  useEffect(() => {
    captureOnceRef.current = captureOnce;
  }, [captureOnce]);

  const capturePlanKey = capturePlan.planKey;
  const hasCaptureTargets = capturePlan.count > 0;

  useEffect(() => {
    if (!surfaceVisible || docHidden || !hasCaptureTargets) return;
    let cancelled = false;
    const isRestore = pendingRestoreCatchupRef.current;
    pendingRestoreCatchupRef.current = false;

    const pull = (explicitMode?: PreviewCaptureMode) => {
      const payload = latestCapturePayloadRef.current;
      if (cancelled || !surfaceVisibleRef.current || document.hidden || payload.length === 0) return;
      void captureOnce(payload, explicitMode ? { mode: explicitMode } : undefined);
    };

    pull(isRestore ? 'auto-poll' : undefined);
    const timer = window.setInterval(() => pull(), REFRESH_INTERVAL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [capturePlanKey, hasCaptureTargets, captureOnce, surfaceVisible, docHidden]);

  const handleManualRefresh = useCallback(async () => {
    await captureOnce(capturePlan.payload, { manual: true, mode: 'user-manual-refresh' });
  }, [capturePlan, captureOnce]);

  const handleRetryCard = useCallback(
    (env: Environment, target: CardTargetInfo) => {
      if (target.space === 'agent') {
        if (!target.tab || target.absentReason) return;
        void captureOnce(
          [
            {
              envId: env.id,
              purpose: 'agent-task',
              expectedSpace: 'agent',
              expectedKey: {
                envId: env.id,
                spaceId: 'agent',
                tabId: target.tab.id,
                documentVersion: target.tab.documentVersion ?? 1,
              },
            },
          ],
          { manual: true, mode: 'user-manual-refresh' },
        );
        return;
      }
      void captureOnce([env.id], { manual: true, mode: 'user-manual-refresh' });
    },
    [captureOnce],
  );

  const handleOpenCardTarget = useCallback(
    async (env: Environment, target: CardTargetInfo) => {
      if (env.status === 'running' && target.space === 'agent' && env.activeSpaceId !== 'agent') {
        try {
          await hostEnvApi.spaceSelect(env.id, 'agent');
        } catch (err) {
          console.warn('[fleet-wall] spaceSelect(agent) failed:', err instanceof Error ? err.message : String(err));
        }
      }
      onOpenEnvironment(env.id);
    },
    [onOpenEnvironment],
  );

  const scrollToEnv = useCallback(
    (envId: string, focusAfter = false) => {
      const inInactive = buckets.inactive.some((env) => env.id === envId);
      const loc = virtualLayout.envLocationById.get(envId);
      if (!loc) {
        if (inInactive && !showInactiveRows) {
          pendingScrollTargetRef.current = { envId, focusAfter };
          setInactiveExpandedPref(true);
          emitViewState({ inactiveExpanded: true });
        }
        return;
      }
      pendingScrollTargetRef.current = null;
      let nextTop = virtualLayout.clampedScrollTop;
      if (loc.row.absTop < virtualLayout.clampedScrollTop) {
        nextTop = Math.max(0, loc.row.absTop - FLEET_PADDING_TOP);
      } else if (loc.row.absTop + loc.row.height > virtualLayout.clampedScrollTop + virtualLayout.viewportHeight) {
        nextTop = Math.max(0, loc.row.absTop + loc.row.height - virtualLayout.viewportHeight + FLEET_PADDING_BOTTOM);
      }
      if (scrollContainerRef.current && scrollContainerRef.current.scrollTop !== nextTop) {
        scrollContainerRef.current.scrollTop = nextTop;
      }
      setScrollTop(nextTop);
      emitViewState({ scrollTop: nextTop });
      if (focusAfter) {
        focusedEnvIdRef.current = envId;
        pendingFocusEnvIdRef.current = envId;
        emitViewState({ focusedEnvId: envId });
        syncAnchorEnvId();
        setPendingFocusVersion((v) => v + 1);
      }
    },
    [buckets.inactive, showInactiveRows, virtualLayout, emitViewState, syncAnchorEnvId],
  );

  useImperativeHandle(controlRef, () => ({ scrollToEnv: (id: string) => scrollToEnv(id, true) }), [scrollToEnv]);

  useEffect(() => {
    const pending = pendingScrollTargetRef.current;
    if (!pending) return;
    if (!virtualLayout.envLocationById.has(pending.envId)) {
      if (!buckets.inactive.some((env) => env.id === pending.envId)) {
        pendingScrollTargetRef.current = null;
      }
      return;
    }
    pendingScrollTargetRef.current = null;
    scrollToEnv(pending.envId, pending.focusAfter);
  }, [virtualLayout, buckets.inactive, scrollToEnv]);

  useEffect(() => {
    const targetId = pendingFocusEnvIdRef.current;
    if (!targetId) return;
    const preview = rootRef.current?.querySelector<HTMLElement>(
      `[data-slot="fleet-card"][data-env-id="${CSS.escape(targetId)}"] [data-slot="fleet-card-preview"]`,
    );
    if (preview) {
      pendingFocusEnvIdRef.current = null;
      preview.focus({ preventScroll: true });
    }
  }, [pendingFocusVersion, mountedCardKeysSig]);

  // 挂载时恢复上次滚动偏移与焦点锚点（往返巡检墙 ↔ 舞台不丢定位）
  const restoredOnceRef = useRef(false);
  useEffect(() => {
    if (restoredOnceRef.current) return;
    restoredOnceRef.current = true;
    const initialScrollTop = initialViewState?.scrollTop ?? 0;
    if (initialScrollTop > 0 && scrollContainerRef.current) {
      scrollContainerRef.current.scrollTop = initialScrollTop;
    }
    const initialFocusId = initialViewState?.focusedEnvId;
    if (initialFocusId) {
      const preview = rootRef.current?.querySelector<HTMLElement>(
        `[data-slot="fleet-card"][data-env-id="${CSS.escape(initialFocusId)}"] [data-slot="fleet-card-preview"]`,
      );
      if (preview) {
        focusedEnvIdRef.current = initialFocusId;
        preview.focus({ preventScroll: true });
      }
    }
  }, [initialViewState]);

  const handleCardKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (isImeEvent(event)) return;
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const cardEl = event.currentTarget.closest<HTMLElement>('[data-slot="fleet-card"][data-env-id]');
    if (!cardEl?.dataset.envId) return;
    const currentIdx = visibleEnvIds.indexOf(cardEl.dataset.envId);
    if (currentIdx === -1) return;
    const nextIdx =
      event.key === 'ArrowDown' ? Math.min(visibleEnvIds.length - 1, currentIdx + 1) : Math.max(0, currentIdx - 1);
    const nextId = visibleEnvIds[nextIdx];
    if (nextId && nextId !== cardEl.dataset.envId) {
      event.preventDefault();
      scrollToEnv(nextId, true);
    }
  };

  // 若正悬停或聚焦的卡片已被移除，及时解除防跳位锁，避免永久冻结
  useEffect(() => {
    if (hoveredEnvIdRef.current && !visibleEnvIds.includes(hoveredEnvIdRef.current)) {
      hoveredEnvIdRef.current = null;
    }
    if (focusedCardEnvIdRef.current && !visibleEnvIds.includes(focusedCardEnvIdRef.current)) {
      focusedCardEnvIdRef.current = null;
    }
    if (hoveredEnvIdRef.current === null && focusedCardEnvIdRef.current === null && frozenOrderRef.current !== null) {
      frozenOrderRef.current = null;
      setFrozenOrder(null);
    }
  }, [visibleEnvIds]);

  const filterChips: ReadonlyArray<{ id: FleetFilter; label: string; count: number }> = [
    { id: 'all', label: '全部', count: environments.length },
    { id: 'attention', label: '需人工处理', count: attentionCount },
    { id: 'agent', label: 'Agent 任务', count: agentActiveCount },
    { id: 'running', label: '运行中', count: runningEnvs.length },
    { id: 'inactive', label: '休眠与停机', count: inactiveCount },
  ];

  // 温和读屏播报：仅随筛选类别、搜索词与匹配总数变动，定时缩略图轮询绝不触发复读
  const activeChipLabel = filterChips.find((chip) => chip.id === filter)?.label ?? '全部';
  const trimmedQuery = query.trim();
  const liveAnnouncement = trimmedQuery
    ? `${activeChipLabel}（搜索“${trimmedQuery}”）：共 ${filtered.length} 个环境`
    : `${activeChipLabel}：共 ${filtered.length} 个环境`;

  const focusFilterChip = useCallback(
    (targetFilter: FleetFilter = filter) => {
      const chip = rootRef.current?.querySelector<HTMLElement>(`[data-slot="fleet-filter-${targetFilter}"]`);
      chip?.focus();
    },
    [filter],
  );

  const restoreFocusAfterDialog = useCallback(() => {
    window.setTimeout(() => {
      if (!mountedRef.current) return;
      const trigger = dirtyTriggerRef.current;
      dirtyTriggerRef.current = null;
      if (trigger && trigger.isConnected && !trigger.hasAttribute('disabled')) {
        trigger.focus();
        return;
      }
      const focusedId = focusedEnvIdRef.current;
      if (focusedId) {
        const preview = rootRef.current?.querySelector<HTMLElement>(
          `[data-slot="fleet-card"][data-env-id="${CSS.escape(focusedId)}"] [data-slot="fleet-card-preview"]`,
        );
        if (preview) {
          preview.focus();
          return;
        }
      }
      focusFilterChip();
    }, 0);
  }, [focusFilterChip]);

  // 焦点守护：当已聚焦的卡片因状态改变/删除离开当前列表导致焦点掉到 document.body 时，迁移到相邻卡片或当前筛选单选项
  useEffect(() => {
    const prevIds = prevVisibleIdsRef.current;
    prevVisibleIdsRef.current = visibleEnvIds;
    if (dirtyTarget) return;
    const focusedId = focusedEnvIdRef.current;
    if (!focusedId || visibleEnvIds.includes(focusedId)) return;
    const activeEl = document.activeElement;
    if (activeEl && activeEl !== document.body && activeEl !== document.documentElement) return;

    const prevIndex = prevIds.indexOf(focusedId);
    const nextId =
      visibleEnvIds.length > 0 ? visibleEnvIds[Math.min(Math.max(prevIndex, 0), visibleEnvIds.length - 1)] : undefined;
    if (nextId) {
      const nextEl = rootRef.current?.querySelector<HTMLElement>(
        `[data-slot="fleet-card"][data-env-id="${CSS.escape(nextId)}"] [data-slot="fleet-card-preview"]`,
      );
      if (nextEl) {
        focusedEnvIdRef.current = nextId;
        emitViewState({ focusedEnvId: nextId });
        nextEl.focus();
        return;
      }
    }
    focusedEnvIdRef.current = null;
    emitViewState({ focusedEnvId: null });
    focusFilterChip();
  }, [visibleEnvIds, dirtyTarget, focusFilterChip, emitViewState]);

  const renderPreviewCard = (env: Environment, tier: 'attention' | 'agent' | 'running') => {
    const running = env.status === 'running';
    const agentActive = isAgentOperating(env);
    const managedSession = hasManagedControlSession(env);
    const humanTakenOver = running && (env.owner === 'human' || env.controlSummary?.state === 'human-takeover');
    const cardTarget = resolveCardTarget(env, filter);
    const control = resolveControlPresentation(env);
    const attentionReasons = tier === 'attention' ? getAttentionReasons(env) : [];
    const hasSevereError =
      env.status === 'error' ||
      Boolean(env.error) ||
      env.runtime?.phase === 'failed' ||
      env.runtime?.failureStage === 'quota';
    const rawThumb = thumbnails[thumbCacheKey(env.id, cardTarget.space)];
    const thumbMatchesKey = (() => {
      if (!rawThumb || cardTarget.absentReason) return false;
      const sig = itemPageKeySig(rawThumb);
      return !sig || !cardTarget.keySig || sig === cardTarget.keySig;
    })();
    const thumb = thumbMatchesKey ? rawThumb : undefined;
    const isSelected = env.id === selected;
    const isPinned = env.isPinned ?? effectivePinnedSet.has(env.id);
    const safeDisplay = formatSafeCardDisplay(cardTarget);
    const safeProxy = redactProxyUrl(env.proxy) || '直连';
    const staleCount = thumb?.consecutiveFailures ?? 0;
    const showStaleBanner = Boolean(running && thumb?.stale && thumb?.dataUrl);
    const showAgentTakeover = Boolean(
      running && agentActive && cardTarget.space === 'agent' && !cardTarget.absentReason && cardTarget.tab,
    );
    const takeoverExpectedKey: Partial<PageKey> | undefined =
      thumb?.actualKey ??
      (cardTarget.tab
        ? {
            envId: env.id,
            spaceId: 'agent',
            tabId: cardTarget.tab.id,
            documentVersion: cardTarget.tab.documentVersion ?? 1,
          }
        : undefined);
    const showViewAgentShortcut = Boolean(running && agentActive && cardTarget.space === 'person');
    const capturedClock = thumb?.capturedAt ? formatLocalTime(thumb.capturedAt) : '';
    const shortBadge = extractEnvShortBadge(env);
    const showControlBadge = tier !== 'running' || control.state !== 'idle';
    const statusChipText = showControlBadge ? control.label : (statusLabel[env.status] ?? env.status);

    return (
      <article
        key={env.id}
        data-slot="fleet-card"
        data-env-id={env.id}
        data-tier={tier}
        data-density={tier === 'attention' ? 'attention' : 'preview'}
        data-target-space={cardTarget.space}
        data-target-tab-id={cardTarget.tab?.id ?? ''}
        data-control-state={control.state}
        data-selected={isSelected ? 'true' : undefined}
        onPointerEnter={() => handleCardPointerEnter(env.id)}
        onPointerLeave={() => handleCardPointerLeave(env.id)}
        onFocusCapture={() => handleCardFocusCapture(env.id)}
        onBlurCapture={(event) => handleCardBlurCapture(env.id, event)}
        className={cn(
          'flex min-w-0 flex-col overflow-hidden rounded-[var(--radius-lg)] border bg-sheet',
          tier === 'attention' && (hasSevereError ? 'border-danger/45' : 'border-warning/45'),
          isSelected
            ? 'border-surface-selected-border ring-1 ring-surface-selected-border'
            : tier !== 'attention' && 'border-border',
        )}
      >
        {running ? (
          <button
            type="button"
            data-slot="fleet-card-preview"
            aria-label={`进入环境 ${env.name}（${spaceDisplayName(cardTarget.space)}）`}
            onClick={() => void handleOpenCardTarget(env, cardTarget)}
            onKeyDown={handleCardKeyDown}
            className="group relative aspect-[16/10] w-full cursor-pointer overflow-hidden border-b border-border bg-surface-recessed text-left outline-none focus-visible:[box-shadow:inset_0_0_0_1px_var(--border-focus)]"
          >
            {thumb?.dataUrl ? (
              <img
                src={thumb.dataUrl}
                alt={`${env.name} ${spaceDisplayName(cardTarget.space)}预览`}
                className="h-full w-full object-cover object-top"
              />
            ) : (
              <div
                data-slot={cardTarget.space === 'agent' && cardTarget.absentReason ? 'fleet-agent-empty' : undefined}
                className="flex h-full w-full flex-col items-center justify-center gap-2 px-3 text-center"
              >
                <EnvIdentityAvatar
                  envId={env.id}
                  name={env.name}
                  status={env.status}
                  hasError={Boolean(env.error)}
                  size="md"
                />
                <span className="max-w-full text-xs leading-snug text-muted-foreground">
                  {cardTarget.space === 'agent' && cardTarget.absentReason
                    ? absentLabel(cardTarget.absentReason)
                    : thumb?.error
                      ? '暂未捕获到画面'
                      : '等待实时画面…'}
                </span>
              </div>
            )}

            <div
              data-slot="fleet-control-state"
              data-control-state={control.state}
              className="pointer-events-none absolute top-2 left-2 flex max-w-[60%] items-center gap-1.5 truncate rounded-full border border-border bg-sheet/90 px-2 py-0.5 text-[length:var(--font-size-micro)] font-medium text-foreground backdrop-blur-sm"
            >
              <StatusDot tone={envStatusTone(env)} className={cn(control.state === 'acting' && 'animate-pulse')} />
              <span className="truncate">{statusChipText}</span>
            </div>

            <div
              data-slot="fleet-card-space"
              className={cn(
                'pointer-events-none absolute top-2 right-2 rounded-full border px-2 py-0.5 text-[length:var(--font-size-micro)] font-medium backdrop-blur-sm',
                cardTarget.space === 'agent'
                  ? agentActive
                    ? 'border-accent-seed/40 bg-accent-soft/90 text-accent-text'
                    : 'border-border bg-sheet/90 text-foreground'
                  : humanTakenOver
                    ? 'border-success/40 bg-success-soft/90 text-success-text'
                    : 'border-border bg-sheet/90 text-foreground',
              )}
            >
              {spaceDisplayName(cardTarget.space)}
              {cardTarget.space === 'agent' && agentActive
                ? ` · ${control.callerLabel || env.agentSession?.label || env.leaseLabel || ownerLabel.agent}`
                : ''}
            </div>

            {showStaleBanner && (
              <div
                data-slot="fleet-card-stale"
                data-consecutive-failures={staleCount}
                className="pointer-events-none absolute right-2 bottom-2 left-2 truncate rounded-[var(--radius-sm)] border border-warning/40 bg-warning-soft/95 px-2 py-0.5 text-[length:var(--font-size-micro)] text-warning-text backdrop-blur-sm"
              >
                {staleCount >= 2
                  ? `画面未更新 · 上次采集于 ${capturedClock || '--:--:--'}`
                  : `画面可能过期 · ${capturedClock || '--:--:--'}`}
              </div>
            )}
          </button>
        ) : (
          <button
            type="button"
            data-slot="fleet-card-preview"
            aria-label={`进入排障环境 ${env.name}`}
            onClick={() => void handleOpenCardTarget(env, cardTarget)}
            onKeyDown={handleCardKeyDown}
            className={cn(
              'flex w-full cursor-pointer items-center justify-between gap-2 border-b px-3 py-2 text-left outline-none focus-visible:[box-shadow:inset_0_0_0_1px_var(--border-focus)]',
              hasSevereError ? 'border-danger/30 bg-danger-soft/50' : 'border-warning/30 bg-warning-soft/50',
            )}
          >
            <span className="inline-flex min-w-0 items-center gap-1.5 text-xs font-medium text-foreground">
              <StatusDot tone={envStatusTone(env)} />
              <span>{statusLabel[env.status] ?? env.status}</span>
            </span>
            <span className="shrink-0 font-mono text-[length:var(--font-size-micro)] text-muted-foreground">
              {env.runtime?.since ? formatLocalTime(env.runtime.since) : formatLocalTime(env.updatedAt)}
            </span>
          </button>
        )}

        <div className="flex min-w-0 flex-1 flex-col gap-2 p-2.5">
          <div className="flex min-w-0 items-center gap-1.5">
            <Badge
              variant={tier === 'attention' ? (hasSevereError ? 'destructive' : 'warning') : 'secondary'}
              data-slot="fleet-card-short-id"
              className="h-[20px] shrink-0 px-1.5 font-mono text-[length:var(--font-size-micro)] tabular-nums"
            >
              {shortBadge}
            </Badge>
            <EnvIdentityAvatar
              envId={env.id}
              name={env.name}
              status={env.status}
              hasError={Boolean(env.error)}
              size="sm"
            />
            <MiddleEllipsisName name={env.name} onClick={() => void handleOpenCardTarget(env, cardTarget)} />
            {isPinned && (
              <Badge
                variant="secondary"
                data-slot="fleet-card-pinned"
                className="shrink-0 gap-1 text-[length:var(--font-size-micro)]"
              >
                <Icon name="Lock" className="size-3" />
                已固定
              </Badge>
            )}
            <span
              data-slot="fleet-card-proxy"
              title={safeProxy}
              className="max-w-[36%] min-w-0 shrink truncate font-mono text-[length:var(--font-size-micro)] text-muted-foreground"
            >
              {safeProxy}
            </span>
          </div>

          {attentionReasons.length > 0 && (
            <div
              data-slot="fleet-attention-reason"
              className={cn(
                'flex items-start gap-1.5 rounded-[var(--radius-sm)] border px-2 py-1.5 text-xs leading-snug',
                hasSevereError
                  ? 'border-danger/35 bg-danger-soft text-danger-text'
                  : 'border-warning/35 bg-warning-soft text-warning-text',
              )}
            >
              <Icon name="AlertTriangle" className="mt-0.5 size-3.5 shrink-0" />
              <div className="min-w-0 flex-1 space-y-0.5">
                {attentionReasons.map((reason) => (
                  <p key={reason} className="break-words">
                    {reason}
                  </p>
                ))}
              </div>
            </div>
          )}

          {showControlBadge && tier !== 'attention' && control.detail && (
            <p
              data-slot="fleet-control-detail"
              className="min-w-0 truncate text-[11px] leading-4 text-muted-foreground"
              title={control.detail}
            >
              {control.detail}
            </p>
          )}

          <p
            data-slot="fleet-card-url"
            className="min-w-0 truncate font-mono text-[length:var(--font-size-micro)] text-subtle-foreground"
            title={safeDisplay.title}
          >
            {safeDisplay.text}
          </p>

          <div className="mt-auto flex flex-wrap items-center justify-between gap-1.5 pt-0.5">
            <div className="flex flex-wrap items-center gap-1">
              {running ? (
                <>
                  {control.state === 'awaiting-approval' && (
                    <>
                      <Button
                        size="xs"
                        variant="default"
                        data-slot="fleet-approve-control-button"
                        onClick={() => handleApproveControl(env.id)}
                      >
                        <Icon name="Check" className="size-3" />
                        批准接管
                      </Button>
                      <Button
                        size="xs"
                        variant="outline"
                        data-slot="fleet-reject-control-button"
                        onClick={() => handleRejectControl(env.id)}
                      >
                        <Icon name="X" className="size-3" />
                        拒绝
                      </Button>
                    </>
                  )}
                  {showAgentTakeover && (
                    <Button
                      size="xs"
                      variant="secondary"
                      data-slot="fleet-takeover-button"
                      onClick={() => {
                        const options = takeoverExpectedKey ? { expectedKey: takeoverExpectedKey } : undefined;
                        if (tier === 'attention' && onViewAndTakeover) {
                          onViewAndTakeover(env.id, options);
                        } else {
                          onTakeover(env.id, options);
                        }
                      }}
                    >
                      <Icon name="Grab" className="size-3" />
                      {tier === 'attention' ? '查看并接管' : '由我接管'}
                    </Button>
                  )}
                  {showViewAgentShortcut && (
                    <Button
                      size="xs"
                      variant="outline"
                      data-slot="fleet-view-agent-button"
                      onClick={() => setFilter('agent')}
                    >
                      查看 Agent 页
                    </Button>
                  )}
                  {managedSession && (
                    <Button
                      size="xs"
                      variant="outline"
                      data-slot="fleet-end-session-button"
                      title="仅结束本次 Agent 托管会话，不切换当前浏览空间"
                      onClick={() => handleEndSession(env.id)}
                    >
                      <Icon name="Stop" className="size-3" />
                      仅结束托管
                    </Button>
                  )}
                  {humanTakenOver && (
                    <Button
                      size="xs"
                      variant="outline"
                      data-slot="fleet-release-button"
                      onClick={() => onRelease(env.id)}
                    >
                      <Icon name="Release" className="size-3" />
                      交还给 Agent
                    </Button>
                  )}
                  {staleCount >= 2 && (
                    <Button
                      size="xs"
                      variant="outline"
                      data-slot="fleet-card-retry"
                      onClick={() => handleRetryCard(env, cardTarget)}
                    >
                      重试
                    </Button>
                  )}
                  <Button
                    size="xs"
                    variant="ghost"
                    data-slot="fleet-hibernate-button"
                    disabled={agentActive}
                    title={
                      agentActive ? '请先「仅结束托管」或「由我接管」后再休眠' : `休眠：${HONEST_HIBERNATE_SUMMARY}`
                    }
                    onClick={(event) => handleHibernateClick(env, event.currentTarget)}
                  >
                    休眠
                  </Button>
                </>
              ) : (
                <Button size="xs" variant="outline" data-slot="fleet-start-button" onClick={() => onStart(env.id)}>
                  <Icon name="Play" className="size-3" />
                  {env.status === 'dormant' ? '唤醒' : env.status === 'error' ? '重试启动' : '启动'}
                </Button>
              )}
              <Button
                size="xs"
                variant={isPinned ? 'secondary' : 'ghost'}
                data-slot="fleet-pin-button"
                aria-pressed={isPinned}
                title={isPinned ? '取消固定（允许自动休眠与 LRU 回收）' : '固定环境（免自动休眠与 LRU 回收）'}
                onClick={() => handleTogglePin(env, isPinned)}
              >
                <Icon name="Lock" className="size-3" />
                {isPinned ? '已固定' : '固定'}
              </Button>
            </div>
            <Button size="xs" variant="ghost" onClick={() => void handleOpenCardTarget(env, cardTarget)}>
              {!running && tier === 'attention' ? '进入排障' : '进入'}
            </Button>
          </div>
        </div>
      </article>
    );
  };

  const renderCompactInactiveRow = (env: Environment) => {
    const cardTarget = resolveCardTarget(env, filter);
    const isSelected = env.id === selected;
    const isPinned = env.isPinned ?? effectivePinnedSet.has(env.id);
    const safeProxy = redactProxyUrl(env.proxy) || '直连';
    const safeDisplay = formatSafeCardDisplay(cardTarget);
    const shortBadge = extractEnvShortBadge(env);
    const dormant = env.status === 'dormant';
    const tabCount =
      env.spaces.length > 0 ? env.spaces.reduce((acc, space) => acc + space.tabs.length, 0) : (env.tabs?.length ?? 0);

    return (
      <article
        key={env.id}
        data-slot="fleet-card"
        data-env-id={env.id}
        data-tier="inactive"
        data-density="compact"
        data-target-space={cardTarget.space}
        data-target-tab-id={cardTarget.tab?.id ?? ''}
        data-selected={isSelected ? 'true' : undefined}
        onPointerEnter={() => handleCardPointerEnter(env.id)}
        onPointerLeave={() => handleCardPointerLeave(env.id)}
        onFocusCapture={() => handleCardFocusCapture(env.id)}
        onBlurCapture={(event) => handleCardBlurCapture(env.id, event)}
        className={cn(
          'flex min-h-[52px] min-w-0 flex-wrap items-center gap-2 rounded-[var(--radius-md)] border bg-sheet px-2.5 py-2 sm:flex-nowrap',
          isSelected ? 'border-surface-selected-border ring-1 ring-surface-selected-border' : 'border-border',
        )}
      >
        <button
          type="button"
          data-slot="fleet-card-preview"
          aria-label={`进入环境 ${env.name}（${statusLabel[env.status] ?? env.status}）`}
          onClick={() => void handleOpenCardTarget(env, cardTarget)}
          onKeyDown={handleCardKeyDown}
          className="flex shrink-0 cursor-pointer items-center gap-1.5 rounded-[var(--control-radius)] outline-none focus-visible:[box-shadow:0_0_0_1px_var(--border-focus)]"
        >
          <EnvIdentityAvatar
            envId={env.id}
            name={env.name}
            status={env.status}
            hasError={Boolean(env.error)}
            size="sm"
          />
          <Badge
            variant="secondary"
            data-slot="fleet-card-short-id"
            className="h-[20px] shrink-0 px-1.5 font-mono text-[length:var(--font-size-micro)] tabular-nums"
          >
            {shortBadge}
          </Badge>
        </button>

        <MiddleEllipsisName name={env.name} onClick={() => void handleOpenCardTarget(env, cardTarget)} />

        <span
          title={dormant ? HONEST_HIBERNATE_SUMMARY : undefined}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-border bg-surface-recessed px-2 py-0.5 text-[length:var(--font-size-micro)] font-medium text-muted-foreground"
        >
          <StatusDot tone={envStatusTone(env)} />
          <span>
            {statusLabel[env.status] ?? env.status}
            {dormant && tabCount > 0 ? ` · ${tabCount} 页` : ''}
          </span>
        </span>

        {isPinned && (
          <Badge
            variant="secondary"
            data-slot="fleet-card-pinned"
            className="shrink-0 gap-1 text-[length:var(--font-size-micro)]"
          >
            <Icon name="Lock" className="size-3" />
            已固定
          </Badge>
        )}

        <span
          data-slot="fleet-card-proxy"
          title={safeProxy}
          className="max-w-[140px] min-w-0 shrink truncate font-mono text-[length:var(--font-size-micro)] text-muted-foreground"
        >
          {safeProxy}
        </span>

        <span
          data-slot="fleet-card-url"
          title={safeDisplay.title}
          className="hidden max-w-[180px] min-w-0 shrink truncate font-mono text-[length:var(--font-size-micro)] text-subtle-foreground lg:inline"
        >
          {safeDisplay.text}
        </span>

        <div className="ml-auto flex shrink-0 items-center gap-1">
          <Button size="xs" variant="outline" data-slot="fleet-start-button" onClick={() => onStart(env.id)}>
            <Icon name="Play" className="size-3" />
            {dormant ? '唤醒' : '启动'}
          </Button>
          <Button
            size="xs"
            variant={isPinned ? 'secondary' : 'ghost'}
            data-slot="fleet-pin-button"
            aria-pressed={isPinned}
            title={isPinned ? '取消固定（允许自动休眠与 LRU 回收）' : '固定环境（免自动休眠与 LRU 回收）'}
            onClick={() => handleTogglePin(env, isPinned)}
          >
            <Icon name="Lock" className="size-3" />
            {isPinned ? '已固定' : '固定'}
          </Button>
          <Button size="xs" variant="ghost" onClick={() => void handleOpenCardTarget(env, cardTarget)}>
            进入
          </Button>
        </div>
      </article>
    );
  };

  return (
    <section
      ref={rootRef}
      data-slot="fleet-wall"
      data-order-locked={frozenOrder ? 'true' : undefined}
      aria-label="实时巡检墙"
      className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-canvas"
    >
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
        <div className="flex min-w-0 items-center gap-2">
          <Icon name="Desktop" className="size-4 text-foreground" />
          <h1 className="text-[15px] leading-5 font-semibold tracking-[-0.01em] text-foreground">实时巡检墙</h1>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            size="sm"
            variant="outline"
            data-slot="fleet-refresh-button"
            disabled={refreshing || capturePlan.count === 0}
            onClick={() => void handleManualRefresh()}
          >
            <Icon name="Refresh" className={cn('size-3.5', refreshing && 'animate-spin')} />
            刷新画面
          </Button>
          <Button size="sm" variant="ghost" data-slot="fleet-back-button" onClick={onClose}>
            {environments.length === 0 ? '返回工作区' : '返回当前环境'}
          </Button>
        </div>
      </header>

      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-sheet-inset/50 px-4 py-2">
        <RadioGroup
          aria-label="筛选巡检任务"
          value={filter}
          onValueChange={(nextValue) => {
            if (isFleetFilter(nextValue)) setFilter(nextValue);
          }}
          className="flex w-auto flex-wrap items-center gap-1 p-0.5"
        >
          {filterChips.map((chip) => {
            const active = filter === chip.id;
            const labelId = `${filterIdPrefix}-${chip.id}`;
            return (
              <label
                key={chip.id}
                className={cn(
                  'relative inline-flex h-[var(--control-height-compact)] cursor-pointer items-center gap-1.5 rounded-full border px-2.5 text-[12px] leading-none font-medium transition-none select-none',
                  active
                    ? 'border-surface-selected-border bg-surface-selected text-foreground'
                    : 'border-transparent bg-transparent text-text-secondary hover:bg-control-hover hover:text-foreground',
                  chip.id === 'attention' && chip.count > 0 && !active && 'text-warning-text',
                )}
              >
                <RadioGroupItem
                  value={chip.id}
                  data-slot={`fleet-filter-${chip.id}`}
                  data-active={active ? 'true' : undefined}
                  aria-labelledby={labelId}
                  className="absolute inset-0 z-0 aspect-auto size-full h-full w-full rounded-full border-0 bg-transparent opacity-100 shadow-none after:hidden focus-visible:border-0 focus-visible:[box-shadow:0_0_0_1px_var(--border-focus)] data-checked:border-0 data-checked:bg-transparent [&_[data-slot=radio-group-indicator]]:hidden"
                />
                <span id={labelId} className="pointer-events-none relative z-10 inline-flex items-center gap-1.5">
                  <span>{chip.label}</span>
                  <span className="font-mono text-[length:var(--font-size-micro)] text-muted-foreground tabular-nums">
                    {chip.count}
                  </span>
                </span>
              </label>
            );
          })}
        </RadioGroup>

        <div className="relative w-full max-w-[260px]">
          <Icon
            name="Search"
            className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            size="sm"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (isImeEvent(event)) return;
              if (event.key === 'Escape' && query) {
                event.preventDefault();
                event.stopPropagation();
                setQuery('');
              }
            }}
            placeholder="筛选环境名称、代理或 URL…"
            aria-label="筛选巡检环境"
            data-slot="fleet-search-input"
            className="pl-8 pr-7"
          />
          {query && (
            <button
              type="button"
              aria-label="清空巡检搜索"
              onClick={() => setQuery('')}
              className="absolute top-1/2 right-2 flex size-4 -translate-y-1/2 items-center justify-center rounded-full text-muted-foreground hover:bg-surface-hover hover:text-foreground"
            >
              <Icon name="X" className="size-3" />
            </button>
          )}
        </div>
      </div>

      <output aria-live="polite" aria-atomic="true" data-slot="fleet-live-status" className="sr-only">
        {liveAnnouncement}
      </output>

      <div
        ref={scrollContainerRef}
        onScroll={(event) => {
          const nextTop = event.currentTarget.scrollTop;
          setScrollTop(nextTop);
          emitViewState({ scrollTop: nextTop });
        }}
        className="min-h-0 flex-1 overflow-auto p-4"
      >
        {filtered.length === 0 ? (
          <Empty className="h-full border-0">
            <EmptyHeader>
              <EmptyMedia>
                <Icon name="Desktop" className="size-6 text-muted-foreground" />
              </EmptyMedia>
              <EmptyTitle>{environments.length === 0 ? '还没有环境' : '没有符合条件的环境'}</EmptyTitle>
              <EmptyDescription>
                {environments.length === 0
                  ? '返回工作区并从左侧创建隔离环境后，可在此实时巡检所有画面。'
                  : '尝试调整筛选条件或搜索词。'}
              </EmptyDescription>
            </EmptyHeader>
            {environments.length === 0 ? (
              <Button size="sm" variant="outline" data-slot="fleet-empty-return" onClick={onClose}>
                <Icon name="ChevronLeft" className="size-3.5" />
                返回工作区
              </Button>
            ) : (
              <Button
                size="sm"
                variant="outline"
                data-slot="fleet-empty-reset"
                onClick={() => {
                  setFilter('all');
                  setQuery('');
                }}
              >
                重置筛选
              </Button>
            )}
          </Empty>
        ) : (
          <div
            data-slot="fleet-grid"
            data-visible-cols={virtualLayout.defaultCols}
            data-total-count={filtered.length}
            className="flex flex-col gap-5"
          >
            {virtualLayout.sections.map((section) => {
              const rows = virtualLayout.mountedRowsBySection.get(section.tier) ?? [];
              const anchorForSection =
                virtualLayout.anchorCard && virtualLayout.anchorCard.location.tier === section.tier
                  ? virtualLayout.anchorCard
                  : null;
              const renderAnchorCard = () => {
                if (!anchorForSection) return null;
                const { env, location } = anchorForSection;
                const innerW = Math.max(240, virtualLayout.viewportWidth - FLEET_PADDING_X);
                const colGap = FLEET_PREVIEW_ROW_GAP;
                const colW =
                  location.row.kind === 'compact'
                    ? innerW
                    : (innerW - Math.max(0, location.row.cols - 1) * colGap) / Math.max(1, location.row.cols);
                const left = location.row.kind === 'compact' ? 0 : location.colIndex * (colW + colGap);
                return (
                  <div
                    key={`anchor:${env.id}`}
                    data-slot="fleet-anchor-card"
                    style={{
                      position: 'absolute',
                      top: location.row.top,
                      left,
                      width: location.row.kind === 'compact' ? '100%' : colW,
                      minHeight: location.row.height,
                    }}
                    className={location.row.kind === 'grid' ? 'flex flex-col [&>*]:flex-1' : undefined}
                  >
                    {location.row.kind === 'compact'
                      ? renderCompactInactiveRow(env)
                      : renderPreviewCard(env, section.tier as 'attention' | 'agent' | 'running')}
                  </div>
                );
              };

              const renderRows = () =>
                rows.map((row) =>
                  row.kind === 'compact' ? (
                    <div
                      key={row.key}
                      data-slot="fleet-virtual-row"
                      data-virtual-row-key={row.key}
                      data-row-kind="compact"
                      style={{ position: 'absolute', top: row.top, left: 0, right: 0, minHeight: row.height }}
                    >
                      {renderCompactInactiveRow(row.envs[0]!)}
                    </div>
                  ) : (
                    <div
                      key={row.key}
                      data-slot="fleet-virtual-row"
                      data-virtual-row-key={row.key}
                      data-row-kind="grid"
                      style={{
                        position: 'absolute',
                        top: row.top,
                        left: 0,
                        right: 0,
                        minHeight: row.height,
                        display: 'grid',
                        gridTemplateColumns: `repeat(${row.cols}, minmax(0, 1fr))`,
                        gap: FLEET_PREVIEW_ROW_GAP,
                      }}
                    >
                      {row.envs.map((env) => renderPreviewCard(env, row.tier as 'attention' | 'agent' | 'running'))}
                    </div>
                  ),
                );

              if (section.tier === 'attention') {
                return (
                  <section
                    key="attention"
                    data-slot="fleet-group-attention"
                    aria-label="需人工处理"
                    className="flex flex-col gap-2"
                  >
                    <div className="flex h-[28px] items-center gap-2">
                      <Icon name="AlertTriangle" className="size-3.5 text-[var(--warning)]" />
                      <h2 className="text-xs font-semibold text-foreground">需人工处理</h2>
                      <Badge variant="warning" className="h-[18px] px-1.5 font-mono tabular-nums">
                        {buckets.attention.length}
                      </Badge>
                    </div>
                    <div className="relative w-full" style={{ height: section.bodyHeight }}>
                      {renderRows()}
                      {renderAnchorCard()}
                    </div>
                  </section>
                );
              }

              if (section.tier === 'agent') {
                return (
                  <section
                    key="agent"
                    data-slot="fleet-group-agent"
                    aria-label="Agent 任务与控制态"
                    className="flex flex-col gap-2"
                  >
                    <div className="flex h-[28px] items-center gap-2">
                      <Icon name="Robot" className="size-3.5 text-[var(--accent-text)]" />
                      <h2 className="text-xs font-semibold text-foreground">Agent 任务与控制态</h2>
                      <Badge variant="info" className="h-[18px] px-1.5 font-mono tabular-nums">
                        {buckets.agent.length}
                      </Badge>
                    </div>
                    <div className="relative w-full" style={{ height: section.bodyHeight }}>
                      {renderRows()}
                      {renderAnchorCard()}
                    </div>
                  </section>
                );
              }

              if (section.tier === 'running') {
                return (
                  <section
                    key="running"
                    data-slot="fleet-group-running"
                    aria-label="运行中但空闲"
                    className="flex flex-col gap-2"
                  >
                    <div className="flex h-[28px] items-center gap-2">
                      <StatusDot tone="success" />
                      <h2 className="text-xs font-semibold text-foreground">运行中 · 空闲</h2>
                      <Badge variant="secondary" className="h-[18px] px-1.5 font-mono tabular-nums">
                        {buckets.running.length}
                      </Badge>
                    </div>
                    <div className="relative w-full" style={{ height: section.bodyHeight }}>
                      {renderRows()}
                      {renderAnchorCard()}
                    </div>
                  </section>
                );
              }

              return (
                <section
                  key="inactive"
                  data-slot="fleet-group-inactive"
                  aria-label="已休眠与已停止"
                  className="flex flex-col gap-2"
                >
                  <button
                    type="button"
                    data-slot="fleet-inactive-toggle"
                    aria-expanded={showInactiveRows}
                    onClick={() => handleToggleInactive(showInactiveRows)}
                    className="flex h-[28px] w-full cursor-pointer items-center justify-between gap-2 rounded-[var(--control-radius)] px-1 text-left outline-none hover:bg-surface-hover focus-visible:[box-shadow:0_0_0_1px_var(--border-focus)]"
                  >
                    <span className="inline-flex items-center gap-2">
                      <Icon
                        name={showInactiveRows ? 'ChevronDown' : 'ChevronRight'}
                        className="size-3.5 text-muted-foreground"
                      />
                      <span className="text-xs font-semibold text-foreground">已休眠与已停止</span>
                      <Badge variant="secondary" className="h-[18px] px-1.5 font-mono tabular-nums">
                        {buckets.inactive.length}
                      </Badge>
                    </span>
                    <span className="text-[11px] text-muted-foreground">
                      {showInactiveRows ? '紧凑列表 · 唤醒时页面重新加载' : '已折叠 · 点击展开'}
                    </span>
                  </button>
                  {showInactiveRows && (
                    <div className="relative w-full" style={{ height: section.bodyHeight }}>
                      {renderRows()}
                      {renderAnchorCard()}
                    </div>
                  )}
                </section>
              );
            })}
          </div>
        )}
      </div>

      <DirtyHibernateDialog
        target={dirtyTarget}
        busy={dirtyBusy}
        onCancel={() => {
          setDirtyTarget(null);
          restoreFocusAfterDialog();
        }}
        onPin={async (target) => {
          setDirtyBusy(true);
          try {
            const ok = onTogglePin
              ? await onTogglePin(target.envId, true, target.envName)
              : await pluginActions.setEnvPinned(target.envId, true, target.envName);
            if (ok !== false) {
              setDirtyTarget(null);
              restoreFocusAfterDialog();
            }
          } finally {
            setDirtyBusy(false);
          }
        }}
        onDiscardAndHibernate={(target) => {
          setDirtyTarget(null);
          onHibernate(
            target.envId,
            target.confirmToken
              ? { discardUnsaved: true, confirmToken: target.confirmToken }
              : { discardUnsaved: true },
          );
          restoreFocusAfterDialog();
        }}
      />
    </section>
  );
}
