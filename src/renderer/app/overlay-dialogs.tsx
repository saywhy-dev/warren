import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import { Icon } from '@/components/icons';
import { Button, IconButton } from '@/components/ui/button';
import { Field, FieldDescription, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { formatUiError } from '@/lib/labels';
import { cn, isImeEvent } from '@/lib/utils';
import { elevatedDialogSurfaceClass } from '@/theme/surface';
import type { Environment } from '@shared/types';

const DEFAULT_START_URL = 'https://example.com';
const ENVIRONMENT_NAME_MAX = 40;

function blockImeEnter(event: ReactKeyboardEvent<HTMLInputElement>): void {
  if (event.key === 'Enter' && isImeEvent(event)) {
    event.preventDefault();
  }
}

export function OverlayCard({
  title,
  description,
  onClose,
  footer,
  onSubmit,
  className,
  children,
}: {
  title: string;
  description?: ReactNode;
  onClose: () => void;
  footer?: ReactNode;
  onSubmit?: (event: FormEvent<HTMLFormElement>) => void;
  className?: string;
  children?: ReactNode;
}) {
  const body =
    children !== undefined && children !== null ? (
      <div data-slot="overlay-card-body" className="min-h-0 flex-1 overflow-y-auto px-5 pt-1 pb-4">
        {children}
      </div>
    ) : null;
  const footerNode = footer ? (
    <div
      data-slot="overlay-card-footer"
      className="flex shrink-0 items-center justify-end gap-2 border-t border-border bg-sheet px-5 py-3.5"
    >
      {footer}
    </div>
  ) : null;

  return (
    <dialog
      open
      aria-modal="true"
      className={cn(
        elevatedDialogSurfaceClass,
        'warren-dialog-enter relative z-10 m-0 flex max-h-[calc(100vh-32px)] w-full max-w-[440px] flex-col overflow-hidden border-0 p-0 text-[13px] outline-none',
        className,
      )}
    >
      <div className="flex shrink-0 flex-col gap-1 px-5 pt-5 pb-3.5 pr-12">
        <h2 className="text-[15px] leading-snug font-semibold text-foreground">{title}</h2>
        {description ? <p className="text-xs leading-relaxed text-muted-foreground">{description}</p> : null}
      </div>
      <IconButton
        type="button"
        className="absolute top-3.5 right-3.5 text-subtle-foreground hover:bg-surface-hover hover:text-foreground"
        title="关闭"
        aria-label="关闭弹窗"
        onClick={onClose}
      >
        <Icon name="X" />
      </IconButton>
      {onSubmit ? (
        <form className="flex min-h-0 flex-1 flex-col overflow-hidden" onSubmit={onSubmit}>
          {body}
          {footerNode}
        </form>
      ) : (
        <>
          {body}
          {footerNode}
        </>
      )}
    </dialog>
  );
}

const ENV_ID_RE = /^[a-z0-9][a-z0-9._-]*$/;

function slugifyEnvId(raw: string): string {
  const ascii = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/-+$/, '');
  if (ascii && ascii !== '.' && ascii !== '..') return ascii.slice(0, 32);
  if (!raw.trim()) return '';
  let hash = 0;
  for (const ch of raw.trim()) hash = ((hash << 5) - hash + ch.codePointAt(0)!) | 0;
  return `env-${Math.abs(hash).toString(36).slice(0, 6)}`;
}

