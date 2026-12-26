import { toast } from 'sonner';
import { hostEnvApi } from '@/lib/host-bridge';
import { formatUiError } from '@/lib/labels';
import { redactProxyUrl, redactUrl } from '@shared/redact';
import type { Environment, Group, OverlayFormValues } from '@shared/types';
import { GROUP_NAME_MAX } from '@shared/validation';

const UNGROUPED = '__ungrouped__';
const UNGROUPED_COLLAPSED_KEY = 'warren.sidebar.ungroupedCollapsed';
const SIDEBAR_GROUP_BY_KEY = 'warren.sidebar.groupBy';
const SIDEBAR_SORT_BY_KEY = 'warren.sidebar.sortBy';
const SIDEBAR_STATUS_COLLAPSED_KEY = 'warren.sidebar.statusCollapsed';
export const DEFAULT_SIDEBAR_VIEWPORT_HEIGHT = 640;
const SIDEBAR_OVERSCAN_ROWS = 6;
const SIDEBAR_GROUP_HEADER_HEIGHT = 32;
const SIDEBAR_ENV_ROW_HEIGHT = 48;
const SIDEBAR_COMPACT_ENV_ROW_HEIGHT = 44;
const SIDEBAR_EMPTY_GROUP_HEIGHT = 28;
export const DRAG_ENV_MIME = 'text/warren-env-id';

export type SidebarGroupMode = 'group' | 'status' | 'flat';
export type SidebarSortMode = 'manual' | 'status' | 'recent' | 'name';

const STATUS_BUCKET_DEFS: ReadonlyArray<{ key: string; title: string; match: (env: Environment) => boolean }> = [
  { key: 'status:running', title: '运行中', match: (env) => env.status === 'running' || env.status === 'starting' },
  { key: 'status:error', title: '异常', match: (env) => env.status === 'error' || Boolean(env.error) },
  { key: 'status:dormant', title: '已休眠', match: (env) => env.status === 'dormant' },
  { key: 'status:stopped', title: '已停止', match: () => true },
];

export function readSidebarGroupMode(): SidebarGroupMode {
  try {
    const raw = window.localStorage.getItem(SIDEBAR_GROUP_BY_KEY);
    if (raw === 'group' || raw === 'status' || raw === 'flat') return raw;
  } catch (error) {
    console.warn('[sidebar] 读取组织方式失败:', error instanceof Error ? error.message : String(error));
  }
  return 'group';
}

export function persistSidebarGroupMode(mode: SidebarGroupMode): void {
  try {
    window.localStorage.setItem(SIDEBAR_GROUP_BY_KEY, mode);
  } catch (error) {
    console.warn('[sidebar] 保存组织方式失败:', error instanceof Error ? error.message : String(error));
  }
}

export function readSidebarSortMode(): SidebarSortMode {
  try {
    const raw = window.localStorage.getItem(SIDEBAR_SORT_BY_KEY);
    if (raw === 'manual' || raw === 'status' || raw === 'recent' || raw === 'name') return raw;
  } catch (error) {
    console.warn('[sidebar] 读取排序方式失败:', error instanceof Error ? error.message : String(error));
  }
  return 'manual';
}

export function persistSidebarSortMode(mode: SidebarSortMode): void {
  try {
    window.localStorage.setItem(SIDEBAR_SORT_BY_KEY, mode);
  } catch (error) {
    console.warn('[sidebar] 保存排序方式失败:', error instanceof Error ? error.message : String(error));
  }
}

export function readStatusCollapsedMap(): Record<string, boolean> {
  try {
    const raw = window.localStorage.getItem(SIDEBAR_STATUS_COLLAPSED_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const out: Record<string, boolean> = {};
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof v === 'boolean') out[k] = v;
      }
      return out;
    }
  } catch (error) {
    console.warn('[sidebar] 读取状态分组折叠状态失败:', error instanceof Error ? error.message : String(error));
  }
  return {};
}

