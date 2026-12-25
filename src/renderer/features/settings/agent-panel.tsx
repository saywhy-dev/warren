import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Icon } from '@/components/icons';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { formatUiError } from '@/lib/labels';
import { cn, copyText } from '@/lib/utils';
import { cardSurfaceClass } from '@/theme/surface';
import { getSettingMeta, settingTargetClass } from './settings-registry';
import type { AgentSkillStatus } from '@shared/types';

const SKILLS_META = getSettingMeta('agent.skills');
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

  useEffect(() => {
    let cancelled = false;
    void window.envApi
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

  const install = async (targetId: string) => {
    setInstalling(targetId);
    try {
      const { path } = await window.envApi.agentInstallSkill(targetId);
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
      const updated = await window.envApi.agentRefreshSkills();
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
    <div className="flex flex-col gap-5">
      <div
        data-setting-id={SKILLS_META.id}
        tabIndex={-1}
        className={cn(cardSurfaceClass, settingTargetClass, 'flex flex-col gap-3')}
      >
        <div className="flex items-start justify-between gap-2">
          <div className="flex flex-col gap-0.5">
            <span className="text-sm font-medium">{SKILLS_META.title}</span>
            <span className="text-xs text-muted-foreground">{SKILLS_META.description}</span>
          </div>
          {hasOutdated && (
            <Button size="sm" variant="outline" disabled={refreshingAll} onClick={() => void refreshAll()}>
              {refreshingAll ? '同步中…' : '刷新过期目录'}
            </Button>
          )}
        </div>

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
              className="flex items-center justify-between gap-3 rounded-[var(--radius-md)] border border-border px-3 py-2"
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
                <p className="truncate font-mono text-[11px] text-muted-foreground">{skill.path}</p>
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

      <div
        data-setting-id={CLI_META.id}
        tabIndex={-1}
        className={cn(cardSurfaceClass, settingTargetClass, 'flex flex-col gap-2.5')}
      >
        <div className="flex flex-col gap-0.5">
          <span className="text-sm font-medium">{CLI_META.title}</span>
          <span className="text-xs text-muted-foreground">{CLI_META.description}</span>
        </div>
        <div className="flex flex-col gap-1.5">
          {QUICK_CLI_SNIPPETS.map((item) => (
            <div
              key={item.id}
              className="flex items-center justify-between gap-2 rounded-[var(--radius-md)] border border-border px-2.5 py-1.5 text-xs"
            >
              <span className="text-muted-foreground">{item.label}</span>
              <div className="flex items-center gap-2">
                <code className="font-mono text-foreground">{item.cmd}</code>
                <Button size="sm" variant="ghost" onClick={() => void copyCmd(item.cmd)}>
                  <Icon name="Copy" /> 复制
                </Button>
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
