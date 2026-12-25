/**
 * 导入/导出弹窗与全屏 Master-Detail 双栏账号管理工作台（06 屏 · railPage）。
 * 无构建纯浏览器 ESM：严禁 JSX、TS 语法、CSS import 或裸 npm 包。
 */
import { createAccountMatchControls } from './account-match-controls.js';
import { createImportExportDialogs } from './import-export-dialogs.js';
import { createWorkbenchListHelpers } from './workbench-list.js';

export function createWorkbenchViews(ctx, views) {
  const {
    h,
    React,
    rpc,
    host,
    shell,
    useSignal,
    AlertDialog,
    AlertDialogAction,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle,
    Button,
    Empty,
    EmptyDescription,
    EmptyHeader,
    EmptyMedia,
    EmptyTitle,
    Icon,
    IconButton,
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
    cn,
    SORT_OPTIONS,
    hostOf,
    originOf,
    boundDomainsOf,
    siteDomainOf,
    shortcutFor,
    tagsOf,
    isImeEvent,
    classifyCrossOriginError,
    createDirtyGuard,
    DirtyGuardDialog,
    sortLabelOf,
    PlaintextWarning,
  } = ctx;
  const { useCallback, useEffect, useMemo, useState } = React;
  const { AccountDetailView, AccountEditorView } = views;
  const { ImportDialog, ExportDialog } = createImportExportDialogs(ctx);
  const { EquivalentDomainsDialog } = createAccountMatchControls(ctx);
  const LIST_PAGE_SIZE = 100;
  const { groupAccountsByDomain, renderCrossOriginAlert, renderAccountsHeader, renderAccountListBody } =
    createWorkbenchListHelpers(ctx, LIST_PAGE_SIZE);

  function renderAccountRightPane({
    mode,
    selectedAccount,
    activeAccounts,
    environmentId,
    space,
    currentEnvUrl,
    environments,
    busy,
    saveError,
    setSaveError,
    handleEditorDirtyChange,
    handleSave,
    cancelEditor,
    setSelectedId,
    setMode,
    handleTogglePin,
    handleUpdateEnvIds,
    handleTrash,
    handleRestore,
    setPurgingTarget,
    handleOpenAndFill,
    handleFillCurrent,
    filterMode,
    setFilterMode,
    setSelectedTag,
  }) {
    if (mode === 'create') {
      return h(AccountEditorView, {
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
      });
    }
    if (mode === 'edit' && selectedAccount) {
      return h(AccountEditorView, {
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
      });
    }
    if (selectedAccount) {
      return h(AccountDetailView, {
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
      });
    }
    return h(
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
              ? '点击右上角「新建账号」创建第一条凭据，或通过「导入 JSON / CSV」批量迁移；支持自动填充与实时 TOTP 动态码。'
              : '在左侧列表中点选任意账号即可查看凭据、动态码、环境绑定与字段选择器模板。',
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
    const [matchSettingsOpen, setMatchSettingsOpen] = useState(false);
    const [purgingTarget, setPurgingTarget] = useState(null); // { all: true } | account
    const [crossOriginTarget, setCrossOriginTarget] = useState(null);
    const [visibleLimit, setVisibleLimit] = useState(LIST_PAGE_SIZE);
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

    useEffect(() => {
      setVisibleLimit(LIST_PAGE_SIZE);
    }, [filterMode, selectedTag, query, sortBy]);

    const slicedVisibleAccounts = useMemo(
      () => visibleAccounts.slice(0, visibleLimit),
      [visibleAccounts, visibleLimit],
    );
    const groupedAccounts = useMemo(() => groupAccountsByDomain(slicedVisibleAccounts), [slicedVisibleAccounts]);
    const remainingAccountCount = Math.max(0, visibleAccounts.length - slicedVisibleAccounts.length);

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
          } catch (err) {
            console.warn('[account-manager] detectFields retry pending', err);
          }
        }
        if (!filled) {
          const hintShortcut = shortcutFor?.('quick-autofill') || '';
          shell.notify(
            'info',
            '已在环境中打开站点',
            hintShortcut ? `页面加载完成后可用 ${hintShortcut} 或检查器一键填充` : '页面加载完成后可用检查器一键填充',
          );
        }
      } catch (err) {
        shell.notify('error', '打开并登录失败', String((err && err.message) || err));
      } finally {
        setBusy(false);
      }
    };

    const handleFillCurrent = async (
      account,
      /** @type {boolean | { allowCrossOriginPage?: boolean, allowCrossOriginFrame?: boolean }} */ overrideOpts = false,
    ) => {
      if (!environmentId) {
        if (account.url) void handleOpenAndFill(account);
        return;
      }
      const allowPage =
        overrideOpts === true || Boolean(typeof overrideOpts === 'object' && overrideOpts?.allowCrossOriginPage);
      const allowFrame = Boolean(typeof overrideOpts === 'object' && overrideOpts?.allowCrossOriginFrame);
      setBusy(true);
      try {
        const res = await rpc.call('autoFill', {
          id: account.id,
          environmentId,
          space: space || 'person',
          submit: false,
          ...(pageKey ? { expectedKey: pageKey } : {}),
          ...(allowPage ? { allowCrossOriginPage: true } : {}),
          ...(allowFrame ? { allowCrossOriginFrame: true } : {}),
        });
        setCrossOriginTarget(null);
        const fieldsText = Array.isArray(res?.filled) && res.filled.length ? res.filled.join(' / ') : '凭据';
        shell.notify('success', `已填充「${account.name}」`, `已填入：${fieldsText}`);
        if (res?.pausedReason === 'captcha') {
          shell.notify(
            'info',
            '检测到验证码已暂停提交',
            res.captchaKind ? `类型：${res.captchaKind}` : '请人工完成验证',
          );
        }
        if (res?.manualVerificationHint) {
          shell.notify('info', '需人工验证配合', res.manualVerificationHint);
        }
      } catch (err) {
        const classified = classifyCrossOriginError(err);
        if (classified?.kind === 'sandbox') {
          shell.notify('error', 'sandbox iframe 禁止填充凭据', classified.message);
        } else if (classified?.canOverride && !(allowPage || allowFrame)) {
          setCrossOriginTarget({
            account,
            kind: classified.kind,
            boundText: boundDomainsOf(account).join(', ') || '未限制',
            targetOrigin: classified.topOrigin || originOf(currentEnvUrl) || currentEnvUrl || '未知来源',
            frameOrigin: classified.frameOrigin || '',
          });
        } else {
          shell.notify('error', '填充失败', String((err && err.message) || err));
        }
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
      renderAccountsHeader({
        activeAccounts,
        activeSiteCount,
        onImport: () => setImportOpen(true),
        onExport: () => setExportOpen(true),
        onMatchSettings: () => setMatchSettingsOpen(true),
        onCreate: startCreate,
      }),
      // 常驻暖琥珀色明文警示条（AGENTS.md #8：禁止折叠、隐藏或移除）
      h(PlaintextWarning, { fullBleed: true }),
      h(
        ResizablePanelGroup,
        { orientation: 'horizontal', className: 'min-h-0 min-w-0 flex-1' },
        h(
          ResizablePanel,
          { defaultSize: 320, minSize: 268, maxSize: 440, className: 'flex min-h-0 flex-col bg-sheet/35' },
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
          h(
            ScrollArea,
            { className: 'min-h-0 flex-1' },
            renderAccountListBody({
              loading,
              error,
              allAccounts,
              visibleAccounts,
              activeAccounts,
              groupedAccounts,
              remainingAccountCount,
              filterMode,
              hasActiveFilter,
              mode,
              effectiveSelectedId,
              environmentId,
              currentEnvUrl,
              envNameMap,
              selectAccount,
              handleRestore,
              setPurgingTarget,
              setQuery,
              setSelectedTag,
              setFilterMode,
              setVisibleLimit,
            }),
          ),
        ),
        h(ResizableHandle),
        h(
          ResizablePanel,
          { minSize: 380, className: 'flex min-h-0 min-w-0 flex-col bg-canvas' },
          renderAccountRightPane({
            mode,
            selectedAccount,
            activeAccounts,
            environmentId,
            space,
            currentEnvUrl,
            environments,
            busy,
            saveError,
            setSaveError,
            handleEditorDirtyChange,
            handleSave,
            cancelEditor,
            setSelectedId,
            setMode,
            handleTogglePin,
            handleUpdateEnvIds,
            handleTrash,
            handleRestore,
            setPurgingTarget,
            handleOpenAndFill,
            handleFillCurrent,
            filterMode,
            setFilterMode,
            setSelectedTag,
          }),
        ),
      ),
      h(ImportDialog, {
        open: importOpen,
        onOpenChange: setImportOpen,
        onImported: () => setTick((n) => n + 1),
      }),
      h(ExportDialog, {
        open: exportOpen,
        onOpenChange: setExportOpen,
      }),
      h(EquivalentDomainsDialog, {
        open: matchSettingsOpen,
        onOpenChange: setMatchSettingsOpen,
      }),
      h(DirtyGuardDialog, { guard: dirtyGuard }),
      renderCrossOriginAlert(
        crossOriginTarget,
        busy,
        () => setCrossOriginTarget(null),
        () => {
          const target = crossOriginTarget;
          if (target) {
            void handleFillCurrent(target.account, {
              allowCrossOriginPage: target.kind !== 'frame',
              allowCrossOriginFrame: target.kind === 'frame',
            });
          }
        },
      ),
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
            h(
              AlertDialogAction,
              { variant: 'destructive', disabled: busy, onClick: () => void handlePurgeConfirm() },
              '确认彻底删除',
            ),
          ),
        ),
      ),
    );
  }

  return { AccountsPage };
}
