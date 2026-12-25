import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { hostEnvApi } from '@/lib/host-bridge';
import { formatUiError } from '@/lib/labels';
import { openPluginPage, openSettings, subscribePluginSurfaceRequests } from '@/state/navigation-store';
import { syncSnapshotDocumentVersion } from '@/state/telemetry-store';
import { DEVTOOLS_RIGHT_SIZE } from '@shared/devtools-layout';
import type {
  DevToolsDockMode,
  DownloadItemInfo,
  SpaceId,
  SpaceLayoutMode,
  ViewportPresetId,
  ViewportRect,
} from '@shared/types';

export interface StagePagePrefs {
  envId: string;
  spaceId: SpaceId;
  zoom: number;
  preset: ViewportPresetId;
  devTools: { open: boolean; dock: DevToolsDockMode; size: number };
  hasActiveDownload: boolean;
}

interface UseStageSyncEffectsOptions {
  currentId?: string;
  activeRunId?: string;
  running: boolean;
  stageReplaced: boolean;
  activeSpaceId: SpaceId;
  activeTabId?: string;
  activeTabDocumentVersion?: number;
  navUrl?: string;
  currentUrl: string;
  spaceLayoutMode: SpaceLayoutMode;
  activePopoverKey: string | null;
  setActivePopoverKey: (key: string | null) => void;
  openPluginPopover: (
    pluginId: string,
    surfaceId: string,
    anchorRect?: ViewportRect,
    options?: { toggle?: boolean; width?: number; height?: number },
  ) => void;
  openInspectorPluginTab: (pluginId: string, surfaceId: string) => void;
}

const DEFAULT_DEVTOOLS_STATE = {
  open: false,
  dock: 'right' as DevToolsDockMode,
  size: DEVTOOLS_RIGHT_SIZE.default,
};

/**
 * 舞台状态同步 Hook：
 * 负责导航/缩放/视口/DevTools 偏好同步、downloadDeltaVersion 防回退竞态合并、悬停 URL 与浮窗上下文同步。
 */
