/**
 * 插件设置。
 *
 * - 普通设置落在 `warren.db` 的 `plugin_values`（`scope='setting'`）；
 * - `secret` 设置通过注入式 `SecretCipher`（主进程 `safeStorage` / 单测 AES-256-GCM）
 *   以 `enc:v1:<base64>` 密文落在 `plugin_values`（`scope='secret'`）；
 * - **热路径 `load() / list()` 永不调用 `decrypt()`**（防 macOS 钥匙串授权弹窗阻塞 UI 刷新）；
 *   真实解密仅发生在 worker 激活与 `host.settings.get()`，并按 `(pluginId, key, sha256(ciphertext))` 缓存。
 */
import type { DatabaseSync } from 'node:sqlite';
import { checkpointAndVacuum, tx } from '../db.ts';
import {
  createUnavailableCipher,
  hashSecretCiphertext,
  isEncryptedSecret,
  secretUnavailableError,
  type SecretCipher,
} from './secret-cipher.ts';
import type { PluginSettingDescriptor, PluginSettingValue } from '../../shared/types.ts';

const MAX_VALUE_LENGTH = 8 * 1024;

export interface SecretCacheEntry {
  hash: string;
  plain?: string;
  failed: boolean;
}

export type SharedSecretCache = Map<string, SecretCacheEntry>;

function cacheKeyOf(pluginId: string, key: string): string {
  return `${pluginId}\0${key}`;
}

function coerce(descriptor: PluginSettingDescriptor, raw: unknown): string | number | boolean | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (descriptor.type === 'number') {
    const value = typeof raw === 'number' ? raw : Number(raw);
    return Number.isFinite(value) ? value : undefined;
  }
  if (descriptor.type === 'boolean') {
    if (typeof raw === 'boolean') return raw;
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    return undefined;
  }
  const value = String(raw);
  if (value.length > MAX_VALUE_LENGTH) {
    throw Object.assign(new Error(`设置 ${descriptor.key} 超过 ${MAX_VALUE_LENGTH} 字节`), {
      code: 'PLUGIN_SETTING_TOO_LARGE',
    });
  }
  if (descriptor.type === 'select' && descriptor.options && !descriptor.options.includes(value)) {
    throw Object.assign(new Error(`设置 ${descriptor.key} 只能是 ${descriptor.options.join(' / ')}`), {
      code: 'PLUGIN_SETTING_INVALID',
    });
  }
  return value;
}

/**
 * 在 `app.whenReady()` 且 `cipher.isAvailable()` 为真后执行一次性存量明文秘密迁移：
 * 经 `encrypt → decrypt` 回环校验相等后同事务写回 `enc:v1:` 密文，
 * 再执行 `PRAGMA wal_checkpoint(TRUNCATE)` 与 `VACUUM` 物理擦除主库与 WAL 历史明文页。
 */
export function migratePlaintextSecrets(
  db: DatabaseSync,
  cipher: SecretCipher,
): { migrated: number; skippedUnavailable: boolean } {
  if (!cipher.isAvailable()) {
    return { migrated: 0, skippedUnavailable: true };
  }
  const rows = db.prepare("SELECT plugin_id, key, value FROM plugin_values WHERE scope = 'secret'").all() as Array<{
    plugin_id: string;
    key: string;
    value: string;
  }>;
  const pending = rows.filter(
    (row) => typeof row.value === 'string' && row.value.length > 0 && !isEncryptedSecret(row.value),
  );
  if (pending.length === 0) {
    return { migrated: 0, skippedUnavailable: false };
  }
  const encryptedRows: Array<{ pluginId: string; key: string; cipherText: string }> = [];
  for (const row of pending) {
    const cipherText = cipher.encrypt(row.value);
    const roundtrip = cipher.decrypt(cipherText);
    if (roundtrip !== row.value) {
      throw Object.assign(new Error(`秘密 ${row.plugin_id}.${row.key} 加密回环校验失败，已中止迁移`), {
        code: 'SECRET_MIGRATION_FAILED',
      });
    }
    encryptedRows.push({ pluginId: row.plugin_id, key: row.key, cipherText });
  }
  tx(db, () => {
    const stmt = db.prepare('INSERT OR REPLACE INTO plugin_values (plugin_id, scope, key, value) VALUES (?, ?, ?, ?)');
    for (const item of encryptedRows) {
      stmt.run(item.pluginId, 'secret', item.key, item.cipherText);
    }
  });
  checkpointAndVacuum(db, { vacuum: true });
  return { migrated: encryptedRows.length, skippedUnavailable: false };
}

export class PluginSettings {
  #pluginId: string;
  #db: DatabaseSync;
  #cipher: SecretCipher;
  #secretCache: SharedSecretCache;
  #values: Record<string, string | number | boolean> = {};
  #rawSecrets: Record<string, string> = {};

