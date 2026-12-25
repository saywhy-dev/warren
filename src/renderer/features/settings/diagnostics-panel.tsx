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
import type { SystemDiagnosticCheck, SystemDiagnosticsReport } from '@shared/types';
import { hostEnvApi } from '@/lib/host-bridge';

const DOCTOR_META = getSettingMeta('diagnostics.doctor');
const RUNTIME_META = getSettingMeta('diagnostics.runtime-info');

function checkBadge(status: SystemDiagnosticCheck['status']) {
  if (status === 'ok') {
    return <Badge variant="success">正常</Badge>;
  }
  if (status === 'warn') {
    return <Badge variant="warning">提示</Badge>;
  }
  return <Badge variant="destructive">异常</Badge>;
}

interface DiagnosticsPanelProps {
  /** 是否处于当前可见设置分节；false 时不主动执行自检，切回 true 时按需刷新。 */
  active?: boolean;
}

/** 设置里的「诊断与关于」页：全局自检、导出脱敏报告与运行时版本信息。 */
export function DiagnosticsPanel({ active = true }: DiagnosticsPanelProps = {}) {
  const [report, setReport] = useState<SystemDiagnosticsReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [clearingHistory, setClearingHistory] = useState(false);

  const runCheck = async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const next = await hostEnvApi.systemDoctor();
      setReport(next);
    } catch (error) {
      const msg = formatUiError(error, '系统自检未能完成，请稍后重试');
      setLoadError(msg);
      toast.error('运行系统自检失败', {
        description: msg,
      });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    void hostEnvApi
      .systemDoctor()
      .then((next) => {
        if (!cancelled) {
          setReport(next);
          setLoadError(null);
        }
      })
      .catch((error) => {
        const msg = formatUiError(error, '系统自检未能完成，请稍后重试');
        console.warn('[diagnostics-panel] 自动系统自检失败:', msg);
        if (!cancelled) setLoadError(msg);
      });
    return () => {
      cancelled = true;
    };
  }, [active]);

  const copyReport = async () => {
    if (!report) return;
    const copied = await copyText(JSON.stringify(report, null, 2));
    if (copied) toast.success('已复制脱敏诊断报告 JSON');
    else toast.error('复制失败，请检查剪贴板权限');
  };

  const openDataDir = async () => {
    try {
      await hostEnvApi.openDataDir();
    } catch (error) {
      toast.error('打开数据目录失败', { description: formatUiError(error) });
    }
  };

  const clearHistory = async () => {
    const confirmed = await hostEnvApi.openOverlay<boolean>({
      kind: 'confirm',
      title: '清理全部地址输入历史？',
      description: '将清空跨环境的地址栏输入联想记录，此操作不可撤销。',
      confirmLabel: '清理',
      destructive: true,
    });
    if (!confirmed) return;

    setClearingHistory(true);
    try {
      const { cleared } = await hostEnvApi.clearUrlHistory();
      toast.success(`已清理 ${cleared} 条地址历史`);
    } catch (error) {
      toast.error('清理地址历史失败', { description: formatUiError(error) });
    } finally {
      setClearingHistory(false);
    }
  };

  return (
    <div className="flex flex-col gap-5">
      <div
        data-setting-id={DOCTOR_META.id}
        tabIndex={-1}
        className={cn(cardSurfaceClass, settingTargetClass, 'flex flex-col gap-3')}
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex flex-col gap-0.5">
            <span className="text-sm font-medium">{DOCTOR_META.title}</span>
            <span className="text-xs text-muted-foreground">{DOCTOR_META.description}</span>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button size="sm" variant="ghost" disabled={!report} onClick={() => void copyReport()}>
              <Icon name="Copy" /> 复制脱敏报告
            </Button>
            <Button size="sm" variant="outline" disabled={loading} onClick={() => void runCheck()}>
              <Icon name="Refresh" /> {loading ? '检测中…' : '重新检测'}
            </Button>
          </div>
        </div>

        {loadError && (
          <Alert variant="destructive">
            <AlertTitle>自检失败</AlertTitle>
            <AlertDescription>{loadError}</AlertDescription>
          </Alert>
        )}

        <div className="flex flex-col gap-2">
          {(report?.checks ?? []).map((check) => (
            <div
              key={check.id}
              className="flex items-start justify-between gap-3 rounded-[var(--radius-md)] border border-border px-3 py-2 text-xs"
            >
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="font-medium">{check.label}</span>
                  {checkBadge(check.status)}
                </div>
                <p className="mt-0.5 break-all font-mono text-[11px] text-muted-foreground">{check.detail}</p>
              </div>
            </div>
          ))}
        </div>
      </div>

      <div data-slot="diagnostics-telemetry-budget" className={cn(cardSurfaceClass, 'flex flex-col gap-2 text-xs')}>
        <div className="flex items-center justify-between gap-2">
          <span className="text-sm font-medium">单环境诊断日志预算</span>
          <Badge variant="secondary">6,000 条 / 16 MiB / 7 天</Badge>
        </div>
        <p className="leading-relaxed text-muted-foreground">
          每个隔离环境的控制台与网络日志共享独立总预算：单活跃标签与单次查询上限 300 条，整环境累计上限 6,000
          条、逻辑体积 16 MiB、保留期 7 天，超限自动滚动清理早期记录。
        </p>
        <p className="leading-relaxed text-muted-foreground">
          环境停止或休眠后，保留期内的日志继续保留供排障查询；删除环境时一并移除，也可在检查器顶部点击「清空此环境诊断日志」单独清空，不影响环境配置、标签与登录态。
        </p>
      </div>

      <div
        data-setting-id={RUNTIME_META.id}
        tabIndex={-1}
        className={cn(cardSurfaceClass, settingTargetClass, 'flex flex-col gap-3')}
      >
        <span className="text-sm font-medium">{RUNTIME_META.title}</span>
        <div className="grid grid-cols-2 gap-y-2 text-xs">
          <span className="text-muted-foreground">Warren 版本</span>
          <span className="font-mono">{report?.appVersion ?? '—'}</span>
          <span className="text-muted-foreground">Electron / Chromium</span>
          <span className="font-mono">{report?.electronVersion ?? '—'}</span>
          <span className="text-muted-foreground">Node.js</span>
          <span className="font-mono">{report?.nodeVersion ?? '—'}</span>
          <span className="text-muted-foreground">平台架构</span>
          <span className="font-mono">{report?.platform ?? '—'}</span>
          <span className="text-muted-foreground">数据目录</span>
          <span className="truncate font-mono" title={report?.dataDir}>
            {report?.dataDir ?? '—'}
          </span>
        </div>
        <div className="flex items-center gap-2 border-t border-border pt-3">
          <Button size="sm" variant="outline" onClick={() => void openDataDir()}>
            <Icon name="FolderOpen" /> 打开数据目录
          </Button>
          <Button size="sm" variant="ghost" disabled={clearingHistory} onClick={() => void clearHistory()}>
            <Icon name="Trash" /> {clearingHistory ? '清理中…' : '清理地址历史'}
          </Button>
        </div>
      </div>
    </div>
  );
}
