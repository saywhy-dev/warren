/**
 * 插件通用 `type: 'secret'` 设置加密接口与适配器（零运行时 `import 'electron'`）。
 *
 * - 主进程在 `app.whenReady()` 后通过 `createSafeStorageCipher(safeStorage)` 注入系统钥匙串；
 * - 单测可注入基于 `node:crypto` AES-256-GCM 的 `createAesTestCipher()`；
 * - 若底层加密不可用，写入一律拒报 `SECRET_STORAGE_UNAVAILABLE`，严禁退回明文落盘。
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

export const SECRET_CIPHER_PREFIX = 'enc:v1:';

export interface SecretCipher {
  isAvailable(): boolean;
  encrypt(plain: string): string;
  decrypt(cipherText: string): string;
}

export interface SafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

export function isEncryptedSecret(value: string): boolean {
  return typeof value === 'string' && value.startsWith(SECRET_CIPHER_PREFIX);
}

export function hashSecretCiphertext(cipherText: string): string {
  return createHash('sha256').update(cipherText, 'utf8').digest('hex');
}

export function secretUnavailableError(): Error & { code: string } {
  return Object.assign(
    new Error('SECRET_STORAGE_UNAVAILABLE: 系统安全存储（safeStorage）当前不可用，已拒绝写入明文秘密'),
    { code: 'SECRET_STORAGE_UNAVAILABLE' },
  );
}

export function createUnavailableCipher(): SecretCipher {
  return {
    isAvailable: () => false,
    encrypt: () => {
      throw secretUnavailableError();
    },
    decrypt: () => {
      throw secretUnavailableError();
    },
  };
}

export function createSafeStorageCipher(safeStorage: SafeStorageLike): SecretCipher {
  return {
    isAvailable: () => {
      try {
        return Boolean(safeStorage.isEncryptionAvailable());
      } catch {
        return false;
      }
    },
    encrypt: (plain: string) => {
      if (!safeStorage.isEncryptionAvailable()) throw secretUnavailableError();
      const encrypted = safeStorage.encryptString(plain);
      return `${SECRET_CIPHER_PREFIX}${encrypted.toString('base64')}`;
    },
    decrypt: (cipherText: string) => {
      if (!isEncryptedSecret(cipherText)) {
        throw Object.assign(new Error('秘密密文缺少 enc:v1: 前缀'), { code: 'SECRET_DECRYPT_FAILED' });
      }
      if (!safeStorage.isEncryptionAvailable()) throw secretUnavailableError();
      const rawBase64 = cipherText.slice(SECRET_CIPHER_PREFIX.length);
      const buf = Buffer.from(rawBase64, 'base64');
      return safeStorage.decryptString(buf);
    },
  };
}

/** 仅用于无 Electron 环境的 `node:test` 单测：确定性接口、真实 AES-256-GCM 认证加密。 */
export function createAesTestCipher(seedKey?: Buffer): SecretCipher {
  const key = seedKey && seedKey.length === 32 ? seedKey : randomBytes(32);
  let available = true;
  return {
    isAvailable: () => available,
    encrypt: (plain: string) => {
      if (!available) throw secretUnavailableError();
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
      const tag = cipher.getAuthTag();
      return `${SECRET_CIPHER_PREFIX}${Buffer.concat([iv, tag, enc]).toString('base64')}`;
    },
    decrypt: (cipherText: string) => {
      if (!available) throw secretUnavailableError();
      if (!isEncryptedSecret(cipherText)) {
        throw Object.assign(new Error('秘密密文格式非法'), { code: 'SECRET_DECRYPT_FAILED' });
      }
      const payload = Buffer.from(cipherText.slice(SECRET_CIPHER_PREFIX.length), 'base64');
      if (payload.length < 28) {
        throw Object.assign(new Error('秘密密文长度不足'), { code: 'SECRET_DECRYPT_FAILED' });
      }
      const iv = payload.subarray(0, 12);
      const tag = payload.subarray(12, 28);
      const data = payload.subarray(28);
      const decipher = createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
    },
    ...({
      setAvailable: (next: boolean) => {
        available = next;
      },
    } as object),
  } as SecretCipher;
}
