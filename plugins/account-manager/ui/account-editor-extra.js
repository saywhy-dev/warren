/**
 * 账号编辑器扩展字段（extraFields）子区（含读取失败重试与重命名安全守卫）。
 * 无构建纯浏览器 ESM：严禁 JSX、TS 语法、CSS import 或裸 npm 包。
 */
import { createAccountMatchControls } from './account-match-controls.js';

export function createExtraFieldsSection(ctx) {
  const { h, Badge, Button, Icon, IconButton, Input, cn, domainRestrictionMeta } = ctx;
  const { MatchModeField } = createAccountMatchControls(ctx);

  function renderEditorDomainBadge(editing) {
    if (!editing) return null;
    const drMeta = domainRestrictionMeta(editing);
    return h(
      Badge,
      {
        variant: 'outline',
        'data-slot': 'editor-domain-restriction-badge',
        'data-restriction': drMeta.status,
        className: cn('text-[length:var(--font-size-micro)]', drMeta.cls),
      },
      drMeta.label,
    );
  }

  function ExtraFieldsSection({
    editing,
    extraRows,
    extraLoadErrors,
    onAddRow,
    onRenameKey,
    onChangeValue,
    onRetryField,
    onRetryAll,
    onRemoveRow,
  }) {
    const errorKeys = Object.keys(extraLoadErrors);
    return h(
      ctx.React.Fragment,
      null,
      h(
        'div',
        { className: 'flex items-center justify-between' },
        h('span', { className: 'text-xs font-medium text-foreground' }, '扩展字段（extraFields）'),
        h(
          Button,
          { type: 'button', size: 'xs', variant: 'outline', onClick: onAddRow },
          h(Icon, { name: 'Plus', className: 'size-3' }),
          '添加字段',
        ),
      ),
      errorKeys.length > 0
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
              `以下扩展字段读取失败，保存前请重试或手动填写：${errorKeys.join('、')}`,
            ),
            editing
              ? h(Button, { type: 'button', size: 'xs', variant: 'outline', onClick: onRetryAll }, '全部重试')
              : null,
          )
        : null,
      extraRows.length === 0
        ? h('p', { className: 'text-[11px] text-muted-foreground' }, '可附加租户 ID、工作区编码、PIN 等自定义字段。')
        : h(
            'div',
            { className: 'flex flex-col gap-1.5' },
            ...extraRows.map((row, idx) => {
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
                    onChange: (event) => onRenameKey(idx, event.target.value),
                  }),
                  h(Input, {
                    value: row.value,
                    placeholder: row.loaded ? '字段值' : rowError ? '读取失败，请重试或手动填写' : '读取原值中…',
                    className: 'min-w-0 flex-1 font-mono text-xs',
                    onChange: (event) => onChangeValue(idx, row.origKey, event.target.value),
                  }),
                  rowError && editing
                    ? h(
                        Button,
                        { type: 'button', size: 'xs', variant: 'outline', onClick: () => onRetryField(row.origKey) },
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
                      onClick: () => onRemoveRow(idx, row.origKey),
                    },
                    h(Icon, { name: 'X' }),
                  ),
                ),
                rowError ? h('p', { className: 'pl-1 text-[11px] text-danger-text' }, `读取失败：${rowError}`) : null,
              );
            }),
          ),
    );
  }

  return { ExtraFieldsSection, MatchModeField, renderEditorDomainBadge };
}
