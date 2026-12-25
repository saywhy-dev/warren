/**
 * 全屏 Whistle 代理工作台（railPage，对齐 Wave 1 缎面外壳与 07 屏布局）
 * 与 Whistle 使用说明设置分节（settingsSection）。
 */
export function createProxyPageViews(ctx, tabs) {
  const {
    h,
    React,
    rpc,
    shell,
    Badge,
    Button,
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
    Empty,
    EmptyDescription,
    EmptyHeader,
    EmptyMedia,
    EmptyTitle,
    Icon,
    PluginBrandGlyph,
    StatusDot,
    Tabs,
    TabsContent,
    TabsList,
    TabsTrigger,
    cardSurfaceClass,
    cn,
    BIND_NONE,
    activeIntentGroups,
    envStatusMeta,
    loopbackPortOf,
    createDirtyGuard,
    DirtyGuardDialog,
    newInstanceFormRequest,
    notifyError,
    notifySuccess,
    useSignalTick,
    useInstances,
    useAgentControls,
    ConfirmDialog,
    NewInstanceFormButton,
  } = ctx;
  const { useCallback, useRef, useState } = React;
  const { RulesTab, ValuesTab, PresetsTab, TrafficTab, DoctorTab } = tabs;

  // ── 5. 全屏代理工作台 railPage ────────────────────────────────────────────
  function ProxyPage() {
    const signalTick = useSignalTick();
    const [manualTick, setManualTick] = useState(0);
    const combinedTick = signalTick + manualTick;

    const { instances, environments, w2, error, busy, reload, run } = useInstances(combinedTick);
    const [selectedStorage, setSelectedStorage] = useState('');
    const [activeTab, setActiveTab] = useState('rules');
    const [deleteTarget, setDeleteTarget] = useState(null);
    const [confirmClearIntents, setConfirmClearIntents] = useState(false);
    const [creatingInstance, setCreatingInstance] = useState(false);
    const dirtyTabsRef = useRef({ rules: false, values: false, presets: false });
    const [dirtyGuard] = useState(() =>
      createDirtyGuard('当前标签页存在未保存的规则或参数草稿，切换后草稿将被丢弃，确定继续吗？'),
    );

    const setTabDirty = useCallback(
      (tabKey, dirty) => {
        dirtyTabsRef.current = { ...dirtyTabsRef.current, [tabKey]: Boolean(dirty) };
        dirtyGuard.setDirty(Object.values(dirtyTabsRef.current).some(Boolean));
      },
      [dirtyGuard],
    );
    const handleRulesDirty = useCallback((d) => setTabDirty('rules', d), [setTabDirty]);
    const handleValuesDirty = useCallback((d) => setTabDirty('values', d), [setTabDirty]);
    const handlePresetsDirty = useCallback((d) => setTabDirty('presets', d), [setTabDirty]);

    const selectInstance = (storage) => {
      if (storage === (instances.find((item) => item.storage === selectedStorage) ?? instances[0])?.storage) return;
      dirtyGuard.run(() => {
        dirtyTabsRef.current = { rules: false, values: false, presets: false };
        setSelectedStorage(storage);
      }, '当前实例存在未保存的规则或数据草稿，切换实例将丢弃草稿，确定继续吗？');
    };

    const selectTab = (nextTab) => {
      if (nextTab === activeTab) return;
      dirtyGuard.run(() => {
        dirtyTabsRef.current = { rules: false, values: false, presets: false };
        setActiveTab(nextTab);
      });
    };

    const switchToCreatedInstance = (created) => {
      if (!created?.storage) return;
      dirtyGuard.run(() => {
        dirtyTabsRef.current = { rules: false, values: false, presets: false };
        dirtyGuard.setDirty(false);
        setSelectedStorage(created.storage);
      }, '当前实例存在未保存的规则或数据草稿，切换到新建实例将丢弃草稿，确定继续吗？');
    };

    const current = instances.find((item) => item.storage === selectedStorage) ?? instances[0] ?? null;
    const { httpsEnabled, rulesEnabled, toggling, toggleHttps, toggleAllRules, refreshStatus } = useAgentControls(
      current?.storage,
      Boolean(current?.alive),
      combinedTick,
    );

    const currentRules = current?.alive && Array.isArray(current.rules) ? current.rules : [];
    const enabledRuleCount = currentRules.filter((grp) => Boolean(grp.selected)).length;
    const activeIntents = activeIntentGroups(currentRules);

    const boundEnvs = current ? environments.filter((env) => loopbackPortOf(env.proxy) === current.port) : [];
    const openEnvId = current?.environmentId || boundEnvs[0]?.id || '';
    const versionText = current?.version ? `whistle@${current.version}` : 'whistle@2.10.15';

    const handleRefreshAll = () => {
      reload();
      refreshStatus();
      setManualTick((t) => t + 1);
    };

    const handleCreateViaForm = async () => {
      if (creatingInstance || busy) return;
      setCreatingInstance(true);
      try {
        const values = await shell.openForm(newInstanceFormRequest({ environments, defaultBindEnvId: '' }));
        if (!values) return;
        const bindTo = values.bindTo === BIND_NONE ? '' : String(values.bindTo || '');
        const result = await run(
          () =>
            rpc.call('fork', {
              storage: String(values.storage || '').trim(),
              hostPattern: String(values.hostPattern || '').trim(),
              targetPort: Number(values.targetPort) || 0,
            }),
          '新建实例失败',
        );
        if (!result) return;
        const created = result.created;
        if (bindTo) {
          await run(() => rpc.call('bind', { storage: created.storage, environmentId: bindTo }), '绑定环境失败');
        }
        notifySuccess(`实例 ${created.storage} 已创建`, `端口 :${created.port}`);
        switchToCreatedInstance(created);
      } catch (err) {
        notifyError('新建实例失败', err);
      } finally {
        setCreatingInstance(false);
      }
    };

    const handleRestartCurrent = async () => {
      if (!current || busy) return;
      await run(
        async () => {
          await rpc.call('stop', { storage: current.storage });
          return rpc.call('start', { storage: current.storage });
        },
        '重启实例失败',
        `实例 ${current.storage} 已重启`,
        `127.0.0.1:${current.port}`,
      );
    };

    return h(
      'div',
      {
        className: 'flex h-full min-h-0 flex-col overflow-hidden bg-canvas text-foreground',
        'data-slot': 'whistle-proxy-page',
      },

      // ── 顶部工作台主头 ────────────────────────────────────────────────────
      h(
        'header',
        {
          className:
            'flex shrink-0 flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-border bg-canvas px-5 py-3',
          'data-slot': 'whistle-header',
        },
        // 左侧：标题 + 实例状态切换胶囊 + HTTPS 状态徽标 + 版本号
        h(
          'div',
          { className: 'flex min-w-0 flex-wrap items-center gap-2.5' },
          h(
            'div',
            { className: 'flex shrink-0 items-center gap-2.5' },
            PluginBrandGlyph
              ? h(PluginBrandGlyph, { pluginId: 'com.warren.whistle', icon: 'Globe', variant: 'chip', size: 28 })
              : h(
                  'span',
                  {
                    'aria-hidden': true,
                    style: { '--brand-hue': 192 },
                    className:
                      'plugin-brand-chip flex size-7 shrink-0 items-center justify-center rounded-[var(--radius-sm)]',
                  },
                  h(Icon, { name: 'Globe', className: 'size-3.5' }),
                ),
            h(
              'h1',
              { className: 'whitespace-nowrap text-[15px] font-semibold tracking-[-0.015em] text-foreground' },
              'Whistle 代理工作台',
            ),
          ),

          // 实例运行状态胶囊 + 多实例下拉切换
          current
            ? h(
                DropdownMenu,
                null,
                h(DropdownMenuTrigger, {
                  render: h(
                    'button',
                    {
                      type: 'button',
                      'data-slot': 'whistle-instance-switcher',
                      'data-storage': current.storage,
                      'data-alive': String(current.alive),
                      title: `当前实例：${current.storage}（点击切换或管理实例）`,
                      className: cn(
                        'inline-flex h-[var(--control-height-compact)] max-w-[300px] cursor-pointer items-center gap-1.5 rounded-full border border-border-strong bg-control px-2.5 text-xs text-foreground outline-none transition-none',
                        'hover:bg-control-hover focus-visible:[box-shadow:0_0_0_1px_var(--border-focus)]',
                      ),
                    },
                    h(StatusDot, { tone: current.alive ? 'success' : 'warning' }),
                    h(
                      'span',
                      { className: 'font-mono text-[11px] tabular-nums text-foreground' },
                      `127.0.0.1:${current.port}`,
                    ),
                    h('span', { className: 'text-subtle-foreground' }, '·'),
                    h(
                      'span',
                      {
                        className: cn(
                          'whitespace-nowrap text-[11px] font-medium',
                          current.alive ? 'text-[var(--success-text)]' : 'text-[var(--warning-text)]',
                        ),
                      },
                      current.alive ? '运行中' : '已停止',
                    ),
                    instances.length > 1
                      ? h(
                          'span',
                          { className: 'max-w-[72px] truncate font-mono text-[11px] text-muted-foreground' },
                          current.storage,
                        )
                      : null,
                    h(Icon, { name: 'ChevronDown', className: 'size-3 shrink-0 text-muted-foreground' }),
                  ),
                }),
                h(
                  DropdownMenuContent,
                  { align: 'start', className: 'w-72' },
                  h(
                    'div',
                    {
                      className:
                        'flex items-center justify-between px-2.5 py-1.5 text-[11px] font-medium text-muted-foreground',
                    },
                    h('span', null, `代理实例 (${instances.length})`),
                    h('span', { className: 'font-mono text-[length:var(--font-size-micro)]' }, current.storage),
                  ),
                  ...instances.map((inst) => {
                    const isSelected = inst.storage === current.storage;
                    const envCount = environments.filter((env) => loopbackPortOf(env.proxy) === inst.port).length;
                    return h(
                      DropdownMenuItem,
                      {
                        key: inst.storage,
                        'data-slot': 'whistle-instance',
                        'data-storage': inst.storage,
                        'data-alive': String(inst.alive),
                        onClick: () => selectInstance(inst.storage),
                      },
                      h(StatusDot, { tone: inst.alive ? 'success' : 'warning' }),
                      h(
                        'div',
                        { className: 'flex min-w-0 flex-1 flex-col gap-0.5' },
                        h(
                          'div',
                          { className: 'flex items-center gap-1.5' },
                          h('span', { className: 'truncate font-mono text-xs font-medium' }, inst.storage),
                          h('span', { className: 'font-mono text-[11px] text-muted-foreground' }, `:${inst.port}`),
                        ),
                        envCount > 0
                          ? h(
                              'span',
                              { className: 'text-[length:var(--font-size-micro)] text-muted-foreground' },
                              `已接入 ${envCount} 个隔离环境`,
                            )
                          : null,
                      ),
                      isSelected ? h(Icon, { name: 'Check', className: 'size-3.5 shrink-0 text-foreground' }) : null,
                    );
                  }),
                  h(DropdownMenuSeparator),
                  h(
                    DropdownMenuItem,
                    { disabled: busy || creatingInstance, onClick: () => void handleCreateViaForm() },
                    h(Icon, { name: 'Plus', className: 'size-3.5' }),
                    '新建代理实例…',
                  ),
                  current.alive
                    ? h(
                        DropdownMenuItem,
                        { disabled: busy || toggling, onClick: () => void toggleAllRules(!rulesEnabled) },
                        h(Icon, { name: 'Sliders', className: 'size-3.5' }),
                        rulesEnabled ? '暂停全局规则' : '启用全局规则',
                      )
                    : null,
                  current.alive
                    ? h(
                        DropdownMenuItem,
                        {
                          disabled: busy,
                          onClick: () =>
                            void run(
                              () => rpc.call('clearDnsCache', { storage: current.storage }),
                              '清理 DNS 缓存失败',
                              'DNS 与本地地址缓存已清理',
                            ),
                        },
                        h(Icon, { name: 'Refresh', className: 'size-3.5' }),
                        '清理 DNS 缓存',
                      )
                    : null,
                  h(DropdownMenuSeparator),
                  h(
                    DropdownMenuItem,
                    {
                      variant: 'destructive',
                      disabled: busy,
                      onClick: () =>
                        dirtyGuard.run(
                          () => setDeleteTarget(current.storage),
                          '当前实例存在未保存的规则或数据草稿，移除实例将丢弃草稿，确定继续吗？',
                        ),
                    },
                    h(Icon, { name: 'Trash', className: 'size-3.5' }),
                    `移除实例 ${current.storage}`,
                  ),
                  w2
                    ? h(
                        'div',
                        {
                          className:
                            'mt-1 truncate border-t border-border px-2.5 pt-1.5 pb-1 font-mono text-[length:var(--font-size-micro)] text-subtle-foreground',
                          title: w2,
                        },
                        w2,
                      )
                    : null,
                ),
              )
            : null,

          // 紧凑新建实例入口（单/多实例均直达）
          h(NewInstanceFormButton, {
            environments,
            busy,
            run,
            compact: true,
            variant: 'ghost',
            triggerLabel: '新建',
            onCreated: switchToCreatedInstance,
          }),

          // HTTPS 根证书 / 拦截状态徽标（点击切换）
          current
            ? h(
                'button',
                {
                  type: 'button',
                  disabled: !current.alive || toggling,
                  onClick: () => void toggleHttps(!httpsEnabled),
                  title: !current.alive
                    ? '启动实例后可切换 HTTPS 解密'
                    : httpsEnabled
                      ? '已开启 HTTPS 拦截，根证书按环境独立信任（点击关闭）'
                      : '当前未开启 HTTPS 解密（点击开启）',
                  className: cn(
                    'inline-flex h-[22px] shrink-0 cursor-pointer items-center gap-1 rounded-full border px-2 text-[11px] font-medium leading-none transition-none outline-none',
                    'focus-visible:[box-shadow:0_0_0_1px_var(--border-focus)] disabled:cursor-default disabled:opacity-60',
                    !current.alive
                      ? 'border-border bg-transparent text-muted-foreground'
                      : httpsEnabled
                        ? 'border-[var(--success)]/30 bg-[var(--success-soft)] text-[var(--success-text)] hover:opacity-90'
                        : 'border-[var(--warning)]/30 bg-[var(--warning-soft)] text-[var(--warning-text)] hover:opacity-90',
                  ),
                },
                h(Icon, { name: current.alive && httpsEnabled ? 'Lock' : 'Shield', className: 'size-3' }),
                h('span', null, !current.alive ? 'HTTPS 未启用' : httpsEnabled ? 'HTTPS 拦截已启用' : 'HTTPS 未解密'),
              )
            : null,

          // 全局规则被暂停时给出显眼提示
          current?.alive && !rulesEnabled
            ? h(
                'button',
                {
                  type: 'button',
                  disabled: toggling,
                  onClick: () => void toggleAllRules(true),
                  title: '点击恢复全局规则生效',
                  className:
                    'inline-flex h-[22px] shrink-0 cursor-pointer items-center gap-1 rounded-full border border-[var(--warning)]/30 bg-[var(--warning-soft)] px-2 text-[11px] font-medium leading-none text-[var(--warning-text)] outline-none focus-visible:[box-shadow:0_0_0_1px_var(--border-focus)]',
                },
                h(Icon, { name: 'AlertTriangle', className: 'size-3' }),
                '全局规则已暂停',
              )
            : null,

          // Whistle 版本号
          h(
            Badge,
            {
              variant: 'secondary',
              className: 'font-mono text-[11px] font-normal text-muted-foreground',
            },
            versionText,
          ),
        ),

        // 右侧：临时调试清理 + 重启/启停 + 打开原生 WebUI + 刷新
        h(
          'div',
          { className: 'flex shrink-0 flex-wrap items-center gap-1.5' },
          current?.alive && activeIntents.length > 0
            ? h(
                Button,
                {
                  size: 'sm',
                  variant: 'destructive',
                  disabled: busy,
                  onClick: () => setConfirmClearIntents(true),
                },
                h(Icon, { name: 'Trash', className: 'size-3.5' }),
                `清空调试 (${activeIntents.length})`,
              )
            : null,
          current
            ? current.alive
              ? h(
                  React.Fragment,
                  null,
                  h(
                    Button,
                    {
                      size: 'sm',
                      variant: 'outline',
                      disabled: busy,
                      title: '重启当前 Whistle 代理实例',
                      onClick: () => dirtyGuard.run(() => void handleRestartCurrent()),
                    },
                    h(Icon, { name: 'RotateClockwise', className: 'size-3.5' }),
                    '重启',
                  ),
                  h(
                    Button,
                    {
                      size: 'sm',
                      variant: 'ghost',
                      disabled: busy,
                      title: '停止当前 Whistle 代理实例',
                      onClick: () =>
                        dirtyGuard.run(
                          () =>
                            void run(
                              () => rpc.call('stop', { storage: current.storage }),
                              '停止实例失败',
                              `实例 ${current.storage} 已停止`,
                            ),
                        ),
                    },
                    h(Icon, { name: 'Stop', className: 'size-3.5' }),
                    '停止',
                  ),
                )
              : h(
                  Button,
                  {
                    size: 'sm',
                    disabled: busy,
                    onClick: () =>
                      void run(
                        () => rpc.call('start', { storage: current.storage }),
                        '启动实例失败',
                        `实例 ${current.storage} 已启动`,
                      ),
                  },
                  h(Icon, { name: 'Play', className: 'size-3.5' }),
                  '启动实例',
                )
            : null,
          current
            ? h(
                Button,
                {
                  size: 'sm',
                  variant: 'outline',
                  disabled: busy || !current.alive || !openEnvId,
                  title: !current.alive
                    ? '请先启动 Whistle 实例'
                    : !openEnvId
                      ? '请先在下方接入至少一个隔离环境，再于环境标签中打开原生 WebUI'
                      : '在已接入的隔离环境标签页中打开 Whistle 原生 WebUI',
                  onClick: () => void run(() => rpc.call('open', { environmentId: openEnvId }), '打开原生 WebUI 失败'),
                },
                h(Icon, { name: 'ExternalLink', className: 'size-3.5' }),
                '打开原生 WebUI',
              )
            : null,
          h(
            Button,
            {
              size: 'sm',
              variant: 'ghost',
              disabled: busy,
              title: '刷新实例、规则与抓包状态',
              onClick: handleRefreshAll,
            },
            h(Icon, { name: 'Refresh', className: 'size-3.5' }),
            '刷新',
          ),
        ),
      ),

      error
        ? h(
            'div',
            {
              className:
                'flex shrink-0 items-center justify-between gap-2 border-b border-[var(--danger-border)]/40 bg-[var(--danger-soft)] px-5 py-2 text-xs text-[var(--danger-text)]',
            },
            h('span', { className: 'min-w-0 truncate' }, error),
            h(Button, { size: 'xs', variant: 'ghost', onClick: handleRefreshAll }, '重试'),
          )
        : null,

      // ── 中部主体：无实例空态 或 5 大结构化子 Tab 工作台 ───────────────────
      !current
        ? h(
            'main',
            { className: 'flex min-h-0 flex-1 items-center justify-center p-6' },
            h(
              'div',
              { className: cn(cardSurfaceClass, 'max-w-md p-6') },
              h(
                Empty,
                null,
                h(
                  EmptyHeader,
                  null,
                  h(EmptyMedia, { variant: 'icon' }, h(Icon, { name: 'Globe' })),
                  h(EmptyTitle, null, '还没有 Whistle 代理实例'),
                  h(
                    EmptyDescription,
                    null,
                    '创建一个独立的 whistle@2.10.15 实例，即可配置规则组、Values 数据区、场景预设、实时抓包与健康诊断。',
                  ),
                ),
                h(
                  'div',
                  { className: 'mt-3 flex justify-center' },
                  h(NewInstanceFormButton, {
                    environments,
                    busy,
                    run,
                    variant: 'default',
                    triggerLabel: '新建代理实例',
                    onCreated: switchToCreatedInstance,
                  }),
                ),
              ),
            ),
          )
        : h(
            'main',
            { className: 'flex min-h-0 flex-1 flex-col overflow-hidden' },
            h(
              Tabs,
              {
                value: activeTab,
                onValueChange: selectTab,
                className: 'flex min-h-0 flex-1 flex-col gap-0 overflow-hidden',
              },
              // 5 大结构化子 Tab 导航栏
              h(
                'div',
                {
                  className: 'flex shrink-0 items-center justify-between gap-4 border-b border-border bg-canvas px-5',
                  'data-slot': 'whistle-subtabs',
                },
                h(
                  TabsList,
                  { variant: 'line', className: 'h-10 gap-5 border-b-0' },
                  h(
                    TabsTrigger,
                    { value: 'rules', className: 'flex-none gap-1.5 px-0.5 text-[13px]' },
                    h('span', null, 'Rules 规则组'),
                    current.alive
                      ? h(
                          'span',
                          {
                            className: cn(
                              'inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full px-1.5 font-mono text-[length:var(--font-size-micro)] leading-none tabular-nums',
                              enabledRuleCount > 0
                                ? 'bg-[var(--success-soft)] text-[var(--success-text)]'
                                : 'bg-control-hover text-muted-foreground',
                            ),
                          },
                          String(enabledRuleCount),
                        )
                      : null,
                  ),
                  h(TabsTrigger, { value: 'values', className: 'flex-none px-0.5 text-[13px]' }, 'Values 数据'),
                  h(TabsTrigger, { value: 'presets', className: 'flex-none px-0.5 text-[13px]' }, 'Presets 预设'),
                  h(
                    TabsTrigger,
                    { value: 'traffic', className: 'flex-none gap-1.5 px-0.5 text-[13px]' },
                    h(StatusDot, { tone: current.alive ? 'success' : 'idle' }),
                    h('span', null, 'Traffic 实时抓包'),
                  ),
                  h(TabsTrigger, { value: 'doctor', className: 'flex-none px-0.5 text-[13px]' }, 'Doctor 环境诊断'),
                ),
                h(
                  'span',
                  {
                    className: 'hidden shrink-0 items-center gap-1.5 text-[11px] text-subtle-foreground lg:inline-flex',
                  },
                  h(Icon, { name: 'Zap', className: 'size-3 opacity-75' }),
                  '修改规则后自动热重载，无需重启浏览器环境',
                ),
              ),

              h(
                TabsContent,
                { value: 'rules', className: 'min-h-0 flex-1 overflow-hidden' },
                h(RulesTab, {
                  key: current.storage,
                  instance: current,
                  busy,
                  run,
                  signalTick: combinedTick,
                  rulesEnabled,
                  toggleAllRules,
                  toggling,
                  onOpenPresets: () => selectTab('presets'),
                  onDirtyChange: handleRulesDirty,
                }),
              ),
              h(
                TabsContent,
                { value: 'values', className: 'min-h-0 flex-1 overflow-hidden' },
                h(ValuesTab, {
                  key: current.storage,
                  instance: current,
                  busy,
                  run,
                  signalTick: combinedTick,
                  onDirtyChange: handleValuesDirty,
                }),
              ),
              h(
                TabsContent,
                { value: 'presets', className: 'min-h-0 flex-1 overflow-hidden' },
                h(PresetsTab, {
                  key: current.storage,
                  instance: current,
                  busy,
                  run,
                  signalTick: combinedTick,
                  onDirtyChange: handlePresetsDirty,
                }),
              ),
              h(
                TabsContent,
                { value: 'traffic', className: 'min-h-0 flex-1 overflow-hidden' },
                h(TrafficTab, {
                  key: current.storage,
                  instance: current,
                  environmentId: openEnvId,
                  busy,
                  run,
                  signalTick: combinedTick,
                }),
              ),
              h(
                TabsContent,
                { value: 'doctor', className: 'min-h-0 flex-1 overflow-hidden' },
                h(DoctorTab, { key: current.storage, instance: current, busy, run, signalTick: combinedTick }),
              ),
            ),
          ),

      // ── 贴底隔离环境代理接入栏 ────────────────────────────────────────────
      current
        ? h(
            'footer',
            {
              className: 'flex shrink-0 flex-col gap-2 border-t border-border bg-sheet-inset px-5 py-2.5',
              'data-slot': 'whistle-env-bar',
            },
            h(
              'div',
              { className: 'flex flex-wrap items-center justify-between gap-2 text-xs' },
              h(
                'div',
                { className: 'flex items-center gap-2' },
                h(Icon, { name: 'Plug', className: 'size-3.5 text-muted-foreground' }),
                h('span', { className: 'font-medium text-foreground' }, `已接入 Whistle (:${current.port}) 的隔离环境`),
                h(
                  Badge,
                  {
                    variant: boundEnvs.length > 0 ? 'success' : 'outline',
                    className: 'font-mono text-[length:var(--font-size-micro)] tabular-nums',
                  },
                  `${boundEnvs.length} / ${environments.length}`,
                ),
              ),
              h('span', { className: 'text-[11px] text-subtle-foreground' }, '可单独按环境启停代理接管，互不干扰'),
            ),
            environments.length === 0
              ? h(
                  'p',
                  { className: 'py-1 text-xs text-muted-foreground' },
                  '当前暂无隔离环境，创建后可在此一键接入代理。',
                )
              : h(
                  'div',
                  { className: 'flex items-stretch gap-2.5 overflow-x-auto pb-0.5' },
                  ...environments.map((env) => {
                    const boundPort = loopbackPortOf(env.proxy);
                    const isBoundCurrent = boundPort === current.port;
                    const meta = envStatusMeta(env.status);
                    const otherProxyHint =
                      !isBoundCurrent && boundPort
                        ? `当前接入 :${boundPort}`
                        : !isBoundCurrent && env.proxy
                          ? '使用外部代理'
                          : null;

                    return h(
                      'div',
                      {
                        key: env.id,
                        'data-slot': 'whistle-env-card',
                        'data-env-id': env.id,
                        'data-bound': String(isBoundCurrent),
                        className: cn(
                          'flex min-w-[236px] max-w-[288px] shrink-0 items-center justify-between gap-3 rounded-[var(--radius-lg)] border bg-grouped px-3 py-2 transition-none',
                          isBoundCurrent ? 'border-[var(--success)]/35' : 'border-border',
                        ),
                      },
                      h(
                        'div',
                        { className: 'flex min-w-0 items-center gap-2' },
                        h(StatusDot, { tone: meta.tone }),
                        h(
                          'div',
                          { className: 'flex min-w-0 flex-col' },
                          h('span', { className: 'truncate text-[13px] font-medium text-foreground' }, env.name),
                          h(
                            'span',
                            { className: 'truncate text-[length:var(--font-size-micro)] text-muted-foreground' },
                            otherProxyHint ? `${meta.label} · ${otherProxyHint}` : meta.label,
                          ),
                        ),
                      ),
                      isBoundCurrent
                        ? h(
                            'div',
                            { className: 'flex shrink-0 items-center gap-1' },
                            h(Badge, { variant: 'success' }, '已接入'),
                            h(
                              Button,
                              {
                                size: 'xs',
                                variant: 'ghost',
                                disabled: busy,
                                title: `解除 ${env.name} 对 :${current.port} 的代理接入`,
                                onClick: () =>
                                  void run(
                                    () => rpc.call('unbind', { environmentId: env.id }),
                                    '解除代理接入失败',
                                    `已解除 ${env.name} 代理接入`,
                                  ),
                              },
                              '解除',
                            ),
                          )
                        : h(
                            Button,
                            {
                              size: 'xs',
                              variant: 'outline',
                              disabled: busy || !current.alive,
                              title: !current.alive
                                ? '请先启动 Whistle 实例'
                                : `将 ${env.name} 代理切换至 127.0.0.1:${current.port} 并自动信任根证书`,
                              onClick: () =>
                                void run(
                                  () => rpc.call('bind', { storage: current.storage, environmentId: env.id }),
                                  '接入代理失败',
                                  `${env.name} 已接入 :${current.port}`,
                                ),
                            },
                            '一键接入',
                          ),
                    );
                  }),
                ),
          )
        : null,

      h(DirtyGuardDialog, { guard: dirtyGuard }),

      h(ConfirmDialog, {
        open: confirmClearIntents,
        onOpenChange: setConfirmClearIntents,
        title: '清空临时调试规则？',
        description: '将停用并清空 warren-mock / warren-fault / warren-local 受控调试组（保留已有 Mock Value）。',
        confirmLabel: '确认清空',
        busy,
        onConfirm: async () => {
          if (!current?.storage) return;
          await run(
            () => rpc.call('clearIntents', { storage: current.storage, removeValues: false }),
            '清空临时调试规则失败',
            '已清空临时调试规则',
          );
        },
      }),

      h(ConfirmDialog, {
        open: Boolean(deleteTarget),
        onOpenChange: (o) => !o && setDeleteTarget(null),
        title: `移除代理实例「${deleteTarget || ''}」`,
        description: '将停止该实例并从 Warren 登记表中移除（磁盘上的 Whistle 规则文件保留）。',
        confirmLabel: '移除',
        busy,
        onConfirm: async () => {
          if (!deleteTarget) return;
          const target = deleteTarget;
          const removed = await run(
            () => rpc.call('remove', { storage: target }),
            '删除实例失败',
            `已移除实例 ${target}`,
          );
          if (removed === null) return;
          if (target === current?.storage) {
            dirtyTabsRef.current = { rules: false, values: false, presets: false };
            dirtyGuard.setDirty(false);
            setSelectedStorage('');
          }
          setDeleteTarget(null);
        },
      }),
    );
  }

  // ── 6. 设置分节 settingsSection ───────────────────────────────────────────
  function AboutSection() {
    return h(
      'div',
      { className: 'flex flex-col gap-3 text-xs leading-relaxed text-muted-foreground' },
      h(
        'div',
        { className: cn(cardSurfaceClass, 'flex flex-col gap-1.5 p-3') },
        h('span', { className: 'font-medium text-foreground' }, '核心架构：whistle@2.10.15 多实例隔离托管'),
        h(
          'p',
          null,
          '每个实例是一个独立的 Whistle 进程，拥有自己的端口、规则组、Values 数据区与抓包缓存；同一套根证书由所有环境按需独立信任，绝不修改系统钥匙串。',
        ),
      ),
      h(
        'div',
        { className: cn(cardSurfaceClass, 'flex flex-col gap-1.5 p-3') },
        h('span', { className: 'font-medium text-foreground' }, '多面协同工作流'),
        h(
          'p',
          null,
          '• 地址栏微标 & 快捷浮窗：一眼看清绑定端口与运行态，秒切 HTTPS 解密、全局规则、场景预设（online / test / local / preview）与临时 Mock。',
        ),
        h(
          'p',
          null,
          '• 检查器随页抓包面板：自适应底部宽屏检查器与右侧窄抽屉，按关键字与类型过滤实时抓包、改参重放对比 Diff、复制脱敏 cURL 与测试 URL 规则命中。',
        ),
        h(
          'p',
          null,
          '• 全屏代理工作台：顶栏多实例切换与启停、5 大结构化子 Tab（Rules / Values / Presets / Traffic / Doctor）及贴底隔离环境一键接入栏。',
        ),
      ),
      h(
        'div',
        { className: cn(cardSurfaceClass, 'flex flex-col gap-1.5 p-3') },
        h('span', { className: 'font-medium text-foreground' }, 'AI 调试意图原语与 Skill 自动注入'),
        h(
          'p',
          null,
          'quickMock / injectFault / mapLocal 写入受控调试组（warren-mock / warren-fault / warren-local），绝不覆盖用户主规则，可一键清空；启用本插件时，plugins/whistle/SKILL.md 会自动注入到 Warren Agent Skill 索引。',
        ),
      ),
    );
  }

  return { ProxyPage, AboutSection };
}
