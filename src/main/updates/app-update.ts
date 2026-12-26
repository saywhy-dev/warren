/**
 * 应用更新：只读 GitHub Release，流式下载到 WARREN_HOME/updates 并边写边校验 SHA-256、
 * 字节长度与 macOS 签名 Team ID。不在进程还活着时原地替换 /Applications 里的自己。
 */
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, open, readdir, rename, rm, stat, type FileHandle } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import type { Writable } from 'node:stream';
import { promisify } from 'node:util';
import { ignoreExpectedCleanupError } from '../../shared/expected-error.ts';
import type { AppUpdateStatus } from '../../shared/types.ts';
import {
  isNewerVersion,
  isPreviewReleaseName,
  pickDarwinArm64Release,
  verifyDarwinArm64AssetName,
  type GitHubRelease,
  type ReleaseChannel,
} from './compare.ts';

const execFileAsync = promisify(execFile);

const DEFAULT_RELEASE_API = 'https://api.github.com/repos/saywhy-dev/warren/releases/latest';
const CHECKSUMS = 'SHA256SUMS.txt';
const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;

export const DEFAULT_CHECK_TIMEOUT_MS = 15_000;
export const DEFAULT_DOWNLOAD_IDLE_TIMEOUT_MS = 30_000;
export const DEFAULT_DOWNLOAD_TOTAL_TIMEOUT_MS = 600_000;
const PROGRESS_THROTTLE_MS = 120;

export interface SignatureVerificationResult {
  readonly ok: boolean;
  readonly teamId?: string;
  readonly reason?: string;
}

export interface AppUpdateOptions {
  currentVersion: string;
  updatesDir: string;
  channel?: ReleaseChannel;
  isPackaged?: boolean;
  fetch?: typeof fetch;
  checkTimeoutMs?: number;
  idleTimeoutMs?: number;
  downloadTimeoutMs?: number;
  expectedTeamId?: string;
  releaseApiUrl?: string;
  resolveRunningTeamId?: () => Promise<string | undefined>;
  verifySignature?: (archivePath: string, expectedTeamId?: string) => Promise<SignatureVerificationResult>;
  createWriteStream?: (filePath: string) => Writable;
  onProgress?: (status: AppUpdateStatus) => void;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return String(error);
}

function parseContentLength(headerValue: string | null): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

function buildAbortError(message: string): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

async function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    throw signal.reason instanceof Error ? signal.reason : buildAbortError(String(signal.reason ?? '请求已中止'));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason instanceof Error ? signal.reason : buildAbortError(String(signal.reason ?? '请求已中止')));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

function writeChunkWithBackpressure(
  stream: Writable,
  chunk: Uint8Array,
  getStreamError: () => Error | undefined,
): Promise<void> | undefined {
  const existing = getStreamError();
  if (existing) return Promise.reject(existing);
  if (stream.write(chunk)) return undefined;
  return new Promise<void>((resolve, reject) => {
    const finish = (err?: Error) => {
      stream.off('drain', onDrain);
      stream.off('error', onError);
      stream.off('close', onClose);
      if (err) reject(err);
      else resolve();
    };
    const onDrain = () => finish(getStreamError());
    const onError = (err: Error) => finish(err);
    const onClose = () => finish(getStreamError() ?? new Error('写入流意外关闭'));
    stream.once('drain', onDrain);
    stream.once('error', onError);
    stream.once('close', onClose);
  });
}

function endWritable(stream: Writable, getStreamError: () => Error | undefined): Promise<void> {
  const existing = getStreamError();
  if (existing) return Promise.reject(existing);
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      stream.off('error', onError);
      stream.off('finish', onFinish);
      if (err) reject(err);
      else resolve();
    };
    const onError = (err: Error) => finish(err);
    const onFinish = () => finish(getStreamError());
    stream.once('error', onError);
    stream.once('finish', onFinish);
    stream.end();
  });
}

function extractTeamIdentifier(output: string): string | undefined {
  const teamMatch = /^TeamIdentifier=([^\s\r\n]+)$/m.exec(output);
  return teamMatch?.[1] && teamMatch[1] !== 'not set' ? teamMatch[1] : undefined;
}

