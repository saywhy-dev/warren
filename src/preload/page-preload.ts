/**
 * 环境页（`WebContentsView`）的 preload —— 把主世界补成真 Chrome 的形状。
 *
 * 为什么要它：Electron 的 `window.chrome` 是**空对象**，而真 Chrome 有
 * `loadTimes` / `csi` / `app` 三个成员。`Object.keys(window.chrome).length === 0`
 * 是一条一眼就能命中的检测（两边实测见 `docs/CHROME-SHELL-PLAN.md` §2.7）。
 *
 * 只补 API 表面，**不伪造数值语义** —— 那三个函数的返回值是 Chrome 内部实现细节，
 * 深查一定露馅，本文件不追这个（记在该文档 §6 未决问题）。同理不做
 * `Function.prototype.toString` 那种全局覆盖：那比不补还显眼。
 *
 * 注入走 `contextBridge.executeInMainWorld`（官方 API）。**不要**改用 CDP 的
 * `Page.addScriptToEvaluateOnNewDocument` —— 那是自动化痕迹，得不偿失。
 * 实测：注入发生在 `document.readyState === 'loading'`，早于页面自己的脚本。
 */
import { contextBridge, ipcRenderer } from 'electron';

contextBridge.executeInMainWorld({
  func: () => {
    const target = window as Window & { chrome?: Record<string, unknown> };
    const chrome = target.chrome;
    // 真 Chrome 里这三个本来就有，别覆盖用户/页面自己的定义
    if (!chrome || 'csi' in chrome) return;

    const nav = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
    const sec = (ms: number | undefined) => (ms ?? 0) / 1000;

    Object.assign(chrome, {
      loadTimes: () => ({
        requestTime: sec(nav?.startTime),
        startLoadTime: sec(nav?.startTime),
        commitLoadTime: sec(nav?.responseStart),
        finishDocumentLoadTime: sec(nav?.domContentLoadedEventEnd),
        finishLoadTime: sec(nav?.loadEventEnd),
        firstPaintTime: 0,
        firstPaintAfterLoadTime: 0,
        navigationType: 'Other',
        wasFetchedViaSpdy: true,
        wasNpnNegotiated: true,
        npnNegotiatedProtocol: 'h2',
        wasAlternateProtocolAvailable: false,
        connectionInfo: 'h2',
      }),
      csi: () => ({
        onloadT: nav?.loadEventEnd ?? 0,
        startE: performance.timeOrigin / 1000 + performance.now() / 1000,
        pageT: performance.now() / 1000,
        tran: 15,
      }),
      app: {
        isInstalled: false,
        InstallState: { DISABLED: 'disabled', INSTALLED: 'installed', NOT_INSTALLED: 'not_installed' },
        RunningState: { CANNOT_RUN: 'cannot_run', READY_TO_RUN: 'ready_to_run', RUNNING: 'running' },
        getDetails: () => null,
        getIsInstalled: () => false,
      },
    });
  },
});

