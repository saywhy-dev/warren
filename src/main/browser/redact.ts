/**
 * 兼容转出：跨进程凭据脱敏真源已统一迁至 `src/shared/redact.ts`。
 */
export {
  isSensitiveHeader,
  isSensitiveKey,
  redactHeaders,
  redactProxyUrl,
  redactSecrets,
  redactUrl,
} from '../../shared/redact.ts';
