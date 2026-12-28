import { useCallback, useEffect, useRef, useState } from 'react';
import { CommandBarCard } from '@/app/overlay-command-bar';
import { FormCard } from '@/app/overlay-form';
import { OverlayMenuCard } from '@/app/overlay-menu';
import { ApprovalCard, ConfirmCard, CreateEnvCard, EditEnvCard, SecretInputCard } from '@/app/overlay-dialogs';
import { Button } from '@/components/ui/button';
import { hostEnvApi } from '@/lib/host-bridge';
import { useStandaloneThemeSync } from '@/lib/theme';
import { cn, isImeEvent } from '@/lib/utils';
import { elevatedMenuSurfaceClass } from '@/theme/surface';
import type { OverlayRequest } from '@shared/types';

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function collectFocusableElements(container: HTMLElement): HTMLElement[] {
  return [...container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)].filter((el) => {
    if (el.tabIndex < 0) return false;
    if (el.getAttribute('aria-hidden') === 'true') return false;
    if (el.closest('[inert], [hidden]')) return false;
    return true;
  });
}

function requestIdentity(request: OverlayRequest | null): string {
  if (!request) return 'none';
  if (request.kind === 'edit-env') return `edit-env:${request.environment.id}`;
  if (request.kind === 'form') return `form:${request.title}:${request.fields.map((f) => f.key).join(',')}`;
  if (request.kind === 'confirm') return `confirm:${request.title}`;
  if (request.kind === 'pluginApproval') return `pluginApproval:${request.approvalNonce}`;
  if (request.kind === 'secret-input') return `secret-input:${request.target.pluginId}:${request.target.key}`;
  return request.kind;
}

/**
 * OverlayHost 的独立渲染入口（加载 `index.html?surface=overlay`）。
 * 常驻预热在 WindowLayerManager 最顶层 `'overlay'` 槽位，弹窗零延迟且不藏底层网页。
 */
