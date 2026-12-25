/**
 * 插件版本与 API 兼容性守卫（纯 Node，零顶层运行时 `import electron`）。
 *
 * - `satisfiesEngines`：使用标准 SemVer 2.0 校验 `engines.warren`（支持 `>=` / `^` / `~` / `x` / `*` / 空格 AND 组合），
 *   非法 range fail-closed 返回 `false`；
 * - `evaluatePluginCompatibility`：统一核验 `apiVersion === '4'` 与 `engines.warren`；
 * - `buildIncompatiblePluginStub`：为不兼容已装插件生成安全存根（UI 保留卡片供检查更新/卸载，
 *   但绝不进入 `listSkillEntries`、绝不启动 worker/前端 app、绝不签发 `capabilityToken`）。
 */
import semver from 'semver';
import type { InstalledPlugin, PluginRuntime, PluginTrustTier } from '../../shared/types.ts';
import type { PluginState } from './registry.ts';

const COMPAT_PLUGIN_API_VERSION = '4' as const;

export interface PluginCompatResult {
  readonly compatible: boolean;
  readonly reason?: string;
  readonly apiVersion?: string;
  readonly engineRange?: string;
}

/**
 * 校验 `engines.warren` 区间是否满足 `appVersion`。
 * 非法 range 或非法版本号一律 fail-closed 返回 `false`。
 */
export function satisfiesEngines(range: string | undefined, appVersion: string): boolean {
  if (range === undefined || range.trim() === '' || range.trim() === '*') return true;
  const trimmedRange = range.trim();
  const validRange = semver.validRange(trimmedRange);
  if (!validRange) return false;
  const cleanVersion = semver.valid(appVersion.trim());
  if (!cleanVersion) return false;
  return semver.satisfies(cleanVersion, validRange, { includePrerelease: false });
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

/** 评估原始 `package.json` 对象与当前宿主版本是否兼容。 */
export function evaluatePluginCompatibility(rawPkg: unknown, appVersion: string): PluginCompatResult {
  const pkg = asRecord(rawPkg);
  if (!pkg) {
    return { compatible: false, reason: 'package.json 格式非法，无法评估兼容性' };
  }
  const warren = asRecord(pkg.warren);
  if (!warren) {
    return { compatible: false, reason: '缺少 package.json#warren 字段' };
  }
  const apiVersion =
    typeof warren.apiVersion === 'string'
      ? warren.apiVersion.trim()
      : typeof warren.apiVersion === 'number'
        ? String(warren.apiVersion)
        : '';
  if (apiVersion !== COMPAT_PLUGIN_API_VERSION) {
    return {
      compatible: false,
      apiVersion,
      reason: `插件 apiVersion (${apiVersion || '未知'}) 与当前宿主 apiVersion (${COMPAT_PLUGIN_API_VERSION}) 不兼容`,
    };
  }
  const engines = asRecord(warren.engines);
  if (engines && engines.warren !== undefined) {
    if (typeof engines.warren !== 'string') {
      return {
        compatible: false,
        apiVersion,
        reason: 'warren.engines.warren 必须是字符串区间',
      };
    }
    const engineRange = engines.warren.trim();
    if (!satisfiesEngines(engineRange, appVersion)) {
      return {
        compatible: false,
        apiVersion,
        engineRange,
        reason: `插件要求 warren ${engineRange}，当前版本 ${appVersion} 不满足`,
      };
    }
  }
  return { compatible: true, apiVersion };
}

/** 根据原始 `package.json` 构造不兼容插件的安全展示存根（零运行、零 Skill、零能力令牌）。 */
export function buildIncompatiblePluginStub(params: {
  id: string;
  rawPkg: unknown;
  dir: string;
  state: PluginState;
  reason: string;
  trustTier?: PluginTrustTier;
}): InstalledPlugin {
  const { id, rawPkg, dir, state, reason } = params;
  const install = state.installs[id];
  const pkg = asRecord(rawPkg);
  const warren = asRecord(pkg?.warren);
  const runtimeRaw = warren?.runtime;
  const runtime: PluginRuntime = runtimeRaw === 'host' ? 'host' : 'sandbox';
  const permissions = Array.isArray(warren?.permissions)
    ? warren.permissions.filter((item): item is string => typeof item === 'string')
    : [];
  const trustTier: PluginTrustTier =
    params.trustTier ?? (install?.devLinkPath ? 'dev' : install?.officialSha256 ? 'official' : 'third-party');

  return {
    id,
    packageName: asNonEmptyString(pkg?.name) ?? install?.packageName ?? id,
    name: asNonEmptyString(warren?.name) ?? id,
    version: asNonEmptyString(pkg?.version) ?? install?.version ?? '0.0.0',
    apiVersion: asNonEmptyString(warren?.apiVersion) ?? '',
    description: asNonEmptyString(pkg?.description),
    runtime,
    icon: asNonEmptyString(warren?.icon),
    permissions,
    granted: [...(state.granted[id] ?? [])],
    ...(state.revoked?.[id]?.length ? { revoked: [...state.revoked[id]!] } : {}),
    needsConfirmation: [],
    enabled: false,
    skillExposed: false,
    status: 'incompatible',
    statusDetail: reason,
    incompatibleReason: reason,
    trustTier,
    contributes: { commands: [], settings: [], surfaces: [], rpc: [] },
    settings: [],
    dir,
    installedAt: install?.installedAt ?? '',
    digest: install?.digest ?? '',
    source: install?.source ?? '',
    resolved: install?.resolved ?? '',
    ...(install?.devLinkPath ? { devLinkPath: install.devLinkPath } : {}),
  };
}
