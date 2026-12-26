/**
 * 环境 Session 池化槽位管理、严格空白目录判定与 Fail-Closed 清洗器。
 *
 * Electron 45 无 BrowserContext 销毁 API，仅当全部重置/清理步骤均无非预期异常时，
 * 才允许将槽位回收入空闲池实现 FD O(1) 有界复用；任一步失败一律返回 `false` 交由上层删目录。
 */
import { randomUUID } from 'node:crypto';
import type { Session } from 'electron';
import { existsSync, readdirSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { demoPage } from '../demo-page.ts';
import { newTabPage } from '../newtab.ts';
import { isExpectedCleanupError } from '../../shared/expected-error.ts';
import type { Environment } from '../../shared/types.ts';

export interface PooledSessionSlot {
  storagePath: string;
  session: Session;
}

interface ModernExtensionsApi {
  getAllExtensions?: () => Array<{ id: string }>;
  removeExtension?: (extId: string) => void;
}

/**
 * 严格判定目标环境目录是否为空白：
 * 仅当目录不存在或目录内零条目时返回 `false`；凡存在任何文件/子目录（含 `Network/Cookies`、
 * `IndexedDB`、`Service Worker`、`WebStorage`、`SharedStorage`、`extensions/`）或无法读取时，
 * 一律返回 `true`，严禁被空闲池槽位替换覆写。
 */
export function hasPersistedSessionData(storagePath: string): boolean {
  if (!existsSync(storagePath)) return false;
  try {
    return readdirSync(storagePath).length > 0;
  } catch (err) {
    console.warn(
      `[session-pool] readdir failed (${storagePath}), treating as non-empty:`,
      err instanceof Error ? err.message : String(err),
    );
    return true;
  }
}

/** 基于 `basePath` 分配一个当前未被占用且不存在于磁盘的唯一槽位路径。 */
export function allocateUniqueSlotPath(basePath: string, isTaken: (candidate: string) => boolean): string {
  const dir = path.dirname(basePath);
  const stem = path.basename(basePath) || 'env';
  for (let i = 0; i < 64; i += 1) {
    const candidate = path.join(dir, `${stem}-${randomUUID().slice(0, 8)}`);
    if (!isTaken(candidate) && !existsSync(candidate)) {
      return candidate;
    }
  }
  throw Object.assign(new Error(`SESSION_COLLISION: 无法为 ${stem} 分配唯一 Session 槽位目录`), {
    code: 'SESSION_COLLISION',
  });
}

/**
 * 执行单步 Session 清理：仅放行 `already-closed` / `already-destroyed`，
 * 其余任何异常均记录告警并返回 `false`，禁止将脏 Session 放回空闲池。
 */
export async function runPoolCleanupStep(label: string, fn: () => unknown): Promise<boolean> {
  try {
    await fn();
    return true;
  } catch (err) {
    if (isExpectedCleanupError(err, 'already-closed') || isExpectedCleanupError(err, 'already-destroyed')) {
      return true;
    }
    console.warn(`[session-pool] ${label} failed:`, err instanceof Error ? err.message : String(err));
    return false;
  }
}

function collectExtensionRemoveOps(
  id: string,
  ses: Session,
): { ops: Array<{ label: string; fn: () => unknown }>; ok: boolean } {
  const modern = (ses as unknown as { extensions?: ModernExtensionsApi }).extensions;
  const legacy = ses as unknown as ModernExtensionsApi;
  const api =
    typeof modern?.getAllExtensions === 'function' && typeof modern?.removeExtension === 'function'
      ? modern
      : typeof legacy.getAllExtensions === 'function' && typeof legacy.removeExtension === 'function'
        ? legacy
        : undefined;
  if (!api) return { ops: [], ok: true };
  try {
    const loaded = api.getAllExtensions!();
    const ops = loaded.map((item) => ({
      label: `removeExtension:${id}:${item.id}`,
      fn: () => api.removeExtension?.(item.id),
    }));
    return { ops, ok: true };
  } catch (err) {
    if (isExpectedCleanupError(err, 'already-closed') || isExpectedCleanupError(err, 'already-destroyed')) {
      return { ops: [], ok: true };
    }
    console.warn(`[session-pool] getAllExtensions:${id} failed:`, err instanceof Error ? err.message : String(err));
    return { ops: [], ok: false };
  }
}

/**
 * 彻底清洗即将回收的 Session：
 * - 任一步清理失败（`already-closed` / `already-destroyed` 除外）均将 `allClean` 置 `false`；
 * - 保留 `clearStorageData` 失败抛出 `ENV_REMOVE_FAILED` 的契约；
 * - 优先走 Electron 45 `ses.extensions.*` API，缺失时回退兼容旧 API。
 */
export async function resetSessionForPool(options: {
  id: string;
  ses: Session;
  slotPath: string | undefined;
  purgeData: boolean;
  clearStorageData: () => Promise<void>;
}): Promise<boolean> {
  const { id, ses, slotPath, purgeData, clearStorageData } = options;
  let allClean = true;

  if (typeof ses.setCertificateVerifyProc === 'function') ses.setCertificateVerifyProc(null);
  if (typeof ses.setPermissionRequestHandler === 'function') {
    ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  }

  const prePurgeOps: Array<{ label: string; fn: () => unknown }> = [];
  if (typeof ses.setProxy === 'function') {
    prePurgeOps.push({
      label: `setProxy:${id}`,
      fn: () => ses.setProxy({ mode: 'direct' }),
    });
  }
  const extRemoval = collectExtensionRemoveOps(id, ses);
  if (!extRemoval.ok) allClean = false;
  prePurgeOps.push(...extRemoval.ops);

  for (const op of prePurgeOps) {
    const ok = await runPoolCleanupStep(op.label, op.fn);
    if (!ok) allClean = false;
  }

  const clearOps: Array<{ label: string; fn: () => unknown }> = [];
  if (typeof ses.closeAllConnections === 'function') {
    clearOps.push({ label: `closeAllConnections:${id}`, fn: () => ses.closeAllConnections() });
  }
  if (typeof ses.clearCache === 'function') {
    clearOps.push({ label: `clearCache:${id}`, fn: () => ses.clearCache() });
  }
  if (typeof ses.clearAuthCache === 'function') {
    clearOps.push({ label: `clearAuthCache:${id}`, fn: () => ses.clearAuthCache() });
  }
  for (const op of clearOps) {
    const ok = await runPoolCleanupStep(op.label, op.fn);
    if (!ok) allClean = false;
  }

  if (!purgeData) return false;
  await clearStorageData();

  const postPurgeOps: Array<{ label: string; fn: () => unknown }> = [];
  if (typeof ses.clearData === 'function') {
    postPurgeOps.push({ label: `clearData:${id}`, fn: () => ses.clearData() });
  }
  if (typeof ses.clearCodeCaches === 'function') {
    postPurgeOps.push({ label: `clearCodeCaches:${id}`, fn: () => ses.clearCodeCaches({}) });
  }
  if (typeof ses.clearHostResolverCache === 'function') {
    postPurgeOps.push({ label: `clearHostResolverCache:${id}`, fn: () => ses.clearHostResolverCache() });
  }
  if (slotPath) {
    postPurgeOps.push({
      label: `rmExtensions:${id}`,
      fn: () => rm(path.join(slotPath, 'extensions'), { recursive: true, force: true }),
    });
  }
  for (const op of postPurgeOps) {
    const ok = await runPoolCleanupStep(op.label, op.fn);
    if (!ok) allClean = false;
  }
  return allClean;
}

/** 空闲 Session 槽位池：所有出池操作均要求调用方传入实时归属与占用断言。 */
export class EnvSessionPool {
  #slots: PooledSessionSlot[] = [];

  takeExact(storagePath: string, canReuse: (slot: PooledSessionSlot) => boolean): PooledSessionSlot | undefined {
    const idx = this.#slots.findIndex((slot) => slot.storagePath === storagePath && canReuse(slot));
    if (idx < 0) return undefined;
    const [slot] = this.#slots.splice(idx, 1);
    return slot;
  }

  takeReusable(canReuse: (slot: PooledSessionSlot) => boolean): PooledSessionSlot | undefined {
    for (let i = this.#slots.length - 1; i >= 0; i -= 1) {
      const candidate = this.#slots[i]!;
      if (canReuse(candidate)) {
        this.#slots.splice(i, 1);
        return candidate;
      }
    }
    return undefined;
  }

  push(storagePath: string, session: Session): void {
    if (this.#slots.some((slot) => slot.session === session || slot.storagePath === storagePath)) return;
    this.#slots.push({ storagePath, session });
  }

  containsPath(storagePath: string): boolean {
    return this.#slots.some((slot) => slot.storagePath === storagePath);
  }
}

/**
 * 为环境解析或创建独占的 Session 与槽位路径：
 * - 优先精确回收同名空闲槽位，否则仅在目标目录严格为空时复用空闲槽位；
 * - 若 `createSession` 返回的实例已被另一个存活环境占用，绝不覆写归属，立即分配新唯一路径重试或 fail-closed 抛错。
 */
export function resolveSessionSlot(options: {
  id: string;
  storagePath: string;
  pool: EnvSessionPool;
  sessionToEnvId: WeakMap<Session, string>;
  isOccupiedByOther: (candidatePath: string) => boolean;
  createSession: (dir: string) => Session;
}): { session: Session; resolvedPath: string; slotRebound: boolean } {
  const { id, storagePath, pool, sessionToEnvId, isOccupiedByOther, createSession } = options;
  const canReuseSlot = (slot: PooledSessionSlot) =>
    !sessionToEnvId.has(slot.session) && !isOccupiedByOther(slot.storagePath);
  const exactSlot = pool.takeExact(storagePath, canReuseSlot);
  if (exactSlot) {
    return { session: exactSlot.session, resolvedPath: exactSlot.storagePath, slotRebound: false };
  }
  if (!hasPersistedSessionData(storagePath)) {
    const reusable = pool.takeReusable(canReuseSlot);
    if (reusable) {
      return { session: reusable.session, resolvedPath: reusable.storagePath, slotRebound: true };
    }
  }
  const created = createSession(storagePath);
  const owner = sessionToEnvId.get(created);
  if (!owner || owner === id) {
    return { session: created, resolvedPath: storagePath, slotRebound: false };
  }
  const freshPath = allocateUniqueSlotPath(
    storagePath,
    (candidate) => candidate === storagePath || pool.containsPath(candidate) || isOccupiedByOther(candidate),
  );
  const retrySession = createSession(freshPath);
  const retryOwner = sessionToEnvId.get(retrySession);
  if (retryOwner && retryOwner !== id) {
    throw Object.assign(
      new Error(`SESSION_COLLISION: session for ${id} collides with active environment ${retryOwner}`),
      { code: 'SESSION_COLLISION' },
    );
  }
  return { session: retrySession, resolvedPath: freshPath, slotRebound: true };
}

/**
 * 在每环境独占 Session 上挂载 `warren://newtab` 与 `warren://demo` 内置协议（不能挂在 defaultSession）。
 */
export function registerBuiltInSessionProtocol(ses: Session, getEnv: () => Environment | undefined): void {
  ses.protocol.handle('warren', (request) => {
    const url = new URL(request.url);
    if (url.hostname === 'newtab') {
      return new Response(newTabPage(getEnv()), {
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'x-content-type-options': 'nosniff',
          'cache-control': 'no-store',
        },
      });
    }
    if (url.hostname === 'demo') {
      const role = url.searchParams.get('role') === 'agent' ? 'agent' : 'person';
      const note = url.searchParams.get('note') ?? undefined;
      const checked = url.searchParams.get('checked') === '1';
      const done = url.searchParams.get('done') === '1' || checked;
      return new Response(demoPage({ role, environment: getEnv(), note, checked, done }), {
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'x-content-type-options': 'nosniff',
          'cache-control': 'no-store',
        },
      });
    }
    return new Response('not found', { status: 404 });
  });
}
