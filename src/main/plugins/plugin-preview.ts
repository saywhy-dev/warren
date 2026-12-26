/**
 * 第三方/本地/Git 插件源装前零副作用预览与 `git:` Tag 重指（SHA 漂移）守卫（纯 Node，零 electron import）。
 *
 * - `previewPluginSource` 在 `withPluginLock` 锁外将源解包至独立 `.staging` 目录提取摘要、权限与信任层级，
 *   并在 `finally` 中无条件删除临时目录（零落盘污染）；
 * - `detectGitTagMove` 校验同名 `git:` 来源的 40 位 commit SHA 是否发生静默重指。
 */
import path from 'node:path';
import { tierOf } from '../../shared/permissions.ts';
import type { PluginSourcePreview, PluginTrustTier } from '../../shared/types.ts';
import { evaluatePluginCompatibility } from './compat.ts';
import { hashPluginDir, readRawPluginPackageAt } from './installer-fs.ts';
import { readOfficialArchiveSpec } from './official-catalog.ts';
import { needsUserConfirmation } from './package.ts';
import type { PluginState } from './registry.ts';
import { cleanupPreparedPlugin, parsePluginSource, preparePluginSource } from './source.ts';

const FULL_GIT_SHA_RE = /^[0-9a-f]{40}$/i;

function isFullGitSha(value: string | undefined): boolean {
  return typeof value === 'string' && FULL_GIT_SHA_RE.test(value.trim());
}

function extractGitRef(source: string): string | undefined {
  if (!source.startsWith('git:')) return undefined;
  const value = source.slice(4);
  const hashAt = value.lastIndexOf('#');
  if (hashAt < 0) return undefined;
  const ref = value.slice(hashAt + 1).trim();
  if (!ref) return undefined;
  return ref.startsWith('refs/tags/') ? ref.slice('refs/tags/'.length) : ref;
}

/** 归一化 `git:` 来源键，消除 `file://` 与 `refs/tags/` 等价别名差异。 */
export function canonicalizeGitSourceKey(source: string): string | undefined {
  if (!source.startsWith('git:')) return undefined;
  const value = source.slice(4).trim();
  const hashAt = value.lastIndexOf('#');
  const rawRepo = (hashAt >= 0 ? value.slice(0, hashAt) : value).trim();
  const rawRef = hashAt >= 0 ? value.slice(hashAt + 1).trim() : '';
  if (!rawRepo) return undefined;
  let normRepo = rawRepo;
  if (normRepo.startsWith('file://')) {
    try {
      const parsed = new URL(normRepo);
      normRepo = decodeURIComponent(parsed.pathname);
    } catch {
      normRepo = normRepo.slice('file://'.length);
    }
  }
  if (normRepo.startsWith('/')) {
    normRepo = path.posix.normalize(normRepo);
  }
  normRepo = normRepo.replace(/\/+$/, '');
  const normRef = rawRef.startsWith('refs/tags/') ? rawRef.slice('refs/tags/'.length) : rawRef;
  return normRef ? `git:${normRepo}#${normRef}` : `git:${normRepo}`;
}

/**
 * 检测 `git:` 来源的 tag/ref 是否被上游静默重指到了不同的 commit SHA。
 * 仅当此前已记录 40 位 SHA、新解析也是 40 位 SHA、且两者不同时返回告警载荷。
 */
export function detectGitTagMove(
  prevInstall: { source?: string; resolved?: string } | undefined,
  nextSource: string,
  nextResolved: string,
): { previousSha: string; nextSha: string; ref?: string } | undefined {
  const nextKey = canonicalizeGitSourceKey(nextSource);
  const prevKey = prevInstall?.source ? canonicalizeGitSourceKey(prevInstall.source) : undefined;
  if (!nextKey || !prevKey || prevKey !== nextKey) return undefined;
  const prevSha = prevInstall?.resolved?.trim() ?? '';
  const nextSha = nextResolved.trim();
  if (!isFullGitSha(prevSha) || !isFullGitSha(nextSha)) return undefined;
  if (prevSha.toLowerCase() === nextSha.toLowerCase()) return undefined;
  const ref = extractGitRef(nextSource);
  return {
    previousSha: prevSha,
    nextSha,
    ...(ref ? { ref } : {}),
  };
}

function resolvePluginTrustTier(params: {
  source: string;
  devLinkPath?: string;
  officialSha256?: string;
  verifiedOfficial?: boolean;
}): PluginTrustTier {
  if (params.devLinkPath) return 'dev';
  if (params.verifiedOfficial && params.source.startsWith('official:') && params.officialSha256) {
    return 'official';
  }
  return 'third-party';
}

export interface PreviewSourceDeps {
  root: string;
  appVersion: string;
  officialCatalogDir?: string;
  getState: () => PluginState;
}

/** 零副作用预览任意插件安装源（`official:` / `path:` / `npm:` / `git:`）。 */
export async function previewPluginSource(source: string, deps: PreviewSourceDeps): Promise<PluginSourcePreview> {
  const trimmed = String(source ?? '').trim();
  const parsed = parsePluginSource(trimmed);
  let prepareOptions: {
    expectedSha256?: string;
    offline?: boolean;
    archivePath?: string;
    officialCatalogDir?: string;
  } = { officialCatalogDir: deps.officialCatalogDir };
  let verifiedOfficial = false;

  if (parsed.kind === 'official') {
    const spec = await readOfficialArchiveSpec(parsed.value, deps.officialCatalogDir);
    prepareOptions = {
      archivePath: spec.archivePath,
      expectedSha256: spec.sha256,
      offline: true,
      officialCatalogDir: spec.catalogDir,
    };
    verifiedOfficial = true;
  }

  const prepared = await preparePluginSource(trimmed, path.join(deps.root, '.staging'), prepareOptions);
  try {
    const pkg = prepared.package;
    const rawPkg = await readRawPluginPackageAt(prepared.dir);
    const compat = evaluatePluginCompatibility(rawPkg, deps.appVersion);
    const digest = await hashPluginDir(prepared.dir);
    const state = deps.getState();
    const existing = state.installs[pkg.id];
    const trustTier = resolvePluginTrustTier({
      source: prepared.source,
      officialSha256: prepared.officialSha256,
      verifiedOfficial: verifiedOfficial && Boolean(prepared.officialSha256),
    });
    const gitTagMoved = detectGitTagMove(existing, prepared.source, prepared.resolved);
    const deniedPermissions = pkg.permissions.filter((p) => tierOf(p) === 'denied');
    const confirmPermissions = needsUserConfirmation(pkg.permissions);

    return {
      id: pkg.id,
      name: pkg.name,
      version: pkg.version,
      apiVersion: pkg.apiVersion,
      packageName: pkg.packageName,
      ...(pkg.description ? { description: pkg.description } : {}),
      runtime: pkg.runtime,
      hasApp: Boolean(pkg.app),
      source: prepared.source,
      resolved: prepared.resolved,
      digest,
      trustTier,
      permissions: [...pkg.permissions],
      confirmPermissions,
      deniedPermissions,
      compatible: compat.compatible,
      ...(compat.reason ? { incompatibleReason: compat.reason } : {}),
      alreadyInstalled: Boolean(existing),
      ...(existing?.version ? { installedVersion: existing.version } : {}),
      ...(existing?.resolved ? { installedResolved: existing.resolved } : {}),
      ...(gitTagMoved ? { gitTagMoved } : {}),
    };
  } finally {
    await cleanupPreparedPlugin(prepared);
  }
}
