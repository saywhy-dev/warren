import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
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
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemTitle,
  SettingsSection,
} from '@/components/ui/item-group';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { hostEnvApi } from '@/lib/host-bridge';
import { formatUiError } from '@/lib/labels';
import { cn } from '@/lib/utils';
import type { AppUpdateInstallPreflight, AppUpdateStatus, UpdateInterval } from '@shared/types';
import { getSettingMeta, settingTargetClass } from './settings-registry';

const UPDATES_META = getSettingMeta('general.updates');
const UPDATE_INTERVAL_META = getSettingMeta('general.update-interval');
const UPDATE_VERSION_META = getSettingMeta('general.update-version');

const UPDATE_INTERVALS: Array<{ value: UpdateInterval; label: string }> = [
  { value: 'off', label: '关闭自动检查' },
  { value: '6h', label: '每 6 小时' },
  { value: '24h', label: '每天' },
  { value: '7d', label: '每周' },
];

function formatBytes(bytes: number): string {
  const safe = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  if (safe < 1024) return `${Math.round(safe)} B`;
  if (safe < 1024 * 1024) return `${(safe / 1024).toFixed(1)} KB`;
  return `${(safe / (1024 * 1024)).toFixed(1)} MB`;
}

function describeUpdateStatus(update: AppUpdateStatus | undefined, isDownloading: boolean): string {
  if (update?.error) return update.error;
  if (isDownloading) return '正在下载更新包…';
  if (update?.available) return `可更新到 ${update.latest?.version}`;
  if (update?.blockedVersion) {
    return `已阻止自动重复安装 v${update.blockedVersion}（点击「检查更新」可重试）`;
  }
  if (update?.checkedAt) return '已是最新';
  return '尚未检查更新';
}

function UpdateProgressBar({ progressBytes, totalBytes }: { progressBytes: number; totalBytes?: number }) {
  const hasTotal = typeof totalBytes === 'number' && Number.isFinite(totalBytes) && totalBytes > 0;
  const percent = hasTotal ? Math.min(100, Math.round((progressBytes / totalBytes) * 100)) : undefined;
  return (
    <div data-slot="app-update-progress" className="mt-1.5 flex w-full max-w-sm flex-col gap-1">
      <div className="flex items-center justify-between gap-2 text-[11px] tabular-nums text-muted-foreground">
        <span>
          {hasTotal
            ? `${formatBytes(progressBytes)} / ${formatBytes(totalBytes)}`
            : `已下载 ${formatBytes(progressBytes)}`}
        </span>
        {percent !== undefined && <span>{percent}%</span>}
      </div>
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-control">
        <div
          className={cn(
            'h-full rounded-full bg-accent-seed transition-all duration-150 motion-reduce:transition-none',
            !hasTotal && 'w-1/3 animate-pulse',
          )}
          style={hasTotal ? { width: `${percent}%` } : undefined}
        />
      </div>
    </div>
  );
}

interface UpdateVersionRowProps {
  update: AppUpdateStatus | undefined;
  isDownloading: boolean;
  checking: boolean;
  cancellingUpdate: boolean;
  preparingInstall: boolean;
  applyingInstall: boolean;
  onCheck: () => void;
  onDownload: () => void;
  onCancel: () => void;
  onRequestInstall: () => void;
}

