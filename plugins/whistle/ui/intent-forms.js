/**
 * Whistle Tier 2 可视化调试意图组件与 Capture → Mock 操作栏（W-07 / W-08）。
 * 无构建纯浏览器 ESM：严禁 JSX、TS 语法、CSS import 或裸 npm 包。
 */

const CHAOS_PRESETS = [
  { id: '3g', label: '3G 弱网', desc: '300ms / 96 KB/s', delayMs: '300', speedKbps: '96', abort: false },
  { id: 'slow-4g', label: 'Slow 4G', desc: '150ms / 256 KB/s', delayMs: '150', speedKbps: '256', abort: false },
  { id: 'offline', label: '断网 Offline', desc: 'enable://abort', delayMs: '', speedKbps: '', abort: true },
];

function parseOptionalJsonObject(text, label) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return { ok: true, value: undefined };
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    return { ok: false, error: `${label} JSON 格式错误：${err instanceof Error ? err.message : String(err)}` };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: `${label} 必须是 JSON 对象（例如 {"x-debug":"1"}）` };
  }
  return { ok: true, value: parsed };
}

function extractMockPattern(rawUrl) {
  const text = String(rawUrl || '').trim();
  if (!text || !URL.canParse(text)) return text;
  const parsed = new URL(text);
  return `${parsed.origin}${parsed.pathname}`;
}

function formatMultiEnvSummary(instance) {
  const list = Array.isArray(instance?.environments) ? instance.environments : [];
  if (list.length >= 2) {
    const first = list[0]?.name || list[0]?.id || '环境';
    return {
      label: `${first} 等 ${list.length} 个环境`,
      title: list
        .map((env) => env?.name || env?.id)
        .filter(Boolean)
        .join('、'),
      count: list.length,
    };
  }
  if (list.length === 1) {
    const only = list[0]?.name || list[0]?.id || '';
    return { label: only, title: only, count: 1 };
  }
  if (instance?.environmentName) {
    return { label: String(instance.environmentName), title: String(instance.environmentName), count: 1 };
  }
  return null;
}

