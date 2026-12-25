import electron, { type Session, type WebContents, type WebContentsView } from 'electron';
import type { X509Certificate } from 'node:crypto';
import path from 'node:path';
import { leafSignedByCa } from './domain/trusted-ca.ts';
import { loadUrlAfterNetworkSync } from './env/wake-sync.ts';
import type { EditDirtiness, SpaceId, TabState } from '../shared/types.ts';
import { validateNavigationUrl } from '../shared/validation.ts';

const PAGE_PRELOAD_PATH = path.join(
  typeof __dirname === 'string' ? __dirname : import.meta.dirname,
  'page-preload.cjs',
);

/** 视图缺省安全设置。和 Environment 原来的一致，不要在这里放松。 */
const VIEW_PREFERENCES = {
  contextIsolation: true,
  sandbox: true,
  nodeIntegration: false,
  webSecurity: true,
  // 默认允许 Chromium 对不可见后台标签降频省内存；当前可见或 Agent 持 lease 时由 TabManager 动态关闭降频。
  backgroundThrottling: true,
  // 环境页的 preload：补 window.chrome 的 API 表面，见该文件顶部注释
  preload: PAGE_PRELOAD_PATH,
} as const;

/**
 * 新标签的落地页。
 *
 * 走我们自己的 `warren://` scheme（主进程供给一张静态页），不是 `about:blank`：
 * 空白页在标签条上只剩一行「新标签页」，而这张页能说清「你在哪个环境里」。
 */
export const NEW_TAB_URL = 'warren://newtab';

/** 新标签页带上环境 id，那张静态页才知道自己该显示哪个环境的身份。 */
export function newTabUrl(environmentId: string): string {
  return `${NEW_TAB_URL}/?env=${encodeURIComponent(environmentId)}`;
}

/**
 * `setWindowOpenHandler` 的 `createWindow` 回调实参会多带这两个字段，
 * 但 Electron 的 d.ts 只声明了 `BrowserWindowConstructorOptions`。
 * 官方文档的 BrowserView 示例也是直接解构它们，所以这里显式收窄。
 */
export type CreateWindowOptions = Electron.BrowserWindowConstructorOptions & {
  webContents?: WebContents;
  webPreferences?: Electron.WebPreferences;
};

/**
 * 判断子帧 URL 与主框架 URL 是否跨源。
 * `about:blank` / `about:srcdoc` / `javascript:` 继承宿主同源；opaque origin（`'null'`）或解析失败时保守视为跨源。
 */
export function isCrossOriginSubframeUrl(mainUrl: string, frameUrl: string): boolean {
  if (!frameUrl || frameUrl === 'about:blank' || frameUrl === 'about:srcdoc' || frameUrl.startsWith('javascript:')) {
    return false;
  }
  if (!mainUrl || !URL.canParse(mainUrl) || !URL.canParse(frameUrl)) return true;
  const mainOrigin = new URL(mainUrl).origin;
  const frameOrigin = new URL(frameUrl).origin;
  if (frameOrigin === 'null' || mainOrigin === 'null') return true;
  return mainOrigin !== frameOrigin;
}

export type WebContentsViewConstructor = new (options?: Electron.WebContentsViewConstructorOptions) => WebContentsView;

export interface TabOptions {
  session: Session;
  space: SpaceId;
  shortRef?: string;
  openedBy?: 'human' | 'agent' | 'popup';
  /** 该环境额外信任的 CA 或动态解析器；用于每张 webContents 的证书兜底。 */
  trustedCa?: X509Certificate | (() => X509Certificate | undefined);
  /** `window.open` 场景下 Electron 已经建好的 guest，必须复用它 */
  webContents?: WebContents;
  webPreferences?: Electron.WebPreferences;
  url?: string;
  /** 初始主框架文档代际版本（默认 1；从休眠重建时延续单调递增）。 */
  documentVersion?: number;
  /** 初始编辑代际序号（默认 0；从休眠重建时延续单调递增）。 */
  editSeq?: number;
  /** 仅创建视图暂缓首跳导航（供唤醒期等待代理同步屏障完成）。 */
  deferLoad?: boolean;
  /** 导航前网络同步屏障（失败 fail-closed）。 */
  ensureNetworkSynced?: () => Promise<void>;
  /** 可选注入点：供无 Electron 单测构建真实 `Tab` 实例。 */
  viewCtor?: WebContentsViewConstructor;
}

/**
 * 一个标签：只持有 `WebContentsView` 和它的生命周期。
 * 顺序/激活在 `TabList`，事件接线和挂载在 `TabManager`。
 */
export class Tab {
  readonly id: string;
  readonly space: SpaceId;
  readonly shortRef?: string;
  readonly openedBy?: 'human' | 'agent' | 'popup';
  readonly view: WebContentsView;
  #createdAt = new Date().toISOString();
  #error?: string;
  #documentVersion: number;
  #editDirtiness: EditDirtiness = 'clean';
  #editSeq: number;
  #ensureNetworkSynced?: () => Promise<void>;

  constructor(id: string, options: TabOptions) {
    this.id = id;
    this.space = options.space;
    this.shortRef = options.shortRef;
    this.openedBy = options.openedBy;
    this.#documentVersion = options.documentVersion ?? 1;
    this.#editSeq = options.editSeq ?? 0;
    this.#ensureNetworkSynced = options.ensureNetworkSynced;
    // 传了 guest 就必须复用；自己新建会阻塞 opener 的同步 window.open
    // （见 docs/TAB-MODULE-PLAN.md §10 坑 2/3）
    const WebContentsViewCtor = options.viewCtor ?? electron.WebContentsView;
    this.view = options.webContents
      ? new WebContentsViewCtor({ webContents: options.webContents })
      : new WebContentsViewCtor({
          webPreferences: {
            ...VIEW_PREFERENCES,
            ...options.webPreferences,
            session: options.session,
          },
        });
    this.#wireCertificateTrust(options.trustedCa);
  }

