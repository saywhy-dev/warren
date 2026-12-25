/**
 * Whistle UI 规则命中、重放 Diff 与快捷调试表单组件（QuickMock / QuickFault / MapLocal）。
 * 无构建纯浏览器 ESM：严禁 JSX、TS 语法、CSS import 或裸 npm 包。
 */

export function createWhistleDebugComponents(deps, utils) {
  const { h, React, ui, rpc } = deps;
  const { useState } = React;
  const {
    Badge,
    Button,
    Checkbox,
    Field,
    FieldLabel,
    Input,
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
    Switch,
    Textarea,
    cardSurfaceClass,
    cn,
  } = ui;

  const { notifySuccess, notifyError, suggestPatternFromUrl, suggestHostFromUrl, statusToneClass, formatJsonSafe } =
    utils;

  function renderMatchedRulesList(matched) {
    if (matched.length === 0) {
      return h('p', { className: 'text-muted-foreground' }, '当前启用规则组未命中该 URL（将走直连或上游代理）。');
    }
    return h(
      'div',
      { className: 'flex min-w-0 flex-col gap-1.5' },
      ...matched.map((item) =>
        h(
          'div',
          {
            key: `${item.group}-${item.lineNumber}-${item.line}`,
            className:
              'flex min-w-0 flex-col gap-0.5 rounded-[var(--radius-sm)] border border-border bg-sheet-inset px-2.5 py-1.5',
          },
          h(
            'div',
            { className: 'flex items-center gap-1.5' },
            h(Badge, { variant: item.selected ? 'secondary' : 'outline' }, `${item.group}#L${item.lineNumber}`),
            !item.selected
              ? h('span', { className: 'text-[length:var(--font-size-micro)] text-[var(--warning-text)]' }, '未启用')
              : null,
          ),
          h(
            'code',
            { className: 'break-words [overflow-wrap:anywhere] font-mono text-[11px] text-foreground' },
            item.line,
          ),
        ),
      ),
    );
  }

  function RuleMatchResultView({ result }) {
    if (!result) return null;
    const matched = Array.isArray(result.matched) ? result.matched : [];
    const effective = result.effectiveRules || { hosts: [], urls: [], protocols: {} };
    const protocolEntries = Object.entries(effective.protocols || {});
    const hasEffective = Boolean(effective.hosts?.length || effective.urls?.length || protocolEntries.length);

    return h(
      'div',
      {
        className: cn(cardSurfaceClass, 'flex min-w-0 flex-col gap-2 overflow-hidden p-3 text-xs'),
        'data-slot': 'whistle-rule-test-result',
      },
      h(
        'div',
        { className: 'flex items-center justify-between gap-2' },
        h('span', { className: 'font-medium text-foreground' }, `命中 ${matched.length} 条规则`),
        h('span', { className: 'font-mono text-[11px] text-muted-foreground' }, result.method || 'GET'),
      ),
      renderMatchedRulesList(matched),
      hasEffective
        ? h(
            'div',
            {
              className:
                'flex min-w-0 flex-wrap gap-1.5 border-t border-border pt-1.5 text-[11px] text-muted-foreground',
            },
            ...(effective.hosts || []).map((hostTarget) =>
              h(
                Badge,
                {
                  key: `h-${hostTarget}`,
                  variant: 'outline',
                  className: 'max-w-full justify-start',
                  title: `Host → ${hostTarget}`,
                },
                h('span', { className: 'min-w-0 truncate' }, `Host → ${hostTarget}`),
              ),
            ),
            ...(effective.urls || []).map((urlTarget) =>
              h(
                Badge,
                {
                  key: `u-${urlTarget}`,
                  variant: 'outline',
                  className: 'max-w-full justify-start',
                  title: `URL → ${urlTarget}`,
                },
                h('span', { className: 'min-w-0 truncate' }, `URL → ${urlTarget}`),
              ),
            ),
            ...protocolEntries.map(([proto, val]) =>
              h(
                Badge,
                {
                  key: `p-${proto}`,
                  variant: 'outline',
                  className: 'max-w-full justify-start font-mono',
                  title: `${proto}://${val}`,
                },
                h('span', { className: 'min-w-0 truncate' }, `${proto}://${val}`),
              ),
            ),
          )
        : null,
    );
  }

  function renderHeadersDiff(headersDiff) {
    const addedHeaders = Object.entries(headersDiff?.added || {});
    const removedHeaders = Object.entries(headersDiff?.removed || {});
    const changedHeaders = Object.entries(headersDiff?.changed || {});
    if (!addedHeaders.length && !removedHeaders.length && !changedHeaders.length) return null;
    return h(
      'div',
      { className: 'flex flex-col gap-0.5 border-t border-border pt-1.5 font-mono text-[11px]' },
      h('span', { className: 'font-sans text-[11px] font-medium text-muted-foreground' }, '响应头差异：'),
      ...addedHeaders.map(([k, v]) =>
        h('div', { key: `ha-${k}`, className: 'text-[var(--success-text)]' }, `+ ${k}: ${v}`),
      ),
      ...removedHeaders.map(([k, v]) =>
        h('div', { key: `hr-${k}`, className: 'text-[var(--danger-text)]' }, `- ${k}: ${v}`),
      ),
      ...changedHeaders.map(([k, v]) =>
        h('div', { key: `hc-${k}`, className: 'text-[var(--warning-text)]' }, `~ ${k}: ${v.from} → ${v.to}`),
      ),
    );
  }

  function renderJsonDiff(jsonDiff, rep) {
    if (!jsonDiff) {
      if (rep.body === undefined) return null;
      return h(
        'pre',
        {
          className:
            'max-h-36 overflow-auto rounded-[var(--radius-sm)] border border-border bg-sheet-inset p-2.5 font-mono text-[11px] text-foreground',
        },
        formatJsonSafe(rep.json ?? rep.body),
      );
    }
    const unchanged = jsonDiff.added.length === 0 && jsonDiff.removed.length === 0 && jsonDiff.changed.length === 0;
    return h(
      'div',
      { className: 'flex flex-col gap-0.5 border-t border-border pt-1.5 font-mono text-[11px]' },
      h('span', { className: 'font-sans text-[11px] font-medium text-muted-foreground' }, 'JSON 字段差异：'),
      unchanged ? h('span', { className: 'font-sans text-muted-foreground' }, 'JSON 结构完全一致') : null,
      ...jsonDiff.added
        .slice(0, 12)
        .map((item) =>
          h(
            'div',
            { key: `ja-${item.path}`, className: 'break-all text-[var(--success-text)]' },
            `+ ${item.path}: ${JSON.stringify(item.value)}`,
          ),
        ),
      ...jsonDiff.removed
        .slice(0, 12)
        .map((item) =>
          h(
            'div',
            { key: `jr-${item.path}`, className: 'break-all text-[var(--danger-text)]' },
            `- ${item.path}: ${JSON.stringify(item.value)}`,
          ),
        ),
      ...jsonDiff.changed
        .slice(0, 12)
        .map((item) =>
          h(
            'div',
            { key: `jc-${item.path}`, className: 'break-all text-[var(--warning-text)]' },
            `~ ${item.path}: ${JSON.stringify(item.from)} → ${JSON.stringify(item.to)}`,
          ),
        ),
    );
  }

  function ReplayDiffView({ replayRes }) {
    if (!replayRes) return null;
    const orig = replayRes.original || {};
    const rep = replayRes.replayed || {};
    const diff = replayRes.diff;

    return h(
      'div',
      { className: cn(cardSurfaceClass, 'flex flex-col gap-2 p-3 text-xs'), 'data-slot': 'whistle-replay-diff' },
      h(
        'div',
        { className: 'flex flex-wrap items-center gap-2' },
        h('span', { className: 'font-medium text-foreground' }, '重放结果对比'),
        h(
          'span',
          { className: cn('font-mono tabular-nums', statusToneClass(orig.status)) },
          `原 ${orig.status ?? '—'}`,
        ),
        h('span', { className: 'text-muted-foreground' }, '→'),
        h(
          'span',
          { className: cn('font-mono font-medium tabular-nums', statusToneClass(rep.status)) },
          `新 ${rep.status ?? '—'}`,
        ),
        diff
          ? h(
              Badge,
              { variant: diff.changed ? 'warning' : 'success', className: 'ml-auto' },
              diff.changed ? '响应存在差异' : '响应一致',
            )
          : null,
      ),
      renderHeadersDiff(diff?.headersDiff),
      renderJsonDiff(diff?.jsonDiff, rep),
    );
  }

  function QuickMockForm({ storage, defaultUrl, compact = false, onDone }) {
    const [pattern, setPattern] = useState(() => suggestPatternFromUrl(defaultUrl));
    const [statusCode, setStatusCode] = useState('200');
    const [delayMs, setDelayMs] = useState('0');
    const [cors, setCors] = useState(true);
    const [bodyText, setBodyText] = useState('{\n  "ok": true,\n  "mocked": true\n}');
    const [submitting, setSubmitting] = useState(false);

    const submit = async () => {
      if (!storage || submitting) return;
      setSubmitting(true);
      try {
        let parsedBody = bodyText;
        const trimmed = bodyText.trim();
        if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
          try {
            parsedBody = JSON.parse(bodyText);
          } catch (err) {
            console.warn('[whistle] QuickMockForm body JSON parse fallback to text', err);
          }
        }
        const res = await rpc.call('quickMock', {
          storage,
          pattern: pattern.trim(),
          body: parsedBody,
          statusCode: Number(statusCode) || 200,
          delayMs: Number(delayMs) || 0,
          cors,
        });
        notifySuccess('已写入并启用 Mock', res.ruleLine);
        onDone?.(res);
      } catch (err) {
        notifyError('写入 Mock 失败', err);
      } finally {
        setSubmitting(false);
      }
    };

    return h(
      'div',
      { className: 'flex flex-1 flex-col gap-2 text-xs' },
      h(
        Field,
        null,
        h(FieldLabel, null, '匹配 Pattern'),
        h(Input, {
          value: pattern,
          onChange: (e) => setPattern(e.target.value),
          placeholder: 'https://api.example.com/v1/user',
          className: 'font-mono text-xs',
        }),
      ),
      h(
        'div',
        { className: 'grid grid-cols-2 gap-2' },
        h(
          Field,
          null,
          h(FieldLabel, null, '状态码'),
          h(Input, {
            value: statusCode,
            onChange: (e) => setStatusCode(e.target.value),
            className: 'font-mono text-xs',
          }),
        ),
        h(
          Field,
          null,
          h(FieldLabel, null, '延迟 (ms)'),
          h(Input, { value: delayMs, onChange: (e) => setDelayMs(e.target.value), className: 'font-mono text-xs' }),
        ),
      ),
      h(
        Field,
        null,
        h(FieldLabel, null, '响应内容（JSON 或文本）'),
        h(Textarea, {
          value: bodyText,
          onChange: (e) => setBodyText(e.target.value),
          className: cn('font-mono text-xs', compact ? 'min-h-20' : 'min-h-28'),
        }),
      ),
      h(
        'div',
        { className: 'mt-auto flex items-center justify-between gap-2 pt-2' },
        h(
          'label',
          { className: 'flex items-center gap-1.5 text-xs text-muted-foreground' },
          h(Switch, { checked: cors, onCheckedChange: setCors }),
          h('span', null, '允许跨域 (resCors://*)'),
        ),
        h(
          Button,
          { size: compact ? 'xs' : 'sm', disabled: submitting || !pattern.trim(), onClick: submit },
          submitting ? '应用中…' : '应用 Mock',
        ),
      ),
    );
  }

  function QuickFaultForm({ storage, defaultUrl, compact = false, onDone }) {
    const [pattern, setPattern] = useState(() => suggestPatternFromUrl(defaultUrl));
    const [delayMs, setDelayMs] = useState('1500');
    const [reqDelayMs, setReqDelayMs] = useState('');
    const [speedKbps, setSpeedKbps] = useState('');
    const [statusCode, setStatusCode] = useState('');
    const [disableCache, setDisableCache] = useState(true);
    const [disableEncoding, setDisableEncoding] = useState(false);
    const [submitting, setSubmitting] = useState(false);

    const submit = async () => {
      if (!storage || submitting) return;
      setSubmitting(true);
      try {
        const res = await rpc.call('injectFault', {
          storage,
          pattern: pattern.trim(),
          ...(delayMs.trim() ? { delayMs: Number(delayMs) } : {}),
          ...(reqDelayMs.trim() ? { reqDelayMs: Number(reqDelayMs) } : {}),
          ...(speedKbps.trim() ? { speedKbps: Number(speedKbps) } : {}),
          ...(statusCode.trim() ? { statusCode: Number(statusCode) } : {}),
          disableCache,
          disableEncoding,
        });
        notifySuccess('已注入故障规则', res.ruleLine);
        onDone?.(res);
      } catch (err) {
        notifyError('注入故障失败', err);
      } finally {
        setSubmitting(false);
      }
    };

    return h(
      'div',
      { className: 'flex flex-1 flex-col gap-2 text-xs' },
      h(
        Field,
        null,
        h(FieldLabel, null, '匹配 Pattern'),
        h(Input, {
          value: pattern,
          onChange: (e) => setPattern(e.target.value),
          placeholder: 'api.example.com/',
          className: 'font-mono text-xs',
        }),
      ),
      h(
        'div',
        { className: 'grid grid-cols-2 gap-2' },
        h(
          Field,
          null,
          h(FieldLabel, null, '响应延迟 (ms)'),
          h(Input, {
            value: delayMs,
            onChange: (e) => setDelayMs(e.target.value),
            placeholder: '1500',
            className: 'font-mono text-xs',
          }),
        ),
        h(
          Field,
          null,
          h(FieldLabel, null, '限速 (KB/s)'),
          h(Input, {
            value: speedKbps,
            onChange: (e) => setSpeedKbps(e.target.value),
            placeholder: '如 32',
            className: 'font-mono text-xs',
          }),
        ),
      ),
      !compact
        ? h(
            'div',
            { className: 'grid grid-cols-2 gap-2' },
            h(
              Field,
              null,
              h(FieldLabel, null, '请求延迟 (ms)'),
              h(Input, {
                value: reqDelayMs,
                onChange: (e) => setReqDelayMs(e.target.value),
                placeholder: '可选',
                className: 'font-mono text-xs',
              }),
            ),
            h(
              Field,
              null,
              h(FieldLabel, null, '强制状态码'),
              h(Input, {
                value: statusCode,
                onChange: (e) => setStatusCode(e.target.value),
                placeholder: '如 502',
                className: 'font-mono text-xs',
              }),
            ),
          )
        : h(
            Field,
            null,
            h(FieldLabel, null, '强制状态码（可选）'),
            h(Input, {
              value: statusCode,
              onChange: (e) => setStatusCode(e.target.value),
              placeholder: '如 500 / 502',
              className: 'font-mono text-xs',
            }),
          ),
      h(
        'div',
        { className: 'mt-auto flex flex-wrap items-center justify-between gap-2 pt-2' },
        h(
          'div',
          { className: 'flex flex-wrap items-center gap-3' },
          h(
            'label',
            { className: 'flex items-center gap-1.5 text-xs text-muted-foreground' },
            h(Checkbox, { checked: disableCache, onCheckedChange: (v) => setDisableCache(Boolean(v)) }),
            h('span', null, 'disable://cache'),
          ),
          h(
            'label',
            { className: 'flex items-center gap-1.5 text-xs text-muted-foreground' },
            h(Checkbox, { checked: disableEncoding, onCheckedChange: (v) => setDisableEncoding(Boolean(v)) }),
            h('span', null, 'disable://encoding'),
          ),
        ),
        h(
          Button,
          { size: compact ? 'xs' : 'sm', disabled: submitting || !pattern.trim(), onClick: submit },
          submitting ? '注入中…' : '注入故障',
        ),
      ),
    );
  }

  function MapLocalForm({ storage, defaultUrl, onDone }) {
    const [pattern, setPattern] = useState(() => suggestHostFromUrl(defaultUrl));
    const [mode, setMode] = useState('port');
    const [targetHost, setTargetHost] = useState('127.0.0.1');
    const [targetPort, setTargetPort] = useState('5173');
    const [targetUrl, setTargetUrl] = useState('');
    const [localDir, setLocalDir] = useState('');
    const [submitting, setSubmitting] = useState(false);

    const submit = async () => {
      if (!storage || submitting) return;
      setSubmitting(true);
      try {
        const payload = { storage, pattern: pattern.trim() };
        if (mode === 'port') {
          payload.targetHost = targetHost.trim() || '127.0.0.1';
          payload.targetPort = Number(targetPort);
        } else if (mode === 'url') {
          payload.targetUrl = targetUrl.trim();
        } else {
          payload.localDir = localDir.trim();
        }
        const res = await rpc.call('mapLocal', payload);
        notifySuccess('已启用本地映射', res.ruleLine);
        onDone?.(res);
      } catch (err) {
        notifyError('本地映射失败', err);
      } finally {
        setSubmitting(false);
      }
    };

    return h(
      'div',
      { className: 'flex flex-1 flex-col gap-2 text-xs' },
      h(
        Field,
        null,
        h(FieldLabel, null, '线上 Pattern'),
        h(Input, {
          value: pattern,
          onChange: (e) => setPattern(e.target.value),
          placeholder: 'app.example.com/static/',
          className: 'font-mono text-xs',
        }),
      ),
      h(
        Field,
        null,
        h(FieldLabel, null, '映射方式'),
        h(
          Select,
          { value: mode, onValueChange: setMode },
          h(
            SelectTrigger,
            null,
            h(SelectValue, null, (v) =>
              v === 'port' ? '本地端口 (127.0.0.1:port)' : v === 'url' ? '目标 URL' : '本地目录 (file://)',
            ),
          ),
          h(
            SelectContent,
            null,
            h(SelectItem, { value: 'port' }, '本地端口 (127.0.0.1:port)'),
            h(SelectItem, { value: 'url' }, '目标 URL'),
            h(SelectItem, { value: 'dir' }, '本地目录 (file://)'),
          ),
        ),
      ),
      mode === 'port'
        ? h(
            'div',
            { className: 'grid grid-cols-2 gap-2' },
            h(
              Field,
              null,
              h(FieldLabel, null, 'Host'),
              h(Input, {
                value: targetHost,
                onChange: (e) => setTargetHost(e.target.value),
                className: 'font-mono text-xs',
              }),
            ),
            h(
              Field,
              null,
              h(FieldLabel, null, '端口'),
              h(Input, {
                value: targetPort,
                onChange: (e) => setTargetPort(e.target.value),
                className: 'font-mono text-xs',
              }),
            ),
          )
        : mode === 'url'
          ? h(
              Field,
              null,
              h(FieldLabel, null, '目标 URL'),
              h(Input, {
                value: targetUrl,
                onChange: (e) => setTargetUrl(e.target.value),
                placeholder: 'http://127.0.0.1:5173/assets/',
                className: 'font-mono text-xs',
              }),
            )
          : h(
              Field,
              null,
              h(FieldLabel, null, '本地绝对目录路径'),
              h(Input, {
                value: localDir,
                onChange: (e) => setLocalDir(e.target.value),
                placeholder: '/Users/.../dist/',
                className: 'font-mono text-xs',
              }),
            ),
      h(
        'div',
        { className: 'mt-auto flex justify-end pt-2' },
        h(
          Button,
          { size: 'sm', disabled: submitting || !pattern.trim(), onClick: submit },
          submitting ? '映射中…' : '应用映射',
        ),
      ),
    );
  }

  return {
    RuleMatchResultView,
    ReplayDiffView,
    QuickMockForm,
    QuickFaultForm,
    MapLocalForm,
  };
}
