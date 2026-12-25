import { hostEnvApi } from '@/lib/host-bridge';
import { useMemo, useState } from 'react';
import { toast } from 'sonner';
import { Icon } from '@/components/icons';
import { PluginBrandGlyph } from '@/components/identity-glyphs';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button, IconButton } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { formatLocalTime } from '@/lib/format';
import { formatUiError } from '@/lib/labels';
import { cn, copyText, isImeEvent } from '@/lib/utils';
import { cardSurfaceClass } from '@/theme/surface';
import { PERMISSION_TIERS } from '@shared/permissions';
import { PluginTrustBadge } from './plugin-trust-badge';
import type {
  InstalledPlugin,
  OverlayFormValues,
  PluginLogEntry,
  PluginPolicy,
  PluginSettingValue,
  PluginSkillDocument,
} from '@shared/types';

const PLUGIN_OPTION_LABELS: Record<string, string> = {
  all: '全部',
  local: '仅本地',
  remote: '仅远程',
};

/** 插件权限中文可读标签（分层以 `@shared/permissions` 为唯一真相，不另抄分层表）。 */
export const PERMISSION_LABELS: Record<string, string> = {
  'environment.read': '读取环境信息',
  'environment.write': '修改环境与代理',
  'browser.dom.read': '读取页面结构',
  'browser.screenshot': '页面截图',
  'browser.navigate': '页面导航',
  'browser.input': '模拟页面输入',
  'browser.evaluate': '执行页面脚本',
  'storage.cookie.read': '读取原始 Cookie',
  'storage.cookie.write': '写入原始 Cookie',
  'storage.cookie.port': '受控搬运 Cookie',
  'vault.fill': '受控秘密填入页面',
  'network.observe': '观察网络请求',
  'network.fetch': '发起网络请求',
  'ui.mount': '挂载扩展界面',
  'storage.write': '插件本地存储',
  'rpc.serve': '提供插件 RPC',
  'events.subscribe': '订阅环境事件',
  'process.spawn': '启动外部进程',
  'filesystem.read': '读取本地文件',
};

function formatOptionLabel(option: string): string {
  return PLUGIN_OPTION_LABELS[option] ?? option;
}

function tierBadge(permission: string, needsConfirm = true, isRevoked = false) {
  const tier = PERMISSION_TIERS[permission] ?? 'denied';
  const label = PERMISSION_LABELS[permission] ?? permission;
  if (tier === 'granted') {
    return (
      <Badge variant="secondary" title={permission}>
        {label}
      </Badge>
    );
  }
  if (tier === 'confirm') {
    if (isRevoked) {
      return (
        <Badge variant="outline" title={permission}>
          {label} · 已撤销
        </Badge>
      );
    }
    if (!needsConfirm) {
      return (
        <Badge variant="secondary" title={permission}>
          {label} · 已批准
        </Badge>
      );
    }
    return (
      <Badge variant="warning" title={permission}>
        {label} · 待确认
      </Badge>
    );
  }
  return (
    <Badge variant="destructive" title={permission}>
      {label} · 已禁止
    </Badge>
  );
}

const STATUS_LABEL: Record<InstalledPlugin['status'], string> = {
  running: '运行中',
  starting: '启动中',
  disabled: '已停用',
  error: '异常',
  'needs-configuration': '待配置',
  incompatible: '不兼容',
};

const RUNTIME_HINT: Record<InstalledPlugin['runtime'], string> = {
  sandbox: '受限 VM 子进程：可超时强杀并拦截越权 API 调用，不是 OS 安全沙箱',
  host: '独立 Node 宿主进程：拥有完整的 Node 能力（读写文件、起子进程）',
};

function statusVariant(status: InstalledPlugin['status']): 'success' | 'warning' | 'destructive' | 'outline' {
  if (status === 'running') return 'success';
  if (status === 'starting' || status === 'needs-configuration') return 'warning';
  if (status === 'error' || status === 'incompatible') return 'destructive';
  return 'outline';
}

