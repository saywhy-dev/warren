import { useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';
import { Icon } from '@/components/icons';
import { PluginBrandGlyph } from '@/components/identity-glyphs';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button, IconButton } from '@/components/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { disclosureChevronClassName } from '@/lib/disclosure-motion';
import { formatLocalTime } from '@/lib/format';
import { formatUiError } from '@/lib/labels';
import { cn, isImeEvent } from '@/lib/utils';
import { PERMISSION_TIERS } from '@shared/permissions';
import type {
  InstalledPlugin,
  OfficialPluginCatalogItem,
  OfficialPluginPreview,
  PluginLogEntry,
  PluginPolicy,
  PluginSourcePreview,
  SafeModeStatus,
} from '@shared/types';
import { PluginAttentionBanner } from './plugin-attention-banner';
import { PERMISSION_LABELS, PluginCard, type PluginUninstallResidualNotice } from './plugin-card';
import { PluginPreviewDialog } from './plugin-preview-dialog';
import { hostEnvApi } from '@/lib/host-bridge';

type FilterMode = 'all' | 'running' | 'pending' | 'error' | 'host';

function formatArchiveSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '—';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function permissionSummaryLabel(permission: string): string {
  return PERMISSION_LABELS[permission] ?? permission;
}

function OfficialPluginsDrawer({
  open,
  onOpenChange,
  officialItems,
  officialError,
  installedById,
  previewLoadingId,
  installingOfficial,
  onOpenPreview,
}: {
  open: boolean;
  onOpenChange: (next: boolean) => void;
  officialItems: OfficialPluginCatalogItem[];
  officialError: string | null;
  installedById: Map<string, InstalledPlugin>;
  previewLoadingId: string | null;
  installingOfficial: boolean;
  onOpenPreview: (item: OfficialPluginCatalogItem) => void;
}) {
  const installedCount = officialItems.filter((item) => installedById.has(item.id)).length;
  const remainingCount = Math.max(0, officialItems.length - installedCount);

  return (
    <Collapsible
      open={open}
      onOpenChange={onOpenChange}
      data-slot="official-plugins-section"
      className="rounded-[var(--radius-lg)] border border-border bg-grouped dark:border-transparent"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
        <CollapsibleTrigger
          render={
            <Button
              variant="ghost"
              size="sm"
              data-slot="official-plugins-toggle"
              className="justify-start gap-2 px-1.5 text-xs font-medium text-foreground"
            />
          }
        >
          <Icon name="ChevronRight" className={disclosureChevronClassName(open)} />
          <span>推荐插件安装（随包离线可装）</span>
        </CollapsibleTrigger>
        <div className="flex items-center gap-2 pr-1">
          {officialError ? (
            <Badge variant="warning">目录异常</Badge>
          ) : officialItems.length > 0 ? (
            <Badge variant={remainingCount === 0 ? 'success' : 'secondary'}>
              {remainingCount === 0
                ? `已全部安装 ${installedCount}/${officialItems.length}`
                : `可离线安装 ${remainingCount} 项`}
            </Badge>
          ) : null}
        </div>
      </div>

      <CollapsibleContent keepMounted>
        <div className="flex flex-col gap-3 border-t border-border px-3 py-3">
          <p className="text-xs text-muted-foreground">
            无需外部 npm 或联网；点击「查看影响并安装」先做零副作用校验，安装后默认停用，需核对权限后再启用。
          </p>

          {officialError && (
            <Alert variant="warning">
              <Icon name="AlertTriangle" />
              <AlertTitle>无法加载官方推荐工具目录</AlertTitle>
              <AlertDescription>{officialError}</AlertDescription>
            </Alert>
          )}

          {officialItems.length > 0 && (
            <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
              {officialItems.map((item) => {
                const installed = installedById.get(item.id);
                const isHost = item.runtime === 'host';
                const isAccounts = item.id === 'com.warren.accounts';
                return (
                  <div
                    key={item.id}
                    data-slot="official-plugin-card"
                    data-plugin-id={item.id}
                    className="flex flex-col justify-between gap-3 rounded-[var(--radius-md)] border border-border bg-canvas p-3.5"
                  >
                    <div className="flex flex-col gap-2">
                      <div className="flex items-start gap-2.5">
                        <PluginBrandGlyph pluginId={item.id} variant="chip" size={30} className="mt-0.5" />
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-[13px] font-medium text-foreground">{item.taskTitle}</span>
                          </div>
                          <div className="mt-0.5 flex flex-wrap items-center gap-1.5">
                            <span className="text-xs text-muted-foreground">
                              {item.name} · v{item.version}
                            </span>
                            <Badge variant={isHost ? 'warning' : 'outline'}>
                              {isHost ? 'runtime: "host" · 独立本地 Node 进程' : 'runtime: "sandbox" · 受限 VM 进程'}
                            </Badge>
                          </div>
                        </div>
                      </div>

                      <p className="text-xs leading-relaxed text-muted-foreground">{item.taskSummary}</p>

                      {isHost && (
                        <p className="rounded-[var(--radius-sm)] border border-warning/35 bg-warning-soft/50 px-2.5 py-1.5 text-[11px] leading-relaxed text-warning-text">
                          以 <code className="font-mono">runtime: &quot;host&quot;</code> 全权 Node
                          进程运行（非安全沙箱），绑定环境后会经本地代理并写入本地 CA 根证书（
                          <code className="font-mono">trusted-ca.pem</code>）。
                        </p>
                      )}

                      {(item.plaintextWarning || isAccounts) && (
                        <p
                          data-slot="official-plugin-plaintext-warning"
                          className="rounded-[var(--radius-sm)] border border-warning/35 bg-warning-soft/50 px-2.5 py-1.5 text-[11px] leading-relaxed text-warning-text"
                        >
                          {item.plaintextWarning ??
                            '账号、密码、TOTP 与备注以明文保存在 core/plugin-data/com.warren.accounts/data.db，仅限可丢弃测试/开发账号使用。'}{' '}
                          {item.vaultAlternativeNote ??
                            '通用插件的 secret 设置项由系统 safeStorage 加密落盘（Vault 替代）；高敏生产凭据请勿存入本明文插件。'}
                        </p>
                      )}

                      <div className="flex flex-col gap-0.5 text-[11px] leading-relaxed text-muted-foreground">
                        <p>
                          <span className="font-medium text-foreground">适用场景：</span>
                          {item.whenToUse}
                        </p>
                        <p>
                          <span className="font-medium text-foreground">不适用场景：</span>
                          {item.whenNotToUse}
                        </p>
                      </div>

                      <div className="flex flex-wrap items-center gap-1">
                        {item.permissions.map((permission) => (
                          <Badge key={permission} variant="secondary" title={permission}>
                            {permissionSummaryLabel(permission)}
                          </Badge>
                        ))}
                      </div>
                    </div>

                    <div className="flex items-center justify-between gap-2 border-t border-border pt-2.5">
                      <span className="font-mono text-[11px] text-muted-foreground">
                        离线归档 · {formatArchiveSize(item.bytes)}
                      </span>
                      {installed ? (
                        <Badge variant="success" data-slot="official-plugin-installed-badge">
                          已安装 v{installed.version}
                        </Badge>
                      ) : (
                        <Button
                          size="xs"
                          data-slot="official-plugin-preview-button"
                          disabled={previewLoadingId !== null || installingOfficial}
                          onClick={() => onOpenPreview(item)}
                        >
                          {previewLoadingId === item.id ? '校验中…' : '查看影响并安装'}
                        </Button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

/** 设置里的「插件管理」页：官方任务导向离线目录 + 零副作用预览 + 高级源折叠 + 已装管理。 */
export function PluginsPanel({
  onChanged,
  plugins,
  pluginErrors,
  loadError = null,
}: {
  onChanged: () => void;
  plugins: InstalledPlugin[];
  pluginErrors: Array<{ pluginId: string; message: string }>;
  loadError?: string | null;
}) {
  const [officialItems, setOfficialItems] = useState<OfficialPluginCatalogItem[]>([]);
  const [officialError, setOfficialError] = useState<string | null>(null);
  const [previewLoadingId, setPreviewLoadingId] = useState<string | null>(null);
  const [preview, setPreview] = useState<OfficialPluginPreview | null>(null);
  const [installingOfficial, setInstallingOfficial] = useState(false);
  const [uninstallResiduals, setUninstallResiduals] = useState<PluginUninstallResidualNotice[]>([]);
  const [reloadingErrorId, setReloadingErrorId] = useState<string | null>(null);
  const [errorLogs, setErrorLogs] = useState<Record<string, PluginLogEntry[]>>({});
  const [loadingErrorLogId, setLoadingErrorLogId] = useState<string | null>(null);

  const [officialOpenOverride, setOfficialOpenOverride] = useState<boolean | null>(null);
  const officialOpen = officialOpenOverride ?? plugins.length === 0;
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [source, setSource] = useState('');
  const [sourcePreview, setSourcePreview] = useState<PluginSourcePreview | null>(null);
  const [safeMode, setSafeMode] = useState<SafeModeStatus | null>(null);
  const [attentionBusyId, setAttentionBusyId] = useState<string | null>(null);
  const [filter, setFilter] = useState<FilterMode>('all');
  const [query, setQuery] = useState('');
  const [installing, setInstalling] = useState(false);
  const [pluginPolicy, setPluginPolicy] = useState<PluginPolicy>('ask');
  const [fullAccessAutoApprove, setFullAccessAutoApprove] = useState(true);
  const [policyLoaded, setPolicyLoaded] = useState(() => typeof hostEnvApi.settings !== 'function');

  useEffect(() => {
    let cancelled = false;
    if (typeof hostEnvApi.settings !== 'function') return undefined;
    void hostEnvApi
      .settings()
      .then((next) => {
        if (!cancelled) {
          if (next?.pluginPolicy) setPluginPolicy(next.pluginPolicy);
          setFullAccessAutoApprove((next?.accessMode ?? 'full-access') === 'full-access');
          setPolicyLoaded(true);
        }
      })
      .catch(() => {
        if (!cancelled) setPolicyLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, [plugins]);

  useEffect(() => {
    let cancelled = false;
    if (typeof hostEnvApi.officialPlugins !== 'function') return undefined;
    void hostEnvApi
      .officialPlugins()
      .then((items) => {
        if (!cancelled) {
          setOfficialItems(Array.isArray(items) ? items : []);
          setOfficialError(null);
        }
      })
      .catch((error) => {
        if (!cancelled) {
          setOfficialError(formatUiError(error, '读取官方推荐工具目录失败'));
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    if (typeof hostEnvApi.safeModeStatus !== 'function') return undefined;
    void hostEnvApi
      .safeModeStatus()
      .then((status) => {
        if (!cancelled && status) setSafeMode(status);
      })
      .catch((error) => {
        console.warn('[plugins-panel] 读取安全模式状态失败:', error instanceof Error ? error.message : String(error));
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const installedById = useMemo(() => new Map(plugins.map((plugin) => [plugin.id, plugin])), [plugins]);

  const openOfficialPreview = async (item: OfficialPluginCatalogItem) => {
    if (previewLoadingId !== null || installingOfficial) return;
    setPreviewLoadingId(item.id);
    try {
      const next = await hostEnvApi.previewOfficialPlugin(item.id);
      setPreview(next);
    } catch (error) {
      toast.error('读取离线安装包信息失败', {
        description: formatUiError(error),
      });
    } finally {
      setPreviewLoadingId(null);
    }
  };

  const closePreview = () => {
    if (installingOfficial) return;
    setPreview(null);
  };

  const confirmOfficialInstall = async () => {
    if (!preview || installingOfficial) return;
    if (!preview.archiveExists || !preview.sha256Verified || !preview.apiCompatible || preview.alreadyInstalled) {
      return;
    }
    setInstallingOfficial(true);
    try {
      await hostEnvApi.installOfficialPlugin(preview.item.id);
      toast.success('已离线安装（默认停用，请核对权限后启用）');
      setPreview(null);
      onChanged();
    } catch (error) {
      toast.error('离线安装失败', {
        description: formatUiError(error),
      });
    } finally {
      setInstallingOfficial(false);
    }
  };

  const linkDevDirectory = async () => {
    if (installing) return;
    setInstalling(true);
    try {
      const result = await hostEnvApi.pluginDevLink();
      if (result && 'cancelled' in result) {
        if (result.cancelled) return;
        if (result.plugin) toast.success(`已关联开发目录「${result.plugin.name}」`);
      } else if (result) {
        toast.success(`已关联开发目录「${result.name}」`);
      }
      onChanged();
    } catch (error) {
      toast.error('关联开发目录失败', {
        description: formatUiError(error),
      });
    } finally {
      setInstalling(false);
    }
  };

  const installFromSource = async (
    installSource?: string,
    options?: { expectedDigest?: string; allowTagMove?: boolean },
  ) => {
    if (installing) return;
    if (installSource && !options && typeof hostEnvApi.pluginPreviewSource === 'function') {
      setInstalling(true);
      try {
        setSourcePreview(await hostEnvApi.pluginPreviewSource(installSource));
      } catch (error) {
        toast.error('预览插件源失败', { description: formatUiError(error) });
      } finally {
        setInstalling(false);
      }
      return;
    }
    setInstalling(true);
    try {
      const result = await hostEnvApi.pluginInstall(installSource, options);
      if (result?.cancelled) return;
      setSource('');
      setSourcePreview(null);
      if (result?.plugin) {
        toast.success(`已安装插件「${result.plugin.name}」`);
      } else {
        toast.success('插件安装完成');
      }
      onChanged();
    } catch (error) {
      toast.error('安装插件失败', {
        description: formatUiError(error),
      });
    } finally {
      setInstalling(false);
    }
  };

  const handleAttentionAction = async (busyId: string, action: () => Promise<unknown>, failure: string) => {
    if (attentionBusyId !== null) return;
    setAttentionBusyId(busyId);
    try {
      await action();
      onChanged();
    } catch (error) {
      toast.error(failure, { description: formatUiError(error) });
    } finally {
      setAttentionBusyId(null);
    }
  };

  const counts = useMemo(() => {
    return {
      all: plugins.length,
      running: plugins.filter((p) => p.status === 'running').length,
      pending: plugins.filter((p) => p.needsConfirmation.length > 0 || p.status === 'needs-configuration').length,
      error: plugins.filter((p) => p.status === 'error' || p.status === 'incompatible').length,
      host: plugins.filter((p) => p.runtime === 'host').length,
    };
  }, [plugins]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return plugins.filter((plugin) => {
      if (filter === 'running' && plugin.status !== 'running') return false;
      if (filter === 'pending' && plugin.needsConfirmation.length === 0 && plugin.status !== 'needs-configuration') {
        return false;
      }
      if (filter === 'error' && plugin.status !== 'error' && plugin.status !== 'incompatible') return false;
      if (filter === 'host' && plugin.runtime !== 'host') return false;
      if (!q) return true;
      return `${plugin.id} ${plugin.name} ${plugin.description ?? ''}`.toLowerCase().includes(q);
    });
  }, [plugins, filter, query]);

  const filterChips: Array<{ id: FilterMode; label: string; count: number }> = [
    { id: 'all', label: '全部', count: counts.all },
    { id: 'running', label: '运行中', count: counts.running },
    { id: 'pending', label: '待授权/配置', count: counts.pending },
    { id: 'error', label: '异常', count: counts.error },
    { id: 'host', label: 'Node 宿主', count: counts.host },
  ];

  const reloadFailedPlugin = async (pluginId: string) => {
    if (reloadingErrorId !== null) return;
    setReloadingErrorId(pluginId);
    try {
      await hostEnvApi.pluginReload(pluginId);
      toast.success(`已重载插件 ${pluginId}`);
      onChanged();
    } catch (error) {
      toast.error(`重载插件 ${pluginId} 失败`, {
        description: formatUiError(error),
      });
    } finally {
      setReloadingErrorId(null);
    }
  };

  const toggleFailedPluginLogs = async (pluginId: string) => {
    if (Object.hasOwn(errorLogs, pluginId)) {
      setErrorLogs((prev) => {
        const next = { ...prev };
        delete next[pluginId];
        return next;
      });
      return;
    }
    if (loadingErrorLogId !== null) return;
    setLoadingErrorLogId(pluginId);
    try {
      const logs = await hostEnvApi.pluginLogs(pluginId, 100);
      setErrorLogs((prev) => ({ ...prev, [pluginId]: Array.isArray(logs) ? logs : [] }));
    } catch (error) {
      toast.error(`读取插件 ${pluginId} 日志失败`, {
        description: formatUiError(error),
      });
    } finally {
      setLoadingErrorLogId(null);
    }
  };

  const canConfirmInstall = Boolean(
    preview && preview.archiveExists && preview.sha256Verified && preview.apiCompatible && !preview.alreadyInstalled,
  );

  return (
    <div className="flex flex-col gap-4">
      <p className="text-xs leading-relaxed text-muted-foreground">
        插件均在可终止子进程中执行：受限 VM 进程只拦截越权 API 调用，并非 OS 安全沙箱；声明{' '}
        <code className="font-mono">host</code> 的插件拥有完整 Node 权限。只安装你信任的包。
      </p>

      <PluginAttentionBanner
        plugins={plugins}
        safeMode={safeMode}
        busyId={attentionBusyId}
        onCheckUpdates={() =>
          void handleAttentionAction('__updates__', () => hostEnvApi.pluginCheckUpdates(), '检查更新失败')
        }
        onUninstall={(plugin) =>
          void handleAttentionAction(plugin.id, () => hostEnvApi.pluginUninstall(plugin.id), '卸载插件失败')
        }
        onRestoreEnable={(plugin) =>
          void handleAttentionAction(plugin.id, () => hostEnvApi.pluginEnable(plugin.id), '恢复启用失败')
        }
        onExitSafeMode={() =>
          void handleAttentionAction(
            '__safe_mode__',
            () => hostEnvApi.exitSafeModeAndRelaunch?.() ?? Promise.resolve(),
            '退出安全模式重启失败',
          )
        }
      />

      {loadError && (
        <Alert variant="destructive" data-slot="plugin-store-load-error">
          <Icon name="AlertTriangle" />
          <AlertTitle>插件状态加载失败</AlertTitle>
          <AlertDescription className="w-full gap-2">
            <p>{loadError}</p>
            <Button size="xs" variant="outline" onClick={onChanged}>
              <Icon name="Refresh" className="size-3.5" />
              重试加载
            </Button>
          </AlertDescription>
        </Alert>
      )}

      {pluginErrors.map((err) => {
        const logs = errorLogs[err.pluginId];
        const isReloading = reloadingErrorId === err.pluginId;
        const isLoadingLogs = loadingErrorLogId === err.pluginId;
        return (
          <Alert key={err.pluginId} variant="destructive" data-slot="plugin-load-error-alert">
            <AlertTitle>插件前端加载失败：{err.pluginId}</AlertTitle>
            <AlertDescription className="w-full gap-2">
              <p>{err.message}</p>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  size="xs"
                  variant="outline"
                  disabled={reloadingErrorId !== null}
                  onClick={() => void reloadFailedPlugin(err.pluginId)}
                >
                  <Icon name="Refresh" className={cn('size-3.5', isReloading && 'animate-spin')} />
                  {isReloading ? '重载中…' : '一键重载'}
                </Button>
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={loadingErrorLogId !== null && !logs}
                  onClick={() => void toggleFailedPluginLogs(err.pluginId)}
                >
                  <Icon name="Code" className="size-3.5" />
                  {logs ? '收起日志' : isLoadingLogs ? '读取中…' : '查看日志'}
                </Button>
              </div>
              {logs && (
                <pre
                  data-slot="plugin-error-logs"
                  className="max-h-40 w-full overflow-auto rounded-[var(--radius-md)] border border-border bg-muted/30 p-2 font-mono text-[length:var(--font-size-micro)] leading-relaxed text-foreground"
                >
                  {logs.length
                    ? logs
                        .map(
                          (entry) =>
                            `${formatLocalTime(entry.at) || entry.at} ${entry.level.toUpperCase()} ${entry.message}`,
                        )
                        .join('\n')
                    : '（暂无日志条目）'}
                </pre>
              )}
            </AlertDescription>
          </Alert>
        );
      })}

      {uninstallResiduals.map((notice) => (
        <Alert key={notice.pluginId} variant="warning" data-slot="plugin-uninstall-residuals">
          <Icon name="AlertTriangle" />
          <AlertTitle>「{notice.pluginName}」卸载后存在残留文件（句柄占用未能删除）</AlertTitle>
          <AlertDescription className="w-full gap-2">
            <ul className="list-disc space-y-0.5 pl-4 font-mono text-[11px]">
              {notice.paths.map((residual) => (
                <li key={residual} className="break-all">
                  {residual}
                </li>
              ))}
            </ul>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                size="xs"
                variant="outline"
                data-slot="plugin-uninstall-open-data-dir"
                onClick={() =>
                  void hostEnvApi
                    .openDataDir()
                    .catch((error) => toast.error('打开数据目录失败', { description: formatUiError(error) }))
                }
              >
                <Icon name="FolderOpen" className="size-3.5" />
                打开数据目录手动清理
              </Button>
              <Button
                size="xs"
                variant="ghost"
                onClick={() =>
                  setUninstallResiduals((prev) => prev.filter((item) => item.pluginId !== notice.pluginId))
                }
              >
                知道了
              </Button>
            </div>
          </AlertDescription>
        </Alert>
      ))}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1">
          {filterChips.map((chip) => (
            <Button
              key={chip.id}
              size="sm"
              variant={filter === chip.id ? 'secondary' : 'ghost'}
              onClick={() => setFilter(chip.id)}
            >
              {chip.label} ({chip.count})
            </Button>
          ))}
        </div>
        <div className="relative w-44">
          <Icon
            name="Search"
            className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            size="sm"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (isImeEvent(event)) return;
              if (event.key === 'Escape' && query) {
                event.preventDefault();
                event.stopPropagation();
                setQuery('');
              }
            }}
            placeholder="筛选已装插件…"
            aria-label="筛选已装插件"
            className="pr-7 pl-8 text-xs"
          />
          {query && (
            <IconButton
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label="清空插件搜索"
              onClick={() => setQuery('')}
              className="absolute top-1/2 right-1.5 -translate-y-1/2 rounded-full"
            >
              <Icon name="X" className="size-3" />
            </IconButton>
          )}
        </div>
      </div>

      {plugins.length === 0 && (
        <p className="text-xs text-muted-foreground">还没有安装插件，可在下方「推荐插件安装」或高级来源中安装。</p>
      )}
      {plugins.length > 0 && filtered.length === 0 && (
        <p className="text-xs text-muted-foreground">当前筛选条件下没有匹配的插件。</p>
      )}

      {filtered.map((plugin) => (
        <PluginCard
          key={plugin.id}
          plugin={plugin}
          pluginPolicy={fullAccessAutoApprove ? 'auto' : pluginPolicy}
          pluginPolicyLoading={!policyLoaded}
          onChanged={onChanged}
          onUninstallResidual={(notice) =>
            setUninstallResiduals((prev) => [...prev.filter((item) => item.pluginId !== notice.pluginId), notice])
          }
        />
      ))}

      {(officialItems.length > 0 || officialError) && (
        <OfficialPluginsDrawer
          open={officialOpen}
          onOpenChange={setOfficialOpenOverride}
          officialItems={officialItems}
          officialError={officialError}
          installedById={installedById}
          previewLoadingId={previewLoadingId}
          installingOfficial={installingOfficial}
          onOpenPreview={(item) => void openOfficialPreview(item)}
        />
      )}

      <Collapsible
        open={advancedOpen}
        onOpenChange={setAdvancedOpen}
        className="rounded-[var(--radius-lg)] border border-border bg-grouped dark:border-transparent"
      >
        <div className="flex items-center justify-between px-3 py-2">
          <CollapsibleTrigger
            render={
              <Button
                variant="ghost"
                size="sm"
                data-slot="advanced-plugin-source-toggle"
                className="justify-start gap-2 px-1.5 text-xs font-medium text-foreground"
              />
            }
          >
            <Icon name="ChevronRight" className={disclosureChevronClassName(advancedOpen)} />
            <span>开发者与高级安装：从本地目录 / npm / Git 安装</span>
          </CollapsibleTrigger>
        </div>
        <CollapsibleContent keepMounted>
          <div className="flex flex-col gap-2 border-t border-border px-3 py-3">
            <div className="flex items-center gap-2">
              <Input
                value={source}
                disabled={installing}
                placeholder="输入 path: / npm: / git: 插件源…"
                onChange={(event) => setSource(event.target.value)}
                onKeyDown={(event) => {
                  if (isImeEvent(event) || event.key !== 'Enter' || !source.trim() || installing) return;
                  void installFromSource(source.trim());
                }}
              />
              <Button
                variant="outline"
                disabled={installing || !source.trim()}
                onClick={() => void installFromSource(source.trim())}
              >
                <Icon name="Package" /> {installing ? '安装中…' : '从源安装'}
              </Button>
              <Button variant="ghost" disabled={installing} onClick={() => void installFromSource()}>
                选目录…
              </Button>
              <Button
                variant="outline"
                disabled={installing}
                data-slot="plugin-dev-link-button"
                onClick={() => void linkDevDirectory()}
              >
                关联开发目录
              </Button>
            </div>
          </div>
        </CollapsibleContent>
      </Collapsible>

      <PluginPreviewDialog
        key={sourcePreview ? `${sourcePreview.source}:${sourcePreview.digest}` : 'closed'}
        preview={sourcePreview}
        installing={installing}
        onClose={() => setSourcePreview(null)}
        onConfirm={(opts) => {
          if (sourcePreview) void installFromSource(sourcePreview.source, opts);
        }}
      />

      <Dialog
        open={preview !== null}
        onOpenChange={(open) => {
          if (!open) closePreview();
        }}
      >
        <DialogContent
          data-slot="official-plugin-preview-dialog"
          className="flex max-h-[84vh] flex-col gap-3 overflow-hidden sm:max-w-2xl"
        >
          {preview && (
            <>
              <DialogHeader>
                <DialogTitle>
                  安装前影响预览 · {preview.item.name}（v{preview.item.version}）
                </DialogTitle>
                <DialogDescription>
                  当前仅为零副作用离线预览：不会执行插件代码、不会写入授权表、也不会启动子进程。
                </DialogDescription>
              </DialogHeader>

              <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto pr-1 text-xs">
                <div className="grid grid-cols-1 gap-2 rounded-[var(--radius-md)] border border-border bg-muted/20 p-3 sm:grid-cols-2">
                  <div className="flex flex-col gap-1">
                    <span className="text-[11px] text-muted-foreground">离线包 SHA-256 校验</span>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge variant={preview.archiveExists && preview.sha256Verified ? 'success' : 'destructive'}>
                        {!preview.archiveExists ? '归档缺失' : preview.sha256Verified ? '已通过校验' : '校验失败'}
                      </Badge>
                      <span className="font-mono text-[11px] text-muted-foreground">
                        {formatArchiveSize(preview.item.bytes)}
                      </span>
                    </div>
                    <code className="truncate font-mono text-[10px] text-muted-foreground" title={preview.item.sha256}>
                      {preview.item.sha256}
                    </code>
                  </div>

                  <div className="flex flex-col gap-1">
                    <span className="text-[11px] text-muted-foreground">apiVersion 兼容性</span>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge variant={preview.apiCompatible ? 'success' : 'destructive'}>
                        {preview.apiCompatible ? '兼容' : '不兼容'}
                      </Badge>
                      <span className="font-mono text-[11px] text-foreground">
                        插件 v{preview.item.apiVersion} / 宿主 v{preview.hostApiVersion}
                      </span>
                    </div>
                  </div>

                  <div className="flex flex-col gap-1">
                    <span className="text-[11px] text-muted-foreground">运行边界（runtime）</span>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge variant={preview.item.runtime === 'host' ? 'warning' : 'outline'}>
                        {preview.item.runtime === 'host'
                          ? 'runtime: "host" · 独立全权 Node 进程'
                          : 'runtime: "sandbox" · 受限 VM 进程'}
                      </Badge>
                    </div>
                    <span className="text-[11px] text-muted-foreground">
                      {preview.item.runtime === 'host'
                        ? '非安全沙箱，拥有完整 Node 权限（读写文件、起子进程）。'
                        : '运行在 node:vm 中（挡误用与越权，不挡恶意代码）。'}
                    </span>
                  </div>

                  <div className="flex flex-col gap-1">
                    <span className="text-[11px] text-muted-foreground">数据存储目录</span>
                    <code className="break-all font-mono text-[11px] text-foreground">
                      {preview.item.dataDirRelative}
                    </code>
                  </div>
                </div>

                {preview.item.securityNotes.length > 0 && (
                  <div className="flex flex-col gap-1.5 rounded-[var(--radius-md)] border border-border p-3">
                    <span className="font-medium text-foreground">安全与运行影响说明</span>
                    <ul className="list-disc space-y-1 pl-4 text-muted-foreground">
                      {preview.item.securityNotes.map((note, idx) => (
                        <li key={idx} className="leading-relaxed">
                          {note}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {(preview.item.plaintextWarning || preview.item.id === 'com.warren.accounts') && (
                  <Alert variant="warning">
                    <Icon name="Shield" />
                    <AlertTitle>明文存储例外与未绑域名说明</AlertTitle>
                    <AlertDescription>
                      <p>
                        {preview.item.plaintextWarning ??
                          '账号、密码、TOTP 与备注以明文保存在独立目录 core/plugin-data/com.warren.accounts/data.db。仅限可丢弃测试或开发账号。'}
                      </p>
                      <p>
                        {preview.item.vaultAlternativeNote ??
                          '通用插件的 secret 设置项由系统 safeStorage 加密落盘；高敏生产凭据请勿存入本明文插件。'}
                      </p>
                      <p>
                        未绑域名含义：未配置域名时按 Agent-first 策略打标{' '}
                        <code className="font-mono">unrestricted</code>
                        （「未设域名限制」），仍允许填充；已配置域名则严格校验；输入非法域名直接拒绝保存，不会退化为无限制。
                      </p>
                    </AlertDescription>
                  </Alert>
                )}

                <div className="flex flex-col gap-1.5 rounded-[var(--radius-md)] border border-border p-3">
                  <span className="font-medium text-foreground">所需权限清单（安装后默认停用，启用前需逐项确认）</span>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {preview.item.permissions.map((permission) => {
                      const tier = PERMISSION_TIERS[permission] ?? 'denied';
                      const suffix = tier === 'confirm' ? ' · 需确认' : tier === 'denied' ? ' · 已禁止' : '';
                      return (
                        <Badge
                          key={permission}
                          variant={tier === 'denied' ? 'destructive' : tier === 'confirm' ? 'warning' : 'secondary'}
                          title={permission}
                        >
                          {permissionSummaryLabel(permission)}
                          {suffix}
                        </Badge>
                      );
                    })}
                  </div>
                </div>

                <div className="flex flex-col gap-1.5 rounded-[var(--radius-md)] border border-border p-3">
                  <span className="font-medium text-foreground">卸载后数据去留规则</span>
                  <p className="leading-relaxed text-muted-foreground">
                    <span className="font-medium text-foreground">常规卸载（默认）：</span>
                    {preview.item.uninstallRegularImpact}
                  </p>
                  <p className="leading-relaxed text-muted-foreground">
                    <span className="font-medium text-foreground">彻底卸载并销毁数据：</span>
                    {preview.item.uninstallPurgeImpact}
                  </p>
                </div>
              </div>

              <DialogFooter>
                <Button variant="outline" disabled={installingOfficial} onClick={closePreview}>
                  取消
                </Button>
                <Button
                  data-slot="official-plugin-confirm-install"
                  disabled={!canConfirmInstall || installingOfficial}
                  onClick={() => void confirmOfficialInstall()}
                >
                  {installingOfficial ? '离线安装中…' : '确认离线安装'}
                </Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