export function CreateEnvCard({
  initialGroupId,
  onDirtyChange,
  onRequestClose,
}: {
  initialGroupId?: string;
  onDirtyChange?: (dirty: boolean) => void;
  onRequestClose?: () => void;
}) {
  const [name, setName] = useState('');
  const [id, setId] = useState('');
  const [idManual, setIdManual] = useState(false);
  const [proxy, setProxy] = useState('');
  const [startUrl, setStartUrl] = useState(DEFAULT_START_URL);
  const [headed, setHeaded] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submittingRef = useRef(false);
  const nameRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const frame = requestAnimationFrame(() => nameRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, []);

  const dirty =
    name.trim() !== '' || idManual || proxy.trim() !== '' || startUrl.trim() !== DEFAULT_START_URL || !headed;

  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  const effectiveId = (idManual ? id : slugifyEnvId(name)).trim();
  const idInvalid =
    Boolean(effectiveId) && (!ENV_ID_RE.test(effectiveId) || effectiveId === '.' || effectiveId === '..');

  const cancel = () => {
    if (onRequestClose) onRequestClose();
    else void window.envApi.resolveOverlay(null);
  };

  const submit = async () => {
    if (!effectiveId || idInvalid || submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    setError(null);
    try {
      const created = await window.envApi.create({
        id: effectiveId,
        name: name.trim() || effectiveId,
        proxy: proxy.trim() || undefined,
        startUrl: startUrl.trim() || undefined,
        headed,
      });
      if (initialGroupId) {
        await window.envApi.moveToGroup(created.id, initialGroupId);
      }
      await window.envApi.resolveOverlay(created);
    } catch (err) {
      setError(formatUiError(err, '创建环境失败'));
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  return (
    <OverlayCard
      title="新建环境"
      description="一个环境 = 独立浏览器存储 + 独立出口。"
      onClose={cancel}
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
      footer={
        <>
          <Button type="button" variant="ghost" onClick={cancel} disabled={submitting}>
            取消
          </Button>
          <Button type="submit" disabled={!effectiveId || idInvalid || submitting}>
            {submitting ? '创建中…' : '创建'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3.5 py-1">
        <Field>
          <div className="flex items-center justify-between gap-2">
            <FieldLabel htmlFor="overlay-new-env-name">环境名称</FieldLabel>
            <span className="text-[11px] tabular-nums text-subtle-foreground">
              {name.length}/{ENVIRONMENT_NAME_MAX}
            </span>
          </div>
          <Input
            ref={nameRef}
            id="overlay-new-env-name"
            value={name}
            maxLength={ENVIRONMENT_NAME_MAX}
            onKeyDown={blockImeEnter}
            onChange={(event) => setName(event.target.value)}
            placeholder="例如 店铺主号 / alpha"
          />
        </Field>
        <Field>
          <FieldLabel htmlFor="overlay-new-env-id">环境 ID（唯一标识）</FieldLabel>
          <Input
            id="overlay-new-env-id"
            value={idManual ? id : effectiveId}
            onKeyDown={blockImeEnter}
            onChange={(event) => {
              setIdManual(true);
              setId(event.target.value.toLowerCase());
            }}
            placeholder="例如 alpha（自动根据名称生成，可自定义）"
            className="font-mono text-xs"
          />
          {idInvalid && (
            <p className="text-[11px] text-destructive">
              仅支持以小写字母或数字开头，包含小写字母、数字、点、下划线或短横线。
            </p>
          )}
        </Field>
        <Field>
          <FieldLabel htmlFor="overlay-new-env-proxy">代理</FieldLabel>
          <Input
            id="overlay-new-env-proxy"
            value={proxy}
            onKeyDown={blockImeEnter}
            onChange={(event) => setProxy(event.target.value)}
            placeholder="http://host:port（留空直连）"
          />
        </Field>
        <Field>
          <FieldLabel htmlFor="overlay-new-env-start-url">启动 URL</FieldLabel>
          <Input
            id="overlay-new-env-start-url"
            value={startUrl}
            onKeyDown={blockImeEnter}
            onChange={(event) => setStartUrl(event.target.value)}
            placeholder={DEFAULT_START_URL}
          />
        </Field>
        <Field orientation="horizontal">
          <Switch id="overlay-new-env-headed" checked={headed} onCheckedChange={setHeaded} />
          <FieldLabel htmlFor="overlay-new-env-headed">启动后自动切换到这个环境</FieldLabel>
        </Field>
        {error && (
          <p role="alert" className="text-xs text-destructive">
            {error}
          </p>
        )}
      </div>
    </OverlayCard>
  );
}

export function EditEnvCard({
  environment,
  onDirtyChange,
  onRequestClose,
}: {
  environment: Environment;
  onDirtyChange?: (dirty: boolean) => void;
  onRequestClose?: () => void;
}) {
  const [name, setName] = useState(environment.name);
  const [proxy, setProxy] = useState(environment.proxy ?? '');
  const [startUrl, setStartUrl] = useState(environment.startUrl ?? '');
  const [headed, setHeaded] = useState(environment.headed);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submittingRef = useRef(false);
  const nameRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const frame = requestAnimationFrame(() => nameRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, []);

  const dirty =
    name !== environment.name ||
    proxy !== (environment.proxy ?? '') ||
    startUrl !== (environment.startUrl ?? '') ||
    headed !== environment.headed;

  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  const cancel = () => {
    if (onRequestClose) onRequestClose();
    else void window.envApi.resolveOverlay(null);
  };

  const submit = async () => {
    const trimmedName = name.trim();
    if (!trimmedName || submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    setError(null);
    try {
      // 编辑态清空代理显式传 ""（后端校验层统一归一为 null 恢复直连，兼容两端类型签名）
      const updated = await window.envApi.update(environment.id, {
        name: trimmedName,
        proxy: proxy.trim(),
        startUrl: startUrl.trim(),
        headed,
      });
      await window.envApi.resolveOverlay(updated);
    } catch (err) {
      setError(formatUiError(err, '保存环境配置失败'));
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  const willClearProxy = Boolean(environment.proxy) && proxy.trim() === '';

  return (
    <OverlayCard
      title="编辑环境"
      description={
        <>
          <code>{environment.id}</code>
          {environment.status === 'running' && ' · 正在运行：代理、启动 URL 与「自动切换」下次启动才生效'}
        </>
      }
      onClose={cancel}
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
      footer={
        <>
          <Button type="button" variant="ghost" onClick={cancel} disabled={submitting}>
            取消
          </Button>
          <Button type="submit" disabled={!name.trim() || submitting}>
            {submitting ? '保存中…' : '保存'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3.5 py-1">
        <Field>
          <div className="flex items-center justify-between gap-2">
            <FieldLabel htmlFor="overlay-edit-env-name">显示名</FieldLabel>
            <span className="text-[11px] tabular-nums text-subtle-foreground">
              {name.length}/{ENVIRONMENT_NAME_MAX}
            </span>
          </div>
          <Input
            ref={nameRef}
            id="overlay-edit-env-name"
            value={name}
            maxLength={ENVIRONMENT_NAME_MAX}
            onKeyDown={blockImeEnter}
            onChange={(event) => setName(event.target.value)}
            placeholder={environment.id}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor="overlay-edit-env-proxy">代理</FieldLabel>
          <Input
            id="overlay-edit-env-proxy"
            value={proxy}
            onKeyDown={blockImeEnter}
            onChange={(event) => setProxy(event.target.value)}
            placeholder="http://host:port（清空后恢复直连）"
          />
          {willClearProxy && <FieldDescription>保存后将清空代理并恢复直连。</FieldDescription>}
        </Field>
        <Field>
          <FieldLabel htmlFor="overlay-edit-env-start-url">启动 URL</FieldLabel>
          <Input
            id="overlay-edit-env-start-url"
            value={startUrl}
            onKeyDown={blockImeEnter}
            onChange={(event) => setStartUrl(event.target.value)}
            placeholder={DEFAULT_START_URL}
          />
        </Field>
        <Field orientation="horizontal">
          <Switch id="overlay-edit-env-headed" checked={headed} onCheckedChange={setHeaded} />
          <FieldLabel htmlFor="overlay-edit-env-headed">启动后自动切换到这个环境</FieldLabel>
        </Field>
        {error && (
          <p role="alert" className="text-xs text-destructive">
            {error}
          </p>
        )}
      </div>
    </OverlayCard>
  );
}

export function ConfirmCard({
  title,
  description,
  confirmLabel = '确认',
  destructive = false,
}: {
  title: string;
  description: string;
  confirmLabel?: string;
  destructive?: boolean;
}) {
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);

  const cancel = () => {
    if (submittingRef.current) return;
    void window.envApi.resolveOverlay(false);
  };

  const confirm = () => {
    if (submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    void Promise.resolve(window.envApi.resolveOverlay(true)).finally(() => {
      submittingRef.current = false;
      setSubmitting(false);
    });
  };

  return (
    <OverlayCard
      title={title}
      description={description}
      onClose={cancel}
      footer={
        <>
          <Button type="button" variant="ghost" onClick={cancel} disabled={submitting}>
            取消
          </Button>
          <Button
            type="button"
            variant={destructive ? 'destructive' : 'default'}
            disabled={submitting}
            onClick={confirm}
          >
            {confirmLabel}
          </Button>
        </>
      }
    />
  );
}