// ---------------------------------------------------------------------------
// F06 隔离零载荷编辑脏状态探针：
// - 仅运行于隔离 preload 上下文，绝不向主世界 window 挂任何变量或属性；
// - 仅监听编辑跃迁事件并发送无参数 ipcRenderer.send('page:edit-dirty')，
//   绝不读取或传输元素的 name / id / value / 按键字符或 HTML。
// ---------------------------------------------------------------------------
(() => {
  const EDIT_REPORT_THROTTLE_MS = 250;
  let lastReportedAt = -EDIT_REPORT_THROTTLE_MS;
  const EDIT_EVENTS: ReadonlyArray<'input' | 'change' | 'paste' | 'drop' | 'compositionend'> = [
    'input',
    'change',
    'paste',
    'drop',
    'compositionend',
  ];
  const NON_EDITABLE_INPUT_TYPES = new Set(['button', 'submit', 'reset', 'image']);

  const boundDocs = new WeakSet<Document>();
  const boundFrames = new WeakSet<HTMLIFrameElement>();
  const observedDocs = new WeakSet<Document>();

  function isEditableTarget(node: EventTarget | null): boolean {
    if (!node || typeof node !== 'object') return false;
    const ownerWin = (node as Node).ownerDocument?.defaultView as (Window & typeof globalThis) | null | undefined;
    const InputCtor =
      ownerWin?.HTMLInputElement ?? (typeof HTMLInputElement !== 'undefined' ? HTMLInputElement : undefined);
    const TextAreaCtor =
      ownerWin?.HTMLTextAreaElement ?? (typeof HTMLTextAreaElement !== 'undefined' ? HTMLTextAreaElement : undefined);
    const SelectCtor =
      ownerWin?.HTMLSelectElement ?? (typeof HTMLSelectElement !== 'undefined' ? HTMLSelectElement : undefined);
    const ElementCtor = ownerWin?.HTMLElement ?? (typeof HTMLElement !== 'undefined' ? HTMLElement : undefined);

    if (InputCtor && node instanceof InputCtor) {
      if (node.disabled || node.readOnly) return false;
      return !NON_EDITABLE_INPUT_TYPES.has(node.type);
    }
    if (TextAreaCtor && node instanceof TextAreaCtor) {
      return !node.disabled && !node.readOnly;
    }
    if (SelectCtor && node instanceof SelectCtor) {
      return !node.disabled;
    }
    if (ElementCtor && node instanceof ElementCtor && node.isContentEditable) {
      return node.getAttribute('aria-disabled') !== 'true';
    }
    return false;
  }

  function onEditEvent(event: Event): void {
    const target = typeof event.composedPath === 'function' ? (event.composedPath()[0] ?? event.target) : event.target;
    if (!isEditableTarget(target)) return;
    // 节流允许同一文档后续继续编辑时再次上报零载荷信号，推进主进程单调 editSeq
    const now =
      typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();
    if (now - lastReportedAt < EDIT_REPORT_THROTTLE_MS) return;
    lastReportedAt = now;
    try {
      ipcRenderer.send('page:edit-dirty');
    } catch {
      // 文档卸载或上下文销毁时静默忽略，不影响被控页
    }
  }

  function attachDocumentDirtyListeners(doc: Document): void {
    if (!boundDocs.has(doc)) {
      boundDocs.add(doc);
      for (const type of EDIT_EVENTS) {
        doc.addEventListener(type, onEditEvent, { capture: true, passive: true });
      }
    }
    if (typeof MutationObserver !== 'undefined' && !observedDocs.has(doc) && doc.documentElement) {
      observedDocs.add(doc);
      const observer = new MutationObserver((mutations) => {
        for (const mutation of mutations) {
          for (const added of mutation.addedNodes) {
            if (!added || added.nodeType !== 1) continue;
            const el = added as Element;
            if (el.tagName === 'IFRAME') {
              attachIframeDirtyListeners(el as HTMLIFrameElement);
            } else if (typeof el.querySelectorAll === 'function') {
              for (const nested of el.querySelectorAll('iframe')) {
                attachIframeDirtyListeners(nested);
              }
            }
          }
        }
      });
      observer.observe(doc.documentElement, { childList: true, subtree: true });
    }
    if (typeof doc.querySelectorAll === 'function') {
      for (const iframe of doc.querySelectorAll('iframe')) {
        attachIframeDirtyListeners(iframe);
      }
    }
  }

  function attachIframeDirtyListeners(iframe: HTMLIFrameElement): void {
    if (!boundFrames.has(iframe)) {
      boundFrames.add(iframe);
      iframe.addEventListener('load', () => {
        attachIframeDirtyListeners(iframe);
      });
    }
    try {
      const childDoc = iframe.contentDocument;
      if (childDoc) attachDocumentDirtyListeners(childDoc);
    } catch (err) {
      // 跨域 iframe 触发 SecurityError 属预期行为，跳过同源直绑
      const name = err && typeof err === 'object' && 'name' in err ? String((err as { name?: unknown }).name) : '';
      if (name !== 'SecurityError') {
        console.debug('[warren:page-preload] iframe listener skipped:', name || String(err));
      }
    }
  }

  if (typeof document !== 'undefined') {
    attachDocumentDirtyListeners(document);
    document.addEventListener('DOMContentLoaded', () => attachDocumentDirtyListeners(document), { once: true });
  } else {
    for (const type of EDIT_EVENTS) {
      window.addEventListener(type, onEditEvent, { capture: true, passive: true });
    }
  }
})();
