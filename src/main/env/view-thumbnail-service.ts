/**
 * 缩略图抓拍队列协调服务（零运行时 electron 依赖）：
 * 封装请求归一化/去重、原生窗口可见性硬门控、单帧超时/并发控制与抓拍前后目标代际双校验。
 */
import type { Tab, TabManager } from '../tabs.ts';
import type {
  EnvironmentThumbnailItem,
  PageKey,
  PreviewCaptureMode,
  PreviewPurpose,
  PreviewRequest,
  SpaceId,
  WindowSurfaceState,
} from '../../shared/types.ts';
import { SPACE_IDS, type EnvironmentSpaces } from './lifecycle.ts';
import {
  PreviewCaptureQueue,
  pageKeyId,
  type PreviewCaptureContext,
  type PreviewCaptureTask,
  type WindowSurfaceTargetLike,
} from './preview-capture-queue.ts';
import {
  isSamePageKey,
  matchesExpectedPageKey,
  resolvePreviewTarget,
  type TargetEnvSnapshot,
} from './target-resolver.ts';

const CAPTURE_THUMBNAIL_TIMEOUT_MS = 5_000;

export interface ViewThumbnailServiceDeps {
  getSpacesFor: (id: string) => EnvironmentSpaces | undefined;
  getAllSpacesEntries: () => ReadonlyArray<[string, EnvironmentSpaces]>;
  isAgentControlling: (id: string) => boolean;
  onSurfaceStateChange?: (state: WindowSurfaceState) => void;
  captureThumbnailTimeoutMs?: number;
  previewQueue?: PreviewCaptureQueue;
  windowTarget: WindowSurfaceTargetLike;
  attachWindowOnInit?: boolean;
}

function defaultSpaceFor(purpose: PreviewPurpose, expectedSpace?: SpaceId): SpaceId {
  return purpose === 'agent-task' ? 'agent' : (expectedSpace ?? 'person');
}

function buildHiddenItem(
  envId: string,
  space: SpaceId,
  purpose: PreviewPurpose,
  key?: PageKey,
): EnvironmentThumbnailItem {
  return {
    envId,
    space,
    ...(key ? { tabId: key.tabId, documentVersion: key.documentVersion, actualKey: key } : {}),
    capturedAt: Date.now(),
    skippedReason: 'WINDOW_HIDDEN',
    error: 'WINDOW_HIDDEN',
    purpose,
  };
}

function resolveLiveTab(mgr: TabManager | undefined, tabId: string): Tab | undefined {
  if (!mgr) return undefined;
  if (typeof mgr.peekTab === 'function') return mgr.peekTab(tabId);
  return mgr.activeId === tabId ? mgr.peekActive() : undefined;
}

