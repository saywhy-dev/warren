/**
 * 只读探测插件安装源现在的版本。失败抛给调用方，调用方记一条空结果，不下载、不安装。
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parsePluginSource, type PluginSourceSpec } from '../plugins/source.ts';
import { gitRefIsPinned, isNewerVersion, type PluginUpdateCandidate } from './compare.ts';

export interface ProbeCommand {
  (file: string, args: string[], cwd?: string): Promise<string>;
}

export async function probePluginSource(
  source: string,
  installedVersion: string,
  run: ProbeCommand,
): Promise<PluginUpdateCandidate | undefined> {
  const spec = parsePluginSource(source);
  if (spec.kind === 'path') return probePath(spec, installedVersion);
  if (spec.kind === 'npm') return probeNpm(spec, installedVersion, run);
  if (!gitRefIsPinned(source)) return undefined;
  return probeGit(spec, installedVersion, run);
}

async function probePath(spec: PluginSourceSpec, installedVersion: string): Promise<PluginUpdateCandidate | undefined> {
  const file = path.join(path.resolve(spec.value), 'package.json');
  const raw = JSON.parse(await readFile(file, 'utf8')) as { version?: unknown };
  const version = typeof raw.version === 'string' ? raw.version : '';
  if (!isNewerVersion(installedVersion, version)) return undefined;
  return { version, resolved: path.resolve(spec.value) };
}

async function probeNpm(
  spec: PluginSourceSpec,
  installedVersion: string,
  run: ProbeCommand,
): Promise<PluginUpdateCandidate | undefined> {
  const output = await run('npm', ['view', '--json', '--', spec.value]);
  const parsed = JSON.parse(output) as { version?: unknown } | Array<{ version?: unknown }>;
  const item = Array.isArray(parsed) ? parsed[0] : parsed;
  const version = typeof item?.version === 'string' ? item.version : '';
  if (!isNewerVersion(installedVersion, version)) return undefined;
  return { version, resolved: `${spec.value}@${version}` };
}

async function probeGit(
  spec: PluginSourceSpec,
  installedVersion: string,
  run: ProbeCommand,
): Promise<PluginUpdateCandidate | undefined> {
  const value = spec.value;
  const hashAt = value.lastIndexOf('#');
  const repo = value.slice(0, hashAt);
  const rawRef = value.slice(hashAt + 1).trim();
  const pinnedCommit = /^[0-9a-f]{7,40}$/i.test(rawRef);
  if (pinnedCommit) return undefined;
  const tagName = rawRef.startsWith('refs/tags/') ? rawRef.slice('refs/tags/'.length) : rawRef;
  if (!tagName || rawRef.startsWith('refs/heads/') || !isNewerVersion(installedVersion, tagName)) return undefined;
  const queryRefs = rawRef.startsWith('refs/tags/')
    ? [rawRef, `${rawRef}^{}`]
    : [`refs/tags/${tagName}`, `refs/tags/${tagName}^{}`, `refs/heads/${tagName}`];
  const output = await run('git', ['ls-remote', '--', repo, ...queryRefs]);
  const entries = output
    .split(/\r?\n/)
    .map((line) => line.trim().split(/\s+/))
    .filter((parts): parts is [string, string] => parts.length >= 2 && /^[0-9a-f]{40}$/i.test(parts[0] ?? ''));
  const peeledTag = entries.find(([, fullRef]) => fullRef === `refs/tags/${tagName}^{}`);
  const directTag = entries.find(([, fullRef]) => fullRef === `refs/tags/${tagName}`);
  const tagCommit = peeledTag?.[0] ?? directTag?.[0];
  // 严格区分 refs/tags 与 refs/heads：仅存在同名分支时绝不视为 pinned tag
  if (!tagCommit) return undefined;
  return { version: tagName.replace(/^v/, ''), resolved: tagCommit };
}
