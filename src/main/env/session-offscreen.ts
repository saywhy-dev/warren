/**
 * 离屏并发读页（EphemeralReaderHandle）工厂：与目标环境共享 Session，
 * 绝不显示窗口、不抢焦点、不碰主窗口视图栈，并在 `close()` 中销毁渲染进程。
 */
import electron, { type BrowserWindow, type Session } from 'electron';
import type { EphemeralReaderHandle } from '../browser/ops/batch-reader.ts';
import { ignoreExpectedCleanupError } from '../../shared/expected-error.ts';

function requireElectronBrowserWindow(): typeof BrowserWindow {
  const raw: unknown = electron;
  if (typeof raw !== 'object' || raw === null) {
    throw new Error('electron runtime unavailable in current environment');
  }
  return (raw as typeof import('electron')).BrowserWindow;
}

export async function createOffscreenReaderPage(options: {
  session: Session;
  ensureNetworkSynced: () => Promise<void>;
  createOffscreenWindow?: (opts: Electron.BrowserWindowConstructorOptions) => BrowserWindow;
}): Promise<EphemeralReaderHandle> {
  const { session: ses, ensureNetworkSynced, createOffscreenWindow } = options;
  await ensureNetworkSynced();
  const winOpts: Electron.BrowserWindowConstructorOptions = {
    show: false,
    width: 1280,
    height: 800,
    focusable: false,
    skipTaskbar: true,
    webPreferences: {
      session: ses,
      offscreen: true,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  };
  const win = createOffscreenWindow ? createOffscreenWindow(winOpts) : new (requireElectronBrowserWindow())(winOpts);
  try {
    win.webContents.stopPainting?.();
  } catch (err) {
    ignoreExpectedCleanupError(err, 'already-destroyed', { context: 'session-offscreen:stopPainting' });
  }

  const load = async (url: string, timeoutMs: number): Promise<void> => {
    await ensureNetworkSynced();
    return new Promise((resolve, reject) => {
      if (win.isDestroyed()) {
        reject(new Error('offscreen reader window already destroyed'));
        return;
      }
      let settled = false;
      const done = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (!win.isDestroyed()) {
          win.webContents.off('did-finish-load', onDone);
          win.webContents.off('did-fail-load', onFail);
        }
        if (err) reject(err);
        else resolve();
      };
      const onDone = () => done();
      const onFail = (_e: unknown, code: number, desc: string, _failedUrl: string, isMainFrame: boolean) => {
        if (!isMainFrame || code === -3) return;
        done(new Error(`页面加载失败 (${code}): ${desc}`));
      };
      const timer = setTimeout(() => done(new Error(`页面加载超时 ${timeoutMs}ms: ${url}`)), timeoutMs);
      win.webContents.once('did-finish-load', onDone);
      win.webContents.on('did-fail-load', onFail);
      void win.loadURL(url).catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        if (!/ERR_ABORTED/i.test(msg)) done(err instanceof Error ? err : new Error(msg));
      });
    });
  };

  const client = {
    currentUrl: () => (win.isDestroyed() ? '' : win.webContents.getURL()),
    title: async () => (win.isDestroyed() ? '' : win.webContents.getTitle()),
    evaluate: async (fn: string, arg?: unknown) => {
      if (win.isDestroyed()) throw new Error('offscreen reader window destroyed');
      const expr = `(${fn})(${JSON.stringify(arg)})`;
      return win.webContents.executeJavaScript(expr, true);
    },
  };

  return {
    client,
    load,
    close: () => {
      if (!win.isDestroyed()) win.destroy();
    },
  };
}