export function persistStatusCollapsedMap(map: Record<string, boolean>): void {
  try {
    window.localStorage.setItem(SIDEBAR_STATUS_COLLAPSED_KEY, JSON.stringify(map));
  } catch (error) {
    console.warn('[sidebar] 保存状态分组折叠状态失败:', error instanceof Error ? error.message : String(error));
  }
}

function statusSortRank(env: Environment): number {
  if (env.status === 'running') return 0;
  if (env.status === 'starting') return 1;
  if (env.status === 'error' || env.error) return 2;
  if (env.status === 'dormant') return 3;
  return 4;
}

function sortEnvironments(list: Environment[], sortMode: SidebarSortMode): void {
  if (list.length <= 1) return;
  if (sortMode === 'manual') {
    list.sort((a, b) => a.order - b.order);
    return;
  }
  if (sortMode === 'status') {
    list.sort(
      (a, b) => statusSortRank(a) - statusSortRank(b) || b.updatedAt.localeCompare(a.updatedAt) || a.order - b.order,
    );
    return;
  }
  if (sortMode === 'recent') {
    list.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.order - b.order);
    return;
  }
  list.sort(
    (a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true, sensitivity: 'base' }) || a.order - b.order,
  );
}

export async function createGroup(): Promise<void> {
  const values = await hostEnvApi.openOverlay<OverlayFormValues>({
    kind: 'form',
    title: '新建分组',
    description: '分组只影响侧栏的组织方式，不影响运行时。',
    submitLabel: '创建',
    fields: [
      { type: 'text', key: 'name', label: '分组名', placeholder: '生产', required: true, maxLength: GROUP_NAME_MAX },
    ],
  });
  const name = typeof values?.name === 'string' ? values.name.trim() : '';
  if (!name) return;
  try {
    await hostEnvApi.groupCreate(name);
  } catch (error) {
    toast.error('新建分组失败', { description: formatUiError(error) });
  }
}

export function readUngroupedCollapsed(): boolean {
  try {
    return window.localStorage.getItem(UNGROUPED_COLLAPSED_KEY) === '1';
  } catch (error) {
    console.warn('[sidebar] 读取未分组折叠状态失败:', error instanceof Error ? error.message : String(error));
    return false;
  }
}

export function persistUngroupedCollapsed(collapsed: boolean): void {
  try {
    window.localStorage.setItem(UNGROUPED_COLLAPSED_KEY, collapsed ? '1' : '0');
  } catch (error) {
    console.warn('[sidebar] 保存未分组折叠状态失败:', error instanceof Error ? error.message : String(error));
  }
}

export interface Bucket {
  key: string;
  title?: string;
  hideHeader?: boolean;
  group?: Group;
  environments: Environment[];
  allEnvironments: Environment[];
  runningCount: number;
}

export type SidebarLogicalRow =
  | {
      kind: 'group-header';
      key: string;
      bucketKey: string;
      group?: Group;
      title: string;
      count: number;
      runningCount: number;
      collapsed: boolean;
      allEnvs: Environment[];
      top: number;
      height: number;
    }
  | {
      kind: 'env';
      key: string;
      envId: string;
      env: Environment;
      bucketKey: string;
      groupId?: string;
      top: number;
      height: number;
    }
  | {
      kind: 'empty-group';
      key: string;
      bucketKey: string;
      groupId?: string;
      top: number;
      height: number;
    };

export function matchesSidebarQuery(env: Environment, lowerQuery: string, groupName?: string): boolean {
  if (!lowerQuery) return true;
  if (env.id.toLowerCase().includes(lowerQuery)) return true;
  if (env.name.toLowerCase().includes(lowerQuery)) return true;
  if (groupName && groupName.toLowerCase().includes(lowerQuery)) return true;
  if (env.title && env.title.toLowerCase().includes(lowerQuery)) return true;
  if (env.proxy && redactProxyUrl(env.proxy).toLowerCase().includes(lowerQuery)) return true;
  if (env.currentUrl && redactUrl(env.currentUrl).toLowerCase().includes(lowerQuery)) return true;
  return false;
}

