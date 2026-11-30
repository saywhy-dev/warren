/**
 * 更新比较的纯函数。不 import electron，也不发请求，所以 node --test 能直接加载。
 */

export const UPDATE_INTERVALS_MS = {
  off: 0,
  '6h': 6 * 60 * 60 * 1000,
  '24h': 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
} as const;

export type UpdateInterval = keyof typeof UPDATE_INTERVALS_MS;

export const UPDATE_INTERVALS = Object.keys(UPDATE_INTERVALS_MS) as UpdateInterval[];

export function isUpdateInterval(value: unknown): value is UpdateInterval {
  return typeof value === 'string' && (UPDATE_INTERVALS as readonly string[]).includes(value);
}

/** 只比 x.y.z。带前缀 v、后缀构建号的都先截掉；解不出来就当没有更新。 */
export function isNewerVersion(current: string, latest: string): boolean {
  const left = parseVersion(current);
  const right = parseVersion(latest);
  if (!left || !right) return false;
  for (let index = 0; index < 3; index += 1) {
    const a = left[index] ?? 0;
    const b = right[index] ?? 0;
    if (a !== b) return b > a;
  }
  return false;
}

function parseVersion(value: string): [number, number, number] | undefined {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(value.trim());
  if (!match) return undefined;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export interface GitHubReleaseAsset {
  name?: string;
  browser_download_url?: string;
}

export interface GitHubRelease {
  tag_name?: string;
  draft?: boolean;
  prerelease?: boolean;
  assets?: GitHubReleaseAsset[];
}

export interface AppRelease {
  version: string;
  tag: string;
  zipName: string;
  zipUrl: string;
  sha256?: string;
}

/** 从 GitHub latest release 里挑 darwin-arm64 的 zip。草稿、预发布、没有 zip 都当没有可用更新。 */
export function pickDarwinArm64Release(release: GitHubRelease, checksums?: string): AppRelease | undefined {
  if (release.draft || release.prerelease) return undefined;
  const tag = typeof release.tag_name === 'string' ? release.tag_name.trim() : '';
  const version = parseVersion(tag);
  if (!tag || !version) return undefined;
  const asset = (release.assets ?? []).find(
    (item) =>
      typeof item.name === 'string' && /^Warren-darwin-arm64-.+\.zip$/.test(item.name) && item.browser_download_url,
  );
  if (!asset?.name || !asset.browser_download_url) return undefined;
  return {
    version: version.join('.'),
    tag,
    zipName: asset.name,
    zipUrl: asset.browser_download_url,
    ...(checksums ? { sha256: sha256For(checksums, asset.name) } : {}),
  };
}

export function sha256For(checksums: string, fileName: string): string | undefined {
  for (const line of checksums.split(/\r?\n/)) {
    const match = /^([a-f0-9]{64})\s+(\S+)$/i.exec(line.trim());
    if (match && match[2] === fileName) return match[1]!.toLowerCase();
  }
  return undefined;
}

export interface PluginUpdateCandidate {
  version: string;
  resolved: string;
}

/**
 * git 来源只有写了明确的 tag / commit 才比较。
 * 没有 ref、或者是一个分支名，都不报更新：浮动分支每次拉都会变，不是一个版本。
 */
export function gitRefIsPinned(source: string): boolean {
  if (!source.startsWith('git:')) return false;
  const value = source.slice(4);
  const hashAt = value.lastIndexOf('#');
  if (hashAt < 0) return false;
  const ref = value.slice(hashAt + 1).trim();
  if (!ref || ref.startsWith('-')) return false;
  if (/^(?:refs\/)?heads\//.test(ref)) return false;
  if (/^[0-9a-f]{7,40}$/i.test(ref)) return true;
  return /^v?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(ref);
}
