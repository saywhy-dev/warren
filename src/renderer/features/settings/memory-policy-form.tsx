import { useState } from 'react';
import { toast } from 'sonner';
import { Icon } from '@/components/icons';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { ItemGroup, SettingsSection } from '@/components/ui/item-group';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { formatLimitMb } from '@/lib/format';
import {
  formatEnvOverrideEffective,
  formatEnvOverrideShort,
  formatSettingValue,
  formatUiError,
  HONEST_HIBERNATE_SUMMARY,
} from '@/lib/labels';
import { cn } from '@/lib/utils';
import { getSettingMeta, settingTargetClass } from './settings-registry';
import type { AppSettings, LruEvictAction, SettingsEnvOverride } from '@shared/types';

const PRESET_META = getSettingMeta('memory.policy-preset');
const SOFT_LIMIT_META = getSettingMeta('memory.soft-limit');
const MAX_RUNNING_META = getSettingMeta('memory.max-running');
const IDLE_HIBERNATE_META = getSettingMeta('memory.idle-hibernate');
const TAB_SLEEP_META = getSettingMeta('memory.tab-sleep');
const LRU_EVICT_META = getSettingMeta('memory.lru-evict');
const LAZY_RESTORE_META = getSettingMeta('memory.lazy-restore');
const THROTTLE_BG_META = getSettingMeta('memory.throttle-bg');

const SOFT_LIMIT_OPTIONS = ['3072', '4096', '6144', '8192', '12288', '0'];
const MAX_RUNNING_OPTIONS = ['4', '6', '8', '12', '16', '0'];
const IDLE_MINUTES_OPTIONS = ['0', '5', '10', '20', '30', '60'];
const TAB_SLEEP_OPTIONS = ['0', '10', '20', '30', '60'];

interface PolicyPreset {
  id: 'eco' | 'balanced' | 'performance';
  label: string;
  description: string;
  patch: Pick<
    AppSettings,
    | 'memorySoftLimitMb'
    | 'maxRunning'
    | 'idleHibernateMinutes'
    | 'tabSleepMinutes'
    | 'lazyRestoreTabs'
    | 'throttleBackgroundTabs'
    | 'lruEvictAction'
  >;
}

const BALANCED_PRESET: PolicyPreset = {
  id: 'balanced',
  label: '均衡（推荐）',
  description: '软顶 6 GB · 并发 8 环境 · 闲置 10m 休眠 · 标签 20m 休眠',
  patch: {
    memorySoftLimitMb: 6144,
    maxRunning: 8,
    idleHibernateMinutes: 10,
    tabSleepMinutes: 20,
    lazyRestoreTabs: true,
    throttleBackgroundTabs: true,
    lruEvictAction: 'hibernate',
  },
};

const POLICY_PRESETS: PolicyPreset[] = [
  {
    id: 'eco',
    label: '省内存',
    description: '软顶 3 GB · 并发 4 环境 · 闲置 5m 休眠 · 标签 10m 休眠',
    patch: {
      memorySoftLimitMb: 3072,
      maxRunning: 4,
      idleHibernateMinutes: 5,
      tabSleepMinutes: 10,
      lazyRestoreTabs: true,
      throttleBackgroundTabs: true,
      lruEvictAction: 'hibernate',
    },
  },
  BALANCED_PRESET,
  {
    id: 'performance',
    label: '高性能',
    description: '不设软顶 · 并发 16 环境 · 闲置 30m 休眠 · 保持标签常驻',
    patch: {
      memorySoftLimitMb: 0,
      maxRunning: 16,
      idleHibernateMinutes: 30,
      tabSleepMinutes: 0,
      lazyRestoreTabs: false,
      throttleBackgroundTabs: false,
      lruEvictAction: 'hibernate',
    },
  },
];

function matchesPreset(settings: AppSettings, preset: PolicyPreset): boolean {
  const p = preset.patch;
  return (
    (settings.memorySoftLimitMb ?? 6144) === p.memorySoftLimitMb &&
    (settings.maxRunning ?? 8) === p.maxRunning &&
    (settings.idleHibernateMinutes ?? 10) === p.idleHibernateMinutes &&
    (settings.tabSleepMinutes ?? 20) === p.tabSleepMinutes &&
    (settings.lazyRestoreTabs ?? true) === p.lazyRestoreTabs &&
    (settings.throttleBackgroundTabs ?? true) === p.throttleBackgroundTabs &&
    (settings.lruEvictAction ?? 'hibernate') === p.lruEvictAction
  );
}