function buildFlatBuckets(
  environments: readonly Environment[],
  groupNameById: ReadonlyMap<string, string>,
  lowerQuery: string,
  sortMode: SidebarSortMode,
): { buckets: Bucket[]; runningTotal: number; matchedCount: number } {
  const matched: Environment[] = [];
  let runningTotal = 0;
  let matchedCount = 0;
  let matchedRunning = 0;
  for (const env of environments) {
    const isRunning = env.status === 'running';
    if (isRunning) runningTotal += 1;
    const groupName = env.groupId ? groupNameById.get(env.groupId) : undefined;
    if (!matchesSidebarQuery(env, lowerQuery, groupName)) continue;
    matchedCount += 1;
    matched.push(env);
    if (isRunning) matchedRunning += 1;
  }
  sortEnvironments(matched, sortMode);
  const buckets: Bucket[] =
    matched.length > 0
      ? [
          {
            key: 'flat:all',
            hideHeader: true,
            environments: matched,
            allEnvironments: [...environments],
            runningCount: matchedRunning,
          },
        ]
      : [];
  return { buckets, runningTotal, matchedCount };
}

function buildStatusBuckets(
  environments: readonly Environment[],
  groupNameById: ReadonlyMap<string, string>,
  lowerQuery: string,
  sortMode: SidebarSortMode,
): { buckets: Bucket[]; runningTotal: number; matchedCount: number } {
  const filteredByStatus = new Map<string, Environment[]>();
  const allByStatus = new Map<string, Environment[]>();
  const runningByStatus = new Map<string, number>();
  for (const def of STATUS_BUCKET_DEFS) {
    filteredByStatus.set(def.key, []);
    allByStatus.set(def.key, []);
    runningByStatus.set(def.key, 0);
  }

  let runningTotal = 0;
  let matchedCount = 0;
  for (const env of environments) {
    const isRunning = env.status === 'running';
    if (isRunning) runningTotal += 1;
    const bucketDef = STATUS_BUCKET_DEFS.find((def) => def.match(env)) ?? STATUS_BUCKET_DEFS.at(-1)!;
    allByStatus.get(bucketDef.key)!.push(env);
    const groupName = env.groupId ? groupNameById.get(env.groupId) : undefined;
    if (!matchesSidebarQuery(env, lowerQuery, groupName)) continue;
    matchedCount += 1;
    filteredByStatus.get(bucketDef.key)!.push(env);
    if (isRunning) runningByStatus.set(bucketDef.key, (runningByStatus.get(bucketDef.key) ?? 0) + 1);
  }

  const buckets: Bucket[] = [];
  for (const def of STATUS_BUCKET_DEFS) {
    const list = filteredByStatus.get(def.key)!;
    if (list.length === 0) continue;
    sortEnvironments(list, sortMode);
    buckets.push({
      key: def.key,
      title: def.title,
      environments: list,
      allEnvironments: allByStatus.get(def.key)!,
      runningCount: runningByStatus.get(def.key) ?? 0,
    });
  }
  return { buckets, runningTotal, matchedCount };
}

