/**
 * 渲染层 IPC 类型再导出（运行时特权桥统一经 `@/lib/host-bridge` 的 `hostEnvApi` 获取，
 * 生产态不再暴露 `window.envApi`）。
 */
import type {
  EnvApi,
  EnvironmentThumbnailItem,
  OpenInspectorPayload,
  ShieldDockAnchor,
  SpaceLayoutMode,
  SplitViewportRects,
} from '@shared/types';

export type {
  EnvApi,
  EnvironmentThumbnailItem,
  OpenInspectorPayload,
  ShieldDockAnchor,
  SpaceLayoutMode,
  SplitViewportRects,
};
