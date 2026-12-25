import { toast } from 'sonner';
import { hostEnvApi } from '@/lib/host-bridge';
import { formatUiError } from '@/lib/labels';
import { redactProxyUrl, redactUrl } from '@shared/redact';
import type { Environment, Group, OverlayFormValues } from '@shared/types';
import { GROUP_NAME_MAX } from '@shared/validation';

const UNGROUPED = '__ungrouped__';
const UNGROUPED_COLLAPSED_KEY = 'warren.sidebar.ungroupedCollapsed';
export const DEFAULT_SIDEBAR_VIEWPORT_HEIGHT = 640;
const SIDEBAR_OVERSCAN_ROWS = 6;
const SIDEBAR_GROUP_HEADER_HEIGHT = 32;
const SIDEBAR_ENV_ROW_HEIGHT = 48;
const SIDEBAR_COMPACT_ENV_ROW_HEIGHT = 44;
const SIDEBAR_EMPTY_GROUP_HEIGHT = 28;
export const DRAG_ENV_MIME = 'text/warren-env-id';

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

/** 单次 O(N) 遍历完成搜索过滤、分组分桶、组内排序与运行计数（彻底消灭 G × N 重复 filter）。 */
export function buildBucketsSinglePass(
  environments: readonly Environment[],
  groups: readonly Group[],
  query: string,
): { buckets: Bucket[]; runningTotal: number; matchedCount: number } {
  const lowerQuery = query.trim().toLowerCase();
  const hasQuery = lowerQuery.length > 0;
  const groupNameById = new Map<string, string>();
  const filteredByGroup = new Map<string, Environment[]>();
  const allByGroup = new Map<string, Environment[]>();
  const runningByGroup = new Map<string, number>();
  for (const group of groups) {
    groupNameById.set(group.id, group.name);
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
    if (list.length > 1) list.sort((a, b) => a.order - b.order);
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

  if (filteredOrphans.length > 1) filteredOrphans.sort((a, b) => a.order - b.order);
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

/** 扁平化逻辑行数组与精确偏移表：折叠分组直接跳过子项。 */
export function buildSidebarLogicalRows(
  visibleBuckets: readonly Bucket[],
  ungroupedCollapsed: boolean,
  hasQuery: boolean,
  compact: boolean,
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
    const isCollapsedSetting = group ? group.collapsed : ungroupedCollapsed;
    const forceExpandForSearch = hasQuery && bucket.environments.length > 0;
    const collapsed = !compact && isCollapsedSetting && !forceExpandForSearch;

    if (!compact) {
      rows.push({
        kind: 'group-header',
        key: `group:${bucket.key}`,
        bucketKey: bucket.key,
        group,
        title: group?.name ?? '未分组',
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