function normalizeRequests(requests: ReadonlyArray<string | PreviewRequest>): PreviewRequest[] {
  const normalized: PreviewRequest[] = [];
  const seen = new Set<string>();
  for (const raw of requests) {
    const req: PreviewRequest =
      typeof raw === 'string'
        ? { envId: raw, purpose: 'workspace-current' }
        : { ...raw, purpose: raw.purpose ?? 'workspace-current' };
    const dedupeKey =
      typeof raw === 'string'
        ? req.envId
        : `${req.envId}|${req.purpose}|${req.expectedSpace ?? ''}|${req.expectedKey?.tabId ?? ''}|${req.expectedKey?.documentVersion ?? ''}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    normalized.push(req);
  }
  return normalized;
}

export class ViewThumbnailService {
  #deps: ViewThumbnailServiceDeps;
  #queue: PreviewCaptureQueue;

  constructor(deps: ViewThumbnailServiceDeps) {
    this.#deps = deps;
    const target = deps.windowTarget;
    this.#queue =
      deps.previewQueue ??
      new PreviewCaptureQueue({
        captureOne: (task, ctx) => this.#captureSingleThumbnail(task, ctx),
        captureTimeoutMs: deps.captureThumbnailTimeoutMs ?? CAPTURE_THUMBNAIL_TIMEOUT_MS,
        initialSurfaceState: {
          visible: !target.isDestroyed() && target.isVisible(),
          minimized: !target.isDestroyed() && target.isMinimized(),
          destroyed: target.isDestroyed(),
        },
        onSurfaceStateChange: (state) => this.#deps.onSurfaceStateChange?.(state),
      });
    if (!deps.previewQueue && deps.attachWindowOnInit) {
      this.#queue.attachWindow(target);
    }
  }

  get queue(): PreviewCaptureQueue {
    return this.#queue;
  }

  windowSurfaceState(): WindowSurfaceState {
    return this.#queue.surfaceState;
  }

  attachSurfaceWindow(win: WindowSurfaceTargetLike, options?: { startHidden?: boolean }): () => void {
    return this.#queue.attachWindow(win, options);
  }

  setVisibleKeys(keys: ReadonlyArray<PageKey>): void {
    this.#queue.setVisibleKeys(keys);
  }

  clearVisibleKeysFilter(): void {
    this.#queue.clearVisibleKeysFilter();
  }

  setSurfaceState(patch: Partial<WindowSurfaceState>): void {
    this.#queue.setSurfaceState(patch);
  }

  clearEnv(envId: string): void {
    this.#queue.clearEnv(envId);
  }

  dispose(): void {
    this.#queue.dispose();
  }

  /**
   * 按需抓拍运行中环境缩略图（委托 `PreviewCaptureQueue` 实施窗口可见性硬门控、单飞去重与全局并发 3）。
   * 空请求列表严格返回 `[]` 且 0 次 `capturePage`（绝不回退抓全部运行环境）。
   */
  async captureThumbnails(
    requests?: ReadonlyArray<string | PreviewRequest>,
    options?: { mode?: PreviewCaptureMode },
  ): Promise<EnvironmentThumbnailItem[]> {
    const mode: PreviewCaptureMode = options?.mode ?? 'auto-poll';
    if (!Array.isArray(requests) || requests.length === 0) {
      if (mode === 'auto-poll') this.#queue.setVisibleKeys([]);
      return [];
    }
    const normalized = normalizeRequests(requests);
    if (normalized.length === 0) return [];

    // 原生窗口不可见硬拦截：绝不触达 webContents.capturePage
    if (!this.#queue.surfaceVisible) {
      return normalized.map((req) => {
        const purpose: PreviewPurpose = req.purpose ?? 'workspace-current';
        return buildHiddenItem(req.envId, defaultSpaceFor(purpose, req.expectedSpace), purpose);
      });
    }

    const entryMap = new Map(this.#deps.getAllSpacesEntries());
    const results: Array<EnvironmentThumbnailItem | undefined> = [];
    const queued: Array<{ index: number; task: PreviewCaptureTask }> = [];

    for (let index = 0; index < normalized.length; index += 1) {
      const prepared = this.#prepareCaptureItem(normalized[index]!, entryMap);
      if ('item' in prepared) {
        results[index] = prepared.item;
      } else {
        queued.push({ index, task: prepared.task });
      }
    }

    await this.#flushQueuedTasks(queued, results, mode);
    return results.filter((item): item is EnvironmentThumbnailItem => item !== undefined);
  }

  #prepareCaptureItem(
    req: PreviewRequest,
    entryMap: ReadonlyMap<string, EnvironmentSpaces>,
  ): { item: EnvironmentThumbnailItem } | { task: PreviewCaptureTask } {
    const purpose: PreviewPurpose = req.purpose ?? 'workspace-current';
    const spaces = entryMap.get(req.envId);
    if (!spaces) {
      return {
        item: {
          envId: req.envId,
          space: defaultSpaceFor(purpose, req.expectedSpace),
          capturedAt: Date.now(),
          error: 'environment not running',
          purpose,
          targetAbsentReason: 'env-stopped',
        },
      };
    }
    const beforeTarget = resolvePreviewTarget(this.#targetEnvSnapshot(req.envId, spaces), purpose, {
      expectedSpace: req.expectedSpace,
      expectedKey: req.expectedKey,
    });
    if (beforeTarget.status === 'absent') {
      return {
        item: {
          envId: req.envId,
          space: beforeTarget.spaceId ?? defaultSpaceFor(purpose),
          capturedAt: Date.now(),
          purpose,
          targetAbsentReason: beforeTarget.reason,
          error: beforeTarget.reason,
        },
      };
    }
    const space = beforeTarget.key.spaceId;
    if (req.expectedKey && !matchesExpectedPageKey(beforeTarget.key, req.expectedKey)) {
      return {
        item: {
          envId: req.envId,
          space,
          tabId: beforeTarget.key.tabId,
          documentVersion: beforeTarget.key.documentVersion,
          actualKey: beforeTarget.key,
          capturedAt: Date.now(),
          purpose,
          error: 'TARGET_CHANGED',
        },
      };
    }
    const wc = resolveLiveTab(spaces[space], beforeTarget.key.tabId)?.webContents;
    if (!wc || wc.isDestroyed()) {
      return {
        item: {
          envId: req.envId,
          space,
          tabId: beforeTarget.key.tabId,
          documentVersion: beforeTarget.key.documentVersion,
          actualKey: beforeTarget.key,
          capturedAt: Date.now(),
          purpose,
          targetAbsentReason: 'target-destroyed',
          error: 'no active webContents',
        },
      };
    }
    return { task: { key: beforeTarget.key, purpose, request: req } };
  }

  async #flushQueuedTasks(
    queued: ReadonlyArray<{ index: number; task: PreviewCaptureTask }>,
    results: Array<EnvironmentThumbnailItem | undefined>,
    mode: PreviewCaptureMode,
  ): Promise<void> {
    if (queued.length === 0) {
      if (mode === 'auto-poll') this.#queue.setVisibleKeys([]);
      return;
    }
    const uniqueTasks: PreviewCaptureTask[] = [];
    const seenPageKeys = new Set<string>();
    for (const item of queued) {
      const keyId = pageKeyId(item.task.key);
      if (seenPageKeys.has(keyId)) continue;
      seenPageKeys.add(keyId);
      uniqueTasks.push(item.task);
    }
    if (mode === 'auto-poll') {
      this.#queue.setVisibleKeys(uniqueTasks.map((item) => item.key));
    }
    const captured = await this.#queue.captureBatch(uniqueTasks, { mode });
    const byKeyId = new Map<string, EnvironmentThumbnailItem>();
    for (let i = 0; i < uniqueTasks.length; i += 1) {
      const item = captured[i];
      if (item) byKeyId.set(pageKeyId(uniqueTasks[i]!.key), item);
    }
    for (const entry of queued) {
      const item = byKeyId.get(pageKeyId(entry.task.key));
      if (item) results[entry.index] = item;
    }
  }

  #shouldAbortCapture(ctx: PreviewCaptureContext): boolean {
    return ctx.isAbandoned() || ctx.signal.aborted || !this.#queue.surfaceVisible;
  }

  async #captureSingleThumbnail(
    task: PreviewCaptureTask,
    ctx: PreviewCaptureContext,
  ): Promise<EnvironmentThumbnailItem> {
    const req = task.request ?? { envId: task.key.envId, purpose: task.purpose ?? 'workspace-current' };
    const purpose: PreviewPurpose = task.purpose ?? req.purpose ?? 'workspace-current';
    const beforeKey = task.key;
    const space = beforeKey.spaceId;

    if (this.#shouldAbortCapture(ctx)) {
      return buildHiddenItem(beforeKey.envId, space, purpose, beforeKey);
    }
    const resolved = this.#resolveCaptureWebContents(beforeKey, req, purpose);
    if ('item' in resolved) return resolved.item;
    if (this.#shouldAbortCapture(ctx)) {
      return buildHiddenItem(beforeKey.envId, space, purpose, beforeKey);
    }

    try {
      const image = await resolved.wc.capturePage(undefined, { stayHidden: true });
      return this.#finalizeCaptureImage(beforeKey, req, purpose, resolved.wc, image);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.warn('[view-coordinator] captureThumbnail failed', beforeKey.envId, message);
      return {
        envId: beforeKey.envId,
        space,
        tabId: beforeKey.tabId,
        documentVersion: beforeKey.documentVersion,
        actualKey: beforeKey,
        capturedAt: Date.now(),
        purpose,
        error: message,
      };
    }
  }

  #resolveCaptureWebContents(
    beforeKey: PageKey,
    req: PreviewRequest,
    purpose: PreviewPurpose,
  ): { wc: Electron.WebContents } | { item: EnvironmentThumbnailItem } {
    const space = beforeKey.spaceId;
    const spaces = this.#deps.getSpacesFor(beforeKey.envId);
    const beforeTarget = resolvePreviewTarget(this.#targetEnvSnapshot(beforeKey.envId, spaces), purpose, {
      expectedSpace: req.expectedSpace,
      expectedKey: req.expectedKey,
    });
    if (beforeTarget.status === 'absent') {
      return {
        item: {
          envId: beforeKey.envId,
          space: beforeTarget.spaceId ?? space,
          capturedAt: Date.now(),
          purpose,
          targetAbsentReason: beforeTarget.reason,
          error: beforeTarget.reason,
        },
      };
    }
    if (!isSamePageKey(beforeKey, beforeTarget.key)) {
      return {
        item: {
          envId: beforeKey.envId,
          space: beforeTarget.key.spaceId,
          tabId: beforeTarget.key.tabId,
          documentVersion: beforeTarget.key.documentVersion,
          actualKey: beforeTarget.key,
          capturedAt: Date.now(),
          purpose,
          error: 'TARGET_CHANGED',
        },
      };
    }
    const wc = resolveLiveTab(spaces?.[space], beforeKey.tabId)?.webContents;
    if (!wc || wc.isDestroyed()) {
      return {
        item: {
          envId: beforeKey.envId,
          space,
          tabId: beforeKey.tabId,
          documentVersion: beforeKey.documentVersion,
          actualKey: beforeKey,
          capturedAt: Date.now(),
          purpose,
          targetAbsentReason: 'target-destroyed',
          error: 'no active webContents',
        },
      };
    }
    return { wc };
  }

  #finalizeCaptureImage(
    beforeKey: PageKey,
    req: PreviewRequest,
    purpose: PreviewPurpose,
    wc: Electron.WebContents,
    image: Electron.NativeImage,
  ): EnvironmentThumbnailItem {
    const space = beforeKey.spaceId;
    const afterSpaces = this.#deps.getSpacesFor(beforeKey.envId);
    const afterTarget = resolvePreviewTarget(this.#targetEnvSnapshot(beforeKey.envId, afterSpaces), purpose, {
      expectedSpace: req.expectedSpace,
      expectedKey: req.expectedKey,
    });
    if (afterTarget.status !== 'present' || !isSamePageKey(beforeKey, afterTarget.key)) {
      return {
        envId: beforeKey.envId,
        space,
        tabId: beforeKey.tabId,
        documentVersion: beforeKey.documentVersion,
        actualKey: afterTarget.status === 'present' ? afterTarget.key : beforeKey,
        capturedAt: Date.now(),
        purpose,
        error: 'TARGET_CHANGED',
      };
    }
    if (image.isEmpty()) {
      return {
        envId: beforeKey.envId,
        space,
        tabId: beforeKey.tabId,
        documentVersion: beforeKey.documentVersion,
        actualKey: beforeKey,
        title: afterTarget.title || wc.getTitle(),
        url: afterTarget.url || wc.getURL(),
        capturedAt: Date.now(),
        purpose,
        error: 'empty capture',
      };
    }
    const size = image.getSize();
    const resized = size.width > 480 ? image.resize({ width: 480 }) : image;
    return {
      envId: beforeKey.envId,
      space,
      dataUrl: resized.toDataURL(),
      capturedAt: Date.now(),
      tabId: beforeKey.tabId,
      documentVersion: beforeKey.documentVersion,
      actualKey: beforeKey,
      title: afterTarget.title || wc.getTitle(),
      url: afterTarget.url || wc.getURL(),
      purpose,
    };
  }

  #targetEnvSnapshot(envId: string, spaces: EnvironmentSpaces | undefined): TargetEnvSnapshot {
    if (!spaces) {
      return { envId, status: 'stopped', activeSpaceId: 'person', spaces: [] };
    }
    return {
      envId,
      status: 'running',
      activeSpaceId: spaces.active,
      spaces: SPACE_IDS.map((spaceId) => {
        const manager = spaces[spaceId];
        return {
          id: spaceId,
          label: spaceId === 'agent' ? 'Agent 空间' : '我的空间',
          owner: spaceId === 'agent' && this.#deps.isAgentControlling(envId) ? 'agent' : 'none',
          tabs: manager.list(),
          activeTabId: manager.activeId,
        };
      }),
    };
  }
}