/** 一个设置项的编辑行。secret 不在主窗渲染明文输入框，点击后经独立 OverlayHost 录入（M8）。 */
function SettingField({
  plugin,
  setting,
  onSaved,
}: {
  plugin: InstalledPlugin;
  setting: PluginSettingValue;
  onSaved: () => void;
}) {
  const isSecret = setting.type === 'secret';
  const [draft, setDraft] = useState(isSecret ? '' : String(setting.value ?? ''));
  const [busy, setBusy] = useState(false);

  const save = async (nextValue = draft) => {
    if (busy) return;
    setBusy(true);
    try {
      await hostEnvApi.pluginConfigSet(plugin.id, setting.key, nextValue);
      toast.success(`已保存 ${setting.label}`);
      onSaved();
    } catch (error) {
      toast.error('保存设置失败', {
        description: formatUiError(error),
      });
    } finally {
      setBusy(false);
    }
  };

  const openSecretOverlay = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const saved = await hostEnvApi.openOverlay<boolean>({
        kind: 'secret-input',
        title: `设置秘密「${setting.label}」`,
        description: `插件：${plugin.name} (${plugin.id})`,
        label: setting.label,
        configured: setting.configured,
        decryptionFailed: setting.decryptionFailed,
        target: { kind: 'plugin-secret', pluginId: plugin.id, key: setting.key },
      });
      if (saved) {
        toast.success(`已更新秘密「${setting.label}」`);
        onSaved();
      }
    } catch (error) {
      toast.error('打开安全录入层失败', {
        description: formatUiError(error),
      });
    } finally {
      setBusy(false);
    }
  };

  if (isSecret) {
    return (
      <div className="flex flex-col gap-1 text-xs" data-slot="plugin-secret-field">
        <div className="flex items-center justify-between gap-2">
          <span className="w-28 shrink-0 text-muted-foreground">{setting.label}</span>
          <span
            className={cn(
              'min-w-0 flex-1 truncate',
              setting.decryptionFailed || setting.plaintextReadOnly ? 'text-destructive' : 'text-muted-foreground',
            )}
          >
            {setting.decryptionFailed
              ? '解密失败，请重新录入'
              : setting.plaintextReadOnly
                ? '安全存储不可用：存量明文只读'
                : setting.configured
                  ? '已加密配置'
                  : '未配置'}
          </span>
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            data-slot="plugin-secret-open-overlay"
            onClick={() => void openSecretOverlay()}
          >
            {setting.configured || setting.decryptionFailed ? '更换' : '录入'}
          </Button>
        </div>
        {setting.description && (
          <p className="pl-[7.5rem] text-[length:var(--font-size-micro)] leading-relaxed text-muted-foreground">
            {setting.description}
          </p>
        )}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-1 text-xs" data-slot="plugin-setting-field">
      <div className="flex items-center gap-2">
        <span className="w-28 shrink-0 text-muted-foreground">{setting.label}</span>

        {setting.options ? (
          <Select
            disabled={busy}
            value={String(setting.value ?? '')}
            onValueChange={(value) => {
              if (!value) return;
              void save(value);
            }}
          >
            <SelectTrigger className="flex-1 text-xs" aria-label={setting.label}>
              <SelectValue>{(value) => formatOptionLabel(String(value ?? ''))}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              {setting.options.map((option) => (
                <SelectItem key={option} value={option}>
                  {formatOptionLabel(option)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : (
          <Input
            type="text"
            value={draft}
            disabled={busy}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (isImeEvent(event) || event.key !== 'Enter') return;
              void save();
            }}
            className="flex-1 text-xs"
          />
        )}

        {!setting.options && (
          <Button variant="ghost" disabled={busy} onClick={() => void save()}>
            {busy ? '保存中…' : '保存'}
          </Button>
        )}
      </div>
      {setting.description && (
        <p
          data-slot="plugin-setting-description"
          className="pl-[7.5rem] text-[length:var(--font-size-micro)] leading-relaxed text-muted-foreground"
        >
          {setting.description}
        </p>
      )}
    </div>
  );
}

export interface PluginUninstallResidualNotice {
  pluginId: string;
  pluginName: string;
  paths: string[];
}

function PluginHeaderMeta({ plugin, surfaces }: { plugin: InstalledPlugin; surfaces: string[] }) {
  return (
    <div className="flex min-w-0 flex-1 items-start gap-3">
      <PluginBrandGlyph pluginId={plugin.id} icon={plugin.icon} variant="chip" size={32} className="mt-0.5" />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-sm font-medium">{plugin.name}</span>
          <span className="text-[length:var(--font-size-micro)] text-muted-foreground">v{plugin.version}</span>
          <PluginTrustBadge trustTier={plugin.trustTier} />
          {plugin.updateAvailable && <Badge variant="outline">可更新 {plugin.updateAvailable.version}</Badge>}
          {/* 不写「沙箱」以免暗示 OS 安全沙箱，只描述真实进程模型（见 AGENTS 硬约束 1）。 */}
          <Badge variant="outline" title={RUNTIME_HINT[plugin.runtime]}>
            {plugin.runtime === 'host' ? 'Node 宿主进程' : '受限 VM 进程'}
          </Badge>
          <Badge variant={statusVariant(plugin.status)}>{STATUS_LABEL[plugin.status]}</Badge>
          {plugin.devLinkPath && (
            <Badge variant="warning" data-slot="plugin-dev-badge" title={plugin.devLinkPath}>
              开发热联调
            </Badge>
          )}
          {plugin.crashed && (
            <Badge variant="destructive" data-slot="plugin-crashed-badge" title={plugin.crashed.message}>
              已崩溃 ×{plugin.crashed.count}
            </Badge>
          )}
          {plugin.skill && (
            <Badge
              variant="outline"
              title={plugin.skill.hasExplicitSkill ? '插件自带 SKILL.md' : '由命令清单自动生成的 Skill 摘要'}
            >
              {plugin.skill.hasExplicitSkill ? '自带 Skill' : '自动 Skill'}
            </Badge>
          )}
        </div>
        {plugin.description && <p className="mt-1 text-xs text-muted-foreground">{plugin.description}</p>}
        {plugin.statusDetail && (
          <p className="mt-1 text-[length:var(--font-size-micro)] text-destructive">{plugin.statusDetail}</p>
        )}
        {plugin.devLinkPath && (
          <p
            className="mt-1 truncate font-mono text-[length:var(--font-size-micro)] text-muted-foreground"
            title={plugin.devLinkPath}
          >
            开发目录：{plugin.devLinkPath}
          </p>
        )}
        {surfaces.length > 0 && (
          <p className="mt-1 text-[length:var(--font-size-micro)] text-muted-foreground">
            挂载界面：{surfaces.join('、')}
          </p>
        )}
      </div>
    </div>
  );
}

function PluginHeaderActions({
  plugin,
  pendingAction,
  actionBusy,
  loadingLogs,
  hasLogs,
  onAct,
  onToggleLogs,
  onUninstall,
}: {
  plugin: InstalledPlugin;
  pendingAction: string | null;
  actionBusy: boolean;
  loadingLogs: boolean;
  hasLogs: boolean;
  onAct: (key: string, action: () => Promise<unknown>, failure: string) => void;
  onToggleLogs: () => void;
  onUninstall: () => void;
}) {
  return (
    <div className="flex shrink-0 items-center gap-1">
      {plugin.enabled ? (
        <Button
          size="sm"
          variant="ghost"
          disabled={actionBusy}
          onClick={() => onAct('disable', () => hostEnvApi.pluginDisable(plugin.id), '停用插件失败')}
        >
          {pendingAction === 'disable' ? '停用中…' : '停用'}
        </Button>
      ) : (
        <Button
          size="sm"
          disabled={actionBusy || plugin.status === 'incompatible'}
          onClick={() => onAct('enable', () => hostEnvApi.pluginEnable(plugin.id), '启用插件失败')}
        >
          {pendingAction === 'enable' ? '启用中…' : '启用'}
        </Button>
      )}
      <IconButton
        title="重载插件"
        aria-label="重载插件"
        disabled={actionBusy || plugin.status === 'incompatible'}
        onClick={() => onAct('reload', () => hostEnvApi.pluginReload(plugin.id), '重载插件失败')}
      >
        <Icon name="Refresh" />
      </IconButton>
      {plugin.updateAvailable && (
        <Button
          size="sm"
          disabled={actionBusy}
          onClick={() => onAct('update', () => hostEnvApi.pluginUpdate(plugin.id), '更新插件失败')}
        >
          {pendingAction === 'update' ? '更新中…' : '更新'}
        </Button>
      )}
      <IconButton
        title={hasLogs ? '收起日志' : '查看日志'}
        aria-label="查看日志"
        disabled={loadingLogs}
        onClick={onToggleLogs}
      >
        <Icon name="Code" />
      </IconButton>
      {plugin.devLinkPath && (
        <Button
          size="sm"
          variant="outline"
          disabled={actionBusy}
          data-slot="plugin-dev-unlink"
          onClick={() =>
            onAct(
              'dev-unlink',
              async () => {
                const res = await hostEnvApi.pluginDevUnlink(plugin.id);
                toast.success(
                  res.restoredManaged
                    ? `已解除「${plugin.name}」开发关联并恢复托管版本`
                    : `已解除「${plugin.name}」开发关联（源码目录未改动）`,
                );
              },
              '解除开发关联失败',
            )
          }
        >
          {pendingAction === 'dev-unlink' ? '解除中…' : '解除开发关联'}
        </Button>
      )}
      <IconButton title="卸载插件" aria-label={`卸载插件 ${plugin.name}`} disabled={actionBusy} onClick={onUninstall}>
        <Icon name="Trash" />
      </IconButton>
    </div>
  );
}

export function PluginCard({
  plugin,
  pluginPolicy = 'ask',
  pluginPolicyLoading = false,
  onChanged,
  onUninstallResidual,
}: {
  plugin: InstalledPlugin;
  pluginPolicy?: PluginPolicy;
  pluginPolicyLoading?: boolean;
  onChanged: () => void;
  onUninstallResidual?: (notice: PluginUninstallResidualNotice) => void;
}) {
  const [logs, setLogs] = useState<PluginLogEntry[] | undefined>();
  const [logFilter, setLogFilter] = useState('');
  const [loadingLogs, setLoadingLogs] = useState(false);
  const [skillDoc, setSkillDoc] = useState<PluginSkillDocument | null>(null);
  const [skillOpen, setSkillOpen] = useState(false);
  const [loadingSkill, setLoadingSkill] = useState(false);
  const [residualPaths, setResidualPaths] = useState<string[]>([]);
  const [pendingAction, setPendingAction] = useState<string | null>(null);

  const act = async (key: string, action: () => Promise<unknown>, failure: string) => {
    if (pendingAction !== null) return;
    setPendingAction(key);
    try {
      await action();
      onChanged();
    } catch (error) {
      toast.error(failure, { description: formatUiError(error) });
    } finally {
      setPendingAction(null);
    }
  };

  const fetchLogs = async () => {
    if (loadingLogs) return;
    setLoadingLogs(true);
    try {
      setLogs(await hostEnvApi.pluginLogs(plugin.id, 100));
    } catch (error) {
      toast.error('读取插件日志失败', { description: formatUiError(error) });
    } finally {
      setLoadingLogs(false);
    }
  };

  const openSkillPreview = async () => {
    if (loadingSkill) return;
    setLoadingSkill(true);
    try {
      setSkillDoc(await hostEnvApi.pluginReadSkill(plugin.id));
      setSkillOpen(true);
    } catch (error) {
      toast.error('读取 Skill 失败', { description: formatUiError(error) });
    } finally {
      setLoadingSkill(false);
    }
  };

  const uninstallPlugin = async () => {
    if (pendingAction !== null) return;
    const dataDir = `core/plugin-data/${plugin.id}`;
    const values = await hostEnvApi.openOverlay<OverlayFormValues>({
      kind: 'form',
      title: `卸载插件「${plugin.name.slice(0, 80)}」`,
      description:
        (plugin.devLinkPath
          ? `当前为本地开发关联插件（${plugin.devLinkPath}）：卸载仅解除关联与清理受管状态，绝不会删除或修改你的本地源码目录。`
          : `常规卸载（默认）：停止运行、撤销全部授权与关联密钥、恢复被 Whistle 接管的环境代理、移除合成 Skill，并保留 ${dataDir} 独立用户数据以便重装恢复。`) +
        '如需彻底销毁数据，请勾选下方选项（不可恢复）。',
      submitLabel: '卸载',
      destructive: true,
      fields: [
        {
          type: 'checkbox',
          key: 'purgeData',
          label: `同时彻底删除插件独立用户数据（${dataDir}，含账号库，不可恢复）`,
          initial: false,
        },
      ],
    });
    if (!values) return;
    const purgeData = Boolean(values.purgeData);
    await act(
      'uninstall',
      async () => {
        const result = await hostEnvApi.pluginUninstall(plugin.id, { purgeData });
        const restoredProxyEnvIds =
          result && typeof result === 'object' && Array.isArray(result.restoredProxyEnvIds)
            ? result.restoredProxyEnvIds
            : [];
        const residuals =
          result && typeof result === 'object' && Array.isArray(result.residualPaths) ? result.residualPaths : [];
        const restoredNote =
          restoredProxyEnvIds.length > 0
            ? `已自动恢复 ${restoredProxyEnvIds.length} 个环境的代理设置（${restoredProxyEnvIds.join('、')}）`
            : undefined;
        if (residuals.length > 0) {
          if (onUninstallResidual)
            onUninstallResidual({ pluginId: plugin.id, pluginName: plugin.name, paths: residuals });
          else setResidualPaths(residuals);
          toast.warning(`已卸载插件「${plugin.name}」，但部分数据文件未能删除`, {
            description: restoredNote
              ? `${restoredNote}；${residuals.length} 个路径被占用，请前往数据目录手动清理`
              : `${residuals.length} 个路径被占用，请前往数据目录手动清理`,
          });
          return;
        }
        toast.success(
          purgeData ? `已卸载插件「${plugin.name}」并彻底清除插件数据` : `已卸载插件「${plugin.name}」`,
          restoredNote ? { description: restoredNote } : undefined,
        );
      },
      '卸载插件失败',
    );
  };

  const openPluginDataDir = async () => {
    try {
      await hostEnvApi.openDataDir();
    } catch (error) {
      toast.error('打开数据目录失败', { description: formatUiError(error) });
    }
  };

  const surfaces = Array.from(new Set(plugin.contributes.surfaces.map((surface) => surface.title)));
  const filteredLogs = useMemo(() => {
    if (!logs) return [];
    const q = logFilter.trim().toLowerCase();
    return q
      ? logs.filter((entry) => entry.message.toLowerCase().includes(q) || entry.level.toLowerCase().includes(q))
      : logs;
  }, [logs, logFilter]);

  const skillInjected = plugin.enabled && plugin.skillExposed;
  const skillStatusLabel = skillInjected ? '已注入' : plugin.skillExposed ? '启用后注入' : '未注入';
  const skillStatusVariant = skillInjected ? 'success' : plugin.skillExposed ? 'warning' : 'outline';
  const actionBusy = pendingAction !== null;
  const confirmPermissions = plugin.permissions.filter((p) => (PERMISSION_TIERS[p] ?? 'denied') === 'confirm');
  const revokedList = plugin.revoked ?? [];
  const isConfirmEnabled = (permission: string): boolean => {
    if (revokedList.includes(permission)) return false;
    return plugin.granted.includes(permission) || pluginPolicy === 'auto';
  };

  return (
    <div className={cn(cardSurfaceClass, 'flex flex-col gap-3')} data-plugin={plugin.id}>
      <div className="flex items-start justify-between gap-2.5">
        <PluginHeaderMeta plugin={plugin} surfaces={surfaces} />
        <PluginHeaderActions
          plugin={plugin}
          pendingAction={pendingAction}
          actionBusy={actionBusy}
          loadingLogs={loadingLogs}
          hasLogs={Boolean(logs)}
          onAct={(k, fn, msg) => void act(k, fn, msg)}
          onToggleLogs={() => {
            if (logs) {
              setLogs(undefined);
              setLogFilter('');
            } else {
              void fetchLogs();
            }
          }}
          onUninstall={() => void uninstallPlugin()}
        />
      </div>

      <div className="flex flex-wrap items-center gap-1">
        {plugin.permissions.map((permission) => (
          <span key={permission}>
            {tierBadge(permission, plugin.needsConfirmation.includes(permission), revokedList.includes(permission))}
          </span>
        ))}
      </div>

      {confirmPermissions.length > 0 && (
        <div
          data-slot="plugin-confirm-permissions"
          className="flex flex-col gap-1.5 rounded-[var(--radius-md)] border border-border/70 px-2.5 py-2 text-xs"
        >
          <span className="text-[11px] font-medium text-muted-foreground">
            敏感权限逐项开关{!pluginPolicyLoading && pluginPolicy === 'auto' ? '（关闭可压过全局自动批准策略）' : ''}
          </span>
          <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
            {confirmPermissions.map((permission) => {
              const checked = isConfirmEnabled(permission);
              const label = PERMISSION_LABELS[permission] ?? permission;
              const isRevoked = revokedList.includes(permission);
              return (
                <label
                  key={permission}
                  className="flex cursor-pointer items-center justify-between gap-2 rounded-[var(--radius-sm)] bg-muted/20 px-2 py-1 select-none"
                >
                  <span className="min-w-0 truncate" title={permission}>
                    <span className="text-foreground">{label}</span>
                    {isRevoked && <span className="ml-1 text-[10px] text-destructive">已撤销</span>}
                  </span>
                  <Switch
                    aria-label={`切换 ${plugin.name} 权限 ${label}`}
                    data-slot="plugin-permission-switch"
                    data-permission={permission}
                    checked={checked}
                    disabled={actionBusy || pluginPolicyLoading}
                    onCheckedChange={(nextChecked) =>
                      void act(
                        `perm:${permission}`,
                        () =>
                          nextChecked
                            ? hostEnvApi.pluginGrant(plugin.id, [permission])
                            : hostEnvApi.pluginRevoke(plugin.id, [permission]),
                        nextChecked ? '开启权限失败' : '撤销权限失败',
                      )
                    }
                  />
                </label>
              );
            })}
          </div>
        </div>
      )}

      {plugin.skill && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-md)] border border-border/70 px-2.5 py-1.5 text-xs">
          <div className="min-w-0 flex-1">
            <span className="font-medium text-foreground">Agent Skill 注入</span>
            <p className="truncate text-[11px] text-muted-foreground">{plugin.skill.summary}</p>
          </div>
          <div className="flex shrink-0 items-center gap-2.5">
            <Button size="sm" variant="outline" disabled={loadingSkill} onClick={() => void openSkillPreview()}>
              <Icon name="Code" className="size-3.5" />
              {loadingSkill ? '读取中…' : '预览 Skill'}
            </Button>
            <label className="flex cursor-pointer items-center gap-1.5 text-[11px] text-muted-foreground select-none">
              <Badge variant={skillStatusVariant} data-slot="plugin-skill-status">
                {skillStatusLabel}
              </Badge>
              <Switch
                aria-label={`向 Agent 暴露 ${plugin.name} Skill`}
                checked={plugin.skillExposed}
                disabled={actionBusy}
                onCheckedChange={(checked) =>
                  void act(
                    'skill-exposed',
                    () => hostEnvApi.pluginSetSkillExposed(plugin.id, checked),
                    '更新 Skill 暴露设置失败',
                  )
                }
              />
            </label>
          </div>
        </div>
      )}

      <Dialog open={skillOpen} onOpenChange={setSkillOpen}>
        <DialogContent className="flex max-h-[84vh] flex-col gap-3 overflow-hidden sm:max-w-3xl">
          <DialogHeader>
            <DialogTitle>{skillDoc?.pluginName ?? plugin.name} · Agent Skill 预览</DialogTitle>
            <DialogDescription>
              {skillDoc?.hasExplicitSkill
                ? `来自插件包内 ${skillDoc.entry ?? 'SKILL.md'}（${skillDoc.bytes} 字节）。开启下方开关且插件处于启用态时，Warren 会自动注入此手册。`
                : '该插件未提供显式 SKILL.md，当前为宿主按命令清单生成的兜底摘要。'}
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-md)] border border-border/70 bg-muted/20 px-3 py-2 text-xs">
            <label className="flex cursor-pointer items-center gap-2 text-foreground select-none">
              <Switch
                aria-label={`向外部编码 Agent 注入 ${plugin.name} Skill`}
                checked={plugin.skillExposed}
                disabled={actionBusy}
                onCheckedChange={(checked) =>
                  void act(
                    'skill-exposed',
                    () => hostEnvApi.pluginSetSkillExposed(plugin.id, checked),
                    '更新 Skill 暴露设置失败',
                  )
                }
              />
              <span>
                {skillInjected
                  ? '已向外部编码 Agent 注入此 Skill'
                  : plugin.skillExposed
                    ? '已开启暴露，启用插件后将自动注入外部编码 Agent'
                    : '当前已暂停向外部编码 Agent 注入'}
              </span>
            </label>
            <Button
              size="xs"
              variant="outline"
              disabled={!skillDoc?.markdown}
              onClick={() =>
                void copyText(skillDoc?.markdown ?? '').then((ok) => {
                  if (ok) toast.success('已复制 Skill 全文');
                  else toast.error('复制失败，请检查剪贴板权限');
                })
              }
            >
              <Icon name="Copy" className="size-3.5" />
              复制全文
            </Button>
          </div>
          <pre className="min-h-0 flex-1 overflow-auto whitespace-pre-wrap rounded-[var(--radius-md)] border border-border bg-muted/30 p-3.5 font-mono text-[11px] leading-relaxed">
            {skillDoc?.markdown ?? ''}
          </pre>
        </DialogContent>
      </Dialog>

      {residualPaths.length > 0 && (
        <Alert variant="warning" data-slot="plugin-uninstall-residuals">
          <Icon name="AlertTriangle" />
          <AlertTitle>部分插件数据文件被占用，未能删除</AlertTitle>
          <AlertDescription className="w-full gap-2">
            <ul className="list-disc space-y-0.5 pl-4 font-mono text-[11px]">
              {residualPaths.map((residual) => (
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
                onClick={() => void openPluginDataDir()}
              >
                <Icon name="FolderOpen" className="size-3.5" />
                打开数据目录手动清理
              </Button>
            </div>
          </AlertDescription>
        </Alert>
      )}

      {plugin.needsConfirmation.length > 0 && (
        <Alert>
          <AlertTitle>需要确认 {plugin.needsConfirmation.length} 项能力</AlertTitle>
          <AlertDescription>
            <div className="flex flex-wrap items-center gap-1">
              {plugin.needsConfirmation.map((permission) => (
                <span key={permission}>{tierBadge(permission)}</span>
              ))}
              <Button
                size="sm"
                className="ml-2"
                disabled={actionBusy}
                onClick={() =>
                  void act('grant', () => hostEnvApi.pluginGrant(plugin.id, plugin.needsConfirmation), '授权失败')
                }
              >
                {pendingAction === 'grant' ? '批准中…' : '全部批准'}
              </Button>
            </div>
          </AlertDescription>
        </Alert>
      )}

      {plugin.settings.length > 0 && (
        <div className="flex flex-col gap-2 border-t border-border pt-2">
          {plugin.settings.map((setting) => (
            <SettingField key={setting.key} plugin={plugin} setting={setting} onSaved={onChanged} />
          ))}
        </div>
      )}

      {logs && (
        <div className="flex flex-col gap-2 border-t border-border pt-2">
          <div className="flex items-center gap-2">
            <Input
              value={logFilter}
              onChange={(event) => setLogFilter(event.target.value)}
              onKeyDown={(event) => {
                if (isImeEvent(event)) return;
                if (event.key === 'Escape' && logFilter) {
                  event.preventDefault();
                  event.stopPropagation();
                  setLogFilter('');
                }
              }}
              placeholder="过滤插件日志…"
              className="flex-1 text-xs"
            />
            <IconButton title="刷新日志" aria-label="刷新日志" disabled={loadingLogs} onClick={() => void fetchLogs()}>
              <Icon name="Refresh" />
            </IconButton>
          </div>
          <pre
            data-slot="plugin-logs"
            className="max-h-44 overflow-auto rounded-[var(--radius-md)] border border-border bg-muted/30 p-2 font-mono text-[length:var(--font-size-micro)] leading-relaxed"
          >
            {filteredLogs.length
              ? filteredLogs
                  .map(
                    (entry) => `${formatLocalTime(entry.at) || entry.at} ${entry.level.toUpperCase()} ${entry.message}`,
                  )
                  .join('\n')
              : '（没有匹配的日志条目）'}
          </pre>
        </div>
      )}
    </div>
  );
}
