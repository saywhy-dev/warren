/**
 * Rules 规则语法校验、变更 Diff 预览与 ruleTest 命中诊断面板。
 * 无构建纯浏览器 ESM：严禁 JSX、TS 语法、CSS import 或裸 npm 包。
 */
export function createRuleDiagnosticsPanel(ctx) {
  const {
    h,
    Button,
    Checkbox,
    Collapsible,
    CollapsibleContent,
    CollapsibleTrigger,
    Icon,
    Input,
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
    cardSurfaceClass,
    cn,
    isImeEvent,
    RuleMatchResultView,
  } = ctx;

  function RuleDiagnosticsPanel({
    validation,
    diffResult,
    ruleTestOpen,
    onRuleTestOpenChange,
    testMethod,
    onTestMethodChange,
    testUrl,
    onTestUrlChange,
    includeDisabled,
    onIncludeDisabledChange,
    onRunRuleTest,
    testResult,
  }) {
    return h(
      ctx.React.Fragment,
      null,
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
      h(
        Collapsible,
        {
          open: ruleTestOpen,
          onOpenChange: onRuleTestOpenChange,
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
                { value: testMethod, onValueChange: onTestMethodChange },
                h(
                  SelectTrigger,
                  { className: 'w-24' },
                  h(SelectValue, null, (v) => v),
                ),
                h(
                  SelectContent,
                  null,
                  ...['GET', 'POST', 'PUT', 'DELETE', 'PATCH'].map((m) => h(SelectItem, { key: m, value: m }, m)),
                ),
              ),
              h(Input, {
                value: testUrl,
                onChange: (e) => onTestUrlChange(e.target.value),
                onKeyDown: (e) => {
                  if (isImeEvent(e)) return;
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    onRunRuleTest();
                  }
                },
                placeholder: 'https://api.example.com/v1/user',
                className: 'min-w-[200px] flex-1 font-mono text-xs',
              }),
              h(
                'label',
                { className: 'flex items-center gap-1.5 text-xs text-muted-foreground' },
                h(Checkbox, {
                  checked: includeDisabled,
                  onCheckedChange: (v) => onIncludeDisabledChange(Boolean(v)),
                }),
                h('span', null, '含未启用组'),
              ),
              h(Button, { size: 'xs', onClick: onRunRuleTest }, '诊断命中'),
            ),
            testResult ? h(RuleMatchResultView, { result: testResult }) : null,
          ),
        ),
      ),
    );
  }

  function NewRuleGroupDialog({ open, onOpenChange, name, onNameChange, body, onBodyChange, busy, onCreate }) {
    const {
      Dialog,
      DialogContent,
      DialogDescription,
      DialogFooter,
      DialogHeader,
      DialogTitle,
      Field,
      FieldLabel,
      Textarea,
    } = ctx;
    return h(
      Dialog,
      { open, onOpenChange },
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
              value: name,
              onChange: (e) => onNameChange(e.target.value),
              onKeyDown: (e) => {
                if (isImeEvent(e)) return;
                if (e.key === 'Enter' && !busy && name.trim()) {
                  e.preventDefault();
                  onCreate();
                }
              },
              placeholder: '例如 api-dev',
            }),
          ),
          h(
            Field,
            null,
            h(FieldLabel, null, '初始规则内容'),
            h(Textarea, {
              value: body,
              onChange: (e) => onBodyChange(e.target.value),
              placeholder: '例如：api.example.com 127.0.0.1:8080',
              className: 'min-h-28 font-mono text-xs',
            }),
          ),
        ),
        h(
          DialogFooter,
          null,
          h(Button, { variant: 'ghost', onClick: () => onOpenChange(false) }, '取消'),
          h(Button, { disabled: busy || !name.trim(), onClick: onCreate }, '创建并启用'),
        ),
      ),
    );
  }

  return { RuleDiagnosticsPanel, NewRuleGroupDialog };
}
