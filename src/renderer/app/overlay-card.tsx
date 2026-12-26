import { useId, type FormEvent, type ReactNode } from 'react';
import { Icon } from '@/components/icons';
import { IconButton } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { elevatedDialogSurfaceClass } from '@/theme/surface';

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
        'warren-dialog-enter relative z-10 m-0 flex w-full max-w-[440px] flex-col border-0 p-0 text-[13px] outline-none [@media(min-height:420px)]:max-h-[calc(100vh-32px)] [@media(min-height:420px)]:overflow-hidden',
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
        <form
          className="flex flex-col [@media(min-height:420px)]:min-h-0 [@media(min-height:420px)]:flex-1 [@media(min-height:420px)]:overflow-hidden"
          onSubmit={onSubmit}
        >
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
