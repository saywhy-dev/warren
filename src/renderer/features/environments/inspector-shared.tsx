import { formatLocalTime } from '@/lib/format';
import type { AxNode, NetAction, NetworkEntry } from '@shared/types';

/** 扩展展示用网络明细结构（兼容现有 NetworkEntry，可选携带脱敏后的头部与摘要）。 */
export interface NetworkEntryDetail extends NetworkEntry {
  durationMs?: number;
  requestHeaders?: Record<string, string>;
  responseHeaders?: Record<string, string>;
  requestSummary?: string;
  responseSummary?: string;
}

export const REDACTED_VALUE = '[REDACTED]';

const SENSITIVE_HEADER_PATTERN =
  /(?:^|[-_])(?:authorization|proxy-authorization|cookie|set-cookie|token|api[-_]?key|secret|password|passwd|credential|session)(?:$|[-_])|x-auth|bearer|csrf|xsrf/i;

export function isSensitiveHeaderName(name: string): boolean {
  const normalized = name.trim().toLowerCase();
  if (!normalized) return false;
  return SENSITIVE_HEADER_PATTERN.test(normalized) || /(token|key|secret|cookie|auth)/i.test(normalized);
}

export function redactHeaders(
  headers?: Record<string, string>,
): Array<{ name: string; value: string; redacted: boolean }> {
  if (!headers) return [];
  return Object.entries(headers).map(([name, value]) => {
    const redacted = isSensitiveHeaderName(name);
    return { name, value: redacted ? REDACTED_VALUE : value, redacted };
  });
}

export const actorClass: Record<string, string> = {
  agent: 'text-accent-text',
  human: 'text-success-text',
  system: 'text-muted-foreground',
};

export const actorDotClass: Record<string, string> = {
  agent: 'bg-accent-seed',
  human: 'bg-success',
  system: 'bg-subtle-foreground',
};

export const actorBadgeVariant: Record<string, 'info' | 'success' | 'secondary'> = {
  agent: 'info',
  human: 'success',
  system: 'secondary',
};

export const actorText: Record<string, string> = {
  agent: 'Agent',
  human: '人工',
  system: '系统',
};

export function formatEventSummary(message: string): string {
  const trimmed = message.trim();
  const gotoMatch = trimmed.match(/^human\s+goto\s+(\S+)(?:\s+on\s+\S+)?$/i);
  if (gotoMatch) return `访问 ${gotoMatch[1]}`;
  if (trimmed.includes('设置更新')) {
    const themeMatch = trimmed.match(/"theme"\s*:\s*"(dark|light|system)"/);
    if (themeMatch) {
      const label = themeMatch[1] === 'dark' ? '深色' : themeMatch[1] === 'light' ? '浅色' : '跟随系统';
      return `切换外观主题为「${label}」`;
    }
    const dockMatch = trimmed.match(/"devToolsDock"\s*:\s*"(right|bottom|detach)"/);
    if (dockMatch) {
      const dockLabel = dockMatch[1] === 'bottom' ? '底部停靠' : dockMatch[1] === 'detach' ? '独立窗口' : '右侧停靠';
      return `切换 DevTools 为${dockLabel}`;
    }
    return '更新应用设置';
  }
  const humanAcquire = trimmed.match(/^human\s+acquired\s+(\S+)/i);
  if (humanAcquire) return `人工接管环境 ${humanAcquire[1]}`;
  const humanRelease = trimmed.match(/^human\s+released\s+(\S+)/i);
  if (humanRelease) return `人工交还环境 ${humanRelease[1]}`;
  const agentAcquire = trimmed.match(/^agent\s+acquired\s+(\S+)(?:\s+\(([^)]+)\))?/i);
  if (agentAcquire) return `Agent 接管 ${agentAcquire[1]}${agentAcquire[2] ? `（${agentAcquire[2]}）` : ''}`;
  const agentRelease = trimmed.match(/^agent\s+released\s+(\S+)/i);
  if (agentRelease) return `Agent 释放 ${agentRelease[1]}`;
  const envState = trimmed.match(/^environment\s+(\S+)\s+(started|stopped|created|removed|hibernated|woken)$/i);
  if (envState) {
    const verbMap: Record<string, string> = {
      started: '已启动',
      stopped: '已停止',
      created: '已新建',
      removed: '已删除',
      hibernated: '已休眠',
      woken: '已唤醒',
    };
    return `环境 ${envState[1]} ${verbMap[envState[2]!.toLowerCase()] ?? envState[2]}`;
  }
  const pluginState = trimmed.match(/^plugin\s+(\S+)\s+(enabled|disabled|reloaded|installed|uninstalled|updated)/i);
  if (pluginState) {
    const verbMap: Record<string, string> = {
      enabled: '已启用',
      disabled: '已停用',
      reloaded: '已重载',
      installed: '已安装',
      uninstalled: '已卸载',
      updated: '已更新',
    };
    return `插件 ${pluginState[1]} ${verbMap[pluginState[2]!.toLowerCase()] ?? pluginState[2]}`;
  }
  if (/^core\s+ready\s+on\s+pid\s+\d+/i.test(trimmed)) return '核心服务已就绪';
  if (trimmed.includes('confirm 层')) {
    return trimmed.replace(/（confirm 层[^）]*）/g, '（需在设置页授权）').replace(/confirm 层/g, '受控权限');
  }
  return trimmed;
}

