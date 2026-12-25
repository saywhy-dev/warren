/**
 * 插件进程归因域 host API（PC2：仅 `runtime: 'host'` 允许上报外部守护进程 PID）。
 */
import type { CapabilitySpec } from './types.ts';

export const processCapabilities: Record<string, CapabilitySpec> = {
  'process.reportExternalPids': {
    handler: ({ deps }, rawPids) => {
      if (deps.runtime !== 'host') {
        throw Object.assign(
          new Error(`PLUGIN_RUNTIME_FORBIDDEN: 仅 runtime=host 插件允许调用 host.process.reportExternalPids`),
          { code: 'PLUGIN_RUNTIME_FORBIDDEN' },
        );
      }
      if (!deps.reportExternalPids) {
        return { accepted: [], rejected: [] };
      }
      return deps.reportExternalPids(rawPids);
    },
  },
};
