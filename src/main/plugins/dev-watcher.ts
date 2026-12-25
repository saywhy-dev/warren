/**
 * 本地开发插件稳态文件监听器（PC3，基于 `chokidar` v4 纯 JS 零原生模块）。
 *
 * 架构红线：
 * - 严格限主进程 `src/main/plugins/` 导入，严禁进入 `src/renderer/**`、`src/shared/**` 或 `bin/**`；
 * - 零静态 `electron` 导入，可直接由 `node --test` 单测；
 * - 使用 `followSymlinks: false` 与 `awaitWriteFinish` 消除编辑器/打包器原子写半写报错；
 * - 区分纯前端/样式改动（仅递增 `devRev` 热刷挂载面，worker PID 不变）与后端/清单改动（串行无损 `reload`）。
 */
import chokidar, { type FSWatcher } from 'chokidar';
import path from 'node:path';
import { ignoreExpectedCleanupError } from '../../shared/expected-error.ts';

export interface DevWatchMeta {
  appEntry?: string;
  backendEntries?: string[];
  styles?: string[];
}

export interface DevWatcherCallbacks {
  onFrontendChange: (pluginId: string, devRev: string, changedPaths: string[]) => void;
  onBackendChange: (pluginId: string, changedPaths: string[]) => void;
  onError?: (pluginId: string, error: unknown) => void;
}

const IGNORED_DIRS = new Set(['node_modules', '.git']);
const IGNORED_FILE_RE = /\.(?:db|db-wal|db-shm|sqlite|sqlite3|tmp|swp|swo|map)$/i;
const FRONTEND_ASSET_EXT_RE = /\.(?:css|svg|png|jpg|jpeg|webp|woff2|woff|ttf|otf)$/i;
const FRONTEND_SOURCE_RE = /^src\/app\.(?:tsx|ts|jsx|js)$/;
const COALESCE_DELAY_MS = 40;

function normalizeRelPosix(input: string): string {
  return input
    .replace(/\\/g, '/')
    .replace(/^(?:\.\/)+/, '')
    .replace(/^\/+/, '');
}

/** 判断相对路径是否属于应被 `chokidar` 忽略的临时/依赖/数据库文件。 */
export function shouldIgnoreDevPath(rootDir: string, targetPath: string): boolean {
  const rel = path.relative(rootDir, targetPath);
  if (!rel || rel === '.') return false;
  if (rel.startsWith('..') || path.isAbsolute(rel)) return false;
  const posix = normalizeRelPosix(rel);
  const segments = posix.split('/').filter(Boolean);
  if (segments.some((seg) => IGNORED_DIRS.has(seg))) return true;
  const base = segments[segments.length - 1] ?? '';
  if (!base) return false;
  if (base === '.DS_Store' || base.endsWith('~') || base.startsWith('.#')) return true;
  if (IGNORED_FILE_RE.test(base)) return true;
  return false;
}

/**
 * 分类开发目录变更：仅纯样式、`src/app.{ts,tsx,js,jsx}`、`src/ui/**`、`ui/**`（非后端引用模块）、
 * 前端 `app` 入口（且非后端入口）及静态资源走无重启热刷新。
 * `package.json`、`SKILL.md`、`references/**`、`lib/**` 与后端入口一律触发 worker 重载。
 */
export function isFrontendOnlyChange(relPath: string, meta: DevWatchMeta): boolean {
  const rel = normalizeRelPosix(relPath);
  if (!rel) return false;
  if (rel === 'package.json' || rel === 'SKILL.md' || rel.startsWith('references/') || rel.startsWith('lib/')) {
    return false;
  }
  const backendSet = new Set((meta.backendEntries ?? []).map(normalizeRelPosix).filter(Boolean));
  if (backendSet.has(rel)) return false;
  const styleSet = new Set((meta.styles ?? []).map(normalizeRelPosix).filter(Boolean));
  if (styleSet.has(rel)) return true;
  if (FRONTEND_SOURCE_RE.test(rel) || rel.startsWith('src/ui/')) return true;
  if (rel.startsWith('ui/')) {
    return FRONTEND_ASSET_EXT_RE.test(rel) || !backendSet.has(rel);
  }
  const appNorm = meta.appEntry ? normalizeRelPosix(meta.appEntry) : '';
  if (appNorm && rel === appNorm) return true;
  if (FRONTEND_ASSET_EXT_RE.test(rel)) return true;
  return false;
}

interface ActiveWatch {
  dir: string;
  meta: DevWatchMeta;
  watcher: FSWatcher;
  timer?: ReturnType<typeof setTimeout>;
  pendingPaths: Set<string>;
  pendingBackend: boolean;
}

export class PluginDevWatcher {
  #callbacks: DevWatcherCallbacks;
  #watches = new Map<string, ActiveWatch>();
  #watchGen = new Map<string, number>();
  #closed = false;
  #seq = 0;

