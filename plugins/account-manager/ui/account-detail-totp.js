/**
 * 账号详情页 TOTP 动态验证码区块（倒计时进度条 + 显式查看/复制密钥）。
 * 无构建纯浏览器 ESM：严禁 JSX、TS 语法、CSS import 或裸 npm 包。
 */
export function createDetailTotpSection(ctx) {
  const {
    h,
    React,
    Badge,
    Button,
    Icon,
    IconButton,
    cardSurfaceClass,
    cn,
    FIELD_LABELS,
    formatSelectorTarget,
    formatTotpCode,
    copyText,
    useTotp,
  } = ctx;

  function DetailTotpSection({ accountId, totpSecretShown, totpSecretVal, onToggleSecret }) {
    const totp = useTotp(accountId, Boolean(accountId));
    const pct = totp.period > 0 ? Math.max(0, Math.min(100, Math.round((totp.remaining / totp.period) * 100))) : 0;
    const expiring = totp.remaining > 0 && totp.remaining <= 5;

    return h(
      'div',
      { className: 'flex flex-col gap-2.5 border-t border-divider px-5 py-4' },
      h(
        'div',
        { className: 'flex flex-wrap items-center justify-between gap-3' },
        h(
          'div',
          { className: 'flex min-w-0 flex-1 flex-col gap-1.5' },
          h(
            'div',
            { className: 'flex items-center gap-2' },
            h('span', { className: 'text-xs font-medium text-muted-foreground' }, '一次性动态验证码（TOTP · 2FA）'),
            totp.code
              ? h(
                  Badge,
                  { variant: expiring ? 'warning' : 'primary-light', className: 'h-5 px-2 font-mono tabular-nums' },
                  `${totp.remaining}s`,
                )
              : null,
          ),
          totp.error
            ? h(
                'div',
                { className: 'flex items-center gap-2 text-xs text-danger-text' },
                h('span', null, `TOTP 异常：${totp.error}`),
                h(Button, { size: 'xs', variant: 'outline', onClick: () => void totp.refresh() }, '重试'),
              )
            : h(
                'div',
                { className: 'flex flex-col gap-2' },
                h(
                  'span',
                  {
                    className: cn(
                      'font-mono text-[24px] leading-none font-semibold tracking-[0.14em] tabular-nums select-text',
                      expiring ? 'text-warning-text' : 'text-foreground',
                    ),
                  },
                  totp.loading && !totp.code ? '••• •••' : formatTotpCode(totp.code || '------'),
                ),
                h(
                  'div',
                  { className: 'h-1 w-full max-w-[216px] overflow-hidden rounded-full bg-border-strong/60' },
                  h('div', {
                    className: cn(
                      'h-full rounded-full transition-[width] duration-700 ease-linear',
                      expiring ? 'bg-warning' : 'bg-accent-seed',
                    ),
                    style: { width: `${pct}%` },
                  }),
                ),
              ),
        ),
        h(
          Button,
          {
            size: 'xs',
            variant: 'outline',
            disabled: !totp.code || Boolean(totp.error),
            onClick: () => void copyText(totp.code, '动态验证码', { sensitive: true }),
          },
          h(Icon, { name: 'Copy', className: 'size-3' }),
          '复制验证码',
        ),
      ),
      h(
        'div',
        { className: 'flex flex-wrap items-center justify-between gap-2 pt-0.5 text-[11px]' },
        h(
          'span',
          { className: 'min-w-0 flex-1 truncate font-mono text-subtle-foreground select-text' },
          totpSecretShown ? totpSecretVal || '—' : 'TOTP 密钥已隐藏（仅人工显式点击查看）',
        ),
        h(
          'div',
          { className: 'flex shrink-0 items-center gap-1' },
          h(
            Button,
            { size: 'xs', variant: 'ghost', onClick: () => void onToggleSecret() },
            totpSecretShown ? '隐藏密钥' : '查看密钥',
          ),
          totpSecretShown && totpSecretVal
            ? h(
                Button,
                {
                  size: 'xs',
                  variant: 'ghost',
                  onClick: () => void copyText(totpSecretVal, 'TOTP 密钥', { sensitive: true }),
                },
                '复制密钥',
              )
            : null,
        ),
      ),
    );
  }

  function buildDetailSelectorsCard({ account, isDeleted, selectors, onEdit }) {
    const templateKeys = ['username', 'password', 'totp', 'submit'];
    const allSelectorKeys = [...templateKeys, ...Object.keys(selectors).filter((k) => !templateKeys.includes(k))];
    const configuredSelectorCount = Object.keys(selectors).length;
    return h(
      'div',
      { className: cn(cardSurfaceClass, 'flex flex-col gap-3') },
      h(
        'div',
        { className: 'flex items-center justify-between gap-2' },
        h(
          'div',
          { className: 'flex items-center gap-2' },
          h('h3', { className: 'text-[13px] font-medium text-foreground' }, '自动填充字段模板'),
          configuredSelectorCount > 0
            ? h(Badge, { variant: 'secondary', className: 'h-5 px-1.5 tabular-nums' }, `${configuredSelectorCount} 项`)
            : null,
        ),
        !isDeleted ? h(Button, { size: 'xs', variant: 'ghost', onClick: onEdit }, '编辑模板') : null,
      ),
      h(
        'div',
        { className: 'flex flex-col gap-1.5 text-xs' },
        ...allSelectorKeys.map((k) => {
          const val = formatSelectorTarget(selectors[k]);
          return h(
            'div',
            {
              key: k,
              className:
                'flex items-center gap-2 rounded-[var(--radius-md)] border border-border bg-sheet-inset px-2.5 py-1.5',
            },
            h('span', { className: 'w-24 shrink-0 text-muted-foreground' }, FIELD_LABELS[k] || k),
            val
              ? h(
                  React.Fragment,
                  null,
                  h('span', { className: 'min-w-0 flex-1 truncate font-mono text-foreground', title: val }, val),
                  h(
                    IconButton,
                    {
                      size: 'icon-xs',
                      title: '复制选择器',
                      'aria-label': `复制 ${FIELD_LABELS[k] || k}`,
                      onClick: () => void copyText(val, '选择器'),
                    },
                    h(Icon, { name: 'Copy' }),
                  ),
                )
              : h('span', { className: 'text-[11px] text-subtle-foreground' }, '自动探测'),
          );
        }),
      ),
      h(
        'div',
        { className: 'flex flex-col gap-2 border-t border-divider pt-2.5 text-xs' },
        account.manualVerificationHint
          ? h(
              'div',
              {
                className:
                  'flex items-start gap-1.5 rounded-[var(--radius-sm)] border border-warning/25 bg-warning-soft px-2.5 py-1.5 text-[11px] text-warning-text',
              },
              h(Icon, { name: 'AlertTriangle', className: 'mt-0.5 size-3.5 shrink-0 text-warning' }),
              h('span', null, account.manualVerificationHint),
            )
          : null,
        account.appHints?.length
          ? h('p', { className: 'text-[11px] text-muted-foreground' }, `应用线索：${account.appHints.join(' / ')}`)
          : null,
        h(
          'div',
          { className: 'flex flex-col gap-1' },
          h('span', { className: 'text-[11px] font-medium text-muted-foreground' }, '备注说明'),
          account.note
            ? h('p', { className: 'whitespace-pre-wrap leading-relaxed text-text-secondary' }, account.note)
            : h('p', { className: 'text-[11px] text-subtle-foreground' }, '暂无备注说明'),
        ),
      ),
    );
  }

  function buildDetailHeaderActions({
    account,
    isDeleted,
    environmentId,
    currentEnvLabel,
    fillCurrentLabel,
    busy,
    onFillCurrent,
    onOpenAndFill,
    onTogglePin,
    onEdit,
    onTrash,
    onRestore,
    onPurge,
  }) {
    const actionBtn = (label, iconName, onClick, variant = 'outline') =>
      h(
        Button,
        { size: 'sm', variant, disabled: busy, onClick },
        h(Icon, { name: iconName, className: 'size-3.5' }),
        label,
      );
    if (isDeleted) {
      return h(
        React.Fragment,
        null,
        actionBtn('恢复账号', 'RotateClockwise', () => onRestore(account)),
        actionBtn('彻底删除', 'Trash', () => onPurge(account), 'destructive'),
      );
    }
    return h(
      React.Fragment,
      null,
      environmentId
        ? actionBtn(fillCurrentLabel, 'Key', () => void onFillCurrent(account), 'default')
        : account.url
          ? actionBtn('打开并填充', 'ExternalLink', () => void onOpenAndFill(account), 'default')
          : null,
      environmentId && account.url
        ? h(
            IconButton,
            {
              size: 'icon',
              variant: 'outline',
              title: `在「${currentEnvLabel}」打开站点并登录`,
              'aria-label': `在「${currentEnvLabel}」打开站点并登录`,
              disabled: busy,
              onClick: () => void onOpenAndFill(account),
            },
            h(Icon, { name: 'ExternalLink', className: 'size-3.5' }),
          )
        : null,
      h(
        IconButton,
        {
          size: 'icon',
          variant: account.pinned ? 'secondary' : 'ghost',
          title: account.pinned ? '取消置顶' : '置顶账号',
          'aria-label': account.pinned ? '取消置顶' : '置顶账号',
          disabled: busy,
          onClick: () => onTogglePin(account),
        },
        h(Icon, { name: 'Zap', className: cn('size-3.5', account.pinned && 'text-warning') }),
      ),
      actionBtn('编辑', 'Pencil', onEdit),
      actionBtn('删除', 'Trash', () => onTrash(account), 'destructive-ghost'),
    );
  }

  return { DetailTotpSection, buildDetailSelectorsCard, buildDetailHeaderActions };
}
