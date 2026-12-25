/**
 * 升级目标版本的已启用插件 `engines.warren` 兼容性预检（纯 Node，零顶层运行时 `import electron`）。
 *
 * 在安装 Warren 新版本前提前扫描当前已启用插件清单，复用 `plugins/compat.ts` 的 `satisfiesEngines`
 * 计算升级到 `targetVersion` 后将进入 `'incompatible'` 态的插件列表及中文原因。
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { AppUpdateIncompatiblePluginWarning } from '../../shared/types/settings.ts';
import { satisfiesEngines } from '../plugins/compat.ts';

export interface PluginCompatScanEntry {
  readonly id: string;
  readonly name?: string;
  readonly version?: string;
  readonly enabled: boolean;
  readonly dir: string;
  /** 可选：调用方已预读的原始 `package.json` 对象，避免重复读盘。 */
  readonly rawPkg?: unknown;
}

export interface FindIncompatiblePluginsOptions {
  readonly readRawPackage?: (dir: string) => Promise<unknown>;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function extractEnginesWarren(rawPkg: unknown): { ok: true; engineRange?: string } | { ok: false; reason: string } {
  const pkg = asRecord(rawPkg);
  if (!pkg) {
    return { ok: false, reason: 'package.json 格式非法，升级后兼容性未知' };
  }
  const warren = asRecord(pkg.warren);
  const engines = asRecord(warren?.engines) ?? asRecord(pkg.engines);
  if (!engines || engines.warren === undefined) {
    return { ok: true };
  }
  if (typeof engines.warren !== 'string') {
    return { ok: false, reason: 'engines.warren 字段非字符串区间，升级后兼容性未知' };
  }
  const trimmed = engines.warren.trim();
  return trimmed ? { ok: true, engineRange: trimmed } : { ok: true };
}

async function defaultReadRawPackage(dir: string): Promise<unknown> {
  const file = path.join(dir, 'package.json');
  const content = await readFile(file, 'utf8');
  return JSON.parse(content) as unknown;
}

/**
 * 扫描当前已安装且 `enabled` 的插件，返回升级到 `targetVersion` 后将不兼容的插件预警列表。
 */
export async function findIncompatiblePluginsForTarget(
  entries: ReadonlyArray<PluginCompatScanEntry>,
  targetVersion: string,
  options: FindIncompatiblePluginsOptions = {},
): Promise<AppUpdateIncompatiblePluginWarning[]> {
  const cleanTarget = targetVersion.trim();
  if (!cleanTarget) return [];
  const readRawPackage = options.readRawPackage ?? defaultReadRawPackage;
  const warnings: AppUpdateIncompatiblePluginWarning[] = [];

  for (const entry of entries) {
    if (!entry.enabled) continue;
    const displayName = entry.name?.trim() || entry.id;
    const displayVersion = entry.version?.trim() || '0.0.0';
    let rawPkg: unknown = entry.rawPkg;
    if (rawPkg === undefined) {
      try {
        rawPkg = await readRawPackage(entry.dir);
      } catch (error) {
        console.warn(`[app-update] 读取插件 ${entry.id} 清单失败:`, error instanceof Error ? error.message : error);
        warnings.push({
          id: entry.id,
          name: displayName,
          version: displayVersion,
          reason: '无法读取插件 package.json，升级后兼容性未知',
        });
        continue;
      }
    }

    const extracted = extractEnginesWarren(rawPkg);
    if (!extracted.ok) {
      warnings.push({
        id: entry.id,
        name: displayName,
        version: displayVersion,
        reason: extracted.reason,
      });
      continue;
    }

    if (extracted.engineRange && !satisfiesEngines(extracted.engineRange, cleanTarget)) {
      warnings.push({
        id: entry.id,
        name: displayName,
        version: displayVersion,
        engineRange: extracted.engineRange,
        reason: `插件要求 warren ${extracted.engineRange}，升级到 ${cleanTarget} 后将进入不兼容态`,
      });
    }
  }

  return warnings;
}
