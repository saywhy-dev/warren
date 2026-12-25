/**
 * 账号详情视图（reveal 隔离 / TOTP 实时动态码 / 推荐绑定环境 / 字段模板）。
 * 无构建纯浏览器 ESM：严禁 JSX、TS 语法、CSS import 或裸 npm 包。
 */
export function createAccountDetailView(ctx) {
  const {
    h,
    React,
    rpc,
    shell,
    Badge,
    Button,
    Icon,
    IconButton,
    ScrollArea,
    cardSurfaceClass,
    cn,
    FIELD_LABELS,
    hostOf,
    siteDomainOf,
    accountMatchesEnv,
    tagsOf,
    formatSelectorTarget,
    formatTime,
    formatTotpCode,
    copyText,
    SiteMonogram,
    useTotp,
  } = ctx;
  const { useState } = React;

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
            onClick: () => void copyText(totp.code, '动态验证码'),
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
                { size: 'xs', variant: 'ghost', onClick: () => void copyText(totpSecretVal, 'TOTP 密钥') },
                '复制密钥',
              )
            : null,
        ),
      ),
    );
  }

  const EMPTY_SECRETS = {
    pwRevealed: false,
    pwValue: '',
    totpSecretShown: false,
    totpSecretVal: '',
    extraSecrets: {},
    extraRevealed: {},
  };

  function AccountDetailView({
    account,
    environmentId,
    currentUrl = '',
    environments = [],
    busy,
    onEdit,
    onTogglePin,
    onUpdateEnvIds,
    onTrash,
    onRestore,
    onPurge,
    onOpenAndFill,
    onFillCurrent,
    onSelectTag,
  }) {
    // 切换账号或记录更新时，通过 accountKey 派生自动恢复掩码，绝无明文残影
    const accountKey = `${account.id}:${account.updatedAt}`;
    const [secretState, setSecretState] = useState(() => ({ key: accountKey, ...EMPTY_SECRETS }));
    const currentSecrets = secretState.key === accountKey ? secretState : { key: accountKey, ...EMPTY_SECRETS };

    const patchSecrets = (updater) => {
      setSecretState((prev) => {
        const base = prev.key === accountKey ? prev : { key: accountKey, ...EMPTY_SECRETS };
        return { ...base, ...(typeof updater === 'function' ? updater(base) : updater) };
      });
    };

    const revealField = async (field) => {
      const res = await rpc.call('reveal', { id: account.id, field });
      return String(res?.value ?? '');
    };

    const toggleSecretField = async (field, shownKey, valKey, errTitle) => {
      if (currentSecrets[shownKey]) return patchSecrets({ [shownKey]: false });
      try {
        const val = currentSecrets[valKey] || (await revealField(field));
        patchSecrets({ [valKey]: val, [shownKey]: true });
      } catch (err) {
        shell.notify('error', errTitle, String((err && err.message) || err));
      }
    };

    const togglePassword = () => toggleSecretField('password', 'pwRevealed', 'pwValue', '读取密码失败');
    const toggleTotpSecret = () =>
      toggleSecretField('totpSecret', 'totpSecretShown', 'totpSecretVal', '读取 TOTP 密钥失败');

    const copyPassword = async () => {
      try {
        const val = currentSecrets.pwValue || (await revealField('password'));
        patchSecrets({ pwValue: val });
        await copyText(val, '密码');
      } catch (err) {
        shell.notify('error', '复制密码失败', String((err && err.message) || err));
      }
    };

    const revealExtra = async (key, copyOnly = false) => {
      try {
        const existing = currentSecrets.extraSecrets[key];
        const val = existing !== undefined ? existing : await revealField(`extra:${key}`);
        patchSecrets((base) => ({
          extraSecrets: { ...base.extraSecrets, [key]: val },
          // 复制按钮仅写入缓存不展开明文，保持界面掩码状态
          ...(copyOnly ? {} : { extraRevealed: { ...base.extraRevealed, [key]: true } }),
        }));
        if (copyOnly) await copyText(val, key);
      } catch (err) {
        shell.notify('error', `读取字段 ${key} 失败`, String((err && err.message) || err));
      }
    };

    const isDeleted = Boolean(account.deletedAt);
    const tags = tagsOf(account.tags);
    const selectors = account.selectors || {};
    const templateKeys = ['username', 'password', 'totp', 'submit'];
    const allSelectorKeys = [...templateKeys, ...Object.keys(selectors).filter((k) => !templateKeys.includes(k))];
    const configuredSelectorCount = Object.keys(selectors).length;
    const extraKeys = Array.isArray(account.extraFieldKeys) ? account.extraFieldKeys : [];
    const boundEnvIds = Array.isArray(account.envIds) ? account.envIds : [];

    const envMap = new Map(environments.filter((env) => env?.id).map((env) => [env.id, env]));
    const currentEnv = environmentId ? envMap.get(environmentId) : null;
    const currentEnvLabel = currentEnv?.name || environmentId || '当前环境';
    const matchInfo = accountMatchesEnv(account, environmentId, currentUrl || currentEnv?.currentUrl || '');

    const recommendedEnvs = environments
      .filter((env) => !boundEnvIds.includes(env.id))
      .map((env) => {
        const isCurrent = env.id === environmentId;
        const domainHit = accountMatchesEnv(account, env.id, env.currentUrl || '').reason === 'domain';
        return { env, isCurrent, domainHit, score: (isCurrent ? 2 : 0) + (domainHit ? 3 : 0) };
      })
      .sort((a, b) => b.score - a.score || (a.env.name || a.env.id).localeCompare(b.env.name || b.env.id));

    const envNameOf = (id) => envMap.get(id)?.name || id;
    const promoteEnv = (id) =>
      onUpdateEnvIds?.(account, [id, ...boundEnvIds.filter((x) => x !== id)], `已将「${envNameOf(id)}」设为主环境`);
    const bindEnv = (id) =>
      !boundEnvIds.includes(id) && onUpdateEnvIds?.(account, [...boundEnvIds, id], `已绑定环境「${envNameOf(id)}」`);
    const unbindEnv = (id) =>
      onUpdateEnvIds?.(
        account,
        boundEnvIds.filter((x) => x !== id),
        `已移除环境绑定「${envNameOf(id)}」`,
      );

    const renderEnvRow = (key, seed, title, subtitle, dashed, actions) =>
      h(
        'div',
        {
          key,
          className: cn(
            'flex items-center gap-2 rounded-[var(--radius-md)] border px-2.5 py-2 text-xs',
            dashed ? 'border-dashed border-border-strong' : 'border-border bg-sheet-inset',
          ),
        },
        h(SiteMonogram, { seed, label: ([...(title || '?')][0] || '?').toUpperCase(), size: 'xs' }),
        h(
          'div',
          { className: 'flex min-w-0 flex-1 flex-col' },
          h(
            'span',
            { className: cn('truncate', dashed ? 'text-text-secondary' : 'font-medium text-foreground') },
            title,
          ),
          subtitle ? h('span', { className: 'truncate font-mono text-[11px] text-subtle-foreground' }, subtitle) : null,
        ),
        actions,
      );

    const renderDetailBadgeList = (label, items, variant, emptyNode) =>
      h(
        'div',
        { className: 'flex flex-wrap items-center gap-1.5' },
        h('span', { className: 'shrink-0' }, label),
        items?.length
          ? items.map((item) =>
              h(
                Badge,
                {
                  key: item,
                  variant,
                  className: cn(
                    'h-4 px-1.5 text-[length:var(--font-size-micro)]',
                    variant === 'outline' && 'font-mono',
                  ),
                },
                item,
              ),
            )
          : emptyNode,
      );

    const envBindingsCard = h(
      'div',
      { className: cn(cardSurfaceClass, 'flex flex-col gap-3') },
      h(
        'div',
        { className: 'flex items-center justify-between gap-2' },
        h('h3', { className: 'text-[13px] font-medium text-foreground' }, '推荐绑定环境'),
        !isDeleted && environmentId && !boundEnvIds.includes(environmentId)
          ? h(
              Button,
              { size: 'xs', variant: 'outline', disabled: busy, onClick: () => bindEnv(environmentId) },
              h(Icon, { name: 'Plus', className: 'size-3' }),
              '绑定当前环境',
            )
          : null,
      ),
      boundEnvIds.length === 0 && recommendedEnvs.length === 0
        ? h('p', { className: 'text-xs text-muted-foreground' }, '暂无绑定环境，可用于全部 Warren 环境。')
        : h(
            'div',
            { className: 'flex flex-col gap-1.5' },
            ...boundEnvIds.map((envId, idx) => {
              const envName = envMap.get(envId)?.name || envId;
              const isPrimary = idx === 0;
              const isCurrent = envId === environmentId;
              return renderEnvRow(
                `bound-${envId}`,
                envId,
                envName,
                envName !== envId ? envId : '',
                false,
                h(
                  'div',
                  { className: 'flex shrink-0 items-center gap-1' },
                  isPrimary ? h(Badge, { variant: 'primary-light', className: 'h-5 px-1.5' }, '主环境') : null,
                  isCurrent && !isPrimary ? h(Badge, { variant: 'success', className: 'h-5 px-1.5' }, '当前') : null,
                  !isDeleted && !isPrimary
                    ? h(
                        Button,
                        { size: 'xs', variant: 'ghost', disabled: busy, onClick: () => promoteEnv(envId) },
                        '设为主',
                      )
                    : null,
                  !isDeleted
                    ? h(
                        IconButton,
                        {
                          size: 'icon-xs',
                          title: '移除绑定',
                          'aria-label': '移除绑定',
                          disabled: busy,
                          onClick: () => unbindEnv(envId),
                        },
                        h(Icon, { name: 'X' }),
                      )
                    : null,
                ),
              );
            }),
            ...recommendedEnvs
              .slice(0, 4)
              .map(({ env, isCurrent, domainHit }) =>
                renderEnvRow(
                  `rec-${env.id}`,
                  env.id,
                  env.name || env.id,
                  domainHit ? '当前页面域名匹配' : isCurrent ? '当前活跃环境' : env.id,
                  true,
                  !isDeleted
                    ? h(
                        Button,
                        { size: 'xs', variant: 'ghost', disabled: busy, onClick: () => bindEnv(env.id) },
                        '绑定',
                      )
                    : null,
                ),
              ),
          ),
      h(
        'div',
        { className: 'flex flex-col gap-1.5 border-t border-divider pt-2.5 text-[11px] text-muted-foreground' },
        renderDetailBadgeList(
          '白名单域：',
          account.allowedHosts,
          'outline',
          h('span', { className: 'text-subtle-foreground' }, `自动由 ${hostOf(account.url) || '网址'} 推导`),
        ),
        account.displayAliases?.length
          ? renderDetailBadgeList('显示别名：', account.displayAliases, 'secondary', null)
          : null,
      ),
    );

    const selectorsCard = h(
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

    const actionBtn = (label, iconName, onClick, variant = 'outline') =>
      h(
        Button,
        { size: 'sm', variant, disabled: busy, onClick },
        h(Icon, { name: iconName, className: 'size-3.5' }),
        label,
      );

    const renderCredRow = (borderTop, headerNode, valueNode, actionsNode) =>
      h(
        'div',
        {
          className: cn(
            'flex flex-wrap items-center justify-between gap-3 px-5 py-4',
            borderTop && 'border-t border-divider',
          ),
        },
        h('div', { className: 'flex min-w-0 flex-1 flex-col gap-1' }, headerNode, valueNode),
        actionsNode,
      );

    const headerActions = !isDeleted
      ? h(
          React.Fragment,
          null,
          environmentId
            ? actionBtn(`填充到 ${currentEnvLabel} (⇧⌘L)`, 'Key', () => void onFillCurrent(account), 'default')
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
        )
      : h(
          React.Fragment,
          null,
          actionBtn('恢复账号', 'RotateClockwise', () => onRestore(account)),
          actionBtn('彻底删除', 'Trash', () => onPurge(account), 'destructive'),
        );

    return h(
      'div',
      { className: 'flex h-full min-h-0 flex-col bg-canvas' },
      h(
        'div',
        { className: 'flex shrink-0 flex-wrap items-start justify-between gap-4 border-b border-divider px-6 py-5' },
        h(
          'div',
          { className: 'flex min-w-0 flex-1 items-start gap-3.5' },
          h(SiteMonogram, { account, size: 'lg' }),
          h(
            'div',
            { className: 'flex min-w-0 flex-1 flex-col gap-1' },
            h(
              'div',
              { className: 'flex flex-wrap items-center gap-2' },
              account.pinned ? h(Icon, { name: 'Zap', className: 'size-4 shrink-0 text-warning' }) : null,
              h(
                'h2',
                { className: 'truncate text-[18px] leading-tight font-semibold tracking-tight text-foreground' },
                account.name,
              ),
              isDeleted ? h(Badge, { variant: 'destructive' }, '回收站') : null,
              !isDeleted && matchInfo.matched
                ? h(
                    Badge,
                    { variant: 'success', className: 'gap-1' },
                    h(Icon, { name: 'CheckCircle', className: 'size-3' }),
                    `已匹配 ${currentEnvLabel}`,
                  )
                : null,
            ),
            h(
              'div',
              { className: 'flex flex-wrap items-center gap-2 text-xs text-muted-foreground' },
              h(
                'span',
                { className: cn('font-mono', account.url && 'max-w-md truncate') },
                account.url || siteDomainOf(account),
              ),
              ...tags.map((t) =>
                h(
                  'button',
                  {
                    key: t,
                    type: 'button',
                    onClick: () => onSelectTag?.(t),
                    className: 'rounded-full transition-none focus-visible:outline-none',
                  },
                  h(Badge, { variant: 'outline', className: 'h-5 cursor-pointer hover:bg-control-hover' }, `#${t}`),
                ),
              ),
            ),
          ),
        ),
        h('div', { className: 'flex shrink-0 flex-wrap items-center gap-1.5' }, headerActions),
      ),

      h(
        ScrollArea,
        { className: 'min-h-0 flex-1' },
        h(
          'div',
          { className: 'flex max-w-4xl flex-col gap-4 p-6' },
          h(
            'div',
            { className: cn(cardSurfaceClass, 'overflow-hidden p-0') },
            renderCredRow(
              false,
              h('span', { className: 'text-xs font-medium text-muted-foreground' }, '用户名 / 邮箱'),
              h(
                'span',
                { className: 'truncate font-mono text-[14px] text-foreground select-text' },
                account.username || '—',
              ),
              account.username
                ? h(
                    Button,
                    { size: 'xs', variant: 'outline', onClick: () => void copyText(account.username, '用户名') },
                    h(Icon, { name: 'Copy', className: 'size-3' }),
                    '复制',
                  )
                : null,
            ),
            renderCredRow(
              true,
              h(
                'div',
                { className: 'flex flex-wrap items-center gap-2' },
                h('span', { className: 'text-xs font-medium text-muted-foreground' }, '登录密码'),
                h('span', { className: 'text-[11px] text-subtle-foreground' }, 'UI 显式点击才展示明文'),
              ),
              h(
                'span',
                {
                  className: cn(
                    'font-mono text-[14px] text-foreground',
                    currentSecrets.pwRevealed ? 'break-all select-text' : 'tracking-[0.2em] text-text-secondary',
                  ),
                },
                !account.hasPassword
                  ? '（未设置）'
                  : currentSecrets.pwRevealed
                    ? currentSecrets.pwValue || '—'
                    : '••••••••••••••',
              ),
              account.hasPassword
                ? h(
                    'div',
                    { className: 'flex shrink-0 items-center gap-1.5' },
                    h(
                      Button,
                      { size: 'xs', variant: 'outline', onClick: () => void togglePassword() },
                      h(Icon, { name: currentSecrets.pwRevealed ? 'Lock' : 'Key', className: 'size-3' }),
                      currentSecrets.pwRevealed ? '隐藏' : '显示明文',
                    ),
                    h(
                      Button,
                      { size: 'xs', variant: 'outline', onClick: () => void copyPassword() },
                      h(Icon, { name: 'Copy', className: 'size-3' }),
                      '复制',
                    ),
                  )
                : null,
            ),
            account.hasTotp
              ? h(DetailTotpSection, {
                  accountId: account.id,
                  totpSecretShown: currentSecrets.totpSecretShown,
                  totpSecretVal: currentSecrets.totpSecretVal,
                  onToggleSecret: toggleTotpSecret,
                })
              : null,
            extraKeys.length > 0
              ? h(
                  'div',
                  { className: 'flex flex-col gap-2 border-t border-divider px-5 py-4' },
                  h('span', { className: 'text-xs font-medium text-muted-foreground' }, '扩展字段'),
                  h(
                    'div',
                    { className: 'flex flex-col gap-1.5' },
                    ...extraKeys.map((k) => {
                      const shown = Boolean(currentSecrets.extraRevealed[k]);
                      return h(
                        'div',
                        {
                          key: k,
                          className:
                            'flex items-center gap-2 rounded-[var(--radius-md)] border border-border bg-sheet-inset px-3 py-1.5 text-xs',
                        },
                        h('span', { className: 'shrink-0 font-mono text-text-secondary' }, k),
                        h(
                          'span',
                          { className: 'min-w-0 flex-1 truncate font-mono text-muted-foreground select-text' },
                          shown ? currentSecrets.extraSecrets[k] || '（空）' : '••••••••',
                        ),
                        h(
                          Button,
                          {
                            size: 'xs',
                            variant: 'ghost',
                            onClick: () =>
                              shown
                                ? patchSecrets((base) => {
                                    const nextRevealed = { ...base.extraRevealed };
                                    delete nextRevealed[k];
                                    return { extraRevealed: nextRevealed };
                                  })
                                : void revealExtra(k, false),
                          },
                          shown ? '隐藏' : '查看',
                        ),
                        h(
                          IconButton,
                          {
                            size: 'icon-xs',
                            title: `复制 ${k}`,
                            'aria-label': `复制 ${k}`,
                            onClick: () => void revealExtra(k, true),
                          },
                          h(Icon, { name: 'Copy' }),
                        ),
                      );
                    }),
                  ),
                )
              : null,
          ),

          h('div', { className: 'grid grid-cols-1 gap-4 lg:grid-cols-2' }, envBindingsCard, selectorsCard),

          h(
            'div',
            { className: 'flex flex-col gap-1.5 px-1 text-[11px] text-subtle-foreground' },
            account.urls?.length
              ? h(
                  'div',
                  { className: 'flex flex-wrap gap-x-3 gap-y-1 font-mono' },
                  h('span', { className: 'font-sans' }, '额外网址：'),
                  ...account.urls.map((u) => h('span', { key: u, className: 'break-all' }, u)),
                )
              : null,
            h(
              'div',
              { className: 'flex flex-wrap gap-x-4 gap-y-1 tabular-nums' },
              ...[
                `使用次数：${account.useCount || 0}`,
                `最近使用：${formatTime(account.lastUsedAt)}`,
                `更新于：${formatTime(account.updatedAt)}`,
                `创建于：${formatTime(account.createdAt)}`,
              ].map((txt) => h('span', { key: txt }, txt)),
            ),
          ),
        ),
      ),
    );
  }

  return { AccountDetailView };
}
