import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { closeDatabases, openDatabase } from '../../src/main/db.ts';
import type { EnvironmentManager } from '../../src/main/environments.ts';
import { createHandlers } from '../../src/main/plugins/api/index.ts';
import type { HostApiDeps } from '../../src/main/plugins/api/types.ts';
import { PluginHost } from '../../src/main/plugins/host.ts';
import { createAesTestCipher, type SecretCipher } from '../../src/main/plugins/secret-cipher.ts';
import type { Store } from '../../src/main/store.ts';
import type { AppSettings } from '../../src/shared/types.ts';

export function createStubStore(settingsPatch: Partial<AppSettings> = {}): {
  store: Store;
  records: Array<Record<string, unknown>>;
} {
  const records: Array<Record<string, unknown>> = [];
  const store = {
    record: (entry: Record<string, unknown>) => records.push(entry),
    appSettings: () => ({ controlPolicy: 'ask', pluginPolicy: 'ask', ...settingsPatch }),
  } as unknown as Store;
  return { store, records };
}

export function createTestPluginHost(
  root: string,
  options: {
    manager?: EnvironmentManager;
    store?: Store;
    appVersion?: string;
    reconnectBaseMs?: number;
    maxReconnectAttempts?: number;
    crashWindowMs?: number;
    crashThreshold?: number;
    dbPath?: string;
    secretCipher?: SecretCipher;
    onChange?: () => void;
    onSignal?: (pluginId: string, channel: string, payload: unknown) => void;
  } = {},
): {
  host: PluginHost;
  db: DatabaseSync;
  cleanup: () => Promise<void>;
} {
  const db = openDatabase(options.dbPath ?? path.join(root, 'warren.db'));
  const host = new PluginHost({
    root: path.join(root, 'plugins'),
    manager: options.manager ?? ({} as EnvironmentManager),
    store: options.store ?? createStubStore().store,
    db,
    appVersion: options.appVersion ?? '0.1.0',
    secretCipher: options.secretCipher ?? createAesTestCipher(),
    reconnectBaseMs: options.reconnectBaseMs ?? 0,
    maxReconnectAttempts: options.maxReconnectAttempts,
    crashWindowMs: options.crashWindowMs,
    crashThreshold: options.crashThreshold,
    onChange: options.onChange,
    onSignal: options.onSignal,
  });
  return {
    host,
    db,
    cleanup: async () => {
      await host.dispose();
      closeDatabases();
    },
  };
}

export function buildHandlerDeps(
  overrides: Partial<HostApiDeps> & { pluginId: string; granted?: Set<string> },
): HostApiDeps {
  const granted = overrides.granted;
  return {
    pluginId: overrides.pluginId,
    currentEnvironmentId: overrides.currentEnvironmentId ?? (() => 'env-1'),
    require:
      overrides.require ??
      ((permission) => {
        if (granted && !granted.has(permission)) {
          throw Object.assign(new Error(`没有权限 ${permission}`), { code: 'PLUGIN_PERMISSION_DENIED' });
        }
      }),
    manager: overrides.manager ?? ({} as EnvironmentManager),
    storage: overrides.storage ?? ({} as never),
    settings: overrides.settings ?? ({ get: () => ({}) } as never),
    descriptors: overrides.descriptors ?? [],
    record: overrides.record ?? (() => undefined),
    log: overrides.log ?? (() => undefined),
    signal: overrides.signal ?? (() => undefined),
    withLease: overrides.withLease ?? (async (_envId, fn) => fn('lease-1')),
    currentCaller: overrides.currentCaller,
    subscribeEvents: overrides.subscribeEvents,
    unsubscribeEvents: overrides.unsubscribeEvents,
  };
}

export function createTestHandlers(overrides: Partial<HostApiDeps> & { pluginId: string; granted?: Set<string> }) {
  return createHandlers(buildHandlerDeps(overrides));
}
