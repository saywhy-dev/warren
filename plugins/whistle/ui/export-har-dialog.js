/**
 * UI 导出 HAR 弹窗（W-02 / OD-5）。
 *
 * - 默认导出原始明文 HAR（`includeSensitive: true`）；
 * - 顶部固定不可折叠红色风险警告横幅（`role="alert"`）；
 * - 提供「仅导出脱敏版本（推荐用于分享或交给 AI 排查）」开关（勾选时传 `includeSensitive: false`）。
 */
export function createExportHarDialog(ctx) {
  const {
    h,
    Button,
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
    Field,
    FieldLabel,
    Icon,
    Input,
    isImeEvent,
  } = ctx;

  function ExportHarDialog({
    open,
    onOpenChange,
    exportDir,
    setExportDir,
    redactedOnly,
    setRedactedOnly,
    busy,
    onConfirm,
  }) {
    return h(
      Dialog,
      { open, onOpenChange },
      h(
        DialogContent,
        null,
        h(
          DialogHeader,
          null,
          h(DialogTitle, null, '导出 HAR 抓包文件'),
          h(DialogDescription, null, '将当前过滤后的抓包记录导出为标准 HAR 文件。'),
        ),
        // 不可折叠常驻红色明文风险警告
        h(
          'div',
          {
            role: 'alert',
            'data-slot': 'whistle-export-plaintext-warning',
            className:
              'flex items-start gap-2 rounded-[var(--radius-sm)] border border-danger-border bg-danger-soft px-3 py-2.5 text-xs leading-relaxed text-danger-text',
          },
          h(Icon, { name: 'AlertTriangle', className: 'mt-0.5 size-4 shrink-0' }),
          h(
            'div',
            { className: 'flex flex-col gap-0.5' },
            h('span', { className: 'font-semibold' }, '明文凭据风险警告'),
            h(
              'span',
              null,
              '默认导出的原始 HAR 包含完整 Cookie、Authorization、Token 与会话凭据。严禁保存到 Agent 产物目录（artifacts/whistle）、代码仓库或发给不受信任的 AI / 第三方。',
            ),
          ),
        ),
        h(
          'label',
          {
            className:
              'flex cursor-pointer items-center gap-2 rounded-[var(--radius-sm)] border border-border bg-sheet-inset px-3 py-2 text-xs text-foreground',
          },
          h('input', {
            type: 'checkbox',
            checked: Boolean(redactedOnly),
            onChange: (e) => setRedactedOnly(Boolean(e.target.checked)),
            'data-slot': 'whistle-export-redact-toggle',
            className: 'size-3.5 accent-foreground',
          }),
          h('span', null, '仅导出脱敏版本（推荐用于分享或交给 AI 排查）'),
        ),
        h(
          Field,
          null,
          h(FieldLabel, null, '保存目录（绝对路径）'),
          h(Input, {
            value: exportDir,
            placeholder: '输入绝对目录路径（如桌面或下载目录）',
            onChange: (e) => setExportDir(e.target.value),
            onKeyDown: (e) => {
              if (isImeEvent(e)) return;
              if (e.key === 'Enter' && !busy && exportDir.trim()) {
                e.preventDefault();
                void onConfirm();
              }
            },
            className: 'font-mono text-xs',
          }),
        ),
        h(
          DialogFooter,
          null,
          h(Button, { variant: 'ghost', onClick: () => onOpenChange(false) }, '取消'),
          h(
            Button,
            {
              variant: redactedOnly ? 'default' : 'destructive',
              disabled: busy || !exportDir.trim(),
              onClick: () => void onConfirm(),
            },
            redactedOnly ? '导出脱敏 HAR' : '导出原始明文 HAR',
          ),
        ),
      ),
    );
  }

  return { ExportHarDialog };
}
