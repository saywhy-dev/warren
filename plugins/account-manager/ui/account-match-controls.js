/**
 * 匹配策略（matchMode）与等价域名组（equivalentDomains）UI 控件模块。
 * 无构建纯浏览器 ESM：严禁 JSX、TS 语法、CSS import 或裸 npm 包。
 */
export function createAccountMatchControls(ctx) {
  const {
    h,
    React,
    rpc,
    shell,
    Badge,
    Button,
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
    Field,
    FieldDescription,
    FieldLabel,
    Icon,
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
    Textarea,
    MATCH_MODE_OPTIONS,
    MATCH_MODE_LABELS,
    cn,
  } = ctx;
  const { useEffect, useState } = React;

  function MatchModeBadge({ matchMode }) {
    const mode = String(matchMode || 'auto');
    if (mode === 'auto') return null;
    const label = MATCH_MODE_LABELS?.[mode] || mode;
    const cls =
      mode === 'never'
        ? 'border-warning/30 bg-warning-soft text-warning-text'
        : 'border-accent-strong/30 bg-accent-soft text-accent-text';
    return h(
      Badge,
      {
        variant: 'outline',
        'data-slot': 'account-match-mode-badge',
        'data-match-mode': mode,
        className: cn('h-5 px-2 text-[length:var(--font-size-micro)]', cls),
      },
      `匹配：${label}`,
    );
  }

  function MatchModeField({ value, onChange }) {
    const current = String(value || 'auto');
    const currentLabel = MATCH_MODE_LABELS?.[current] || current;
    return h(
      Field,
      null,
      h(FieldLabel, { htmlFor: 'acc-match-mode' }, 'URL 匹配策略（matchMode）'),
      h(
        Select,
        { value: current, onValueChange: (next) => onChange(String(next || 'auto')) },
        h(
          SelectTrigger,
          { id: 'acc-match-mode', size: 'sm', className: 'text-xs' },
          h(SelectValue, null, currentLabel),
        ),
        h(
          SelectContent,
          null,
          ...(MATCH_MODE_OPTIONS || []).map((opt) => h(SelectItem, { key: opt.value, value: opt.value }, opt.label)),
        ),
      ),
      h(
        FieldDescription,
        null,
        'auto：本地/IP 按 host:port 隔离，公网域按主域及等价域名组匹配；never：仅允许手动指定 ID 填充。',
      ),
    );
  }

  function EquivalentDomainsDialog({ open, onOpenChange }) {
    const [textValue, setTextValue] = useState('');
    const [loading, setLoading] = useState(false);
    const [busy, setBusy] = useState(false);
    const [errorMsg, setErrorMsg] = useState('');

    useEffect(() => {
      if (!open) return undefined;
      let cancelled = false;
      setLoading(true);
      setErrorMsg('');
      rpc
        .call('getMatchSettings', {})
        .then((res) => {
          if (cancelled) return;
          const groups = Array.isArray(res?.equivalentDomains) ? res.equivalentDomains : [];
          setTextValue(groups.map((g) => g.join(', ')).join('\n'));
        })
        .catch((err) => {
          if (!cancelled) setErrorMsg(String((err && err.message) || err));
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
      return () => {
        cancelled = true;
      };
    }, [open]);

    const save = async () => {
      const groups = textValue
        .split(/\r?\n/)
        .map((line) =>
          line
            .split(/[,，\s]+/)
            .map((item) => item.trim())
            .filter(Boolean),
        )
        .filter((group) => group.length > 0);
      setBusy(true);
      setErrorMsg('');
      try {
        await rpc.call('setEquivalentDomains', { groups });
        shell.notify('success', '已保存等价域名组', `共 ${groups.length} 组`);
        onOpenChange(false);
      } catch (err) {
        setErrorMsg(String((err && err.message) || err));
      } finally {
        setBusy(false);
      }
    };

    return h(
      Dialog,
      { open, onOpenChange },
      h(
        DialogContent,
        { className: 'sm:max-w-[520px]' },
        h(
          'div',
          { className: 'flex flex-col gap-3' },
          h(
            DialogHeader,
            null,
            h(DialogTitle, null, '等价域名组（equivalentDomains）'),
            h(
              DialogDescription,
              null,
              '每行一组，逗号分隔至少 2 个合法域名（禁止通配符 * 与裸公共后缀）。同组域名在 auto / baseDomain 模式下可互通匹配与填充。',
            ),
          ),
          h(Textarea, {
            value: textValue,
            disabled: loading || busy,
            className: 'min-h-32 font-mono text-xs',
            placeholder: 'example.com, example.org\nsso.corp.test, login.corp.net',
            onChange: (event) => setTextValue(event.target.value),
          }),
          errorMsg ? h('p', { role: 'alert', className: 'text-[11px] text-danger-text' }, errorMsg) : null,
          h(
            DialogFooter,
            null,
            h(Button, { type: 'button', variant: 'ghost', onClick: () => onOpenChange(false) }, '取消'),
            h(
              Button,
              { type: 'button', disabled: loading || busy, onClick: () => void save() },
              h(Icon, { name: 'Save', className: 'size-3.5' }),
              busy ? '保存中…' : '保存配置',
            ),
          ),
        ),
      ),
    );
  }

  return { MatchModeBadge, MatchModeField, EquivalentDomainsDialog };
}
