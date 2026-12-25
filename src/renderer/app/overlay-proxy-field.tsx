import { Button } from '@/components/ui/button';
import { Field, FieldDescription, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { formatUiError } from '@/lib/labels';
import { hasProxyCredentials } from '@shared/redact';
import { PROXY_URL_MAX, validateProxyUrl } from '@shared/validation';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';

export function getProxyFieldState(rawProxy: string): { tooLong: boolean; error: string | null; hasCreds: boolean } {
  const trimmed = rawProxy.trim();
  const tooLong = trimmed.length > PROXY_URL_MAX;
  if (!trimmed || tooLong) return { tooLong, error: null, hasCreds: false };
  try {
    validateProxyUrl(trimmed);
    return { tooLong: false, error: null, hasCreds: hasProxyCredentials(trimmed) };
  } catch (err) {
    return { tooLong: false, error: formatUiError(err, '代理地址格式无效'), hasCreds: false };
  }
}

export function ProxyField({
  id,
  value,
  placeholder,
  tooLong,
  error,
  hasCreds,
  credsPreserved,
  replacingCreds,
  willClear,
  onClearProxy,
  onKeyDown,
  onChange,
}: {
  id: string;
  value: string;
  placeholder: string;
  tooLong: boolean;
  error: string | null;
  hasCreds: boolean;
  credsPreserved?: boolean;
  replacingCreds?: boolean;
  willClear?: boolean;
  onClearProxy?: () => void;
  onKeyDown: (event: ReactKeyboardEvent<HTMLInputElement>) => void;
  onChange: (next: string) => void;
}) {
  return (
    <Field>
      <div className="flex items-center justify-between gap-2">
        <FieldLabel htmlFor={id}>代理</FieldLabel>
        {!willClear && credsPreserved && onClearProxy && (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            data-slot="env-proxy-clear-creds"
            className="h-5 px-1.5 text-[11px]"
            onClick={onClearProxy}
          >
            清除代理与凭据
          </Button>
        )}
      </div>
      <Input
        id={id}
        value={value}
        aria-invalid={tooLong || Boolean(error) || undefined}
        onKeyDown={onKeyDown}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
      />
      {tooLong && (
        <p role="alert" data-slot="env-proxy-too-long" className="text-[11px] text-destructive">
          代理地址不能超过 {PROXY_URL_MAX} 个字符（当前 {value.trim().length} 个）。
        </p>
      )}
      {error && (
        <p role="alert" data-slot="env-proxy-invalid" className="text-[11px] text-destructive">
          {error}
        </p>
      )}
      {!willClear && hasCreds && (
        <FieldDescription data-slot="env-proxy-creds-hint">
          {replacingCreds
            ? '保存后将覆盖原凭据；内嵌代理账密仅写入本地配置，保存后界面与 CLI 输出均会脱敏、不再回显。'
            : '内嵌代理账密仅写入本地配置，保存后界面与 CLI 输出均会脱敏、不再回显。'}
        </FieldDescription>
      )}
      {!willClear && credsPreserved && !hasCreds && (
        <FieldDescription data-slot="env-proxy-creds-preserved">
          当前代理已配置认证凭据（已脱敏不回显）；不修改此输入框将保留原凭据。
        </FieldDescription>
      )}
      {willClear && <FieldDescription>保存后将清空代理并恢复直连。</FieldDescription>}
    </Field>
  );
}
