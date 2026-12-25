/**
 * Electron 运行时懒加载适配器与布局诊断快照构建（隔离 `EnvViewCoordinator` 与底层运行时细节）。
 */
import electron, { type BrowserWindow, type WebContents, type WebContentsView } from 'electron';
import path from 'node:path';
import type { BrowserController } from '../browser/controller.ts';
import type { BackgroundHostLike } from '../ui/background-host.ts';
import type { ControlOwner, SpaceId, ViewportRect } from '../../shared/types.ts';
import { SPACE_IDS, type EnvironmentSpaces } from './lifecycle.ts';
import type { WindowSurfaceTargetLike } from './preview-capture-queue.ts';

export function getElectronModule(): typeof import('electron') | undefined {
  const raw: unknown = electron;
  return typeof raw === 'object' && raw !== null ? (raw as typeof import('electron')) : undefined;
}

type BrowserControllerCtor = (typeof import('../browser/controller.ts'))['BrowserController'];
let browserControllerCtor: BrowserControllerCtor | undefined;
if (getElectronModule()) {
  void import('../browser/controller.ts')
    .then((mod) => {
      browserControllerCtor = mod.BrowserController;
    })
    .catch((err) => {
      console.warn(
        '[view-coordinator] preload BrowserController failed:',
        err instanceof Error ? err.message : String(err),
      );
    });
}

export function createRuntimeBrowserController(
  wc: WebContents,
  ctx: ConstructorParameters<typeof BrowserController>[1],
): BrowserController {
  if (!browserControllerCtor) throw new Error('BrowserController is not loaded in current runtime');
  return new browserControllerCtor(wc, ctx);
}

export function createLazyBackgroundHost(): BackgroundHostLike {
  let impl: BackgroundHostLike | undefined;
  let destroyed = false;
  const pending = new Map<WebContentsView, ViewportRect>();
  if (getElectronModule()) {
    void import('../ui/background-host.ts')
      .then(({ BackgroundHostWindow }) => {
        if (destroyed) return;
        impl = new BackgroundHostWindow();
        for (const [view, bounds] of pending) impl.attach(view, bounds);
        pending.clear();
      })
      .catch((err) => {
        console.warn(
          '[view-coordinator] load BackgroundHostWindow failed:',
          err instanceof Error ? err.message : String(err),
        );
      });
  }
  return {
    attach(view, bounds) {
      if (destroyed) return;
      if (impl) impl.attach(view, bounds);
      else pending.set(view, bounds);
    },
    setSize(view, bounds) {
      if (destroyed) return;
      if (impl) impl.setSize(view, bounds);
      else if (pending.has(view)) pending.set(view, bounds);
    },
    detach(view) {
      pending.delete(view);
      impl?.detach(view);
    },
    has(view) {
      return impl ? impl.has(view) : pending.has(view);
    },
    destroy() {
      destroyed = true;
      pending.clear();
      impl?.destroy();
    },
  };
}

export function createDefaultDockViewFactory(): () => WebContentsView {
  const el = getElectronModule();
  return () => {
    if (!el) throw new Error('WebContentsView unavailable outside Electron runtime');
    return new el.WebContentsView({
      webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false },
    });
  };
}

export function createDefaultSplitterViewFactory(): (() => WebContentsView) | undefined {
  const el = getElectronModule();
  if (!el) return undefined;
  return () =>
    new el.WebContentsView({
      webPreferences: {
        preload: path.join(typeof __dirname === 'string' ? __dirname : import.meta.dirname, 'splitter-preload.cjs'),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        backgroundThrottling: false,
      },
    });
}

export function createWindowSurfaceTarget(window: BrowserWindow): WindowSurfaceTargetLike {
  return {
    isVisible: () => (typeof window.isVisible === 'function' ? window.isVisible() : true),
    isMinimized: () => (typeof window.isMinimized === 'function' ? window.isMinimized() : false),
    isDestroyed: () => (typeof window.isDestroyed === 'function' ? window.isDestroyed() : false),
    on: (event, listener) => (window as unknown as WindowSurfaceTargetLike).on?.(event, listener),
    off: (event, listener) => {
      const winLike = window as unknown as WindowSurfaceTargetLike;
      if (typeof winLike.off === 'function') winLike.off(event, listener);
      else winLike.removeListener?.(event, listener);
    },
  };
}

export function buildViewLayoutSnapshot(input: {
  window: BrowserWindow;
  viewport: ViewportRect;
  selected?: string;
  entries: ReadonlyArray<[string, EnvironmentSpaces]>;
  activeSpace?: SpaceId;
  viewBounds?: unknown;
  viewVisible: boolean;
  devToolsOpen: boolean;
  telemetryWrite: { writes: number; ms: number };
  maxRunning: number;
  shieldAttached: boolean;
  owner: ControlOwner;
  selectedShowing: boolean;
}) {
  const allSpaces = input.entries.flatMap(([envId, spaces]) =>
    SPACE_IDS.map((space) => ({
      envId,
      space,
      showing: spaces[space].showing,
      attachedBelow: spaces[space].attachedBelow,
    })),
  );
  const entryMap = new Map(input.entries);
  return {
    viewport: input.viewport,
    selected: input.selected,
    viewBounds: input.viewBounds,
    showing: [...new Set(allSpaces.filter((item) => item.showing).map((item) => item.envId))],
    attachedBelow: [...new Set(allSpaces.filter((item) => item.attachedBelow).map((item) => item.envId))],
    focusedEnv:
      allSpaces.find((item) => entryMap.get(item.envId)?.[item.space].peekActive()?.webContents?.isFocused())?.envId ??
      (input.selected && input.selectedShowing ? input.selected : undefined),
    windowFocused: input.window.isFocused(),
    windowVisible: input.window.isVisible(),
    windowBounds: input.window.getBounds(),
    windowOpacity: input.window.getOpacity(),
    telemetryWrite: input.telemetryWrite,
    viewVisible: input.viewVisible,
    devToolsOpen: input.devToolsOpen,
    webContents: getElectronModule()?.webContents?.getAllWebContents().length ?? 0,
    running: input.entries.length,
    maxRunning: input.maxRunning,
    shieldAttached: input.shieldAttached,
    owner: input.owner,
    activeSpace: input.activeSpace,
    spaces: allSpaces,
  };
}