export function createIntentForms(ctx) {
  const {
    h,
    React,
    rpc,
    Badge,
    Button,
    Checkbox,
    Field,
    FieldLabel,
    Icon,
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
    copyText,
    formatJsonSafe,
    notifyError,
    notifySuccess,
    suggestPatternFromUrl,
  } = ctx;
  const { useState } = React;

  function MultiEnvBadge({ instance, className = '' }) {
    const summary = formatMultiEnvSummary(instance);
    if (!summary) return null;
    return h(
      Badge,
      {
        variant: summary.count >= 2 ? 'info' : 'outline',
        title: summary.title,
        'data-slot': 'whistle-multi-env-badge',
        className: cn('max-w-[180px] truncate text-[length:var(--font-size-micro)]', className),
      },
      summary.label,
    );
  }

  function EnsureBoundButton({
    environmentId,
    busy = false,
    run = undefined,
    compact = false,
    variant = 'default',
    triggerLabel = '一键建实例并绑定',
    onBound,
  }) {
    const [pending, setPending] = useState(false);

    const handleClick = async () => {
      if (!environmentId || pending || busy) return;
      setPending(true);
      try {
        const work = () => rpc.call('ensureBound', { environmentId });
        const res = typeof run === 'function' ? await run(work, '自动建实例并绑定失败') : await work();
        if (res) {
          notifySuccess(
            res.created ? `已创建并绑定 ${res.storage}` : `已绑定 ${res.storage}`,
            res.port ? `127.0.0.1:${res.port}` : undefined,
          );
          onBound?.(res);
        }
      } catch (err) {
        notifyError('自动建实例并绑定失败', err);
      } finally {
        setPending(false);
      }
    };

    return h(
      Button,
      {
        size: compact ? 'xs' : 'sm',
        variant,
        disabled: busy || pending || !environmentId,
        'data-slot': 'whistle-ensure-bound-btn',
        onClick: () => void handleClick(),
      },
      h(Icon, { name: 'Zap', className: 'size-3' }),
      pending ? '绑定中…' : triggerLabel,
    );
  }

  function PatchTrafficForm({ storage, defaultUrl, compact = false, onDone }) {
    const [pattern, setPattern] = useState(() => suggestPatternFromUrl(defaultUrl));
    const [reqHeadersText, setReqHeadersText] = useState('');
    const [resHeadersText, setResHeadersText] = useState('');
    const [reqMergeText, setReqMergeText] = useState('');
    const [resMergeText, setResMergeText] = useState('');
    const [urlParamsText, setUrlParamsText] = useState('');
    const [corsMode, setCorsMode] = useState('none');
    const [method, setMethod] = useState('');
    const [formError, setFormError] = useState('');
    const [submitting, setSubmitting] = useState(false);

    const submit = async () => {
      if (!storage || submitting) return;
      const reqHeaders = parseOptionalJsonObject(reqHeadersText, 'reqHeaders');
      if (!reqHeaders.ok) return setFormError(reqHeaders.error);
      const resHeaders = parseOptionalJsonObject(resHeadersText, 'resHeaders');
      if (!resHeaders.ok) return setFormError(resHeaders.error);
      const reqMerge = parseOptionalJsonObject(reqMergeText, 'reqMerge');
      if (!reqMerge.ok) return setFormError(reqMerge.error);
      const resMerge = parseOptionalJsonObject(resMergeText, 'resMerge');
      if (!resMerge.ok) return setFormError(resMerge.error);
      const urlParams = parseOptionalJsonObject(urlParamsText, 'urlParams');
      if (!urlParams.ok) return setFormError(urlParams.error);

      setFormError('');
      setSubmitting(true);
      try {
        const payload = {
          storage,
          pattern: pattern.trim(),
          ...(reqHeaders.value ? { reqHeaders: reqHeaders.value } : {}),
          ...(resHeaders.value ? { resHeaders: resHeaders.value } : {}),
          ...(reqMerge.value ? { reqMerge: reqMerge.value } : {}),
          ...(resMerge.value ? { resMerge: resMerge.value } : {}),
          ...(urlParams.value ? { urlParams: urlParams.value } : {}),
          ...(corsMode === 'enable' || corsMode === '*' ? { resCors: corsMode } : {}),
          ...(method.trim() ? { method: method.trim().toUpperCase() } : {}),
        };
        const res = await rpc.call('patchTraffic', payload);
        notifySuccess('已写入并启用 Patch', res.ruleLine);
        onDone?.(res);
      } catch (err) {
        notifyError('写入 Patch 失败', err);
      } finally {
        setSubmitting(false);
      }
    };

    return h(
      'div',
      { className: 'flex flex-1 flex-col gap-2 text-xs', 'data-slot': 'whistle-patch-form' },
      h(
        Field,
        null,
        h(FieldLabel, null, '匹配 Pattern'),
        h(Input, {
          value: pattern,
          onChange: (e) => setPattern(e.target.value),
          placeholder: 'https://api.example.com/v1/',
          className: 'font-mono text-xs',
        }),
      ),
      h(
        'div',
        { className: 'grid grid-cols-2 gap-2' },
        h(
          Field,
          null,
          h(FieldLabel, null, 'reqHeaders (JSON)'),
          h(Textarea, {
            value: reqHeadersText,
            onChange: (e) => setReqHeadersText(e.target.value),
            placeholder: '{"x-debug":"1"}',
            className: cn('font-mono text-xs', compact ? 'min-h-14' : 'min-h-20'),
          }),
        ),
        h(
          Field,
          null,
          h(FieldLabel, null, 'resHeaders (JSON)'),
          h(Textarea, {
            value: resHeadersText,
            onChange: (e) => setResHeadersText(e.target.value),
            placeholder: '{"x-patched":"1"}',
            className: cn('font-mono text-xs', compact ? 'min-h-14' : 'min-h-20'),
          }),
        ),
      ),
      h(
        'div',
        { className: 'grid grid-cols-2 gap-2' },
        h(
          Field,
          null,
          h(FieldLabel, null, 'reqMerge (JSON)'),
          h(Textarea, {
            value: reqMergeText,
            onChange: (e) => setReqMergeText(e.target.value),
            placeholder: '{"dryRun":true}',
            className: cn('font-mono text-xs', compact ? 'min-h-14' : 'min-h-20'),
          }),
        ),
        h(
          Field,
          null,
          h(FieldLabel, null, 'resMerge (JSON)'),
          h(Textarea, {
            value: resMergeText,
            onChange: (e) => setResMergeText(e.target.value),
            placeholder: '{"featureFlag":true}',
            className: cn('font-mono text-xs', compact ? 'min-h-14' : 'min-h-20'),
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
              h(FieldLabel, null, 'urlParams (JSON)'),
              h(Input, {
                value: urlParamsText,
                onChange: (e) => setUrlParamsText(e.target.value),
                placeholder: '{"debug":"1"}',
                className: 'font-mono text-xs',
              }),
            ),
            h(
              Field,
              null,
              h(FieldLabel, null, 'HTTP Method（可选）'),
              h(Input, {
                value: method,
                onChange: (e) => setMethod(e.target.value),
                placeholder: 'POST',
                className: 'font-mono text-xs',
              }),
            ),
          )
        : null,
      formError
        ? h(
            'p',
            { role: 'alert', 'data-slot': 'whistle-patch-error', className: 'text-[11px] text-danger-text' },
            formError,
          )
        : null,
      h(
        'div',
        { className: 'mt-auto flex flex-wrap items-center justify-between gap-2 pt-2' },
        h(
          'div',
          { className: 'flex items-center gap-1.5' },
          h('span', { className: 'text-[11px] text-muted-foreground' }, 'CORS'),
          h(
            Select,
            { value: corsMode, onValueChange: setCorsMode },
            h(
              SelectTrigger,
              { className: 'w-28' },
              h(SelectValue, null, (v) => (v === 'enable' ? 'enable' : v === '*' ? '*' : '不改写')),
            ),
            h(
              SelectContent,
              null,
              h(SelectItem, { value: 'none' }, '不改写'),
              h(SelectItem, { value: 'enable' }, 'resCors://enable'),
              h(SelectItem, { value: '*' }, 'resCors://*'),
            ),
          ),
        ),
        h(
          Button,
          { size: compact ? 'xs' : 'sm', disabled: submitting || !pattern.trim(), onClick: () => void submit() },
          submitting ? '应用中…' : '应用 Patch',
        ),
      ),
    );
  }

  function ChaosFaultForm({ storage, defaultUrl, compact = false, onDone }) {
    const [pattern, setPattern] = useState(() => suggestPatternFromUrl(defaultUrl));
    const [profile, setProfile] = useState('');
    const [delayMs, setDelayMs] = useState('300');
    const [speedKbps, setSpeedKbps] = useState('96');
    const [statusCode, setStatusCode] = useState('');
    const [abortEnabled, setAbortEnabled] = useState(false);
    const [abortPhase, setAbortPhase] = useState('');
    const [disableCache, setDisableCache] = useState(true);
    const [disableEncoding, setDisableEncoding] = useState(false);
    const [submitting, setSubmitting] = useState(false);

    const parseStrictNonNegInt = (raw, label) => {
      const trimmed = String(raw ?? '').trim();
      if (!/^\d+$/.test(trimmed)) throw new Error(`${label}必须是非负整数`);
      const num = Number(trimmed);
      if (!Number.isSafeInteger(num) || num < 0) throw new Error(`${label}必须是非负整数`);
      return num;
    };
    const parseStrictPositiveNum = (raw, label) => {
      const trimmed = String(raw ?? '').trim();
      if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(trimmed)) throw new Error(`${label}必须是正数`);
      const num = Number(trimmed);
      if (!Number.isFinite(num) || num <= 0) throw new Error(`${label}必须是正数`);
      return num;
    };
    const parseStrictStatusCode = (raw, label) => {
      const code = parseStrictNonNegInt(raw, label);
      if (code < 100 || code > 599) throw new Error(`${label}必须是 100..599 的整数`);
      return code;
    };

    const submitWith = async (overrides = null) => {
      if (!storage || submitting) return;
      setSubmitting(true);
      try {
        const useProfile = overrides?.profile ?? profile;
        let payload;
        if (overrides) {
          payload = {
            storage,
            pattern: pattern.trim(),
            profile: useProfile,
            disableCache,
            disableEncoding,
          };
        } else {
          const parsedDelay = delayMs.trim() ? parseStrictNonNegInt(delayMs, '延迟 (ms)') : undefined;
          const parsedSpeed = speedKbps.trim() ? parseStrictPositiveNum(speedKbps, '限速 (KB/s)') : undefined;
          const parsedStatus = statusCode.trim() ? parseStrictStatusCode(statusCode, '状态码') : undefined;
          payload = {
            storage,
            pattern: pattern.trim(),
            ...(useProfile ? { profile: useProfile } : {}),
            ...(parsedDelay !== undefined ? { delayMs: parsedDelay } : {}),
            ...(parsedSpeed !== undefined ? { speedKbps: parsedSpeed } : {}),
            ...(parsedStatus !== undefined ? { statusCode: parsedStatus } : {}),
            ...(abortEnabled ? { abort: true, ...(abortPhase ? { abortPhase } : {}) } : {}),
            disableCache,
            disableEncoding,
          };
        }
        const res = await rpc.call('injectFault', payload);
        notifySuccess('已注入故障/弱网规则', res.ruleLine);
        onDone?.(res);
      } catch (err) {
        notifyError('注入故障失败', err);
      } finally {
        setSubmitting(false);
      }
    };

    const applyPreset = (preset) => {
      setProfile(preset.id);
      setDelayMs(preset.delayMs);
      setSpeedKbps(preset.speedKbps);
      setAbortEnabled(preset.abort);
      setAbortPhase('');
      if (pattern.trim()) {
        void submitWith({ profile: preset.id });
      }
    };

    return h(
      'div',
      { className: 'flex flex-1 flex-col gap-2 text-xs', 'data-slot': 'whistle-chaos-form' },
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
        { className: 'flex flex-wrap items-center gap-1.5' },
        h('span', { className: 'text-[11px] text-muted-foreground' }, '弱网预设：'),
        ...CHAOS_PRESETS.map((preset) =>
          h(
            Button,
            {
              key: preset.id,
              size: 'xs',
              variant: profile === preset.id ? 'default' : 'outline',
              disabled: submitting || !pattern.trim(),
              title: preset.desc,
              onClick: () => applyPreset(preset),
            },
            preset.label,
          ),
        ),
      ),
      h(
        'div',
        { className: 'grid grid-cols-3 gap-2' },
        h(
          Field,
          null,
          h(FieldLabel, null, '延迟 (ms)'),
          h(Input, {
            value: delayMs,
            onChange: (e) => {
              setProfile('');
              setDelayMs(e.target.value);
            },
            placeholder: '300',
            className: 'font-mono text-xs',
          }),
        ),
        h(
          Field,
          null,
          h(FieldLabel, null, '限速 (KB/s)'),
          h(Input, {
            value: speedKbps,
            onChange: (e) => {
              setProfile('');
              setSpeedKbps(e.target.value);
            },
            placeholder: '96',
            className: 'font-mono text-xs',
          }),
        ),
        h(
          Field,
          null,
          h(FieldLabel, null, '状态码'),
          h(Input, {
            value: statusCode,
            onChange: (e) => setStatusCode(e.target.value),
            placeholder: '502',
            className: 'font-mono text-xs',
          }),
        ),
      ),
      h(
        'div',
        { className: 'flex flex-wrap items-center justify-between gap-2 pt-1' },
        h(
          'div',
          { className: 'flex flex-wrap items-center gap-3' },
          h(
            'label',
            { className: 'flex items-center gap-1.5 text-xs text-muted-foreground' },
            h(Switch, {
              checked: abortEnabled,
              onCheckedChange: (checked) => {
                setProfile('');
                setAbortEnabled(Boolean(checked));
              },
            }),
            h('span', null, 'enable://abort'),
          ),
          abortEnabled
            ? h(
                Select,
                { value: abortPhase || 'all', onValueChange: (v) => setAbortPhase(v === 'all' ? '' : v) },
                h(
                  SelectTrigger,
                  { className: 'w-24' },
                  h(SelectValue, null, (v) => (v === 'req' ? 'req 阶段' : v === 'res' ? 'res 阶段' : '全连接')),
                ),
                h(
                  SelectContent,
                  null,
                  h(SelectItem, { value: 'all' }, '全连接'),
                  h(SelectItem, { value: 'req' }, 'req 阶段'),
                  h(SelectItem, { value: 'res' }, 'res 阶段'),
                ),
              )
            : null,
          h(
            'label',
            { className: 'flex items-center gap-1.5 text-xs text-muted-foreground' },
            h(Checkbox, { checked: disableCache, onCheckedChange: (v) => setDisableCache(Boolean(v)) }),
            h('span', null, '禁缓存'),
          ),
          !compact
            ? h(
                'label',
                { className: 'flex items-center gap-1.5 text-xs text-muted-foreground' },
                h(Checkbox, { checked: disableEncoding, onCheckedChange: (v) => setDisableEncoding(Boolean(v)) }),
                h('span', null, '禁压缩'),
              )
            : null,
        ),
        h(
          Button,
          {
            size: compact ? 'xs' : 'sm',
            disabled: submitting || !pattern.trim(),
            onClick: () => void submitWith(null),
          },
          submitting ? '注入中…' : '注入故障',
        ),
      ),
    );
  }

  function ClearIntentsButton({
    storage,
    activeIntents = [],
    busy = false,
    run,
    removeValues = true,
    compact = true,
    onCleared,
  }) {
    if (!storage || activeIntents.length === 0) return null;
    const names = activeIntents.map((g) => g.name).join('、');
    const handleClear = async () => {
      const work = () =>
        rpc.call('clearIntents', {
          storage,
          groups: ['mock', 'fault', 'local', 'patch'],
          removeValues,
        });
      const res =
        typeof run === 'function' ? await run(work, '清空临时调试规则失败', '已清空临时调试规则', names) : await work();
      if (res) onCleared?.(res);
    };
    return h(
      Button,
      {
        size: compact ? 'xs' : 'sm',
        variant: 'destructive',
        disabled: busy,
        title: `将清空受控组：${names}`,
        'data-slot': 'whistle-clear-intents-btn',
        onClick: () => void handleClear(),
      },
      h(Icon, { name: 'Trash', className: 'size-3' }),
      `一键清空 (${activeIntents.length})`,
    );
  }

  function CaptureActionsBar({ storage, entry, onMockApplied }) {
    const [mockOpen, setMockOpen] = useState(false);
    const [mockPattern, setMockPattern] = useState('');
    const [mockStatus, setMockStatus] = useState('200');
    const [mockBody, setMockBody] = useState('');
    const [applying, setApplying] = useState(false);

    if (!storage || !entry) return null;

    const copySnippet = async (target, label) => {
      try {
        const res = await rpc.call('toSnippet', { storage, reqId: entry.entryId, target });
        if (res?.snippet) await copyText(res.snippet, label);
      } catch (err) {
        notifyError(`生成 ${label} 失败`, err);
      }
    };

    const openMockEditor = () => {
      if (mockOpen) {
        setMockOpen(false);
        return;
      }
      setMockPattern(extractMockPattern(entry.url));
      setMockStatus(String(entry.status ?? 200));
      setMockBody(formatJsonSafe(entry.responseBody) || '{\n  "ok": true\n}');
      setMockOpen(true);
    };

    const applyCapturedMock = async () => {
      if (!mockPattern.trim() || applying) return;
      setApplying(true);
      try {
        let bodyPayload = mockBody;
        const trimmed = mockBody.trim();
        if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
          try {
            bodyPayload = JSON.parse(mockBody);
          } catch (err) {
            console.warn('[whistle] CaptureActionsBar body JSON parse fallback to text', err);
          }
        }
        const statusText = mockStatus.trim();
        if (!/^\d+$/.test(statusText)) {
          throw new Error('状态码必须是 100..599 的整数');
        }
        const parsedMockStatus = Number(statusText);
        if (!Number.isInteger(parsedMockStatus) || parsedMockStatus < 100 || parsedMockStatus > 599) {
          throw new Error('状态码必须是 100..599 的整数');
        }
        const res = await rpc.call('quickMock', {
          storage,
          pattern: mockPattern.trim(),
          statusCode: parsedMockStatus,
          body: bodyPayload,
          cors: true,
        });
        notifySuccess('已固化为 Mock', res.ruleLine);
        setMockOpen(false);
        onMockApplied?.(res);
      } catch (err) {
        notifyError('固化为 Mock 失败', err);
      } finally {
        setApplying(false);
      }
    };

    return h(
      'div',
      { className: 'flex flex-col gap-2 border-t border-border pt-2', 'data-slot': 'whistle-capture-actions' },
      h(
        'div',
        { className: 'flex flex-wrap items-center gap-1.5' },
        h(
          Button,
          { size: 'xs', variant: mockOpen ? 'default' : 'outline', onClick: openMockEditor },
          h(Icon, { name: 'Zap', className: 'size-3' }),
          '固化为 Mock',
        ),
        h(
          Button,
          { size: 'xs', variant: 'outline', onClick: () => void copySnippet('fetch', 'Fetch 代码') },
          '复制 Fetch',
        ),
        h(
          Button,
          {
            size: 'xs',
            variant: 'outline',
            onClick: () => void copySnippet('playwright-route', 'Playwright Route'),
          },
          '复制 Playwright Route',
        ),
        h(
          Button,
          {
            size: 'xs',
            variant: 'outline',
            onClick: () => void copySnippet('playwright-expect', 'Playwright Expect'),
          },
          '复制 Playwright Expect',
        ),
      ),
      mockOpen
        ? h(
            'div',
            {
              className: cn(cardSurfaceClass, 'flex flex-col gap-2 bg-sheet-inset p-2.5 text-xs'),
              'data-slot': 'whistle-capture-mock-editor',
            },
            h(
              'div',
              { className: 'grid grid-cols-[minmax(0,1fr)_88px] gap-2' },
              h(
                Field,
                null,
                h(FieldLabel, null, 'Mock Pattern'),
                h(Input, {
                  value: mockPattern,
                  onChange: (e) => setMockPattern(e.target.value),
                  className: 'font-mono text-xs',
                }),
              ),
              h(
                Field,
                null,
                h(FieldLabel, null, '状态码'),
                h(Input, {
                  value: mockStatus,
                  onChange: (e) => setMockStatus(e.target.value),
                  className: 'font-mono text-xs',
                }),
              ),
            ),
            h(
              Field,
              null,
              h(FieldLabel, null, '响应体（已脱敏，可编辑后应用）'),
              h(Textarea, {
                value: mockBody,
                onChange: (e) => setMockBody(e.target.value),
                className: 'min-h-24 font-mono text-xs',
              }),
            ),
            h(
              'div',
              { className: 'flex justify-end gap-1.5' },
              h(Button, { size: 'xs', variant: 'ghost', onClick: () => setMockOpen(false) }, '取消'),
              h(
                Button,
                { size: 'xs', disabled: applying || !mockPattern.trim(), onClick: () => void applyCapturedMock() },
                applying ? '应用中…' : '应用 Mock',
              ),
            ),
          )
        : null,
    );
  }

  return {
    MultiEnvBadge,
    EnsureBoundButton,
    PatchTrafficForm,
    ChaosFaultForm,
    ClearIntentsButton,
    CaptureActionsBar,
  };
}
