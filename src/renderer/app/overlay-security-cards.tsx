import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { OverlayCard } from '@/app/overlay-card';
import { Button } from '@/components/ui/button';
import { Field, FieldDescription, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { hostEnvApi } from '@/lib/host-bridge';
import { formatUiError } from '@/lib/labels';
import { isImeEvent } from '@/lib/utils';
import type { PluginApprovalOverlayRequest, SecretInputOverlayRequest } from '@shared/types';

function blockImeEnter(event: ReactKeyboardEvent<HTMLInputElement>): void {
  if (event.key === 'Enter' && isImeEvent(event)) {
    event.preventDefault();
  }
}

/**
 * 系统安全审批卡（PA1 / B1 / B2 / H1 / M10 / OD-2）：
 * 仅能经 `overlay:approvalResolve` 专属 IPC + 一次性 `approvalNonce` 回传裁决，
 * 顶部不可折叠红色风险揭示文案与插件表单严格视觉区分。
 */
export function ApprovalCard({ request }: { request: PluginApprovalOverlayRequest }) {
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const fillMeta = request.unrestrictedFillMeta;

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
        {fillMeta && (
          <div
            data-slot="unrestricted-fill-meta"
            className="flex flex-col gap-2 rounded-[var(--radius-sm)] border border-warning/60 bg-warning/10 px-3 py-2.5 text-xs"
          >
            <div className="flex flex-col gap-0.5">
              <span className="text-[11px] font-medium text-muted-foreground">完整目标站点 Origin</span>
              <code className="break-all font-mono text-[13px] font-semibold text-foreground">{fillMeta.origin}</code>
            </div>
            {fillMeta.frameOrigin && fillMeta.frameOrigin !== fillMeta.origin && (
              <div className="flex flex-col gap-0.5 border-t border-warning/30 pt-2">
                <span className="text-[11px] font-medium text-destructive">跨源目标子帧 Origin</span>
                <code className="break-all font-mono text-[13px] font-semibold text-destructive">
                  {fillMeta.frameOrigin}
                </code>
              </div>
            )}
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