function UpdateVersionRow({
  update,
  isDownloading,
  checking,
  cancellingUpdate,
  preparingInstall,
  applyingInstall,
  onCheck,
  onDownload,
  onCancel,
  onRequestInstall,
}: UpdateVersionRowProps) {
  const downloaded = update?.downloaded;
  const isBlockedTarget = Boolean(update?.blockedVersion && update.latest?.version === update.blockedVersion);
  return (
    <Item data-setting-id={UPDATE_VERSION_META.id} tabIndex={-1} className={settingTargetClass}>
      <ItemContent>
        <ItemTitle>
          <span className="sr-only">{UPDATE_VERSION_META.title}</span>
          <span>Warren {update?.currentVersion ?? '—'}</span>
          {update?.channel === 'preview' && (
            <Badge variant="warning" data-slot="app-update-channel-badge">
              预览构建
            </Badge>
          )}
        </ItemTitle>
        <ItemDescription>{describeUpdateStatus(update, isDownloading)}</ItemDescription>
        {!isDownloading && update?.cancelled && (
          <ItemDescription data-slot="app-update-cancelled">
            已取消下载（临时文件已清理，可随时重新下载）
          </ItemDescription>
        )}
        {isDownloading && (
          <UpdateProgressBar progressBytes={update?.progressBytes ?? 0} totalBytes={update?.totalBytes} />
        )}
        {downloaded && <ItemDescription className="truncate font-mono">已下载 {downloaded.path}</ItemDescription>}
      </ItemContent>
      <ItemActions>
        {isDownloading ? (
          <Button
            size="sm"
            variant="outline"
            data-slot="app-update-cancel"
            disabled={cancellingUpdate}
            onClick={onCancel}
          >
            {cancellingUpdate ? '取消中…' : '取消下载'}
          </Button>
        ) : (
          <>
            {downloaded && (
              <Button
                size="sm"
                data-slot="app-update-install"
                disabled={preparingInstall || applyingInstall || isBlockedTarget}
                title={isBlockedTarget ? '该版本上次安装未生效，请先点击「检查更新」后重试' : undefined}
                onClick={onRequestInstall}
              >
                {preparingInstall ? '预检中…' : '安装更新并重启'}
              </Button>
            )}
            {update?.available && (
              <Button
                size="sm"
                variant={downloaded ? 'outline' : 'default'}
                disabled={!update.latest?.sha256}
                onClick={onDownload}
              >
                {downloaded ? '重新下载' : '下载'}
              </Button>
            )}
            <Button size="sm" variant="outline" disabled={checking} onClick={onCheck}>
              <Icon name="Refresh" /> {checking ? '检查中…' : '检查更新'}
            </Button>
          </>
        )}
      </ItemActions>
    </Item>
  );
}

interface UpdatePreflightDialogProps {
  preflight: AppUpdateInstallPreflight | null;
  applyingInstall: boolean;
  onClose: () => void;
  onConfirmInstall: () => void;
  onRevealFolder: () => void;
}

