/**
 * 导入/导出弹窗与全屏 Master-Detail 双栏账号管理工作台（06 屏 · railPage）。
 * 无构建纯浏览器 ESM：严禁 JSX、TS 语法、CSS import 或裸 npm 包。
 */
export function createWorkbenchViews(ctx, views) {
  const {
    h,
    React,
    rpc,
    host,
    shell,
    useSignal,
    Alert,
    AlertDescription,
    AlertTitle,
    AlertDialog,
    AlertDialogAction,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle,
    Badge,
    Button,
    Checkbox,
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
    Empty,
    EmptyDescription,
    EmptyHeader,
    EmptyMedia,
    EmptyTitle,
    Field,
    FieldLabel,
    Icon,
    IconButton,
    PluginBrandGlyph,
    Input,
    ResizableHandle,
    ResizablePanel,
    ResizablePanelGroup,
    ScrollArea,
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
    Spinner,
    Textarea,
    cn,
    SORT_OPTIONS,
    IMPORT_FORMAT_OPTIONS,
    IMPORT_STRATEGY_OPTIONS,
    hostOf,
    siteDomainOf,
    accountMatchesEnv,
    tagsOf,
    formatLocalDate,
    isImeEvent,
    createDirtyGuard,
    DirtyGuardDialog,
    copyText,
    sortLabelOf,
    SiteMonogram,
    PlaintextWarning,
  } = ctx;
  const { useCallback, useEffect, useMemo, useRef, useState } = React;
  const { AccountDetailView, AccountEditorView } = views;

  function groupAccountsByDomain(accounts) {
    const groups = [];
    const indexByDomain = new Map();
    for (const account of accounts) {
      const domain = siteDomainOf(account);
      let idx = indexByDomain.get(domain);
      if (idx === undefined) {
        idx = groups.length;
        indexByDomain.set(domain, idx);
        groups.push({ domain, items: [] });
      }
      groups[idx].items.push(account);
    }
    return groups;
  }

  function ImportDialog({ open, onOpenChange, onImported }) {
    const [format, setFormat] = useState('auto');
    const [strategy, setStrategy] = useState('skip');
    const [content, setContent] = useState('');
    const [busy, setBusy] = useState(false);
    const [result, setResult] = useState(null);
    const fileInputRef = useRef(null);

    const handleOpenChange = (nextOpen) => {
      if (nextOpen) setResult(null);
      onOpenChange(nextOpen);
    };

    const onFileChange = (event) => {
      const file = event.target.files?.[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        setContent(String(reader.result || ''));
        if (file.name.toLowerCase().endsWith('.json')) setFormat('json');
        else if (file.name.toLowerCase().endsWith('.csv')) setFormat('csv');
      };
      reader.readAsText(file);
    };

    const runImport = async () => {
      if (!content.trim()) {
        shell.notify('error', '请先粘贴导入文本或选择本地文件');
        return;
      }
      setBusy(true);
      try {
        const res = await rpc.call('importAccounts', { format, strategy, content });
        setResult(res);
        shell.notify(
          'success',
          '批量导入完成',
          `新增 ${res.imported} · 更新 ${res.updated} · 跳过 ${res.skipped} · 失败 ${res.failed}`,
        );
        onImported();
      } catch (err) {
        shell.notify('error', '导入失败', String((err && err.message) || err));
      } finally {
        setBusy(false);
      }
    };

    return h(
      Dialog,
      { open, onOpenChange: handleOpenChange },
      h(
        DialogContent,
        { className: 'sm:max-w-[540px]' },
        h(
          'div',
          { className: 'flex flex-col gap-3' },
          h(
            DialogHeader,
            null,
            h(DialogTitle, null, '批量导入账号'),
            h(DialogDescription, null, '支持 Warren 导出 JSON、通用 CSV 与 Chrome 密码导出 CSV。'),
          ),
          h(
            'div',
            { className: 'grid gap-3 sm:grid-cols-2' },
            h(
              Field,
              null,
              h(FieldLabel, null, '数据格式'),
              h(
                Select,
                { value: format, onValueChange: (v) => setFormat(String(v || 'auto')) },
                h(
                  SelectTrigger,
                  null,
                  h(SelectValue, null, IMPORT_FORMAT_OPTIONS.find((o) => o.value === format)?.label || format),
                ),
                h(
                  SelectContent,
                  null,
                  ...IMPORT_FORMAT_OPTIONS.map((opt) => h(SelectItem, { key: opt.value, value: opt.value }, opt.label)),
                ),
              ),
            ),
            h(
              Field,
              null,
              h(FieldLabel, null, '去重策略'),
              h(
                Select,
                { value: strategy, onValueChange: (v) => setStrategy(String(v || 'skip')) },
                h(
                  SelectTrigger,
                  null,
                  h(SelectValue, null, IMPORT_STRATEGY_OPTIONS.find((o) => o.value === strategy)?.label || strategy),
                ),
                h(
                  SelectContent,
                  null,
                  ...IMPORT_STRATEGY_OPTIONS.map((opt) =>
                    h(SelectItem, { key: opt.value, value: opt.value }, opt.label),
                  ),
                ),
              ),
            ),
          ),
          h(
            'div',
            { className: 'flex items-center justify-between gap-2' },
            h('span', { className: 'text-xs text-muted-foreground' }, '选择文件或直接粘贴内容'),
            h(
              React.Fragment,
              null,
              h('input', {
                ref: fileInputRef,
                type: 'file',
                accept: '.json,.csv,.txt',
                className: 'hidden',
                onChange: onFileChange,
              }),
              h(
                Button,
                { size: 'xs', variant: 'outline', onClick: () => fileInputRef.current?.click() },
                h(Icon, { name: 'FolderOpen', className: 'size-3.5' }),
                '选择本地文件',
              ),
            ),
          ),
          h(Textarea, {
            value: content,
            className: 'min-h-36 font-mono text-xs',
            placeholder: '粘贴 JSON（{"accounts":[...]} 或 [...]）或 CSV（name,url,username,password,...）',
            onChange: (event) => setContent(event.target.value),
          }),
          result
            ? h(
                'div',
                {
                  className:
                    'flex flex-col gap-1.5 rounded-[var(--radius-lg)] border border-border bg-sheet-inset p-3 text-xs',
                },
                h(
                  'div',
                  { className: 'flex flex-wrap gap-3 font-medium text-foreground' },
                  h('span', { className: 'text-success-text' }, `新增 ${result.imported}`),
                  h('span', { className: 'text-accent-text' }, `更新 ${result.updated}`),
                  h('span', { className: 'text-muted-foreground' }, `跳过 ${result.skipped}`),
                  result.failed > 0 ? h('span', { className: 'text-danger-text' }, `失败 ${result.failed}`) : null,
                ),
                Array.isArray(result.errors) && result.errors.length > 0
                  ? h(
                      'div',
                      { className: 'max-h-24 overflow-y-auto text-[11px] text-danger-text' },
                      ...result.errors.map((e, i) =>
                        h('div', { key: i }, `#${e.index + 1} ${e.name || ''}: ${e.message}`),
                      ),
                    )
                  : null,
              )
            : null,
          h(
            DialogFooter,
            null,
            h(Button, { variant: 'ghost', onClick: () => handleOpenChange(false) }, '关闭'),
            h(
              Button,
              { disabled: busy || !content.trim(), onClick: () => void runImport() },
              busy ? '导入中…' : '开始导入',
            ),
          ),
        ),
      ),
    );
  }

  function ExportDialog({ open, onOpenChange }) {
    const [includeDeleted, setIncludeDeleted] = useState(false);
    const [busy, setBusy] = useState(false);
    const [exportedJson, setExportedJson] = useState('');

    const handleOpenChange = (nextOpen) => {
      setExportedJson('');
      onOpenChange(nextOpen);
    };

    const runExport = async () => {
      setBusy(true);
      try {
        // 安全铁律：明文备份导出必须显式传递 confirm: 'plaintext'
        const res = await rpc.call('export', { confirm: 'plaintext', includeDeleted });
        setExportedJson(JSON.stringify(res, null, 2));
        shell.notify('info', '已生成明文备份 JSON', '请妥善保管导出文件，勿提交到版本库');
      } catch (err) {
        shell.notify('error', '导出失败', String((err && err.message) || err));
      } finally {
        setBusy(false);
      }
    };

    const downloadJson = () => {
      if (!exportedJson) return;
      const blob = new Blob([exportedJson], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `warren-accounts-${formatLocalDate()}.json`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    };

    return h(
      Dialog,
      { open, onOpenChange: handleOpenChange },
      h(
        DialogContent,
        { className: 'sm:max-w-[540px]' },
        h(
          'div',
          { className: 'flex flex-col gap-3' },
          h(
            DialogHeader,
            null,
            h(DialogTitle, null, '导出全部账号（明文 JSON）'),
            h(DialogDescription, null, '导出内容包含全部密码、TOTP 密钥与扩展字段的明文，仅供人工离线备份。'),
          ),
          h(
            Alert,
            { variant: 'warning' },
            h(Icon, { name: 'AlertTriangle', className: 'size-4' }),
            h(AlertTitle, null, '安全提醒'),
            h(AlertDescription, null, '导出文件不加密。完成后请存放在安全位置，切勿分享或放入公共仓库。'),
          ),
          h(
            'label',
            { className: 'flex cursor-pointer items-center gap-2 text-xs text-foreground select-none' },
            h(Checkbox, {
              checked: includeDeleted,
              onCheckedChange: (next) => {
                setIncludeDeleted(Boolean(next));
                setExportedJson('');
              },
            }),
            h('span', null, '同时包含回收站中的已删除账号'),
          ),
          exportedJson
            ? h(Textarea, {
                readOnly: true,
                value: exportedJson,
                className: 'min-h-40 font-mono text-[11px]',
              })
            : null,
          h(
            DialogFooter,
            null,
            h(Button, { variant: 'ghost', onClick: () => handleOpenChange(false) }, '关闭'),
            exportedJson
              ? h(
                  React.Fragment,
                  null,
                  h(
                    Button,
                    { variant: 'outline', onClick: () => void copyText(exportedJson, '明文备份 JSON') },
                    h(Icon, { name: 'Copy', className: 'size-3.5' }),
                    '复制 JSON',
                  ),
                  h(
                    Button,
                    { onClick: downloadJson },
                    h(Icon, { name: 'Download', className: 'size-3.5' }),
                    '下载 .json 文件',
                  ),
                )
              : h(
                  Button,
                  { variant: 'destructive', disabled: busy, onClick: () => void runExport() },
                  busy ? '导出中…' : '确认导出明文',
                ),
          ),
        ),
      ),
    );
  }

  function AccountsPage({ environmentId, space = 'person', url = '', pageKey }) {
    const [allAccounts, setAllAccounts] = useState([]);
    const [environments, setEnvironments] = useState([]);
    const [filterMode, setFilterMode] = useState('all'); // all | totp | bound | trash
    const [selectedTag, setSelectedTag] = useState('');
    const [query, setQuery] = useState('');
    const [sortBy, setSortBy] = useState('updated');
    const [selectedId, setSelectedId] = useState(null);
    const [mode, setMode] = useState('view'); // view | edit | create
    const [loading, setLoading] = useState(true);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const [saveError, setSaveError] = useState('');
    const [importOpen, setImportOpen] = useState(false);
    const [exportOpen, setExportOpen] = useState(false);
    const [purgingTarget, setPurgingTarget] = useState(null); // { all: true } | account
    const [tick, setTick] = useState(0);
    const [dirtyGuard] = useState(() =>
      createDirtyGuard('当前账号表单存在未保存的修改，切换或关闭将丢弃草稿，确定继续吗？'),
    );

    const handleEditorDirtyChange = useCallback(
      (dirty) => {
        dirtyGuard.setDirty(dirty);
      },
      [dirtyGuard],
    );

    useSignal(
      'changed',
      useCallback(() => setTick((n) => n + 1), []),
    );

    useEffect(() => {
      let cancelled = false;
      const load = async () => {
        try {
          const res = await rpc.call('list', {
            includeDeleted: true,
            pinnedFirst: true,
            sortBy,
          });
          if (cancelled) return;
          const list = Array.isArray(res?.accounts) ? res.accounts : [];
          setAllAccounts(list);
          setError('');
        } catch (err) {
          if (!cancelled) setError(String((err && err.message) || err));
        } finally {
          if (!cancelled) setLoading(false);
        }
      };
      void load();
      return () => {
        cancelled = true;
      };
    }, [sortBy, tick]);

    useEffect(() => {
      let cancelled = false;
      const loadEnvs = async () => {
        try {
          const list = await host.environment.list();
          if (!cancelled) setEnvironments(Array.isArray(list) ? list : []);
        } catch (err) {
          console.warn('[account-manager] host.environment.list failed', err);
          if (!cancelled) setEnvironments([]);
        }
      };
      void loadEnvs();
      return () => {
        cancelled = true;
      };
    }, [environmentId, tick]);

    const envNameMap = useMemo(() => {
      const map = new Map();
      for (const env of environments) {
        if (env && env.id) map.set(env.id, env.name || env.id);
      }
      return map;
    }, [environments]);

    const currentEnv = useMemo(
      () => environments.find((e) => e.id === environmentId) || null,
      [environments, environmentId],
    );
    const currentEnvUrl = url || currentEnv?.currentUrl || '';

    const activeAccounts = useMemo(() => allAccounts.filter((a) => !a.deletedAt), [allAccounts]);
    const trashedAccounts = useMemo(() => allAccounts.filter((a) => Boolean(a.deletedAt)), [allAccounts]);
    const activeSiteCount = useMemo(() => new Set(activeAccounts.map((a) => siteDomainOf(a))).size, [activeAccounts]);
    const totpCount = useMemo(() => activeAccounts.filter((a) => a.hasTotp).length, [activeAccounts]);
    const boundCount = useMemo(
      () => activeAccounts.filter((a) => Array.isArray(a.envIds) && a.envIds.length > 0).length,
      [activeAccounts],
    );

    const visibleAccounts = useMemo(() => {
      const base =
        filterMode === 'trash'
          ? trashedAccounts
          : filterMode === 'totp'
            ? activeAccounts.filter((a) => a.hasTotp)
            : filterMode === 'bound'
              ? activeAccounts.filter((a) => Array.isArray(a.envIds) && a.envIds.length > 0)
              : activeAccounts;

      const byTag =
        filterMode !== 'trash' && selectedTag ? base.filter((a) => tagsOf(a.tags).includes(selectedTag)) : base;

      const q = query.trim().toLowerCase();
      if (!q) return byTag;
      return byTag.filter((a) => {
        const hay = [
          a.name,
          siteDomainOf(a),
          a.url,
          ...(a.urls || []),
          ...(a.allowedHosts || []),
          ...(a.displayAliases || []),
          a.username,
          a.note,
          a.tags,
        ]
          .join(' ')
          .toLowerCase();
        return hay.includes(q);
      });
    }, [filterMode, selectedTag, query, activeAccounts, trashedAccounts]);

    const groupedAccounts = useMemo(() => groupAccountsByDomain(visibleAccounts), [visibleAccounts]);

    const effectiveSelectedId =
      mode === 'create'
        ? null
        : mode === 'edit'
          ? selectedId
          : visibleAccounts.some((a) => a.id === selectedId)
            ? selectedId
            : (visibleAccounts[0]?.id ?? null);

    const selectedAccount = useMemo(
      () => allAccounts.find((a) => a.id === effectiveSelectedId) || null,
      [allAccounts, effectiveSelectedId],
    );

    const runAction = useCallback(async (work, failureTitle) => {
      setBusy(true);
      try {
        const res = await work();
        setTick((n) => n + 1);
        return res;
      } catch (err) {
        shell.notify('error', failureTitle, String((err && err.message) || err));
        return null;
      } finally {
        setBusy(false);
      }
    }, []);

    const handleSave = async (payload) => {
      const isEdit = Boolean(payload.id);
      setSaveError('');
      setBusy(true);
      try {
        const res = await rpc.call(isEdit ? 'update' : 'create', payload);
        dirtyGuard.setDirty(false);
        setTick((n) => n + 1);
        shell.notify('success', isEdit ? `已保存「${payload.name}」` : `已新建「${payload.name}」`);
        if (res?.id) setSelectedId(res.id);
        else if (payload.id) setSelectedId(payload.id);
        setMode('view');
      } catch (err) {
        const msg = String((err && err.message) || err);
        setSaveError(msg);
        shell.notify('error', isEdit ? '保存账号失败' : '新建账号失败', msg);
      } finally {
        setBusy(false);
      }
    };

    const startCreate = () => {
      dirtyGuard.run(() => {
        setSaveError('');
        setSelectedId(null);
        setMode('create');
      });
    };

    const selectAccount = (accountId) => {
      dirtyGuard.run(() => {
        setSaveError('');
        setSelectedId(accountId);
        setMode('view');
      });
    };

    const selectFilter = (chipId) => {
      dirtyGuard.run(() => {
        setSaveError('');
        setFilterMode(chipId);
        if (chipId === 'trash') setSelectedTag('');
        setMode('view');
      });
    };

    const cancelEditor = () => {
      dirtyGuard.run(() => {
        setSaveError('');
        setMode('view');
      });
    };

    const retryLoadAccounts = () => {
      setError('');
      setLoading(true);
      setTick((n) => n + 1);
    };

    const handleTogglePin = async (account) => {
      const res = await runAction(
        () => rpc.call('togglePin', { id: account.id, pinned: !account.pinned }),
        '置顶操作失败',
      );
      if (res) shell.notify('success', !account.pinned ? `已置顶「${account.name}」` : `已取消置顶「${account.name}」`);
    };

    const handleUpdateEnvIds = async (account, nextEnvIds, successMsg) => {
      const res = await runAction(() => rpc.call('update', { id: account.id, envIds: nextEnvIds }), '更新环境绑定失败');
      if (res) shell.notify('success', successMsg || `已更新「${account.name}」的环境绑定`);
    };

    const handleTrash = async (account) => {
      const res = await runAction(() => rpc.call('trash', { id: account.id }), '移入回收站失败');
      if (res) {
        shell.notify('success', `已将「${account.name}」移入回收站`);
        setMode('view');
      }
    };

    const handleRestore = async (account) => {
      const res = await runAction(() => rpc.call('restore', { id: account.id }), '恢复账号失败');
      if (res) shell.notify('success', `已恢复「${account.name}」`);
    };

    const handlePurgeConfirm = async () => {
      if (!purgingTarget) return;
      if (purgingTarget.all) {
        const res = await runAction(() => rpc.call('purge', { all: true }), '清空回收站失败');
        if (res) {
          shell.notify('success', `已清空回收站（共 ${res.purgedCount ?? 0} 条）`);
          setPurgingTarget(null);
        }
        return;
      }
      const res = await runAction(() => rpc.call('purge', { id: purgingTarget.id }), '彻底删除失败');
      if (res) {
        shell.notify('success', `已彻底删除「${purgingTarget.name}」`);
        setPurgingTarget(null);
      }
    };

    const handleOpenAndFill = async (account) => {
      if (!account.url) return;
      let targetEnvId = environmentId;
      if (!targetEnvId) {
        const running = environments.find((e) => e.status === 'running') || environments[0];
        targetEnvId = running?.id || '';
      }
      if (!targetEnvId) {
        shell.notify('info', '没有可用环境', '请先在左侧栏新建一个 Warren 环境');
        return;
      }
      const targetSpace = space || 'person';
      setBusy(true);
      try {
        await shell.openTab(targetEnvId, account.url, targetSpace);
        const targetHost = hostOf(account.url);
        let filled = false;
        for (let attempt = 0; attempt < 8; attempt += 1) {
          await new Promise((r) => window.setTimeout(r, 550));
          try {
            const det = await rpc.call('detectFields', { environmentId: targetEnvId, space: targetSpace });
            const detHost = hostOf(det?.url);
            const hasFields = det?.fields && (det.fields.username || det.fields.password || det.fields.totp);
            if (hasFields && (!targetHost || detHost === targetHost || detHost.endsWith(`.${targetHost}`))) {
              const res = await rpc.call('autoFill', {
                id: account.id,
                environmentId: targetEnvId,
                space: targetSpace,
                submit: false,
                ...(det?.pageKey ? { expectedKey: det.pageKey } : {}),
              });
              const fieldsText = Array.isArray(res?.filled) ? res.filled.join(' / ') : '凭据';
              shell.notify('success', `已打开并填充「${account.name}」`, `已填入：${fieldsText}`);
              if (res?.manualVerificationHint) {
                shell.notify('info', '需人工验证配合', res.manualVerificationHint);
              }
              filled = true;
              break;
            }
          } catch {
            // 页面尚在加载，继续等待下一轮
          }
        }
        if (!filled) {
          shell.notify('info', '已在环境中打开站点', '页面加载完成后可用 ⇧⌘L 或检查器一键填充');
        }
      } catch (err) {
        shell.notify('error', '打开并登录失败', String((err && err.message) || err));
      } finally {
        setBusy(false);
      }
    };

    const handleFillCurrent = async (account) => {
      if (!environmentId) {
        if (account.url) void handleOpenAndFill(account);
        return;
      }
      setBusy(true);
      try {
        const res = await rpc.call('autoFill', {
          id: account.id,
          environmentId,
          space: space || 'person',
          submit: false,
          ...(pageKey ? { expectedKey: pageKey } : {}),
        });
        const fieldsText = Array.isArray(res?.filled) && res.filled.length ? res.filled.join(' / ') : '凭据';
        shell.notify('success', `已填充「${account.name}」`, `已填入：${fieldsText}`);
        if (res?.manualVerificationHint) {
          shell.notify('info', '需人工验证配合', res.manualVerificationHint);
        }
      } catch (err) {
        shell.notify('error', '填充失败', String((err && err.message) || err));
      } finally {
        setBusy(false);
      }
    };

    const filterChips = [
      { id: 'all', label: `全部 ${activeAccounts.length}` },
      { id: 'totp', label: `含 2FA (${totpCount})` },
      { id: 'bound', label: boundCount > 0 ? `已绑环境 (${boundCount})` : '已绑环境' },
    ];
    if (trashedAccounts.length > 0 || filterMode === 'trash') {
      filterChips.push({ id: 'trash', label: `回收站 (${trashedAccounts.length})` });
    }

    const hasActiveFilter = Boolean(query.trim() || selectedTag || (filterMode !== 'all' && filterMode !== 'trash'));

    return h(
      'div',
      {
        className: 'flex h-full min-h-0 flex-col overflow-hidden bg-canvas',
        'data-slot': 'account-manager-page',
      },
      // 顶部工具栏
      h(
        'header',
        { className: 'flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-divider px-5 py-3' },
        h(
          'div',
          { className: 'flex min-w-0 items-center gap-2.5' },
          PluginBrandGlyph
            ? h(PluginBrandGlyph, { pluginId: 'com.warren.accounts', icon: 'User', variant: 'chip', size: 22 })
            : h(
                'span',
                {
                  'aria-hidden': true,
                  style: { '--brand-hue': 35 },
                  className:
                    'plugin-brand-chip flex size-6 shrink-0 items-center justify-center rounded-[var(--radius-sm)]',
                },
                h(Icon, { name: 'User', className: 'size-3.5' }),
              ),
          h('h1', { className: 'text-[16px] font-semibold tracking-tight text-foreground' }, '账号管理'),
          h(
            Badge,
            { variant: 'secondary', className: 'tabular-nums' },
            `${activeAccounts.length} 条 · ${activeSiteCount} 个站点`,
          ),
        ),
        h(
          'div',
          { className: 'flex shrink-0 items-center gap-2' },
          h(
            Button,
            { size: 'sm', variant: 'outline', onClick: () => setImportOpen(true) },
            h(Icon, { name: 'FolderOpen', className: 'size-3.5' }),
            '导入 JSON',
          ),
          h(
            Button,
            { size: 'sm', variant: 'outline', onClick: () => setExportOpen(true) },
            h(Icon, { name: 'Download', className: 'size-3.5' }),
            '明文备份导出…',
          ),
          h(
            Button,
            {
              size: 'sm',
              onClick: startCreate,
            },
            h(Icon, { name: 'Plus', className: 'size-3.5' }),
            '新建账号',
          ),
        ),
      ),

      // 常驻暖琥珀色明文警示条（AGENTS.md #8：禁止折叠、隐藏或移除）
      h(PlaintextWarning, { fullBleed: true }),

      // 高信噪比 Master-Detail 双栏
      h(
        ResizablePanelGroup,
        { orientation: 'horizontal', className: 'min-h-0 min-w-0 flex-1' },
        // 左侧列表栏（300–340px 默认 320px）
        h(
          ResizablePanel,
          { defaultSize: 320, minSize: 268, maxSize: 440, className: 'flex min-h-0 flex-col bg-sheet/35' },
          // 搜索与紧凑筛选芯片区
          h(
            'div',
            { className: 'flex shrink-0 flex-col gap-2.5 border-b border-divider p-3' },
            h(
              'div',
              { className: 'flex items-center gap-1.5' },
              h(
                'div',
                { className: 'relative min-w-0 flex-1' },
                h(Icon, {
                  name: 'Search',
                  className:
                    'pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground',
                }),
                h(Input, {
                  size: 'sm',
                  value: query,
                  placeholder: '搜索域名、标题、账号、标签…',
                  'aria-label': '搜索账号',
                  className: cn('pl-8 text-xs', query && 'pr-7'),
                  onKeyDown: (event) => {
                    if (isImeEvent(event)) return;
                    if (event.key === 'Escape' && query) {
                      event.preventDefault();
                      setQuery('');
                    }
                  },
                  onChange: (event) => setQuery(event.target.value),
                }),
                query
                  ? h(
                      IconButton,
                      {
                        size: 'icon-xs',
                        'aria-label': '清空搜索',
                        title: '清空搜索',
                        className: 'absolute top-1/2 right-1 -translate-y-1/2',
                        onClick: () => setQuery(''),
                      },
                      h(Icon, { name: 'X' }),
                    )
                  : null,
              ),
              h(
                Select,
                { value: sortBy, onValueChange: (val) => setSortBy(String(val || 'updated')) },
                h(
                  SelectTrigger,
                  { size: 'sm', className: 'w-24 shrink-0 text-xs', 'aria-label': '排序方式' },
                  h(SelectValue, null, sortLabelOf(sortBy)),
                ),
                h(
                  SelectContent,
                  null,
                  ...SORT_OPTIONS.map((opt) => h(SelectItem, { key: opt.value, value: opt.value }, opt.label)),
                ),
              ),
            ),
            // 筛选芯片
            h(
              'div',
              { className: 'flex flex-wrap items-center gap-1' },
              ...filterChips.map((chip) => {
                const active = filterMode === chip.id;
                return h(
                  Button,
                  {
                    key: chip.id,
                    type: 'button',
                    size: 'xs',
                    variant: active ? 'secondary' : 'ghost',
                    className: cn(
                      'rounded-full px-2.5 text-[11px] tabular-nums',
                      active
                        ? 'bg-control-active text-foreground hover:bg-control-active'
                        : 'text-muted-foreground hover:text-foreground',
                    ),
                    onClick: () => selectFilter(chip.id),
                  },
                  chip.label,
                );
              }),
              selectedTag && filterMode !== 'trash'
                ? h(
                    Button,
                    {
                      type: 'button',
                      size: 'xs',
                      variant: 'secondary',
                      className:
                        'rounded-full bg-accent-soft px-2 text-[11px] text-accent-text hover:bg-accent-strong/30',
                      onClick: () => setSelectedTag(''),
                    },
                    `# ${selectedTag}`,
                    h(Icon, { name: 'X', className: 'size-3' }),
                  )
                : null,
            ),
            filterMode === 'trash'
              ? h(
                  'div',
                  {
                    className:
                      'flex items-center justify-between gap-2 rounded-[var(--radius-md)] border border-danger-border/40 bg-danger-soft/60 px-2.5 py-1.5 text-[11px] text-danger-text',
                  },
                  h('span', null, `回收站共 ${trashedAccounts.length} 条`),
                  trashedAccounts.length > 0
                    ? h(
                        Button,
                        {
                          size: 'xs',
                          variant: 'destructive',
                          onClick: () => setPurgingTarget({ all: true }),
                        },
                        '清空回收站',
                      )
                    : null,
                )
              : null,
          ),

          error
            ? h(
                'div',
                {
                  'data-slot': 'account-list-error',
                  className:
                    'mx-2.5 mt-2.5 flex items-center justify-between gap-2 rounded-[var(--radius-md)] border border-danger-border/40 bg-danger-soft/70 px-2.5 py-2 text-xs text-danger-text',
                },
                h('span', { className: 'min-w-0 flex-1 break-words' }, `读取失败：${error}`),
                h(Button, { size: 'xs', variant: 'outline', onClick: retryLoadAccounts }, '重试'),
              )
            : null,

          // 按站点域名分组的账号列表
          h(
            ScrollArea,
            { className: 'min-h-0 flex-1' },
            loading && allAccounts.length === 0 && !error
              ? h(
                  'div',
                  { className: 'flex items-center justify-center gap-2 py-16 text-xs text-muted-foreground' },
                  h(Spinner),
                  '正在加载账号…',
                )
              : error && allAccounts.length === 0
                ? null
                : visibleAccounts.length === 0
                  ? h(
                      'div',
                      { className: 'flex flex-col items-center justify-center gap-2.5 px-5 py-16 text-center' },
                      h(
                        'span',
                        {
                          className:
                            'flex size-9 items-center justify-center rounded-[var(--radius-md)] bg-muted text-muted-foreground',
                        },
                        h(Icon, { name: filterMode === 'trash' ? 'Trash' : 'Key', className: 'size-4' }),
                      ),
                      h(
                        'p',
                        { className: 'text-[13px] font-medium text-foreground' },
                        filterMode === 'trash'
                          ? '回收站是空的'
                          : activeAccounts.length === 0
                            ? '还没有保存任何账号'
                            : '没有符合条件的账号',
                      ),
                      h(
                        'p',
                        { className: 'max-w-[220px] text-xs leading-relaxed text-muted-foreground' },
                        filterMode === 'trash'
                          ? '移入回收站的账号会暂时保存在这里，可随时恢复或彻底清除。'
                          : activeAccounts.length === 0
                            ? '点击右上角「新建账号」或「导入 JSON」开始使用。'
                            : '试试调整搜索关键词，或清除当前筛选条件。',
                      ),
                      filterMode !== 'trash' && hasActiveFilter
                        ? h(
                            'div',
                            { className: 'flex flex-wrap items-center justify-center gap-1.5 pt-1' },
                            h(
                              Button,
                              {
                                size: 'xs',
                                variant: 'outline',
                                onClick: () => {
                                  setQuery('');
                                  setSelectedTag('');
                                  setFilterMode('all');
                                },
                              },
                              '清除筛选',
                            ),
                          )
                        : null,
                    )
                  : h(
                      'div',
                      { className: 'flex flex-col gap-3 p-2.5', 'data-slot': 'account-list' },
                      ...groupedAccounts.map((group) =>
                        h(
                          'section',
                          { key: group.domain, className: 'flex flex-col gap-0.5' },
                          h(
                            'div',
                            {
                              className:
                                'flex items-center justify-between gap-2 px-2 pb-1 text-[11px] font-medium text-muted-foreground',
                            },
                            h(
                              'span',
                              { className: 'min-w-0 truncate font-mono' },
                              `${group.domain} · ${group.items.length}`,
                            ),
                          ),
                          ...group.items.map((account) => {
                            const selected = mode !== 'create' && effectiveSelectedId === account.id;
                            const envIds = Array.isArray(account.envIds) ? account.envIds : [];
                            const matchInfo = accountMatchesEnv(account, environmentId, currentEnvUrl);
                            const primaryEnvLabel = envIds.length > 0 ? envNameMap.get(envIds[0]) || envIds[0] : '';
                            return h(
                              'div',
                              {
                                key: account.id,
                                'data-slot': 'account-card',
                                'data-id': String(account.id),
                                'data-selected': selected ? 'true' : undefined,
                                className: cn(
                                  'group/row flex w-full items-center gap-1 rounded-[var(--radius-md)] border transition-none',
                                  selected
                                    ? 'border-surface-selected-border bg-surface-selected'
                                    : 'border-transparent hover:bg-surface-hover',
                                ),
                              },
                              h(
                                'button',
                                {
                                  type: 'button',
                                  onClick: () => selectAccount(account.id),
                                  className:
                                    'flex min-w-0 flex-1 items-center gap-2.5 rounded-[var(--radius-md)] px-2 py-2 text-left outline-none focus-visible:[box-shadow:0_0_0_1px_var(--border-focus)]',
                                },
                                h(SiteMonogram, { account, size: 'sm' }),
                                h(
                                  'div',
                                  { className: 'flex min-w-0 flex-1 flex-col gap-0.5' },
                                  h(
                                    'div',
                                    { className: 'flex min-w-0 items-center gap-1' },
                                    account.pinned
                                      ? h(Icon, { name: 'Zap', className: 'size-3 shrink-0 text-warning' })
                                      : null,
                                    h(
                                      'span',
                                      { className: 'min-w-0 flex-1 truncate text-[13px] font-medium text-foreground' },
                                      account.name,
                                    ),
                                  ),
                                  h(
                                    'span',
                                    { className: 'truncate font-mono text-[11px] text-muted-foreground' },
                                    account.username || '（未填用户名）',
                                  ),
                                ),
                                h(
                                  'div',
                                  { className: 'flex shrink-0 flex-col items-end gap-1' },
                                  account.hasTotp
                                    ? h(
                                        Badge,
                                        {
                                          variant: 'primary-light',
                                          className: 'h-4 px-1.5 font-mono text-[length:var(--font-size-micro)]',
                                        },
                                        'TOTP',
                                      )
                                    : null,
                                  envIds.length > 0
                                    ? h(
                                        Badge,
                                        {
                                          variant: matchInfo.reason === 'bound' ? 'success' : 'outline',
                                          className:
                                            'h-4 max-w-[84px] truncate px-1.5 text-[length:var(--font-size-micro)]',
                                          title: envIds.map((id) => envNameMap.get(id) || id).join(', '),
                                        },
                                        envIds.length > 1
                                          ? `${primaryEnvLabel} +${envIds.length - 1}`
                                          : primaryEnvLabel,
                                      )
                                    : null,
                                ),
                              ),
                              filterMode === 'trash'
                                ? h(
                                    'div',
                                    { className: 'flex shrink-0 items-center gap-0.5 pr-1.5' },
                                    h(
                                      IconButton,
                                      {
                                        size: 'icon-xs',
                                        title: '恢复',
                                        'aria-label': '恢复',
                                        onClick: () => void handleRestore(account),
                                      },
                                      h(Icon, { name: 'RotateClockwise', className: 'size-3.5' }),
                                    ),
                                    h(
                                      IconButton,
                                      {
                                        size: 'icon-xs',
                                        variant: 'destructive-ghost',
                                        title: '彻底删除',
                                        'aria-label': '彻底删除',
                                        onClick: () => setPurgingTarget(account),
                                      },
                                      h(Icon, { name: 'Trash', className: 'size-3.5' }),
                                    ),
                                  )
                                : null,
                            );
                          }),
                        ),
                      ),
                    ),
          ),
        ),

        h(ResizableHandle),

        // 右侧详情 / 编辑工作台
        h(
          ResizablePanel,
          { minSize: 380, className: 'flex min-h-0 min-w-0 flex-col bg-canvas' },
          mode === 'create'
            ? h(AccountEditorView, {
                key: 'create',
                editing: null,
                environmentId,
                space,
                busy,
                saveError,
                onClearSaveError: () => setSaveError(''),
                onDirtyChange: handleEditorDirtyChange,
                onSave: handleSave,
                onCancel: cancelEditor,
              })
            : mode === 'edit' && selectedAccount
              ? h(AccountEditorView, {
                  key: `edit:${selectedAccount.id}:${selectedAccount.updatedAt}`,
                  editing: selectedAccount,
                  environmentId,
                  space,
                  busy,
                  saveError,
                  onClearSaveError: () => setSaveError(''),
                  onDirtyChange: handleEditorDirtyChange,
                  onSave: handleSave,
                  onCancel: cancelEditor,
                })
              : selectedAccount
                ? h(AccountDetailView, {
                    key: `${selectedAccount.id}:${selectedAccount.updatedAt}`,
                    account: selectedAccount,
                    environmentId,
                    currentUrl: currentEnvUrl,
                    environments,
                    busy,
                    onEdit: () => {
                      setSaveError('');
                      setSelectedId(selectedAccount.id);
                      setMode('edit');
                    },
                    onTogglePin: (acc) => void handleTogglePin(acc),
                    onUpdateEnvIds: (acc, nextIds, msg) => void handleUpdateEnvIds(acc, nextIds, msg),
                    onTrash: (acc) => void handleTrash(acc),
                    onRestore: (acc) => void handleRestore(acc),
                    onPurge: (acc) => setPurgingTarget(acc),
                    onOpenAndFill: handleOpenAndFill,
                    onFillCurrent: handleFillCurrent,
                    onSelectTag: (tag) => {
                      if (filterMode === 'trash') setFilterMode('all');
                      setSelectedTag((prev) => (prev === tag ? '' : tag));
                    },
                  })
                : h(
                    'div',
                    { className: 'flex h-full items-center justify-center p-6' },
                    h(
                      Empty,
                      null,
                      h(
                        EmptyHeader,
                        null,
                        h(EmptyMedia, { variant: 'icon' }, h(Icon, { name: 'Key' })),
                        h(EmptyTitle, null, activeAccounts.length === 0 ? '开始管理站点账号' : '选择一个账号查看详情'),
                        h(
                          EmptyDescription,
                          null,
                          activeAccounts.length === 0
                            ? '点击右上角「新建账号」创建第一条凭据，或通过「导入 JSON」批量迁移；支持自动填充与实时 TOTP 动态码。'
                            : '在左侧列表中点选任意账号即可查看凭据、动态码、环境绑定与字段选择器模板。',
                        ),
                      ),
                    ),
                  ),
        ),
      ),

      // 导入导出弹窗
      h(ImportDialog, {
        open: importOpen,
        onOpenChange: setImportOpen,
        onImported: () => setTick((n) => n + 1),
      }),
      h(ExportDialog, {
        open: exportOpen,
        onOpenChange: setExportOpen,
      }),

      // 未保存草稿拦截确认框
      h(DirtyGuardDialog, { guard: dirtyGuard }),

      // 彻底删除确认框
      h(
        AlertDialog,
        { open: Boolean(purgingTarget), onOpenChange: (open) => !open && setPurgingTarget(null) },
        h(
          AlertDialogContent,
          null,
          h(
            AlertDialogHeader,
            null,
            h(
              AlertDialogTitle,
              null,
              purgingTarget?.all ? '清空回收站？' : `彻底删除「${purgingTarget?.name ?? ''}」？`,
            ),
            h(
              AlertDialogDescription,
              null,
              purgingTarget?.all
                ? '回收站内的所有账号、密码和 TOTP 密钥将被永久清除，无法恢复。'
                : '彻底删除后该账号、密码和 TOTP 密钥将无法恢复。',
            ),
          ),
          h(
            AlertDialogFooter,
            null,
            h(AlertDialogCancel, null, '取消'),
            h(AlertDialogAction, { disabled: busy, onClick: () => void handlePurgeConfirm() }, '确认彻底删除'),
          ),
        ),
      ),
    );
  }

  return { AccountsPage };
}
