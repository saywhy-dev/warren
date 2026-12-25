import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Icon } from '@/components/icons';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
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
import { formatUiError } from '@/lib/labels';
import { copyText } from '@/lib/utils';
import { setSettingsSection } from '@/state/navigation-store';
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
      const result = await hostEnvApi.openDataDir();
      if (!result?.opened) {
        toast.error('打开数据目录失败', { description: '未能调用系统文件管理器打开该目录' });
      }
    } catch (error) {
      toast.error('打开数据目录失败', { description: formatUiError(error) });
    }
  };

  const renderCheckAction = (check: SystemDiagnosticCheck) => {
    if (check.status === 'ok') return null;
    if (check.id === 'skills') {
      return (
        <Button size="xs" variant="outline" onClick={() => setSettingsSection('agent')}>
          前往同步
        </Button>
      );
    }
    if (check.id === 'plugins') {
      return (
        <Button size="xs" variant="outline" onClick={() => setSettingsSection('plugins')}>
          前往插件管理
        </Button>
      );
    }
    if (check.id === 'environments') {
      return (
        <Button size="xs" variant="outline" onClick={() => setSettingsSection('memory')}>
          查看环境状态
        </Button>
      );
    }
    if (check.id === 'sqlite') {
      return (
        <Button size="xs" variant="outline" onClick={() => void openDataDir()}>
          打开数据目录
        </Button>
      );
    }
    return (
      <Button size="xs" variant="outline" disabled={loading} onClick={() => void runCheck()}>
        重新检测
      </Button>
    );
  };

  return (
    <div className="flex flex-col gap-6">
      <div data-setting-id={DOCTOR_META.id} tabIndex={-1} className={settingTargetClass}>
        <SettingsSection title={DOCTOR_META.title} description={DOCTOR_META.description}>
          <ItemGroup>
            <Item>
              <ItemContent>
                <ItemTitle>自检操作</ItemTitle>
                <ItemDescription>报告已自动脱敏，不包含密码、Cookie 或网页私密内容。</ItemDescription>
              </ItemContent>
              <ItemActions>
                <Button size="sm" variant="ghost" disabled={!report} onClick={() => void copyReport()}>
                  <Icon name="Copy" /> 复制脱敏报告
                </Button>
                <Button size="sm" variant="outline" disabled={loading} onClick={() => void runCheck()}>
                  <Icon name="Refresh" /> {loading ? '检测中…' : '重新检测'}
                </Button>
              </ItemActions>
            </Item>

            {loadError && (
              <div className="px-4 py-3">
                <Alert variant="destructive">
                  <AlertTitle>自检失败</AlertTitle>
                  <AlertDescription>{loadError}</AlertDescription>
                </Alert>
              </div>
            )}

            {(report?.checks ?? []).map((check) => (
              <Item key={check.id} size="compact" data-slot={`doctor-check-${check.id}`}>
                <ItemContent>
                  <ItemTitle>
                    <span>{check.label}</span>
                    {checkBadge(check.status)}
                  </ItemTitle>
                  <ItemDescription className="break-all font-mono text-[11px]">{check.detail}</ItemDescription>
                </ItemContent>
                {check.status !== 'ok' && <ItemActions>{renderCheckAction(check)}</ItemActions>}
              </Item>
            ))}
          </ItemGroup>
        </SettingsSection>
      </div>

      <div data-slot="diagnostics-telemetry-budget">
        <SettingsSection
          title={
            <span className="inline-flex items-center gap-2">
              <span>单环境诊断日志预算</span>
              <Badge variant="secondary">6,000 条 / 16 MiB / 7 天</Badge>
            </span>
          }
        >
          <ItemGroup>
            <Item>
              <ItemContent>
                <ItemDescription className="leading-relaxed">
                  每个隔离环境的控制台与网络日志共享独立总预算：单活跃标签与单次查询上限 300 条，整环境累计上限 6,000
                  条、逻辑体积 16 MiB、保留期 7 天，超限自动滚动清理早期记录。
                </ItemDescription>
                <ItemDescription className="leading-relaxed">
                  环境停止或休眠后，保留期内的日志继续保留供排障查询；删除环境时一并移除，也可在检查器顶部点击「清空此环境诊断日志」单独清空，不影响环境配置、标签与登录态。
                </ItemDescription>
              </ItemContent>
            </Item>
          </ItemGroup>
        </SettingsSection>
      </div>

      <div data-setting-id={RUNTIME_META.id} tabIndex={-1} className={settingTargetClass}>
        <SettingsSection title={RUNTIME_META.title}>
          <ItemGroup>
            <Item>
              <ItemContent>
                <div className="grid grid-cols-2 gap-y-2 text-xs tabular-nums">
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
              </ItemContent>
            </Item>
            <Item size="compact">
              <ItemContent>
                <ItemDescription>需要清理地址栏输入联想历史时，请前往浏览器设置分节。</ItemDescription>
              </ItemContent>
              <ItemActions>
                <Button size="sm" variant="outline" onClick={() => void openDataDir()}>
                  <Icon name="FolderOpen" /> 打开数据目录
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setSettingsSection('browser')}>
                  <Icon name="Sliders" /> 前往浏览器设置清理历史
                </Button>
              </ItemActions>
            </Item>
          </ItemGroup>
        </SettingsSection>
      </div>
    </div>
  );
}