function UpdatePreflightDialog({
  preflight,
  applyingInstall,
  onClose,
  onConfirmInstall,
  onRevealFolder,
}: UpdatePreflightDialogProps) {
  const canAutoReplace = Boolean(preflight?.canAutoReplaceApp);
  const hasRuntimeRisks = Boolean(
    preflight &&
    (preflight.hasRunningEnvironments || preflight.hasActiveAgentLease || preflight.dirtyEnvironmentIds.length > 0),
  );
  return (
    <AlertDialog
      open={Boolean(preflight)}
      onOpenChange={(open) => {
        if (!open && !applyingInstall) onClose();
      }}
    >
      <AlertDialogContent data-slot="app-update-preflight-dialog" className="sm:max-w-[460px]">
        <AlertDialogHeader>
          <AlertDialogTitle>{canAutoReplace ? '安装更新前请确认风险' : '需要手动替换应用包'}</AlertDialogTitle>
          <AlertDialogDescription>
            {canAutoReplace
              ? `准备安装 Warren v${preflight?.targetVersion ?? ''} 并重启应用，检测到以下需注意事项：`
              : (preflight?.fallbackReason ?? '当前环境不支持自动就地替换，请打开安装包目录手动拖入替换。')}
          </AlertDialogDescription>
        </AlertDialogHeader>

        {preflight && (
          <div className="flex flex-col gap-2.5 text-[12px] text-foreground">
            {!canAutoReplace && preflight.downloadedPath && (
              <p className="truncate rounded-[var(--radius-md)] border border-border bg-canvas px-2.5 py-2 font-mono text-[11px] text-muted-foreground">
                {preflight.downloadedPath}
              </p>
            )}

            {hasRuntimeRisks && (
              <div className="flex flex-col gap-1 rounded-[var(--radius-md)] border border-border bg-warning-soft/60 px-3 py-2">
                <span className="font-medium text-warning-text">运行态风险</span>
                <ul className="list-inside list-disc space-y-0.5 text-muted-foreground">
                  {preflight.hasRunningEnvironments && (
                    <li>当前有 {Math.max(1, preflight.runningEnvironments)} 个运行中环境将在重启时关闭</li>
                  )}
                  {preflight.hasActiveAgentLease && <li>存在活跃 Agent 控制权租约，强制重启将中断当前任务</li>}
                  {preflight.dirtyEnvironmentIds.length > 0 && (
                    <li>存在未保存页面编辑的环境：{preflight.dirtyEnvironmentIds.join('、')}</li>
                  )}
                </ul>
              </div>
            )}

            {preflight.incompatiblePlugins.length > 0 && (
              <div
                data-slot="app-update-incompatible-plugins"
                className="flex flex-col gap-1 rounded-[var(--radius-md)] border border-danger-border bg-danger-soft/50 px-3 py-2"
              >
                <span className="font-medium text-danger-text">
                  以下已启用插件与 v{preflight.targetVersion ?? ''} 不兼容
                </span>
                <ul className="space-y-1 text-muted-foreground">
                  {preflight.incompatiblePlugins.map((plugin) => (
                    <li key={plugin.id} className="leading-snug">
                      <span className="font-medium text-foreground">{plugin.name}</span>（v{plugin.version}）：
                      {plugin.reason}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}

        <AlertDialogFooter>
          <AlertDialogCancel disabled={applyingInstall}>取消</AlertDialogCancel>
          {canAutoReplace ? (
            <AlertDialogAction
              variant="destructive"
              data-slot="app-update-confirm-install"
              disabled={applyingInstall}
              onClick={onConfirmInstall}
            >
              {applyingInstall ? '正在启动…' : '仍要安装并重启'}
            </AlertDialogAction>
          ) : (
            <AlertDialogAction data-slot="app-update-reveal-folder" onClick={onRevealFolder}>
              打开安装包目录
            </AlertDialogAction>
          )}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

interface AppUpdateSectionProps {
  updateInterval: UpdateInterval;
  savingInterval: boolean;
  onChangeInterval: (value: UpdateInterval) => void;
}

export function AppUpdateSection({ updateInterval, savingInterval, onChangeInterval }: AppUpdateSectionProps) {
  const [update, setUpdate] = useState<AppUpdateStatus>();
  const [checking, setChecking] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [cancellingUpdate, setCancellingUpdate] = useState(false);
  const [preparingInstall, setPreparingInstall] = useState(false);
  const [applyingInstall, setApplyingInstall] = useState(false);
  const [preflight, setPreflight] = useState<AppUpdateInstallPreflight | null>(null);
  const downloadSeqRef = useRef(0);

  useEffect(() => {
    let cancelled = false;
    void hostEnvApi
      .appUpdateStatus()
      .then((status) => {
        if (!cancelled && status) setUpdate(status);
      })
      .catch((error) => {
        console.warn('[app-update-section] 读取应用版本失败:', formatUiError(error));
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const checkUpdate = async () => {
    setChecking(true);
    try {
      setUpdate(await hostEnvApi.appCheckUpdate());
      await hostEnvApi.pluginCheckUpdates();
    } catch (error) {
      toast.error('检查更新失败', { description: formatUiError(error) });
    } finally {
      setChecking(false);
    }
  };

  const downloadUpdate = async () => {
    const seq = ++downloadSeqRef.current;
    setDownloading(true);
    setUpdate((prev) => (prev ? { ...prev, downloading: true, cancelled: false, error: undefined } : prev));
    try {
      const next = await hostEnvApi.appDownloadUpdate();
      if (seq !== downloadSeqRef.current) return;
      setUpdate(next);
      if (next.downloaded) toast.success('安装包已下载并校验', { description: next.downloaded.path });
      else if (next.cancelled) toast.success('已取消下载');
      else if (next.error) toast.error('下载更新失败', { description: next.error });
    } catch (error) {
      if (seq !== downloadSeqRef.current) return;
      toast.error('下载更新失败', { description: formatUiError(error) });
    } finally {
      if (seq === downloadSeqRef.current) setDownloading(false);
    }
  };

  const cancelUpdate = async () => {
    if (cancellingUpdate) return;
    downloadSeqRef.current += 1;
    setCancellingUpdate(true);
    try {
      setUpdate(await hostEnvApi.appCancelUpdate());
      setDownloading(false);
      toast.success('已取消下载');
    } catch (error) {
      toast.error('取消下载失败', { description: formatUiError(error) });
    } finally {
      setCancellingUpdate(false);
    }
  };

  const applyInstall = async (confirmForceClose: boolean) => {
    setApplyingInstall(true);
    try {
      const result = await hostEnvApi.appApplyDownloadedUpdate({ confirmForceClose });
      setPreflight(null);
      if (result.mode === 'auto-replace' && result.ok) toast.success(result.message);
      else if (result.mode === 'manual-fallback') toast.info('已打开安装包所在目录', { description: result.message });
      else toast.error('未能启动安装', { description: result.message });
    } catch (error) {
      toast.error('安装更新失败', { description: formatUiError(error) });
    } finally {
      setApplyingInstall(false);
    }
  };

  const revealUpdateFolder = async () => {
    try {
      const res = await hostEnvApi.appRevealDownloadedUpdate();
      if (res.opened) {
        setPreflight(null);
        toast.success('已打开安装包所在目录');
      } else {
        toast.error('打开安装包目录失败', { description: res.error ?? '请前往本地数据目录查看' });
      }
    } catch (error) {
      toast.error('打开安装包目录失败', { description: formatUiError(error) });
    }
  };

  const requestInstallUpdate = async () => {
    setPreparingInstall(true);
    try {
      const result = await hostEnvApi.appPrepareInstallUpdate();
      if (!result.ready) {
        toast.error('暂无法安装更新', { description: result.error ?? '请先完成更新包下载与校验' });
        return;
      }
      if (!result.canAutoReplaceApp || result.hasRisks) {
        setPreflight(result);
        return;
      }
      await applyInstall(false);
    } catch (error) {
      toast.error('升级预检失败', { description: formatUiError(error) });
    } finally {
      setPreparingInstall(false);
    }
  };

  const bootReceipt = update?.bootReceipt;

  return (
    <div data-setting-id={UPDATES_META.id} tabIndex={-1} className={settingTargetClass}>
      <SettingsSection title={UPDATES_META.title} description={UPDATES_META.description}>
        <ItemGroup>
          {bootReceipt && (
            <Item
              size="compact"
              data-slot="app-update-boot-receipt"
              data-status={bootReceipt.status}
              className={cn(bootReceipt.status === 'updated' ? 'bg-success-soft/60' : 'bg-warning-soft/60')}
            >
              <ItemContent>
                <ItemTitle>
                  <Badge variant={bootReceipt.status === 'updated' ? 'success' : 'warning'}>
                    {bootReceipt.status === 'updated' ? '更新成功' : '更新未生效'}
                  </Badge>
                  <span>{bootReceipt.message}</span>
                </ItemTitle>
              </ItemContent>
            </Item>
          )}

          <Item data-setting-id={UPDATE_INTERVAL_META.id} tabIndex={-1} className={settingTargetClass}>
            <ItemContent>
              <ItemTitle>{UPDATE_INTERVAL_META.title}</ItemTitle>
              <ItemDescription>{UPDATE_INTERVAL_META.description}</ItemDescription>
            </ItemContent>
            <ItemActions>
              <Select
                disabled={savingInterval}
                value={updateInterval}
                onValueChange={(value) => onChangeInterval(value as UpdateInterval)}
              >
                <SelectTrigger className="w-36">
                  <SelectValue>
                    {(value) => UPDATE_INTERVALS.find((item) => item.value === value)?.label ?? '每天'}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {UPDATE_INTERVALS.map((item) => (
                    <SelectItem key={item.value} value={item.value}>
                      {item.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </ItemActions>
          </Item>

          <UpdateVersionRow
            update={update}
            isDownloading={downloading || Boolean(update?.downloading)}
            checking={checking}
            cancellingUpdate={cancellingUpdate}
            preparingInstall={preparingInstall}
            applyingInstall={applyingInstall}
            onCheck={() => void checkUpdate()}
            onDownload={() => void downloadUpdate()}
            onCancel={() => void cancelUpdate()}
            onRequestInstall={() => void requestInstallUpdate()}
          />
        </ItemGroup>
      </SettingsSection>

      <UpdatePreflightDialog
        preflight={preflight}
        applyingInstall={applyingInstall}
        onClose={() => setPreflight(null)}
        onConfirmInstall={() => void applyInstall(true)}
        onRevealFolder={() => void revealUpdateFolder()}
      />
    </div>
  );
}
