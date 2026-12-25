import { useId, type CSSProperties } from 'react';
import { type IconName } from '@/components/icons';
import { resolvePluginFluentIconData, type FluentColorIconData } from '@/components/plugin-fluent-icons';
import { StatusDot } from '@/components/ui/status-dot';
import { getEnvIdentity } from '@/lib/env-identity';
import { statusTone } from '@/lib/labels';
import { getPluginBrand } from '@/lib/plugin-brand';
import { cn } from '@/lib/utils';
import type { EnvironmentStatus } from '@shared/types';

type EnvAvatarSize = 'xs' | 'sm' | 'md';

const ENV_AVATAR_SIZE_CLASS: Record<EnvAvatarSize, string> = {
  xs: 'size-[18px] rounded-[5px] text-[length:var(--font-size-micro)]',
  sm: 'size-5 rounded-[var(--radius-sm)] text-[length:var(--font-size-micro)]',
  md: 'size-7 rounded-[var(--radius-md)] text-xs',
};

/**
 * 统一的环境头像微章（按环境 id 稳定着色，可选角标状态点）。
 */
export function EnvIdentityAvatar({
  envId,
  name,
  status,
  hasError = false,
  size = 'sm',
  ringClassName,
  className,
}: {
  envId: string;
  name: string;
  status?: EnvironmentStatus;
  hasError?: boolean;
  size?: EnvAvatarSize;
  ringClassName?: string;
  className?: string;
}) {
  const identity = getEnvIdentity(envId, name);
  const dotSizeClass = size === 'md' ? 'size-2 ring-[1.5px]' : 'size-1.5 ring-1';
  return (
    <span
      aria-hidden
      data-slot="env-identity-chip"
      style={{ '--env-hue': identity.hue } as CSSProperties}
      className={cn(
        'env-identity-chip relative flex shrink-0 items-center justify-center font-semibold select-none',
        ENV_AVATAR_SIZE_CLASS[size],
        className,
      )}
    >
      {identity.initial}
      {status !== undefined && (
        <StatusDot
          tone={hasError ? 'error' : statusTone(status)}
          className={cn(
            'absolute -right-0.5 -bottom-0.5',
            dotSizeClass,
            ringClassName ?? 'ring-[var(--avatar-outline,var(--bg-sidebar))]',
          )}
        />
      )}
    </span>
  );
}

/**
 * 渲染静态 Microsoft Fluent Color 全彩 SVG（经 `useId()` 隔离每个实例的渐变 id，
 * 避免同一图标多处挂载或局部卸载时发生渐变引用碰撞导致变黑）。
 */
function FluentColorSvg({
  data,
  size,
  className,
  style,
  dataSlot,
  pluginIcon,
}: {
  data: FluentColorIconData;
  size: number;
  className?: string;
  style?: CSSProperties;
  dataSlot?: string;
  pluginIcon?: string;
}) {
  const rawId = useId();
  const idPrefix = `fc-${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}`;
  return (
    <svg
      aria-hidden
      width={size}
      height={size}
      viewBox={data.viewBox}
      fill="none"
      data-slot={dataSlot}
      data-plugin-icon={pluginIcon}
      data-icon-set="fluent-color"
      data-fluent-icon={data.name}
      style={style}
      className={className}
    >
      <g fill="none">
        {data.paths.map((node, index) => (
          <path
            key={index}
            d={node.d}
            fill={node.gradientRef ? `url(#${idPrefix}-${node.fill})` : node.fill}
            fillOpacity={node.fillOpacity}
            fillRule={node.fillRule}
            clipRule={node.clipRule}
          />
        ))}
      </g>
      {data.gradients.length > 0 && (
        <defs>
          {data.gradients.map((grad) =>
            grad.kind === 'linear' ? (
              <linearGradient
                key={grad.id}
                id={`${idPrefix}-${grad.id}`}
                x1={grad.x1}
                x2={grad.x2}
                y1={grad.y1}
                y2={grad.y2}
                gradientUnits={grad.gradientUnits}
                gradientTransform={grad.gradientTransform}
              >
                {grad.stops.map((stop, stopIndex) => (
                  <stop key={stopIndex} offset={stop.offset} stopColor={stop.color} stopOpacity={stop.opacity} />
                ))}
              </linearGradient>
            ) : (
              <radialGradient
                key={grad.id}
                id={`${idPrefix}-${grad.id}`}
                cx={grad.cx}
                cy={grad.cy}
                r={grad.r}
                gradientUnits={grad.gradientUnits}
                gradientTransform={grad.gradientTransform}
              >
                {grad.stops.map((stop, stopIndex) => (
                  <stop key={stopIndex} offset={stop.offset} stopColor={stop.color} stopOpacity={stop.opacity} />
                ))}
              </radialGradient>
            ),
          )}
        </defs>
      )}
    </svg>
  );
}

/**
 * 统一的插件品牌图标/大徽标（Microsoft Fluent Color 静态柔渐变全彩，零弹跳动效）：
 * - `variant="icon"`（14–18px 地址栏/顶栏/Tab/命令栏/设置侧栏/侧栏 Dock）；
 * - `variant="chip"`（22–34px 插件卡片/插件页顶栏）。
 */
export function PluginBrandGlyph({
  pluginId,
  icon,
  variant = 'icon',
  fallback = 'Plug',
  size,
  className,
  iconClassName,
}: {
  pluginId: string;
  icon?: string;
  variant?: 'icon' | 'chip';
  fallback?: IconName;
  /** 显式像素尺寸（默认 icon=16px，chip=32px）。 */
  size?: number;
  className?: string;
  iconClassName?: string;
}) {
  const brand = getPluginBrand(pluginId, icon);
  const resolvedName = brand.icon || fallback;
  const iconData = resolvePluginFluentIconData(resolvedName);
  const brandStyle = { '--brand-hue': brand.hue } as CSSProperties;

  if (variant === 'chip') {
    const px = size ?? 32;
    return (
      <span
        aria-hidden
        data-slot="plugin-brand-chip"
        data-plugin-icon={resolvedName}
        data-icon-set="fluent-color"
        data-fluent-icon={iconData.name}
        style={brandStyle}
        className={cn(
          'plugin-brand-icon relative inline-flex shrink-0 items-center justify-center overflow-visible select-none',
          size ? undefined : 'size-8',
          className,
        )}
      >
        <FluentColorSvg data={iconData} size={px} className={cn('shrink-0', iconClassName)} />
      </span>
    );
  }

  const px = size ?? 16;
  return (
    <FluentColorSvg
      data={iconData}
      size={px}
      dataSlot="plugin-brand-icon"
      pluginIcon={resolvedName}
      style={brandStyle}
      className={cn('plugin-brand-icon shrink-0', className, iconClassName)}
    />
  );
}
