import { hostEnvApi } from '@/lib/host-bridge';
import {
  useEffect,
  useId,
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
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { ProxyField, getProxyFieldState } from '@/app/overlay-proxy-field';
import { formatUiError } from '@/lib/labels';
import { cn, isImeEvent } from '@/lib/utils';
import { getEnvironmentSnapshot } from '@/state/environment-store';
import { elevatedDialogSurfaceClass } from '@/theme/surface';
import { hasProxyCredentials, stripProxyCredentials } from '@shared/redact';
import {
  nextAvailableEnvironmentId,
  suggestEnvironmentId,
  type Environment,
  type Group,
  type PluginApprovalOverlayRequest,
  type SecretInputOverlayRequest,
} from '@shared/types';
import { ENVIRONMENT_ID_MAX, ENVIRONMENT_ID_RE, ENVIRONMENT_NAME_MAX, START_URL_MAX } from '@shared/validation';

const DEFAULT_START_URL = '';
const START_URL_PLACEHOLDER = '留空默认打开内置协作起始页 warren://newtab';
const UNGROUPED_VALUE = '__ungrouped__';

function createOperationId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `op-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function isGroupNotFoundError(err: unknown): boolean {
  if (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: unknown }).code === 'GROUP_NOT_FOUND'
  ) {
    return true;
  }
  const message = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  return /GROUP_NOT_FOUND|unknown group/i.test(message);
}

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
  const titleId = useId();
  const descriptionId = useId();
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
      aria-labelledby={titleId}
      aria-describedby={description ? descriptionId : undefined}
      className={cn(
        elevatedDialogSurfaceClass,
        'warren-dialog-enter relative z-10 m-0 flex max-h-[calc(100vh-32px)] w-full max-w-[440px] flex-col overflow-hidden border-0 p-0 text-[13px] outline-none',
        className,
      )}
    >
      <div className="flex shrink-0 flex-col gap-1 px-5 pt-5 pb-3.5 pr-12">
        <h2 id={titleId} className="text-[15px] leading-snug font-semibold text-foreground">
          {title}
        </h2>
        {description ? (
          <p id={descriptionId} className="text-xs leading-relaxed text-muted-foreground">
            {description}
          </p>
        ) : null}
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

function validateCreateEnvFields(input: {
  name: string;
  committedName: string;
  id: string;
  idManual: boolean;
  proxy: string;
  startUrl: string;
  existingIds: ReadonlySet<string>;
}) {
  const trimmedName = input.name.trim();
  const trimmedCommittedName = input.committedName.trim();
  const autoId = trimmedCommittedName ? suggestEnvironmentId(trimmedCommittedName) : '';
  const effectiveId = (input.idManual ? input.id : autoId).trim().toLowerCase();
  const nameTooLong = trimmedName.length > ENVIRONMENT_NAME_MAX;
  const idTooLong = effectiveId.length > ENVIRONMENT_ID_MAX;
  const idInvalid =
    Boolean(effectiveId) &&
    !idTooLong &&
    (!ENVIRONMENT_ID_RE.test(effectiveId) || effectiveId === '.' || effectiveId === '..');
  const idConflict = Boolean(effectiveId) && !idTooLong && !idInvalid && input.existingIds.has(effectiveId);
  const proxyState = getProxyFieldState(input.proxy);
  const startUrlTooLong = input.startUrl.trim().length > START_URL_MAX;
  const hasValidationError =
    nameTooLong ||
    idTooLong ||
    idInvalid ||
    idConflict ||
    proxyState.tooLong ||
    Boolean(proxyState.error) ||
    startUrlTooLong;
  return {
    trimmedName,
    autoId,
    effectiveId,
    nameTooLong,
    idTooLong,
    idInvalid,
    idConflict,
    proxyState,
    startUrlTooLong,
    hasValidationError,
  };
}

function CreateEnvGroupField({
  groups,
  targetGroupId,
  staleGroupId,
  onSelectGroup,
}: {
  groups: Group[];
  targetGroupId: string;
  staleGroupId: string | null;
  onSelectGroup: (groupId: string) => void;
}) {
  const groupSelectValue = targetGroupId || UNGROUPED_VALUE;
  const hasStaleSelected = Boolean(staleGroupId && targetGroupId === staleGroupId);
  return (
    <Field>
      <FieldLabel htmlFor="overlay-new-env-group">所属分组</FieldLabel>
      <Select
        value={groupSelectValue}
        onValueChange={(value) => onSelectGroup(value === UNGROUPED_VALUE ? '' : String(value))}
      >
        <SelectTrigger id="overlay-new-env-group" aria-label="所属分组">
          <SelectValue>
            {(value) => {
              const key = String(value ?? UNGROUPED_VALUE);
              if (key === UNGROUPED_VALUE) return '不分组';
              const matched = groups.find((item) => item.id === key);
              if (matched) return matched.name;
              return staleGroupId === key ? `${key}（已删除）` : key;
            }}
          </SelectValue>
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={UNGROUPED_VALUE}>不分组</SelectItem>
          {groups.map((group) => (
            <SelectItem key={group.id} value={group.id}>
              {group.name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {hasStaleSelected && (
        <div className="flex items-center justify-between gap-2 text-[11px] text-warning-text">
          <span>原选分组已不存在，请重新选择或改为「不分组」。</span>
          <Button type="button" size="xs" variant="outline" onClick={() => onSelectGroup('')}>
            改选不分组
          </Button>
        </div>
      )}
    </Field>
  );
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
  const [committedName, setCommittedName] = useState('');
  const [id, setId] = useState('');
  const [idManual, setIdManual] = useState(false);
  const [proxy, setProxy] = useState('');
  const [startUrl, setStartUrl] = useState(DEFAULT_START_URL);
  const [headed, setHeaded] = useState(true);
  const [targetGroupId, setTargetGroupId] = useState(initialGroupId ?? '');
  const [groups, setGroups] = useState<Group[]>([]);
  const [existingIds, setExistingIds] = useState<Set<string>>(
    () => new Set(getEnvironmentSnapshot().environments.map((item) => item.id.toLowerCase())),
  );
  const [staleGroupId, setStaleGroupId] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submittingRef = useRef(false);
  const nameComposingRef = useRef(false);
  const idComposingRef = useRef(false);
  const operationIdRef = useRef<string>(createOperationId());
  const nameRef = useRef<HTMLInputElement>(null);

  const bumpOperationId = () => {
    operationIdRef.current = createOperationId();
  };

  useEffect(() => {
    const frame = requestAnimationFrame(() => nameRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, []);

  useEffect(() => {
    let cancelled = false;
    void hostEnvApi
      .groups()
      .then((list) => {
        if (!cancelled && Array.isArray(list)) setGroups(list);
      })
      .catch((err) => console.warn('[create-env] 加载分组列表失败:', formatUiError(err)));
    void hostEnvApi
      .list()
      .then((envs) => {
        if (!cancelled && Array.isArray(envs)) {
          setExistingIds(new Set(envs.map((item) => item.id.toLowerCase())));
        }
      })
      .catch((err) => console.warn('[create-env] 加载环境列表失败:', formatUiError(err)));
    return () => {
      cancelled = true;
    };
  }, []);

  const refreshGroups = async (): Promise<Group[]> => {
    try {
      const list = await hostEnvApi.groups();
      if (Array.isArray(list)) {
        setGroups(list);
        return list;
      }
    } catch (err) {
      console.warn('[create-env] 刷新分组列表失败:', formatUiError(err));
    }
    return groups;
  };

  const dirty =
    name.trim() !== '' ||
    idManual ||
    proxy.trim() !== '' ||
    startUrl.trim() !== DEFAULT_START_URL ||
    !headed ||
    targetGroupId !== (initialGroupId ?? '');
  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  const v = validateCreateEnvFields({ name, committedName, id, idManual, proxy, startUrl, existingIds });

  const cancel = () => {
    if (onRequestClose) onRequestClose();
    else void hostEnvApi.resolveOverlay(null);
  };

  const selectGroup = (nextGroupId: string) => {
    setTargetGroupId(nextGroupId);
    if (nextGroupId !== staleGroupId) {
      setStaleGroupId(null);
      setError(null);
    }
    bumpOperationId();
  };

  const submit = async () => {
    if (!v.effectiveId || v.hasValidationError || submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    setError(null);
    try {
      const created = await hostEnvApi.create({
        id: v.effectiveId,
        name: v.trimmedName || v.effectiveId,
        proxy: proxy.trim() || undefined,
        startUrl: startUrl.trim() || undefined,
        headed,
        groupId: targetGroupId || undefined,
        operationId: operationIdRef.current,
      });
      await hostEnvApi.resolveOverlay(created);
    } catch (err) {
      if (isGroupNotFoundError(err)) {
        const missingId = targetGroupId || initialGroupId || '';
        const latestGroups = await refreshGroups();
        const stillExists = missingId && latestGroups.some((item) => item.id === missingId);
        if (!stillExists && missingId) {
          setStaleGroupId(missingId);
          setError(`原选分组「${missingId}」已被删除，请改选其他分组或选择「不分组」后重试。`);
        } else {
          setError('所选分组已失效，请重新选择分组或「不分组」后重试。');
        }
      } else {
        setError(formatUiError(err, '创建环境失败'));
      }
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  return (
    <OverlayCard
      title="新建环境"
      description="一个环境 = 独立浏览器存储 + 独立出口，默认打开内置双空间协作起始页。"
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
          <Button type="submit" disabled={!v.effectiveId || v.hasValidationError || submitting}>
            {submitting ? '创建中…' : '创建'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3.5 py-1">
        <Field>
          <div className="flex items-center justify-between gap-2">
            <FieldLabel htmlFor="overlay-new-env-name">环境名称</FieldLabel>
            <span
              className={cn(
                'text-[11px] tabular-nums',
                v.nameTooLong ? 'font-medium text-destructive' : 'text-subtle-foreground',
              )}
            >
              {name.length}/{ENVIRONMENT_NAME_MAX}
            </span>
          </div>
          <Input
            ref={nameRef}
            id="overlay-new-env-name"
            value={name}
            maxLength={ENVIRONMENT_NAME_MAX}
            aria-invalid={v.nameTooLong || undefined}
            onKeyDown={blockImeEnter}
            onCompositionStart={() => {
              nameComposingRef.current = true;
            }}
            onCompositionEnd={(event) => {
              nameComposingRef.current = false;
              const next = event.currentTarget.value;
              setName(next);
              setCommittedName(next);
              bumpOperationId();
            }}
            onChange={(event) => {
              const next = event.target.value;
              setName(next);
              if (!nameComposingRef.current && !isImeEvent(event)) setCommittedName(next);
              bumpOperationId();
            }}
            placeholder="例如 北京门店01 / shop-us-01"
          />
          {v.nameTooLong && (
            <p role="alert" className="text-[11px] text-destructive">
              环境名称不能超过 {ENVIRONMENT_NAME_MAX} 个字符（当前 {v.trimmedName.length} 个）。
            </p>
          )}
        </Field>
        <Field>
          <div className="flex items-center justify-between gap-2">
            <FieldLabel htmlFor="overlay-new-env-id">环境 ID（唯一标识）</FieldLabel>
            {idManual && (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                data-slot="env-id-reset-auto"
                className="h-5 px-1.5 text-[11px]"
                onClick={() => {
                  setIdManual(false);
                  setId('');
                  setCommittedName(name);
                  setError(null);
                  bumpOperationId();
                }}
              >
                恢复自动生成
              </Button>
            )}
          </div>
          <Input
            id="overlay-new-env-id"
            value={idManual ? id : v.autoId}
            aria-invalid={v.idInvalid || v.idTooLong || v.idConflict || undefined}
            onKeyDown={blockImeEnter}
            onCompositionStart={() => {
              idComposingRef.current = true;
            }}
            onCompositionEnd={(event) => {
              idComposingRef.current = false;
              setIdManual(true);
              setId(event.currentTarget.value.toLowerCase());
              bumpOperationId();
            }}
            onChange={(event) => {
              const next = event.target.value;
              setIdManual(true);
              setId(idComposingRef.current || isImeEvent(event) ? next : next.toLowerCase());
              bumpOperationId();
            }}
            placeholder="例如 env-01-7k3m9a（根据名称自动生成，可手动修改）"
            className="font-mono text-xs"
          />
          {v.idTooLong && (
            <p role="alert" data-slot="env-id-too-long" className="text-[11px] text-destructive">
              环境标识不能超过 {ENVIRONMENT_ID_MAX} 个字符（当前 {v.effectiveId.length} 个）。
            </p>
          )}
          {v.idInvalid && (
            <p role="alert" className="text-[11px] text-destructive">
              仅支持以小写字母或数字开头，包含小写字母、数字、点、下划线或短横线。
            </p>
          )}
          {v.idConflict && (
            <div
              data-slot="env-id-conflict"
              role="alert"
              className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-warning-text"
            >
              <span>标识「{v.effectiveId}」已存在，请更换或点击自动避重。</span>
              <Button
                type="button"
                size="xs"
                variant="outline"
                data-slot="env-id-pick-available"
                onClick={() => {
                  setIdManual(true);
                  setId(nextAvailableEnvironmentId(v.effectiveId || v.autoId || 'env', existingIds));
                  setError(null);
                  bumpOperationId();
                }}
              >
                换一个可用标识
              </Button>
            </div>
          )}
        </Field>
        {(groups.length > 0 || Boolean(initialGroupId) || Boolean(staleGroupId)) && (
          <CreateEnvGroupField
            groups={groups}
            targetGroupId={targetGroupId}
            staleGroupId={staleGroupId}
            onSelectGroup={selectGroup}
          />
        )}
        <ProxyField
          id="overlay-new-env-proxy"
          value={proxy}
          placeholder="http://host:port（留空直连）"
          tooLong={v.proxyState.tooLong}
          error={v.proxyState.error}
          hasCreds={v.proxyState.hasCreds}
          onKeyDown={blockImeEnter}
          onChange={(next) => {
            setProxy(next);
            bumpOperationId();
          }}
        />
        <Field>
          <FieldLabel htmlFor="overlay-new-env-start-url">启动 URL</FieldLabel>
          <Input
            id="overlay-new-env-start-url"
            value={startUrl}
            aria-invalid={v.startUrlTooLong || undefined}
            onKeyDown={blockImeEnter}
            onChange={(event) => {
              setStartUrl(event.target.value);
              bumpOperationId();
            }}
            placeholder={START_URL_PLACEHOLDER}
          />
          {v.startUrlTooLong && (
            <p role="alert" data-slot="env-start-url-too-long" className="text-[11px] text-destructive">
              启动 URL 不能超过 {START_URL_MAX} 个字符（当前 {startUrl.trim().length} 个）。
            </p>
          )}
        </Field>
        <Field orientation="horizontal">
          <Switch
            id="overlay-new-env-headed"
            checked={headed}
            onCheckedChange={(checked) => {
              setHeaded(checked);
              bumpOperationId();
            }}
          />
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
  const nameTooLong = name.trim().length > ENVIRONMENT_NAME_MAX;
  const trimmedProxy = proxy.trim();
  const prevProxy = (environment.proxy ?? '').trim();
  const sameNormalizedProxy = (() => {
    if (trimmedProxy === prevProxy) return true;
    if (!environment.hasProxyCredentials || !trimmedProxy || !prevProxy || hasProxyCredentials(trimmedProxy)) {
      return false;
    }
    return stripProxyCredentials(trimmedProxy) === stripProxyCredentials(prevProxy);
  })();
  const proxyChanged = !sameNormalizedProxy;
  const proxyFieldState = getProxyFieldState(proxy);
  const proxyTooLong = proxyChanged && proxyFieldState.tooLong;
  const proxyError = proxyChanged ? proxyFieldState.error : null;
  const proxyHasCreds = proxyFieldState.hasCreds;
  const startUrlTooLong = startUrl.trim().length > START_URL_MAX;
  const hasValidationError = nameTooLong || proxyTooLong || Boolean(proxyError) || startUrlTooLong;

  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  const cancel = () => {
    if (onRequestClose) onRequestClose();
    else void hostEnvApi.resolveOverlay(null);
  };

  const submit = async () => {
    const trimmedName = name.trim();
    if (!trimmedName || hasValidationError || submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    setError(null);
    try {
      // 仅当代理输入值实际发生变化（且在有凭据场景下非仅大小写/尾斜杠归一化等价）时才传递 proxy
      const patch = {
        name: trimmedName,
        ...(proxyChanged ? { proxy: trimmedProxy } : {}),
        startUrl: startUrl.trim(),
        headed,
      };
      const updated = await hostEnvApi.update(environment.id, patch);
      await hostEnvApi.resolveOverlay(updated);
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
          <code className="rounded-[var(--radius-xs)] bg-surface-fog px-1.5 py-0.5 font-mono text-[11px] text-foreground">
            {environment.id}
          </code>
          {environment.status === 'running' && ' · 正在运行：代理修改立即生效；启动 URL 与「自动切换」下次启动生效'}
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
          <Button type="submit" disabled={!name.trim() || hasValidationError || submitting}>
            {submitting ? '保存中…' : '保存'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3.5 py-1">
        <Field>
          <div className="flex items-center justify-between gap-2">
            <FieldLabel htmlFor="overlay-edit-env-name">显示名</FieldLabel>
            <span
              className={cn(
                'text-[11px] tabular-nums',
                nameTooLong ? 'font-medium text-destructive' : 'text-subtle-foreground',
              )}
            >
              {name.length}/{ENVIRONMENT_NAME_MAX}
            </span>
          </div>
          <Input
            ref={nameRef}
            id="overlay-edit-env-name"
            value={name}
            maxLength={ENVIRONMENT_NAME_MAX}
            aria-invalid={nameTooLong || undefined}
            onKeyDown={blockImeEnter}
            onChange={(event) => setName(event.target.value)}
            placeholder={environment.id}
          />
          {nameTooLong && (
            <p role="alert" className="text-[11px] text-destructive">
              环境名称不能超过 {ENVIRONMENT_NAME_MAX} 个字符（当前 {name.trim().length} 个）。
            </p>
          )}
        </Field>
        <ProxyField
          id="overlay-edit-env-proxy"
          value={proxy}
          placeholder="http://host:port（清空后恢复直连）"
          tooLong={proxyTooLong}
          error={proxyError}
          hasCreds={proxyHasCreds}
          credsPreserved={!proxyChanged && Boolean(environment.hasProxyCredentials)}
          replacingCreds={Boolean(environment.hasProxyCredentials) && proxyHasCreds}
          willClear={willClearProxy}
          onClearProxy={() => setProxy('')}
          onKeyDown={blockImeEnter}
          onChange={setProxy}
        />
        <Field>
          <FieldLabel htmlFor="overlay-edit-env-start-url">启动 URL</FieldLabel>
          <Input
            id="overlay-edit-env-start-url"
            value={startUrl}
            aria-invalid={startUrlTooLong || undefined}
            onKeyDown={blockImeEnter}
            onChange={(event) => setStartUrl(event.target.value)}
            placeholder={START_URL_PLACEHOLDER}
          />
          {startUrlTooLong && (
            <p role="alert" className="text-[11px] text-destructive">
              启动 URL 不能超过 {START_URL_MAX} 个字符（当前 {startUrl.trim().length} 个）。
            </p>
          )}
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
    void hostEnvApi.resolveOverlay(false);
  };

  const confirm = () => {
    if (submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    void Promise.resolve(hostEnvApi.resolveOverlay(true)).finally(() => {
      submittingRef.current = false;
      setSubmitting(false);
    });
  };

  return (
    <OverlayCard
      title={title}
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
    >
      <p className="text-xs leading-relaxed break-words whitespace-pre-wrap text-muted-foreground">{description}</p>
    </OverlayCard>
  );
}

/**
 * 系统安全审批卡（PA1 / B1 / B2 / H1 / M10）：
 * 仅能经 `overlay:approvalResolve` 专属 IPC + 一次性 `approvalNonce` 回传裁决，
 * 顶部不可折叠红色风险揭示文案与插件表单严格视觉区分。
 */
export function ApprovalCard({ request }: { request: PluginApprovalOverlayRequest }) {
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);

  const resolve = (approved: boolean) => {
    if (submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    void Promise.resolve(hostEnvApi.resolvePluginApproval(request.approvalNonce, approved)).finally(() => {
      submittingRef.current = false;
      setSubmitting(false);
    });
  };

  return (
    <OverlayCard
      title={request.title}
      description={request.summary}
      onClose={() => resolve(false)}
      className="max-w-[500px]"
      footer={
        <>
          <Button type="button" variant="ghost" onClick={() => resolve(false)} disabled={submitting}>
            拒绝
          </Button>
          <Button
            type="button"
            variant="destructive"
            data-slot="plugin-approval-approve"
            disabled={submitting}
            onClick={() => resolve(true)}
          >
            批准执行
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3 py-1">
        {request.riskWarnings.length > 0 && (
          <div
            role="alert"
            data-slot="plugin-approval-risk-banner"
            className="flex flex-col gap-1.5 rounded-[var(--radius-sm)] border border-destructive/60 bg-destructive/10 px-3 py-2.5 text-xs text-destructive"
          >
            {request.riskWarnings.map((warning, idx) => (
              <p key={idx} className="leading-relaxed font-medium">
                {warning}
              </p>
            ))}
          </div>
        )}
        {request.details.length > 0 && (
          <dl className="flex flex-col gap-1.5 rounded-[var(--radius-sm)] border border-border bg-muted/20 px-3 py-2.5 text-xs">
            {request.details.map((item, idx) => (
              <div key={idx} className="flex items-start justify-between gap-3">
                <dt className="shrink-0 text-muted-foreground">{item.label}</dt>
                <dd className="min-w-0 break-all text-right font-mono text-foreground">{item.value}</dd>
              </div>
            ))}
          </dl>
        )}
      </div>
    </OverlayCard>
  );
}

/**
 * 独立 `OverlayHost` 秘密录入表单（M8）：
 * 明文仅存在于本独立 `webContents`，直接经 `overlay:submitSecret` 提交主进程，零字节经过主窗 JS。
 */
export function SecretInputCard({ request }: { request: SecretInputOverlayRequest }) {
  const [value, setValue] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const frame = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, []);

  const cancel = () => {
    if (submitting) return;
    void hostEnvApi.resolveOverlay(null);
  };

  const submit = async (clear = false) => {
    if (submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      await hostEnvApi.submitSecretFromOverlay(request.target, clear ? '' : value);
      await hostEnvApi.resolveOverlay(true);
    } catch (err) {
      setError(formatUiError(err, '保存秘密失败'));
      setSubmitting(false);
    }
  };

  return (
    <OverlayCard
      title={request.title}
      description={request.description}
      onClose={cancel}
      onSubmit={(event) => {
        event.preventDefault();
        if (!value) return;
        void submit(false);
      }}
      footer={
        <>
          {request.configured && (
            <Button type="button" variant="destructive" onClick={() => void submit(true)} disabled={submitting}>
              清除已存秘密
            </Button>
          )}
          <Button type="button" variant="ghost" onClick={cancel} disabled={submitting}>
            取消
          </Button>
          <Button type="submit" disabled={!value || submitting}>
            {submitting ? '保存中…' : '安全保存'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3 py-1">
        <Field>
          <FieldLabel htmlFor="overlay-secret-input">{request.label}</FieldLabel>
          <Input
            ref={inputRef}
            id="overlay-secret-input"
            type="password"
            autoComplete="new-password"
            value={value}
            onKeyDown={blockImeEnter}
            onChange={(event) => setValue(event.target.value)}
            placeholder={
              request.decryptionFailed
                ? '原密文解密失败，请输入新值覆盖'
                : request.configured
                  ? '输入新值覆盖现有加密秘密'
                  : '请输入秘密值'
            }
          />
          <FieldDescription>
            此输入框运行在独立原生浮层进程中，明文不经过主窗口，并由系统 safeStorage 加密落盘。
          </FieldDescription>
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
