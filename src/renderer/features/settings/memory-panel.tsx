import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { Icon } from '@/components/icons';
import { formatMemoryKb } from '@/lib/format';
import { formatUiError } from '@/lib/labels';
import { pluginActions, usePluginState } from '@/state/plugin-store';
import type { AppSettings, MemoryEnvAttribution, MemorySnapshot, SettingsEnvOverride } from '@shared/types';
import { MemoryAttributionTabs } from './memory-attribution-tabs';
import { MemoryOverviewCard } from './memory-overview-card';
import { MemoryPolicyForm } from './memory-policy-form';
import { hostEnvApi } from '@/lib/host-bridge';

export { formatMemoryKb };

const POLL_INTERVAL_MS = 3000;

interface MemoryPanelProps {
  /** 是否处于当前可见设置分节；false 时暂停 3s 定时轮询，切回 true 时按需刷新。 */
  active?: boolean;
  /** 来自设置搜索直达高级项的受控展开信号。 */
  expandAdvancedNonce?: number | null;
}

export function MemoryPanel({ active = true, expandAdvancedNonce = null }: MemoryPanelProps = {}) {
  const { settings } = usePluginState();
  const [snapshot, setSnapshot] = useState<MemorySnapshot | null>(null);
  const [envOverrides, setEnvOverrides] = useState<SettingsEnvOverride[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const snapshotSeqRef = useRef(0);

  const pullSnapshot = useCallback(async (silent = false) => {
    const seq = ++snapshotSeqRef.current;
    try {
      const next = await hostEnvApi.memorySnapshot();
      if (seq === snapshotSeqRef.current) {
        setSnapshot(next);
      }
    } catch (error) {
      if (!silent) {
        toast.error('采集内存快照失败', {
          description: formatUiError(error),
        });
      } else {
        console.warn('[memory-panel] 后台采集内存快照失败:', formatUiError(error));
      }
    } finally {
      if (seq === snapshotSeqRef.current) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    if (!active) return;
    let mounted = true;
    const load = () => {
      if (document.hidden) return;
      const seq = ++snapshotSeqRef.current;
      void hostEnvApi
        .memorySnapshot()
        .then((next) => {
          if (!mounted || seq !== snapshotSeqRef.current) return;
          setSnapshot(next);
          setLoading(false);
        })
        .catch((error) => {
          console.warn('[memory-panel] 采集内存快照失败:', formatUiError(error));
          if (mounted && seq === snapshotSeqRef.current) setLoading(false);
        });
    };
    load();

    const readEnvOverrides = hostEnvApi.settingsEnvOverrides;
    if (typeof readEnvOverrides === 'function') {
      void readEnvOverrides()
        .then((list) => {
          if (mounted && Array.isArray(list)) setEnvOverrides(list);
        })
        .catch((error) => {
          console.warn('[memory-panel] 读取环境变量接管项失败:', formatUiError(error));
        });
    }

    const timer = window.setInterval(load, POLL_INTERVAL_MS);
    const onVisibility = () => {
      if (!document.hidden) load();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      mounted = false;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [active]);

  const overriddenKeys = useMemo(
    () => new Set(envOverrides.filter((ov) => !ov.isInvalid).map((ov) => ov.setting)),
    [envOverrides],
  );

  const saveSettings = async (
    patch: Partial<AppSettings>,
    notice?: string,
  ): Promise<{ ok: true } | { ok: false; error?: unknown }> => {
    const filteredPatch: Partial<AppSettings> = { ...patch };
    if (overriddenKeys.has('maxRunning')) delete filteredPatch.maxRunning;
    if (overriddenKeys.has('idleHibernateMinutes')) delete filteredPatch.idleHibernateMinutes;
    if (overriddenKeys.has('leaseTtlMs')) delete filteredPatch.leaseTtlMs;
    if (Object.keys(filteredPatch).length === 0) return { ok: true };

    try {
      await pluginActions.setSettings(filteredPatch);
      if (notice) toast.success(notice);
      void pullSnapshot(true);
      return { ok: true };
    } catch (error) {
      toast.error('保存内存策略失败', {
        description: formatUiError(error),
      });
      return { ok: false, error };
    }
  };

  const runPanelAction = async (key: string, fn: () => Promise<void>) => {
    setBusyAction(key);
    try {
      await fn();
      await pullSnapshot(true);
    } catch (error) {
      toast.error('执行内存操作失败', {
        description: formatUiError(error),
      });
    } finally {
      setBusyAction(null);
    }
  };

  const togglePinEnv = async (env: MemoryEnvAttribution) => {
    const ok = await pluginActions.setEnvPinned(env.id, !env.pinned, env.name);
    if (ok) {
      await pullSnapshot(false);
    }
  };

  return (
    <div data-slot="memory-panel" className="flex flex-col gap-5">
      <MemoryOverviewCard
        snapshot={snapshot}
        loading={loading}
        busyAction={busyAction}
        onRefresh={() => void pullSnapshot(false)}
        onRunAction={runPanelAction}
      />

      <MemoryAttributionTabs
        snapshot={snapshot}
        busyAction={busyAction}
        onTogglePin={togglePinEnv}
        onRunAction={runPanelAction}
      />

      <MemoryPolicyForm
        settings={settings}
        envOverrides={envOverrides}
        expandAdvancedNonce={expandAdvancedNonce}
        onSave={saveSettings}
      />

      <p className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
        <Icon name="Info" className="size-3.5 shrink-0" />
        统计口径：基于操作系统工作集（Working Set）并按 PID 严格去重；Agent 自动化后台操作会自动豁免降频与回收。
      </p>
    </div>
  );
}