  constructor(options: {
    dir?: string;
    pluginId: string;
    db: DatabaseSync;
    cipher?: SecretCipher;
    secretCache?: SharedSecretCache;
  }) {
    this.#pluginId = options.pluginId;
    this.#db = options.db;
    this.#cipher = options.cipher ?? createUnavailableCipher();
    this.#secretCache = options.secretCache ?? new Map<string, SecretCacheEntry>();
  }

  /** 热路径：仅读取普通设置与密文字符串，**绝不调用 `cipher.decrypt()`**。 */
  async load(): Promise<void> {
    this.#values = this.#readSettings();
    this.#rawSecrets = this.#readRawSecrets();
  }

  #readRawSecrets(): Record<string, string> {
    const rows = this.#db
      .prepare("SELECT key, value FROM plugin_values WHERE plugin_id = ? AND scope = 'secret'")
      .all(this.#pluginId) as Array<{ key: string; value: string }>;
    const out: Record<string, string> = {};
    for (const row of rows) {
      if (typeof row.value === 'string' && row.value.length > 0) out[row.key] = row.value;
    }
    return out;
  }

  #readSettings(): Record<string, string | number | boolean> {
    const rows = this.#db
      .prepare("SELECT key, value FROM plugin_values WHERE plugin_id = ? AND scope = 'setting'")
      .all(this.#pluginId) as Array<{ key: string; value: string }>;
    const out: Record<string, string | number | boolean> = {};
    for (const row of rows) {
      try {
        const parsed = JSON.parse(row.value) as string | number | boolean;
        if (['string', 'number', 'boolean'].includes(typeof parsed)) out[row.key] = parsed;
      } catch (err) {
        console.warn(`[plugins:settings] invalid JSON setting key=${row.key}:`, err);
      }
    }
    return out;
  }

