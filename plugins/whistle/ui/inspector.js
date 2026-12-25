/**
 * 随页代理与实时抓包重放检查器面板（inspectorTab）。
 * 自适应 Wave 2A 底部宽屏检查器（双栏布局）与右侧窄抽屉（单栏堆叠）。
 */
import { createIntentForms } from './intent-forms.js';

export function createInspectorViews(ctx) {
  const {
    h,
    React,
    rpc,
    Badge,
    Button,
    Collapsible,
    CollapsibleContent,
    CollapsibleTrigger,
    Icon,
    IconButton,
    Input,
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
    StatusDot,
    Switch,
    Tabs,
    TabsContent,
    TabsList,
    TabsTrigger,
    cardSurfaceClass,
    cn,
    TRAFFIC_TYPES,
    errorMessage,
    notifySuccess,
    notifyError,
    notifyInfo,
    copyText,
    loopbackPortOf,
    isImeEvent,
    statusToneClass,
    formatMs,
    shortUrlPath,
    activeIntentGroups,
    useSignalTick,
    useInstances,
    useAgentControls,
    ConfirmDialog,
    NewInstanceFormButton,
    RuleMatchResultView,
    ReplayDiffView,
    QuickMockForm,
  } = ctx;
  const { useEffect, useRef, useState } = React;
  const { MultiEnvBadge, EnsureBoundButton, PatchTrafficForm, ChaosFaultForm } = createIntentForms(ctx);

  const WIDE_BREAKPOINT_PX = 680;

  function renderRulesErrorBanner(alive, message) {
    if (!alive || !message) return null;
    return h(
      'div',
      {
        role: 'alert',
        className:
          'rounded-[var(--radius-sm)] border border-danger-border/40 bg-danger-soft px-2.5 py-1.5 text-[11px] text-danger-text',
      },
      `规则读取失败：${message}`,
    );
  }

  function resolveBoundInstance(instances, environments, environmentId) {
    if (!environmentId) return null;
    const currentEnv = environments.find((env) => env.id === environmentId) ?? null;
    const boundPort = loopbackPortOf(currentEnv?.proxy);
    if (boundPort) return instances.find((item) => item.port === boundPort) ?? null;
    return currentEnv ? null : (instances.find((item) => item.environmentId === environmentId) ?? null);
  }

  function renderInspectorStatusCard({
    bound,
    environmentId,
    httpsEnabled,
    rulesEnabled,
    toggling,
    busy,
    rulesError,
    activeIntents,
    openPluginPage,
    toggleHttps,
    toggleAllRules,
    run,
    onRequestClearIntents,
  }) {
    return h(
      'div',
      { className: cn(cardSurfaceClass, 'flex flex-col gap-2.5 p-3') },
      h(
        'div',
        { className: 'flex items-center gap-1.5' },
        h(StatusDot, { tone: bound.alive ? 'success' : 'warning' }),
        h('span', { className: 'truncate font-medium text-foreground' }, bound.storage),
        h('span', { className: 'font-mono text-muted-foreground tabular-nums' }, `:${bound.port}`),
        h(
          Badge,
          { variant: bound.alive ? 'success' : 'outline', className: 'shrink-0' },
          bound.alive ? '运行中' : '已停止',
        ),
        Array.isArray(bound.environments) && bound.environments.length >= 2
          ? h(MultiEnvBadge, { instance: bound })
          : null,
        h(
          Button,
          {
            size: 'xs',
            variant: 'outline',
            className: 'ml-auto shrink-0',
            onClick: () => openPluginPage?.('proxy'),
          },
          h(Icon, { name: 'ExternalLink', className: 'size-3' }),
          '工作台',
        ),
      ),
      bound.alive
        ? h(
            'div',
            { className: 'flex items-center justify-between gap-2 border-t border-border pt-2' },
            h(
              'label',
              { className: 'flex items-center gap-1.5 text-[11px] text-foreground' },
              h(Switch, {
                size: 'sm',
                checked: httpsEnabled,
                disabled: toggling,
                onCheckedChange: (v) => void toggleHttps(v),
              }),
              h('span', null, 'HTTPS 解密'),
            ),
            h(
              'label',
              { className: 'flex items-center gap-1.5 text-[11px] text-foreground' },
              h(Switch, {
                size: 'sm',
                checked: rulesEnabled,
                disabled: toggling,
                onCheckedChange: (v) => void toggleAllRules(v),
              }),
              h('span', null, '全局规则'),
            ),
          )
        : null,
      h(
        'div',
        { className: 'grid grid-cols-3 gap-1.5' },
        bound.alive
          ? h(
              React.Fragment,
              null,
              h(
                Button,
                {
                  size: 'xs',
                  variant: 'outline',
                  className: 'w-full not-italic',
                  disabled: busy,
                  onClick: () => void run(() => rpc.call('open', { environmentId }), '打开 Web UI 失败'),
                },
                h(Icon, { name: 'ExternalLink', className: 'size-3' }),
                'Web UI',
              ),
              h(
                Button,
                {
                  size: 'xs',
                  variant: 'outline',
                  className: 'w-full',
                  disabled: busy,
                  onClick: () =>
                    void run(
                      () => rpc.call('clearDnsCache', { storage: bound.storage }),
                      '清理 DNS 缓存失败',
                      'DNS 缓存已清理',
                    ),
                },
                '清 DNS',
              ),
              h(
                Button,
                {
                  size: 'xs',
                  variant: 'outline',
                  className: 'w-full',
                  disabled: busy,
                  onClick: () =>
                    void run(() => rpc.call('stop', { storage: bound.storage }), '停止实例失败', '实例已停止'),
                },
                '停止',
              ),
            )
          : h(
              Button,
              {
                size: 'xs',
                className: 'col-span-3 w-full',
                disabled: busy,
                onClick: () =>
                  void run(() => rpc.call('start', { storage: bound.storage }), '启动实例失败', '实例已启动'),
              },
              h(Icon, { name: 'Play', className: 'size-3' }),
              '启动实例',
            ),
      ),
      renderRulesErrorBanner(bound.alive, rulesError),
      activeIntents.length > 0
        ? h(
            'div',
            {
              className:
                'flex items-center justify-between gap-2 rounded-[var(--radius-sm)] border border-[var(--warning)]/35 bg-[var(--warning-soft)] px-2.5 py-1.5 text-[11px]',
            },
            h(
              'span',
              { className: 'min-w-0 truncate text-foreground' },
              `临时调试 (${activeIntents.length})：${activeIntents.map((g) => g.name).join('、')}`,
            ),
            h(
              Button,
              {
                size: 'xs',
                variant: 'destructive',
                className: 'shrink-0',
                disabled: busy,
                onClick: onRequestClearIntents,
              },
              '一键清空',
            ),
          )
        : null,
    );
  }

  function renderInspectorTrafficPanel({
    isWide,
    liveEntries,
    busy,
    subUrl,
    setSubUrl,
    trafficType,
    setTrafficType,
    trafficError,
    setTrafficError,
    setTrafficNonce,
    expandedId,
    setExpandedId,
    replayMap,
    replayingId,
    doCaptureLink,
    doReplay,
    doCopyCurl,
  }) {
    return h(
      'div',
      { className: cn(isWide ? cn(cardSurfaceClass, 'flex min-h-0 flex-col gap-2 p-3') : 'flex flex-col gap-2') },
      h(
        'div',
        { className: 'flex items-center justify-between gap-1.5' },
        h(
          'span',
          { className: 'text-[11px] font-medium text-muted-foreground tabular-nums' },
          `最近抓包（${liveEntries.length}）`,
        ),
        h(
          'div',
          { className: 'flex items-center gap-1' },
          h(
            Button,
            {
              size: 'xs',
              variant: 'outline',
              disabled: busy || liveEntries.length === 0,
              onClick: () => void doCaptureLink(),
            },
            '生成排障链接',
          ),
          h(
            IconButton,
            {
              size: 'icon-xs',
              title: '刷新抓包',
              'aria-label': '刷新抓包',
              onClick: () => setTrafficNonce((n) => n + 1),
            },
            h(Icon, { name: 'Refresh', className: 'size-3.5' }),
          ),
        ),
      ),
      h(
        'div',
        { className: 'flex items-center gap-1.5' },
        h(Input, {
          value: subUrl,
          onChange: (e) => setSubUrl(e.target.value),
          onKeyDown: (e) => {
            if (isImeEvent(e)) return;
            if (e.key === 'Escape' && subUrl) {
              e.preventDefault();
              setSubUrl('');
            }
          },
          placeholder: '过滤 URL / 路径…',
          className: 'min-w-0 flex-1 text-xs',
        }),
        h(
          Select,
          { value: trafficType, onValueChange: setTrafficType },
          h(
            SelectTrigger,
            { className: 'w-24 shrink-0' },
            h(SelectValue, null, (v) => (v === 'ALL' ? '全部' : v)),
          ),
          h(
            SelectContent,
            null,
            ...TRAFFIC_TYPES.map((tp) => h(SelectItem, { key: tp, value: tp }, tp === 'ALL' ? '全部' : tp)),
          ),
        ),
      ),
      trafficError
        ? h(
            'div',
            {
              className:
                'flex items-center justify-between gap-2 rounded-[var(--radius-sm)] border border-danger-border/40 bg-danger-soft px-2.5 py-1.5 text-[11px] text-danger-text',
            },
            h('span', { className: 'min-w-0 flex-1 truncate' }, `读取抓包失败：${trafficError}`),
            h(
              Button,
              {
                size: 'xs',
                variant: 'outline',
                onClick: () => {
                  setTrafficError('');
                  setTrafficNonce((n) => n + 1);
                },
              },
              '重试',
            ),
          )
        : null,
      liveEntries.length === 0
        ? h(
            'p',
            { className: 'py-3 text-center text-[11px] text-muted-foreground' },
            '暂无匹配抓包记录，浏览页面后点刷新查看。',
          )
        : h(
            'div',
            {
              className: cn('flex flex-col gap-1.5 overflow-y-auto pr-0.5', isWide ? 'max-h-[340px]' : 'max-h-72'),
            },
            ...liveEntries.map((entry) => {
              const isOpen = expandedId === entry.entryId;
              const matchedCount = Array.isArray(entry.matchedRules) ? entry.matchedRules.length : 0;
              const replayRes = replayMap[entry.entryId];
              return h(
                'div',
                {
                  key: entry.entryId,
                  className: cn(
                    'flex flex-col gap-1.5 rounded-[var(--radius-md)] border border-border bg-sheet-inset px-2.5 py-2',
                    isOpen && 'bg-surface-selected',
                  ),
                },
                h(
                  'div',
                  { className: 'flex w-full items-center gap-1' },
                  h(
                    'button',
                    {
                      type: 'button',
                      onClick: () => setExpandedId(isOpen ? null : entry.entryId),
                      className: 'flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left outline-none',
                    },
                    h(
                      'span',
                      {
                        className: cn(
                          'w-8 shrink-0 font-mono text-[11px] font-semibold tabular-nums',
                          statusToneClass(entry.status),
                        ),
                      },
                      entry.status ?? '—',
                    ),
                    h(
                      'span',
                      {
                        className: 'shrink-0 font-mono text-[length:var(--font-size-micro)] text-muted-foreground',
                      },
                      entry.method || 'GET',
                    ),
                    h(
                      'span',
                      {
                        className: 'min-w-0 flex-1 truncate font-mono text-[11px] text-foreground',
                        title: entry.url,
                      },
                      shortUrlPath(entry.url),
                    ),
                    matchedCount > 0
                      ? h(
                          Badge,
                          {
                            variant: 'info',
                            className: 'h-[18px] shrink-0 px-1.5 text-[length:var(--font-size-micro)]',
                          },
                          `${matchedCount} 规则`,
                        )
                      : null,
                    h(
                      'span',
                      {
                        className:
                          'shrink-0 font-mono text-[length:var(--font-size-micro)] text-muted-foreground tabular-nums',
                      },
                      formatMs(entry.timings?.total),
                    ),
                  ),
                  h(
                    IconButton,
                    {
                      size: 'icon-xs',
                      variant: 'ghost',
                      title: '复制 URL',
                      'aria-label': '复制 URL',
                      className: 'shrink-0',
                      onClick: () => void copyText(entry.url, 'URL'),
                    },
                    h(Icon, { name: 'Copy', className: 'size-3' }),
                  ),
                ),
                isOpen
                  ? h(
                      'div',
                      { className: 'flex flex-col gap-2 border-t border-border pt-2' },
                      h(
                        'div',
                        {
                          className: 'break-all font-mono text-[length:var(--font-size-micro)] text-muted-foreground',
                        },
                        entry.url,
                      ),
                      matchedCount > 0
                        ? h(
                            'div',
                            { className: 'flex flex-wrap gap-1' },
                            ...entry.matchedRules.map((mr, i) =>
                              h(
                                Badge,
                                {
                                  key: `${entry.entryId}-mr-${i}-${mr.protocol}`,
                                  variant: 'outline',
                                  className: 'max-w-full justify-start text-[length:var(--font-size-micro)]',
                                  title: `${mr.protocol} · ${mr.matcher || mr.raw}`,
                                },
                                h(
                                  'span',
                                  { className: 'min-w-0 truncate' },
                                  `${mr.protocol} · ${mr.matcher || mr.raw}`,
                                ),
                              ),
                            ),
                          )
                        : null,
                      h(
                        'div',
                        { className: 'flex flex-wrap items-center gap-1.5' },
                        h(
                          Button,
                          {
                            size: 'xs',
                            variant: 'outline',
                            disabled: replayingId === entry.entryId,
                            onClick: () => void doReplay(entry),
                          },
                          h(Icon, { name: 'RotateClockwise', className: 'size-3' }),
                          replayingId === entry.entryId ? '重放中…' : '重放并 Diff',
                        ),
                        h(
                          Button,
                          { size: 'xs', variant: 'ghost', onClick: () => void doCopyCurl(entry) },
                          h(Icon, { name: 'Copy', className: 'size-3' }),
                          '复制脱敏 cURL',
                        ),
                      ),
                      replayRes ? h(ReplayDiffView, { replayRes }) : null,
                    )
                  : null,
              );
            }),
          ),
    );
  }

  // ── 3. 随页抓包与规则检查器 inspectorTab ──────────────────────────────────
  function WhistleInspectorTab({ environmentId, url, openPluginPage }) {
    const rootRef = useRef(null);
    const [isWide, setIsWide] = useState(false);

    useEffect(() => {
      const node = rootRef.current;
      if (!node || typeof ResizeObserver === 'undefined') return;
      const observer = new ResizeObserver((entries) => {
        const nextWidth = entries[0]?.contentRect?.width ?? 0;
        if (nextWidth > 0) setIsWide(nextWidth >= WIDE_BREAKPOINT_PX);
      });
      observer.observe(node);
      return () => observer.disconnect();
    }, []);

    const signalTick = useSignalTick();
    const { instances, environments, busy, reload, run } = useInstances(signalTick);
    const [rulesView, setRulesView] = useState(null);
    const [rulesError, setRulesError] = useState('');
    const [debugOpen, setDebugOpen] = useState(false);
    const [debugTab, setDebugTab] = useState('mock');
    const [subUrl, setSubUrl] = useState('');
    const [trafficType, setTrafficType] = useState('ALL');
    const [entries, setEntries] = useState([]);
    const [trafficError, setTrafficError] = useState('');
    const [trafficNonce, setTrafficNonce] = useState(0);
    const [expandedId, setExpandedId] = useState(null);
    const [replayMap, setReplayMap] = useState({});
    const [replayingId, setReplayingId] = useState(null);
    const [testUrl, setTestUrl] = useState('');
    const [testResult, setTestResult] = useState(null);
    const [confirmClearIntents, setConfirmClearIntents] = useState(false);

    const bound = resolveBoundInstance(instances, environments, environmentId);
    const { httpsEnabled, rulesEnabled, toggling, toggleHttps, toggleAllRules } = useAgentControls(
      bound?.storage,
      Boolean(bound?.alive),
      signalTick,
    );

    useEffect(() => {
      if (!bound?.storage || !bound?.alive) return;
      let cancelled = false;
      rpc
        .call('rules', { storage: bound.storage })
        .then((res) => {
          if (!cancelled) {
            setRulesView(res);
            setRulesError('');
          }
        })
        .catch((err) => {
          if (!cancelled) {
            setRulesView(null);
            setRulesError(errorMessage(err));
          }
        });
      return () => {
        cancelled = true;
      };
    }, [bound?.storage, bound?.alive, signalTick]);

    useEffect(() => {
      if (!bound?.storage || !bound?.alive) return;
      let cancelled = false;
      rpc
        .call('traffic', {
          storage: bound.storage,
          latest: true,
          count: 30,
          ...(subUrl.trim() ? { subUrl: subUrl.trim() } : {}),
          ...(trafficType !== 'ALL' ? { type: trafficType } : {}),
        })
        .then((res) => {
          if (cancelled) return;
          setEntries(Array.isArray(res?.entries) ? [...res.entries].reverse() : []);
          setTrafficError('');
        })
        .catch((err) => {
          if (!cancelled) {
            setEntries([]);
            setTrafficError(errorMessage(err));
          }
        });
      return () => {
        cancelled = true;
      };
    }, [bound?.storage, bound?.alive, subUrl, trafficType, trafficNonce, signalTick]);

    const groups = bound?.alive && Array.isArray(rulesView?.rules) ? rulesView.rules : [];
    const activeIntents = activeIntentGroups(groups);
    const liveEntries = bound?.alive ? entries : [];

    const bindInstance = async (inst) => {
      if (!environmentId) return;
      if (!inst.alive) {
        const started = await run(() => rpc.call('start', { storage: inst.storage }), '启动实例失败');
        if (!started) return;
      }
      await run(
        () => rpc.call('bind', { storage: inst.storage, environmentId }),
        '绑定环境失败',
        `已绑定 ${inst.storage}`,
      );
    };

    const doReplay = async (entry) => {
      if (!bound?.storage || replayingId) return;
      setReplayingId(entry.entryId);
      setExpandedId(entry.entryId);
      try {
        const res = await rpc.call('replay', {
          storage: bound.storage,
          reqId: entry.entryId,
          diff: true,
        });
        setReplayMap((prev) => ({ ...prev, [entry.entryId]: res }));
        notifySuccess('重放完成', `原 ${res.original?.status ?? '—'} → 新 ${res.replayed?.status ?? '—'}`);
      } catch (err) {
        notifyError('重放请求失败', err);
      } finally {
        setReplayingId(null);
      }
    };

    const doCopyCurl = async (entry) => {
      if (!bound?.storage) return;
      try {
        const res = await rpc.call('toCurl', { storage: bound.storage, reqId: entry.entryId });
        await copyText(res.curl, '脱敏 cURL');
      } catch (err) {
        notifyError('生成 cURL 失败', err);
      }
    };

    const doCaptureLink = async () => {
      if (!bound?.storage) return;
      const res = await run(
        () =>
          rpc.call('captureLink', {
            storage: bound.storage,
            environmentId,
            open: true,
            ...(subUrl.trim() ? { subUrl: subUrl.trim() } : {}),
            ...(trafficType !== 'ALL' ? { type: trafficType } : {}),
          }),
        '生成排障链接失败',
      );
      if (res?.url) {
        await copyText(res.url, '排障直达链接');
      }
    };

    const doRuleTest = async () => {
      if (!bound?.storage) return;
      const target = testUrl.trim() || url;
      if (!target) {
        notifyInfo('请先输入要测试的 URL');
        return;
      }
      try {
        const res = await rpc.call('ruleTest', { storage: bound.storage, url: target });
        setTestResult(res);
      } catch (err) {
        notifyError('规则命中测试失败', err);
      }
    };

    if (!environmentId) {
      return h(
        'div',
        { ref: rootRef, className: 'p-3 text-xs text-muted-foreground', 'data-slot': 'whistle-inspector' },
        '先选择一个环境。',
      );
    }

    if (!bound) {
      return h(
        'div',
        {
          ref: rootRef,
          className: cn(
            'text-xs',
            isWide ? 'grid grid-cols-[minmax(280px,360px)_minmax(0,1fr)] gap-3' : 'flex flex-col gap-2.5',
          ),
          'data-slot': 'whistle-inspector',
          'data-layout': isWide ? 'wide' : 'narrow',
        },
        h(
          'div',
          { className: cn(cardSurfaceClass, 'flex flex-col gap-2.5 p-3') },
          h(
            'div',
            { className: 'flex items-center gap-1.5 font-medium text-foreground' },
            h(Icon, { name: 'Globe', className: 'size-3.5 text-muted-foreground' }),
            h('span', null, '当前环境未绑定 Whistle 实例'),
          ),
          h(
            'p',
            { className: 'text-[11px] leading-relaxed text-muted-foreground' },
            '绑定后即可在此查看实时抓包、重放 Diff 与规则命中诊断。',
          ),
          h(
            'div',
            { className: 'flex flex-wrap items-center gap-1.5' },
            h(EnsureBoundButton, { environmentId, busy, run, compact: true, onBound: reload }),
            h(NewInstanceFormButton, {
              environments,
              busy,
              run,
              defaultBindEnvId: environmentId,
              compact: true,
              variant: 'outline',
              triggerLabel: '新建并绑定',
            }),
            h(Button, { size: 'xs', variant: 'outline', onClick: () => openPluginPage?.('proxy') }, '打开代理工作台'),
          ),
        ),
        instances.length > 0
          ? h(
              'div',
              { className: 'flex flex-col gap-1.5' },
              h('span', { className: 'text-[11px] font-medium text-muted-foreground' }, '快捷绑定已有实例：'),
              h(
                'div',
                { className: cn('grid gap-1.5', isWide ? 'grid-cols-2' : 'grid-cols-1') },
                ...instances.slice(0, 6).map((inst) =>
                  h(
                    'div',
                    {
                      key: inst.storage,
                      className: cn(cardSurfaceClass, 'flex items-center justify-between gap-2 px-2.5 py-2'),
                    },
                    h(
                      'div',
                      { className: 'flex min-w-0 items-center gap-1.5' },
                      h(StatusDot, { tone: inst.alive ? 'success' : 'warning' }),
                      h('span', { className: 'truncate font-mono text-foreground' }, `${inst.storage} :${inst.port}`),
                    ),
                    h(
                      Button,
                      { size: 'xs', variant: 'outline', disabled: busy, onClick: () => void bindInstance(inst) },
                      inst.alive ? '绑定' : '启动并绑定',
                    ),
                  ),
                ),
              ),
            )
          : null,
      );
    }

    const statusCard = renderInspectorStatusCard({
      bound,
      environmentId,
      httpsEnabled,
      rulesEnabled,
      toggling,
      busy,
      rulesError,
      activeIntents,
      openPluginPage,
      toggleHttps,
      toggleAllRules,
      run,
      onRequestClearIntents: () => setConfirmClearIntents(true),
    });

    const quickDebugCard = bound.alive
      ? h(
          Collapsible,
          { open: debugOpen, onOpenChange: setDebugOpen },
          h(
            CollapsibleTrigger,
            { render: h(Button, { size: 'xs', variant: 'outline', className: 'w-full justify-between' }) },
            h(
              'span',
              { className: 'flex items-center gap-1.5' },
              h(Icon, { name: 'Zap', className: 'size-3' }),
              '快捷 Mock / 故障注入',
            ),
            h(Icon, { name: debugOpen ? 'ChevronDown' : 'ChevronRight', className: 'size-3.5' }),
          ),
          h(
            CollapsibleContent,
            { className: 'pt-2' },
            h(
              'div',
              { className: cn(cardSurfaceClass, 'flex flex-col gap-2 p-2.5') },
              h(
                Tabs,
                { value: debugTab, onValueChange: setDebugTab },
                h(
                  TabsList,
                  { className: 'w-full' },
                  h(TabsTrigger, { value: 'mock', className: 'text-xs' }, '快速 Mock'),
                  h(TabsTrigger, { value: 'fault', className: 'text-xs' }, '弱网 / 故障'),
                  h(TabsTrigger, { value: 'patch', className: 'text-xs' }, '局部 Patch'),
                ),
                h(
                  TabsContent,
                  { value: 'mock', className: 'pt-2' },
                  h(QuickMockForm, { storage: bound.storage, defaultUrl: url, compact: true, onDone: reload }),
                ),
                h(
                  TabsContent,
                  { value: 'fault', className: 'pt-2' },
                  h(ChaosFaultForm, { storage: bound.storage, defaultUrl: url, compact: true, onDone: reload }),
                ),
                h(
                  TabsContent,
                  { value: 'patch', className: 'pt-2' },
                  h(PatchTrafficForm, { storage: bound.storage, defaultUrl: url, compact: true, onDone: reload }),
                ),
              ),
            ),
          ),
        )
      : null;

    const ruleTestCard = bound.alive
      ? h(
          'div',
          { className: cn(cardSurfaceClass, 'flex flex-col gap-2 p-3') },
          h(
            'div',
            { className: 'flex items-center justify-between gap-2' },
            h('span', { className: 'text-[11px] font-medium text-muted-foreground' }, '快捷规则命中测试'),
            url ? h(Button, { size: 'xs', variant: 'ghost', onClick: () => setTestUrl(url) }, '填入当前页') : null,
          ),
          h(
            'div',
            { className: 'flex items-center gap-1.5' },
            h(Input, {
              value: testUrl,
              onChange: (e) => setTestUrl(e.target.value),
              onKeyDown: (e) => {
                if (isImeEvent(e)) return;
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void doRuleTest();
                }
              },
              placeholder: url || 'https://api.example.com/v1/user',
              className: 'min-w-0 flex-1 font-mono text-xs',
            }),
            h(Button, { size: 'xs', variant: 'outline', onClick: () => void doRuleTest() }, '测试'),
          ),
          testResult ? h(RuleMatchResultView, { result: testResult }) : null,
        )
      : null;

    const trafficPanel = bound.alive
      ? renderInspectorTrafficPanel({
          isWide,
          liveEntries,
          busy,
          subUrl,
          setSubUrl,
          trafficType,
          setTrafficType,
          trafficError,
          setTrafficError,
          setTrafficNonce,
          expandedId,
          setExpandedId,
          replayMap,
          replayingId,
          doCaptureLink,
          doReplay,
          doCopyCurl,
        })
      : null;

    const clearIntentsDialog = h(ConfirmDialog, {
      open: confirmClearIntents,
      onOpenChange: setConfirmClearIntents,
      title: '清空临时调试规则？',
      description:
        '将停用并清空 warren-mock / warren-fault / warren-local / warren-patch 受控规则组及其临时 warren-mock-* / warren-patch-* Values（不触碰自定义 Values）。',
      confirmLabel: '确认清空',
      busy,
      onConfirm: async () => {
        if (!bound?.storage) return;
        await run(
          () => rpc.call('clearIntents', { storage: bound.storage, removeValues: true }),
          '清空临时调试规则失败',
          '已清空临时调试规则',
        );
      },
    });

    if (isWide) {
      return h(
        'div',
        {
          ref: rootRef,
          className: 'grid grid-cols-[minmax(280px,336px)_minmax(0,1fr)] items-start gap-3 pb-4 text-xs',
          'data-slot': 'whistle-inspector',
          'data-layout': 'wide',
        },
        h('div', { className: 'flex min-w-0 flex-col gap-2.5' }, statusCard, ruleTestCard, quickDebugCard),
        h('div', { className: 'min-w-0' }, trafficPanel),
        clearIntentsDialog,
      );
    }

    return h(
      'div',
      {
        ref: rootRef,
        className: 'flex flex-col gap-3 pb-10 text-xs',
        'data-slot': 'whistle-inspector',
        'data-layout': 'narrow',
      },
      statusCard,
      quickDebugCard,
      trafficPanel,
      ruleTestCard,
      clearIntentsDialog,
    );
  }

  return { WhistleInspectorTab };
}