export function useStageSyncEffects({
  currentId,
  activeRunId,
  running,
  stageReplaced,
  activeSpaceId,
  activeTabId,
  activeTabDocumentVersion,
  navUrl,
  currentUrl,
  spaceLayoutMode,
  activePopoverKey,
  setActivePopoverKey,
  openPluginPopover,
  openInspectorPluginTab,
}: UseStageSyncEffectsOptions) {
  const [pagePrefs, setPagePrefs] = useState<StagePagePrefs>();
  const [hoverTarget, setHoverTarget] = useState<{ envId: string; url: string }>({ envId: '', url: '' });

  useEffect(() => {
    return hostEnvApi.onTargetUrl((payload) => setHoverTarget(payload));
  }, []);

  const syncPagePrefs = useCallback(async () => {
    if (!currentId || !running) return;
    const [z, p, d, dl] = await Promise.all([
      hostEnvApi.getZoom(currentId, activeSpaceId),
      hostEnvApi.getViewportPreset(currentId, activeSpaceId),
      hostEnvApi.getDevToolsState(),
      hostEnvApi.downloads(currentId),
    ]).catch((err) => {
      console.warn('[stage] syncPagePrefs failed:', formatUiError(err));
      return [] as const;
    });
    if (!z || !p || !d || !dl) return;
    setPagePrefs({
      envId: currentId,
      spaceId: activeSpaceId,
      zoom: z.factor,
      preset: p.preset,
      devTools: d,
      hasActiveDownload: dl.some((item) => item.state === 'progressing'),
    });
  }, [currentId, running, activeSpaceId]);

  useEffect(() => {
    if (!currentId || !running || activeTabDocumentVersion === undefined) return;
    syncSnapshotDocumentVersion(currentId, activeSpaceId, activeTabId, activeTabDocumentVersion);
  }, [currentId, running, activeSpaceId, activeTabId, activeTabDocumentVersion]);

  useEffect(() => {
    if (!currentId || !running || stageReplaced) return;
    let cancelled = false;
    const downloadStates = new Map<string, DownloadItemInfo['state']>();
    let downloadDeltaVersion = 0;

    const applyDownloadList = (dl: DownloadItemInfo[], startVersion: number) => {
      if (downloadDeltaVersion === startVersion) {
        downloadStates.clear();
        for (const item of dl) downloadStates.set(item.downloadId, item.state);
      } else {
        for (const item of dl) {
          if (!downloadStates.has(item.downloadId)) {
            downloadStates.set(item.downloadId, item.state);
          }
        }
      }
      return [...downloadStates.values()].some((s) => s === 'progressing');
    };

    const pullPrefs = (withDownloads: boolean) => {
      const startVersion = downloadDeltaVersion;
      void Promise.all([
        hostEnvApi.getZoom(currentId, activeSpaceId),
        hostEnvApi.getViewportPreset(currentId, activeSpaceId),
        hostEnvApi.getDevToolsState(),
        withDownloads ? hostEnvApi.downloads(currentId) : Promise.resolve(null),
      ])
        .then(([z, p, d, dl]) => {
          if (cancelled) return;
          const nextActive = dl ? applyDownloadList(dl, startVersion) : undefined;
          setPagePrefs((prev) => ({
            envId: currentId,
            spaceId: activeSpaceId,
            zoom: z.factor,
            preset: p.preset,
            devTools: d,
            hasActiveDownload:
              nextActive ??
              (prev && prev.envId === currentId && prev.spaceId === activeSpaceId ? prev.hasActiveDownload : false),
          }));
        })
        .catch((err) => {
          if (!cancelled) console.warn('[stage] pullPrefs failed:', formatUiError(err));
        });
    };
    pullPrefs(true);
    const unsubDownload =
      typeof hostEnvApi.onDownloadDelta === 'function'
        ? hostEnvApi.onDownloadDelta((payload) => {
            const download = payload?.download;
            if (!download?.downloadId || download.envId !== currentId) return;
            downloadDeltaVersion += 1;
            downloadStates.set(download.downloadId, download.state);
            const hasActive = [...downloadStates.values()].some((s) => s === 'progressing');
            setPagePrefs((prev) =>
              prev && prev.envId === currentId && prev.spaceId === activeSpaceId
                ? { ...prev, hasActiveDownload: hasActive }
                : prev,
            );
          })
        : undefined;
    const unsub = hostEnvApi.onAppInvalidated((event) => {
      if (event.scope === 'pagePrefs' && (!event.envId || event.envId === currentId)) pullPrefs(false);
    });
    return () => {
      cancelled = true;
      unsubDownload?.();
      unsub();
    };
  }, [currentId, running, activeSpaceId, activeTabId, navUrl, stageReplaced]);

  useEffect(() => {
    const unsubDismissed = hostEnvApi.onPopoverDismissed((payload) => {
      if (payload.id === 'plugin-popover') setActivePopoverKey(null);
    });
    const unsubAction = hostEnvApi.onPopoverAction((event) => {
      if (event.id !== 'plugin-popover') return;
      if (event.action === 'toast') {
        const { kind, title, description } = event.payload;
        if (kind === 'error') toast.error(title, description ? { description } : undefined);
        else if (kind === 'info') toast.info(title, description ? { description } : undefined);
        else toast.success(title, description ? { description } : undefined);
      } else if (event.action === 'openPluginPage') {
        openPluginPage(event.payload.pluginId, event.payload.surfaceId);
      } else if (event.action === 'openInspectorTab') {
        openInspectorPluginTab(event.payload.pluginId, event.payload.surfaceId);
      } else if (event.action === 'openSettings') {
        openSettings(event.payload.section);
      }
    });
    return () => {
      unsubDismissed();
      unsubAction();
    };
  }, [openInspectorPluginTab, setActivePopoverKey]);

  useEffect(() => {
    return subscribePluginSurfaceRequests({
      onPopover: (req) =>
        openPluginPopover(req.pluginId, req.surfaceId, undefined, {
          width: req.width,
          height: req.height,
        }),
      onInspector: (req) => openInspectorPluginTab(req.pluginId, req.surfaceId),
    });
  }, [openPluginPopover, openInspectorPluginTab]);

  // 切入全屏设置页/插件页时自动收起悬空浮窗；环境/空间/URL/页面代际/布局变化时同步更新已打开的浮窗上下文
  useEffect(() => {
    if (stageReplaced) {
      void hostEnvApi.closePopover('plugin-popover');
      return;
    }
    if (!activePopoverKey) return;
    const syncedPageKey =
      currentId && activeTabId
        ? {
            envId: currentId,
            ...(activeRunId ? { runId: activeRunId } : {}),
            spaceId: activeSpaceId,
            tabId: activeTabId,
            documentVersion: activeTabDocumentVersion ?? 1,
          }
        : undefined;
    void hostEnvApi.updatePopover('plugin-popover', {
      props: {
        environmentId: currentId,
        space: activeSpaceId,
        url: currentUrl,
        ...(activeTabId ? { tabId: activeTabId } : {}),
        ...(activeTabDocumentVersion !== undefined ? { documentVersion: activeTabDocumentVersion } : {}),
        ...(syncedPageKey ? { pageKey: syncedPageKey } : {}),
        layoutMode: spaceLayoutMode,
      },
    });
  }, [
    stageReplaced,
    activePopoverKey,
    currentId,
    activeRunId,
    activeSpaceId,
    currentUrl,
    activeTabId,
    activeTabDocumentVersion,
    spaceLayoutMode,
  ]);

  const activePrefs =
    currentId && running && pagePrefs?.envId === currentId && pagePrefs.spaceId === activeSpaceId
      ? pagePrefs
      : undefined;

  return {
    pagePrefs,
    setPagePrefs,
    syncPagePrefs,
    hoverTarget,
    zoomFactor: activePrefs?.zoom ?? 1,
    viewportPreset: activePrefs?.preset ?? 'auto',
    devToolsState: activePrefs?.devTools ?? DEFAULT_DEVTOOLS_STATE,
    hasActiveDownload: activePrefs?.hasActiveDownload ?? false,
  };
}