function formatAdvancedSummary(
  settings: AppSettings,
  maxRunningOverride?: SettingsEnvOverride,
  idleHibernateOverride?: SettingsEnvOverride,
): string {
  const softLimitText = `软顶 ${formatLimitMb(settings.memorySoftLimitMb ?? 6144)}`;
  const maxRunning = settings.maxRunning ?? 8;
  const maxRunningText =
    maxRunningOverride && !maxRunningOverride.isInvalid
      ? `并发 ${formatEnvOverrideShort(maxRunningOverride)}`
      : maxRunning === 0
        ? '并发 不限制'
        : `并发 ${maxRunning}`;
  const idleMinutes = settings.idleHibernateMinutes ?? 10;
  const idleText =
    idleHibernateOverride && !idleHibernateOverride.isInvalid
      ? `闲置 ${formatEnvOverrideShort(idleHibernateOverride)}`
      : idleMinutes === 0
        ? '不自动休眠'
        : `闲置 ${idleMinutes}m`;
  return `${softLimitText} · ${maxRunningText} · ${idleText}`;
}

interface Props {
  settings: AppSettings;
  envOverrides?: SettingsEnvOverride[];
  /** 来自设置搜索直达高级项的受控展开信号（数值变更即展开）。 */
  expandAdvancedNonce?: number | null;
  onSave: (patch: Partial<AppSettings>, notice?: string) => Promise<void | boolean | { ok: boolean; error?: unknown }>;
}

