/**
 * 账号管理 UI 共享常量、纯格式化 helper、站点首字色块、TOTP Hook、常驻明文警示条、密码生成器与填充调度 Hook。
 * 无构建纯浏览器 ESM：严禁 JSX、TS 语法、CSS import 或裸 npm 包。
 */
import {
  cancelSensitiveClipboardClear,
  classifyCrossOriginError,
  createCopyTextHelper,
  domainRestrictionMeta,
  isCrossOriginError,
  isPlainHttpOrigin,
  originOf,
  scheduleSensitiveClipboardClear,
} from './origin-clipboard.js';

export function createAccountUiContext(app) {
  const { h, React, ui, rpc, host, shell, useSignal } = app;
  const { useCallback, useEffect, useRef, useState } = React;
  const {
    Alert,
    AlertDescription,
    AlertTitle,
    AlertDialog,
    AlertDialogAction,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle,
    Badge,
    Button,
    Checkbox,
    Collapsible,
    CollapsibleContent,
    CollapsibleTrigger,
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
    Empty,
    EmptyContent,
    EmptyDescription,
    EmptyHeader,
    EmptyMedia,
    EmptyTitle,
    Field,
    FieldDescription,
    FieldLabel,
    Icon,
    IconButton,
    PluginBrandGlyph,
    Input,
    ListRow,
    ListRowLabel,
    ListRowLabelText,
    ListRowMain,
    ListRowMeta,
    ResizableHandle,
    ResizablePanel,
    ResizablePanelGroup,
    ScrollArea,
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
    Separator,
    Spinner,
    Switch,
    Textarea,
    cardSurfaceClass,
    cn,
  } = ui;

  // ---------------------------------------------------------------------------
  // 常量与通用工具
  // ---------------------------------------------------------------------------

  const REASON_LABELS = {
    'exact-origin': '精确站点',
    'exact-host-port': '同主机端口',
    'exact-host': '同域名',
    'extra-url-origin': '附加网址精确',
    'extra-url-host': '附加网址同域',
    'same-domain': '同主域',
    'allowed-host': '白名单域',
    'alias-host': '别名域名',
    'alias-match': '别名命中',
    'equivalent-domain': '等价域名',
    'match-exact': '完全一致',
    'match-starts-with': '前缀匹配',
    'match-host': '精确主机',
    'match-mode-never': '从不自动匹配',
    'protocol-downgrade': 'HTTP 降级风险',
    'preferred-env': '绑定环境',
    pinned: '置顶',
    frequent: '常用',
    recent: '最近使用',
    'query-match': '关键词',
  };

  const STEP_META = {
    single: { label: '账号 + 密码', cls: 'border-success/25 bg-success-soft text-success-text' },
    'username-only': { label: '仅账号（两步登录）', cls: 'border-accent-strong/30 bg-accent-soft text-accent-text' },
    'password-only': { label: '仅密码', cls: 'border-accent-strong/30 bg-accent-soft text-accent-text' },
    'totp-only': { label: '仅验证码 / TOTP', cls: 'border-warning/30 bg-warning-soft text-warning-text' },
    none: { label: '未发现登录框', cls: 'border-border bg-muted text-subtle-foreground' },
  };

  const SORT_OPTIONS = [
    { value: 'updated', label: '最近更新' },
    { value: 'recent', label: '最近使用' },
    { value: 'frequent', label: '常用优先' },
    { value: 'name', label: '名称排序' },
  ];

  const MATCH_MODE_OPTIONS = [
    { value: 'auto', label: '自动（推荐）' },
    { value: 'baseDomain', label: '主域名及子域' },
    { value: 'host', label: '精确主机名' },
    { value: 'startsWith', label: 'URL 前缀（同源）' },
    { value: 'exact', label: '完全一致' },
    { value: 'never', label: '从不自动匹配' },
  ];

  const MATCH_MODE_LABELS = Object.fromEntries(MATCH_MODE_OPTIONS.map((o) => [o.value, o.label]));

  const IMPORT_FORMAT_OPTIONS = [
    { value: 'auto', label: '自动识别（JSON / CSV）' },
    { value: 'json', label: 'Warren JSON' },
    { value: 'bitwarden-json', label: 'Bitwarden JSON' },
    { value: 'bitwarden-csv', label: 'Bitwarden CSV' },
    { value: '1password-csv', label: '1Password CSV' },
    { value: 'keepassxc-csv', label: 'KeePassXC CSV' },
    { value: 'csv', label: '通用 CSV' },
    { value: 'chrome-csv', label: 'Chrome 导出 CSV' },
  ];

  const IMPORT_STRATEGY_OPTIONS = [
    { value: 'skip', label: '跳过重复项' },
    { value: 'overwrite', label: '覆盖已有账号' },
    { value: 'duplicate', label: '保留副本' },
  ];

  const FIELD_LABELS = {
    username: '账号输入框',
    password: '密码输入框',
    totp: 'TOTP / 验证码框',
    submit: '登录 / 提交按钮',
  };

  // 对齐 theme-tokens.css 中定义的 --glyph-hue-1..8 身份色相
  const SITE_HUES = [210, 160, 35, 280, 10, 320, 190, 55];

  function hostOf(rawUrl) {
    if (!rawUrl) return '';
    try {
      return new URL(rawUrl).hostname.toLowerCase();
    } catch {
      return String(rawUrl).toLowerCase();
    }
  }

  function hostWithPortOf(rawUrl) {
    if (!rawUrl) return '';
    try {
      return new URL(rawUrl).host.toLowerCase();
    } catch {
      return hostOf(rawUrl);
    }
  }

  function siteDomainOf(account) {
    if (!account) return '未指定站点';
    const primary = hostOf(account.url);
    if (primary) return primary;
    if (Array.isArray(account.urls) && account.urls[0]) {
      const extra = hostOf(account.urls[0]);
      if (extra) return extra;
    }
    if (Array.isArray(account.allowedHosts) && account.allowedHosts[0]) {
      const cleaned = String(account.allowedHosts[0])
        .trim()
        .replace(/^\*?\./, '')
        .toLowerCase();
      if (cleaned) return cleaned;
    }
    return '未指定站点';
  }

  function siteHueOf(seed) {
    const str = String(seed || 'account');
    let hash = 0;
    for (let i = 0; i < str.length; i += 1) {
      hash = (hash * 31 + str.charCodeAt(i)) | 0;
    }
    return SITE_HUES[Math.abs(hash) % SITE_HUES.length];
  }

  const graphemeSegmenter =
    typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
      ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
      : null;

  function siteInitialOf(account) {
    const source = String(account?.name || siteDomainOf(account) || '?').trim();
    const cleaned = source.replace(/^https?:\/\//i, '').replace(/^www\./i, '');
    if (!cleaned) return '?';
    if (graphemeSegmenter) {
      const first = graphemeSegmenter.segment(cleaned)[Symbol.iterator]().next();
      if (!first.done && first.value?.segment) return first.value.segment.toUpperCase();
    }
    const ch = [...cleaned][0] || '?';
    return ch.toUpperCase();
  }

  function shortcutFor(surfaceId) {
    const bound = app?.shortcuts?.[surfaceId];
    return typeof bound === 'string' ? bound.trim() : '';
  }

  function boundDomainsOf(account) {
    if (!account) return [];
    const seen = new Set();
    const list = [];
    for (const rawItem of [
      hostOf(account.url),
      ...(Array.isArray(account.urls) ? account.urls.map(hostOf) : []),
      ...(Array.isArray(account.allowedHosts) ? account.allowedHosts : []),
    ]) {
      const item = String(rawItem || '').trim();
      if (!item || seen.has(item)) continue;
      seen.add(item);
      list.push(item);
    }
    return list;
  }

  function hostMatchesPattern(host, pattern) {
    if (!host || !pattern) return false;
    const h = String(host).toLowerCase();
    const p = String(pattern)
      .toLowerCase()
      .replace(/^\*?\./, '');
    if (!p) return false;
    return h === p || h.endsWith(`.${p}`);
  }

  function accountMatchesEnv(account, environmentId, envUrl) {
    if (!account) return { matched: false, reason: null };
    if (environmentId && Array.isArray(account.envIds) && account.envIds.includes(environmentId)) {
      return { matched: true, reason: 'bound' };
    }
    const targetHost = hostOf(envUrl);
    if (!targetHost) return { matched: false, reason: null };
    const candidates = [
      hostOf(account.url),
      ...(Array.isArray(account.urls) ? account.urls.map(hostOf) : []),
      ...(Array.isArray(account.allowedHosts) ? account.allowedHosts : []),
    ].filter(Boolean);
    for (const candidate of candidates) {
      if (hostMatchesPattern(targetHost, candidate) || hostMatchesPattern(candidate, targetHost)) {
        return { matched: true, reason: 'domain' };
      }
    }
    return { matched: false, reason: null };
  }

  function tagsOf(value) {
    return String(value || '')
      .split(',')
      .map((tag) => tag.trim())
      .filter(Boolean);
  }

  function splitListText(value) {
    const seen = new Set();
    const out = [];
    for (const item of String(value || '').split(/[\n,]+/)) {
      const s = item.trim();
      if (!s || seen.has(s)) continue;
      seen.add(s);
      out.push(s);
    }
    return out;
  }

  function formatSelectorTarget(target) {
    if (!target) return '';
    if (typeof target === 'string') return target;
    try {
      return JSON.stringify(target);
    } catch {
      return String(target);
    }
  }

  function formatLocalDate(input = new Date()) {
    const d = input instanceof Date ? input : new Date(input);
    if (Number.isNaN(d.getTime())) return '';
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  function formatLocalTime(input = new Date()) {
    const d = input instanceof Date ? input : new Date(input);
    if (Number.isNaN(d.getTime())) return '';
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
  }

  function isImeEvent(e) {
    if (typeof ui?.isImeEvent === 'function') return Boolean(ui.isImeEvent(e));
    return Boolean(e?.nativeEvent?.isComposing || e?.isComposing || e?.keyCode === 229 || e?.key === 'Process');
  }

  /** 中文/日文 IME 组合态下拦截 Enter/Escape，避免候选确认误提交或误关闭表单。 */
  function guardImeFormKeyDown(event) {
    if (!isImeEvent(event)) return false;
    if (event?.key === 'Enter' || event?.key === 'Escape') {
      event.preventDefault?.();
      event.stopPropagation?.();
    }
    return true;
  }

  /** 未保存草稿拦截守卫：切账号/切标签/关编辑前拦截确认，避免静默丢草稿。 */
  function createDirtyGuard(defaultMessage = '当前存在未保存的修改，继续将丢弃草稿，确定离开吗？') {
    let dirty = false;
    let pending = null;
    const listeners = new Set();
    const emit = () => listeners.forEach((fn) => fn(pending));
    return {
      isDirty: () => dirty,
      setDirty: (next) => {
        dirty = Boolean(next);
      },
      getPending: () => pending,
      subscribe: (fn) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      run: (action, message = defaultMessage) => {
        if (!dirty) {
          action();
          return true;
        }
        pending = { action, message };
        emit();
        return false;
      },
      confirm: () => {
        const task = pending;
        dirty = false;
        pending = null;
        emit();
        task?.action();
      },
      cancel: () => {
        pending = null;
        emit();
      },
    };
  }

  function DirtyGuardDialog({ guard, title = '放弃未保存的修改？' }) {
    const [pending, setPending] = useState(() => guard.getPending());
    useEffect(() => guard.subscribe(setPending), [guard]);
    return h(
      AlertDialog,
      { open: Boolean(pending), onOpenChange: (open) => !open && guard.cancel() },
      h(
        AlertDialogContent,
        null,
        h(
          AlertDialogHeader,
          null,
          h(AlertDialogTitle, null, title),
          h(AlertDialogDescription, null, pending?.message || '当前存在未保存的修改，继续将丢弃草稿。'),
        ),
        h(
          AlertDialogFooter,
          null,
          h(AlertDialogCancel, { onClick: () => guard.cancel() }, '继续编辑'),
          h(AlertDialogAction, { variant: 'destructive', onClick: () => guard.confirm() }, '放弃修改'),
        ),
      ),
    );
  }

  function formatTime(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    const pad = (n) => String(n).padStart(2, '0');
    const now = new Date();
    const sameDay =
      d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
    if (sameDay) return `今天 ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    if (d.getFullYear() === now.getFullYear()) {
      return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    }
    return formatLocalDate(d);
  }

  function formatTotpCode(code) {
    const raw = String(code || '');
    if (raw.length === 6) return `${raw.slice(0, 3)} ${raw.slice(3)}`;
    if (raw.length === 8) return `${raw.slice(0, 4)} ${raw.slice(4)}`;
    return raw;
  }

  const copyText = createCopyTextHelper(shell);

  function spaceLabel(space) {
    return space === 'agent' ? 'Agent 空间' : '我的空间';
  }

  function sortLabelOf(value) {
    return SORT_OPTIONS.find((item) => item.value === value)?.label || '最近更新';
  }

  function parseSelectorInput(rawText) {
    const trimmed = String(rawText || '').trim();
    if (!trimmed) return undefined;
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
      } catch {
        // 解析失败时按普通 CSS 选择器字符串处理
      }
    }
    return trimmed;
  }

  // ---------------------------------------------------------------------------
  // 共享 Hooks 与复用组件（站点首字标 / TOTP / 明文警示条 / 密码生成器 / 自动填充）
  // ---------------------------------------------------------------------------

  const MONOGRAM_SIZES = {
    xs: 'size-5 rounded-[var(--radius-sm)] text-[11px]',
    sm: 'size-7 rounded-[var(--radius-md)] text-xs',
    md: 'size-8 rounded-[var(--radius-md)] text-[13px]',
    lg: 'size-11 rounded-[var(--radius-lg)] text-[17px]',
  };

  function SiteMonogram({ account, label, seed, size = 'sm', className = '' }) {
    const domainSeed = seed || siteDomainOf(account);
    const hue = siteHueOf(domainSeed === '未指定站点' ? account?.name || label || 'account' : domainSeed);
    const glyph = label || siteInitialOf(account);
    return h(
      'span',
      {
        'aria-hidden': true,
        style: { '--env-hue': hue },
        className: cn(
          'env-identity-chip inline-flex shrink-0 items-center justify-center font-semibold select-none',
          MONOGRAM_SIZES[size] || MONOGRAM_SIZES.sm,
          className,
        ),
      },
      glyph,
    );
  }

  function useTotp(accountId, enabled) {
    const [state, setState] = useState({
      code: '',
      period: 30,
      remaining: 0,
      loading: false,
      error: '',
    });

    const remainingRef = useRef(0);
    const fetchingRef = useRef(false);

    const fetchCode = useCallback(async () => {
      if (!enabled || !accountId || fetchingRef.current) return;
      fetchingRef.current = true;
      setState((prev) => ({ ...prev, loading: !prev.code, error: '' }));
      try {
        const res = await rpc.call('totpCode', { id: accountId });
        const nextRemaining = Number(res?.remainingSeconds || 30) || 30;
        remainingRef.current = nextRemaining;
        setState({
          code: String(res?.code || ''),
          period: Number(res?.period || 30) || 30,
          remaining: nextRemaining,
          loading: false,
          error: '',
        });
      } catch (err) {
        setState((prev) => ({
          ...prev,
          loading: false,
          error: String((err && err.message) || err),
        }));
      } finally {
        fetchingRef.current = false;
      }
    }, [accountId, enabled]);

    useEffect(() => {
      if (!enabled || !accountId) {
        remainingRef.current = 0;
        setState({ code: '', period: 30, remaining: 0, loading: false, error: '' });
        return undefined;
      }
      void fetchCode();
      const timer = window.setInterval(() => {
        if (remainingRef.current <= 0) return;
        const nextRemaining = remainingRef.current - 1;
        remainingRef.current = nextRemaining;
        setState((prev) => (prev.code ? { ...prev, remaining: Math.max(0, nextRemaining) } : prev));
        if (nextRemaining <= 0) {
          void fetchCode();
        }
      }, 1000);
      return () => window.clearInterval(timer);
    }, [accountId, enabled, fetchCode]);

    return { ...state, refresh: fetchCode };
  }

  function TotpLiveBar({ accountId, compact = false }) {
    const totp = useTotp(accountId, Boolean(accountId));
    const pct = totp.period > 0 ? Math.max(0, Math.min(100, Math.round((totp.remaining / totp.period) * 100))) : 0;
    const expiring = totp.remaining > 0 && totp.remaining <= 5;

    if (totp.error) {
      return h(
        'div',
        {
          className:
            'flex items-center justify-between gap-2 rounded-[var(--radius-sm)] bg-danger-soft px-2.5 py-1.5 text-[11px] text-danger-text',
        },
        h('span', { className: 'min-w-0 flex-1 truncate' }, `TOTP 异常：${totp.error}`),
        h(Button, { type: 'button', size: 'xs', variant: 'ghost', onClick: () => void totp.refresh() }, '重试'),
      );
    }

    return h(
      'button',
      {
        type: 'button',
        title: '点击复制动态验证码（30s 后自动清空）',
        onClick: () => void copyText(totp.code, '动态验证码', { sensitive: true }),
        disabled: !totp.code,
        className: cn(
          'group/totp flex w-full flex-col gap-1.5 rounded-[var(--radius-md)] border border-border bg-sheet-inset text-left transition-none hover:bg-control-hover',
          compact ? 'px-2.5 py-1.5' : 'px-3 py-2',
        ),
      },
      h(
        'div',
        { className: 'flex items-center justify-between gap-2' },
        h(
          'span',
          { className: 'flex items-center gap-1.5 text-[11px] text-muted-foreground' },
          h(Icon, { name: 'Key', className: 'size-3 text-accent-text' }),
          '动态码',
        ),
        h(
          'span',
          {
            className: cn(
              'font-mono font-semibold tracking-wider tabular-nums',
              compact ? 'text-sm' : 'text-base',
              expiring ? 'text-warning-text' : 'text-foreground',
            ),
          },
          totp.loading && !totp.code ? '••••••' : formatTotpCode(totp.code || '------'),
        ),
        h(
          'span',
          {
            className: cn(
              'flex items-center gap-1 font-mono text-[11px] tabular-nums',
              expiring ? 'text-warning-text' : 'text-muted-foreground',
            ),
          },
          totp.code ? `${totp.remaining}s` : '—',
          h(Icon, {
            name: 'Copy',
            className: 'size-3 opacity-60 transition-opacity group-hover/totp:opacity-100',
          }),
        ),
      ),
      h(
        'div',
        { className: 'h-1 w-full overflow-hidden rounded-full bg-border-strong/60' },
        h('div', {
          className: cn(
            'h-full rounded-full transition-[width] duration-700 ease-linear',
            expiring ? 'bg-warning' : 'bg-accent-seed',
          ),
          style: { width: `${pct}%` },
        }),
      ),
    );
  }

  /**
   * 常驻本地明文存储警示条（AGENTS.md #8）：禁止折叠、隐藏或移除。
   */
  function PlaintextWarning({ compact = false, fullBleed = false, className = '' }) {
    return h(
      'div',
      {
        role: 'note',
        'data-slot': 'account-plaintext-warning',
        className: cn(
          'flex shrink-0 items-center justify-between gap-3 bg-warning-soft text-warning-text',
          fullBleed
            ? 'w-full border-b border-warning/30 px-5 py-2 text-xs leading-snug'
            : compact
              ? 'flex-wrap rounded-[var(--radius-md)] border border-warning/30 px-2.5 py-2 text-[11px] leading-snug'
              : 'rounded-[var(--radius-lg)] border border-warning/30 px-3.5 py-2 text-xs leading-relaxed',
          className,
        ),
      },
      h(
        'div',
        { className: 'flex min-w-0 flex-1 items-center gap-2' },
        h(Icon, {
          name: 'AlertTriangle',
          className: cn('shrink-0 text-warning', compact ? 'size-3.5' : 'size-4'),
        }),
        h(
          'p',
          { className: 'min-w-0 flex-1' },
          compact
            ? '本插件数据存于独立 data.db，明文仅限人工界面查看；Agent 通道永远不返回明文。'
            : '本插件数据存于独立 data.db，明文仅限当前人工界面查看；Agent 通道永远不返回明文，登录由主进程直接填充',
        ),
      ),
      h(
        'span',
        {
          className: cn(
            'shrink-0 font-mono text-warning-text/70 select-text',
            compact ? 'text-[length:var(--font-size-micro)]' : 'text-[11px]',
          ),
        },
        'com.warren.accounts',
      ),
    );
  }

  function PasswordGeneratorPanel({ onApply, compact = false }) {
    const [length, setLength] = useState(20);
    const [uppercase, setUppercase] = useState(true);
    const [lowercase, setLowercase] = useState(true);
    const [numbers, setNumbers] = useState(true);
    const [symbols, setSymbols] = useState(true);
    const [excludeAmbiguous, setExcludeAmbiguous] = useState(true);
    const [preview, setPreview] = useState('');
    const [busy, setBusy] = useState(false);

    const generate = useCallback(async () => {
      if (!uppercase && !lowercase && !numbers && !symbols) {
        shell.notify('error', '至少选择一种字符集');
        return '';
      }
      setBusy(true);
      try {
        const res = await rpc.call('generatePassword', {
          length,
          uppercase,
          lowercase,
          numbers,
          symbols,
          excludeAmbiguous,
        });
        const pwd = String(res?.password || '');
        setPreview(pwd);
        return pwd;
      } catch (err) {
        shell.notify('error', '生成密码失败', String((err && err.message) || err));
        return '';
      } finally {
        setBusy(false);
      }
    }, [length, uppercase, lowercase, numbers, symbols, excludeAmbiguous]);

    useEffect(() => {
      void generate();
    }, [generate]);

    const toggleBox = (label, checked, onChange) =>
      h(
        'label',
        { className: 'flex cursor-pointer items-center gap-1.5 text-xs text-foreground select-none' },
        h(Checkbox, { checked, onCheckedChange: (next) => onChange(Boolean(next)) }),
        h('span', null, label),
      );

    return h(
      'div',
      {
        className: cn(
          'flex flex-col gap-2.5 rounded-[var(--radius-lg)] border border-border bg-sheet-inset text-xs',
          compact ? 'p-2.5' : 'p-3.5',
        ),
      },
      h(
        'div',
        { className: 'flex items-center justify-between gap-2' },
        h(
          'span',
          { className: 'flex items-center gap-1.5 font-medium text-foreground' },
          h(Icon, { name: 'Sparkles', className: 'size-3.5 text-accent-text' }),
          '强密码生成器',
        ),
        h(
          'div',
          { className: 'flex items-center gap-1' },
          h(
            IconButton,
            {
              type: 'button',
              size: 'icon-xs',
              title: '重新生成',
              'aria-label': '重新生成',
              disabled: busy,
              onClick: () => void generate(),
            },
            h(Icon, { name: 'Refresh' }),
          ),
          h(
            IconButton,
            {
              type: 'button',
              size: 'icon-xs',
              title: '复制生成密码（30s 后自动清空）',
              'aria-label': '复制生成密码',
              disabled: !preview,
              onClick: () => void copyText(preview, '生成密码', { sensitive: true }),
            },
            h(Icon, { name: 'Copy' }),
          ),
        ),
      ),
      h(
        'div',
        {
          className:
            'rounded-[var(--radius-sm)] border border-border bg-control px-2.5 py-1.5 font-mono text-xs break-all text-foreground select-text',
        },
        preview || '生成中…',
      ),
      h(
        'div',
        { className: 'flex items-center gap-2' },
        h('span', { className: 'shrink-0 tabular-nums text-muted-foreground' }, `长度 ${length}`),
        h('input', {
          type: 'range',
          min: 8,
          max: 128,
          value: length,
          onChange: (event) => setLength(Number(event.target.value) || 20),
          className: 'h-1.5 flex-1 accent-[var(--accent-seed)]',
        }),
      ),
      h(
        'div',
        { className: 'flex flex-wrap gap-x-3.5 gap-y-1.5' },
        toggleBox('大写 A-Z', uppercase, setUppercase),
        toggleBox('小写 a-z', lowercase, setLowercase),
        toggleBox('数字 0-9', numbers, setNumbers),
        toggleBox('符号 !@#', symbols, setSymbols),
        toggleBox('排除易混字符', excludeAmbiguous, setExcludeAmbiguous),
      ),
      onApply
        ? h(
            'div',
            { className: 'flex justify-end' },
            h(
              Button,
              {
                type: 'button',
                size: 'sm',
                disabled: !preview || busy,
                onClick: () => onApply(preview),
              },
              '填入密码框',
            ),
          )
        : null,
    );
  }

  function useAutoFillRunner(environmentId, space, onSuccess, pageKey) {
    const [busyKey, setBusyKey] = useState('');
    const [crossOriginCandidate, setCrossOriginCandidate] = useState(null);

    const runFill = useCallback(
      async (
        account,
        /** @type {{ submit?: boolean, allowCrossOrigin?: boolean, allowCrossOriginPage?: boolean, allowCrossOriginFrame?: boolean, expectedKey?: string }} */ {
          submit = false,
          allowCrossOrigin = false,
          allowCrossOriginPage = false,
          allowCrossOriginFrame = false,
          expectedKey,
        } = {},
      ) => {
        if (!environmentId) {
          shell.notify('error', '未选中运行中的环境', '请先选择并启动一个环境后再填充');
          return false;
        }
        const effectiveAllowPage = allowCrossOrigin || allowCrossOriginPage;
        const key = `${account.id}:${submit ? 'submit' : 'fill'}`;
        setBusyKey(key);
        try {
          const lockedKey = expectedKey || pageKey;
          const res = await rpc.call('autoFill', {
            id: account.id,
            environmentId,
            space,
            submit,
            ...(lockedKey ? { expectedKey: lockedKey } : {}),
            ...(effectiveAllowPage ? { allowCrossOriginPage: true } : {}),
            ...(allowCrossOriginFrame ? { allowCrossOriginFrame: true } : {}),
          });
          setCrossOriginCandidate(null);
          const filledText = Array.isArray(res?.filled) && res.filled.length ? res.filled.join(' / ') : '凭据';
          const submitSuffix = res?.submitted ? '并已提交登录' : '';
          shell.notify('success', `已填充「${account.name}」${submitSuffix}`, `填入字段：${filledText}`);
          if (res?.pausedReason === 'captcha') {
            shell.notify(
              'info',
              '检测到验证码已暂停提交',
              res.captchaKind ? `类型：${res.captchaKind}` : '请人工完成验证',
            );
          }
          if (res?.manualVerificationHint) {
            shell.notify('info', '需人工验证配合', res.manualVerificationHint);
          }
          onSuccess?.(res, account);
          return true;
        } catch (err) {
          const classified = classifyCrossOriginError(err);
          if (classified?.kind === 'sandbox') {
            shell.notify('error', 'sandbox iframe 禁止填充凭据', classified.message);
          } else if (classified?.canOverride && !(effectiveAllowPage || allowCrossOriginFrame)) {
            setCrossOriginCandidate({
              accountId: account.id,
              submit,
              kind: classified.kind,
              topOrigin: classified.topOrigin,
              frameOrigin: classified.frameOrigin,
              message: classified.message,
            });
            shell.notify(
              'info',
              classified.kind === 'frame'
                ? '检测到跨源子帧'
                : classified.kind === 'downgrade'
                  ? '检测到 HTTP 降级风险'
                  : '站点与账号白名单不一致',
              '请在卡片中核对完整来源并显式确认后再填充',
            );
          } else {
            shell.notify('error', submit ? '填充并登录失败' : '一键填充失败', String((err && err.message) || err));
          }
          return false;
        } finally {
          setBusyKey('');
        }
      },
      [environmentId, space, onSuccess, pageKey],
    );

    return { busyKey, crossOriginCandidate, setCrossOriginCandidate, runFill };
  }

  return {
    app,
    h,
    React,
    ui,
    rpc,
    host,
    shell,
    useSignal,
    Alert,
    AlertDescription,
    AlertTitle,
    AlertDialog,
    AlertDialogAction,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle,
    Badge,
    Button,
    Checkbox,
    Collapsible,
    CollapsibleContent,
    CollapsibleTrigger,
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
    Empty,
    EmptyContent,
    EmptyDescription,
    EmptyHeader,
    EmptyMedia,
    EmptyTitle,
    Field,
    FieldDescription,
    FieldLabel,
    Icon,
    IconButton,
    PluginBrandGlyph,
    Input,
    ListRow,
    ListRowLabel,
    ListRowLabelText,
    ListRowMain,
    ListRowMeta,
    ResizableHandle,
    ResizablePanel,
    ResizablePanelGroup,
    ScrollArea,
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
    Separator,
    Spinner,
    Switch,
    Textarea,
    cardSurfaceClass,
    cn,
    REASON_LABELS,
    STEP_META,
    SORT_OPTIONS,
    MATCH_MODE_OPTIONS,
    MATCH_MODE_LABELS,
    IMPORT_FORMAT_OPTIONS,
    IMPORT_STRATEGY_OPTIONS,
    FIELD_LABELS,
    hostOf,
    hostWithPortOf,
    originOf,
    isPlainHttpOrigin,
    domainRestrictionMeta,
    classifyCrossOriginError,
    scheduleSensitiveClipboardClear,
    cancelSensitiveClipboardClear,
    siteDomainOf,
    siteHueOf,
    siteInitialOf,
    shortcutFor,
    boundDomainsOf,
    accountMatchesEnv,
    tagsOf,
    splitListText,
    formatSelectorTarget,
    formatLocalDate,
    formatLocalTime,
    formatTime,
    formatTotpCode,
    isImeEvent,
    guardImeFormKeyDown,
    createDirtyGuard,
    DirtyGuardDialog,
    isCrossOriginError,
    spaceLabel,
    copyText,
    sortLabelOf,
    parseSelectorInput,
    SiteMonogram,
    useTotp,
    TotpLiveBar,
    PlaintextWarning,
    PasswordGeneratorPanel,
    useAutoFillRunner,
  };
}