function findRunningAppBundlePath(execPath = process.execPath): string | undefined {
  let current = path.resolve(execPath);
  for (;;) {
    if (current.endsWith('.app')) return current;
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

async function resolveRunningAppTeamId(): Promise<string | undefined> {
  if (process.platform !== 'darwin') return undefined;
  const appPath = findRunningAppBundlePath();
  if (!appPath) return undefined;
  try {
    const details = await execFileAsync('/usr/bin/codesign', ['-dv', '--verbose=2', appPath], { timeout: 15_000 });
    return extractTeamIdentifier(`${details.stdout}\n${details.stderr}`);
  } catch (error) {
    console.warn('[app-update] 读取当前运行应用 Team ID 失败:', errorMessage(error));
    return undefined;
  }
}

async function verifyMacZipSignature(
  archivePath: string,
  expectedTeamId?: string,
): Promise<SignatureVerificationResult> {
  if (process.platform !== 'darwin') {
    return { ok: false, reason: '仅支持在 macOS 上通过 codesign 校验安装包签名' };
  }
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'warren-update-sig-'));
  try {
    await execFileAsync('/usr/bin/ditto', ['-x', '-k', archivePath, tempDir], { timeout: 60_000 });
    const entries = await readdir(tempDir, { withFileTypes: true });
    const appEntry = entries.find((entry) => entry.isDirectory() && entry.name.endsWith('.app'));
    if (!appEntry) {
      return { ok: false, reason: '更新包内未找到 .app 应用目录' };
    }
    const appPath = path.join(tempDir, appEntry.name);
    await execFileAsync('/usr/bin/codesign', ['--verify', '--deep', '--strict', appPath], { timeout: 30_000 });
    const details = await execFileAsync('/usr/bin/codesign', ['-dv', '--verbose=2', appPath], { timeout: 30_000 });
    const teamId = extractTeamIdentifier(`${details.stdout}\n${details.stderr}`);
    if (expectedTeamId && teamId !== expectedTeamId) {
      return {
        ok: false,
        ...(teamId ? { teamId } : {}),
        reason: `签名 Team ID 不符：期望 ${expectedTeamId}，实际 ${teamId ?? '未设置'}`,
      };
    }
    return { ok: true, ...(teamId ? { teamId } : {}) };
  } catch (error) {
    return { ok: false, reason: errorMessage(error) };
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch((err) => {
      ignoreExpectedCleanupError(err, 'enoent', { context: 'app-update.verifyMacZipSignature.rmTemp' });
    });
  }
}

const MAX_REDIRECTS = 5;

/** 严禁更新包下载从 `https:` 降级重定向到明文 `http:`（回环地址亦不豁免）。 */
export function assertNoHttpsDowngrade(currentUrl: string, nextUrl: string): void {
  const from = new URL(currentUrl);
  const to = new URL(nextUrl);
  if (from.protocol === 'https:' && to.protocol === 'http:') {
    throw Object.assign(new Error(`下载更新包禁止 HTTPS→HTTP 协议降级重定向：${currentUrl} -> ${nextUrl}`), {
      code: 'UPDATE_PROTOCOL_DOWNGRADE',
    });
  }
}

