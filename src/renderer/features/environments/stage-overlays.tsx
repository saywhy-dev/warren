import { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { Icon } from '@/components/icons';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button, IconButton } from '@/components/ui/button';
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { Kbd } from '@/components/ui/kbd';
import { Spinner } from '@/components/ui/spinner';
import { WarrenMark } from '@/components/warren-mark';
import { formatUiError, HONEST_HIBERNATE_SUMMARY } from '@/lib/labels';
import { cn, copyText } from '@/lib/utils';
import {
  environmentActions,
  retryLoadEnvironments,
  useEnvironmentState,
  type OnboardingDemoResult,
} from '@/state/environment-store';
import { redactProxyUrl } from '@shared/redact';
import type { Environment, PageKey, SpaceId, ViewportRect } from '@shared/types';
import { VIEWPORT_PRESET_SPECS, type SimulatedPageLayout } from '@shared/viewport-presets';
import { hostEnvApi } from '@/lib/host-bridge';

export type StageStateKind =
  'loading' | 'load-error' | 'empty-workspace' | 'no-selection' | 'stopped' | 'dormant' | 'running';

export interface AgentConnectionDiagnostics {
  cliEntryPath: string;
  socketPath: string;
  socketListening: boolean;
  appVersion: string;
  skillsInstalledCount: number;
  sampleCommands: string[];
}

/** 构造 Agent 空间当前活跃且非休眠标签的 PageKey 期望快照，供「由我接管页面」防掉包校验。 */
export function getAgentExpectedKey(env: Environment): Partial<PageKey> | undefined {
  const agentSpace = (env.spaces ?? []).find((space) => space.id === 'agent');
  const agentActiveTab = agentSpace?.activeTabId
    ? agentSpace.tabs.find((tab) => tab.id === agentSpace.activeTabId)
    : agentSpace?.tabs[0];
  if (!agentActiveTab || agentActiveTab.sleeping) return undefined;
  return {
    envId: env.id,
    spaceId: 'agent',
    tabId: agentActiveTab.id,
    documentVersion: agentActiveTab.documentVersion ?? 1,
  };
}

