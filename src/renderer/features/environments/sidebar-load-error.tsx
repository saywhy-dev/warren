import { Button } from '@/components/ui/button';

export function SidebarLoadError({ loadError, onRetryLoad }: { loadError: string; onRetryLoad?: () => void }) {
  return (
    <div
      data-slot="sidebar-load-error"
      role="alert"
      className="flex flex-col items-center gap-2 px-3 py-6 text-center text-xs text-muted-foreground"
    >
      <p className="font-medium text-danger-text">加载环境列表失败</p>
      <p className="line-clamp-3 break-words text-[11px]">{loadError}</p>
      {onRetryLoad && (
        <Button size="xs" variant="outline" data-slot="sidebar-retry-load" onClick={onRetryLoad}>
          重试
        </Button>
      )}
    </div>
  );
}
