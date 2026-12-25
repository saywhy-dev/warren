/**
 * 账号详情页 TOTP 动态验证码区块（倒计时进度条 + 显式查看/复制密钥）。
 * 无构建纯浏览器 ESM：严禁 JSX、TS 语法、CSS import 或裸 npm 包。
 */
export function createDetailTotpSection(ctx) {
  const { h, Badge, Button, Icon, cn, formatTotpCode, copyText, useTotp } = ctx;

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

  return { DetailTotpSection };
}