export function PanelExclusivityNoticeBar({
  collapsed,
  compact,
  onSwitchToBottomCoexist,
  onDismiss,
}: {
  collapsed: 'inspector' | 'devtools';
  compact: boolean;
  onSwitchToBottomCoexist: () => void;
  onDismiss: () => void;
}) {
  return (
    <output
      data-slot="panel-exclusivity-bar"
      className="flex h-8 shrink-0 items-center justify-between gap-2 border-b border-border bg-sheet-inset px-3 text-xs text-foreground animate-in fade-in-0 slide-in-from-top-1 duration-150 motion-reduce:animate-none"
    >
      <div className="flex min-w-0 items-center gap-2">
        <Icon name="Info" className="size-3.5 shrink-0 text-[var(--info)]" />
        <span className="truncate">
          {collapsed === 'inspector'
            ? '已收起右侧检查器为右侧 DevTools 留出空间'
            : '已收起右侧 DevTools 为右侧检查器留出空间'}
        </span>
        {!compact && (
          <span className="hidden truncate text-muted-foreground xl:inline">· 将检查器切到底部停靠即可并行查看</span>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        <Button size="xs" variant="outline" data-slot="panel-exclusivity-bottom-dock" onClick={onSwitchToBottomCoexist}>
          <Icon name="DockBottom" className="size-3.5" />
          改用底部停靠并行查看
        </Button>
        <IconButton size="icon-xs" variant="ghost" aria-label="关闭提示" onClick={onDismiss}>
          <Icon name="X" />
        </IconButton>
      </div>
    </output>
  );
}

/**
 * 「连接已有 Agent」实时自检诊断卡片：
 * 展示 CLI 路径、Socket 监听状态、版本、已安装 Skill 数与代入环境 ID 的可复制命令，
 * 并醒目区分「本地内置演示」与「外部 Agent CLI 已真实连入」。
 */
export function AgentConnectionDiagnosticsCard({
  envId,
  demoCompleted = false,
  onClose,
  className,
}: {
  envId?: string;
  demoCompleted?: boolean;
  onClose?: () => void;
  className?: string;
}) {
  const [diag, setDiag] = useState<AgentConnectionDiagnostics | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [copiedIndex, setCopiedIndex] = useState<number | null>(null);
  const copiedTimerRef = useRef<number>(0);

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current) window.clearTimeout(copiedTimerRef.current);
    };
  }, []);

  const runCheck = useCallback(async (targetEnvId?: string) => {
    setLoading(true);
    setError(null);
    try {
      const result = await hostEnvApi.agentConnectionDiagnostics(targetEnvId);
      setDiag(result);
    } catch (err) {
      setDiag(null);
      setError(formatUiError(err, '读取本机 Agent 连接诊断失败'));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    void hostEnvApi
      .agentConnectionDiagnostics(envId)
      .then((result) => {
        if (!cancelled) {
          setDiag(result);
          setError(null);
          setLoading(false);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setDiag(null);
          setError(formatUiError(err, '读取本机 Agent 连接诊断失败'));
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [envId]);

  const handleCopyCommand = (command: string, index: number) => {
    void copyText(command).then((ok) => {
      if (ok) {
        setCopiedIndex(index);
        if (copiedTimerRef.current) window.clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = window.setTimeout(() => {
          setCopiedIndex((prev) => (prev === index ? null : prev));
          copiedTimerRef.current = 0;
        }, 1600);
      } else {
        toast.error('复制命令失败，请检查剪贴板权限');
      }
    });
  };

  return (
    <section
      data-slot="agent-diagnostics-card"
      aria-label="连接已有 Agent 诊断面板"
      className={cn(
        'w-full max-w-[600px] rounded-[var(--radius-lg)] border border-border-strong bg-grouped p-4 text-left text-xs text-foreground',
        className,
      )}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 flex-col gap-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <Icon name="Code" className="size-3.5 shrink-0 text-muted-foreground" />
            <h3 className="text-[13px] font-semibold text-foreground">连接已有 Agent（CLI / Skill）</h3>
          </div>
          <p className="text-[11px] leading-relaxed text-muted-foreground">
            本地内置演示走应用内受权通道，不等同于外部 Agent CLI 已真实连入。
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Button
            type="button"
            size="xs"
            variant="outline"
            data-slot="agent-diagnostics-refresh"
            disabled={loading}
            onClick={() => void runCheck(envId)}
          >
            {loading ? <Spinner className="size-3" /> : <Icon name="Refresh" className="size-3" />}
            重新自检
          </Button>
          {onClose && (
            <IconButton type="button" size="icon-xs" variant="ghost" aria-label="关闭诊断面板" onClick={onClose}>
              <Icon name="X" />
            </IconButton>
          )}
        </div>
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <span className="inline-flex items-center gap-1.5 rounded-full border border-border bg-surface-elevated px-2 py-0.5 text-[11px]">
          <span className="text-muted-foreground">本地内置演示</span>
          <Badge variant={demoCompleted ? 'info' : 'secondary'} data-slot="diag-demo-badge" className="h-[18px] px-1.5">
            {demoCompleted ? '已跑通' : '未运行'}
          </Badge>
        </span>
        <span className="inline-flex items-center gap-1.5 rounded-full border border-border bg-surface-elevated px-2 py-0.5 text-[11px]">
          <span className="text-muted-foreground">外部 Agent CLI</span>
          <Badge
            variant={diag?.socketListening ? 'success' : 'warning'}
            data-slot="diag-external-badge"
            className="h-[18px] px-1.5"
          >
            {loading
              ? '检测中…'
              : diag?.socketListening
                ? 'Socket 已监听（外部 CLI 可真实连入）'
                : '尚未监听外部 CLI 通道'}
          </Badge>
        </span>
      </div>

      {error && (
        <Alert variant="destructive" className="mt-3" data-slot="agent-diagnostics-error">
          <Icon name="AlertTriangle" />
          <AlertTitle>诊断读取失败</AlertTitle>
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      {!error && diag && (
        <div className="mt-3 flex flex-col gap-3">
          <dl className="grid grid-cols-1 gap-x-4 gap-y-1.5 rounded-[var(--radius-md)] border border-border bg-canvas px-3 py-2.5 sm:grid-cols-2">
            <div className="flex min-w-0 flex-col gap-0.5">
              <dt className="text-[11px] text-muted-foreground">CLI 入口路径</dt>
              <dd
                data-slot="diag-cli-path"
                title={diag.cliEntryPath}
                className="truncate font-mono text-[11px] text-foreground"
              >
                {diag.cliEntryPath}
              </dd>
            </div>
            <div className="flex min-w-0 flex-col gap-0.5">
              <dt className="text-[11px] text-muted-foreground">Socket 监听状态</dt>
              <dd
                data-slot="diag-socket-status"
                title={diag.socketPath}
                className="truncate font-mono text-[11px] text-foreground"
              >
                {diag.socketListening ? '监听中 · ' : '未监听 · '}
                {diag.socketPath}
              </dd>
            </div>
            <div className="flex items-center justify-between gap-2 sm:flex-col sm:items-start sm:gap-0.5">
              <dt className="text-[11px] text-muted-foreground">应用版本</dt>
              <dd data-slot="diag-app-version" className="font-mono text-[11px] text-foreground">
                {diag.appVersion}
              </dd>
            </div>
            <div className="flex items-center justify-between gap-2 sm:flex-col sm:items-start sm:gap-0.5">
              <dt className="text-[11px] text-muted-foreground">已安装 Skill</dt>
              <dd data-slot="diag-skills-count" className="tabular-nums text-[11px] text-foreground">
                {diag.skillsInstalledCount} 个
              </dd>
            </div>
          </dl>

          {diag.sampleCommands.length > 0 && (
            <div className="flex flex-col gap-1.5">
              <p className="text-[11px] font-medium text-muted-foreground">
                标准接入命令{envId ? `（已代入环境 ${envId}）` : ''}
              </p>
              <ul className="flex flex-col gap-1.5" data-slot="diag-commands-list">
                {diag.sampleCommands.map((cmd, idx) => (
                  <li
                    key={`${idx}-${cmd}`}
                    className="flex items-center justify-between gap-2 rounded-[var(--radius-md)] border border-border bg-canvas px-2.5 py-1.5"
                  >
                    <code className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap font-mono text-[11px] text-foreground">
                      {cmd}
                    </code>
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      data-slot="diag-copy-command"
                      aria-label={`复制命令 ${idx + 1}`}
                      onClick={() => handleCopyCommand(cmd, idx)}
                    >
                      <Icon name={copiedIndex === idx ? 'Check' : 'Copy'} className="size-3" />
                      {copiedIndex === idx ? '已复制' : '复制'}
                    </Button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

function StagePlaceholderHeader({
  stageState,
  current,
  effectiveLoadError,
}: {
  stageState: StageStateKind;
  current?: Environment;
  effectiveLoadError?: string;
}) {
  if (stageState === 'loading') {
    return (
      <>
        <EmptyTitle>正在加载工作区…</EmptyTitle>
        <EmptyDescription>正在同步隔离环境与空间状态，请稍候。</EmptyDescription>
      </>
    );
  }
  if (stageState === 'load-error') {
    return (
      <>
        <EmptyTitle>环境列表加载失败</EmptyTitle>
        <div className="mt-1 flex flex-col items-center gap-2">
          <EmptyDescription>未能从主进程获取环境列表，请重试加载。</EmptyDescription>
          <p
            role="alert"
            data-slot="stage-load-error"
            className="max-w-[460px] rounded-[var(--radius-md)] border border-danger-border/60 bg-danger-soft px-3 py-1.5 text-xs text-danger-text"
          >
            {effectiveLoadError}
          </p>
        </div>
      </>
    );
  }
  if (stageState === 'empty-workspace') {
    return (
      <>
        <EmptyTitle>开始第一次人机协作</EmptyTitle>
        <EmptyDescription className="max-w-[460px]">
          把浏览器任务放心交给 AI：共享登录态、双空间独立操作、随时一键接管
        </EmptyDescription>
      </>
    );
  }
  if (stageState === 'no-selection') {
    return (
      <>
        <EmptyTitle>请从左侧选择一个环境</EmptyTitle>
        <EmptyDescription>从左侧环境列表选择已有环境，或新建一个隔离环境。</EmptyDescription>
      </>
    );
  }
  if (stageState === 'running' || !current) {
    return (
      <>
        <EmptyTitle>这个空间还没有标签</EmptyTitle>
        <EmptyDescription>新建标签页开始浏览，或在上方地址栏直接输入网址。</EmptyDescription>
      </>
    );
  }
  const isStarting = current.status === 'starting';
  const isDormant = current.status === 'dormant';
  const isError = current.status === 'error';
  const title = isStarting
    ? `环境「${current.name}」正在启动…`
    : isDormant
      ? `环境「${current.name}」已休眠`
      : isError
        ? `环境「${current.name}」启动异常`
        : `环境「${current.name}」未启动`;
  return (
    <>
      <EmptyTitle>{title}</EmptyTitle>
      <div className="mt-1 flex flex-col items-center gap-2">
        {isDormant && <EmptyDescription>{HONEST_HIBERNATE_SUMMARY}</EmptyDescription>}
        {isError && current.error && (
          <p
            role="alert"
            className="max-w-[460px] rounded-[var(--radius-md)] border border-danger-border/60 bg-danger-soft px-3 py-1.5 text-xs text-danger-text"
          >
            {current.error}
          </p>
        )}
        <div className="flex flex-wrap items-center justify-center gap-1.5 text-xs">
          <span className="inline-flex items-center gap-1.5 rounded-full border border-border bg-surface-elevated px-2.5 py-0.5 text-muted-foreground">
            <span>标识</span>
            <code data-slot="stage-env-id" className="font-mono font-medium text-foreground">
              {current.id}
            </code>
          </span>
          <span className="inline-flex items-center gap-1.5 rounded-full border border-border bg-surface-elevated px-2.5 py-0.5 text-muted-foreground">
            <span>网络出口</span>
            <span className="font-mono font-medium text-foreground">{redactProxyUrl(current.proxy) || '直连'}</span>
          </span>
          {current.startUrl && (
            <span className="inline-flex max-w-[420px] items-center gap-1.5 rounded-full border border-border bg-surface-elevated px-2.5 py-0.5 text-muted-foreground">
              <span className="shrink-0">默认页</span>
              <span className="truncate font-mono font-medium text-foreground">{current.startUrl}</span>
            </span>
          )}
        </div>
      </div>
    </>
  );
}

function StoppedEnvActions({
  current,
  isPinned,
  isDemoTarget,
  effectiveDemoError,
  onStart,
  onTogglePin,
  onRunDemo,
  onClearDemoError,
}: {
  current: Environment;
  isPinned?: boolean;
  isDemoTarget: boolean;
  effectiveDemoError: string | null;
  onStart: (id: string) => void;
  onTogglePin?: (id: string, pinned: boolean, name?: string) => void;
  onRunDemo: () => void;
  onClearDemoError: () => void;
}) {
  const isStarting = current.status === 'starting';
  const isDormant = current.status === 'dormant';
  const isError = current.status === 'error';
  const actionLabel = isStarting
    ? '启动中…'
    : isDormant
      ? `唤醒「${current.name}」`
      : isError
        ? `重试启动「${current.name}」`
        : `启动「${current.name}」`;

  return (
    <div className="flex flex-col items-center gap-3">
      {isDemoTarget && effectiveDemoError && (
        <Alert variant="destructive" data-slot="stage-demo-error" className="max-w-[520px] text-left">
          <Icon name="AlertTriangle" />
          <AlertTitle>协作示例未能启动</AlertTitle>
          <AlertDescription className="w-full">
            <span>{effectiveDemoError}</span>
            <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
              <Button type="button" size="xs" variant="outline" onClick={onRunDemo}>
                重试示例
              </Button>
              <Button type="button" size="xs" variant="ghost" onClick={onClearDemoError}>
                知道了
              </Button>
            </div>
          </AlertDescription>
        </Alert>
      )}
      <div className="flex flex-wrap items-center justify-center gap-2">
        <Button
          data-slot="stage-start-button"
          className="max-w-[320px]"
          disabled={isStarting}
          onClick={() => onStart(current.id)}
        >
          {isStarting ? <Spinner className="size-3.5 shrink-0" /> : <Icon name="Play" className="shrink-0" />}
          <span className="max-w-[260px] truncate">{actionLabel}</span>
        </Button>
        <Button
          variant="outline"
          data-slot="stage-edit-button"
          onClick={() => void hostEnvApi.openOverlay({ kind: 'edit-env', environment: current })}
        >
          <Icon name="Pencil" />
          编辑配置
        </Button>
        {onTogglePin && (
          <Button
            variant={isPinned ? 'secondary' : 'outline'}
            data-slot="stage-pin-button"
            aria-pressed={isPinned}
            title={isPinned ? '取消固定（允许自动休眠与 LRU 回收）' : '固定环境（免自动休眠与 LRU 回收）'}
            onClick={() => onTogglePin(current.id, !isPinned, current.name)}
          >
            <Icon name="Lock" />
            {isPinned ? '已固定（免自动休眠）' : '固定环境'}
          </Button>
        )}
      </div>
      {!isStarting && (
        <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
          按 <Kbd>Enter</Kbd> {isDormant ? '立即唤醒' : '立即启动'}
        </span>
      )}
    </div>
  );
}

export function StageEmptyPlaceholder({
  current,
  running,
  locked,
  activeSpaceId,
  isPinned = false,
  ready,
  environmentCount,
  loadError,
  demoResult,
  onRetryLoad,
  onStart,
  onTabCreate,
  onTogglePin,
}: {
  current?: Environment;
  running: boolean;
  locked: boolean;
  activeSpaceId: SpaceId;
  isPinned?: boolean;
  ready?: boolean;
  environmentCount?: number;
  loadError?: string;
  demoResult?: OnboardingDemoResult;
  onRetryLoad?: () => void;
  onStart: (id: string) => void;
  onTabCreate: (id: string, space: SpaceId) => void;
  onTogglePin?: (id: string, pinned: boolean, name?: string) => void;
}) {
  const {
    error: storeError,
    environments: storeEnvironments,
    activeDemoResult,
    demoError: storeDemoError,
  } = useEnvironmentState();
  const [demoRunning, setDemoRunning] = useState(false);
  const [demoError, setDemoError] = useState<string | null>(null);
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);

  const effectiveLoadError = !current ? (loadError ?? storeError) : undefined;
  const effectiveReady = ready ?? true;
  const effectiveEnvCount = environmentCount ?? storeEnvironments.length;
  const effectiveDemoResult = demoResult ?? activeDemoResult;
  const effectiveDemoError = demoError ?? storeDemoError ?? null;
  const handleRetryLoad = onRetryLoad ?? (() => void retryLoadEnvironments());
  const isDemoTarget = Boolean(
    current && (current.id === 'warren-demo' || (effectiveDemoResult && current.id === effectiveDemoResult.envId)),
  );
  const stageState: StageStateKind = current
    ? running
      ? 'running'
      : current.status === 'dormant'
        ? 'dormant'
        : 'stopped'
    : effectiveLoadError
      ? 'load-error'
      : !effectiveReady
        ? 'loading'
        : effectiveEnvCount === 0
          ? 'empty-workspace'
          : 'no-selection';

  const handleRunDemo = async () => {
    if (demoRunning) return;
    setDemoRunning(true);
    setDemoError(null);
    try {
      const outcome = await environmentActions.runOnboardingDemo();
      if (!outcome.ok) setDemoError(outcome.error);
    } finally {
      setDemoRunning(false);
    }
  };

  return (
    <Empty
      data-stage-state={stageState}
      aria-busy={stageState === 'loading' ? true : undefined}
      className="absolute inset-0 overflow-y-auto border-0 px-6 pb-8"
    >
      <EmptyHeader>
        <EmptyMedia className="relative mb-2">
          <div aria-hidden className="warren-brand-aura pointer-events-none absolute -inset-12 rounded-full" />
          <div className="relative flex size-16 items-center justify-center rounded-[var(--radius-xl)] border border-border-strong bg-grouped">
            <WarrenMark className="size-11" />
          </div>
        </EmptyMedia>
        <StagePlaceholderHeader stageState={stageState} current={current} effectiveLoadError={effectiveLoadError} />
      </EmptyHeader>

      {stageState === 'loading' && (
        <div data-slot="stage-loading" className="flex items-center gap-2 text-xs text-muted-foreground">
          <Spinner className="size-4" />
          <span>读取环境配置中…</span>
        </div>
      )}
      {stageState === 'load-error' && (
        <div className="flex items-center gap-2">
          <Button data-slot="stage-retry-load-button" onClick={handleRetryLoad}>
            <Icon name="Refresh" />
            重试加载
          </Button>
          <Button
            variant="outline"
            data-slot="stage-create-env-button"
            onClick={() => void hostEnvApi.openOverlay({ kind: 'create-env' })}
          >
            <Icon name="Plus" />
            新建环境
          </Button>
        </div>
      )}
      {stageState === 'empty-workspace' && (
        <div className="flex w-full max-w-[600px] flex-col items-center gap-3">
          <div className="flex flex-wrap items-center justify-center gap-2">
            <Button data-slot="stage-demo-button" disabled={demoRunning} onClick={() => void handleRunDemo()}>
              {demoRunning ? <Spinner className="size-3.5" /> : <Icon name="Sparkles" />}
              {demoRunning ? '正在创建示例…' : '创建并启动协作示例'}
            </Button>
            <Button
              variant="outline"
              data-slot="stage-connect-agent-button"
              onClick={() => setDiagnosticsOpen((open) => !open)}
            >
              <Icon name="Code" />
              连接已有 Agent
            </Button>
            <Button
              variant="ghost"
              data-slot="stage-create-env-button"
              onClick={() => void hostEnvApi.openOverlay({ kind: 'create-env' })}
            >
              <Icon name="Plus" />
              自定义新建环境
            </Button>
          </div>
          {effectiveDemoError && (
            <Alert variant="destructive" data-slot="stage-demo-error" className="max-w-[520px] text-left">
              <Icon name="AlertTriangle" />
              <AlertTitle>协作示例未能启动</AlertTitle>
              <AlertDescription className="w-full">
                <span>{effectiveDemoError}</span>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  className="mt-1.5"
                  onClick={() => void handleRunDemo()}
                >
                  重试示例
                </Button>
              </AlertDescription>
            </Alert>
          )}
          {diagnosticsOpen && (
            <AgentConnectionDiagnosticsCard
              demoCompleted={Boolean(effectiveDemoResult)}
              onClose={() => setDiagnosticsOpen(false)}
            />
          )}
        </div>
      )}
      {stageState === 'no-selection' && (
        <div className="flex w-full max-w-[600px] flex-col items-center gap-3">
          <div className="flex flex-wrap items-center justify-center gap-2">
            <Button
              data-slot="stage-create-env-button"
              onClick={() => void hostEnvApi.openOverlay({ kind: 'create-env' })}
            >
              <Icon name="Plus" />
              新建环境
            </Button>
            <Button
              variant="outline"
              data-slot="stage-connect-agent-button"
              onClick={() => setDiagnosticsOpen((open) => !open)}
            >
              <Icon name="Code" />
              连接已有 Agent
            </Button>
          </div>
          {diagnosticsOpen && (
            <AgentConnectionDiagnosticsCard
              demoCompleted={Boolean(effectiveDemoResult)}
              onClose={() => setDiagnosticsOpen(false)}
            />
          )}
        </div>
      )}
      {stageState === 'running' && current && !locked && (
        <Button onClick={() => onTabCreate(current.id, activeSpaceId)}>
          <Icon name="Plus" />
          新建标签页
        </Button>
      )}
      {(stageState === 'stopped' || stageState === 'dormant') && current && (
        <StoppedEnvActions
          current={current}
          isPinned={isPinned}
          isDemoTarget={isDemoTarget}
          effectiveDemoError={effectiveDemoError}
          onStart={onStart}
          onTogglePin={onTogglePin}
          onRunDemo={() => void handleRunDemo()}
          onClearDemoError={() => {
            setDemoError(null);
            environmentActions.clearDemoError();
          }}
        />
      )}
    </Empty>
  );
}

export function SimulatedViewportBackdrop({
  container,
  layout,
  roundedOuter = true,
  onReset,
}: {
  container: ViewportRect;
  layout: SimulatedPageLayout;
  roundedOuter?: boolean;
  onReset?: () => void;
}) {
  if (!layout.emulated || layout.preset === 'auto') return null;
  const spec = VIEWPORT_PRESET_SPECS[layout.preset];
  const relLeft = layout.bounds.x - container.x;
  const relTop = layout.bounds.y - container.y;
  const scalePct = Math.round(layout.scale * 100);
  const pillCenterX = relLeft + layout.bounds.width / 2;
  const pillTop = Math.max(8, relTop - 32);

  return (
    <div
      data-slot="viewport-canvas"
      style={{
        left: container.x,
        top: container.y,
        width: container.width,
        height: container.height,
      }}
      className={cn(
        'absolute overflow-hidden bg-surface-recessed select-none',
        'bg-[radial-gradient(color-mix(in_srgb,var(--border-heavy)_42%,transparent)_1px,transparent_1px)] [background-size:16px_16px]',
        roundedOuter && 'rounded-[var(--shell-stage-radius)]',
      )}
    >
      <div
        data-slot="viewport-pill"
        style={{ left: pillCenterX, top: pillTop }}
        className="absolute z-10 flex h-6 max-w-[calc(100%-16px)] -translate-x-1/2 items-center gap-1.5 rounded-full border border-border-strong bg-popover pr-1 pl-2.5 text-[length:var(--font-size-micro)] text-foreground"
      >
        <Icon name={spec.icon} className="size-3.5 shrink-0 text-[var(--theme-accent)]" />
        <span className="truncate font-medium">{spec.label}</span>
        <span className="shrink-0 font-mono text-muted-foreground tabular-nums">
          {layout.logicalWidth} × {layout.logicalHeight}
        </span>
        {scalePct < 100 && (
          <span
            data-slot="viewport-scale"
            className="shrink-0 rounded-full bg-surface-fog px-1.5 py-px font-mono text-[10px] text-muted-foreground tabular-nums"
          >
            {scalePct}%
          </span>
        )}
        {onReset && (
          <button
            type="button"
            data-slot="viewport-reset"
            aria-label="还原自适应视口"
            title="还原自适应工作区"
            onClick={onReset}
            className="flex size-4 shrink-0 items-center justify-center rounded-full text-subtle-foreground transition-colors hover:bg-surface-hover hover:text-foreground outline-none focus-visible:border focus-visible:border-focus"
          >
            <Icon name="X" className="size-3" />
          </button>
        )}
      </div>
      <div
        aria-hidden
        data-slot="viewport-frame"
        style={{
          left: relLeft,
          top: relTop,
          width: layout.bounds.width,
          height: layout.bounds.height,
        }}
        className="pointer-events-none absolute rounded-[8px] bg-background ring-1 ring-border-heavy [box-shadow:var(--elevation-popover)]"
      />
    </div>
  );
}

/**
 * 链接悬停预览胶囊已提升至 `TooltipHost` 原生顶层窗口（`tooltip-root.tsx`）统一渲染并脱敏，
 * 避免被原生 `WebContentsView` 遮挡，此处保留空实现以免主窗 DOM 重复绘制。
 */
export function TargetUrlPreviewPill(_props: { url: string }) {
  return null;
}
