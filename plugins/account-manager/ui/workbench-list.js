/**
 * 账号管理工作台头部、跨站告警与分组列表渲染助手。
 * 无构建纯浏览器 ESM：严禁 JSX、TS 语法、CSS import 或裸 npm 包。
 */

export function createWorkbenchListHelpers(ctx, listPageSize) {
  const {
    h,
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
    Icon,
    IconButton,
    PluginBrandGlyph,
    Spinner,
    cn,
    siteDomainOf,
    accountMatchesEnv,
    SiteMonogram,
  } = ctx;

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

  function renderCrossOriginAlert(target, busy, onCancel, onConfirm) {
    const kind = target?.kind || 'page';
    const title =
      kind === 'frame'
        ? '确认向跨源子帧填充凭据？'
        : kind === 'downgrade'
          ? '确认向 HTTP 明文页面降级填充？'
          : '确认跨站填充凭据？';
    const desc = !target
      ? ''
      : kind === 'frame'
        ? `当前顶层来源 ${target.targetOrigin} 包含跨源子帧 ${target.frameOrigin || '未知子帧来源'}，账号「${target.account.name}」绑定域名为 ${target.boundText}。确认仍要填入该跨源子帧吗？`
        : kind === 'downgrade'
          ? `账号「${target.account.name}」仅绑定 HTTPS 站点（${target.boundText}），当前页面为非加密 HTTP 来源 ${target.targetOrigin}，存在明文窃听风险。确认仍要降级填充吗？`
          : `账号「${target.account.name}」绑定域名为 ${target.boundText}，与当前页面来源 ${target.targetOrigin} 不一致。确认仍要向当前页面填入凭据吗？`;
    const confirmLabel =
      kind === 'frame' ? '仍要填入跨源子帧' : kind === 'downgrade' ? '仍要降级填充（HTTP）' : '仍要跨站填充';
    return h(
      AlertDialog,
      { open: Boolean(target), onOpenChange: (open) => !open && onCancel() },
      h(
        AlertDialogContent,
        null,
        h(AlertDialogHeader, null, h(AlertDialogTitle, null, title), h(AlertDialogDescription, null, desc)),
        h(
          AlertDialogFooter,
          null,
          h(AlertDialogCancel, { onClick: onCancel }, '取消'),
          h(AlertDialogAction, { variant: 'destructive', disabled: busy, onClick: onConfirm }, confirmLabel),
        ),
      ),
    );
  }

  function renderAccountsHeader({ activeAccounts, activeSiteCount, onImport, onExport, onMatchSettings, onCreate }) {
    return h(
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
          { size: 'sm', variant: 'outline', onClick: onMatchSettings },
          h(Icon, { name: 'Globe', className: 'size-3.5' }),
          '等价域名',
        ),
        h(
          Button,
          { size: 'sm', variant: 'outline', onClick: onImport },
          h(Icon, { name: 'FolderOpen', className: 'size-3.5' }),
          '导入 JSON / CSV',
        ),
        h(
          Button,
          { size: 'sm', variant: 'outline', onClick: onExport },
          h(Icon, { name: 'Download', className: 'size-3.5' }),
          '明文备份导出…',
        ),
        h(Button, { size: 'sm', onClick: onCreate }, h(Icon, { name: 'Plus', className: 'size-3.5' }), '新建账号'),
      ),
    );
  }

  function renderAccountListBody({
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
  }) {
    if (loading && allAccounts.length === 0 && !error) {
      return h(
        'div',
        { className: 'flex items-center justify-center gap-2 py-16 text-xs text-muted-foreground' },
        h(Spinner),
        '正在加载账号…',
      );
    }
    if (error && allAccounts.length === 0) return null;
    if (visibleAccounts.length === 0) {
      return h(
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
              ? '点击右上角「新建账号」或「导入 JSON / CSV」开始使用。'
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
      );
    }
    return h(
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
            h('span', { className: 'min-w-0 truncate font-mono' }, `${group.domain} · ${group.items.length}`),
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
                    account.pinned ? h(Icon, { name: 'Zap', className: 'size-3 shrink-0 text-warning' }) : null,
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
                          className: 'h-4 max-w-[84px] truncate px-1.5 text-[length:var(--font-size-micro)]',
                          title: envIds.map((id) => envNameMap.get(id) || id).join(', '),
                        },
                        envIds.length > 1 ? `${primaryEnvLabel} +${envIds.length - 1}` : primaryEnvLabel,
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
      remainingAccountCount > 0
        ? h(
            Button,
            {
              type: 'button',
              size: 'xs',
              variant: 'outline',
              'data-slot': 'account-list-load-more',
              className: 'w-full',
              onClick: () => setVisibleLimit((prev) => prev + listPageSize),
            },
            `显示更多（剩余 ${remainingAccountCount} 条）`,
          )
        : null,
    );
  }

  return { groupAccountsByDomain, renderCrossOriginAlert, renderAccountsHeader, renderAccountListBody };
}