function downloadViaNodeHttp(options: {
  url: string;
  signal: AbortSignal;
  onResponse: (contentLength: number | undefined) => Promise<void> | void;
  onChunk: (chunk: Uint8Array) => Promise<void>;
  redirectsLeft?: number;
}): Promise<void> {
  const { url, signal, onResponse, onChunk, redirectsLeft = MAX_REDIRECTS } = options;
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : buildAbortError('下载更新包已中止'));
      return;
    }
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch (error) {
      reject(error);
      return;
    }
    const client = parsed.protocol === 'https:' ? https : parsed.protocol === 'http:' ? http : undefined;
    if (!client) {
      reject(new Error(`不支持的下载协议：${parsed.protocol}`));
      return;
    }
    let settled = false;
    let activeRes: http.IncomingMessage | undefined;
    const finish = (err?: unknown) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve();
    };
    const req = client.request(
      parsed,
      {
        method: 'GET',
        headers: { 'user-agent': 'warren' },
      },
      (res) => {
        activeRes = res;
        const status = res.statusCode ?? 0;
        const location = res.headers.location;
        if (status >= 300 && status < 400 && location) {
          res.resume();
          if (redirectsLeft <= 0) {
            finish(new Error('下载重定向次数过多'));
            return;
          }
          const nextUrl = new URL(location, parsed).toString();
          try {
            assertNoHttpsDowngrade(parsed.toString(), nextUrl);
          } catch (err) {
            finish(err);
            return;
          }
          signal.removeEventListener('abort', onAbort);
          downloadViaNodeHttp({
            url: nextUrl,
            signal,
            onResponse,
            onChunk,
            redirectsLeft: redirectsLeft - 1,
          }).then(resolve, reject);
          return;
        }
        if (status < 200 || status >= 300) {
          res.resume();
          finish(new Error(`下载失败：HTTP ${status}`));
          return;
        }
        const headerLen = res.headers['content-length'];
        const rawLen = Array.isArray(headerLen) ? headerLen[0] : (headerLen ?? null);
        // 严格背压拉模式（for-await）：同一时刻内存中仅持有当前分块
        void (async () => {
          try {
            await onResponse(parseContentLength(rawLen));
            for await (const chunk of res) {
              if (signal.aborted) {
                throw signal.reason instanceof Error ? signal.reason : buildAbortError('下载更新包已中止');
              }
              await onChunk(chunk as Uint8Array);
            }
            finish();
          } catch (err) {
            res.destroy();
            finish(err);
          }
        })();
      },
    );
    const onAbort = () => {
      const reason = signal.reason instanceof Error ? signal.reason : buildAbortError('下载更新包已中止');
      req.destroy(reason);
      activeRes?.destroy(reason);
      finish(reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    req.on('error', (err) => finish(err));
    req.end();
  });
}

interface DownloadSessionState {
  partialCreated: boolean;
  moved: boolean;
  reader?: ReadableStreamDefaultReader<Uint8Array>;
  writeStream?: Writable;
  fileHandle?: FileHandle;
  streamError?: Error;
  expectedBytes?: number;
  hash: ReturnType<typeof createHash>;
  progressBytes: number;
  lastEmitAt: number;
}

export class AppUpdate {
  #currentVersion: string;
  #updatesDir: string;
  #channel: ReleaseChannel;
  #isPackaged: boolean;
  #fetch: typeof fetch;
  #hasCustomFetch: boolean;
  #checkTimeoutMs: number;
  #idleTimeoutMs: number;
  #downloadTimeoutMs: number;
  #expectedTeamId?: string;
  #releaseApiUrl: string;
  #resolveRunningTeamId: () => Promise<string | undefined>;
  #verifySignature?: (archivePath: string, expectedTeamId?: string) => Promise<SignatureVerificationResult>;
  #createWriteStream?: (filePath: string) => Writable;
  #onProgress?: (status: AppUpdateStatus) => void;
  #status: AppUpdateStatus;
  #checking?: Promise<AppUpdateStatus>;
  #checkGeneration = 0;
  #downloading?: Promise<AppUpdateStatus>;
  #downloadingZipName?: string;
  #downloadAbort?: AbortController;
  #downloadGeneration = 0;
  #downloadCancelled = false;

  constructor(options: AppUpdateOptions) {
    this.#currentVersion = options.currentVersion;
    this.#updatesDir = options.updatesDir;
    this.#channel = options.channel ?? 'stable';
    this.#isPackaged = options.isPackaged === true;
    this.#hasCustomFetch = Boolean(options.fetch);
    this.#fetch = options.fetch ?? fetch;
    this.#checkTimeoutMs = options.checkTimeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS;
    this.#idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_DOWNLOAD_IDLE_TIMEOUT_MS;
    this.#downloadTimeoutMs = options.downloadTimeoutMs ?? DEFAULT_DOWNLOAD_TOTAL_TIMEOUT_MS;
    const rawExpectedTeamId =
      options.expectedTeamId !== undefined ? options.expectedTeamId : process.env.WARREN_EXPECTED_TEAM_ID;
    this.#expectedTeamId = rawExpectedTeamId?.trim() || undefined;
    this.#releaseApiUrl = options.releaseApiUrl ?? DEFAULT_RELEASE_API;
    this.#resolveRunningTeamId = options.resolveRunningTeamId ?? resolveRunningAppTeamId;
    this.#verifySignature = options.verifySignature;
    this.#createWriteStream = options.createWriteStream;
    this.#onProgress = options.onProgress;
    this.#status = { currentVersion: options.currentVersion, channel: this.#channel, available: false };
  }

