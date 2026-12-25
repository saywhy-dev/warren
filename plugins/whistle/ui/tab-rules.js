/**
 * 全屏工作台 Rules 子标签（规则组管理 + 行号编辑器 + 语法校验/Diff/命中诊断）。
 * 无构建纯浏览器 ESM：严禁 JSX、TS 语法、CSS import 或裸 npm 包。
 */
import { createRuleDiagnosticsPanel } from './rule-diagnostics.js';

export function createRulesTab(ctx) {
  const {
    h,
    React,
    rpc,
    Badge,
    Button,
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuTrigger,
    Icon,
    IconButton,
    Kbd,
    Switch,
    Textarea,
    cardSurfaceClass,
    cn,
    RULE_TEMPLATES,
    countRuleLines,
    errorMessage,
    notifySuccess,
    notifyError,
    notifyInfo,
    controlledTag,
    isImeEvent,
    computeSha256Hex,
    StoppedInstanceEmpty,
    ErrorBanner,
    ConfirmDialog,
  } = ctx;
  const { useEffect, useRef, useState } = React;
  const { RuleDiagnosticsPanel, NewRuleGroupDialog } = createRuleDiagnosticsPanel(ctx);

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

  function RulesTab({
    instance,
    busy,
    run,
    signalTick,
    rulesEnabled = true,
    toggleAllRules,
    toggling,
    onOpenPresets,
    onDirtyChange,
  }) {
    const [rulesView, setRulesView] = useState(null);
    const [rulesError, setRulesError] = useState('');
    const [reloadNonce, setReloadNonce] = useState(0);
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
          if (current && current.text === text && !current.hash) baseHashMapRef.current[key] = { text, hash };
        });
      }
    };

    useEffect(() => {
      if (!instance?.storage || !instance?.alive) return undefined;
      let cancelled = false;
      const storage = instance.storage;
      rpc
        .call('rules', { storage })
        .then((res) => {
          if (cancelled) return;
          setRulesView(res);
          setRulesError('');
          if (Array.isArray(res?.rules)) {
            for (const grp of res.rules) {
              // 有未保存草稿时冻结原基线，防止外部变更静默刷新后绕过 RULE_STALE 校验
              if (!Object.hasOwn(draftMapRef.current, `${storage}:${grp.name}`)) recordBaseline(storage, grp);
            }
          }
        })
        .catch((err) => {
          if (!cancelled) setRulesError(errorMessage(err));
        });
      return () => {
        cancelled = true;
      };
    }, [instance?.storage, instance?.alive, signalTick, reloadNonce]);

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
    const hasAnyDirty = groups.some((g) => {
      const k = draftKeyOf(g.name);
      return draftMap[k] !== undefined && draftMap[k] !== g.data;
    });
    const activeStaleNotice = staleNotice && staleNotice.key === activeDraftKey ? staleNotice : null;

    useEffect(() => {
      onDirtyChange?.(hasAnyDirty);
    }, [hasAnyDirty, onDirtyChange]);
    useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);

    const ensureBaselineForGroup = (grp) => {
      if (grp && instance?.storage && !Object.hasOwn(baseHashMapRef.current, draftKeyOf(grp.name))) {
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
        setDiffResult(
          await rpc.call('ruleDiff', { storage: instance.storage, name: activeGroup.name, rules: editorText }),
        );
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
        setRulesError('');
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
        if (err?.code === 'RULE_STALE' || /RULE_STALE|已经变了/.test(msg)) {
          setStaleNotice({ key, name: groupName });
          notifyError('规则组已在外部变更', '本地草稿已保留，请先点击「对比 Diff」核对差异后再处理。');
          rpc
            .call('rules', { storage })
            .then((latest) => mountedRef.current && latest && setRulesView(latest))
            .catch((refreshErr) => console.warn('[whistle] refresh rules after stale failed', refreshErr));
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
      setDraftEntry(
        draftKeyOf(activeGroup.name),
        trimmed ? `${trimmed}\n\n${template.snippet}\n` : `${template.snippet}\n`,
      );
      setValidation(null);
      setDiffResult(null);
      notifyInfo(`已插入模板：${template.label}`, '记得按 ⌘S 保存并热重载');
    };

    const createGroup = async () => {
      const name = newGroupName.trim();
      if (!name) return;
      const res = await run(
        () => rpc.call('ruleSet', { storage: instance.storage, name, rules: newGroupBody, allowErrors: true }),
        '新建规则组失败',
        `已创建并启用规则组 ${name}`,
      );
      if (res && Array.isArray(res.rules)) {
        const key = draftKeyOf(name);
        deleteDraftEntry(key);
        baseHashMapRef.current[key] = {
          text: newGroupBody,
          hash: typeof res.hash === 'string' && res.hash ? res.hash : undefined,
        };
        setRulesView(res);
        setSelectedName(name);
        setNewGroupOpen(false);
      }
    };

    const runRuleTest = () => {
      if (!testUrl.trim()) return;
      void rpc
        .call('ruleTest', { storage: instance.storage, url: testUrl.trim(), method: testMethod, includeDisabled })
        .then(setTestResult)
        .catch((err) => notifyError('规则命中测试失败', err));
    };

    const handleEditorKeyDown = (e) => {
      if (isImeEvent(e)) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        if (isDirty && !busy && !savingRule) void saveCurrent();
      }
    };

    if (!instance.alive) {
      return h(StoppedInstanceEmpty, {
        icon: 'Code',
        description: '请先在顶部工作台启动该 Whistle 实例，再读取与编辑规则组。',
      });
    }

    const diagnosticsPane = h(RuleDiagnosticsPanel, {
      validation,
      diffResult,
      ruleTestOpen,
      onRuleTestOpenChange: setRuleTestOpen,
      testMethod,
      onTestMethodChange: setTestMethod,
      testUrl,
      onTestUrlChange: setTestUrl,
      includeDisabled,
      onIncludeDisabledChange: setIncludeDisabled,
      onRunRuleTest: runRuleTest,
      testResult,
    });

    return h(
      'div',
      { className: 'flex h-full min-h-0 overflow-hidden bg-canvas', 'data-slot': 'whistle-rules' },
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
        h(ErrorBanner, {
          message: rulesError,
          className: 'm-2 rounded-[var(--radius-sm)] border px-2.5 py-1.5 text-[11px]',
          onRetry: () => {
            setRulesError('');
            setReloadNonce((n) => n + 1);
          },
        }),
        h(
          'div',
          { className: 'flex flex-1 min-h-0 flex-col gap-1 overflow-y-auto p-2' },
          groups.length === 0
            ? h('p', { className: 'px-2 py-4 text-center text-xs text-muted-foreground' }, '暂无规则组，点击上方新建')
            : groups.map((grp) => {
                const isSelected = activeGroup?.name === grp.name;
                const tag = controlledTag(grp.name);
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
                      `${countRuleLines(grp.data)} 条规则 · ${grp.selected ? '已启用' : '未启用'}`,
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
              { size: 'xs', variant: 'outline', className: 'w-full justify-between', onClick: () => onOpenPresets?.() },
              h('span', null, '切换到 Presets 预设'),
              h(Icon, { name: 'ChevronRight', className: 'size-3' }),
            ),
          ),
        ),
      ),

      h(
        'section',
        { className: 'flex min-w-0 flex-1 flex-col min-h-0 overflow-hidden bg-canvas' },
        activeGroup
          ? h(
              React.Fragment,
              null,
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
                    setDraftEntry(draftKeyOf(activeGroup.name), e.target.value);
                    setValidation(null);
                  },
                }),
                diagnosticsPane,
              ),
            )
          : h(
              'div',
              { className: 'flex flex-1 items-center justify-center p-6 text-xs text-muted-foreground' },
              '在左侧选择或新建一个规则组开始编辑。',
            ),
      ),

      h(NewRuleGroupDialog, {
        open: newGroupOpen,
        onOpenChange: setNewGroupOpen,
        name: newGroupName,
        onNameChange: setNewGroupName,
        body: newGroupBody,
        onBodyChange: setNewGroupBody,
        busy,
        onCreate: () => void createGroup(),
      }),

      h(ConfirmDialog, {
        open: Boolean(deleteTarget),
        onOpenChange: (open) => !open && setDeleteTarget(null),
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

  return { RulesTab, LineNumberEditor };
}
