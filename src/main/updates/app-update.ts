/**
 * 应用更新：只读 GitHub Release，下载到 WARREN_HOME/updates 并校验 SHA256。
 * 不在进程还活着时替换 /Applications 里的自己。
 */
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, readFile, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { AppUpdateStatus } from '../../shared/types.ts';
import { isNewerVersion, pickDarwinArm64Release, type GitHubRelease } from './compare.ts';

const RELEASE_API = 'https://api.github.com/repos/saywhy-dev/warren/releases/latest';
const CHECKSUMS = 'SHA256SUMS.txt';

export class AppUpdate {
  #currentVersion: string;
  #updatesDir: string;
  #fetch: typeof fetch;
  #status: AppUpdateStatus;
  #checking?: Promise<AppUpdateStatus>;

  constructor(options: { currentVersion: string; updatesDir: string; fetch?: typeof fetch }) {
    this.#currentVersion = options.currentVersion;
    this.#updatesDir = options.updatesDir;
    this.#fetch = options.fetch ?? fetch;
    this.#status = { currentVersion: options.currentVersion, available: false };
  }

  status(): AppUpdateStatus {
    return this.#status;
  }

  async check(): Promise<AppUpdateStatus> {
    if (this.#checking) return this.#checking;
    this.#checking = this.#check().finally(() => {
      this.#checking = undefined;
    });
    return this.#checking;
  }

  async download(): Promise<AppUpdateStatus> {
    const latest = this.#status.latest;
    if (!latest?.sha256) {
      this.#status = { ...this.#status, error: '还没有可校验的更新包，先检查更新' };
      return this.#status;
    }
    await mkdir(this.#updatesDir, { recursive: true });
    const destination = path.join(this.#updatesDir, latest.zipName);
    const partial = `${destination}.partial`;
    try {
      const response = await this.#fetch(latest.zipUrl, { redirect: 'follow' });
      if (!response.ok || !response.body) throw new Error(`下载失败：HTTP ${response.status}`);
      await pipeline(response.body, createWriteStream(partial));
      const digest = createHash('sha256')
        .update(await readFile(partial))
        .digest('hex');
      if (digest !== latest.sha256) {
        await rm(partial, { force: true });
        throw new Error('下载的安装包 SHA256 与发布页不一致');
      }
      await rename(partial, destination);
      const info = await stat(destination);
      this.#status = {
        ...this.#status,
        downloaded: { path: destination, bytes: info.size },
        error: undefined,
      };
    } catch (error) {
      await rm(partial, { force: true }).catch(() => undefined);
      this.#status = { ...this.#status, error: (error as Error).message };
    }
    return this.#status;
  }

  async #check(): Promise<AppUpdateStatus> {
    try {
      const release = (await this.#getJson(RELEASE_API)) as GitHubRelease;
      const sumsAsset = (release.assets ?? []).find((item) => item.name === CHECKSUMS);
      const checksums = sumsAsset?.browser_download_url ? await this.#getText(sumsAsset.browser_download_url) : '';
      const latest = pickDarwinArm64Release(release, checksums);
      const available = Boolean(latest && isNewerVersion(this.#currentVersion, latest.version));
      this.#status = {
        currentVersion: this.#currentVersion,
        checkedAt: new Date().toISOString(),
        ...(latest ? { latest } : {}),
        available,
        ...(available && this.#status.downloaded?.path.endsWith(latest?.zipName ?? '\0')
          ? { downloaded: this.#status.downloaded }
          : {}),
      };
    } catch (error) {
      this.#status = {
        ...this.#status,
        checkedAt: new Date().toISOString(),
        available: false,
        error: (error as Error).message,
      };
    }
    return this.#status;
  }

  async #getJson(url: string): Promise<unknown> {
    const response = await this.#fetch(url, {
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'warren' },
    });
    if (!response.ok) throw new Error(`GitHub ${response.status}`);
    return response.json() as Promise<unknown>;
  }

  async #getText(url: string): Promise<string> {
    const response = await this.#fetch(url, { headers: { 'user-agent': 'warren' } });
    if (!response.ok) throw new Error(`校验文件下载失败：HTTP ${response.status}`);
    return response.text();
  }
}
