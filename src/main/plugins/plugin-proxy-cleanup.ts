/**
 * 插件代理与受管 Whistle CA 回退协作者（PB5 PW1）。
 *
 * 为停用、卸载、升级提权以及后续 G1.5 插件 `incompatible` 自动回退代理提供统一入口。
 */
import path from 'node:path';

const WHISTLE_PLUGIN_ID = 'com.warren.whistle';
const MANAGED_WHISTLE_CA_BASENAMES = new Set(['trusted-ca.pem', 'whistle-ca.pem']);

export type PluginProxyCleanupReason = 'disable' | 'uninstall' | 'update' | 'incompatible' | 'crash-breaker';

export interface PluginProxyCleanupDeps {
  override?: (id: string) => Promise<string[]>;
  manager: {
    revertPluginManagedConfigs?: (pluginId: string) => Promise<string[]>;
    list?: () => Array<{ id: string; trustedCa?: string; caOwnerPlugin?: string }>;
  };
}

/** 识别某条 CA 配置是否由官方 Whistle 插件受管（优先信任 `caOwnerPlugin` 账本，其次核对标准文件名）。 */
export function isManagedWhistleCa(caPath: string | undefined, caOwnerPlugin?: string): boolean {
  if (caOwnerPlugin === WHISTLE_PLUGIN_ID) return true;
  if (!caPath) return false;
  const base = path.basename(caPath).toLowerCase();
  return MANAGED_WHISTLE_CA_BASENAMES.has(base);
}

/**
 * 权威归属账本回退（PB5 PW1）：恢复 `proxy_before_plugin` / `ca_before_plugin` 快照并热同步 Session。
 * 若 `deps.override` 存在（单测或自定义宿主），优先委托其执行。
 */
export async function restoreProxiesForPlugin(
  pluginId: string,
  deps: PluginProxyCleanupDeps,
  reason: PluginProxyCleanupReason = 'disable',
): Promise<string[]> {
  const matchedManagedCaEnvs =
    typeof deps.manager.list === 'function'
      ? deps.manager
          .list()
          .filter((env) => isManagedWhistleCa(env.trustedCa, env.caOwnerPlugin))
          .map((env) => env.id)
      : [];
  let restored: string[] = [];
  if (deps.override) {
    restored = await deps.override(pluginId);
  } else if (typeof deps.manager.revertPluginManagedConfigs === 'function') {
    restored = await deps.manager.revertPluginManagedConfigs(pluginId);
  }
  if (restored.length > 0) {
    const caHint = matchedManagedCaEnvs.length > 0 ? ` (managedCa=${matchedManagedCaEnvs.join(',')})` : '';
    console.info(
      `[plugins:proxy-cleanup] reason=${reason} plugin=${pluginId} restoredEnvs=${restored.join(',')}${caHint}`,
    );
  }
  return restored;
}
