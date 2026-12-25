import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { Icon } from '@/components/icons';
import { Badge } from '@/components/ui/badge';
import { Switch } from '@/components/ui/switch';
import { cn, copyText } from '@/lib/utils';
import { cardSurfaceClass } from '@/theme/surface';
import type { NetHit, NetRule } from '@shared/types';
import { REDACTED_VALUE, actionLabel, formatEntryClock, isSensitiveHeaderName, statusClass } from './inspector-shared';

export { REDACTED_VALUE, isSensitiveHeaderName, redactHeaders, type NetworkEntryDetail } from './inspector-shared';
export { EventsInspectorPanel, SnapshotInspectorPanel } from './inspector-events-panel';
export { ConsoleInspectorPanel } from './inspector-console-panel';
export { NetworkInspectorPanel } from './inspector-network-panel';

export function redactHeaderValue(name: string, value: string): string {
  return isSensitiveHeaderName(name) ? REDACTED_VALUE : value;
}

/**
 * 「规则」页：人看得见的规则表 + 命中记录。
 *
 * 这是相对 CDP Fetch 的核心优势——拦截规则不是 agent 的暗箱，人也能看、能关。
 */
export function NetRulesPanel({
  envId,
  rules,
  hits,
  onToggle,
}: {
  envId?: string;
  rules: NetRule[];
  hits: NetHit[];
  onToggle: (ruleId: string, enabled: boolean) => void;
}) {
  const [copiedCommand, setCopiedCommand] = useState(false);
  const copyTimerRef = useRef<number>(0);
  const exampleCommand = `warren net rule add ${envId || '<env>'} --match='*/api/*' --mock='{"id":1}'`;

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  const handleCopyCommand = () => {
    void copyText(exampleCommand).then((ok) => {
      if (!ok) {
        toast.error('复制命令失败');
        return;
      }
      setCopiedCommand(true);
      toast.success('已复制命令');
      if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedCommand(false);
        copyTimerRef.current = 0;
      }, 1500);
    });
  };

  const hitsOf = (ruleId: string) => hits.filter((hit) => hit.ruleId === ruleId).length;
  return (
    <div className="flex flex-col gap-2 px-3 py-2 text-xs">
      {rules.length === 0 && (
        <div className={cn(cardSurfaceClass, 'flex flex-col gap-2 py-2.5')}>
          <span className="font-medium text-foreground">还没有请求拦截规则</span>
          <p className="text-[length:var(--font-size-micro)] leading-relaxed text-muted-foreground">
            可通过 CLI 为当前环境添加 Mock、阻断或改头规则，或在地址栏 / 右侧检查器中的 Whistle 插件进行图形化配置。
          </p>
          <button
            type="button"
            data-slot="net-rule-copy-cmd"
            onClick={handleCopyCommand}
            title="点击复制命令"
            className="inline-flex max-w-full items-center gap-1.5 self-start rounded-[var(--radius-sm)] border border-border bg-[var(--input-fill)] px-2 py-1 text-left font-mono text-[length:var(--font-size-micro)] text-foreground transition-colors hover:bg-surface-hover"
          >
            <span className="min-w-0 truncate">{exampleCommand}</span>
            <Icon
              name={copiedCommand ? 'Check' : 'Copy'}
              className={cn('size-3 shrink-0', copiedCommand ? 'text-[var(--success)]' : 'text-subtle-foreground')}
            />
          </button>
        </div>
      )}
      {rules.map((rule) => (
        <div key={rule.id} className="flex items-start gap-2" data-slot="net-rule">
          <Switch
            checked={rule.enabled}
            onCheckedChange={(checked) => onToggle(rule.id, checked)}
            aria-label={`${rule.enabled ? '关闭' : '启用'}规则 ${rule.id}`}
            className="mt-0.5"
          />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <span className="truncate font-mono">{rule.match.url}</span>
              <Badge variant="outline" className="shrink-0">
                {actionLabel(rule.action)}
              </Badge>
            </div>
            <div className="truncate font-mono text-muted-foreground">
              {rule.id.slice(0, 8)} · {rule.match.method ?? '*'} · 命中 {hitsOf(rule.id)}
              {/* 临时放行会自己消失，剩多久要写出来——不然「规则怎么没了」没法解释 */}
              {/* 倒计时本来就该每次轮询重算，渲染期读时钟是刻意的（没有 SSR，不存在水合不一致） */}
              {/* oxlint-disable-next-line react/purity */}
              {rule.expiresAt ? ` · 剩 ${Math.max(0, Math.round((rule.expiresAt - Date.now()) / 1000))}s` : ''}
            </div>
          </div>
        </div>
      ))}
      <div className="mt-1 flex flex-col gap-0.5 border-t border-border pt-2 font-mono">
        <p className="text-muted-foreground">命中记录（最近 {hits.length} 条）</p>
        {hits.slice(0, 40).map((hit, index) => (
          <div key={`${hit.at}-${index}`} data-slot="net-hit-row" className="flex gap-2">
            <span data-slot="net-hit-time" className="shrink-0 text-muted-foreground tabular-nums">
              {formatEntryClock(hit.at)}
            </span>
            <span className={cn('w-9 shrink-0', statusClass(hit.status))}>{hit.status || 'ERR'}</span>
            <span className="w-16 shrink-0 text-muted-foreground">{hit.action}</span>
            <span className="truncate">{hit.url}</span>
          </div>
        ))}
      </div>
    </div>
  );
}