function buildGroupBuckets(
  environments: readonly Environment[],
  groups: readonly Group[],
  groupNameById: ReadonlyMap<string, string>,
  lowerQuery: string,
  sortMode: SidebarSortMode,
): { buckets: Bucket[]; runningTotal: number; matchedCount: number } {
  const hasQuery = lowerQuery.length > 0;
  const filteredByGroup = new Map<string, Environment[]>();
  const allByGroup = new Map<string, Environment[]>();
  const runningByGroup = new Map<string, number>();
  for (const group of groups) {
    filteredByGroup.set(group.id, []);
    allByGroup.set(group.id, []);
    runningByGroup.set(group.id, 0);
  }
  const filteredOrphans: Environment[] = [];
  const allOrphans: Environment[] = [];
  let orphanRunning = 0;
  let runningTotal = 0;
  let matchedCount = 0;

  for (const env of environments) {
    const isRunning = env.status === 'running';
    if (isRunning) runningTotal += 1;

    const bucketList = env.groupId ? allByGroup.get(env.groupId) : undefined;
    if (bucketList) bucketList.push(env);
    else allOrphans.push(env);

    const groupName = env.groupId ? groupNameById.get(env.groupId) : undefined;
    if (!matchesSidebarQuery(env, lowerQuery, groupName)) continue;
    matchedCount += 1;

    const targetGroupId = env.groupId && filteredByGroup.has(env.groupId) ? env.groupId : undefined;
    if (targetGroupId) {
      filteredByGroup.get(targetGroupId)!.push(env);
      if (isRunning) runningByGroup.set(targetGroupId, (runningByGroup.get(targetGroupId) ?? 0) + 1);
    } else {
      filteredOrphans.push(env);
      if (isRunning) orphanRunning += 1;
    }
  }

  const buckets: Bucket[] = [];
  for (const group of groups) {
    const list = filteredByGroup.get(group.id)!;
    sortEnvironments(list, sortMode);
    if (!hasQuery || list.length > 0) {
      buckets.push({
        key: group.id,
        group,
        environments: list,
        allEnvironments: allByGroup.get(group.id)!,
        runningCount: runningByGroup.get(group.id) ?? 0,
      });
    }
  }

  sortEnvironments(filteredOrphans, sortMode);
  if (filteredOrphans.length > 0) {
    buckets.push({
      key: UNGROUPED,
      environments: filteredOrphans,
      allEnvironments: allOrphans,
      runningCount: orphanRunning,
    });
  }

  return { buckets, runningTotal, matchedCount };
}

/** 单次 O(N) 遍历完成搜索过滤、组织方式分桶（分组/状态/平铺）、桶内排序与运行计数。 */
export function buildBucketsSinglePass(
  environments: readonly Environment[],
  groups: readonly Group[],
  query: string,
  groupMode: SidebarGroupMode = 'group',
  sortMode: SidebarSortMode = 'manual',
): { buckets: Bucket[]; runningTotal: number; matchedCount: number } {
  const lowerQuery = query.trim().toLowerCase();
  const groupNameById = new Map<string, string>();
  for (const group of groups) groupNameById.set(group.id, group.name);
  if (groupMode === 'flat') return buildFlatBuckets(environments, groupNameById, lowerQuery, sortMode);
  if (groupMode === 'status') return buildStatusBuckets(environments, groupNameById, lowerQuery, sortMode);
  return buildGroupBuckets(environments, groups, groupNameById, lowerQuery, sortMode);
}

