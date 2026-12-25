import { hostEnvApi } from '@/lib/host-bridge';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/icons';
import { Input } from '@/components/ui/input';
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  SettingsSection,
} from '@/components/ui/item-group';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { formatEnvOverrideEffective, formatSettingValue, formatUiError } from '@/lib/labels';
import { cn } from '@/lib/utils';
import { pluginActions, usePluginState } from '@/state/plugin-store';
import { getSettingMeta, settingTargetClass } from './settings-registry';
import type {
  AppSettings,
  ApprovalMode,
  ControlPolicy,
  Environment,
  PluginPolicy,
  SettingsEnvOverride,
} from '@shared/types';

const CONTROL_POLICY_META = getSettingMeta('agent.control-policy');
const PLUGIN_POLICY_META = getSettingMeta('agent.plugin-policy');
const LEASE_TTL_META = getSettingMeta('agent.lease-ttl');
const CONTROL_PILL_META = getSettingMeta('agent.control-pill');
const ENV_OVERRIDES_META = getSettingMeta('agent.env-approval-overrides');

const CONTROL_LABELS: Record<ControlPolicy, string> = {
  ask: '保护人工接管，交还前拒绝 AI 抢回（默认）',
  'agent-created': 'AI 建的环境允许自动恢复控制',
  auto: '允许 AI 随时自动恢复控制',
};

const PLUGIN_LABELS: Record<PluginPolicy, string> = {
  ask: '装插件时逐项批准（默认）',
  auto: '需要确认的能力自动批准',
};

const ENV_LABELS: Record<ApprovalMode, string> = {
  inherit: '跟随全局',
  ask: '保护人工接管',
  auto: '允许 AI 自动恢复',
};

const LEASE_TTL_LABELS: Record<string, string> = {
  '30000': '30 秒（短脚本）',
  '60000': '60 秒（默认）',
  '180000': '3 分钟',
  '300000': '5 分钟',
  '600000': '10 分钟（上限）',
};

const DEFAULT_APPROVAL_POLICY: Pick<AppSettings, 'controlPolicy' | 'pluginPolicy' | 'leaseTtlMs' | 'showControlPill'> =
  {
    controlPolicy: 'ask',
    pluginPolicy: 'ask',
    leaseTtlMs: 60_000,
    showControlPill: true,
  };

const label = <T extends string>(map: Record<T, string>, value: string): string => map[value as T] ?? value;

/**
 * 控制权、租约时长与插件审批策略。**只有界面 IPC 可写**，RPC 侧只读。
 */