  /**
   * Session 的 `setCertificateVerifyProc` 仍负责正常链路；这里再给每个 tab 装一层
   * `certificate-error`。原因是 Chromium 会把证书失败按域名缓存在网络服务里：
   * 环境先直连失败、之后才 bind 代理/CA 时，同一个 Session 重启后仍可能直接命中缓存。
   * 实测新 webContents 上的 `certificate-error` 能绕过该缓存；校验仍是同一张 CA 的验签，
   * 不是无脑放行。
   */
  #wireCertificateTrust(trustedCa?: X509Certificate | (() => X509Certificate | undefined)): void {
    if (!trustedCa) return;
    const wc = this.view.webContents;
    if (!wc || wc.isDestroyed()) return;
    const resolveCa = typeof trustedCa === 'function' ? trustedCa : () => trustedCa;
    wc.on('certificate-error', (event, _url, _error, certificate, callback) => {
      const currentCa = resolveCa();
      if (currentCa && leafSignedByCa(certificate.data, currentCa)) {
        event.preventDefault();
        callback(true);
      } else {
        callback(false);
      }
    });
  }

  /**
   * 页面自己调 `window.close()` 之后 `view.webContents` 会变成 `undefined`。
   * 所以每次访问都过这一层，不要直接摸 `view.webContents`。
   */
  get webContents(): WebContents | undefined {
    return this.view.webContents as WebContents | undefined;
  }

  /** 主框架加载失败 / 重新开始加载时由 `TabManager` 调。 */
  setLoadError(message?: string): void {
    this.#error = message;
  }

  get documentVersion(): number {
    return this.#documentVersion;
  }

  get editDirtiness(): EditDirtiness {
    return this.#editDirtiness;
  }

  get editSeq(): number {
    return this.#editSeq;
  }

  /** 标记当前文档存在未提交编辑（零载荷单向跃迁并递增编辑代际序号）。 */
  markEdited(): void {
    this.#editDirtiness = 'edited';
    this.#editSeq += 1;
  }

  /** 若当前为 clean 且无法确认无编辑（如探针异常或跨源子帧），升为 unknown 保守保护并递增编辑代际序号。 */
  markEditUnknown(): void {
    if (this.#editDirtiness === 'clean') {
      this.#editDirtiness = 'unknown';
      this.#editSeq += 1;
    }
  }

  /** 主框架完成新文档导航时重置为 clean（保持 editSeq 单调递增，避免代际撞车）。 */
  resetEditDirtiness(): void {
    this.#editDirtiness = 'clean';
  }

  /** 推进当前标签主框架文档代际版本（严格单调递增）。 */
  bumpDocumentVersion(): number {
    this.#documentVersion += 1;
    return this.#documentVersion;
  }

  get state(): TabState {
    const wc = this.webContents;
    const live = wc && !wc.isDestroyed() ? wc : undefined;
    return {
      id: this.id,
      space: this.space,
      ...(this.shortRef ? { shortRef: this.shortRef } : {}),
      ...(this.openedBy ? { openedBy: this.openedBy } : {}),
      title: live?.getTitle() ?? '',
      url: live?.getURL() ?? '',
      loading: live?.isLoading() ?? false,
      audible: live?.isCurrentlyAudible() ?? false,
      muted: live?.isAudioMuted() ?? false,
      error: this.#error,
      documentVersion: this.#documentVersion,
      editDirtiness: this.#editDirtiness,
      createdAt: this.#createdAt,
    };
  }

  setMuted(muted: boolean): void {
    const wc = this.webContents;
    if (!wc || wc.isDestroyed()) return;
    wc.setAudioMuted(muted);
  }

  /** 动态切换后台降频：当前显示或 Agent 持权时关掉，切走后台时重新打开。 */
  setBackgroundThrottling(enabled: boolean): void {
    const wc = this.webContents;
    if (!wc || wc.isDestroyed()) return;
    wc.setBackgroundThrottling(enabled);
  }

  /** 当前标签所属 Chromium 渲染进程的 OS PID（供内存归因使用）。 */
  get osProcessId(): number | undefined {
    const wc = this.webContents;
    if (!wc || wc.isDestroyed()) return undefined;
    const pid = wc.getOSProcessId();
    return Number.isInteger(pid) && pid > 0 ? pid : undefined;
  }

  loadURL(url: string): void {
    const safeUrl = validateNavigationUrl(url, { allowViewSource: true });
    const wc = this.webContents;
    if (!wc || wc.isDestroyed()) return;
    // 导航失败页面自己会显示错误页，不打断流程 —— 但**必须留痕**：
    // 静默失败最难查（内置页 / 插件页加载不了时表现就是「标签一片空白」）。
    // 等待网络同步异步返回后必须复检 isDestroyed，防等待期间标签被关抛 Object has been destroyed。
    loadUrlAfterNetworkSync(safeUrl, this.#ensureNetworkSynced, () => {
      if (wc.isDestroyed()) return Promise.resolve();
      return wc.loadURL(safeUrl);
    });
  }

  destroy(): void {
    const wc = this.webContents;
    if (!wc || wc.isDestroyed()) return;
    wc.close();
  }
}
