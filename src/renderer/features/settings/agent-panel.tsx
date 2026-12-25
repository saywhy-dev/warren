import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Icon } from '@/components/icons';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button, IconButton } from '@/components/ui/button';
import { ItemGroup, SettingsSection } from '@/components/ui/item-group';
import { formatUiError } from '@/lib/labels';
import { copyText } from '@/lib/utils';
import { getSettingMeta, settingTargetClass } from './settings-registry';
import type { AgentSkillStatus, CliLauncherStatus } from '@shared/types';
import { hostEnvApi } from '@/lib/host-bridge';

const SKILLS_META = getSettingMeta('agent.skills');
const CLI_LAUNCHER_META = getSettingMeta('agent.cli-launcher');
const CLI_META = getSettingMeta('agent.cli-snippets');

const QUICK_CLI_SNIPPETS = [
  { id: 'skill', label: '打印合成版 Skill（含已启用插件）', cmd: 'warren --skill' },
  { id: 'plugin-skill', label: '读取指定插件 Skill 手册', cmd: 'warren skills plugin <pluginId>' },
  { id: 'methods', label: '查看 RPC 能力目录', cmd: 'warren methods' },
  { id: 'doctor', label: '环境连接自检', cmd: 'warren env doctor <env>' },
];

/**
 * 设置里的「Agent 接入」部分：安装 Skill 与展示 CLI 自发现入口。
 */