  #save(): void {
    tx(this.#db, () => {
      this.#db.prepare("DELETE FROM plugin_values WHERE plugin_id = ? AND scope = 'setting'").run(this.#pluginId);
      const insert = this.#db.prepare(
        'INSERT OR REPLACE INTO plugin_values (plugin_id, scope, key, value) VALUES (?, ?, ?, ?)',
      );
      for (const [key, value] of Object.entries(this.#values)) {
        insert.run(this.#pluginId, 'setting', key, JSON.stringify(value));
      }
    });
  }

  #putSecret(key: string, plain: string): void {
    if (!this.#cipher.isAvailable()) {
      throw secretUnavailableError();
    }
    const cipherText = this.#cipher.encrypt(plain);
    const hash = hashSecretCiphertext(cipherText);
    this.#db
      .prepare('INSERT OR REPLACE INTO plugin_values (plugin_id, scope, key, value) VALUES (?, ?, ?, ?)')
      .run(this.#pluginId, 'secret', key, cipherText);
    checkpointAndVacuum(this.#db, { vacuum: false });
    this.#rawSecrets[key] = cipherText;
    this.#secretCache.set(cacheKeyOf(this.#pluginId, key), { hash, plain, failed: false });
  }

  #deleteSecret(key: string): void {
    this.#db
      .prepare("DELETE FROM plugin_values WHERE plugin_id = ? AND scope = 'secret' AND key = ?")
      .run(this.#pluginId, key);
    checkpointAndVacuum(this.#db, { vacuum: false });
    delete this.#rawSecrets[key];
    this.#secretCache.delete(cacheKeyOf(this.#pluginId, key));
  }

  #decryptSecret(key: string): string | undefined {
    const stored = this.#rawSecrets[key];
    if (!stored) return undefined;
    // 兼容存量明文在安全存储暂不可用时的只读态（不自动迁移、不抛错吞插件）
    if (!isEncryptedSecret(stored)) {
      return stored;
    }
    const hash = hashSecretCiphertext(stored);
    const cKey = cacheKeyOf(this.#pluginId, key);
    const cached = this.#secretCache.get(cKey);
    if (cached && cached.hash === hash) {
      return cached.failed ? undefined : cached.plain;
    }
    try {
      const plain = this.#cipher.decrypt(stored);
      this.#secretCache.set(cKey, { hash, plain, failed: false });
      return plain;
    } catch {
      this.#secretCache.set(cKey, { hash, failed: true });
      return undefined;
    }
  }

  /** 描述符的默认值：没设过就补上，让插件第一次跑起来就有值。 */
  async seedDefaults(descriptors: PluginSettingDescriptor[]): Promise<void> {
    let changed = false;
    for (const descriptor of descriptors) {
      if (descriptor.type === 'secret' || descriptor.default === undefined) continue;
      if (this.#values[descriptor.key] === undefined) {
        this.#values[descriptor.key] = descriptor.default;
        changed = true;
      }
    }
    if (changed) this.#save();
  }

  /** 给插件后端用：secret 仅在此处按缓存解密并返回给插件后端。单键失败返回 undefined 不吞插件。 */
  get(descriptors: PluginSettingDescriptor[]): Record<string, string | number | boolean | undefined> {
    const result: Record<string, string | number | boolean | undefined> = {};
    for (const descriptor of descriptors) {
      if (descriptor.type === 'secret') {
        result[descriptor.key] = this.#decryptSecret(descriptor.key);
        continue;
      }
      result[descriptor.key] = this.#values[descriptor.key] ?? descriptor.default;
    }
    return result;
  }

  /** 预热解密（仅在 worker 激活时调用一次，不在 list/decorate 热路径调用）。 */
  warmSecrets(descriptors: PluginSettingDescriptor[]): void {
    for (const descriptor of descriptors) {
      if (descriptor.type === 'secret') {
        this.#decryptSecret(descriptor.key);
      }
    }
  }

  /** 给渲染层用：绝不调用 `decrypt()`，仅依据密文存在性与已知失败缓存返回状态。 */
  list(descriptors: PluginSettingDescriptor[]): PluginSettingValue[] {
    return descriptors.map((descriptor) => {
      const secret = descriptor.type === 'secret';
      if (!secret) {
        return {
          key: descriptor.key,
          label: descriptor.label,
          type: descriptor.type,
          description: descriptor.description,
          options: descriptor.options,
          value: this.#values[descriptor.key] ?? descriptor.default,
          configured: this.#values[descriptor.key] !== undefined,
        };
      }
      const raw = this.#rawSecrets[descriptor.key];
      const hasRaw = Boolean(raw);
      const cached = hasRaw ? this.#secretCache.get(cacheKeyOf(this.#pluginId, descriptor.key)) : undefined;
      const hashMatches = hasRaw && cached && isEncryptedSecret(raw!) && cached.hash === hashSecretCiphertext(raw!);
      const decryptionFailed = Boolean(hashMatches && cached!.failed);
      const plaintextReadOnly = Boolean(hasRaw && !isEncryptedSecret(raw!) && !this.#cipher.isAvailable());
      return {
        key: descriptor.key,
        label: descriptor.label,
        type: descriptor.type,
        description: descriptor.description,
        options: descriptor.options,
        value: undefined,
        configured: hasRaw && !decryptionFailed,
        ...(decryptionFailed ? { decryptionFailed: true } : {}),
        ...(plaintextReadOnly ? { plaintextReadOnly: true } : {}),
      };
    });
  }

  async set(descriptors: PluginSettingDescriptor[], key: string, raw: unknown): Promise<void> {
    const descriptor = descriptors.find((item) => item.key === key);
    if (!descriptor) {
      throw Object.assign(new Error(`插件没有声明设置 ${key}`), { code: 'PLUGIN_SETTING_UNKNOWN' });
    }
    if (descriptor.type === 'secret') {
      const text = String(raw ?? '');
      if (!text) return this.unset(descriptors, key);
      if (text.length > MAX_VALUE_LENGTH) {
        throw Object.assign(new Error(`设置 ${descriptor.key} 超过 ${MAX_VALUE_LENGTH} 字节`), {
          code: 'PLUGIN_SETTING_TOO_LARGE',
        });
      }
      this.#putSecret(key, text);
      return;
    }
    const value = coerce(descriptor, raw);
    if (value === undefined) {
      throw Object.assign(new Error(`设置 ${key} 的值不合法`), { code: 'PLUGIN_SETTING_INVALID' });
    }
    this.#values[key] = value;
    this.#save();
  }

  async unset(descriptors: PluginSettingDescriptor[], key: string): Promise<void> {
    const descriptor = descriptors.find((item) => item.key === key);
    if (!descriptor) return;
    if (descriptor.type === 'secret') {
      this.#deleteSecret(key);
      return;
    }
    delete this.#values[key];
    this.#save();
  }

  /** 卸载时把 secret 一起带走并截断 WAL。 */
  async purge(_descriptors: PluginSettingDescriptor[]): Promise<void> {
    this.#rawSecrets = {};
    for (const key of [...this.#secretCache.keys()]) {
      if (key.startsWith(`${this.#pluginId}\0`)) this.#secretCache.delete(key);
    }
    this.#db.prepare("DELETE FROM plugin_values WHERE plugin_id = ? AND scope = 'secret'").run(this.#pluginId);
    checkpointAndVacuum(this.#db, { vacuum: false });
  }
}
