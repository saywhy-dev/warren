import { useRef } from 'react';
import { Icon } from '@/components/icons';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import type { PendingDirtyHibernate } from '@/state/environment-store';

interface Props {
  target: PendingDirtyHibernate | null;
  busy?: boolean;
  onCancel: () => void;
  onPin: (target: PendingDirtyHibernate) => void | Promise<void>;
  onDiscardAndHibernate: (target: PendingDirtyHibernate) => void | Promise<void>;
}

/**
 * 手动休眠存在未提交编辑（或编辑态未知）环境时的三选一知情确认框。
 * 默认焦点停在安全项「暂不休眠」，避免误操作销毁草稿。
 */
export function DirtyHibernateDialog({ target, busy = false, onCancel, onPin, onDiscardAndHibernate }: Props) {
  const cancelRef = useRef<HTMLButtonElement>(null);

  return (
    <AlertDialog
      open={Boolean(target)}
      onOpenChange={(open) => {
        if (!open && !busy) onCancel();
      }}
    >
      <AlertDialogContent data-slot="dirty-hibernate-dialog" initialFocus={cancelRef} className="sm:max-w-[460px]">
        <AlertDialogHeader>
          <AlertDialogTitle className="flex items-center gap-2">
            <Icon name="AlertTriangle" className="size-4 shrink-0 text-[var(--warning)]" />
            <span>休眠「{target?.envName ?? ''}」前请确认</span>
          </AlertDialogTitle>
          <AlertDialogDescription>
            {target?.dirtiness === 'unknown'
              ? `该环境存在可能未提交的页面编辑（涉及 ${target.dirtyTabCount} 个标签，含无法确认状态的页面），休眠后页面重新加载可能丢失草稿。`
              : `该环境存在未提交的页面编辑（涉及 ${target?.dirtyTabCount ?? 1} 个标签），休眠后页面重新加载可能丢失草稿。`}
            休眠仅保留登录状态与标签网址。
          </AlertDialogDescription>
          {target?.reconfirmReason === 'edited-during-confirm' && (
            <output
              data-slot="dirty-hibernate-reconfirm"
              className="mt-1 flex items-start gap-2 rounded-[var(--radius-sm)] border border-warning/40 bg-warning-soft px-2.5 py-2 text-xs text-warning-text"
            >
              <Icon name="AlertTriangle" className="mt-0.5 size-3.5 shrink-0" />
              <span>确认期间页面产生了新的未保存编辑，请再次确认是否放弃（涉及 {target.dirtyTabCount} 个标签）。</span>
            </output>
          )}
        </AlertDialogHeader>

        <AlertDialogFooter className="flex-wrap sm:justify-between">
          <AlertDialogCancel ref={cancelRef} data-slot="dirty-hibernate-cancel" disabled={busy}>
            暂不休眠
          </AlertDialogCancel>
          <div className="flex flex-col-reverse gap-2 sm:flex-row">
            <Button
              variant="secondary"
              data-slot="dirty-hibernate-pin"
              disabled={busy}
              onClick={() => target && void onPin(target)}
            >
              <Icon name="Lock" className="size-3.5" />
              设为固定（免自动休眠）
            </Button>
            <AlertDialogAction
              variant="destructive"
              data-slot="dirty-hibernate-confirm"
              disabled={busy}
              onClick={() => target && void onDiscardAndHibernate(target)}
            >
              仍要休眠（放弃未保存内容）
            </AlertDialogAction>
          </div>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
