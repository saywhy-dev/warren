/**
 * 插件权威信任层级徽章（常驻显示，不可折叠隐藏）。
 * 仅消费后端下发的 `trustTier`，缺失/未知一律 fail-closed 显示「第三方 · 未审核」。
 */
import { Badge } from '@/components/ui/badge';
import type { PluginTrustTier } from '@shared/types';

export function PluginTrustBadge({ trustTier }: { trustTier?: PluginTrustTier }) {
  if (trustTier === 'official') {
    return (
      <Badge variant="success" data-slot="plugin-trust-badge" data-trust-tier="official" title="随包离线官方源验签通过">
        官方内置
      </Badge>
    );
  }
  if (trustTier === 'dev') {
    return (
      <Badge
        variant="warning"
        data-slot="plugin-trust-badge"
        data-trust-tier="dev"
        title="本地开发目录直链，请确认可信"
      >
        开发链接
      </Badge>
    );
  }
  return (
    <Badge
      variant="outline"
      data-slot="plugin-trust-badge"
      data-trust-tier="third-party"
      title="第三方来源，未经官方审核，请核对权限后再启用"
    >
      第三方 · 未审核
    </Badge>
  );
}
