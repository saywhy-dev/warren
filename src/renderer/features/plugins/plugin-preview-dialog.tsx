/**
 * 第三方 / 本地 / Git 插件源装前零副作用预览确认框（P0-4 + P1-3）。
 */
import { useId, useState } from 'react';
import { Icon } from '@/components/icons';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import type { PluginSourcePreview } from '@shared/types';
import { PERMISSION_LABELS } from './plugin-card';
import { PluginTrustBadge } from './plugin-trust-badge';

export function PluginPreviewDialog({
  preview,
  installing,
  onClose,
  onConfirm,
}: {
  preview: PluginSourcePreview | null;
  installing: boolean;
  onClose: () => void;
  onConfirm: (options: { expectedDigest: string; allowTagMove: boolean }) => void;
}) {
  const [confirmedTagMoveKey, setConfirmedTagMoveKey] = useState('');
  const tagMoveCheckboxId = useId();
  const previewIdentity = preview ? `${preview.source}:${preview.digest}` : '';
  const allowTagMove = Boolean(previewIdentity && confirmedTagMoveKey === previewIdentity);

  const handleOpenChange = (open: boolean) => {
    if (!open && !installing) {
      setConfirmedTagMoveKey('');
      onClose();
    }
  };

  const blockedByTagMove = Boolean(preview?.gitTagMoved && !allowTagMove);
  const canConfirm = Boolean(preview && preview.compatible && !blockedByTagMove && !installing);

  return (
    <Dialog open={preview !== null} onOpenChange={handleOpenChange}>
      <DialogContent
        data-slot="plugin-source-preview-dialog"
        className="flex max-h-[84vh] flex-col gap-3 overflow-hidden sm:max-w-xl"
      >
        {preview && (
          <>
            <DialogHeader>
              <DialogTitle className="flex flex-wrap items-center gap-2">
                <span>
                  安装前预览 · {preview.name}（v{preview.version}）
                </span>
                <PluginTrustBadge trustTier={preview.trustTier} />
              </DialogTitle>
              <DialogDescription>
                零副作用预览：已在临时目录提取元数据并立即清理，尚未写入受管目录、未授权也未启动子进程。
              </DialogDescription>
            </DialogHeader>

            <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto pr-1 text-xs">
              <div className="grid grid-cols-1 gap-2 rounded-[var(--radius-md)] border border-border bg-muted/20 p-3 sm:grid-cols-2">
                <div className="flex flex-col gap-1">
                  <span className="text-[11px] text-muted-foreground">运行边界（runtime）</span>
                  <Badge variant={preview.runtime === 'host' ? 'warning' : 'outline'}>
                    {preview.runtime === 'host'
                      ? 'runtime: "host" · 全权 Node 进程'
                      : 'runtime: "sandbox" · 受限 VM 进程'}
                  </Badge>
                  <span className="text-[11px] text-muted-foreground">
                    {preview.runtime === 'host'
                      ? '拥有完整 Node 权限（读写文件、起子进程），非安全沙箱。'
                      : '运行在 node:vm 中（仅挡误用与越权，不挡恶意代码，非安全沙箱）。'}
                  </span>
                </div>
                <div className="flex flex-col gap-1">
                  <span className="text-[11px] text-muted-foreground">内容摘要（防 TOCTOU）</span>
                  <code className="break-all font-mono text-[10px] text-foreground">{preview.digest}</code>
                  <span className="text-[11px] text-muted-foreground">来源：{preview.source}</span>
                </div>
              </div>

              {!preview.compatible && (
                <Alert variant="destructive" data-slot="preview-incompatible-alert">
                  <Icon name="AlertTriangle" />
                  <AlertTitle>与当前 Warren 版本不兼容</AlertTitle>
                  <AlertDescription>
                    {preview.incompatibleReason ?? `apiVersion (${preview.apiVersion}) 不受支持`}
                  </AlertDescription>
                </Alert>
              )}

              {preview.gitTagMoved && (
                <Alert variant="warning" data-slot="preview-git-tag-moved-alert">
                  <Icon name="AlertTriangle" />
                  <AlertTitle>检测到 Git Tag / 引用指向变更</AlertTitle>
                  <AlertDescription className="flex flex-col gap-2">
                    <p>
                      引用 <code className="font-mono">{preview.gitTagMoved.ref ?? preview.source}</code> 从{' '}
                      <code className="font-mono">{preview.gitTagMoved.previousSha.slice(0, 8)}</code> 漂移到{' '}
                      <code className="font-mono">{preview.gitTagMoved.nextSha.slice(0, 8)}</code>
                      ，可能存在上游重指风险。
                    </p>
                    <div className="flex items-center gap-2 text-foreground">
                      <Checkbox
                        id={tagMoveCheckboxId}
                        checked={allowTagMove}
                        onCheckedChange={(checked) => setConfirmedTagMoveKey(checked ? previewIdentity : '')}
                      />
                      <label htmlFor={tagMoveCheckboxId} className="cursor-pointer select-none">
                        我已核验新提交 SHA，允许覆盖安装
                      </label>
                    </div>
                  </AlertDescription>
                </Alert>
              )}

              <div className="flex flex-col gap-1.5 rounded-[var(--radius-md)] border border-border p-3">
                <span className="font-medium text-foreground">
                  需要用户确认的敏感权限（{preview.confirmPermissions.length} 项）
                </span>
                {preview.confirmPermissions.length === 0 ? (
                  <span className="text-muted-foreground">无额外敏感确认权限。</span>
                ) : (
                  <div className="flex flex-wrap items-center gap-1.5">
                    {preview.confirmPermissions.map((permission) => (
                      <Badge key={permission} variant="warning" title={permission}>
                        {PERMISSION_LABELS[permission] ?? permission}
                      </Badge>
                    ))}
                  </div>
                )}
              </div>
            </div>

            <DialogFooter>
              <Button variant="outline" disabled={installing} onClick={() => handleOpenChange(false)}>
                取消
              </Button>
              <Button
                data-slot="plugin-source-confirm-install"
                disabled={!canConfirm}
                onClick={() => onConfirm({ expectedDigest: preview.digest, allowTagMove })}
              >
                {installing ? '安装中…' : '确认安装'}
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