/** 内存策略预设与可折叠高级阈值：默认展示三档推荐预设，高级参数一键展开微调。 */
export function MemoryPolicyForm({ settings, envOverrides = [], expandAdvancedNonce = null, onSave }: Props) {
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [handledExpandNonce, setHandledExpandNonce] = useState<number | null>(null);
  if (expandAdvancedNonce !== null && expandAdvancedNonce !== handledExpandNonce) {
    setHandledExpandNonce(expandAdvancedNonce);
    if (!advancedOpen) setAdvancedOpen(true);
  }

  const maxRunningOverride = envOverrides.find((ov) => ov.setting === 'maxRunning');
  const maxRunningLocked = Boolean(maxRunningOverride && !maxRunningOverride.isInvalid);
  const maxRunningInvalid = Boolean(maxRunningOverride?.isInvalid);

  const idleHibernateOverride = envOverrides.find((ov) => ov.setting === 'idleHibernateMinutes');
  const idleHibernateLocked = Boolean(idleHibernateOverride && !idleHibernateOverride.isInvalid);
  const idleHibernateInvalid = Boolean(idleHibernateOverride?.isInvalid);

  const activePreset = POLICY_PRESETS.find((preset) => matchesPreset(settings, preset));
  const isDefaultBalanced = matchesPreset(settings, BALANCED_PRESET);

  const saveSafe = async (
    patch: Partial<AppSettings>,
    notice?: string,
  ): Promise<{ ok: true } | { ok: false; error?: unknown }> => {
    const cleanPatch: Partial<AppSettings> = { ...patch };
    if (maxRunningLocked) delete cleanPatch.maxRunning;
    if (idleHibernateLocked) delete cleanPatch.idleHibernateMinutes;
    if (Object.keys(cleanPatch).length === 0) return { ok: true };
    try {
      const result = await onSave(cleanPatch, notice);
      if (result === false) return { ok: false };
      if (typeof result === 'object' && result !== null && result.ok === false) {
        return { ok: false, error: result.error };
      }
      return { ok: true };
    } catch (error) {
      toast.error('保存内存策略失败', {
        description: formatUiError(error),
      });
      return { ok: false, error };
    }
  };

  return (
    <div data-setting-id={PRESET_META.id} tabIndex={-1} className={settingTargetClass}>
      <SettingsSection
        title={PRESET_META.title}
        description={`${PRESET_META.description} 休眠会${HONEST_HIBERNATE_SUMMARY}`}
        actions={
          <Button
            size="xs"
            variant="ghost"
            data-slot="memory-reset-default"
            disabled={isDefaultBalanced}
            onClick={() => saveSafe(BALANCED_PRESET.patch, '已恢复默认「均衡」内存策略')}
          >
            恢复默认策略
          </Button>
        }
      >
        <ItemGroup>
          <div className="flex flex-col gap-4 p-4">
            <RadioGroup
              aria-label="自动内存治理策略"
              value={activePreset?.id ?? ''}
              onValueChange={(value) => {
                const preset = POLICY_PRESETS.find((item) => item.id === value);
                if (preset) void saveSafe(preset.patch, `已切换到「${preset.label}」策略`);
              }}
              className="grid grid-cols-1 gap-2 sm:grid-cols-3"
            >
              {POLICY_PRESETS.map((preset) => {
                const active = activePreset?.id === preset.id;
                return (
                  <label
                    key={preset.id}
                    data-slot="memory-preset"
                    data-preset={preset.id}
                    data-active={active ? 'true' : 'false'}
                    className={cn(
                      'group/choice flex cursor-pointer flex-col gap-1.5 rounded-[var(--radius-md)] border border-transparent bg-canvas px-3 py-2.5 text-left transition-none outline-none active:scale-[0.99]',
                      'hover:bg-surface-hover',
                      active && '[box-shadow:inset_0_0_0_1px_var(--border-focus)]',
                    )}
                  >
                    <div className="flex w-full items-center justify-between gap-2">
                      <span className="text-xs font-medium text-foreground">{preset.label}</span>
                      <RadioGroupItem
                        value={preset.id}
                        aria-label={preset.label}
                        className="size-4 data-checked:border-accent-seed data-checked:bg-accent-seed data-checked:text-on-accent"
                      />
                    </div>
                    <span className="text-[11px] leading-snug text-muted-foreground">{preset.description}</span>
                  </label>
                );
              })}
            </RadioGroup>

            <div className="border-t border-border pt-2.5">
              <button
                type="button"
                data-slot="memory-advanced-toggle"
                aria-expanded={advancedOpen}
                onClick={() => setAdvancedOpen((prev) => !prev)}
                className="flex w-full items-center justify-between rounded-[var(--control-radius)] px-1 py-1 text-left text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
              >
                <span className="flex items-center gap-1.5">
                  <Icon name={advancedOpen ? 'ChevronDown' : 'ChevronRight'} className="size-3.5" />
                  高级阈值与开关
                </span>
                <span className="font-mono text-[11px] tabular-nums text-subtle-foreground">
                  {formatAdvancedSummary(settings, maxRunningOverride, idleHibernateOverride)}
                </span>
              </button>

              {advancedOpen && (
                <div className="mt-3 flex flex-col gap-4">
                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                    <div
                      data-setting-id={SOFT_LIMIT_META.id}
                      tabIndex={-1}
                      className={cn(settingTargetClass, 'flex flex-col gap-1.5')}
                    >
                      <span className="text-xs font-medium">{SOFT_LIMIT_META.title}</span>
                      <Select
                        value={String(settings.memorySoftLimitMb ?? 6144)}
                        onValueChange={(value) => saveSafe({ memorySoftLimitMb: Number(value) })}
                      >
                        <SelectTrigger data-slot="memory-soft-limit">
                          <SelectValue>{(value) => formatLimitMb(Number(value))}</SelectValue>
                        </SelectTrigger>
                        <SelectContent>
                          {SOFT_LIMIT_OPTIONS.map((opt) => (
                            <SelectItem key={opt} value={opt}>
                              {formatLimitMb(Number(opt))}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                      <span className="text-[11px] text-muted-foreground">{SOFT_LIMIT_META.description}</span>
                    </div>

                    <div
                      data-setting-id={MAX_RUNNING_META.id}
                      tabIndex={-1}
                      className={cn(settingTargetClass, 'flex flex-col gap-1.5')}
                    >
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-xs font-medium">{MAX_RUNNING_META.title}</span>
                        {maxRunningLocked && maxRunningOverride && (
                          <Badge variant="warning" className="font-mono text-[10px]">
                            由 {maxRunningOverride.envVar} 接管（只读）
                          </Badge>
                        )}
                        {maxRunningInvalid && (
                          <Badge variant="warning" className="text-[10px]">
                            环境变量非法（已忽略）
                          </Badge>
                        )}
                      </div>
                      <Select
                        disabled={maxRunningLocked}
                        value={String(
                          maxRunningLocked && maxRunningOverride
                            ? maxRunningOverride.effectiveValue
                            : (settings.maxRunning ?? 8),
                        )}
                        onValueChange={(value) => saveSafe({ maxRunning: Number(value) })}
                      >
                        <SelectTrigger data-slot="memory-max-running">
                          <SelectValue>
                            {(value) => (String(value) === '0' ? '不限制' : `最多 ${String(value)} 个环境`)}
                          </SelectValue>
                        </SelectTrigger>
                        <SelectContent>
                          {MAX_RUNNING_OPTIONS.map((opt) => (
                            <SelectItem key={opt} value={opt}>
                              {opt === '0' ? '不限制' : `${opt} 个环境`}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                      {maxRunningLocked && maxRunningOverride ? (
                        <span data-slot="env-override-lock-maxRunning" className="text-[11px] text-muted-foreground">
                          已由启动环境变量 {maxRunningOverride.envVar}={maxRunningOverride.rawValue}{' '}
                          锁定；已保存的用户值 {formatSettingValue('maxRunning', settings.maxRunning)}{' '}
                          将在移除该环境变量重启后生效。
                        </span>
                      ) : (
                        <span className="text-[11px] text-muted-foreground">{MAX_RUNNING_META.description}</span>
                      )}
                      {maxRunningInvalid && maxRunningOverride && (
                        <output
                          data-slot="env-override-invalid-maxRunning"
                          className="flex items-start gap-1.5 rounded-[var(--radius-sm)] border border-warning/40 bg-warning-soft px-2 py-1.5 text-[11px] text-warning-text"
                        >
                          <Icon name="AlertTriangle" className="mt-0.5 size-3.5 shrink-0" />
                          <span>
                            非法环境变量 {maxRunningOverride.envVar}={maxRunningOverride.rawValue || '""'} 已被忽略
                            {maxRunningOverride.invalidReason ? `（${maxRunningOverride.invalidReason}）` : ''}
                            ；当前仍按用户设置值生效。
                          </span>
                        </output>
                      )}
                    </div>

                    <div
                      data-setting-id={IDLE_HIBERNATE_META.id}
                      tabIndex={-1}
                      className={cn(settingTargetClass, 'flex flex-col gap-1.5')}
                    >
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-xs font-medium">{IDLE_HIBERNATE_META.title}</span>
                        {idleHibernateLocked && idleHibernateOverride && (
                          <Badge variant="warning" className="font-mono text-[10px]">
                            由 {idleHibernateOverride.envVar} 接管（只读）
                          </Badge>
                        )}
                        {idleHibernateInvalid && (
                          <Badge variant="warning" className="text-[10px]">
                            环境变量非法（已忽略）
                          </Badge>
                        )}
                      </div>
                      <Select
                        disabled={idleHibernateLocked}
                        value={
                          idleHibernateLocked && idleHibernateOverride
                            ? idleHibernateOverride.effectiveMs !== undefined &&
                              idleHibernateOverride.effectiveMs > 0 &&
                              idleHibernateOverride.effectiveMs % 60_000 !== 0
                              ? `ms:${idleHibernateOverride.effectiveMs}`
                              : String(idleHibernateOverride.effectiveValue)
                            : String(settings.idleHibernateMinutes ?? 10)
                        }
                        onValueChange={(value) => saveSafe({ idleHibernateMinutes: Number(value) })}
                      >
                        <SelectTrigger data-slot="memory-idle-hibernate">
                          <SelectValue>
                            {(value) => {
                              if (idleHibernateLocked && idleHibernateOverride) {
                                return formatEnvOverrideEffective(idleHibernateOverride);
                              }
                              return String(value) === '0' ? '关闭自动休眠' : `${String(value)} 分钟`;
                            }}
                          </SelectValue>
                        </SelectTrigger>
                        <SelectContent>
                          {IDLE_MINUTES_OPTIONS.map((opt) => (
                            <SelectItem key={opt} value={opt}>
                              {opt === '0' ? '关闭自动休眠' : `${opt} 分钟`}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                      {idleHibernateLocked && idleHibernateOverride ? (
                        <span
                          data-slot="env-override-lock-idleHibernateMinutes"
                          className="text-[11px] text-muted-foreground"
                        >
                          已由启动环境变量 {idleHibernateOverride.envVar}={idleHibernateOverride.rawValue}{' '}
                          锁定（当前生效：
                          {formatEnvOverrideEffective(idleHibernateOverride)}）；已保存的用户值{' '}
                          {formatSettingValue('idleHibernateMinutes', settings.idleHibernateMinutes)}{' '}
                          将在移除该环境变量重启后生效。
                        </span>
                      ) : (
                        <span className="text-[11px] text-muted-foreground">
                          休眠会释放浏览器内存，{HONEST_HIBERNATE_SUMMARY}
                        </span>
                      )}
                      {idleHibernateInvalid && idleHibernateOverride && (
                        <output
                          data-slot="env-override-invalid-idleHibernateMinutes"
                          className="flex items-start gap-1.5 rounded-[var(--radius-sm)] border border-warning/40 bg-warning-soft px-2 py-1.5 text-[11px] text-warning-text"
                        >
                          <Icon name="AlertTriangle" className="mt-0.5 size-3.5 shrink-0" />
                          <span>
                            非法环境变量 {idleHibernateOverride.envVar}={idleHibernateOverride.rawValue || '""'}{' '}
                            已被忽略
                            {idleHibernateOverride.invalidReason ? `（${idleHibernateOverride.invalidReason}）` : ''}
                            ；当前仍按用户设置值生效。
                          </span>
                        </output>
                      )}
                    </div>

                    <div
                      data-setting-id={TAB_SLEEP_META.id}
                      tabIndex={-1}
                      className={cn(settingTargetClass, 'flex flex-col gap-1.5')}
                    >
                      <span className="text-xs font-medium">{TAB_SLEEP_META.title}</span>
                      <Select
                        value={String(settings.tabSleepMinutes ?? 20)}
                        onValueChange={(value) => saveSafe({ tabSleepMinutes: Number(value) })}
                      >
                        <SelectTrigger>
                          <SelectValue>
                            {(value) => (String(value) === '0' ? '关闭标签休眠' : `${String(value)} 分钟`)}
                          </SelectValue>
                        </SelectTrigger>
                        <SelectContent>
                          {TAB_SLEEP_OPTIONS.map((opt) => (
                            <SelectItem key={opt} value={opt}>
                              {opt === '0' ? '关闭标签休眠' : `${opt} 分钟`}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                      <span className="text-[11px] text-muted-foreground">{TAB_SLEEP_META.description}</span>
                    </div>

                    <div
                      data-setting-id={LRU_EVICT_META.id}
                      tabIndex={-1}
                      className={cn(settingTargetClass, 'flex flex-col gap-1.5 sm:col-span-2')}
                    >
                      <span className="text-xs font-medium">{LRU_EVICT_META.title}</span>
                      <Select
                        value={settings.lruEvictAction ?? 'hibernate'}
                        onValueChange={(value) => saveSafe({ lruEvictAction: value as LruEvictAction })}
                      >
                        <SelectTrigger>
                          <SelectValue>
                            {(value) =>
                              value === 'stop'
                                ? '直接停止环境'
                                : '优先休眠（推荐：保留登录状态与标签网址，唤醒时页面会重新加载）'
                            }
                          </SelectValue>
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="hibernate">
                            优先休眠（推荐：保留登录状态与标签网址，唤醒时页面会重新加载）
                          </SelectItem>
                          <SelectItem value="stop">直接停止环境</SelectItem>
                        </SelectContent>
                      </Select>
                      <span className="text-[11px] text-muted-foreground">{LRU_EVICT_META.description}</span>
                    </div>
                  </div>

                  <div className="flex flex-col gap-3 border-t border-border pt-3">
                    <div
                      data-setting-id={LAZY_RESTORE_META.id}
                      tabIndex={-1}
                      className={cn(settingTargetClass, 'flex items-center justify-between gap-4')}
                    >
                      <div className="flex flex-col gap-0.5">
                        <span className="text-xs font-medium">{LAZY_RESTORE_META.title}</span>
                        <span className="text-[11px] text-muted-foreground">{LAZY_RESTORE_META.description}</span>
                      </div>
                      <Switch
                        aria-label={LAZY_RESTORE_META.title}
                        checked={settings.lazyRestoreTabs ?? true}
                        onCheckedChange={(checked) => saveSafe({ lazyRestoreTabs: checked })}
                      />
                    </div>

                    <div
                      data-setting-id={THROTTLE_BG_META.id}
                      tabIndex={-1}
                      className={cn(settingTargetClass, 'flex items-center justify-between gap-4')}
                    >
                      <div className="flex flex-col gap-0.5">
                        <span className="text-xs font-medium">{THROTTLE_BG_META.title}</span>
                        <span className="text-[11px] text-muted-foreground">{THROTTLE_BG_META.description}</span>
                      </div>
                      <Switch
                        aria-label={THROTTLE_BG_META.title}
                        checked={settings.throttleBackgroundTabs ?? true}
                        onCheckedChange={(checked) => saveSafe({ throttleBackgroundTabs: checked })}
                      />
                    </div>
                  </div>
                </div>
              )}
            </div>
          </div>
        </ItemGroup>
      </SettingsSection>
    </div>
  );
}