  constructor(callbacks: DevWatcherCallbacks) {
    this.#callbacks = callbacks;
  }

  /** 为插件分配一个新的 `dev-<seq>` 内存版本号（用于 `/_v/<devRev>/` 精确失效）。 */
  nextDevRev(): string {
    this.#seq += 1;
    return `dev-${this.#seq}`;
  }

  isWatching(pluginId: string): boolean {
    return this.#watches.has(pluginId);
  }

  watchedDirOf(pluginId: string): string | undefined {
    return this.#watches.get(pluginId)?.dir;
  }

  async watch(pluginId: string, devDir: string, meta: DevWatchMeta = {}): Promise<void> {
    if (this.#closed) return;
    const gen = (this.#watchGen.get(pluginId) ?? 0) + 1;
    this.#watchGen.set(pluginId, gen);
    await this.#closeEntry(pluginId);
    if (this.#closed || this.#watchGen.get(pluginId) !== gen) return;
    const resolvedDir = path.resolve(devDir);
    const watcher = chokidar.watch(resolvedDir, {
      ignoreInitial: true,
      followSymlinks: false,
      awaitWriteFinish: {
        stabilityThreshold: 120,
        pollInterval: 40,
      },
      ignored: (targetPath) => shouldIgnoreDevPath(resolvedDir, targetPath),
    });

    if (this.#closed || this.#watchGen.get(pluginId) !== gen) {
      await watcher.close().catch((error) => {
        ignoreExpectedCleanupError(error, 'already-closed', { context: `devWatcher.abort:${pluginId}` });
      });
      return;
    }

    const entry: ActiveWatch = {
      dir: resolvedDir,
      meta: { ...meta },
      watcher,
      pendingPaths: new Set(),
      pendingBackend: false,
    };

    const scheduleFlush = (filePath: string) => {
      if (this.#watches.get(pluginId) !== entry) return;
      const rel = normalizeRelPosix(path.relative(resolvedDir, filePath));
      if (!rel || rel.startsWith('..')) return;
      entry.pendingPaths.add(rel);
      if (!isFrontendOnlyChange(rel, entry.meta)) {
        entry.pendingBackend = true;
      }
      if (entry.timer) clearTimeout(entry.timer);
      entry.timer = setTimeout(() => {
        entry.timer = undefined;
        if (this.#watches.get(pluginId) !== entry) return;
        const paths = [...entry.pendingPaths];
        const needsBackendReload = entry.pendingBackend;
        entry.pendingPaths.clear();
        entry.pendingBackend = false;
        if (paths.length === 0) return;
        if (needsBackendReload) {
          this.#callbacks.onBackendChange(pluginId, paths);
        } else {
          const rev = this.nextDevRev();
          this.#callbacks.onFrontendChange(pluginId, rev, paths);
        }
      }, COALESCE_DELAY_MS);
      entry.timer.unref?.();
    };

    watcher.on('add', scheduleFlush);
    watcher.on('change', scheduleFlush);
    watcher.on('unlink', scheduleFlush);
    watcher.on('error', (error) => {
      this.#callbacks.onError?.(pluginId, error);
    });

    this.#watches.set(pluginId, entry);
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      watcher.once('ready', done);
      // 兜底防止异常文件系统下 ready 永不触发
      const guard = setTimeout(done, 3_000);
      guard.unref?.();
    });
  }

  /** 更新已监听插件的清单元数据（例如 `reload` 后声明了新的 `app` / `styles`）。 */
  updateMeta(pluginId: string, meta: DevWatchMeta): void {
    const entry = this.#watches.get(pluginId);
    if (!entry) return;
    entry.meta = { ...meta };
  }

  async #closeEntry(pluginId: string): Promise<void> {
    const entry = this.#watches.get(pluginId);
    if (!entry) return;
    this.#watches.delete(pluginId);
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
    entry.pendingPaths.clear();
    await entry.watcher.close().catch((error) => {
      ignoreExpectedCleanupError(error, 'already-closed', { context: `devWatcher.close:${pluginId}` });
    });
  }

  async unwatch(pluginId: string): Promise<void> {
    this.#watchGen.set(pluginId, (this.#watchGen.get(pluginId) ?? 0) + 1);
    await this.#closeEntry(pluginId);
  }

  async closeAll(): Promise<void> {
    this.#closed = true;
    const allIds = new Set([...this.#watches.keys(), ...this.#watchGen.keys()]);
    for (const id of allIds) {
      this.#watchGen.set(id, (this.#watchGen.get(id) ?? 0) + 1);
    }
    const ids = [...this.#watches.keys()];
    await Promise.allSettled(ids.map((id) => this.#closeEntry(id)));
  }
}
