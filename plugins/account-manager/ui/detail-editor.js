/**
 * 全屏工作台详情视图（reveal / TOTP / 推荐绑定环境 / 字段模板）与新建编辑表单。
 * 无构建纯浏览器 ESM：严禁 JSX、TS 语法、CSS import 或裸 npm 包。
 */
export function createDetailEditorViews(ctx) {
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
    IconButton,
    Input,
    ScrollArea,
    Separator,
    Switch,
    Textarea,
    cardSurfaceClass,
    cn,
    FIELD_LABELS,
    hostOf,
    siteDomainOf,
    accountMatchesEnv,
    tagsOf,
    splitListText,
    formatSelectorTarget,
    formatTime,
    formatTotpCode,
    copyText,
    parseSelectorInput,
    SiteMonogram,
    useTotp,
    PasswordGeneratorPanel,
  } = ctx;
  const { useEffect, useRef, useState } = React;

  const EMPTY_FORM = {
    name: '',
    url: '',
    username: '',
    password: '',
    totpSecret: '',
    tags: '',
    note: '',
    pinned: false,
    urlsText: '',
    allowedHostsText: '',
    displayAliasesText: '',
    envIdsText: '',
    appHintsText: '',
    manualVerificationHint: '',
    selUsername: '',
    selPassword: '',
    selTotp: '',
    selSubmit: '',
    extraRows: [],
  };

  function formFromAccount(account) {
    if (!account) return { ...EMPTY_FORM, extraRows: [] };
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
      appHintsText: (account.appHints || []).join(', '),
      manualVerificationHint: account.manualVerificationHint || '',
      selUsername: formatSelectorTarget(sel.username),
      selPassword: formatSelectorTarget(sel.password),
      selTotp: formatSelectorTarget(sel.totp),
      selSubmit: formatSelectorTarget(sel.submit),
      extraRows: keys.map((key) => ({ origKey: key, key, value: '', loaded: false })),
    };
  }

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
            ? h('p', { className: 'text-xs text-danger-text' }, `TOTP 异常：${totp.error}`)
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
          'div',
          { className: 'flex shrink-0 items-center gap-1.5' },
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
    const [secretState, setSecretState] = useState(() => ({
      key: accountKey,
      pwRevealed: false,
      pwValue: '',
      totpSecretShown: false,
      totpSecretVal: '',
      extraSecrets: {},
      extraRevealed: {},
    }));

    const currentSecrets =
      secretState.key === accountKey
        ? secretState
        : {
            key: accountKey,
            pwRevealed: false,
            pwValue: '',
            totpSecretShown: false,
            totpSecretVal: '',
            extraSecrets: {},
            extraRevealed: {},
          };

    const patchSecrets = (updater) => {
      setSecretState((prev) => {
        const base =
          prev.key === accountKey
            ? prev
            : {
                key: accountKey,
                pwRevealed: false,
                pwValue: '',
                totpSecretShown: false,
                totpSecretVal: '',
                extraSecrets: {},
                extraRevealed: {},
              };
        return { ...base, ...(typeof updater === 'function' ? updater(base) : updater) };
      });
    };

    const revealField = async (field) => {
      const res = await rpc.call('reveal', { id: account.id, field });
      return String(res?.value ?? '');
    };

    const togglePassword = async () => {
      if (currentSecrets.pwRevealed) {
        patchSecrets({ pwRevealed: false });
        return;
      }
      try {
        const val = currentSecrets.pwValue || (await revealField('password'));
        patchSecrets({ pwValue: val, pwRevealed: true });
      } catch (err) {
        shell.notify('error', '读取密码失败', String((err && err.message) || err));
      }
    };

    const copyPassword = async () => {
      try {
        const val = currentSecrets.pwValue || (await revealField('password'));
        patchSecrets({ pwValue: val });
        await copyText(val, '密码');
      } catch (err) {
        shell.notify('error', '复制密码失败', String((err && err.message) || err));
      }
    };

    const toggleTotpSecret = async () => {
      if (currentSecrets.totpSecretShown) {
        patchSecrets({ totpSecretShown: false });
        return;
      }
      try {
        const val = currentSecrets.totpSecretVal || (await revealField('totpSecret'));
        patchSecrets({ totpSecretVal: val, totpSecretShown: true });
      } catch (err) {
        shell.notify('error', '读取 TOTP 密钥失败', String((err && err.message) || err));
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
    const customSelectorKeys = Object.keys(selectors).filter((k) => !templateKeys.includes(k));
    const configuredSelectorCount = Object.keys(selectors).length;
    const extraKeys = Array.isArray(account.extraFieldKeys) ? account.extraFieldKeys : [];
    const boundEnvIds = Array.isArray(account.envIds) ? account.envIds : [];

    const envMap = new Map();
    for (const env of environments) {
      if (env && env.id) envMap.set(env.id, env);
    }
    const currentEnv = environmentId ? envMap.get(environmentId) : null;
    const currentEnvLabel = currentEnv?.name || environmentId || '当前环境';
    const effectiveEnvUrl = currentUrl || currentEnv?.currentUrl || '';
    const matchInfo = accountMatchesEnv(account, environmentId, effectiveEnvUrl);

    const recommendedEnvs = environments
      .filter((env) => !boundEnvIds.includes(env.id))
      .map((env) => {
        const isCurrent = env.id === environmentId;
        const domainHit = accountMatchesEnv(account, env.id, env.currentUrl || '').reason === 'domain';
        return { env, isCurrent, domainHit, score: (isCurrent ? 2 : 0) + (domainHit ? 3 : 0) };
      })
      .sort((a, b) => b.score - a.score || (a.env.name || a.env.id).localeCompare(b.env.name || b.env.id));

    const promoteEnv = (envId) => {
      const nextIds = [envId, ...boundEnvIds.filter((id) => id !== envId)];
      onUpdateEnvIds?.(account, nextIds, `已将「${envMap.get(envId)?.name || envId}」设为主环境`);
    };

    const bindEnv = (envId) => {
      if (boundEnvIds.includes(envId)) return;
      const nextIds = [...boundEnvIds, envId];
      onUpdateEnvIds?.(account, nextIds, `已绑定环境「${envMap.get(envId)?.name || envId}」`);
    };

    const unbindEnv = (envId) => {
      const nextIds = boundEnvIds.filter((id) => id !== envId);
      onUpdateEnvIds?.(account, nextIds, `已移除环境绑定「${envMap.get(envId)?.name || envId}」`);
    };

    const domainText = siteDomainOf(account);

    return h(
      'div',
      { className: 'flex h-full min-h-0 flex-col bg-canvas' },
      // 详情头部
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
              account.url
                ? h('span', { className: 'max-w-md truncate font-mono' }, account.url)
                : h('span', { className: 'font-mono' }, domainText),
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
        h(
          'div',
          { className: 'flex shrink-0 flex-wrap items-center gap-1.5' },
          !isDeleted
            ? h(
                React.Fragment,
                null,
                environmentId
                  ? h(
                      Button,
                      {
                        size: 'sm',
                        disabled: busy,
                        onClick: () => void onFillCurrent(account),
                      },
                      h(Icon, { name: 'Key', className: 'size-3.5' }),
                      `填充到 ${currentEnvLabel} (⇧⌘L)`,
                    )
                  : account.url
                    ? h(
                        Button,
                        {
                          size: 'sm',
                          disabled: busy,
                          onClick: () => void onOpenAndFill(account),
                        },
                        h(Icon, { name: 'ExternalLink', className: 'size-3.5' }),
                        '打开并填充',
                      )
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
                h(
                  Button,
                  { size: 'sm', variant: 'outline', disabled: busy, onClick: onEdit },
                  h(Icon, { name: 'Pencil', className: 'size-3.5' }),
                  '编辑',
                ),
                h(
                  Button,
                  { size: 'sm', variant: 'destructive-ghost', disabled: busy, onClick: () => onTrash(account) },
                  h(Icon, { name: 'Trash', className: 'size-3.5' }),
                  '删除',
                ),
              )
            : h(
                React.Fragment,
                null,
                h(
                  Button,
                  { size: 'sm', variant: 'outline', disabled: busy, onClick: () => onRestore(account) },
                  h(Icon, { name: 'RotateClockwise', className: 'size-3.5' }),
                  '恢复账号',
                ),
                h(
                  Button,
                  { size: 'sm', variant: 'destructive', disabled: busy, onClick: () => onPurge(account) },
                  h(Icon, { name: 'Trash', className: 'size-3.5' }),
                  '彻底删除',
                ),
              ),
        ),
      ),

      // 详情滚动主体
      h(
        ScrollArea,
        { className: 'min-h-0 flex-1' },
        h(
          'div',
          { className: 'flex max-w-4xl flex-col gap-4 p-6' },
          // 统一缎面凭据信息卡（单卡分组分隔线）
          h(
            'div',
            { className: cn(cardSurfaceClass, 'overflow-hidden p-0') },
            // 行 1：用户名 / 邮箱
            h(
              'div',
              { className: 'flex flex-wrap items-center justify-between gap-3 px-5 py-4' },
              h(
                'div',
                { className: 'flex min-w-0 flex-1 flex-col gap-1' },
                h('span', { className: 'text-xs font-medium text-muted-foreground' }, '用户名 / 邮箱'),
                h(
                  'span',
                  { className: 'truncate font-mono text-[14px] text-foreground select-text' },
                  account.username || '—',
                ),
              ),
              account.username
                ? h(
                    Button,
                    {
                      size: 'xs',
                      variant: 'outline',
                      onClick: () => void copyText(account.username, '用户名'),
                    },
                    h(Icon, { name: 'Copy', className: 'size-3' }),
                    '复制',
                  )
                : null,
            ),

            // 行 2：登录密码（默认掩码，显式点击才调 reveal 展示明文）
            h(
              'div',
              { className: 'flex flex-wrap items-center justify-between gap-3 border-t border-divider px-5 py-4' },
              h(
                'div',
                { className: 'flex min-w-0 flex-1 flex-col gap-1' },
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

            // 行 3：一次性动态验证码（TOTP · 2FA）
            account.hasTotp
              ? h(DetailTotpSection, {
                  accountId: account.id,
                  totpSecretShown: currentSecrets.totpSecretShown,
                  totpSecretVal: currentSecrets.totpSecretVal,
                  onToggleSecret: toggleTotpSecret,
                })
              : null,

            // 行 4：自定义扩展字段（如有）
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

          // 底部双并列信息卡（小宽度自动折单列）
          h(
            'div',
            { className: 'grid grid-cols-1 gap-4 lg:grid-cols-2' },
            // 左卡：推荐绑定环境
            h(
              'div',
              { className: cn(cardSurfaceClass, 'flex flex-col gap-3') },
              h(
                'div',
                { className: 'flex items-center justify-between gap-2' },
                h('h3', { className: 'text-[13px] font-medium text-foreground' }, '推荐绑定环境'),
                !isDeleted && environmentId && !boundEnvIds.includes(environmentId)
                  ? h(
                      Button,
                      {
                        size: 'xs',
                        variant: 'outline',
                        disabled: busy,
                        onClick: () => bindEnv(environmentId),
                      },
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
                      const envObj = envMap.get(envId);
                      const envName = envObj?.name || envId;
                      const isPrimary = idx === 0;
                      const isCurrent = envId === environmentId;
                      return h(
                        'div',
                        {
                          key: `bound-${envId}`,
                          className:
                            'flex items-center gap-2 rounded-[var(--radius-md)] border border-border bg-sheet-inset px-2.5 py-2 text-xs',
                        },
                        h(SiteMonogram, {
                          seed: envId,
                          label: ([...(envName || '?')][0] || '?').toUpperCase(),
                          size: 'xs',
                        }),
                        h(
                          'div',
                          { className: 'flex min-w-0 flex-1 flex-col' },
                          h('span', { className: 'truncate font-medium text-foreground' }, envName),
                          envName !== envId
                            ? h('span', { className: 'truncate font-mono text-[11px] text-subtle-foreground' }, envId)
                            : null,
                        ),
                        h(
                          'div',
                          { className: 'flex shrink-0 items-center gap-1' },
                          isPrimary ? h(Badge, { variant: 'primary-light', className: 'h-5 px-1.5' }, '主环境') : null,
                          isCurrent && !isPrimary
                            ? h(Badge, { variant: 'success', className: 'h-5 px-1.5' }, '当前')
                            : null,
                          !isDeleted && !isPrimary
                            ? h(
                                Button,
                                {
                                  size: 'xs',
                                  variant: 'ghost',
                                  disabled: busy,
                                  onClick: () => promoteEnv(envId),
                                },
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
                    ...recommendedEnvs.slice(0, 4).map(({ env, isCurrent, domainHit }) =>
                      h(
                        'div',
                        {
                          key: `rec-${env.id}`,
                          className:
                            'flex items-center gap-2 rounded-[var(--radius-md)] border border-dashed border-border-strong px-2.5 py-2 text-xs',
                        },
                        h(SiteMonogram, {
                          seed: env.id,
                          label: ([...(env.name || env.id || '?')][0] || '?').toUpperCase(),
                          size: 'xs',
                        }),
                        h(
                          'div',
                          { className: 'flex min-w-0 flex-1 flex-col' },
                          h('span', { className: 'truncate text-text-secondary' }, env.name || env.id),
                          h(
                            'span',
                            { className: 'truncate font-mono text-[11px] text-subtle-foreground' },
                            domainHit ? '当前页面域名匹配' : isCurrent ? '当前活跃环境' : env.id,
                          ),
                        ),
                        !isDeleted
                          ? h(
                              Button,
                              {
                                size: 'xs',
                                variant: 'ghost',
                                disabled: busy,
                                onClick: () => bindEnv(env.id),
                              },
                              '绑定',
                            )
                          : null,
                      ),
                    ),
                  ),
              h(
                'div',
                { className: 'flex flex-col gap-1.5 border-t border-divider pt-2.5 text-[11px] text-muted-foreground' },
                h(
                  'div',
                  { className: 'flex flex-wrap items-center gap-1.5' },
                  h('span', { className: 'shrink-0' }, '白名单域：'),
                  account.allowedHosts?.length
                    ? account.allowedHosts.map((hostItem) =>
                        h(
                          Badge,
                          {
                            key: hostItem,
                            variant: 'outline',
                            className: 'h-4 px-1.5 font-mono text-[length:var(--font-size-micro)]',
                          },
                          hostItem,
                        ),
                      )
                    : h(
                        'span',
                        { className: 'text-subtle-foreground' },
                        `自动由 ${hostOf(account.url) || '网址'} 推导`,
                      ),
                ),
                account.displayAliases?.length
                  ? h(
                      'div',
                      { className: 'flex flex-wrap items-center gap-1.5' },
                      h('span', { className: 'shrink-0' }, '显示别名：'),
                      ...account.displayAliases.map((a) =>
                        h(
                          Badge,
                          {
                            key: a,
                            variant: 'secondary',
                            className: 'h-4 px-1.5 text-[length:var(--font-size-micro)]',
                          },
                          a,
                        ),
                      ),
                    )
                  : null,
              ),
            ),

            // 右卡：自动填充字段模板
            h(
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
                    ? h(
                        Badge,
                        { variant: 'secondary', className: 'h-5 px-1.5 tabular-nums' },
                        `${configuredSelectorCount} 项`,
                      )
                    : null,
                ),
                !isDeleted ? h(Button, { size: 'xs', variant: 'ghost', onClick: onEdit }, '编辑模板') : null,
              ),
              h(
                'div',
                { className: 'flex flex-col gap-1.5 text-xs' },
                ...[...templateKeys, ...customSelectorKeys].map((k) => {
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
                          h(
                            'span',
                            { className: 'min-w-0 flex-1 truncate font-mono text-foreground', title: val },
                            val,
                          ),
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
                  ? h(
                      'p',
                      { className: 'text-[11px] text-muted-foreground' },
                      `应用线索：${account.appHints.join(' / ')}`,
                    )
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
            ),
          ),

          // 低噪元数据与额外网址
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
              h('span', null, `使用次数：${account.useCount || 0}`),
              h('span', null, `最近使用：${formatTime(account.lastUsedAt)}`),
              h('span', null, `更新于：${formatTime(account.updatedAt)}`),
              h('span', null, `创建于：${formatTime(account.createdAt)}`),
            ),
          ),
        ),
      ),
    );
  }

  function AccountEditorView({ editing, environmentId, space, busy, onSave, onCancel }) {
    const [form, setForm] = useState(() => formFromAccount(editing));
    const [showPassword, setShowPassword] = useState(false);
    const [generatorOpen, setGeneratorOpen] = useState(false);
    const [advancedOpen, setAdvancedOpen] = useState(false);
    const [passwordDirty, setPasswordDirty] = useState(false);
    const [totpDirty, setTotpDirty] = useState(false);
    const [extraDirty, setExtraDirty] = useState(false);
    const [extraLoadErrors, setExtraLoadErrors] = useState({});
    const [detecting, setDetecting] = useState(false);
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

    const clearExtraError = (origKey) => {
      if (!origKey) return;
      setExtraLoadErrors((prev) => {
        if (!Object.hasOwn(prev, origKey)) return prev;
        const next = { ...prev };
        delete next[origKey];
        return next;
      });
    };

    const loadExtraField = (accountId, k, isCancelled = () => !mountedRef.current) => {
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
    };

    useEffect(() => {
      if (!editing) return undefined;
      let cancelled = false;
      const isCancelled = () => cancelled;
      if (editing.hasPassword) {
        rpc
          .call('reveal', { id: editing.id, field: 'password' })
          .then((res) => {
            if (!cancelled && !passwordDirtyRef.current) {
              setForm((prev) => ({ ...prev, password: String(res?.value ?? '') }));
            }
          })
          .catch((err) => {
            console.warn('[account-manager] reveal password failed', err);
          });
      }
      if (editing.hasTotp) {
        rpc
          .call('reveal', { id: editing.id, field: 'totpSecret' })
          .then((res) => {
            if (!cancelled && !totpDirtyRef.current) {
              setForm((prev) => ({ ...prev, totpSecret: String(res?.value ?? '') }));
            }
          })
          .catch((err) => {
            console.warn('[account-manager] reveal totp failed', err);
          });
      }
      const extraKeys = Array.isArray(editing.extraFieldKeys) ? editing.extraFieldKeys : [];
      for (const k of extraKeys) {
        loadExtraField(editing.id, k, isCancelled);
      }
      return () => {
        cancelled = true;
      };
    }, [editing]);

    const setField = (key, value) => setForm((prev) => ({ ...prev, [key]: value }));

    const fillSelectorsFromPage = async () => {
      if (!environmentId) {
        shell.notify('error', '当前没有选中的环境');
        return;
      }
      setDetecting(true);
      try {
        const res = await rpc.call('detectFields', { environmentId, space });
        const f = res?.fields || {};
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
      if (!form.name.trim()) {
        shell.notify('error', '站点名称不能为空');
        return;
      }

      const selectors = {};
      const selMap = [
        ['username', form.selUsername],
        ['password', form.selPassword],
        ['totp', form.selTotp],
        ['submit', form.selSubmit],
      ];
      for (const [k, rawVal] of selMap) {
        const parsed = parseSelectorInput(rawVal);
        if (parsed !== undefined) selectors[k] = parsed;
      }
      if (editing && editing.selectors) {
        for (const [k, v] of Object.entries(editing.selectors)) {
          if (!['username', 'password', 'totp', 'submit'].includes(k) && v) {
            selectors[k] = v;
          }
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

    return h(
      'form',
      { onSubmit: submit, className: 'flex h-full min-h-0 flex-col bg-canvas', 'data-slot': 'account-editor' },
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
        ),
        h(
          'div',
          { className: 'flex items-center gap-2' },
          h(Button, { type: 'button', size: 'sm', variant: 'outline', onClick: onCancel }, '取消'),
          h(
            Button,
            { type: 'submit', size: 'sm', disabled: busy || !form.name.trim() },
            h(Icon, { name: 'Save', className: 'size-3.5' }),
            busy ? '保存中…' : editing ? '保存修改' : '创建账号',
          ),
        ),
      ),

      h(
        ScrollArea,
        { className: 'min-h-0 flex-1' },
        h(
          'div',
          { className: 'flex max-w-3xl flex-col gap-4 p-6' },
          // 卡片 1：核心站点与凭据
          h(
            'div',
            { className: cn(cardSurfaceClass, 'flex flex-col gap-4') },
            h('h3', { className: 'text-[13px] font-medium text-foreground' }, '基础站点与凭据'),
            h(
              'div',
              { className: 'grid gap-3.5 sm:grid-cols-2' },
              h(
                Field,
                null,
                h(FieldLabel, { htmlFor: 'acc-name' }, '站点 / 名称 *'),
                h(Input, {
                  id: 'acc-name',
                  value: form.name,
                  placeholder: '例如：GitHub 测试账号',
                  onChange: (event) => setField('name', event.target.value),
                }),
              ),
              h(
                Field,
                null,
                h(FieldLabel, { htmlFor: 'acc-url' }, '主网址'),
                h(Input, {
                  id: 'acc-url',
                  value: form.url,
                  placeholder: 'https://example.com/login',
                  onChange: (event) => setField('url', event.target.value),
                }),
              ),
              h(
                Field,
                null,
                h(FieldLabel, { htmlFor: 'acc-username' }, '账号 / 用户名'),
                h(Input, {
                  id: 'acc-username',
                  value: form.username,
                  autoComplete: 'off',
                  placeholder: 'name@example.com',
                  onChange: (event) => setField('username', event.target.value),
                }),
              ),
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
                    value: form.password,
                    autoComplete: 'off',
                    placeholder:
                      editing && editing.hasPassword && !passwordDirty ? '读取原密码中或留空保持不变' : '输入密码',
                    className: 'min-w-0 flex-1 font-mono',
                    onChange: (event) => {
                      passwordDirtyRef.current = true;
                      setPasswordDirty(true);
                      setField('password', event.target.value);
                    },
                  }),
                  h(
                    Button,
                    {
                      type: 'button',
                      size: 'sm',
                      variant: 'outline',
                      onClick: () => setShowPassword((prev) => !prev),
                    },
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
              ),
            ),

            generatorOpen
              ? h(PasswordGeneratorPanel, {
                  onApply: (pwd) => {
                    passwordDirtyRef.current = true;
                    setPasswordDirty(true);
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
                  value: form.totpSecret,
                  autoComplete: 'off',
                  placeholder: 'JBSWY3DPEHPK3PXP 或 otpauth://totp/...',
                  className: 'font-mono text-xs',
                  onChange: (event) => {
                    totpDirtyRef.current = true;
                    setTotpDirty(true);
                    setField('totpSecret', event.target.value);
                  },
                }),
                h(FieldDescription, null, '支持 Base32 密钥或完整 otpauth:// URI（支持 SHA-1/256/512）。'),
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

          // 卡片 2：备注说明
          h(
            'div',
            { className: cn(cardSurfaceClass, 'flex flex-col gap-2.5') },
            h(
              Field,
              null,
              h(FieldLabel, { htmlFor: 'acc-note' }, '备注'),
              h(Textarea, {
                id: 'acc-note',
                className: 'min-h-20',
                value: form.note,
                placeholder: '角色、测试环境说明、注意事项…',
                onChange: (event) => setField('note', event.target.value),
              }),
            ),
          ),

          // 可折叠高级配置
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
                  h(
                    Field,
                    null,
                    h(FieldLabel, null, '额外匹配网址（urls）'),
                    h(Textarea, {
                      className: 'min-h-16 font-mono text-xs',
                      value: form.urlsText,
                      placeholder: '每行或逗号分隔多个备用登录 URL',
                      onChange: (event) => setField('urlsText', event.target.value),
                    }),
                  ),
                  h(
                    Field,
                    null,
                    h(FieldLabel, null, '域名白名单（allowedHosts）'),
                    h(Textarea, {
                      className: 'min-h-16 font-mono text-xs',
                      value: form.allowedHostsText,
                      placeholder: '例如：login.example.com, *.example.com',
                      onChange: (event) => setField('allowedHostsText', event.target.value),
                    }),
                  ),
                  h(
                    Field,
                    null,
                    h(FieldLabel, null, '显示别名（displayAliases）'),
                    h(Input, {
                      value: form.displayAliasesText,
                      placeholder: '逗号分隔别名或备用域名',
                      onChange: (event) => setField('displayAliasesText', event.target.value),
                    }),
                  ),
                  h(
                    Field,
                    null,
                    h(FieldLabel, null, '偏好环境 ID（envIds）'),
                    h(Input, {
                      value: form.envIdsText,
                      placeholder: '逗号分隔环境 ID，如：cap, dev',
                      className: 'font-mono text-xs',
                      onChange: (event) => setField('envIdsText', event.target.value),
                    }),
                  ),
                ),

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
                  h(
                    Field,
                    null,
                    h(FieldLabel, { className: 'text-xs' }, '账号选择器 (username)'),
                    h(Input, {
                      value: form.selUsername,
                      placeholder: '#username 或 {"kind":"label","text":"账号"}',
                      className: 'font-mono text-xs',
                      onChange: (event) => setField('selUsername', event.target.value),
                    }),
                  ),
                  h(
                    Field,
                    null,
                    h(FieldLabel, { className: 'text-xs' }, '密码选择器 (password)'),
                    h(Input, {
                      value: form.selPassword,
                      placeholder: 'input[type="password"]',
                      className: 'font-mono text-xs',
                      onChange: (event) => setField('selPassword', event.target.value),
                    }),
                  ),
                  h(
                    Field,
                    null,
                    h(FieldLabel, { className: 'text-xs' }, 'TOTP 选择器 (totp)'),
                    h(Input, {
                      value: form.selTotp,
                      placeholder: 'input[autocomplete="one-time-code"]',
                      className: 'font-mono text-xs',
                      onChange: (event) => setField('selTotp', event.target.value),
                    }),
                  ),
                  h(
                    Field,
                    null,
                    h(FieldLabel, { className: 'text-xs' }, '提交按钮选择器 (submit)'),
                    h(Input, {
                      value: form.selSubmit,
                      placeholder: 'button[type="submit"]',
                      className: 'font-mono text-xs',
                      onChange: (event) => setField('selSubmit', event.target.value),
                    }),
                  ),
                ),

                h(Separator),

                h(
                  'div',
                  { className: 'grid gap-3.5 sm:grid-cols-2' },
                  h(
                    Field,
                    null,
                    h(FieldLabel, null, '应用线索（appHints）'),
                    h(Input, {
                      value: form.appHintsText,
                      placeholder: '逗号分隔关键词',
                      onChange: (event) => setField('appHintsText', event.target.value),
                    }),
                  ),
                  h(
                    Field,
                    null,
                    h(FieldLabel, null, '人工验证提示（manualVerificationHint）'),
                    h(Input, {
                      value: form.manualVerificationHint,
                      placeholder: '例如：需人工完成滑块或短信验证',
                      onChange: (event) => setField('manualVerificationHint', event.target.value),
                    }),
                  ),
                ),

                h(Separator),

                // 扩展字段键值对
                h(
                  'div',
                  { className: 'flex items-center justify-between' },
                  h('span', { className: 'text-xs font-medium text-foreground' }, '扩展字段（extraFields）'),
                  h(
                    Button,
                    {
                      type: 'button',
                      size: 'xs',
                      variant: 'outline',
                      onClick: () => {
                        setExtraDirty(true);
                        setForm((prev) => ({
                          ...prev,
                          extraRows: [...prev.extraRows, { origKey: '', key: '', value: '', loaded: true }],
                        }));
                      },
                    },
                    h(Icon, { name: 'Plus', className: 'size-3' }),
                    '添加字段',
                  ),
                ),
                Object.keys(extraLoadErrors).length > 0
                  ? h(
                      'div',
                      {
                        'data-slot': 'account-extra-load-error',
                        className:
                          'flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-md)] border border-danger-border/40 bg-danger-soft/60 px-3 py-2 text-[11px] text-danger-text',
                      },
                      h(
                        'span',
                        { className: 'min-w-0 flex-1' },
                        `以下扩展字段读取失败，保存前请重试或手动填写：${Object.keys(extraLoadErrors).join('、')}`,
                      ),
                      editing
                        ? h(
                            Button,
                            {
                              type: 'button',
                              size: 'xs',
                              variant: 'outline',
                              onClick: () => {
                                for (const origKey of Object.keys(extraLoadErrors)) {
                                  clearExtraError(origKey);
                                  loadExtraField(editing.id, origKey);
                                }
                              },
                            },
                            '全部重试',
                          )
                        : null,
                    )
                  : null,
                form.extraRows.length === 0
                  ? h(
                      'p',
                      { className: 'text-[11px] text-muted-foreground' },
                      '可附加租户 ID、工作区编码、PIN 等自定义字段。',
                    )
                  : h(
                      'div',
                      { className: 'flex flex-col gap-1.5' },
                      ...form.extraRows.map((row, idx) => {
                        const rowError = row.origKey ? extraLoadErrors[row.origKey] : '';
                        return h(
                          'div',
                          { key: row.origKey || `new-${idx}`, className: 'flex flex-col gap-1' },
                          h(
                            'div',
                            { className: 'flex items-center gap-1.5' },
                            h(Input, {
                              value: row.key,
                              placeholder: '字段名（如 tenant）',
                              className: 'w-36 font-mono text-xs',
                              onChange: (event) => {
                                setExtraDirty(true);
                                const val = event.target.value;
                                // 仅重命名 key 时不标记 origKey 已脏/已加载，保留在途 reveal 回填与提交拦截
                                setForm((prev) => ({
                                  ...prev,
                                  extraRows: prev.extraRows.map((r, i) => (i === idx ? { ...r, key: val } : r)),
                                }));
                              },
                            }),
                            h(Input, {
                              value: row.value,
                              placeholder: row.loaded
                                ? '字段值'
                                : rowError
                                  ? '读取失败，请重试或手动填写'
                                  : '读取原值中…',
                              className: 'min-w-0 flex-1 font-mono text-xs',
                              onChange: (event) => {
                                if (row.origKey) {
                                  dirtyExtraKeysRef.current.add(row.origKey);
                                  clearExtraError(row.origKey);
                                }
                                setExtraDirty(true);
                                const val = event.target.value;
                                setForm((prev) => ({
                                  ...prev,
                                  extraRows: prev.extraRows.map((r, i) =>
                                    i === idx ? { ...r, value: val, loaded: true } : r,
                                  ),
                                }));
                              },
                            }),
                            rowError && editing
                              ? h(
                                  Button,
                                  {
                                    type: 'button',
                                    size: 'xs',
                                    variant: 'outline',
                                    onClick: () => {
                                      clearExtraError(row.origKey);
                                      loadExtraField(editing.id, row.origKey);
                                    },
                                  },
                                  '重试',
                                )
                              : null,
                            h(
                              IconButton,
                              {
                                type: 'button',
                                size: 'icon-xs',
                                title: '删除此字段',
                                'aria-label': '删除此字段',
                                onClick: () => {
                                  if (row.origKey) {
                                    dirtyExtraKeysRef.current.add(row.origKey);
                                    clearExtraError(row.origKey);
                                  }
                                  setExtraDirty(true);
                                  setForm((prev) => ({
                                    ...prev,
                                    extraRows: prev.extraRows.filter((_, i) => i !== idx),
                                  }));
                                },
                              },
                              h(Icon, { name: 'X' }),
                            ),
                          ),
                          rowError
                            ? h('p', { className: 'pl-1 text-[11px] text-danger-text' }, `读取失败：${rowError}`)
                            : null,
                        );
                      }),
                    ),
              ),
            ),
          ),
        ),
      ),
    );
  }

  return { AccountDetailView, AccountEditorView };
}