export function AgentPanel() {
  const [skills, setSkills] = useState<AgentSkillStatus[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [installing, setInstalling] = useState<string>();
  const [refreshingAll, setRefreshingAll] = useState(false);
  const [tick, setTick] = useState(0);
  const [launcherStatus, setLauncherStatus] = useState<CliLauncherStatus | null>(null);
  const [launcherError, setLauncherError] = useState<string | null>(null);
  const [launcherLoading, setLauncherLoading] = useState(false);
  const [launcherBusy, setLauncherBusy] = useState<'install' | 'repair' | 'uninstall' | null>(null);

  const refreshLauncherStatus = useCallback(async () => {
    const readStatus = hostEnvApi.cliLauncherStatus;
    if (typeof readStatus !== 'function') return;
    setLauncherLoading(true);
    try {
      const next = await readStatus();
      setLauncherStatus(next);
      setLauncherError(null);
    } catch (error) {
      const msg = formatUiError(error, '读取命令行启动器状态失败');
      setLauncherError(msg);
    } finally {
      setLauncherLoading(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    void hostEnvApi
      .agentSkills()
      .then((list) => {
        if (!cancelled) {
          setSkills(list);
          setLoadError(null);
        }
      })
      .catch((error) => {
        const msg = formatUiError(error, '读取 Agent Skill 状态失败');
        console.warn('[agent-panel] 读取 Agent Skill 状态失败:', msg);
        if (!cancelled) setLoadError(msg);
      });
    return () => {
      cancelled = true;
    };
  }, [tick]);

  useEffect(() => {
    let cancelled = false;
    const readStatus = hostEnvApi.cliLauncherStatus;
    if (typeof readStatus !== 'function') return undefined;
    void readStatus()
      .then((next) => {
        if (!cancelled) {
          setLauncherStatus(next);
          setLauncherError(null);
        }
      })
      .catch((error) => {
        if (!cancelled) setLauncherError(formatUiError(error, '读取命令行启动器状态失败'));
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const installLauncher = async (mode: 'install' | 'repair') => {
    if (launcherBusy !== null) return;
    setLauncherBusy(mode);
    try {
      const result = await hostEnvApi.installCliLauncher(
        mode === 'repair' ? { forceOverwriteWarren: true } : undefined,
      );
      if (result?.status) setLauncherStatus(result.status);
      if (result?.ok) {
        toast.success(result.message || (mode === 'repair' ? '命令行链接已修复' : '已安装 warren 命令'));
      } else {
        toast.error(result?.message || (mode === 'repair' ? '修复命令行链接失败' : '安装命令行工具失败'));
      }
    } catch (error) {
      toast.error(mode === 'repair' ? '修复命令行链接失败' : '安装命令行工具失败', {
        description: formatUiError(error),
      });
    } finally {
      setLauncherBusy(null);
    }
  };

  const uninstallLauncher = async () => {
    if (launcherBusy !== null) return;
    setLauncherBusy('uninstall');
    try {
      const result = await hostEnvApi.uninstallCliLauncher(launcherStatus?.launcherPath);
      if (result?.status) setLauncherStatus(result.status);
      if (result?.ok) {
        toast.success(result.message || '已卸载 warren 命令行启动器');
      } else {
        toast.error(result?.message || '卸载命令行启动器失败');
      }
    } catch (error) {
      toast.error('卸载命令行启动器失败', {
        description: formatUiError(error),
      });
    } finally {
      setLauncherBusy(null);
    }
  };

  const copyPathSnippet = async () => {
    const snippet = launcherStatus?.pathSnippet;
    if (!snippet) return;
    const copied = await copyText(snippet);
    if (copied) toast.success('已复制 PATH 配置');
    else toast.error('复制失败，请检查剪贴板权限');
  };

  const install = async (targetId: string) => {
    setInstalling(targetId);
    try {
      const { path } = await hostEnvApi.agentInstallSkill(targetId);
      toast.success('Skill 已同步（含已启用插件）', { description: path });
      setTick((value) => value + 1);
    } catch (error) {
      toast.error('安装 Skill 失败', {
        description: formatUiError(error),
      });
    } finally {
      setInstalling(undefined);
    }
  };

  const refreshAll = async () => {
    setRefreshingAll(true);
    try {
      const updated = await hostEnvApi.agentRefreshSkills();
      toast.success(updated.length ? `已同步 ${updated.length} 个 Skill 目录` : '所有已安装目录均已是最新');
      setTick((value) => value + 1);
    } catch (error) {
      toast.error('批量刷新 Skill 失败', {
        description: formatUiError(error),
      });
    } finally {
      setRefreshingAll(false);
    }
  };

  const enabledPluginSkills = skills[0]?.enabledPlugins ?? [];
  const hasOutdated = skills.some((item) => item.installed && item.upToDate === false);

  const copyCmd = async (cmd: string) => {
    const copied = await copyText(cmd);
    if (copied) toast.success(`已复制命令：${cmd}`);
    else toast.error('复制失败，请检查剪贴板权限');
  };

  return (
    <div className="flex flex-col gap-6">
      <div data-setting-id={SKILLS_META.id} tabIndex={-1} className={settingTargetClass}>
        <SettingsSection
          title={SKILLS_META.title}
          description={SKILLS_META.description}
          actions={
            hasOutdated ? (
              <Button size="sm" variant="outline" disabled={refreshingAll} onClick={() => void refreshAll()}>
                {refreshingAll ? '同步中…' : '刷新过期目录'}
              </Button>
            ) : null
          }
        >
          <ItemGroup>
            <div className="flex flex-col gap-3 p-4">
              {loadError && (
                <Alert variant="destructive">
                  <AlertTitle>加载 Skill 状态失败</AlertTitle>
                  <AlertDescription>{loadError}</AlertDescription>
                </Alert>
              )}

              <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                <span>当前自动注入插件 Skill（{enabledPluginSkills.length}）：</span>
                {enabledPluginSkills.length === 0 ? (
                  <span>无已启用且暴露 Skill 的插件</span>
                ) : (
                  enabledPluginSkills.map((p) => (
                    <Badge key={p.id} variant="secondary" className="gap-1 font-mono text-[10px]">
                      <Icon name="Plug" className="size-3 text-muted-foreground" />
                      {p.name} · v{p.version}
                    </Badge>
                  ))
                )}
              </div>

              <div className="flex flex-col gap-2">
                {skills.map((skill) => (
                  <div
                    key={skill.id}
                    className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--radius-md)] border border-border px-3 py-2"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-medium">{skill.label}</span>
                        {skill.installed && (
                          <Badge variant={skill.upToDate === false ? 'warning' : 'success'}>
                            {skill.upToDate === false ? '待同步' : '已同步'}
                          </Badge>
                        )}
                      </div>
                      <p className="truncate font-mono text-[11px] text-muted-foreground" title={skill.path}>
                        {skill.path}
                      </p>
                    </div>
                    <Button
                      size="sm"
                      variant={skill.installed ? 'outline' : 'default'}
                      disabled={installing === skill.id}
                      onClick={() => void install(skill.id)}
                    >
                      {installing === skill.id ? '安装中…' : skill.installed ? '重新同步' : '安装'}
                    </Button>
                  </div>
                ))}
              </div>
            </div>
          </ItemGroup>
        </SettingsSection>
      </div>

      <div data-setting-id={CLI_LAUNCHER_META.id} tabIndex={-1} className={settingTargetClass}>
        <SettingsSection
          title={
            <span className="inline-flex flex-wrap items-center gap-2">
              <span>{CLI_LAUNCHER_META.title}</span>
              {launcherStatus?.conflictExistingFile ? (
                <Badge variant="destructive" data-slot="cli-launcher-status-badge">
                  存在同名冲突
                </Badge>
              ) : launcherStatus?.brokenTarget ? (
                <Badge variant="warning" data-slot="cli-launcher-status-badge">
                  应用移位需修复
                </Badge>
              ) : launcherStatus?.installed && launcherStatus?.managedByWarren ? (
                <Badge variant="success" data-slot="cli-launcher-status-badge">
                  已安装且正常
                </Badge>
              ) : launcherStatus ? (
                <Badge variant="outline" data-slot="cli-launcher-status-badge">
                  未安装
                </Badge>
              ) : null}
            </span>
          }
          description={CLI_LAUNCHER_META.description}
          actions={
            <IconButton
              title="重新检测命令行启动器"
              aria-label="重新检测命令行启动器"
              disabled={launcherLoading || launcherBusy !== null}
              onClick={() => void refreshLauncherStatus()}
            >
              <Icon name="Refresh" />
            </IconButton>
          }
        >
          <ItemGroup>
            <div className="flex flex-col gap-3 p-4">
              {launcherError && (
                <Alert variant="destructive">
                  <AlertTitle>读取命令行启动器状态失败</AlertTitle>
                  <AlertDescription>{launcherError}</AlertDescription>
                </Alert>
              )}

              <div className="flex flex-col gap-1 rounded-[var(--radius-md)] border border-border px-3 py-2 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-muted-foreground">目标路径</span>
                  <code
                    data-slot="cli-launcher-path"
                    className="max-w-full truncate font-mono text-foreground"
                    title={launcherStatus?.launcherPath ?? '~/.local/bin/warren'}
                  >
                    {launcherStatus?.launcherPath ?? '~/.local/bin/warren'}
                  </code>
                </div>
                <p className="text-[11px] text-muted-foreground">
                  无需系统预装 Node.js 或 npm，直接复用随包已签名的 Warren 可执行文件。
                </p>
                <details className="text-[11px] text-muted-foreground">
                  <summary className="cursor-pointer select-none hover:text-foreground">技术说明</summary>
                  <p className="mt-1">
                    通过 <code className="font-mono">ELECTRON_RUN_AS_NODE=1</code> 调用随包主程序，零外部 Node 依赖。
                  </p>
                </details>
              </div>

              {launcherStatus?.conflictExistingFile && (
                <Alert variant="destructive" data-slot="cli-launcher-conflict">
                  <Icon name="AlertTriangle" />
                  <AlertTitle>检测到非 Warren 同名文件冲突</AlertTitle>
                  <AlertDescription>
                    目标路径 <code className="font-mono">{launcherStatus.launcherPath}</code>{' '}
                    已存在其他程序创建的文件，出于安全不会静默覆盖。请先手动移走或重命名该文件后再安装。
                  </AlertDescription>
                </Alert>
              )}

              {launcherStatus?.brokenTarget && !launcherStatus.conflictExistingFile && (
                <Alert variant="warning" data-slot="cli-launcher-broken">
                  <Icon name="AlertTriangle" />
                  <AlertTitle>应用位置已变更，链接需修复</AlertTitle>
                  <AlertDescription>
                    当前启动器指向的应用路径（
                    <code className="font-mono">{launcherStatus.targetAppExecPath || '未知'}</code>
                    ）已不可用，请点击「修复命令行链接」更新为当前应用位置。
                  </AlertDescription>
                </Alert>
              )}

              {launcherStatus && !launcherStatus.inPath && (
                <Alert variant="warning" data-slot="cli-launcher-path-hint">
                  <Icon name="Info" />
                  <AlertTitle>启动器目录尚未加入终端 PATH</AlertTitle>
                  <AlertDescription className="w-full gap-2">
                    <span>请将以下配置添加到你的 Shell 配置文件（如 ~/.zshrc 或 ~/.bashrc）后重开终端：</span>
                    <div className="flex w-full flex-wrap items-center justify-between gap-2 rounded-[var(--radius-md)] border border-border bg-grouped px-2.5 py-1.5">
                      <code className="font-mono text-[11px] text-foreground">{launcherStatus.pathSnippet}</code>
                      <Button
                        size="xs"
                        variant="outline"
                        data-slot="cli-launcher-copy-path"
                        onClick={() => void copyPathSnippet()}
                      >
                        <Icon name="Copy" className="size-3.5" />
                        复制 PATH 配置
                      </Button>
                    </div>
                  </AlertDescription>
                </Alert>
              )}

              {launcherStatus && (
                <div className="flex flex-wrap items-center gap-2">
                  {!launcherStatus.installed && !launcherStatus.conflictExistingFile && (
                    <Button
                      size="sm"
                      data-slot="cli-launcher-install"
                      disabled={launcherBusy !== null}
                      onClick={() => void installLauncher('install')}
                    >
                      <Icon name="Command" className="size-3.5" />
                      {launcherBusy === 'install' ? '安装中…' : '一键安装 warren 命令'}
                    </Button>
                  )}
                  {launcherStatus.brokenTarget && !launcherStatus.conflictExistingFile && (
                    <Button
                      size="sm"
                      data-slot="cli-launcher-repair"
                      disabled={launcherBusy !== null}
                      onClick={() => void installLauncher('repair')}
                    >
                      <Icon name="Wrench" className="size-3.5" />
                      {launcherBusy === 'repair' ? '修复中…' : '修复命令行链接'}
                    </Button>
                  )}
                  {launcherStatus.installed && launcherStatus.managedByWarren && (
                    <Button
                      size="sm"
                      variant="outline"
                      data-slot="cli-launcher-uninstall"
                      disabled={launcherBusy !== null}
                      onClick={() => void uninstallLauncher()}
                    >
                      <Icon name="Trash" className="size-3.5" />
                      {launcherBusy === 'uninstall' ? '卸载中…' : '卸载命令行启动器'}
                    </Button>
                  )}
                </div>
              )}
            </div>
          </ItemGroup>
        </SettingsSection>
      </div>

      <div data-setting-id={CLI_META.id} tabIndex={-1} className={settingTargetClass}>
        <SettingsSection title={CLI_META.title} description={CLI_META.description}>
          <ItemGroup>
            <div className="flex flex-col gap-1.5 p-4">
              {QUICK_CLI_SNIPPETS.map((item) => (
                <div
                  key={item.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-md)] border border-border px-2.5 py-1.5 text-xs"
                >
                  <span className="text-muted-foreground">{item.label}</span>
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <code className="min-w-0 break-all font-mono text-foreground" title={item.cmd}>
                      {item.cmd}
                    </code>
                    <Button size="sm" variant="ghost" onClick={() => void copyCmd(item.cmd)}>
                      <Icon name="Copy" /> 复制
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          </ItemGroup>
        </SettingsSection>
      </div>
    </div>
  );
}
