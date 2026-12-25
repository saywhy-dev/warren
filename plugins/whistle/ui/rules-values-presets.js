/**
 * 全屏工作台子标签：Rules 规则组、Values 数据区、Presets 预设编排（缎面主从分栏）。
 */
export function createRulesValuesPresetsTabs(ctx) {
  const {
    h,
    React,
    rpc,
    Badge,
    Button,
    Checkbox,
    Collapsible,
    CollapsibleContent,
    CollapsibleTrigger,
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuTrigger,
    Empty,
    EmptyDescription,
    EmptyHeader,
    EmptyMedia,
    EmptyTitle,
    Field,
    FieldLabel,
    Icon,
    IconButton,
    Input,
    Kbd,
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
    Switch,
    Textarea,
    cardSurfaceClass,
    cn,
    RULE_TEMPLATES,
    SCENARIO_LIST,
    countRuleLines,
    notifySuccess,
    notifyError,
    notifyInfo,
    copyText,
    formatBytes,
    controlledTag,
    ConfirmDialog,
    RuleMatchResultView,
  } = ctx;
  const { useEffect, useRef, useState } = React;

  function LineNumberEditor({ value, onChange, onKeyDown, placeholder, ariaLabel, minHeightClass = 'min-h-[240px]' }) {
    const gutterRef = useRef(null);
    const lineCount = Math.max(1, String(value || '').split('\n').length);

    return h(
      'div',
      {
        className: cn(
          'flex flex-1 overflow-hidden rounded-[var(--radius-lg)] border border-border bg-sheet-inset',
          minHeightClass,
        ),
        'data-slot': 'whistle-code-editor',
      },
      h(
        'div',
        {
          ref: gutterRef,
          'aria-hidden': true,
          className:
            'w-11 shrink-0 overflow-hidden border-r border-border bg-frame/65 py-3 pr-2.5 text-right font-mono text-[12px] leading-[1.6] text-subtle-foreground tabular-nums select-none',
        },
        Array.from({ length: lineCount }, (_, idx) => h('div', { key: idx }, String(idx + 1))),
      ),
      h(Textarea, {
        value,
        onChange,
        onKeyDown,
        onScroll: (e) => {
          if (gutterRef.current) gutterRef.current.scrollTop = e.currentTarget.scrollTop;
        },
        placeholder,
        'aria-label': ariaLabel,
        spellCheck: false,
        wrap: 'off',
        className:
          'h-full min-h-0 flex-1 resize-none overflow-auto rounded-none border-0 bg-transparent px-3.5 py-3 font-mono text-[12px] leading-[1.6] whitespace-pre text-foreground shadow-none [field-sizing:fixed] focus-visible:border-transparent focus-visible:bg-transparent',
      }),
    );
  }

  async function computeSha256Hex(text) {
    try {
      const subtle = globalThis.crypto?.subtle;
      if (!subtle || typeof TextEncoder === 'undefined') return undefined;
      const normalized = String(text ?? '').replace(/\r\n?/g, '\n');
      const digest = await subtle.digest('SHA-256', new TextEncoder().encode(normalized));
      return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
    } catch {
      return undefined;
    }
  }

  function RulesTab({ instance, busy, run, signalTick, rulesEnabled = true, toggleAllRules, toggling, onOpenPresets }) {
    const [rulesView, setRulesView] = useState(null);
    const [selectedName, setSelectedName] = useState('');
    const [draftMap, setDraftMap] = useState({});
    const [savingRule, setSavingRule] = useState(false);
    const [staleNotice, setStaleNotice] = useState(null);
    const [validation, setValidation] = useState(null);
    const [diffResult, setDiffResult] = useState(null);
    const [newGroupOpen, setNewGroupOpen] = useState(false);
    const [newGroupName, setNewGroupName] = useState('');
    const [newGroupBody, setNewGroupBody] = useState('');
    const [deleteTarget, setDeleteTarget] = useState(null);
    const [ruleTestOpen, setRuleTestOpen] = useState(false);
    const [testUrl, setTestUrl] = useState('https://api.example.com/v1/user');
    const [testMethod, setTestMethod] = useState('GET');
    const [includeDisabled, setIncludeDisabled] = useState(false);
    const [testResult, setTestResult] = useState(null);
    const draftMapRef = useRef({});
    const baseHashMapRef = useRef({});
    const mountedRef = useRef(true);

    useEffect(() => {
      mountedRef.current = true;
      return () => {
        mountedRef.current = false;
      };
    }, []);

    const draftKeyOf = (name) => `${instance?.storage || ''}:${name}`;

    const setDraftEntry = (key, value) => {
      draftMapRef.current = { ...draftMapRef.current, [key]: value };
      setDraftMap((prev) => ({ ...prev, [key]: value }));
    };

    const deleteDraftEntry = (key) => {
      if (Object.hasOwn(draftMapRef.current, key)) {
        const nextRef = { ...draftMapRef.current };
        delete nextRef[key];
        draftMapRef.current = nextRef;
      }
      setDraftMap((prev) => {
        if (!Object.hasOwn(prev, key)) return prev;
        const next = { ...prev };
        delete next[key];
        return next;
      });
    };

    const recordBaseline = (storage, grp) => {
      if (!storage || !grp?.name) return;
      const key = `${storage}:${grp.name}`;
      const text = String(grp.data ?? '');
      const serverHash = typeof grp.hash === 'string' && grp.hash ? grp.hash : undefined;
      baseHashMapRef.current[key] = { text, hash: serverHash };
      if (!serverHash) {
        void computeSha256Hex(text).then((hash) => {
          if (!mountedRef.current || !hash) return;
          const current = baseHashMapRef.current[key];
          if (current && current.text === text && !current.hash) {
            baseHashMapRef.current[key] = { text, hash };
          }
        });
      }
    };

    useEffect(() => {
      if (!instance?.storage || !instance?.alive) return;
      let cancelled = false;
      const storage = instance.storage;
      rpc
        .call('rules', { storage })
        .then((res) => {
          if (cancelled) return;
          setRulesView(res);
          if (Array.isArray(res?.rules)) {
            for (const grp of res.rules) {
              const key = `${storage}:${grp.name}`;
              // 有未保存草稿时冻结原基线，防止外部变更静默刷新后绕过 RULE_STALE 校验
              if (!Object.hasOwn(draftMapRef.current, key)) {
                recordBaseline(storage, grp);
              }
            }
          }
        })
        .catch(() => {
          if (!cancelled) setRulesView(null);
        });
      return () => {
        cancelled = true;
      };
    }, [instance?.storage, instance?.alive, signalTick]);

    const groups = instance?.alive && Array.isArray(rulesView?.rules) ? rulesView.rules : [];
    const activeGroup = groups.find((g) => g.name === selectedName) ?? groups[0] ?? null;
    const activeDraftKey = activeGroup ? draftKeyOf(activeGroup.name) : '';
    const editorText = activeGroup
      ? draftMap[activeDraftKey] !== undefined
        ? draftMap[activeDraftKey]
        : activeGroup.data
      : '';
    const isDirty = activeGroup
      ? draftMap[activeDraftKey] !== undefined && draftMap[activeDraftKey] !== activeGroup.data
      : false;
    const activeStaleNotice = staleNotice && staleNotice.key === activeDraftKey ? staleNotice : null;

    const ensureBaselineForGroup = (grp) => {
      if (!grp || !instance?.storage) return;
      const key = draftKeyOf(grp.name);
      if (!Object.hasOwn(baseHashMapRef.current, key)) {
        recordBaseline(instance.storage, grp);
      }
    };

    const validateCurrent = async (textToCheck) => {
      try {
        const res = await rpc.call('ruleValidate', { rules: textToCheck });
        setValidation(res);
        return res;
      } catch (err) {
        notifyError('规则语法校验失败', err);
        return null;
      }
    };

    const diffCurrent = async () => {
      if (!activeGroup) return;
      try {
        const res = await rpc.call('ruleDiff', {
          storage: instance.storage,
          name: activeGroup.name,
          rules: editorText,
        });
        setDiffResult(res);
      } catch (err) {
        notifyError('生成规则 Diff 失败', err);
      }
    };

    const discardDraftAndReload = async () => {
      if (!activeGroup) return;
      const key = draftKeyOf(activeGroup.name);
      const storage = instance.storage;
      const name = activeGroup.name;
      deleteDraftEntry(key);
      delete baseHashMapRef.current[key];
      setStaleNotice(null);
      setDiffResult(null);
      setValidation(null);
      try {
        const latest = await rpc.call('rules', { storage });
        if (!mountedRef.current) return;
        setRulesView(latest);
        const freshGroup = Array.isArray(latest?.rules) ? latest.rules.find((g) => g.name === name) : null;
        if (freshGroup) recordBaseline(storage, freshGroup);
      } catch (err) {
        if (mountedRef.current) notifyError('重新加载规则失败', err);
      }
    };

    const saveCurrent = async () => {
      if (!activeGroup || busy || savingRule || !isDirty) return;
      const storage = instance.storage;
      const groupName = activeGroup.name;
      const key = draftKeyOf(groupName);
      const textToSave = editorText;
      const baseline = baseHashMapRef.current[key];
      const expectedHash =
        baseline?.hash ||
        (typeof activeGroup.hash === 'string' && activeGroup.hash ? activeGroup.hash : undefined) ||
        (await computeSha256Hex(baseline?.text ?? activeGroup.data));
      setSavingRule(true);
      try {
        const res = await rpc.call('ruleSet', {
          storage,
          name: groupName,
          rules: textToSave,
          allowErrors: true,
          ...(expectedHash ? { expectedHash } : {}),
        });
        if (!mountedRef.current) return;
        if (res && Array.isArray(res.rules)) {
          setRulesView(res);
          deleteDraftEntry(key);
          const nextHash = typeof res.hash === 'string' && res.hash ? res.hash : await computeSha256Hex(textToSave);
          baseHashMapRef.current[key] = { text: textToSave, hash: nextHash };
          setDiffResult(null);
          setStaleNotice((prev) => (prev && prev.key === key ? null : prev));
          notifySuccess(`规则组 ${groupName} 已保存并热重载`);
        }
      } catch (err) {
        if (!mountedRef.current) return;
        const msg = String((err && err.message) || err || '');
        const isStale = err?.code === 'RULE_STALE' || /RULE_STALE|已经变了/.test(msg);
        if (isStale) {
          setStaleNotice({ key, name: groupName });
          notifyError('规则组已在外部变更', '本地草稿已保留，请先点击「对比 Diff」核对差异后再处理。');
          rpc
            .call('rules', { storage })
            .then((latest) => {
              if (mountedRef.current && latest) setRulesView(latest);
            })
            .catch((refreshErr) => {
              console.warn('[whistle] refresh rules after stale failed', refreshErr);
            });
        } else {
          notifyError('保存规则失败', err);
        }
      } finally {
        if (mountedRef.current) setSavingRule(false);
      }
    };

    const insertTemplate = (template) => {
      if (!activeGroup || !template) return;
      ensureBaselineForGroup(activeGroup);
      const trimmed = editorText.replace(/\s+$/, '');
      const next = trimmed ? `${trimmed}\n\n${template.snippet}\n` : `${template.snippet}\n`;
      setDraftEntry(draftKeyOf(activeGroup.name), next);
      setValidation(null);
      setDiffResult(null);
      notifyInfo(`已插入模板：${template.label}`, '记得按 ⌘S 保存并热重载');
    };

    const createGroup = async () => {
      const name = newGroupName.trim();
      if (!name) return;
      const res = await run(
        () =>
          rpc.call('ruleSet', {
            storage: instance.storage,
            name,
            rules: newGroupBody,
            allowErrors: true,
          }),
        '新建规则组失败',
        `已创建并启用规则组 ${name}`,
      );
      if (res && Array.isArray(res.rules)) {
        const key = draftKeyOf(name);
        deleteDraftEntry(key);
        const hash = typeof res.hash === 'string' && res.hash ? res.hash : undefined;
        baseHashMapRef.current[key] = { text: newGroupBody, hash };
        setRulesView(res);
        setSelectedName(name);
        setNewGroupOpen(false);
      }
    };

    const handleEditorKeyDown = (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        if (isDirty && !busy && !savingRule) void saveCurrent();
      }
    };

    if (!instance.alive) {
      return h(
        'div',
        { className: 'flex h-full items-center justify-center p-6' },
        h(
          'div',
          { className: cn(cardSurfaceClass, 'max-w-md p-6') },
          h(
            Empty,
            null,
            h(
              EmptyHeader,
              null,
              h(EmptyMedia, { variant: 'icon' }, h(Icon, { name: 'Code' })),
              h(EmptyTitle, null, '实例已停止'),
              h(EmptyDescription, null, '请先在顶部工作台启动该 Whistle 实例，再读取与编辑规则组。'),
            ),
          ),
        ),
      );
    }

    return h(
      'div',
      {
        className: 'flex h-full min-h-0 overflow-hidden bg-canvas',
        'data-slot': 'whistle-rules',
      },

      // ── 左侧规则组栏 (240px) ─────────────────────────────────────────────
      h(
        'aside',
        { className: 'flex w-[244px] shrink-0 flex-col border-r border-border bg-sheet-inset/35 min-h-0' },
        h(
          'div',
          { className: 'flex shrink-0 items-center justify-between gap-2 border-b border-border px-3 py-2.5' },
          h('span', { className: 'text-xs font-medium text-foreground' }, `规则组 (${groups.length})`),
          h(
            Button,
            {
              size: 'xs',
              variant: 'outline',
              onClick: () => {
                setNewGroupName('');
                setNewGroupBody('');
                setNewGroupOpen(true);
              },
            },
            h(Icon, { name: 'Plus', className: 'size-3' }),
            '新建规则组',
          ),
        ),

        h(
          'div',
          { className: 'flex flex-1 min-h-0 flex-col gap-1 overflow-y-auto p-2' },
          groups.length === 0
            ? h('p', { className: 'px-2 py-4 text-center text-xs text-muted-foreground' }, '暂无规则组，点击上方新建')
            : groups.map((grp) => {
                const isSelected = activeGroup?.name === grp.name;
                const tag = controlledTag(grp.name);
                const lines = countRuleLines(grp.data);
                const grpKey = draftKeyOf(grp.name);
                const dirtyMark = draftMap[grpKey] !== undefined && draftMap[grpKey] !== grp.data;
                return h(
                  'div',
                  {
                    key: grp.name,
                    'data-slot': 'whistle-rule-group',
                    'data-selected': isSelected ? 'true' : undefined,
                    className: cn(
                      'group/rule-row flex items-center gap-2 rounded-[var(--radius-md)] border px-2.5 py-2 transition-none',
                      isSelected
                        ? 'border-surface-selected-border bg-surface-selected'
                        : 'border-transparent hover:bg-surface-hover',
                    ),
                  },
                  h(
                    'button',
                    {
                      type: 'button',
                      onClick: () => {
                        setSelectedName(grp.name);
                        setValidation(null);
                        setDiffResult(null);
                      },
                      className:
                        'flex min-w-0 flex-1 cursor-pointer flex-col gap-0.5 text-left outline-none focus-visible:[box-shadow:0_0_0_1px_var(--border-focus)]',
                    },
                    h(
                      'div',
                      { className: 'flex min-w-0 items-center gap-1.5' },
                      h('span', { className: 'truncate font-mono text-xs font-medium text-foreground' }, grp.name),
                      tag
                        ? h(
                            Badge,
                            { variant: 'outline', className: 'h-[18px] px-1.5 text-[length:var(--font-size-micro)]' },
                            tag,
                          )
                        : null,
                      dirtyMark
                        ? h('span', {
                            'aria-label': '未保存',
                            className: 'size-1.5 shrink-0 rounded-full bg-[var(--warning)]',
                          })
                        : null,
                    ),
                    h(
                      'span',
                      { className: 'truncate text-[length:var(--font-size-micro)] text-muted-foreground tabular-nums' },
                      `${lines} 条规则 · ${grp.selected ? '已启用' : '未启用'}`,
                    ),
                  ),
                  h(
                    'div',
                    { className: 'flex shrink-0 items-center gap-1' },
                    h(Switch, {
                      size: 'sm',
                      checked: Boolean(grp.selected),
                      disabled: busy,
                      'aria-label': `切换 ${grp.name}`,
                      onCheckedChange: (checked) =>
                        void run(
                          () =>
                            rpc.call('ruleToggle', {
                              storage: instance.storage,
                              name: grp.name,
                              enabled: Boolean(checked),
                            }),
                          '开关规则失败',
                        ).then((res) => res && Array.isArray(res.rules) && setRulesView(res)),
                    }),
                    h(
                      IconButton,
                      {
                        size: 'icon-xs',
                        variant: 'destructive-ghost',
                        title: `删除 ${grp.name}`,
                        'aria-label': `删除 ${grp.name}`,
                        className: 'opacity-0 group-hover/rule-row:opacity-100 focus-visible:opacity-100',
                        onClick: () => setDeleteTarget(grp.name),
                      },
                      h(Icon, { name: 'Trash', className: 'size-3' }),
                    ),
                  ),
                );
              }),
        ),

        // 底部快捷场景预设引导卡
        h(
          'div',
          { className: 'shrink-0 border-t border-border p-2.5' },
          h(
            'div',
            { className: cn(cardSurfaceClass, 'flex flex-col gap-2 p-3') },
            h(
              'div',
              { className: 'flex items-center gap-1.5 text-xs font-medium text-foreground' },
              h(Icon, { name: 'Sparkles', className: 'size-3.5 text-[var(--accent-text)]' }),
              h('span', null, '快捷场景预设'),
            ),
            h(
              'p',
              { className: 'text-[11px] leading-relaxed text-muted-foreground' },
              '按线上 / 测试 / 本地一键组合多组规则，避免手动逐条切换。',
            ),
            h(
              Button,
              {
                size: 'xs',
                variant: 'outline',
                className: 'w-full justify-between',
                onClick: () => onOpenPresets?.(),
              },
              h('span', null, '切换到 Presets 预设'),
              h(Icon, { name: 'ChevronRight', className: 'size-3' }),
            ),
          ),
        ),
      ),

      // ── 右侧规则编辑器区 ─────────────────────────────────────────────────
      h(
        'section',
        { className: 'flex min-w-0 flex-1 flex-col min-h-0 overflow-hidden bg-canvas' },
        activeGroup
          ? h(
              React.Fragment,
              null,
              // 编辑器工具条
              h(
                'div',
                { className: 'flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-4 py-2.5' },
                h('span', { className: 'font-mono text-sm font-semibold text-foreground' }, activeGroup.name),
                h(
                  Badge,
                  { variant: activeGroup.selected ? 'success' : 'outline' },
                  activeGroup.selected ? '已启用' : '未启用',
                ),
                controlledTag(activeGroup.name)
                  ? h(Badge, { variant: 'secondary' }, `受控组 · ${controlledTag(activeGroup.name)}`)
                  : null,
                isDirty ? h(Badge, { variant: 'warning' }, '未保存') : null,
                validation
                  ? h(
                      Badge,
                      { variant: validation.ok ? 'success' : 'destructive' },
                      validation.ok ? '语法校验通过' : `${validation.errors.length} 个语法错误`,
                    )
                  : null,
                !rulesEnabled && toggleAllRules
                  ? h(
                      Button,
                      {
                        size: 'xs',
                        variant: 'outline',
                        disabled: toggling,
                        className: 'border-[var(--warning)]/35 text-[var(--warning-text)]',
                        onClick: () => void toggleAllRules(true),
                      },
                      '全局规则已暂停 · 点此恢复',
                    )
                  : null,

                h(
                  'div',
                  { className: 'ml-auto flex flex-wrap items-center gap-1.5' },
                  h(
                    DropdownMenu,
                    null,
                    h(DropdownMenuTrigger, {
                      render: h(
                        Button,
                        { size: 'xs', variant: 'outline' },
                        h(Icon, { name: 'Plus', className: 'size-3' }),
                        '插入模板',
                        h(Icon, { name: 'ChevronDown', className: 'size-3 opacity-70' }),
                      ),
                    }),
                    h(
                      DropdownMenuContent,
                      { align: 'end', className: 'w-72' },
                      h(
                        'div',
                        { className: 'px-2.5 py-1.5 text-[11px] font-medium text-muted-foreground' },
                        'Whistle 常用语法片段',
                      ),
                      ...RULE_TEMPLATES.map((tpl) =>
                        h(
                          DropdownMenuItem,
                          { key: tpl.id, onClick: () => insertTemplate(tpl) },
                          h(
                            'div',
                            { className: 'flex min-w-0 flex-col gap-0.5' },
                            h('span', { className: 'text-xs font-medium text-foreground' }, tpl.label),
                            h(
                              'span',
                              { className: 'truncate text-[length:var(--font-size-micro)] text-muted-foreground' },
                              tpl.desc,
                            ),
                          ),
                        ),
                      ),
                    ),
                  ),
                  h(
                    Button,
                    { size: 'xs', variant: 'outline', onClick: () => void validateCurrent(editorText) },
                    '校验语法',
                  ),
                  h(Button, { size: 'xs', variant: 'outline', onClick: () => void diffCurrent() }, '对比 Diff'),
                  h(
                    Button,
                    {
                      size: 'xs',
                      variant: 'default',
                      disabled: busy || savingRule || !isDirty,
                      onClick: () => void saveCurrent(),
                    },
                    h(Icon, { name: 'Save', className: 'size-3' }),
                    '保存并热重载',
                    h(Kbd, { className: 'ml-0.5 h-4 min-w-0 px-1 text-[10px]' }, '⌘S'),
                  ),
                ),
              ),

              activeStaleNotice
                ? h(
                    'div',
                    {
                      'data-slot': 'whistle-rule-stale-banner',
                      className:
                        'flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--warning)]/35 bg-[var(--warning-soft)] px-4 py-2 text-xs text-[var(--warning-text)]',
                    },
                    h(
                      'div',
                      { className: 'flex min-w-0 items-center gap-1.5' },
                      h(Icon, { name: 'AlertTriangle', className: 'size-3.5 shrink-0' }),
                      h(
                        'span',
                        null,
                        `规则组「${activeStaleNotice.name}」已在外部变更，本地草稿已保留。请先对比 Diff 确认差异。`,
                      ),
                    ),
                    h(
                      'div',
                      { className: 'flex shrink-0 items-center gap-1.5' },
                      h(Button, { size: 'xs', variant: 'outline', onClick: () => void diffCurrent() }, '对比 Diff'),
                      h(
                        Button,
                        { size: 'xs', variant: 'ghost', onClick: () => void discardDraftAndReload() },
                        '放弃草稿并重新加载',
                      ),
                    ),
                  )
                : null,

              // 编辑器主体 + 校验/Diff/诊断面板
              h(
                'div',
                {
                  className: 'flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto p-3.5',
                  onKeyDown: handleEditorKeyDown,
                },
                h(LineNumberEditor, {
                  value: editorText,
                  ariaLabel: `编辑规则组 ${activeGroup.name}`,
                  placeholder:
                    '# 在此编写 Whistle 规则，例如：\n# app.example.com/api/ 127.0.0.1:8080\n# https://api.example.com/v1/user resBody://{mock.json}',
                  onChange: (e) => {
                    ensureBaselineForGroup(activeGroup);
                    const val = e.target.value;
                    setDraftEntry(draftKeyOf(activeGroup.name), val);
                    setValidation(null);
                  },
                }),

                validation
                  ? h(
                      'div',
                      { className: cn(cardSurfaceClass, 'flex flex-col gap-1 p-3 text-xs') },
                      h(
                        'div',
                        { className: 'flex items-center gap-2' },
                        h(
                          'span',
                          {
                            className: validation.ok
                              ? 'font-medium text-[var(--success-text)]'
                              : 'font-medium text-[var(--danger-text)]',
                          },
                          validation.ok ? '语法校验通过' : `发现 ${validation.errors.length} 个错误`,
                        ),
                        h(
                          'span',
                          { className: 'text-muted-foreground tabular-nums' },
                          `${validation.lineCount} 行 · ${validation.charCount} 字符`,
                        ),
                      ),
                      ...(validation.errors || []).map((item, idx) =>
                        h(
                          'p',
                          { key: `ve-${idx}-${item.message}`, className: 'text-[var(--danger-text)]' },
                          `错误：${item.message}`,
                        ),
                      ),
                      ...(validation.warnings || []).map((item, idx) =>
                        h(
                          'p',
                          { key: `vw-${idx}-${item.message}`, className: 'text-[var(--warning-text)]' },
                          `提示：${item.message}`,
                        ),
                      ),
                    )
                  : null,

                diffResult
                  ? h(
                      'div',
                      { className: cn(cardSurfaceClass, 'flex flex-col gap-1 p-3 font-mono text-[11px]') },
                      h(
                        'div',
                        { className: 'flex items-center justify-between font-sans text-xs' },
                        h(
                          'span',
                          { className: 'font-medium text-foreground' },
                          diffResult.same ? '与当前生效规则一致' : '变更对比预览',
                        ),
                        h(
                          'span',
                          { className: 'text-muted-foreground tabular-nums' },
                          `+${diffResult.added.length} / -${diffResult.removed.length}`,
                        ),
                      ),
                      ...diffResult.added.map((line, i) =>
                        h('div', { key: `da-${i}-${line}`, className: 'text-[var(--success-text)]' }, `+ ${line}`),
                      ),
                      ...diffResult.removed.map((line, i) =>
                        h('div', { key: `dr-${i}-${line}`, className: 'text-[var(--danger-text)]' }, `- ${line}`),
                      ),
                    )
                  : null,

                // 底部折叠规则命中诊断
                h(
                  Collapsible,
                  {
                    open: ruleTestOpen,
                    onOpenChange: setRuleTestOpen,
                    className: 'shrink-0 border-t border-border pt-2',
                  },
                  h(
                    CollapsibleTrigger,
                    { render: h(Button, { size: 'xs', variant: 'outline', className: 'w-full justify-between' }) },
                    h(
                      'span',
                      { className: 'flex items-center gap-1.5' },
                      h(Icon, { name: 'Search', className: 'size-3' }),
                      '规则命中诊断（ruleTest）',
                    ),
                    h(Icon, { name: ruleTestOpen ? 'ChevronDown' : 'ChevronRight', className: 'size-3.5' }),
                  ),
                  h(
                    CollapsibleContent,
                    { className: 'pt-2' },
                    h(
                      'div',
                      { className: 'flex flex-col gap-2' },
                      h(
                        'div',
                        { className: 'flex flex-wrap items-center gap-2' },
                        h(
                          Select,
                          { value: testMethod, onValueChange: setTestMethod },
                          h(
                            SelectTrigger,
                            { className: 'w-24' },
                            h(SelectValue, null, (v) => v),
                          ),
                          h(
                            SelectContent,
                            null,
                            ...['GET', 'POST', 'PUT', 'DELETE', 'PATCH'].map((m) =>
                              h(SelectItem, { key: m, value: m }, m),
                            ),
                          ),
                        ),
                        h(Input, {
                          value: testUrl,
                          onChange: (e) => setTestUrl(e.target.value),
                          placeholder: 'https://api.example.com/v1/user',
                          className: 'min-w-[200px] flex-1 font-mono text-xs',
                        }),
                        h(
                          'label',
                          { className: 'flex items-center gap-1.5 text-xs text-muted-foreground' },
                          h(Checkbox, {
                            checked: includeDisabled,
                            onCheckedChange: (v) => setIncludeDisabled(Boolean(v)),
                          }),
                          h('span', null, '含未启用组'),
                        ),
                        h(
                          Button,
                          {
                            size: 'xs',
                            onClick: () =>
                              void rpc
                                .call('ruleTest', {
                                  storage: instance.storage,
                                  url: testUrl.trim(),
                                  method: testMethod,
                                  includeDisabled,
                                })
                                .then(setTestResult)
                                .catch((err) => notifyError('规则命中测试失败', err)),
                          },
                          '诊断命中',
                        ),
                      ),
                      testResult ? h(RuleMatchResultView, { result: testResult }) : null,
                    ),
                  ),
                ),
              ),
            )
          : h(
              'div',
              { className: 'flex flex-1 items-center justify-center p-6 text-xs text-muted-foreground' },
              '在左侧选择或新建一个规则组开始编辑。',
            ),
      ),

      // 新建规则组弹窗
      h(
        Dialog,
        { open: newGroupOpen, onOpenChange: setNewGroupOpen },
        h(
          DialogContent,
          null,
          h(
            DialogHeader,
            null,
            h(DialogTitle, null, '新建规则组'),
            h(DialogDescription, null, '创建后将自动写入并设为启用状态（已开启 Whistle 多选规则）。'),
          ),
          h(
            'div',
            { className: 'flex flex-col gap-3' },
            h(
              Field,
              null,
              h(FieldLabel, null, '规则组名'),
              h(Input, {
                value: newGroupName,
                onChange: (e) => setNewGroupName(e.target.value),
                placeholder: '例如 api-dev',
              }),
            ),
            h(
              Field,
              null,
              h(FieldLabel, null, '初始规则内容'),
              h(Textarea, {
                value: newGroupBody,
                onChange: (e) => setNewGroupBody(e.target.value),
                placeholder: '例如：api.example.com 127.0.0.1:8080',
                className: 'min-h-28 font-mono text-xs',
              }),
            ),
          ),
          h(
            DialogFooter,
            null,
            h(Button, { variant: 'ghost', onClick: () => setNewGroupOpen(false) }, '取消'),
            h(Button, { disabled: busy || !newGroupName.trim(), onClick: () => void createGroup() }, '创建并启用'),
          ),
        ),
      ),

      h(ConfirmDialog, {
        open: Boolean(deleteTarget),
        onOpenChange: (open) => {
          if (!open) setDeleteTarget(null);
        },
        title: `删除规则组「${deleteTarget || ''}」`,
        description: '删除后该组内的规则将从当前 Whistle 实例移除。',
        confirmLabel: '删除',
        busy,
        onConfirm: async () => {
          if (!deleteTarget) return;
          const target = deleteTarget;
          const key = draftKeyOf(target);
          const res = await run(
            () => rpc.call('ruleRemove', { storage: instance.storage, name: target }),
            '删除规则组失败',
            `已删除规则组 ${target}`,
          );
          if (res && Array.isArray(res.rules)) {
            setRulesView(res);
            deleteDraftEntry(key);
            delete baseHashMapRef.current[key];
            setStaleNotice((prev) => (prev && prev.key === key ? null : prev));
          }
          setDeleteTarget(null);
        },
      }),
    );
  }

  function ValuesTab({ instance, busy, run, signalTick }) {
    const [query, setQuery] = useState('');
    const [values, setValues] = useState([]);
    const [selectedName, setSelectedName] = useState('');
    const [loadedMap, setLoadedMap] = useState({});
    const [draftMap, setDraftMap] = useState({});
    const [newOpen, setNewOpen] = useState(false);
    const [newName, setNewName] = useState('');
    const [newBody, setNewBody] = useState('{\n  "ok": true\n}');
    const [renameOpen, setRenameOpen] = useState(false);
    const [renameTarget, setRenameTarget] = useState('');
    const [deleteTarget, setDeleteTarget] = useState(null);
    const loadedMapRef = useRef({});
    const draftMapRef = useRef({});

    const keyOf = (name) => `${instance?.storage || ''}:${name}`;

    const setLoadedEntry = (key, value) => {
      loadedMapRef.current = { ...loadedMapRef.current, [key]: value };
      setLoadedMap((prev) => ({ ...prev, [key]: value }));
    };

    const setDraftEntry = (key, value) => {
      draftMapRef.current = { ...draftMapRef.current, [key]: value };
      setDraftMap((prev) => ({ ...prev, [key]: value }));
    };

    const deleteDraftEntry = (key) => {
      if (Object.hasOwn(draftMapRef.current, key)) {
        const nextRef = { ...draftMapRef.current };
        delete nextRef[key];
        draftMapRef.current = nextRef;
      }
      setDraftMap((prev) => {
        if (!Object.hasOwn(prev, key)) return prev;
        const next = { ...prev };
        delete next[key];
        return next;
      });
    };

    const deleteLoadedEntry = (key) => {
      if (Object.hasOwn(loadedMapRef.current, key)) {
        const nextRef = { ...loadedMapRef.current };
        delete nextRef[key];
        loadedMapRef.current = nextRef;
      }
      setLoadedMap((prev) => {
        if (!Object.hasOwn(prev, key)) return prev;
        const next = { ...prev };
        delete next[key];
        return next;
      });
    };

    useEffect(() => {
      if (!instance?.storage || !instance?.alive) return;
      let cancelled = false;
      rpc
        .call('valueList', { storage: instance.storage, query: query.trim() || undefined })
        .then((res) => {
          if (!cancelled) setValues(Array.isArray(res?.values) ? res.values : []);
        })
        .catch(() => {
          if (!cancelled) setValues([]);
        });
      return () => {
        cancelled = true;
      };
    }, [instance?.storage, instance?.alive, query, signalTick]);

    const activeName = values.some((v) => v.name === selectedName) ? selectedName : (values[0]?.name ?? '');
    const activeKey = activeName ? keyOf(activeName) : '';

    useEffect(() => {
      if (!instance?.storage || !instance?.alive || !activeName) return;
      let cancelled = false;
      const key = `${instance.storage}:${activeName}`;
      rpc
        .call('valueGet', { storage: instance.storage, name: activeName })
        .then((res) => {
          if (cancelled) return;
          const text = String(res?.value ?? '');
          const prevDraft = draftMapRef.current[key];
          const prevLoaded = loadedMapRef.current[key];
          const currentlyDirty = prevDraft !== undefined && prevDraft !== prevLoaded;
          setLoadedEntry(key, text);
          // 存在未保存编辑时，刷新绝不覆盖当前草稿
          if (!currentlyDirty && prevDraft !== undefined) {
            deleteDraftEntry(key);
          }
        })
        .catch((err) => {
          if (!cancelled) notifyError(`读取 Value ${activeName} 失败`, err);
        });
      return () => {
        cancelled = true;
      };
    }, [instance?.storage, instance?.alive, activeName, signalTick]);

    if (!instance.alive) {
      return h(
        'div',
        { className: 'flex h-full items-center justify-center p-6' },
        h(
          'div',
          { className: cn(cardSurfaceClass, 'max-w-md p-6') },
          h(
            Empty,
            null,
            h(
              EmptyHeader,
              null,
              h(EmptyMedia, { variant: 'icon' }, h(Icon, { name: 'Package' })),
              h(EmptyTitle, null, '实例已停止'),
              h(EmptyDescription, null, '启动 Whistle 实例后即可管理 `{mock.json}` 等 Values 数据区条目。'),
            ),
          ),
        ),
      );
    }

    const activeItem = values.find((v) => v.name === activeName);
    const loadedValue = activeKey && loadedMap[activeKey] !== undefined ? loadedMap[activeKey] : '';
    const editorValue = activeKey ? (draftMap[activeKey] !== undefined ? draftMap[activeKey] : loadedValue) : '';
    const isDirty = Boolean(activeKey) && draftMap[activeKey] !== undefined && draftMap[activeKey] !== loadedValue;

    const saveValue = async () => {
      if (!activeName || busy || !isDirty) return;
      const key = keyOf(activeName);
      const valueToSave = editorValue;
      const res = await run(
        () => rpc.call('valueSet', { storage: instance.storage, name: activeName, value: valueToSave }),
        '保存 Value 失败',
        `Value ${activeName} 已保存`,
      );
      if (res) {
        setLoadedEntry(key, valueToSave);
        deleteDraftEntry(key);
      }
    };

    const formatJson = () => {
      if (!activeKey) return;
      try {
        const parsed = JSON.parse(editorValue);
        setDraftEntry(activeKey, JSON.stringify(parsed, null, 2));
      } catch (err) {
        notifyError('正文不是合法 JSON', err);
      }
    };

    const renameValueItem = async () => {
      if (!activeName || busy) return;
      const oldName = activeName;
      const nextName = renameTarget.trim();
      if (!nextName || nextName === oldName) return;
      if (values.some((item) => item.name === nextName)) {
        notifyError('重命名 Value 失败', `已存在同名 Value「${nextName}」`);
        return;
      }
      if (query.trim()) {
        try {
          const allRes = await rpc.call('valueList', { storage: instance.storage });
          if (Array.isArray(allRes?.values) && allRes.values.some((item) => item.name === nextName)) {
            notifyError('重命名 Value 失败', `已存在同名 Value「${nextName}」`);
            return;
          }
        } catch (err) {
          notifyError('重命名校验失败，已取消重命名', err);
          return;
        }
      }
      const oldKey = keyOf(oldName);
      const newKey = keyOf(nextName);
      const hadDraft = Object.hasOwn(draftMapRef.current, oldKey);
      const oldDraft = draftMapRef.current[oldKey];
      const hadLoaded = Object.hasOwn(loadedMapRef.current, oldKey);
      const oldLoaded = loadedMapRef.current[oldKey];
      const res = await run(
        () =>
          rpc.call('valueRename', {
            storage: instance.storage,
            name: oldName,
            newName: nextName,
          }),
        '重命名 Value 失败',
        `已重命名为 ${nextName}`,
      );
      if (res) {
        if (hadLoaded) {
          setLoadedEntry(newKey, oldLoaded);
          deleteLoadedEntry(oldKey);
        }
        if (hadDraft) {
          setDraftEntry(newKey, oldDraft);
          deleteDraftEntry(oldKey);
        }
        setValues((prev) => prev.map((item) => (item.name === oldName ? { ...item, name: nextName } : item)));
        setSelectedName(nextName);
        setRenameOpen(false);
      }
    };

    const handleEditorKeyDown = (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        void saveValue();
      }
    };

    return h(
      'div',
      { className: 'flex h-full min-h-0 overflow-hidden bg-canvas', 'data-slot': 'whistle-values' },
      // 左栏：Value 列表
      h(
        'aside',
        { className: 'flex w-[244px] shrink-0 flex-col border-r border-border bg-sheet-inset/35 min-h-0' },
        h(
          'div',
          { className: 'flex shrink-0 flex-col gap-2 border-b border-border p-2.5' },
          h(
            'div',
            { className: 'flex items-center justify-between gap-1.5' },
            h('span', { className: 'text-xs font-medium text-foreground' }, `Values (${values.length})`),
            h(
              Button,
              {
                size: 'xs',
                variant: 'outline',
                onClick: () => {
                  setNewName('');
                  setNewBody('{\n  "ok": true\n}');
                  setNewOpen(true);
                },
              },
              h(Icon, { name: 'Plus', className: 'size-3' }),
              '新建 Value',
            ),
          ),
          h(Input, {
            value: query,
            onChange: (e) => setQuery(e.target.value),
            placeholder: '搜索 Value 名称…',
            className: 'text-xs',
          }),
        ),
        h(
          'div',
          { className: 'flex flex-1 min-h-0 flex-col gap-1 overflow-y-auto p-2' },
          values.length === 0
            ? h('p', { className: 'px-2 py-4 text-center text-xs text-muted-foreground' }, '暂无 Value')
            : values.map((item) => {
                const isSelected = activeName === item.name;
                const itemKey = keyOf(item.name);
                const itemDirty =
                  draftMap[itemKey] !== undefined &&
                  loadedMap[itemKey] !== undefined &&
                  draftMap[itemKey] !== loadedMap[itemKey];
                return h(
                  'button',
                  {
                    key: item.name,
                    type: 'button',
                    onClick: () => setSelectedName(item.name),
                    className: cn(
                      'flex w-full cursor-pointer items-center justify-between gap-2 rounded-[var(--radius-md)] border px-2.5 py-2 text-left transition-none outline-none',
                      'focus-visible:[box-shadow:0_0_0_1px_var(--border-focus)]',
                      isSelected
                        ? 'border-surface-selected-border bg-surface-selected'
                        : 'border-transparent hover:bg-surface-hover',
                    ),
                  },
                  h(
                    'span',
                    { className: 'flex min-w-0 flex-1 items-center gap-1.5' },
                    h('span', { className: 'truncate font-mono text-xs font-medium text-foreground' }, item.name),
                    itemDirty
                      ? h('span', {
                          'aria-label': '未保存',
                          className: 'size-1.5 shrink-0 rounded-full bg-[var(--warning)]',
                        })
                      : null,
                  ),
                  h(
                    'span',
                    {
                      className:
                        'shrink-0 font-mono text-[length:var(--font-size-micro)] text-muted-foreground tabular-nums',
                    },
                    formatBytes(item.size),
                  ),
                );
              }),
        ),
      ),

      // 右栏：Value 编辑器
      h(
        'section',
        { className: 'flex min-w-0 flex-1 flex-col min-h-0 overflow-hidden bg-canvas' },
        activeName
          ? h(
              React.Fragment,
              null,
              h(
                'div',
                { className: 'flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-4 py-2.5' },
                h('span', { className: 'font-mono text-sm font-semibold text-foreground' }, activeName),
                activeItem
                  ? h(Badge, { variant: 'outline', className: 'font-mono tabular-nums' }, formatBytes(activeItem.size))
                  : null,
                isDirty ? h(Badge, { variant: 'warning' }, '未保存') : null,
                h(
                  'div',
                  { className: 'ml-auto flex flex-wrap items-center gap-1.5' },
                  h(
                    Button,
                    { size: 'xs', variant: 'outline', onClick: () => void copyText(`{${activeName}}`, '规则引用语法') },
                    h(Icon, { name: 'Copy', className: 'size-3' }),
                    `复制 {${activeName}}`,
                  ),
                  h(Button, { size: 'xs', variant: 'outline', onClick: formatJson }, 'JSON 格式化'),
                  h(
                    Button,
                    {
                      size: 'xs',
                      variant: 'ghost',
                      onClick: () => {
                        setRenameTarget(activeName);
                        setRenameOpen(true);
                      },
                    },
                    h(Icon, { name: 'Pencil', className: 'size-3' }),
                    '重命名',
                  ),
                  h(
                    IconButton,
                    {
                      size: 'icon-sm',
                      variant: 'destructive-ghost',
                      title: `删除 ${activeName}`,
                      'aria-label': `删除 ${activeName}`,
                      onClick: () => setDeleteTarget(activeName),
                    },
                    h(Icon, { name: 'Trash', className: 'size-3.5' }),
                  ),
                  h(
                    Button,
                    {
                      size: 'xs',
                      variant: 'default',
                      disabled: busy || !isDirty,
                      onClick: () => void saveValue(),
                    },
                    h(Icon, { name: 'Save', className: 'size-3' }),
                    '保存',
                    h(Kbd, { className: 'ml-0.5 h-4 min-w-0 px-1 text-[10px]' }, '⌘S'),
                  ),
                ),
              ),
              h(
                'div',
                { className: 'flex min-h-0 flex-1 flex-col p-3.5', onKeyDown: handleEditorKeyDown },
                h(LineNumberEditor, {
                  value: editorValue,
                  ariaLabel: `编辑 Value ${activeName}`,
                  placeholder: '{\n  "ok": true\n}',
                  onChange: (e) => setDraftEntry(activeKey, e.target.value),
                }),
              ),
            )
          : h(
              'div',
              { className: 'flex flex-1 items-center justify-center p-6 text-xs text-muted-foreground' },
              '在左侧选择或新建 Value（可在规则中以 `resBody://{name}` 引用）。',
            ),
      ),

      // 新建 Value 弹窗
      h(
        Dialog,
        { open: newOpen, onOpenChange: setNewOpen },
        h(
          DialogContent,
          null,
          h(
            DialogHeader,
            null,
            h(DialogTitle, null, '新建 Value'),
            h(DialogDescription, null, '在 Whistle 规则里可通过 `{名称}` 引用该正文。'),
          ),
          h(
            'div',
            { className: 'flex flex-col gap-3' },
            h(
              Field,
              null,
              h(FieldLabel, null, '名称'),
              h(Input, {
                value: newName,
                onChange: (e) => setNewName(e.target.value),
                placeholder: '例如 mock-user.json',
                className: 'font-mono text-xs',
              }),
            ),
            h(
              Field,
              null,
              h(FieldLabel, null, '正文内容'),
              h(Textarea, {
                value: newBody,
                onChange: (e) => setNewBody(e.target.value),
                className: 'min-h-32 font-mono text-xs',
              }),
            ),
          ),
          h(
            DialogFooter,
            null,
            h(Button, { variant: 'ghost', onClick: () => setNewOpen(false) }, '取消'),
            h(
              Button,
              {
                disabled: busy || !newName.trim(),
                onClick: () =>
                  void run(
                    () => rpc.call('valueSet', { storage: instance.storage, name: newName.trim(), value: newBody }),
                    '创建 Value 失败',
                    `已创建 ${newName.trim()}`,
                  ).then((res) => {
                    if (res) {
                      const createdName = newName.trim();
                      const createdKey = keyOf(createdName);
                      setLoadedEntry(createdKey, newBody);
                      deleteDraftEntry(createdKey);
                      setSelectedName(createdName);
                      setNewOpen(false);
                    }
                  }),
              },
              '创建',
            ),
          ),
        ),
      ),

      // 重命名弹窗
      h(
        Dialog,
        { open: renameOpen, onOpenChange: setRenameOpen },
        h(
          DialogContent,
          null,
          h(DialogHeader, null, h(DialogTitle, null, `重命名 ${activeName}`)),
          h(
            Field,
            null,
            h(FieldLabel, null, '新名称'),
            h(Input, {
              value: renameTarget,
              onChange: (e) => setRenameTarget(e.target.value),
              className: 'font-mono text-xs',
            }),
          ),
          h(
            DialogFooter,
            null,
            h(Button, { variant: 'ghost', onClick: () => setRenameOpen(false) }, '取消'),
            h(
              Button,
              {
                disabled: busy || !renameTarget.trim() || renameTarget.trim() === activeName,
                onClick: () => void renameValueItem(),
              },
              '确认重命名',
            ),
          ),
        ),
      ),

      h(ConfirmDialog, {
        open: Boolean(deleteTarget),
        onOpenChange: (open) => {
          if (!open) setDeleteTarget(null);
        },
        title: `删除 Value「${deleteTarget || ''}」`,
        description: '删除后引用该 Value 的规则将不再返回此正文。',
        confirmLabel: '删除',
        busy,
        onConfirm: async () => {
          if (!deleteTarget) return;
          const target = deleteTarget;
          const key = keyOf(target);
          const res = await run(
            () => rpc.call('valueRemove', { storage: instance.storage, name: target }),
            '删除 Value 失败',
            `已删除 ${target}`,
          );
          if (res) {
            deleteDraftEntry(key);
            deleteLoadedEntry(key);
          }
          setDeleteTarget(null);
        },
      }),
    );
  }

  function PresetsTab({ instance, busy, run, signalTick }) {
    const [presets, setPresets] = useState([]);
    const [profile, setProfile] = useState(null);
    const [selectedId, setSelectedId] = useState('');
    const [definition, setDefinition] = useState(null);
    const [revision, setRevision] = useState(null);
    const [variables, setVariables] = useState({});
    const [layers, setLayers] = useState({});
    const [localUrl, setLocalUrl] = useState('');
    const [preview, setPreview] = useState(null);
    const [importOpen, setImportOpen] = useState(false);
    const [importId, setImportId] = useState('');
    const [importTitle, setImportTitle] = useState('');
    const [importText, setImportText] = useState('');
    const [exportText, setExportText] = useState(null);
    const [deleteTarget, setDeleteTarget] = useState(null);

    useEffect(() => {
      let cancelled = false;
      rpc
        .call('presetList')
        .then((res) => {
          if (!cancelled) setPresets(Array.isArray(res?.presets) ? res.presets : []);
        })
        .catch(() => {
          if (!cancelled) setPresets([]);
        });
      return () => {
        cancelled = true;
      };
    }, [signalTick]);

    useEffect(() => {
      if (!instance?.storage) return;
      let cancelled = false;
      rpc
        .call('profileGet', { storage: instance.storage })
        .then((res) => {
          if (!cancelled) setProfile(res?.profile ?? null);
        })
        .catch(() => {
          if (!cancelled) setProfile(null);
        });
      return () => {
        cancelled = true;
      };
    }, [instance?.storage, signalTick]);

    const activePresetId = presets.some((p) => p.id === selectedId)
      ? selectedId
      : (presets.find((p) => p.id === profile?.presetId)?.id ?? presets[0]?.id ?? '');

    useEffect(() => {
      if (!activePresetId) return;
      let cancelled = false;
      rpc
        .call('presetGet', { id: activePresetId })
        .then((res) => {
          if (cancelled) return;
          const def = res.definition;
          setDefinition(def);
          setRevision(res.revision);
          const nextVars = {};
          for (const [k, d] of Object.entries(def?.variables ?? {})) {
            nextVars[k] = d.default ?? '';
          }
          setVariables(nextVars);
          const nextLayers = {};
          for (const layer of def?.layers ?? []) {
            nextLayers[layer.id] = layer.enabled !== false;
          }
          setLayers(nextLayers);
          setPreview(null);
        })
        .catch(() => {
          if (!cancelled) setDefinition(null);
        });
      return () => {
        cancelled = true;
      };
    }, [activePresetId]);

    const doPreview = async (scenarioOverride) => {
      if (!activePresetId) return null;
      try {
        const res = await rpc.call('presetPreview', {
          storage: instance.storage,
          id: activePresetId,
          variables,
          ...(localUrl.trim() ? { localUrl: localUrl.trim() } : {}),
          ...(scenarioOverride ? { scenario: scenarioOverride } : { layers }),
        });
        setPreview(res);
        return res;
      } catch (err) {
        notifyError('预设预览失败', err);
        return null;
      }
    };

    const doApply = async (scenarioOverride) => {
      if (!instance.alive) {
        notifyError('无法应用预设', '请先启动实例');
        return;
      }
      let currentPreview = preview;
      if (!currentPreview || scenarioOverride) {
        currentPreview = await doPreview(scenarioOverride);
      }
      if (!currentPreview || (currentPreview.errors?.length ?? 0) > 0) return;
      await run(
        () =>
          rpc.call('presetApply', {
            storage: instance.storage,
            id: activePresetId,
            revision,
            variables,
            ...(localUrl.trim() ? { localUrl: localUrl.trim() } : {}),
            ...(scenarioOverride ? { scenario: scenarioOverride } : { layers }),
            expectedHash: currentPreview.hash,
            allowWarnings: true,
          }),
        '应用预设失败',
        '预设已应用到实例',
        `${currentPreview.lineCount} 行 · ${currentPreview.hash.slice(0, 10)}`,
      );
    };

    const doImportSave = async () => {
      if (!importText.trim()) return;
      const res = await run(async () => {
        const imported = await rpc.call('presetImport', {
          text: importText,
          id: importId.trim() || undefined,
          title: importTitle.trim() || undefined,
        });
        if (!imported.ok) {
          throw new Error(imported.errors?.map((e) => e.message).join('; ') || '导入失败');
        }
        const def = { ...imported.draft };
        delete def.draft;
        return rpc.call('presetSave', { definition: def });
      }, '导入规则为预设失败');
      if (res?.presetId) {
        setSelectedId(res.presetId);
        setImportOpen(false);
        notifySuccess('已保存为预设', `${res.presetId} · r${res.revision}`);
      }
    };

    const doImportFromCurrentRule = async () => {
      try {
        const res = await rpc.call('ruleGet', { storage: instance.storage, name: 'warren' });
        if (res?.rule?.data) {
          setImportText(res.rule.data);
          notifyInfo('已读取当前实例 warren 规则组');
        } else {
          notifyInfo('当前实例暂无 warren 规则组');
        }
      } catch (err) {
        notifyError('读取当前规则失败', err);
      }
    };

    return h(
      'div',
      { className: 'flex h-full min-h-0 flex-col overflow-hidden bg-canvas', 'data-slot': 'whistle-presets' },
      // 顶部场景切换条 + Profile 状态
      h(
        'div',
        { className: 'flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-4 py-2.5 text-xs' },
        h(
          'div',
          { className: 'flex flex-wrap items-center gap-1.5' },
          h('span', { className: 'font-medium text-muted-foreground' }, '一键场景切换：'),
          ...SCENARIO_LIST.map((sc) =>
            h(
              Button,
              {
                key: sc.id,
                size: 'xs',
                variant: 'outline',
                disabled: busy || !instance.alive || !activePresetId,
                title: sc.desc,
                onClick: () => void doApply(sc.id),
              },
              sc.label,
            ),
          ),
        ),
        profile
          ? h(
              'div',
              { className: 'ml-auto flex items-center gap-2' },
              h(
                Badge,
                { variant: 'success', className: 'font-mono text-[11px]' },
                `已应用 ${profile.presetId} r${profile.revision}`,
              ),
              h(
                Button,
                {
                  size: 'xs',
                  variant: 'ghost',
                  disabled: busy,
                  onClick: () =>
                    void run(
                      () => rpc.call('profileClear', { storage: instance.storage }),
                      '清除 Profile 记录失败',
                      '已清除预设应用记录',
                    ),
                },
                '清除记录',
              ),
            )
          : null,
        h(
          Button,
          {
            size: 'xs',
            className: profile ? '' : 'ml-auto',
            onClick: () => {
              setImportId('');
              setImportTitle('');
              setImportText('');
              setImportOpen(true);
            },
          },
          h(Icon, { name: 'Plus', className: 'size-3' }),
          '导入规则为预设',
        ),
      ),

      // 主体左右分栏
      presets.length === 0
        ? h(
            'div',
            { className: 'flex flex-1 items-center justify-center p-6' },
            h(
              'div',
              { className: cn(cardSurfaceClass, 'max-w-md p-6') },
              h(
                Empty,
                null,
                h(
                  EmptyHeader,
                  null,
                  h(EmptyMedia, { variant: 'icon' }, h(Icon, { name: 'Sliders' })),
                  h(EmptyTitle, null, '还没有已保存的预设'),
                  h(
                    EmptyDescription,
                    null,
                    '点击上方「导入规则为预设」，把现有 Whistle 规则导入为可按场景切换的结构化预设。',
                  ),
                ),
              ),
            ),
          )
        : h(
            'div',
            { className: 'flex min-h-0 flex-1 overflow-hidden' },
            // 左预设列表
            h(
              'aside',
              {
                className:
                  'flex w-[244px] shrink-0 flex-col gap-1 border-r border-border bg-sheet-inset/35 min-h-0 overflow-y-auto p-2',
              },
              ...presets.map((preset) => {
                const isSelected = activePresetId === preset.id;
                return h(
                  'div',
                  {
                    key: preset.id,
                    className: cn(
                      'group/preset-row flex items-center gap-1.5 rounded-[var(--radius-md)] border px-2.5 py-2 transition-none',
                      isSelected
                        ? 'border-surface-selected-border bg-surface-selected'
                        : 'border-transparent hover:bg-surface-hover',
                    ),
                  },
                  h(
                    'button',
                    {
                      type: 'button',
                      onClick: () => setSelectedId(preset.id),
                      className:
                        'flex min-w-0 flex-1 cursor-pointer flex-col gap-0.5 text-left outline-none focus-visible:[box-shadow:0_0_0_1px_var(--border-focus)]',
                    },
                    h('span', { className: 'truncate text-xs font-medium text-foreground' }, preset.name),
                    h(
                      'span',
                      {
                        className:
                          'truncate font-mono text-[length:var(--font-size-micro)] text-muted-foreground tabular-nums',
                      },
                      `${preset.id} · r${preset.revision}`,
                    ),
                  ),
                  h(
                    'div',
                    {
                      className: cn(
                        'flex shrink-0 items-center gap-0.5 transition-opacity',
                        isSelected
                          ? 'opacity-100'
                          : 'opacity-0 group-hover/preset-row:opacity-100 focus-within:opacity-100',
                      ),
                    },
                    h(
                      IconButton,
                      {
                        size: 'icon-xs',
                        variant: 'ghost',
                        title: '导出 JSON',
                        'aria-label': `导出预设 ${preset.name}`,
                        onClick: () =>
                          void rpc
                            .call('presetExport', { id: preset.id })
                            .then((res) => setExportText(JSON.stringify(res.definition, null, 2)))
                            .catch((err) => notifyError('导出预设失败', err)),
                      },
                      h(Icon, { name: 'Download', className: 'size-3' }),
                    ),
                    h(
                      IconButton,
                      {
                        size: 'icon-xs',
                        variant: 'destructive-ghost',
                        title: '删除预设',
                        'aria-label': `删除预设 ${preset.name}`,
                        onClick: () => setDeleteTarget(preset.id),
                      },
                      h(Icon, { name: 'Trash', className: 'size-3' }),
                    ),
                  ),
                );
              }),
            ),

            // 右预设合成与预览工作台
            h(
              'section',
              { className: 'flex min-w-0 flex-1 flex-col gap-3 overflow-y-auto bg-canvas p-4 text-xs' },
              definition
                ? h(
                    React.Fragment,
                    null,
                    h(
                      'div',
                      { className: 'flex flex-wrap items-center gap-2' },
                      h('span', { className: 'text-sm font-semibold text-foreground' }, definition.name),
                      h(Badge, { variant: 'outline', className: 'font-mono' }, `${definition.id} · r${revision}`),
                      h(
                        'div',
                        { className: 'ml-auto flex items-center gap-1.5' },
                        h(Button, { size: 'xs', variant: 'outline', onClick: () => void doPreview() }, '预览合成'),
                        h(
                          Button,
                          {
                            size: 'xs',
                            variant: 'default',
                            disabled: busy || !instance.alive,
                            onClick: () => void doApply(),
                          },
                          '应用到当前实例',
                        ),
                      ),
                    ),

                    h(
                      'div',
                      { className: cn(cardSurfaceClass, 'flex flex-col gap-3 p-3.5') },
                      h(
                        Field,
                        null,
                        h(FieldLabel, null, '本地服务地址（可选，自动提取端口）'),
                        h(Input, {
                          value: localUrl,
                          onChange: (e) => {
                            setLocalUrl(e.target.value);
                            setPreview(null);
                          },
                          placeholder: 'http://127.0.0.1:5173',
                          className: 'font-mono text-xs',
                        }),
                      ),
                      Object.keys(definition.variables || {}).length > 0
                        ? h(
                            'div',
                            { className: 'grid grid-cols-1 gap-2.5 sm:grid-cols-2' },
                            ...Object.entries(definition.variables).map(([key, desc]) =>
                              h(
                                Field,
                                { key },
                                h(FieldLabel, null, `${desc.label || key}${desc.required ? ' *' : ''}`),
                                h(Input, {
                                  value: String(variables[key] ?? ''),
                                  onChange: (e) => {
                                    setVariables({ ...variables, [key]: e.target.value });
                                    setPreview(null);
                                  },
                                  className: 'font-mono text-xs',
                                }),
                              ),
                            ),
                          )
                        : null,
                    ),

                    h(
                      'div',
                      { className: cn(cardSurfaceClass, 'flex flex-col gap-2.5 p-3.5') },
                      h(
                        'span',
                        { className: 'font-medium text-foreground' },
                        `规则层 (${(definition.layers || []).length})`,
                      ),
                      h(
                        'div',
                        { className: 'grid grid-cols-1 gap-2 sm:grid-cols-2' },
                        ...(definition.layers || []).map((layer) =>
                          h(
                            'label',
                            {
                              key: layer.id,
                              className:
                                'flex items-center justify-between gap-2 rounded-[var(--radius-md)] border border-border bg-sheet-inset px-3 py-2 text-xs',
                            },
                            h(
                              'span',
                              { className: 'truncate font-mono text-foreground' },
                              `${layer.id} (${layer.kind})`,
                            ),
                            h(Switch, {
                              size: 'sm',
                              checked: Boolean(layers[layer.id]),
                              onCheckedChange: (checked) => {
                                setLayers({ ...layers, [layer.id]: Boolean(checked) });
                                setPreview(null);
                              },
                            }),
                          ),
                        ),
                      ),
                    ),

                    preview
                      ? h(
                          'div',
                          { className: cn(cardSurfaceClass, 'flex flex-col gap-2 p-3.5') },
                          h(
                            'div',
                            { className: 'flex items-center justify-between' },
                            h(
                              'span',
                              { className: 'font-medium text-foreground tabular-nums' },
                              `预览结果：${preview.lineCount} 行 · ${preview.charCount} 字符`,
                            ),
                            h(
                              'span',
                              { className: 'font-mono text-[11px] text-muted-foreground' },
                              preview.hash.slice(0, 12),
                            ),
                          ),
                          ...(preview.errors || []).map((e, i) =>
                            h('p', { key: `pe-${i}-${e.message}`, className: 'text-[var(--danger-text)]' }, e.message),
                          ),
                          ...(preview.warnings || []).map((w, i) =>
                            h('p', { key: `pw-${i}-${w.message}`, className: 'text-[var(--warning-text)]' }, w.message),
                          ),
                          h(
                            'pre',
                            {
                              className:
                                'max-h-60 overflow-auto rounded-[var(--radius-md)] border border-border bg-sheet-inset p-3 font-mono text-[11px] leading-[1.6] text-foreground',
                            },
                            preview.rules || '# (空规则)',
                          ),
                        )
                      : null,
                  )
                : null,
            ),
          ),

      // 导入规则为预设弹窗
      h(
        Dialog,
        { open: importOpen, onOpenChange: setImportOpen },
        h(
          DialogContent,
          null,
          h(
            DialogHeader,
            null,
            h(DialogTitle, null, '导入规则为预设'),
            h(
              DialogDescription,
              null,
              '支持粘贴 Whistle 规则文本或从当前实例 warren 组读取，自动分层保存为可切换预设。',
            ),
          ),
          h(
            'div',
            { className: 'flex flex-col gap-3' },
            h(
              'div',
              { className: 'grid grid-cols-2 gap-2' },
              h(
                Field,
                null,
                h(FieldLabel, null, '预设 ID（可选）'),
                h(Input, { value: importId, onChange: (e) => setImportId(e.target.value), placeholder: 'my-project' }),
              ),
              h(
                Field,
                null,
                h(FieldLabel, null, '预设名称（可选）'),
                h(Input, {
                  value: importTitle,
                  onChange: (e) => setImportTitle(e.target.value),
                  placeholder: '项目代理预设',
                }),
              ),
            ),
            h(
              Field,
              null,
              h(
                'div',
                { className: 'flex items-center justify-between' },
                h(FieldLabel, null, '规则文本'),
                instance.alive
                  ? h(
                      Button,
                      { size: 'xs', variant: 'ghost', onClick: () => void doImportFromCurrentRule() },
                      '读取 warren 规则组',
                    )
                  : null,
              ),
              h(Textarea, {
                value: importText,
                onChange: (e) => setImportText(e.target.value),
                placeholder: '粘贴 Whistle 规则文本…',
                className: 'min-h-36 font-mono text-xs',
              }),
            ),
          ),
          h(
            DialogFooter,
            null,
            h(Button, { variant: 'ghost', onClick: () => setImportOpen(false) }, '取消'),
            h(Button, { disabled: busy || !importText.trim(), onClick: () => void doImportSave() }, '导入并保存'),
          ),
        ),
      ),

      // 导出 JSON 查看弹窗
      h(
        Dialog,
        { open: Boolean(exportText), onOpenChange: (o) => !o && setExportText(null) },
        h(
          DialogContent,
          null,
          h(DialogHeader, null, h(DialogTitle, null, '预设 JSON 定义')),
          h(
            'pre',
            {
              className:
                'max-h-72 overflow-auto rounded-[var(--radius-md)] border border-border bg-sheet-inset p-3 font-mono text-[11px] leading-[1.6]',
            },
            exportText || '',
          ),
          h(
            DialogFooter,
            null,
            h(Button, { variant: 'outline', onClick: () => void copyText(exportText || '', '预设 JSON') }, '复制 JSON'),
            h(Button, { onClick: () => setExportText(null) }, '关闭'),
          ),
        ),
      ),

      h(ConfirmDialog, {
        open: Boolean(deleteTarget),
        onOpenChange: (o) => !o && setDeleteTarget(null),
        title: `删除预设「${deleteTarget || ''}」`,
        description: '删除后不可恢复，已写入实例的规则文本不会自动删改。',
        confirmLabel: '删除',
        busy,
        onConfirm: async () => {
          if (!deleteTarget) return;
          await run(() => rpc.call('presetDelete', { id: deleteTarget }), '删除预设失败', `已删除预设 ${deleteTarget}`);
          setDeleteTarget(null);
        },
      }),
    );
  }

  return { RulesTab, ValuesTab, PresetsTab };
}
