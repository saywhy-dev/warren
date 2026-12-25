/**
 * 插件环境域 host API。
 */
import { redactEnvironmentProxy } from '../../../shared/redact.ts';
import type { Environment } from '../../../shared/types.ts';
import { validateProxyUrl } from '../../../shared/validation.ts';
import type { CapabilitySpec } from './types.ts';

/**
 * 插件后端的环境视图：leaseId / leaseExpiresAt 是主进程内部凭据形状，不出边界。
 * storagePath 保留 —— whistle 要把 trusted-ca.pem 放进环境目录。
 */
export type PluginEnvironmentView = Omit<Environment, 'leaseId' | 'leaseExpiresAt'>;

export function toPluginEnvironment(env: Environment): PluginEnvironmentView {
  const copy = redactEnvironmentProxy({ ...env }) as Environment & Record<string, unknown>;
  delete copy.leaseId;
  delete copy.leaseExpiresAt;
  delete copy.proxyBeforePlugin;
  delete copy.caBeforePlugin;
  delete copy.proxyOwnerPlugin;
  delete copy.caOwnerPlugin;
  return copy;
}

export const environmentCapabilities: Record<string, CapabilitySpec> = {
  'environment.list': {
    permission: 'environment.read',
    handler: ({ deps }) => deps.manager.list().map(toPluginEnvironment),
  },
  'environment.get': {
    permission: 'environment.read',
    handler: ({ deps, text }, id) => {
      const env = deps.manager.get(text(id));
      return env ? toPluginEnvironment(env) : env;
    },
  },
  /*
   * 改环境配置 / 启停环境。
   * 它们改的是环境的配置，不是「谁在控制这个页面」，所以不挂 lease。
   */
  'environment.update': {
    permission: 'environment.write',
    validate: ({ text }, [input]) => {
      const patch = (input ?? {}) as { id?: unknown; proxy?: unknown };
      if (!text(patch.id)) throw Object.assign(new Error('environment.update 需要 id'), { code: 'BAD_REQUEST' });
      if (patch.proxy !== undefined) validateProxyUrl(patch.proxy as string | null);
    },
    handler: async ({ deps, text }, input) => {
      const patch = (input ?? {}) as { id?: unknown; proxy?: unknown; trustedCa?: unknown };
      const id = text(patch.id);
      const normalizedProxy = patch.proxy === undefined ? undefined : validateProxyUrl(patch.proxy as string | null);
      const pluginPatch = {
        // null / '' / 'none' 均由 validateProxyUrl 归一为 null（解绑代理恢复前置快照）
        ...(normalizedProxy === undefined ? {} : { proxy: normalizedProxy }),
        ...(patch.trustedCa === null || patch.trustedCa === '' ? { trustedCa: null } : {}),
        ...(typeof patch.trustedCa === 'string' && patch.trustedCa ? { trustedCa: patch.trustedCa } : {}),
      };
      const manager = deps.manager as typeof deps.manager & {
        updateByPlugin?: (
          envId: string,
          pluginId: string,
          p: { proxy?: string | null; trustedCa?: string | null },
        ) => Promise<Environment>;
      };
      const updated =
        typeof manager.updateByPlugin === 'function'
          ? await manager.updateByPlugin(id, deps.pluginId, pluginPatch)
          : await deps.manager.update(id, pluginPatch);
      return toPluginEnvironment(updated);
    },
  },
  'environment.start': {
    permission: 'environment.write',
    handler: async ({ deps, text }, id) => toPluginEnvironment(await deps.manager.start(text(id))),
  },
  'environment.stop': {
    permission: 'environment.write',
    handler: ({ deps, text }, id) => {
      deps.manager.stop(text(id));
      return { ok: true };
    },
  },
};
