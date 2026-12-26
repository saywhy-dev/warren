/**
 * 账号新建与编辑表单视图（扩展字段安全守卫 / 密码生成器 / 读取与保存错误重试 / 草稿脏态）。
 * 无构建纯浏览器 ESM：严禁 JSX、TS 语法、CSS import 或裸 npm 包。
 */
import { createExtraFieldsSection } from './account-editor-extra.js';
import {
  ACCOUNT_LIMITS,
  ADVANCED_MATCH_FIELDS,
  EMPTY_ACCOUNT_FORM,
  SELECTOR_FIELDS,
  validateAccountForm,
} from './account-editor-validation.js';

export function createAccountEditorView(ctx) {
  const {
    h,
    React,
    rpc,
    shell,
    Badge,
    Button,
    Collapsible,
    CollapsibleContent,
    CollapsibleTrigger,
    Field,
    FieldDescription,
    FieldLabel,
    Icon,
    Input,
    ScrollArea,
    Separator,
    Switch,
    Textarea,
    cardSurfaceClass,
    cn,
    splitListText,
    formatSelectorTarget,
    parseSelectorInput,
    guardImeFormKeyDown,
    PasswordGeneratorPanel,
  } = ctx;
  const { useCallback, useEffect, useRef, useState } = React;
  const { ExtraFieldsSection, MatchModeField, renderEditorDomainBadge } = createExtraFieldsSection(ctx);

  function formFromAccount(account) {
    if (!account) return { ...EMPTY_ACCOUNT_FORM, extraRows: [] };
    const sel = account.selectors || {};
    const keys = Array.isArray(account.extraFieldKeys) ? account.extraFieldKeys : [];
    return {
      name: account.name || '',
      url: account.url || '',
      username: account.username || '',
      password: '',
      totpSecret: '',
      tags: account.tags || '',
      note: account.note || '',
      pinned: Boolean(account.pinned),
      urlsText: (account.urls || []).join('\n'),
      allowedHostsText: (account.allowedHosts || []).join(', '),
      displayAliasesText: (account.displayAliases || []).join(', '),
      envIdsText: (account.envIds || []).join(', '),
      matchMode: account.matchMode || 'auto',
      appHintsText: (account.appHints || []).join(', '),
      manualVerificationHint: account.manualVerificationHint || '',
      selUsername: formatSelectorTarget(sel.username),
      selPassword: formatSelectorTarget(sel.password),
      selTotp: formatSelectorTarget(sel.totp),
      selSubmit: formatSelectorTarget(sel.submit),
      extraRows: keys.map((key) => ({ origKey: key, key, value: '', loaded: false })),
    };
  }

  function AccountEditorView({
    editing,
    environmentId,
    space,
    busy,
    saveError = '',
    onClearSaveError,
    onDirtyChange,
    onSave,
    onCancel,
  }) {
    const [form, setForm] = useState(() => formFromAccount(editing));
    const [formDirty, setFormDirty] = useState(false);
    const [showPassword, setShowPassword] = useState(false);
    const [generatorOpen, setGeneratorOpen] = useState(false);
    const [advancedOpen, setAdvancedOpen] = useState(false);
    const [passwordDirty, setPasswordDirty] = useState(false);
    const [totpDirty, setTotpDirty] = useState(false);
    const [extraDirty, setExtraDirty] = useState(false);
    const [passwordLoaded, setPasswordLoaded] = useState(() => !editing?.hasPassword);
    const [totpLoaded, setTotpLoaded] = useState(() => !editing?.hasTotp);
    const [passwordLoadError, setPasswordLoadError] = useState('');
    const [totpLoadError, setTotpLoadError] = useState('');
    const [extraLoadErrors, setExtraLoadErrors] = useState({});
    const [detecting, setDetecting] = useState(false);
    const [touched, setTouched] = useState({});
    const [submitted, setSubmitted] = useState(false);
    const passwordDirtyRef = useRef(false);
    const totpDirtyRef = useRef(false);
    const dirtyExtraKeysRef = useRef(new Set());
    const mountedRef = useRef(true);

    useEffect(() => {
      mountedRef.current = true;
      return () => {
        mountedRef.current = false;
      };
    }, []);

    const isDirty = formDirty || passwordDirty || totpDirty || extraDirty;
    useEffect(() => {
      onDirtyChange?.(isDirty);
    }, [isDirty, onDirtyChange]);
    useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);

    const clearExtraError = useCallback((origKey) => {
      if (!origKey) return;
      setExtraLoadErrors((prev) => {
        if (!Object.hasOwn(prev, origKey)) return prev;
        const next = { ...prev };
        delete next[origKey];
        return next;
      });
    }, []);

    const loadSecretField = useCallback(
      (
        accountId,
        field,
        formKey,
        dirtyRef,
        setLoaded,
        setErr,
        fallbackMsg,
        isCancelled = () => !mountedRef.current,
      ) => {
        rpc
          .call('reveal', { id: accountId, field })
          .then((res) => {
            if (isCancelled() || dirtyRef.current) return;
            setErr('');
            setLoaded(true);
            setForm((prev) => ({ ...prev, [formKey]: String(res?.value ?? '') }));
          })
          .catch((err) => {
            if (isCancelled() || dirtyRef.current) return;
            setLoaded(false);
            setErr(String((err && err.message) || err || fallbackMsg));
          });
      },
      [],
    );

    const loadPasswordField = useCallback(
      (accountId, isCancelled) =>
        loadSecretField(
          accountId,
          'password',
          'password',
          passwordDirtyRef,
          setPasswordLoaded,
          setPasswordLoadError,
          '读取原密码失败',
          isCancelled,
        ),
      [loadSecretField],
    );

    const loadTotpField = useCallback(
      (accountId, isCancelled) =>
        loadSecretField(
          accountId,
          'totpSecret',
          'totpSecret',
          totpDirtyRef,
          setTotpLoaded,
          setTotpLoadError,
          '读取原 TOTP 密钥失败',
          isCancelled,
        ),
      [loadSecretField],
    );

    const loadExtraField = useCallback(
      (accountId, k, isCancelled = () => !mountedRef.current) => {
        rpc
          .call('reveal', { id: accountId, field: `extra:${k}` })
          .then((res) => {
            if (isCancelled() || dirtyExtraKeysRef.current.has(k)) return;
            clearExtraError(k);
            setForm((prev) => ({
              ...prev,
              extraRows: prev.extraRows.map((row) =>
                row.origKey === k && !dirtyExtraKeysRef.current.has(k)
                  ? { ...row, value: String(res?.value ?? ''), loaded: true }
                  : row,
              ),
            }));
          })
          .catch((err) => {
            if (isCancelled() || dirtyExtraKeysRef.current.has(k)) return;
            setExtraLoadErrors((prev) => ({
              ...prev,
              [k]: String((err && err.message) || err || '读取失败'),
            }));
          });
      },
      [clearExtraError],
    );

    useEffect(() => {
      if (!editing) return undefined;
      let cancelled = false;
      const isCancelled = () => cancelled;
      if (editing.hasPassword) loadPasswordField(editing.id, isCancelled);
      if (editing.hasTotp) loadTotpField(editing.id, isCancelled);
      for (const k of Array.isArray(editing.extraFieldKeys) ? editing.extraFieldKeys : []) {
        loadExtraField(editing.id, k, isCancelled);
      }
      return () => {
        cancelled = true;
      };
    }, [editing, loadPasswordField, loadTotpField, loadExtraField]);

    const validation = validateAccountForm(form, splitListText);
    const fieldErrorOf = (key) => (submitted || touched[key] ? validation.errors[key] || '' : '');
    const setField = (key, value) => {
      setFormDirty(true);
      setTouched((prev) => (prev[key] ? prev : { ...prev, [key]: true }));
      onClearSaveError?.();
      setForm((prev) => ({ ...prev, [key]: value }));
    };

    const fillSelectorsFromPage = async () => {
      if (!environmentId) return shell.notify('error', '当前没有选中的环境');
      setDetecting(true);
      try {
        const res = await rpc.call('detectFields', { environmentId, space });
        const f = res?.fields || {};
        setFormDirty(true);
        setForm((prev) => ({
          ...prev,
          selUsername: formatSelectorTarget(f.username?.target ?? f.username?.selector) || prev.selUsername,
          selPassword: formatSelectorTarget(f.password?.target ?? f.password?.selector) || prev.selPassword,
          selTotp: formatSelectorTarget(f.totp?.target ?? f.totp?.selector) || prev.selTotp,
          selSubmit: formatSelectorTarget(f.submit?.target ?? f.submit?.selector) || prev.selSubmit,
        }));
        shell.notify('success', '已从当前页探测并填入选择器');
      } catch (err) {
        shell.notify('error', '探测页面登录框失败', String((err && err.message) || err));
      } finally {
        setDetecting(false);
      }
    };

    const submit = async (event) => {
      event.preventDefault();
      setSubmitted(true);
      if (validation.firstError) {
        if (validation.errors.allowedHostsText || validation.errors.manualVerificationHint) setAdvancedOpen(true);
        return shell.notify('error', '请修正表单错误', validation.firstError);
      }

      const selectors = {};
      for (const [k, rawVal] of [
        ['username', form.selUsername],
        ['password', form.selPassword],
        ['totp', form.selTotp],
        ['submit', form.selSubmit],
      ]) {
        const parsed = parseSelectorInput(rawVal);
        if (parsed !== undefined) selectors[k] = parsed;
      }
      if (editing?.selectors) {
        for (const [k, v] of Object.entries(editing.selectors)) {
          if (!['username', 'password', 'totp', 'submit'].includes(k) && v) selectors[k] = v;
        }
      }

      const payload = {
        name: form.name.trim(),
        url: form.url.trim(),
        username: form.username.trim(),
        note: form.note.trim(),
        tags: form.tags.trim(),
        pinned: Boolean(form.pinned),
        urls: splitListText(form.urlsText),
        allowedHosts: splitListText(form.allowedHostsText),
        displayAliases: splitListText(form.displayAliasesText),
        envIds: splitListText(form.envIdsText),
        matchMode: form.matchMode || 'auto',
        appHints: splitListText(form.appHintsText),
        manualVerificationHint: form.manualVerificationHint.trim(),
        selectors,
      };

      if (!editing) {
        payload.password = form.password;
        if (form.totpSecret.trim()) payload.totpSecret = form.totpSecret.trim();
      } else {
        payload.id = editing.id;
        if (passwordDirty || form.password) payload.password = form.password;
        if (totpDirty || form.totpSecret.trim()) payload.totpSecret = form.totpSecret.trim();
      }

      const failedExtraRows = editing
        ? form.extraRows.filter((row) => !row.loaded && row.origKey && Object.hasOwn(extraLoadErrors, row.origKey))
        : [];
      if (failedExtraRows.length > 0) {
        setAdvancedOpen(true);
        shell.notify(
          'error',
          '无法保存扩展字段',
          `扩展字段「${failedExtraRows.map((row) => row.key || row.origKey).join('、')}」读取失败，请先点击重试读取或手动填写后再保存`,
        );
        return;
      }
      if (editing && form.extraRows.some((row) => !row.loaded)) {
        setAdvancedOpen(true);
        shell.notify('error', '扩展字段原值仍在读取中', '请稍候待原有扩展字段加载完成或手动填写后再保存');
        return;
      }

      const allExtraLoaded = form.extraRows.every((row) => row.loaded);
      if (!editing || extraDirty || allExtraLoaded) {
        const extraFields = {};
        for (const row of form.extraRows) {
          const k = row.key.trim();
          if (k) extraFields[k] = row.value;
        }
        if (!editing) {
          if (Object.keys(extraFields).length > 0) payload.extraFields = extraFields;
        } else if (allExtraLoaded) {
          payload.extraFields = extraFields;
        }
      }
      await onSave(payload);
    };

    const handleFormKeyDown = (event) => {
      if (guardImeFormKeyDown(event)) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        onCancel?.();
      }
    };

    const renderRetryNotice = (msg, onRetry) =>
      h(
        'div',
        { className: 'mt-1 flex items-center justify-between gap-2 text-[11px] text-danger-text' },
        h('span', null, msg),
        h(Button, { type: 'button', size: 'xs', variant: 'outline', onClick: onRetry }, '重试读取'),
      );

    const renderInputField = (fieldKey, label, opts = {}) => {
      const maxLen = opts.maxLength ?? ACCOUNT_LIMITS[fieldKey];
      const errText = fieldErrorOf(fieldKey);
      const valStr = String(form[fieldKey] ?? '');
      return h(
        Field,
        { key: fieldKey },
        h(
          'div',
          { className: 'flex items-center justify-between gap-2' },
          h(
            FieldLabel,
            opts.id ? { htmlFor: opts.id, className: opts.labelClass } : { className: opts.labelClass },
            label,
          ),
          maxLen
            ? h(
                'span',
                { className: 'font-mono text-[10px] text-subtle-foreground tabular-nums' },
                `${valStr.length}/${maxLen}`,
              )
            : null,
        ),
        h(opts.multiline ? Textarea : Input, {
          ...(opts.id ? { id: opts.id } : {}),
          ...(opts.autoComplete ? { autoComplete: opts.autoComplete } : {}),
          ...(maxLen ? { maxLength: maxLen } : {}),
          ...(errText ? { 'aria-invalid': true } : {}),
          value: form[fieldKey],
          placeholder: opts.placeholder,
          className: cn(opts.className, errText && 'border-danger-border'),
          onBlur: () => setTouched((prev) => ({ ...prev, [fieldKey]: true })),
          onChange: (event) => setField(fieldKey, event.target.value),
        }),
        errText ? h('p', { role: 'alert', className: 'text-[11px] text-danger-text' }, errText) : null,
      );
    };

    const updateExtraRow = (idx, patch) =>
      setForm((prev) => ({
        ...prev,
        extraRows: prev.extraRows.map((r, i) => (i === idx ? { ...r, ...patch } : r)),
      }));

    const removeExtraRow = (idx, origKey) => {
      if (origKey) {
        dirtyExtraKeysRef.current.add(origKey);
        clearExtraError(origKey);
      }
      setExtraDirty(true);
      setForm((prev) => ({ ...prev, extraRows: prev.extraRows.filter((_, i) => i !== idx) }));
    };

    const passwordPlaceholder =
      editing && editing.hasPassword && !passwordDirty
        ? passwordLoadError
          ? '原密码读取失败，可重试或输入新密码'
          : passwordLoaded
            ? '留空保持不变'
            : '读取原密码中或留空保持不变'
        : '输入密码';

    return h(
      'form',
      {
        onSubmit: submit,
        onKeyDown: handleFormKeyDown,
        className: 'flex h-full min-h-0 flex-col bg-canvas',
        'data-slot': 'account-editor',
      },
      h(
        'div',
        { className: 'flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-divider px-6 py-4' },
        h(
          'div',
          { className: 'flex items-center gap-2.5' },
          h(
            'h2',
            { className: 'text-[17px] font-semibold tracking-tight text-foreground' },
            editing ? `编辑「${editing.name}」` : '新建账号',
          ),
          h(Badge, { variant: 'warning' }, '本地 data.db 明文保存'),
          renderEditorDomainBadge(editing),
          isDirty ? h(Badge, { variant: 'secondary' }, '未保存') : null,
        ),
        h(
          'div',
          { className: 'flex items-center gap-2' },
          h(Button, { type: 'button', size: 'sm', variant: 'outline', onClick: onCancel }, '取消'),
          h(
            Button,
            { type: 'submit', size: 'sm', disabled: busy || Boolean(validation.firstError && submitted) },
            h(Icon, { name: 'Save', className: 'size-3.5' }),
            busy ? '保存中…' : editing ? '保存修改' : '创建账号',
          ),
        ),
      ),

      saveError
        ? h(
            'div',
            {
              'data-slot': 'account-save-error',
              className:
                'flex shrink-0 items-center justify-between gap-2 border-b border-danger-border/40 bg-danger-soft/70 px-6 py-2 text-xs text-danger-text',
            },
            h('span', { className: 'min-w-0 flex-1' }, `保存失败：${saveError}`),
            h(
              Button,
              { type: 'submit', size: 'xs', variant: 'outline', disabled: busy || !form.name.trim() },
              '重试保存',
            ),
          )
        : null,

      h(
        ScrollArea,
        { className: 'min-h-0 flex-1' },
        h(
          'div',
          { className: 'flex max-w-3xl flex-col gap-4 p-6' },
          h(
            'div',
            { className: cn(cardSurfaceClass, 'flex flex-col gap-4') },
            h('h3', { className: 'text-[13px] font-medium text-foreground' }, '基础站点与凭据'),
            h(
              'div',
              { className: 'grid gap-3.5 sm:grid-cols-2' },
              renderInputField('name', '站点 / 名称 *', { id: 'acc-name', placeholder: '例如：GitHub 测试账号' }),
              renderInputField('url', '主网址', { id: 'acc-url', placeholder: 'https://example.com/login' }),
              renderInputField('username', '账号 / 用户名', {
                id: 'acc-username',
                autoComplete: 'off',
                placeholder: 'name@example.com',
              }),
              h(
                Field,
                null,
                h(FieldLabel, { htmlFor: 'acc-password' }, '密码'),
                h(
                  'div',
                  { className: 'flex items-center gap-1.5' },
                  h(Input, {
                    id: 'acc-password',
                    type: showPassword ? 'text' : 'password',
                    maxLength: ACCOUNT_LIMITS.password,
                    value: form.password,
                    autoComplete: 'off',
                    placeholder: passwordPlaceholder,
                    className: 'min-w-0 flex-1 font-mono',
                    onChange: (event) => {
                      passwordDirtyRef.current = true;
                      setPasswordDirty(true);
                      setPasswordLoadError('');
                      setField('password', event.target.value);
                    },
                  }),
                  h(
                    Button,
                    { type: 'button', size: 'sm', variant: 'outline', onClick: () => setShowPassword((prev) => !prev) },
                    showPassword ? '隐藏' : '显示',
                  ),
                  h(
                    Button,
                    {
                      type: 'button',
                      size: 'sm',
                      variant: generatorOpen ? 'secondary' : 'outline',
                      onClick: () => setGeneratorOpen((prev) => !prev),
                    },
                    h(Icon, { name: 'Sparkles', className: 'size-3.5' }),
                    '生成',
                  ),
                ),
                passwordLoadError && editing
                  ? renderRetryNotice(`原密码读取失败：${passwordLoadError}`, () => {
                      setPasswordLoadError('');
                      loadPasswordField(editing.id);
                    })
                  : null,
              ),
            ),

            generatorOpen
              ? h(PasswordGeneratorPanel, {
                  onApply: (pwd) => {
                    passwordDirtyRef.current = true;
                    setPasswordDirty(true);
                    setPasswordLoadError('');
                    setField('password', pwd);
                    setShowPassword(true);
                    setGeneratorOpen(false);
                  },
                })
              : null,

            h(
              'div',
              { className: 'grid gap-3.5 border-t border-divider pt-3.5 sm:grid-cols-2' },
              h(
                Field,
                null,
                h(FieldLabel, { htmlFor: 'acc-totp' }, 'TOTP 密钥 / otpauth URI'),
                h(Input, {
                  id: 'acc-totp',
                  maxLength: ACCOUNT_LIMITS.totpSecret,
                  value: form.totpSecret,
                  autoComplete: 'off',
                  placeholder:
                    editing && editing.hasTotp && !totpDirty && !totpLoaded
                      ? '读取原 TOTP 密钥中…'
                      : 'JBSWY3DPEHPK3PXP 或 otpauth://totp/...',
                  className: 'font-mono text-xs',
                  onChange: (event) => {
                    totpDirtyRef.current = true;
                    setTotpDirty(true);
                    setTotpLoadError('');
                    setField('totpSecret', event.target.value);
                  },
                }),
                totpLoadError && editing
                  ? renderRetryNotice(`原 TOTP 读取失败：${totpLoadError}`, () => {
                      setTotpLoadError('');
                      loadTotpField(editing.id);
                    })
                  : h(FieldDescription, null, '支持 Base32 密钥或完整 otpauth:// URI（支持 SHA-1/256/512）。'),
              ),
              h(
                Field,
                null,
                h(FieldLabel, { htmlFor: 'acc-tags' }, '标签'),
                h(Input, {
                  id: 'acc-tags',
                  value: form.tags,
                  placeholder: '逗号分隔，如：测试, 管理后台, 2FA',
                  onChange: (event) => setField('tags', event.target.value),
                }),
                h(
                  'label',
                  { className: 'mt-1.5 flex cursor-pointer items-center gap-2 text-xs text-foreground select-none' },
                  h(Switch, {
                    size: 'sm',
                    checked: form.pinned,
                    onCheckedChange: (next) => setField('pinned', Boolean(next)),
                  }),
                  '置顶此账号（快捷浮窗与列表优先排序）',
                ),
              ),
            ),
          ),

          h(
            'div',
            { className: cn(cardSurfaceClass, 'flex flex-col gap-2.5') },
            renderInputField('note', '备注', {
              id: 'acc-note',
              multiline: true,
              className: 'min-h-20',
              placeholder: '角色、测试环境说明、注意事项…',
            }),
          ),

          h(
            Collapsible,
            { open: advancedOpen, onOpenChange: setAdvancedOpen },
            h(
              CollapsibleTrigger,
              {
                className:
                  'flex w-full items-center justify-between rounded-[var(--radius-lg)] border border-border bg-grouped px-4 py-3 text-[13px] font-medium text-foreground transition-none hover:bg-control-hover',
              },
              h(
                'span',
                { className: 'flex items-center gap-2' },
                h(Icon, { name: 'Sliders', className: 'size-3.5 text-muted-foreground' }),
                '高级匹配规则、选择器模板与扩展字段',
              ),
              h(Icon, {
                name: advancedOpen ? 'ChevronUp' : 'ChevronDown',
                className: 'size-3.5 text-muted-foreground',
              }),
            ),
            h(
              CollapsibleContent,
              null,
              h(
                'div',
                { className: cn(cardSurfaceClass, 'mt-2 flex flex-col gap-4') },
                h(
                  'div',
                  { className: 'grid gap-3.5 sm:grid-cols-2' },
                  ...ADVANCED_MATCH_FIELDS.map(([key, label, placeholder, multiline, className]) =>
                    renderInputField(key, label, { placeholder, multiline, className }),
                  ),
                ),
                h(MatchModeField, { value: form.matchMode, onChange: (val) => setField('matchMode', val) }),
                h(Separator),
                h(
                  'div',
                  { className: 'flex items-center justify-between gap-2' },
                  h('span', { className: 'text-xs font-medium text-foreground' }, '页面选择器模板（可选）'),
                  environmentId
                    ? h(
                        Button,
                        {
                          type: 'button',
                          size: 'xs',
                          variant: 'outline',
                          disabled: detecting,
                          onClick: () => void fillSelectorsFromPage(),
                        },
                        h(Icon, { name: 'Search', className: 'size-3' }),
                        detecting ? '探测中…' : '从当前页探测填入',
                      )
                    : null,
                ),
                h(
                  'div',
                  { className: 'grid gap-3 sm:grid-cols-2' },
                  ...SELECTOR_FIELDS.map(([fieldKey, label, placeholder]) =>
                    renderInputField(fieldKey, label, {
                      placeholder,
                      labelClass: 'text-xs',
                      className: 'font-mono text-xs',
                    }),
                  ),
                ),
                h(Separator),
                h(
                  'div',
                  { className: 'grid gap-3.5 sm:grid-cols-2' },
                  renderInputField('appHintsText', '应用线索（appHints）', { placeholder: '逗号分隔关键词' }),
                  renderInputField('manualVerificationHint', '人工验证提示（manualVerificationHint）', {
                    placeholder: '例如：需人工完成滑块或短信验证',
                  }),
                ),
                h(Separator),
                h(ExtraFieldsSection, {
                  editing,
                  extraRows: form.extraRows,
                  extraLoadErrors,
                  onAddRow: () => {
                    setExtraDirty(true);
                    setForm((prev) => ({
                      ...prev,
                      extraRows: [...prev.extraRows, { origKey: '', key: '', value: '', loaded: true }],
                    }));
                  },
                  onRenameKey: (idx, val) => {
                    setExtraDirty(true);
                    // 仅重命名 key 时不标记 origKey 已脏/已加载，保留在途 reveal 回填与提交拦截
                    updateExtraRow(idx, { key: val });
                  },
                  onChangeValue: (idx, origKey, val) => {
                    if (origKey) {
                      dirtyExtraKeysRef.current.add(origKey);
                      clearExtraError(origKey);
                    }
                    setExtraDirty(true);
                    updateExtraRow(idx, { value: val, loaded: true });
                  },
                  onRetryField: (origKey) => {
                    clearExtraError(origKey);
                    if (editing) loadExtraField(editing.id, origKey);
                  },
                  onRetryAll: () => {
                    if (!editing) return;
                    for (const origKey of Object.keys(extraLoadErrors)) {
                      clearExtraError(origKey);
                      loadExtraField(editing.id, origKey);
                    }
                  },
                  onRemoveRow: removeExtraRow,
                }),
              ),
            ),
          ),
        ),
      ),
    );
  }

  return { AccountEditorView };
}