export function formatEntryClock(iso: string): string {
  return formatLocalTime(iso) || '--:--:--';
}

export function statusClass(status: number): string {
  if (status === 0 || status >= 500) return 'text-danger-text';
  if (status >= 400) return 'text-warning-text';
  if (status >= 300) return 'text-accent-text';
  if (status >= 200) return 'text-success-text';
  return 'text-muted-foreground';
}

export function statusBadgeVariant(status: number): 'destructive' | 'warning' | 'info' | 'success' | 'secondary' {
  if (status === 0 || status >= 500) return 'destructive';
  if (status >= 400) return 'warning';
  if (status >= 300) return 'info';
  if (status >= 200) return 'success';
  return 'secondary';
}

export function splitUrl(rawUrl: string): { path: string; host: string } {
  try {
    const parsed = new URL(rawUrl);
    return { path: `${parsed.pathname}${parsed.search}` || '/', host: parsed.host };
  } catch {
    return { path: rawUrl, host: '' };
  }
}

export function AxTree({ nodes }: { nodes: AxNode[] }) {
  return (
    <div className="flex flex-col gap-0.5 font-mono text-xs">
      {nodes.map((node, index) => (
        <div key={`${node.backendNodeId ?? index}`} className="flex gap-2">
          <span className="shrink-0 text-muted-foreground">{node.role}</span>
          <span className="truncate">{node.name || node.value || ''}</span>
        </div>
      ))}
    </div>
  );
}

/** 规则动作的中文短名。列表最窄只有 260px，长英文串会把匹配串挤没。 */
export function actionLabel(action: NetAction): string {
  switch (action.type) {
    case 'mock':
      return `mock ${action.status}`;
    case 'block':
      return '阻断';
    case 'redirect':
      return `跳转 ${action.to}`;
    case 'delay':
      return `延迟 ${action.ms}ms`;
    case 'setRequestHeaders':
      return `改请求头 ${Object.keys(action.headers).join(',')}`;
    case 'setResponseHeaders':
      return `改响应头 ${Object.keys(action.headers).join(',')}`;
    case 'passthrough':
      return '放行（临时）';
  }
}

export function HeaderSection({ title, headers }: { title: string; headers?: Record<string, string> }) {
  const rows = redactHeaders(headers);
  if (rows.length === 0) return null;
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center justify-between">
        <span className="text-[11px] font-medium text-muted-foreground">{title}</span>
        {rows.some((row) => row.redacted) && <span className="text-[10px] text-warning-text">敏感头已自动脱敏</span>}
      </div>
      <div className="overflow-hidden rounded-[var(--radius-sm)] border border-border bg-control font-mono text-[11px]">
        {rows.map((row) => (
          <div
            key={row.name}
            data-slot="network-header-row"
            className="flex items-start gap-2 border-b border-border/60 px-2 py-1 last:border-b-0"
          >
            <span className="w-36 shrink-0 break-all text-muted-foreground">{row.name}</span>
            {row.redacted ? (
              <span data-slot="network-header-redacted" className="min-w-0 flex-1 font-medium text-warning-text">
                {REDACTED_VALUE}
              </span>
            ) : (
              <span className="min-w-0 flex-1 break-all text-foreground">{row.value}</span>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
