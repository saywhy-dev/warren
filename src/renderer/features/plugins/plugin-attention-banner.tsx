/**
 * 插件注意横幅：集中醒目展示安全模式状态、`incompatible` 不兼容插件、以及因连续崩溃自动熔断停用的插件。
 */
import { Icon } from '@/components/icons';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import type { InstalledPlugin, SafeModeStatus } from '@shared/types';

export function PluginAttentionBanner({
  plugins,
  safeMode,
  busyId,
  onCheckUpdates,
  onUninstall,
  onRestoreEnable,
  onExitSafeMode,
}: {
  plugins: InstalledPlugin[];
  safeMode?: SafeModeStatus | null;
  busyId?: string | null;
  onCheckUpdates: () => void;
  onUninstall: (plugin: InstalledPlugin) => void;
  onRestoreEnable: (plugin: InstalledPlugin) => void;
  onExitSafeMode: () => void;
}) {
  const incompatible = plugins.filter((p) => p.status === 'incompatible');
  const autoDisabled = plugins.filter((p) => Boolean(p.autoDisabledReason) && p.status !== 'incompatible');

  if (!safeMode?.active && incompatible.length === 0 && autoDisabled.length === 0) {
    return null;
  }

  return (
    <div className="flex flex-col gap-2" data-slot="plugin-attention-banners">
      {safeMode?.active && (
        <Alert variant="warning" data-slot="safe-mode-banner">
          <Icon name="Shield" />
          <AlertTitle>当前处于安全模式（未改动插件启用配置）</AlertTitle>
          <AlertDescription className="w-full gap-2">
            <p>{safeMode.detail ?? '已跳过激活所有插件后台运行时与前端界面，退出安全模式重启后原样恢复。'}</p>
            <Button
              size="xs"
              variant="outline"
              data-slot="exit-safe-mode-button"
              disabled={busyId === '__safe_mode__'}
              onClick={onExitSafeMode}
            >
              {busyId === '__safe_mode__' ? '重启中…' : '退出安全模式并重启'}
            </Button>
          </AlertDescription>
        </Alert>
      )}

      {incompatible.map((plugin) => (
        <Alert key={`incompat-${plugin.id}`} variant="destructive" data-slot="plugin-incompatible-banner">
          <Icon name="AlertTriangle" />
          <AlertTitle>插件「{plugin.name}」与当前 Warren 版本不兼容</AlertTitle>
          <AlertDescription className="w-full gap-2">
            <p>
              {plugin.incompatibleReason ?? plugin.statusDetail ?? 'API 或 engines.warren 版本不匹配'}
              （已停用运行并自动回退托管代理，数据仍保留）
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <Button size="xs" variant="outline" disabled={busyId === plugin.id} onClick={onCheckUpdates}>
                检查更新
              </Button>
              <Button
                size="xs"
                variant="destructive"
                disabled={busyId === plugin.id}
                onClick={() => onUninstall(plugin)}
              >
                卸载
              </Button>
            </div>
          </AlertDescription>
        </Alert>
      ))}

      {autoDisabled.map((plugin) => (
        <Alert key={`circuit-${plugin.id}`} variant="warning" data-slot="plugin-auto-disabled-banner">
          <Icon name="AlertTriangle" />
          <AlertTitle>插件「{plugin.name}」因连续崩溃已自动熔断停用</AlertTitle>
          <AlertDescription className="w-full gap-2">
            <p>{plugin.autoDisabledReason}（已停止重连并自动回退托管代理）</p>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                size="xs"
                variant="outline"
                disabled={busyId === plugin.id}
                onClick={() => onRestoreEnable(plugin)}
              >
                {busyId === plugin.id ? '恢复中…' : '恢复启用'}
              </Button>
              <Button size="xs" variant="ghost" disabled={busyId === plugin.id} onClick={() => onUninstall(plugin)}>
                卸载
              </Button>
            </div>
          </AlertDescription>
        </Alert>
      ))}
    </div>
  );
}