/** 扁平化逻辑行数组与精确偏移表：折叠分组直接跳过子项。 */
export function buildSidebarLogicalRows(
  visibleBuckets: readonly Bucket[],
  ungroupedCollapsed: boolean,
  hasQuery: boolean,
  compact: boolean,
  statusCollapsedMap: Readonly<Record<string, boolean>> = {},
): {
  logicalRows: SidebarLogicalRow[];
  envIndexById: Map<string, number>;
  visibleEnvIds: string[];
  totalHeight: number;
} {
  const rows: SidebarLogicalRow[] = [];
  const indexMap = new Map<string, number>();
  const envIds: string[] = [];
  let top = 0;

  for (const bucket of visibleBuckets) {
    const group = bucket.group;
    const isCollapsedSetting = bucket.hideHeader
      ? false
      : group
        ? group.collapsed
        : bucket.key === UNGROUPED
          ? ungroupedCollapsed
          : Boolean(statusCollapsedMap[bucket.key]);
    const forceExpandForSearch = hasQuery && bucket.environments.length > 0;
    const collapsed = !compact && isCollapsedSetting && !forceExpandForSearch;

    if (!compact && !bucket.hideHeader) {
      rows.push({
        kind: 'group-header',
        key: `group:${bucket.key}`,
        bucketKey: bucket.key,
        group,
        title: bucket.title ?? group?.name ?? '未分组',
        count: bucket.environments.length,
        runningCount: bucket.runningCount,
        collapsed,
        allEnvs: bucket.allEnvironments,
        top,
        height: SIDEBAR_GROUP_HEADER_HEIGHT,
      });
      top += SIDEBAR_GROUP_HEADER_HEIGHT;
    }

    if (collapsed) continue;

    const rowHeight = compact ? SIDEBAR_COMPACT_ENV_ROW_HEIGHT : SIDEBAR_ENV_ROW_HEIGHT;
    for (const env of bucket.environments) {
      indexMap.set(env.id, rows.length);
      envIds.push(env.id);
      rows.push({
        kind: 'env',
        key: `env:${env.id}`,
        envId: env.id,
        env,
        bucketKey: bucket.key,
        groupId: group?.id,
        top,
        height: rowHeight,
      });
      top += rowHeight;
    }

    if (!compact && bucket.environments.length === 0) {
      rows.push({
        kind: 'empty-group',
        key: `empty:${bucket.key}`,
        bucketKey: bucket.key,
        groupId: group?.id,
        top,
        height: SIDEBAR_EMPTY_GROUP_HEIGHT,
      });
      top += SIDEBAR_EMPTY_GROUP_HEIGHT;
    }
  }

  return { logicalRows: rows, envIndexById: indexMap, visibleEnvIds: envIds, totalHeight: top };
}

function findFirstVisibleRowIndex(rows: readonly SidebarLogicalRow[], viewportTop: number): number {
  let lo = 0;
  let hi = rows.length - 1;
  let ans = rows.length;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const row = rows[mid]!;
    if (row.top + row.height > viewportTop) {
      ans = mid;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  return ans;
}

function findLastVisibleRowIndex(rows: readonly SidebarLogicalRow[], viewportBottom: number): number {
  let lo = 0;
  let hi = rows.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (rows[mid]!.top < viewportBottom) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}

export function computeVisibleRowIndices(
  logicalRows: readonly SidebarLogicalRow[],
  clampedScrollTop: number,
  effectiveViewportHeight: number,
  anchorEnvId: string | null,
  envIndexById: ReadonlyMap<string, number>,
): { startIdx: number; endIdx: number; indices: number[] } {
  if (logicalRows.length === 0) return { startIdx: 0, endIdx: -1, indices: [] };
  const firstVisible = findFirstVisibleRowIndex(logicalRows, clampedScrollTop);
  const lastVisible = findLastVisibleRowIndex(logicalRows, clampedScrollTop + effectiveViewportHeight);
  if (firstVisible > lastVisible) return { startIdx: 0, endIdx: -1, indices: [] };

  const startIdx = Math.max(0, firstVisible - SIDEBAR_OVERSCAN_ROWS);
  const endIdx = Math.min(logicalRows.length - 1, lastVisible + SIDEBAR_OVERSCAN_ROWS);
  const indices: number[] = [];
  for (let i = startIdx; i <= endIdx; i += 1) {
    indices.push(i);
  }

  // 最多额外保留 1 个当前键盘焦点或拖拽锚点行，保证视口外交互不断裂
  if (anchorEnvId) {
    const anchorIdx = envIndexById.get(anchorEnvId);
    if (anchorIdx !== undefined && (anchorIdx < startIdx || anchorIdx > endIdx)) {
      if (anchorIdx < startIdx) indices.unshift(anchorIdx);
      else indices.push(anchorIdx);
    }
  }

  return { startIdx, endIdx, indices };
}
