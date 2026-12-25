import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { OverlayCard } from '@/app/overlay-dialogs';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Field, FieldDescription, FieldError, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { isImeEvent } from '@/lib/utils';
import type { OverlayFormField, OverlayFormRequest, OverlayFormValues } from '@shared/types';
import { hostEnvApi } from '@/lib/host-bridge';

function blockImeEnter(event: ReactKeyboardEvent<HTMLInputElement>): void {
  if (event.key === 'Enter' && isImeEvent(event)) {
    event.preventDefault();
  }
}

type Draft = Record<string, string | boolean>;

function initialDraft(fields: OverlayFormField[]): Draft {
  const draft: Draft = {};
  for (const field of fields) {
    if (field.type === 'switch' || field.type === 'checkbox') draft[field.key] = field.initial ?? false;
    else if (field.type === 'select') draft[field.key] = field.initial ?? field.options[0]?.value ?? '';
    else if (field.type === 'number') draft[field.key] = field.initial === undefined ? '' : String(field.initial);
    else draft[field.key] = field.initial ?? '';
  }
  return draft;
}

/** 返回 [值, 错误]；错误为 null 表示这一项可以提交。 */
function readField(field: OverlayFormField, draft: Draft): [string | number | boolean, string | null] {
  const raw = draft[field.key];
  if (field.type === 'switch' || field.type === 'checkbox') return [raw === true, null];
  const value = typeof raw === 'string' ? raw : '';
  if (field.type === 'select') return [value, null];
  if (field.type === 'number') {
    const trimmed = value.trim();
    if (!trimmed) return [field.required ? 0 : '', field.required ? '必填' : null];
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) return [0, '请输入数字'];
    if (field.min !== undefined && parsed < field.min) return [parsed, `不能小于 ${field.min}`];
    if (field.max !== undefined && parsed > field.max) return [parsed, `不能大于 ${field.max}`];
    return [parsed, null];
  }
  if (field.required && !value.trim()) return [value, '必填'];
  return [value, null];
}