export function ApprovalPanel({ environments }: { environments: Environment[] }) {
  const { settings } = usePluginState();
  const [envOverrides, setEnvOverrides] = useState<SettingsEnvOverride[]>([]);
  const [envFilter, setEnvFilter] = useState('');

  useEffect(() => {
    const readEnvOverrides = hostEnvApi.settingsEnvOverrides;
    if (typeof readEnvOverrides !== 'function') return;
    let cancelled = false;
    void readEnvOverrides()
      .then((list) => {
        if (!cancelled && Array.isArray(list)) setEnvOverrides(list);
      })
      .catch((error) => {
        console.warn('[approval-panel] 读取环境变量接管项失败:', formatUiError(error));
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const leaseOverride = envOverrides.find((ov) => ov.setting === 'leaseTtlMs');
  const leaseLocked = Boolean(leaseOverride && !leaseOverride.isInvalid);
  const leaseInvalid = Boolean(leaseOverride?.isInvalid);

  const isDefaultPolicy =
    settings.controlPolicy === DEFAULT_APPROVAL_POLICY.controlPolicy &&
    settings.pluginPolicy === DEFAULT_APPROVAL_POLICY.pluginPolicy &&
    (settings.showControlPill ?? true) === DEFAULT_APPROVAL_POLICY.showControlPill &&
    (leaseLocked || (settings.leaseTtlMs ?? 60_000) === DEFAULT_APPROVAL_POLICY.leaseTtlMs);

  const save = async (patch: Partial<AppSettings>, notice = '审批与控制策略已更新') => {
    const cleanPatch: Partial<AppSettings> = { ...patch };
    if (leaseLocked) delete cleanPatch.leaseTtlMs;
    if (Object.keys(cleanPatch).length === 0) return;

    try {
      await pluginActions.setSettings(cleanPatch);
      toast.success(notice);
    } catch (error) {
      toast.error('保存策略失败', {
        description: formatUiError(error),
      });
    }
  };

  const resetDefaults = async () => {
    await save(DEFAULT_APPROVAL_POLICY, '已恢复默认审批与控制策略');
  };

  const saveEnv = async (id: string, mode: ApprovalMode) => {
    try {
      await hostEnvApi.update(id, { approval: mode === 'inherit' ? null : mode });
      toast.success('环境审批覆盖已更新');
    } catch (error) {
      toast.error('保存环境审批覆盖失败', {
        description: formatUiError(error),
      });
    }
  };

  const effectiveLeaseTtl = String(
    leaseLocked && leaseOverride ? leaseOverride.effectiveValue : (settings.leaseTtlMs ?? 60_000),
  );

  const normalizedEnvFilter = envFilter.trim().toLowerCase();
  const filteredEnvironments = normalizedEnvFilter
    ? environments.filter(
        (env) =>
          env.name.toLowerCase().includes(normalizedEnvFilter) || env.id.toLowerCase().includes(normalizedEnvFilter),
      )
    : environments;

  return (
    <div className="flex flex-col gap-6">
      <SettingsSection
        title="AI 接管与插件确认规则"
        description="仅可在界面修改，CLI 与外部 Agent 只能只读查看。"
        actions={
          <Button
            size="xs"
            variant="ghost"
            data-slot="approval-reset-default"
            disabled={isDefaultPolicy}
            onClick={() => void resetDefaults()}
          >
            恢复默认策略
          </Button>
        }
      >
        <ItemGroup>
          <div className="flex flex-col gap-4 p-4">
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div
                data-setting-id={CONTROL_POLICY_META.id}
                tabIndex={-1}
                className={cn(settingTargetClass, 'flex flex-col gap-1.5')}
              >
                <span className="text-xs font-medium">{CONTROL_POLICY_META.title}</span>
                <Select
                  value={settings.controlPolicy}
                  onValueChange={(value) => void save({ controlPolicy: value as ControlPolicy })}
                >
                  <SelectTrigger data-slot="approval-control">
                    <SelectValue>{(value) => label(CONTROL_LABELS, String(value))}</SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    {(Object.keys(CONTROL_LABELS) as ControlPolicy[]).map((key) => (
                      <SelectItem key={key} value={key}>
                        {CONTROL_LABELS[key]}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <span className="text-[11px] text-muted-foreground">{CONTROL_POLICY_META.description}</span>
              </div>

              <div
                data-setting-id={PLUGIN_POLICY_META.id}
                tabIndex={-1}
                className={cn(settingTargetClass, 'flex flex-col gap-1.5')}
              >
                <span className="text-xs font-medium">{PLUGIN_POLICY_META.title}</span>
                <Select
                  value={settings.pluginPolicy}
                  onValueChange={(value) => void save({ pluginPolicy: value as PluginPolicy })}
                >
                  <SelectTrigger data-slot="approval-plugin">
                    <SelectValue>{(value) => label(PLUGIN_LABELS, String(value))}</SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    {(Object.keys(PLUGIN_LABELS) as PluginPolicy[]).map((key) => (
                      <SelectItem key={key} value={key}>
                        {PLUGIN_LABELS[key]}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <span className="text-[11px] text-muted-foreground">{PLUGIN_POLICY_META.description}</span>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-4 border-t border-border pt-3 sm:grid-cols-2">
              <div
                data-setting-id={LEASE_TTL_META.id}
                tabIndex={-1}
                className={cn(settingTargetClass, 'flex flex-col gap-1.5')}
              >
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-xs font-medium">{LEASE_TTL_META.title}</span>
                  {leaseLocked && leaseOverride && (
                    <Badge variant="warning" className="font-mono text-[10px]">
                      由 {leaseOverride.envVar} 接管（只读）
                    </Badge>
                  )}
                  {leaseInvalid && (
                    <Badge variant="warning" className="text-[10px]">
                      环境变量非法（已忽略）
                    </Badge>
                  )}
                </div>
                <Select
                  disabled={leaseLocked}
                  value={effectiveLeaseTtl}
                  onValueChange={(value) => void save({ leaseTtlMs: Number(value) })}
                >
                  <SelectTrigger data-slot="approval-lease-ttl">
                    <SelectValue>
                      {(value) => {
                        if (leaseLocked && leaseOverride) return formatEnvOverrideEffective(leaseOverride);
                        return LEASE_TTL_LABELS[String(value)] ?? `${Math.round(Number(value) / 1000)} 秒`;
                      }}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    {Object.keys(LEASE_TTL_LABELS).map((key) => (
                      <SelectItem key={key} value={key}>
                        {LEASE_TTL_LABELS[key]}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {leaseLocked && leaseOverride ? (
                  <span className="text-[11px] text-muted-foreground">
                    已由启动环境变量 {leaseOverride.envVar}={leaseOverride.rawValue} 锁定；已保存的用户值{' '}
                    {formatSettingValue('leaseTtlMs', settings.leaseTtlMs)} 将在移除该环境变量重启后生效。
                  </span>
                ) : (
                  <span className="text-[11px] text-muted-foreground">{LEASE_TTL_META.description}</span>
                )}
                <details className="text-[11px] text-muted-foreground">
                  <summary className="cursor-pointer select-none hover:text-foreground">
                    技术说明（CLI --lease / 租约）
                  </summary>
                  <p className="mt-1 leading-relaxed">
                    命令行单次调用可通过 <code className="font-mono">--lease</code> 参数指定时长；若设置了启动环境变量{' '}
                    <code className="font-mono">WARREN_LEASE_TTL_MS</code>，则优先生效。
                  </p>
                </details>
                {leaseInvalid && leaseOverride && (
                  <output
                    data-slot="env-override-invalid-leaseTtlMs"
                    className="flex items-start gap-1.5 rounded-[var(--radius-sm)] border border-warning/40 bg-warning-soft px-2 py-1.5 text-[11px] text-warning-text"
                  >
                    <Icon name="AlertTriangle" className="mt-0.5 size-3.5 shrink-0" />
                    <span>
                      非法环境变量 {leaseOverride.envVar}={leaseOverride.rawValue || '""'} 已被忽略
                      {leaseOverride.invalidReason ? `（${leaseOverride.invalidReason}）` : ''}
                      ；当前仍按用户设置值生效。
                    </span>
                  </output>
                )}
              </div>

              <div
                data-setting-id={CONTROL_PILL_META.id}
                tabIndex={-1}
                className={cn(settingTargetClass, 'flex items-center justify-between gap-3 pt-1')}
              >
                <div className="flex flex-col gap-0.5">
                  <span className="text-xs font-medium">{CONTROL_PILL_META.title}</span>
                  <span className="text-[11px] text-muted-foreground">{CONTROL_PILL_META.description}</span>
                </div>
                <Switch
                  aria-label={CONTROL_PILL_META.title}
                  checked={settings.showControlPill ?? true}
                  onCheckedChange={(checked) => void save({ showControlPill: checked })}
                />
              </div>
            </div>
          </div>
        </ItemGroup>
      </SettingsSection>

      <div data-setting-id={ENV_OVERRIDES_META.id} tabIndex={-1} className={settingTargetClass}>
        <SettingsSection
          title={
            <span className="tabular-nums">
              {ENV_OVERRIDES_META.title}（{environments.length}）
            </span>
          }
          description={ENV_OVERRIDES_META.description}
        >
          <ItemGroup>
            {environments.length === 0 ? (
              <Item size="compact">
                <ItemContent>
                  <ItemDescription>当前还没有可配置的环境。</ItemDescription>
                </ItemContent>
              </Item>
            ) : (
              <>
                <div className="px-4 py-2.5">
                  <Input
                    size="sm"
                    value={envFilter}
                    onChange={(event) => setEnvFilter(event.target.value)}
                    placeholder="按环境名或 ID 筛选…"
                    aria-label="筛选环境审批覆盖"
                  />
                </div>
                {filteredEnvironments.length === 0 ? (
                  <Item size="compact">
                    <ItemContent>
                      <ItemDescription>没有匹配的环境。</ItemDescription>
                    </ItemContent>
                    <ItemActions>
                      <Button size="xs" variant="ghost" onClick={() => setEnvFilter('')}>
                        清空筛选
                      </Button>
                    </ItemActions>
                  </Item>
                ) : (
                  <div className="flex max-h-72 flex-col divide-y divide-border overflow-y-auto">
                    {filteredEnvironments.map((env) => (
                      <div key={env.id} className="flex min-w-0 items-center justify-between gap-3 px-4 py-2">
                        <span className="min-w-0 flex-1 truncate text-xs" title={`${env.name} (${env.id})`}>
                          {env.name}{' '}
                          <span className="text-muted-foreground">
                            · {env.createdBy === 'agent' ? 'AI 创建' : '人工创建'}
                          </span>
                        </span>
                        <div className="w-36 shrink-0">
                          <Select
                            value={env.approval ?? 'inherit'}
                            onValueChange={(value) => void saveEnv(env.id, value as ApprovalMode)}
                          >
                            <SelectTrigger size="sm">
                              <SelectValue>{(value) => label(ENV_LABELS, String(value))}</SelectValue>
                            </SelectTrigger>
                            <SelectContent>
                              {(Object.keys(ENV_LABELS) as ApprovalMode[]).map((key) => (
                                <SelectItem key={key} value={key}>
                                  {ENV_LABELS[key]}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </>
            )}
          </ItemGroup>
        </SettingsSection>
      </div>
    </div>
  );
}