export function OverlayRoot() {
  useStandaloneThemeSync();
  const [requestEntry, setRequestEntry] = useState<{ request: OverlayRequest | null; seq: number }>({
    request: null,
    seq: 0,
  });
  const request = requestEntry.request;
  const [dirty, setDirty] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [prevSeq, setPrevSeq] = useState(0);
  const containerRef = useRef<HTMLDivElement>(null);

  if (requestEntry.seq !== prevSeq) {
    setPrevSeq(requestEntry.seq);
    setDirty(false);
    setConfirmDiscard(false);
  }

  useEffect(() => {
    let alive = true;
    let pushed = false;
    const unsub = hostEnvApi.onOverlayState((next) => {
      if (!alive) return;
      pushed = true;
      setRequestEntry((prev) => ({ request: next, seq: prev.seq + 1 }));
    });
    void hostEnvApi
      .getOverlayState()
      .then((initial) => {
        if (!alive || pushed) return;
        setRequestEntry((prev) => ({ request: initial, seq: prev.seq + 1 }));
      })
      .catch((err) => {
        console.warn('[overlay-root] getOverlayState failed:', err instanceof Error ? err.message : String(err));
      });
    return () => {
      alive = false;
      unsub();
    };
  }, []);

  const showDiscardPrompt = Boolean(dirty && confirmDiscard);

  const forceClose = useCallback(() => {
    setDirty(false);
    setConfirmDiscard(false);
    if (request?.kind === 'pluginApproval') {
      void hostEnvApi.resolvePluginApproval(request.approvalNonce, false);
      return;
    }
    void hostEnvApi.resolveOverlay(null);
  }, [request]);

  const requestClose = useCallback(() => {
    if (!dirty || confirmDiscard) {
      forceClose();
      return;
    }
    setConfirmDiscard(true);
  }, [dirty, confirmDiscard, forceClose]);

  useEffect(() => {
    // 顶层菜单自带键盘导航（方向键 / Enter / Esc / Tab），不参与模态焦点陷阱。
    if (!request || request.kind === 'menu') return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (
          event.defaultPrevented ||
          isImeEvent(event) ||
          Boolean(
            document.querySelector(
              '[data-slot="select-content"][data-open], [role="listbox"]:not([data-inline-results="true"])',
            ),
          )
        ) {
          return;
        }
        event.preventDefault();
        requestClose();
        return;
      }

      if (event.key === 'Tab') {
        const container = containerRef.current;
        if (!container) return;
        const activeEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        // 放行挂载在 document.body 的 portal（如 Select / DropdownMenu 弹层），避免破坏组件库内部键盘导航
        if (
          activeEl &&
          !container.contains(activeEl) &&
          activeEl !== document.body &&
          activeEl !== document.documentElement
        ) {
          return;
        }
        const focusables = collectFocusableElements(container);
        if (focusables.length === 0) return;
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        if (event.shiftKey) {
          if (!activeEl || activeEl === first || !container.contains(activeEl)) {
            event.preventDefault();
            last.focus();
          }
        } else if (!activeEl || activeEl === last || !container.contains(activeEl)) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [request, requestClose]);

  if (!request) return null;
  if (request.kind === 'menu') return <OverlayMenuCard key={`menu:${requestEntry.seq}`} request={request} />;

  const cardKey = `${requestIdentity(request)}:${requestEntry.seq}`;

  return (
    <div
      ref={containerRef}
      data-slot="overlay-root"
      className={cn(
        'fixed inset-0 flex flex-col items-center justify-start overflow-y-auto p-4',
        request.kind === 'command-bar' && 'pt-[clamp(16px,12vh,112px)]',
      )}
    >
      <button
        type="button"
        aria-label="关闭浮层"
        tabIndex={-1}
        onClick={requestClose}
        className="fixed inset-0 cursor-default bg-dialog-overlay backdrop-blur-[var(--blur-dialog)]"
      />
      <div
        data-slot="overlay-scroll-frame"
        className={cn('flex w-full flex-col items-center', request.kind !== 'command-bar' && 'my-auto')}
      >
        {showDiscardPrompt && (
          <div
            role="alert"
            data-slot="overlay-dirty-guard"
            className={cn(
              elevatedMenuSurfaceClass,
              'relative z-20 mb-2.5 flex w-full max-w-[440px] items-center justify-between gap-3 border border-border-strong px-3.5 py-2.5 text-xs',
            )}
          >
            <span className="text-foreground">表单有未保存更改，确认放弃并关闭？</span>
            <div className="flex shrink-0 items-center gap-1.5">
              <Button type="button" size="xs" variant="ghost" onClick={() => setConfirmDiscard(false)}>
                继续编辑
              </Button>
              <Button type="button" size="xs" variant="destructive" onClick={forceClose}>
                放弃更改
              </Button>
            </div>
          </div>
        )}
        {request.kind === 'create-env' && (
          <CreateEnvCard
            key={cardKey}
            initialGroupId={request.initialGroupId}
            onDirtyChange={setDirty}
            onRequestClose={requestClose}
          />
        )}
        {request.kind === 'edit-env' && (
          <EditEnvCard
            key={cardKey}
            environment={request.environment}
            onDirtyChange={setDirty}
            onRequestClose={requestClose}
          />
        )}
        {request.kind === 'form' && (
          <FormCard key={cardKey} request={request} onDirtyChange={setDirty} onRequestClose={requestClose} />
        )}
        {request.kind === 'confirm' && (
          <ConfirmCard
            key={cardKey}
            title={request.title}
            description={request.description}
            confirmLabel={request.confirmLabel}
            destructive={request.destructive}
          />
        )}
        {request.kind === 'pluginApproval' && <ApprovalCard key={cardKey} request={request} />}
        {request.kind === 'secret-input' && <SecretInputCard key={cardKey} request={request} />}
        {request.kind === 'command-bar' && <CommandBarCard key={cardKey} initialQuery={request.initialQuery} />}
      </div>
    </div>
  );
}