  status(): AppUpdateStatus {
    return this.#status;
  }

  async check(): Promise<AppUpdateStatus> {
    if (this.#checking) return this.#checking;
    const generation = ++this.#checkGeneration;
    const promise = this.#check(generation).finally(() => {
      if (this.#checkGeneration === generation) {
        this.#checking = undefined;
      }
    });
    this.#checking = promise;
    return promise;
  }

  cancelDownload(): AppUpdateStatus {
    const controller = this.#downloadAbort;
    if (!controller) return this.#status;
    this.#downloadCancelled = true;
    this.#downloadGeneration += 1;
    this.#downloadAbort = undefined;
    this.#downloading = undefined;
    this.#downloadingZipName = undefined;
    controller.abort(buildAbortError('已取消更新包下载'));
    this.#setStatus({
      ...this.#status,
      downloading: false,
      cancelled: true,
      error: undefined,
    });
    return this.#status;
  }

  async download(): Promise<AppUpdateStatus> {
    const latest = this.#status.latest;
    if (!latest?.sha256 || !SHA256_HEX_RE.test(latest.sha256)) {
      this.#setStatus({ ...this.#status, error: '还没有可校验的更新包，先检查更新' });
      return this.#status;
    }
    if (!verifyDarwinArm64AssetName(latest.zipName, this.#channel)) {
      this.#setStatus({ ...this.#status, error: `不支持或不允许的更新包文件名：${latest.zipName}` });
      return this.#status;
    }
    if (this.#channel === 'stable' && isPreviewReleaseName(latest.tag)) {
      this.#setStatus({ ...this.#status, error: '稳定版渠道拒绝下载预览版更新包' });
      return this.#status;
    }
    if (!isNewerVersion(this.#currentVersion, latest.version)) {
      this.#setStatus({ ...this.#status, error: `目标版本 ${latest.version} 不高于当前版本 ${this.#currentVersion}` });
      return this.#status;
    }
    if (this.#downloading && this.#downloadingZipName === latest.zipName) {
      return this.#downloading;
    }
    if (this.#downloading) {
      this.cancelDownload();
    }

    const generation = ++this.#downloadGeneration;
    const controller = new AbortController();
    this.#downloadAbort = controller;
    this.#downloadCancelled = false;
    this.#downloadingZipName = latest.zipName;

    const promise = this.#downloadStream(latest, controller, generation).finally(() => {
      if (this.#downloadGeneration === generation) {
        this.#downloadAbort = undefined;
        this.#downloading = undefined;
        this.#downloadingZipName = undefined;
      }
    });
    this.#downloading = promise;
    return promise;
  }

  #setStatus(next: AppUpdateStatus): void {
    this.#status = next;
    this.#onProgress?.(next);
  }

  #setDownloadingStatus(progressBytes: number, totalBytes: number | undefined): void {
    this.#setStatus({
      ...this.#status,
      downloading: true,
      cancelled: false,
      progressBytes,
      totalBytes,
      error: undefined,
    });
  }

  #throwIfAborted(signal: AbortSignal): void {
    if (!signal.aborted) return;
    throw signal.reason instanceof Error ? signal.reason : buildAbortError('下载更新包已中止');
  }

  #createIdleWatchdog(controller: AbortController): {
    touch: () => void;
    clear: () => void;
  } {
    let lastDataAt = Date.now();
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      const waitMs = Math.max(1, this.#idleTimeoutMs - (Date.now() - lastDataAt));
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        if (Date.now() - lastDataAt >= this.#idleTimeoutMs) {
          controller.abort(buildAbortError(`下载更新包空闲超时（${this.#idleTimeoutMs}ms 无数据）`));
          return;
        }
        schedule();
      }, waitMs);
    };
    schedule();
    return {
      touch: () => {
        lastDataAt = Date.now();
      },
      clear: () => {
        if (idleTimer) {
          clearTimeout(idleTimer);
          idleTimer = undefined;
        }
      },
    };
  }

  async #writeDownloadChunk(
    state: DownloadSessionState,
    value: Uint8Array,
    signal: AbortSignal,
    generation: number,
    onData: () => void,
  ): Promise<void> {
    this.#throwIfAborted(signal);
    if (state.streamError) throw state.streamError;
    if (!value || value.byteLength === 0) return;
    onData();
    state.hash.update(value);
    state.progressBytes += value.byteLength;
    if (state.fileHandle) {
      let offset = 0;
      while (offset < value.byteLength) {
        const { bytesWritten } = await state.fileHandle.write(value, offset, value.byteLength - offset);
        offset += bytesWritten;
      }
    } else if (state.writeStream) {
      const drainPromise = writeChunkWithBackpressure(state.writeStream, value, () => state.streamError);
      if (drainPromise) await drainPromise;
    }
    const now = Date.now();
    if (this.#downloadGeneration === generation && now - state.lastEmitAt >= PROGRESS_THROTTLE_MS) {
      state.lastEmitAt = now;
      this.#setDownloadingStatus(state.progressBytes, state.expectedBytes);
    }
  }

  async #initDownloadDestination(state: DownloadSessionState, partial: string): Promise<void> {
    if (this.#createWriteStream) {
      state.writeStream = this.#createWriteStream(partial);
      state.partialCreated = true;
      state.writeStream.on('error', (err) => {
        if (!state.streamError) state.streamError = err;
      });
      return;
    }
    state.fileHandle = await open(partial, 'w');
    state.partialCreated = true;
  }

  async #transferDownload(
    state: DownloadSessionState,
    url: string,
    partial: string,
    signal: AbortSignal,
    generation: number,
    onData: () => void,
  ): Promise<void> {
    const onResponse = async (len: number | undefined) => {
      state.expectedBytes = len;
      if (this.#downloadGeneration === generation) this.#setDownloadingStatus(0, state.expectedBytes);
      await this.#initDownloadDestination(state, partial);
    };
    const onChunk = (chunk: Uint8Array) => this.#writeDownloadChunk(state, chunk, signal, generation, onData);

    if (!this.#hasCustomFetch && !this.#createWriteStream) {
      await downloadViaNodeHttp({ url, signal, onResponse, onChunk });
      return;
    }
    const response = await raceWithAbort(this.#fetch(url, { redirect: 'follow', signal }), signal);
    if (!response.ok || !response.body) throw new Error(`下载失败：HTTP ${response.status}`);
    await onResponse(parseContentLength(response.headers.get('content-length')));
    state.reader = response.body.getReader();
    for (;;) {
      this.#throwIfAborted(signal);
      if (state.streamError) throw state.streamError;
      const { done, value } = await state.reader.read();
      this.#throwIfAborted(signal);
      if (done) break;
      await onChunk(value);
    }
  }

  async #closeDownloadDestination(state: DownloadSessionState): Promise<void> {
    if (state.fileHandle) {
      await state.fileHandle.close();
      state.fileHandle = undefined;
    } else if (state.writeStream) {
      await endWritable(state.writeStream, () => state.streamError);
      state.writeStream = undefined;
    }
  }

  async #verifyDownloadedArtifact(
    latest: NonNullable<AppUpdateStatus['latest']>,
    state: DownloadSessionState,
    partial: string,
    signal: AbortSignal,
  ): Promise<string | undefined> {
    if (state.expectedBytes !== undefined && state.progressBytes !== state.expectedBytes) {
      throw new Error(`下载字节数与 Content-Length 不一致：期望 ${state.expectedBytes}，实际 ${state.progressBytes}`);
    }
    const digest = state.hash.digest('hex').toLowerCase();
    if (digest !== latest.sha256!.toLowerCase()) {
      throw new Error('下载的安装包 SHA256 与发布页不一致');
    }
    if (
      !verifyDarwinArm64AssetName(latest.zipName, this.#channel) ||
      !isNewerVersion(this.#currentVersion, latest.version)
    ) {
      throw new Error('下载的更新包架构或版本校验未通过');
    }
    return this.#verifyArtifactSignature(partial, signal);
  }

  async #verifyArtifactSignature(partial: string, signal: AbortSignal): Promise<string | undefined> {
    const requireProdSig = process.platform === 'darwin' && this.#isPackaged && this.#channel === 'stable';
    if (!this.#verifySignature && !this.#expectedTeamId && !requireProdSig) return undefined;
    let requiredTeamId = this.#expectedTeamId;
    if (requireProdSig && !requiredTeamId) {
      const resolved = await raceWithAbort(this.#resolveRunningTeamId(), signal);
      const normalized = resolved?.trim();
      requiredTeamId = normalized && normalized !== 'not set' ? normalized : undefined;
      if (!requiredTeamId) {
        throw new Error(
          '生产稳定版更新校验失败：缺少预期 Apple Team ID，且无法从当前运行的签名应用包解析有效 TeamIdentifier',
        );
      }
    }
    const verifier = this.#verifySignature ?? verifyMacZipSignature;
    const sig = await raceWithAbort(verifier(partial, requiredTeamId), signal);
    if (!sig.ok) throw new Error(`安装包签名校验未通过：${sig.reason ?? '未知原因'}`);
    if (requiredTeamId && sig.teamId !== requiredTeamId) {
      throw new Error(`安装包签名 Team ID 不符：期望 ${requiredTeamId}，实际 ${sig.teamId ?? '未设置'}`);
    }
    return sig.teamId;
  }

  async #cleanupDownloadResources(state: DownloadSessionState, partial: string): Promise<string> {
    if (state.fileHandle) {
      await state.fileHandle.close().catch((err) => {
        ignoreExpectedCleanupError(err, 'already-closed', { context: 'app-update.closeHandle' });
      });
      state.fileHandle = undefined;
    }
    if (state.writeStream) {
      state.writeStream.destroy();
      state.writeStream = undefined;
    }
    if (state.reader) {
      await state.reader.cancel().catch((err) => {
        ignoreExpectedCleanupError(err, 'stream-aborted', { context: 'app-update.cancelReader' });
      });
      state.reader = undefined;
    }
    if (state.partialCreated && !state.moved) {
      try {
        await rm(partial, { force: true });
      } catch (rmErr) {
        return `；临时文件清理失败，残留路径：${partial}（${errorMessage(rmErr)}）`;
      }
    }
    return '';
  }

  async #downloadStream(
    latest: NonNullable<AppUpdateStatus['latest']>,
    controller: AbortController,
    generation: number,
  ): Promise<AppUpdateStatus> {
    const destination = path.join(this.#updatesDir, latest.zipName);
    const partial = `${destination}.part-${randomUUID()}`;
    const state: DownloadSessionState = {
      partialCreated: false,
      moved: false,
      hash: createHash('sha256'),
      progressBytes: 0,
      lastEmitAt: 0,
    };

    const onAbortCleanup = () => {
      if (state.reader) {
        void state.reader.cancel(controller.signal.reason).catch((err) => {
          ignoreExpectedCleanupError(err, 'stream-aborted', { context: 'app-update.onAbort.cancelReader' });
        });
      }
      if (state.writeStream) {
        const reason = controller.signal.reason instanceof Error ? controller.signal.reason : undefined;
        state.writeStream.destroy(reason);
      }
    };
    controller.signal.addEventListener('abort', onAbortCleanup, { once: true });

    const totalTimer = setTimeout(() => {
      controller.abort(buildAbortError(`下载更新包超时（超过总时长 ${this.#downloadTimeoutMs}ms）`));
    }, this.#downloadTimeoutMs);
    const idle = this.#createIdleWatchdog(controller);

    this.#setDownloadingStatus(0, undefined);

    try {
      await mkdir(this.#updatesDir, { recursive: true });
      await this.#transferDownload(state, latest.zipUrl, partial, controller.signal, generation, idle.touch);
      idle.clear();
      await this.#closeDownloadDestination(state);
      this.#throwIfAborted(controller.signal);

      const verifiedTeamId = await this.#verifyDownloadedArtifact(latest, state, partial, controller.signal);
      if (controller.signal.aborted || this.#downloadGeneration !== generation) {
        throw buildAbortError('已取消更新包下载');
      }

      await rename(partial, destination);
      state.moved = true;
      const info = await stat(destination);

      if (this.#downloadGeneration === generation) {
        this.#setStatus({
          ...this.#status,
          downloading: false,
          cancelled: false,
          progressBytes: state.progressBytes,
          totalBytes: state.expectedBytes ?? info.size,
          downloaded: {
            path: destination,
            bytes: info.size,
            sha256: latest.sha256!.toLowerCase(),
            ...(verifiedTeamId ? { verifiedTeamId } : {}),
          },
          error: undefined,
        });
      }
    } catch (error) {
      const cleanupResidualMessage = await this.#cleanupDownloadResources(state, partial);
      if (this.#downloadGeneration === generation) {
        const msg = `${errorMessage(error)}${cleanupResidualMessage}`;
        this.#setStatus({
          ...this.#status,
          downloading: false,
          cancelled: this.#downloadCancelled && !cleanupResidualMessage,
          error: this.#downloadCancelled && !cleanupResidualMessage ? undefined : msg,
        });
      } else if (cleanupResidualMessage && !this.#status.error) {
        this.#setStatus({
          ...this.#status,
          error: `已取消的下载未能清理临时文件${cleanupResidualMessage}`,
        });
      }
    } finally {
      controller.signal.removeEventListener('abort', onAbortCleanup);
      idle.clear();
      clearTimeout(totalTimer);
      const residual = await this.#cleanupDownloadResources(state, partial);
      if (residual && this.#downloadGeneration === generation && !this.#status.error?.includes(partial)) {
        this.#setStatus({
          ...this.#status,
          error: `${this.#status.error ?? ''}${residual.replace(/^；/, this.#status.error ? '；' : '')}`,
        });
      }
    }

    return this.#status;
  }

  async #check(generation: number): Promise<AppUpdateStatus> {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(buildAbortError(`检查更新超时（${this.#checkTimeoutMs}ms）`));
    }, this.#checkTimeoutMs);
    try {
      const release = (await this.#getJson(this.#releaseApiUrl, controller.signal)) as GitHubRelease;
      const sumsAsset = (release.assets ?? []).find((item) => item.name === CHECKSUMS);
      const checksums = sumsAsset?.browser_download_url
        ? await this.#getText(sumsAsset.browser_download_url, controller.signal)
        : '';
      const latest = pickDarwinArm64Release(release, checksums, { channel: this.#channel });
      const available = Boolean(latest && isNewerVersion(this.#currentVersion, latest.version));
      if (this.#checkGeneration === generation) {
        const keepDownloaded =
          available && latest && this.#status.downloaded?.path.endsWith(latest.zipName)
            ? this.#status.downloaded
            : undefined;
        this.#setStatus({
          ...this.#status,
          currentVersion: this.#currentVersion,
          channel: this.#channel,
          checkedAt: new Date().toISOString(),
          latest,
          available,
          downloaded: keepDownloaded,
          error: undefined,
        });
      }
    } catch (error) {
      if (this.#checkGeneration === generation) {
        this.#setStatus({
          ...this.#status,
          currentVersion: this.#currentVersion,
          channel: this.#channel,
          checkedAt: new Date().toISOString(),
          available: false,
          error: errorMessage(error),
        });
      }
    } finally {
      clearTimeout(timer);
    }
    return this.#status;
  }

  async #getJson(url: string, signal: AbortSignal): Promise<unknown> {
    const response = await raceWithAbort(
      this.#fetch(url, {
        headers: { accept: 'application/vnd.github+json', 'user-agent': 'warren' },
        signal,
      }),
      signal,
    );
    if (!response.ok) throw new Error(`GitHub ${response.status}`);
    return raceWithAbort(response.json() as Promise<unknown>, signal);
  }

  async #getText(url: string, signal: AbortSignal): Promise<string> {
    const response = await raceWithAbort(this.#fetch(url, { headers: { 'user-agent': 'warren' }, signal }), signal);
    if (!response.ok) throw new Error(`校验文件下载失败：HTTP ${response.status}`);
    return raceWithAbort(response.text(), signal);
  }
}