export function FormCard({
  request,
  onDirtyChange,
  onRequestClose,
}: {
  request: OverlayFormRequest;
  onDirtyChange?: (dirty: boolean) => void;
  onRequestClose?: () => void;
}) {
  const baseline = useMemo(() => initialDraft(request.fields), [request.fields]);
  const [draft, setDraft] = useState<Draft>(() => baseline);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const firstRef = useRef<HTMLInputElement | HTMLTextAreaElement | null>(null);

  useEffect(() => {
    const frame = requestAnimationFrame(() => firstRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, []);

  const dirty = useMemo(
    () => request.fields.some((field) => draft[field.key] !== baseline[field.key]),
    [draft, baseline, request.fields],
  );

  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  const cancel = () => {
    if (submittingRef.current) return;
    if (onRequestClose) onRequestClose();
    else void hostEnvApi.resolveOverlay(null);
  };

  const submit = () => {
    if (submittingRef.current) return;
    const values: OverlayFormValues = {};
    const nextErrors: Record<string, string> = {};
    for (const field of request.fields) {
      const [value, error] = readField(field, draft);
      values[field.key] = value;
      if (error) nextErrors[field.key] = error;
    }
    setErrors(nextErrors);
    if (Object.keys(nextErrors).length > 0) return;
    submittingRef.current = true;
    setSubmitting(true);
    void Promise.resolve(hostEnvApi.resolveOverlay(values)).finally(() => {
      submittingRef.current = false;
      setSubmitting(false);
    });
  };

  const firstFieldKey = request.fields.find((field) => field.type !== 'switch' && field.type !== 'checkbox')?.key;
  const setValue = (key: string, value: string | boolean) => setDraft((current) => ({ ...current, [key]: value }));

  const description = [request.description, request.source ? `来自 ${request.source}` : ''].filter(Boolean).join(' · ');

  return (
    <OverlayCard
      title={request.title}
      description={description || undefined}
      onClose={cancel}
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
      footer={
        <>
          <Button type="button" variant="ghost" onClick={cancel} disabled={submitting}>
            {request.cancelLabel ?? '取消'}
          </Button>
          <Button type="submit" variant={request.destructive ? 'destructive' : 'default'} disabled={submitting}>
            {request.submitLabel ?? '确定'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3.5 py-1">
        {request.pluginSource && (
          <div
            data-slot="plugin-form-source-banner"
            className="flex items-center gap-2 rounded-[var(--radius-sm)] border border-border-strong bg-muted/40 px-3 py-2 text-xs text-foreground"
          >
            <span className="font-medium">
              来自插件：{request.pluginSource.name} ({request.pluginSource.id})
            </span>
          </div>
        )}
        {request.fields.map((field) => {
          const error = errors[field.key];
          const errorId = `overlay-form-error-${field.key}`;
          const ref =
            field.key === firstFieldKey
              ? (node: HTMLInputElement | HTMLTextAreaElement | null) => {
                  firstRef.current = node;
                }
              : undefined;

          return (
            <Field key={field.key} data-invalid={error ? true : undefined}>
              {field.type === 'switch' ? (
                <div className="flex items-start gap-3">
                  <Switch
                    id={`overlay-form-${field.key}`}
                    checked={draft[field.key] === true}
                    onCheckedChange={(checked) => setValue(field.key, checked)}
                  />
                  <div className="flex flex-col gap-1">
                    <FieldLabel htmlFor={`overlay-form-${field.key}`}>{field.label}</FieldLabel>
                    {field.description ? <FieldDescription>{field.description}</FieldDescription> : null}
                  </div>
                </div>
              ) : field.type === 'checkbox' ? (
                <div className="flex items-start gap-2.5 py-0.5">
                  <Checkbox
                    id={`overlay-form-${field.key}`}
                    checked={draft[field.key] === true}
                    onCheckedChange={(checked) => setValue(field.key, Boolean(checked))}
                    className="mt-0.5"
                  />
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <FieldLabel htmlFor={`overlay-form-${field.key}`}>{field.label}</FieldLabel>
                    {field.description ? <FieldDescription>{field.description}</FieldDescription> : null}
                  </div>
                </div>
              ) : (
                <FieldLabel htmlFor={`overlay-form-${field.key}`}>{field.label}</FieldLabel>
              )}
              {field.type === 'text' && (
                <Input
                  ref={ref}
                  id={`overlay-form-${field.key}`}
                  value={typeof draft[field.key] === 'string' ? (draft[field.key] as string) : ''}
                  placeholder={field.placeholder}
                  maxLength={field.maxLength}
                  aria-invalid={error ? true : undefined}
                  aria-describedby={error ? errorId : undefined}
                  onKeyDown={blockImeEnter}
                  onChange={(event) => setValue(field.key, event.target.value)}
                />
              )}
              {field.type === 'textarea' && (
                <Textarea
                  ref={ref}
                  id={`overlay-form-${field.key}`}
                  value={typeof draft[field.key] === 'string' ? (draft[field.key] as string) : ''}
                  placeholder={field.placeholder}
                  maxLength={field.maxLength}
                  aria-invalid={error ? true : undefined}
                  aria-describedby={error ? errorId : undefined}
                  onChange={(event) => setValue(field.key, event.target.value)}
                />
              )}
              {field.type === 'number' && (
                <Input
                  ref={ref}
                  id={`overlay-form-${field.key}`}
                  type="number"
                  inputMode="decimal"
                  value={typeof draft[field.key] === 'string' ? (draft[field.key] as string) : ''}
                  min={field.min}
                  max={field.max}
                  step={field.step}
                  aria-invalid={error ? true : undefined}
                  aria-describedby={error ? errorId : undefined}
                  onKeyDown={blockImeEnter}
                  onChange={(event) => setValue(field.key, event.target.value)}
                />
              )}
              {field.type === 'select' && (
                <Select
                  value={typeof draft[field.key] === 'string' ? (draft[field.key] as string) : ''}
                  onValueChange={(value) => setValue(field.key, String(value ?? ''))}
                >
                  <SelectTrigger
                    id={`overlay-form-${field.key}`}
                    aria-invalid={error ? true : undefined}
                    aria-describedby={error ? errorId : undefined}
                  >
                    <SelectValue>
                      {(value) => field.options.find((option) => option.value === value)?.label ?? ''}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    {field.options.map((option) => (
                      <SelectItem key={option.value} value={option.value}>
                        {option.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
              {error ? <FieldError id={errorId}>{error}</FieldError> : null}
            </Field>
          );
        })}
      </div>
    </OverlayCard>
  );
}
