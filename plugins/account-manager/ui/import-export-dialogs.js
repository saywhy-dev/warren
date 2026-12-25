/**
 * 账号批量导入（JSON / CSV）与明文备份导出对话框。
 * 无构建纯浏览器 ESM：严禁 JSX、TS 语法、CSS import 或裸 npm 包。
 */
export function createImportExportDialogs(ctx) {
  const {
    h,
    React,
    rpc,
    shell,
    Alert,
    AlertDescription,
    AlertTitle,
    Button,
    Checkbox,
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
    Field,
    FieldLabel,
    Icon,
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
    Textarea,
    IMPORT_FORMAT_OPTIONS,
    IMPORT_STRATEGY_OPTIONS,
    formatLocalDate,
    copyText,
  } = ctx;
  const { useRef, useState } = React;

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
            h(DialogTitle, null, '批量导入账号（JSON / CSV）'),
            h(
              DialogDescription,
              null,
              '支持 Warren JSON、Bitwarden（JSON/CSV）、1Password CSV、KeePassXC CSV 与 Chrome CSV。',
            ),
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
                    {
                      variant: 'outline',
                      onClick: () => void copyText(exportedJson, '明文备份 JSON', { sensitive: true }),
                    },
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

  return { ImportDialog, ExportDialog };
}
