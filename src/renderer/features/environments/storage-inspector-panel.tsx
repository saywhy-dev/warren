import { Icon } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { ScrollArea } from '@/components/ui/scroll-area';
import type { CookieSummary } from '@shared/types';

export function StorageInspectorPanel({
  cookies,
  cookiesLoading = false,
  cookiesError,
  onRefresh,
}: {
  cookies?: CookieSummary[];
  cookiesLoading?: boolean;
  cookiesError?: string;
  onRefresh?: () => void;
}) {
  return (
    <ScrollArea className="h-full">
      <div className="flex flex-col gap-0.5 px-3 py-2 font-mono text-xs">
        {onRefresh && (
          <div className="mb-1.5 flex items-center justify-between border-b border-border/60 pb-1.5 font-sans">
            <span className="text-[11px] text-muted-foreground">
              {cookiesError
                ? '读取失败'
                : cookies
                  ? `共 ${cookies.length} 条 Cookie 元数据`
                  : cookiesLoading
                    ? '正在读取…'
                    : '尚未读取'}
            </span>
            <Button size="xs" variant="ghost" onClick={onRefresh}>
              <Icon name="RotateClockwise" className="size-3" />
              刷新
            </Button>
          </div>
        )}
        {cookiesError ? (
          <div
            role="alert"
            data-slot="storage-cookies-error"
            className="flex items-center justify-between gap-2 rounded-[var(--radius-sm)] border border-danger-border/40 bg-danger-soft px-2.5 py-2 font-sans text-xs text-danger-text"
          >
            <span className="min-w-0 flex-1 break-words">读取 Cookie 失败：{cookiesError}</span>
            {onRefresh && (
              <Button size="xs" variant="outline" data-slot="storage-cookies-retry" onClick={onRefresh}>
                重试
              </Button>
            )}
          </div>
        ) : !cookies ? (
          <p className="font-sans text-muted-foreground">{cookiesLoading ? '正在读取…' : '尚未读取'}</p>
        ) : null}
        {!cookiesError && cookies?.length === 0 && (
          <p className="font-sans text-muted-foreground">这个环境还没有 cookie。</p>
        )}
        {cookies?.map((cookie) => (
          <div key={`${cookie.domain}${cookie.path}${cookie.name}`} className="flex items-baseline gap-2">
            <span className="truncate">{cookie.name}</span>
            <span className="shrink-0 text-muted-foreground">
              {cookie.secure ? 'S' : '-'}
              {cookie.httpOnly ? 'H' : '-'}
            </span>
            <span className="truncate text-muted-foreground">{cookie.domain}</span>
            <span className="ml-auto shrink-0 text-muted-foreground">
              {cookie.session
                ? '会话'
                : cookie.expirationDate
                  ? new Date(cookie.expirationDate * 1000).toLocaleDateString()
                  : '—'}
            </span>
          </div>
        ))}
        {cookies && cookies.length > 0 && (
          <p className="mt-2 font-sans text-[length:var(--font-size-micro)] leading-relaxed text-muted-foreground">
            出于安全策略，此处仅展示 Cookie 名称、作用域与安全标志，不回传明文值（S = Secure，H = HttpOnly）。
          </p>
        )}
      </div>
    </ScrollArea>
  );
}
