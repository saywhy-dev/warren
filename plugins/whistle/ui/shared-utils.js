/**
 * Whistle UI 共享常量、纯工具函数、DirtyGuard 守卫与状态 Hooks。
 * 无构建纯浏览器 ESM：严禁 JSX、TS 语法、CSS import 或裸 npm 包。
 */

const CONTROLLED_GROUPS = ['warren-mock', 'warren-fault', 'warren-local', 'warren-patch'];
const SCENARIO_LIST = [
  { id: 'online', label: '线上验证', desc: '仅启用预发布 CDN，不叠加测试后端或本地资源' },
  { id: 'test', label: '测试环境', desc: '启用后端与预发布 CDN 层' },
  { id: 'local', label: '本地验证', desc: '启用后端、预发布 CDN 与本地静态资源映射' },
  { id: 'preview', label: '预览验证', desc: '预发布 CDN，明确关闭本地资源替换' },
];
const TRAFFIC_TYPES = ['ALL', 'JSON', 'HTML', 'JS', 'CSS', 'WS', 'SSE', 'Mock', 'Rules', 'Error', 'captureError'];
const TRAFFIC_METHODS = ['ALL', 'GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'];
const RULE_TEMPLATES = [
  {
    id: 'local-port',
    label: '本地端口转发',
    desc: '将线上 API 或静态资源映射到 127.0.0.1:5173',
    snippet: '# 本地开发端口映射\nhttps://app.example.com/api/ http://127.0.0.1:5173/api/',
  },
  {
    id: 'mock-json',
    label: '静态 JSON Mock',
    desc: '引用 Values 数据返回模拟响应并允许跨域',
    snippet:
      '# 静态 Mock（请先在 Values 中创建 mock-user.json）\nhttps://api.example.com/v1/user resBody://{mock-user.json} resCors://*',
  },
  {
    id: 'delay-throttle',
    label: '弱网延迟与限速',
    desc: '注入 1500ms 延迟与 64KB/s 限速验证加载态',
    snippet: '# 模拟弱网延迟\nhttps://api.example.com/ resDelay://1500 resSpeed://64 disable://cache',
  },
  {
    id: 'fault-502',
    label: '强制 502 故障',
    desc: '验证前端错误边界与降级重试逻辑',
    snippet: '# 故障注入\nhttps://api.example.com/v1/order statusCode://502',
  },
  {
    id: 'cors-header',
    label: '注入 CORS 与响应头',
    desc: '快速解决本地联调跨域及调试响应头',
    snippet: '# 跨域与自定义响应头\nhttps://api.example.com/ resCors://* resHeaders://{"x-warren-debug":"1"}',
  },
  {
    id: 'disable-cache',
    label: '禁用缓存与压缩',
    desc: '抓包调试时避免 304 与 gzip 干扰',
    snippet: '# 调试禁用缓存与压缩\nhttps://app.example.com/ disable://cache disable://encoding',
  },
];

/** 「先不绑定」的哨兵值：表单 select 的选项值不允许空串。 */
const BIND_NONE = 'none';

export function createWhistleSharedUtils(deps) {
  const { h, React, ui, rpc, shell, useSignal } = deps;
  const { useCallback, useEffect, useState } = React;
  const {
    AlertDialog,
    AlertDialogAction,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle,
  } = ui;

  function loopbackPortOf(proxy) {
    if (!proxy) return undefined;
    const raw = String(proxy);
    if (!URL.canParse(raw)) return undefined;
    const parsed = new URL(raw);
    if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') return undefined;
    return Number(parsed.port) || undefined;
  }

  function findBoundInstance(instances, environments, environmentId) {
    if (!environmentId) return null;
    const currentEnv = Array.isArray(environments)
      ? (environments.find((env) => env.id === environmentId) ?? null)
      : null;
    const boundPort = loopbackPortOf(currentEnv?.proxy);
    if (boundPort) return instances.find((item) => item.port === boundPort) ?? null;
    if (currentEnv) return null;
    return instances.find((item) => item.environmentId === environmentId) ?? null;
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

  /** 未保存草稿拦截守卫：切实例/切标签/关编辑前拦截确认，避免静默丢草稿。 */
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

  function envStatusMeta(status) {
    if (status === 'running') return { label: '运行中', tone: 'success', running: true };
    if (status === 'starting') return { label: '启动中', tone: 'info', running: false };
    if (status === 'dormant') return { label: '已休眠', tone: 'warning', running: false };
    return { label: '已停止', tone: 'idle', running: false };
  }

  function countRuleLines(rawRules) {
    if (!rawRules) return 0;
    return String(rawRules)
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith('#')).length;
  }

  function errorMessage(err) {
    return String((err && err.message) || err || '未知错误');
  }

  function notifySuccess(title, description) {
    shell.notify('success', title, description);
  }

  function notifyError(title, err) {
    shell.notify('error', title, errorMessage(err));
  }

  function notifyInfo(title, description) {
    shell.notify('info', title, description);
  }

  async function copyText(text, label) {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(String(text));
      notifySuccess(`已复制${label}`);
    } catch (err) {
      notifyError(`复制${label}失败`, err);
    }
  }

  function suggestPatternFromUrl(rawUrl) {
    const text = String(rawUrl || '').trim();
    if (!text || !URL.canParse(text)) return 'https://api.example.com/v1/';
    const parsed = new URL(text);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return `${parsed.origin}/api/`;
    }
    return parsed.host || 'https://api.example.com/v1/';
  }

  function suggestHostFromUrl(rawUrl) {
    const text = String(rawUrl || '').trim();
    if (!text || !URL.canParse(text)) return 'app.example.com/static/';
    const parsed = new URL(text);
    return parsed.host ? `${parsed.host}/static/` : 'app.example.com/static/';
  }

  function statusToneClass(code) {
    const num = Number(code);
    if (!num) return 'text-muted-foreground';
    if (num >= 200 && num < 300) return 'text-[var(--success-text)]';
    if (num >= 300 && num < 400) return 'text-[var(--info)]';
    if (num >= 400 && num < 500) return 'text-[var(--warning-text)]';
    return 'text-[var(--danger-text)]';
  }

  function formatMs(ms) {
    if (ms === null || ms === undefined || !Number.isFinite(Number(ms))) return '—';
    return `${Math.round(Number(ms))} ms`;
  }

  function formatBytes(bytes) {
    const n = Number(bytes || 0);
    if (!Number.isFinite(n) || n < 1024) return `${n} B`;
    return `${(n / 1024).toFixed(1)} KB`;
  }

  function formatJsonSafe(value) {
    if (value === null || value === undefined) return '';
    if (typeof value === 'string') return value;
    try {
      return JSON.stringify(value, null, 2);
    } catch (err) {
      console.warn('[whistle] formatJsonSafe failed', err);
      return String(value);
    }
  }

  function shortUrlPath(rawUrl) {
    try {
      const u = new URL(String(rawUrl));
      return `${u.host}${u.pathname}${u.search}`;
    } catch {
      return String(rawUrl || '');
    }
  }

  function controlledTag(name) {
    if (name === 'warren-mock') return 'Mock';
    if (name === 'warren-fault') return 'Fault';
    if (name === 'warren-local') return 'Local';
    if (name === 'warren-patch') return 'Patch';
    return null;
  }

  function activeIntentGroups(rules) {
    if (!Array.isArray(rules)) return [];
    return rules.filter(
      (grp) => CONTROLLED_GROUPS.includes(grp.name) && (grp.selected || String(grp.data || '').trim().length > 0),
    );
  }

  function newInstanceFormRequest({ environments, defaultBindEnvId }) {
    const initialBind =
      defaultBindEnvId && environments.some((env) => env.id === defaultBindEnvId) ? defaultBindEnvId : BIND_NONE;
    return {
      title: '新建 Whistle 代理实例',
      description: '一个实例 = 一个独立 whistle@2.10.16 进程：独立端口、规则、Values 与抓包。',
      submitLabel: '创建实例',
      source: 'Whistle 代理',
      fields: [
        {
          type: 'text',
          key: 'storage',
          label: '实例名（storage）',
          placeholder: '例如 feat-a（留空自动起名）',
          maxLength: 40,
        },
        {
          type: 'text',
          key: 'hostPattern',
          label: '初始映射域名/路径（可选）',
          placeholder: '例如 app.example.com/static/',
          maxLength: 200,
        },
        {
          type: 'number',
          key: 'targetPort',
          label: '本地服务端口（可选）',
          placeholder: '例如 5173',
          min: 0,
          max: 65535,
        },
        {
          type: 'select',
          key: 'bindTo',
          label: '创建后绑定到环境',
          initial: initialBind,
          options: [
            { value: BIND_NONE, label: '先不绑定' },
            ...environments.map((env) => ({ value: env.id, label: env.name })),
          ],
        },
      ],
    };
  }

  function useSignalTick() {
    const [tick, setTick] = useState(0);
    useSignal('changed', () => setTick((t) => t + 1));
    return tick;
  }

  function useInstances(signalTick) {
    const [data, setData] = useState({ instances: [], stale: [], environments: [], w2: '' });
    const [error, setError] = useState(null);
    const [busy, setBusy] = useState(false);
    const [refreshCount, setRefreshCount] = useState(0);

    const reload = useCallback(() => {
      setRefreshCount((c) => c + 1);
    }, []);

    useEffect(() => {
      let cancelled = false;
      rpc
        .call('list')
        .then((next) => {
          if (cancelled) return;
          if (next && Array.isArray(next.instances)) setData(next);
          setError(null);
        })
        .catch((err) => {
          if (!cancelled) setError(errorMessage(err));
        });
      return () => {
        cancelled = true;
      };
    }, [signalTick, refreshCount]);

    const run = useCallback(async (work, failureTitle, successTitle, successDesc) => {
      setBusy(true);
      try {
        const result = await work();
        if (result && Array.isArray(result.instances)) setData(result);
        setError(null);
        if (successTitle) notifySuccess(successTitle, successDesc);
        return result;
      } catch (err) {
        notifyError(failureTitle, err);
        return null;
      } finally {
        setBusy(false);
      }
    }, []);

    return { ...data, error, busy, reload, run };
  }

  function useAgentControls(storage, alive, signalTick) {
    const [status, setStatus] = useState(null);
    const [toggling, setToggling] = useState(false);
    const [nonce, setNonce] = useState(0);

    useEffect(() => {
      if (!storage || !alive) return;
      let cancelled = false;
      rpc
        .call('agentStatus', { storage })
        .then((res) => {
          if (!cancelled) setStatus(res);
        })
        .catch(() => {
          if (!cancelled) setStatus(null);
        });
      return () => {
        cancelled = true;
      };
    }, [storage, alive, signalTick, nonce]);

    const liveStatus = storage && alive ? status : null;
    const httpsEnabled = Boolean(liveStatus?.https);
    const rulesEnabled = liveStatus?.rules ? liveStatus.rules.disabled !== true : true;

    const toggleHttps = async (next) => {
      if (!storage || !alive) return;
      setToggling(true);
      try {
        await rpc.call('agent', { storage, method: 'setEnableHTTPS', args: [Boolean(next)] });
        setNonce((n) => n + 1);
        notifySuccess(next ? '已开启 HTTPS 解密' : '已关闭 HTTPS 解密');
      } catch (err) {
        notifyError('切换 HTTPS 解密失败', err);
      } finally {
        setToggling(false);
      }
    };

    const toggleAllRules = async (next) => {
      if (!storage || !alive) return;
      setToggling(true);
      try {
        await rpc.call('agent', { storage, method: next ? 'rules.turnOn' : 'rules.turnOff', args: [] });
        setNonce((n) => n + 1);
        notifySuccess(next ? '已启用全局规则' : '已暂停全局规则');
      } catch (err) {
        notifyError('切换全局规则开关失败', err);
      } finally {
        setToggling(false);
      }
    };

    const refreshStatus = useCallback(() => setNonce((n) => n + 1), []);

    return {
      agentStatus: liveStatus,
      httpsEnabled,
      rulesEnabled,
      toggling,
      toggleHttps,
      toggleAllRules,
      refreshStatus,
    };
  }

  async function computeSha256Hex(text) {
    try {
      const subtle = globalThis.crypto?.subtle;
      if (!subtle || typeof TextEncoder === 'undefined') return undefined;
      const digest = await subtle.digest(
        'SHA-256',
        new TextEncoder().encode(String(text ?? '').replace(/\r\n?/g, '\n')),
      );
      return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
    } catch (err) {
      console.warn('[whistle] computeSha256Hex unavailable', err);
      return undefined;
    }
  }

  return {
    CONTROLLED_GROUPS,
    SCENARIO_LIST,
    TRAFFIC_TYPES,
    TRAFFIC_METHODS,
    RULE_TEMPLATES,
    BIND_NONE,
    loopbackPortOf,
    findBoundInstance,
    formatLocalDate,
    formatLocalTime,
    isImeEvent,
    createDirtyGuard,
    DirtyGuardDialog,
    envStatusMeta,
    countRuleLines,
    newInstanceFormRequest,
    errorMessage,
    notifySuccess,
    notifyError,
    notifyInfo,
    copyText,
    suggestPatternFromUrl,
    suggestHostFromUrl,
    statusToneClass,
    formatMs,
    formatBytes,
    formatJsonSafe,
    shortUrlPath,
    controlledTag,
    activeIntentGroups,
    useSignalTick,
    useInstances,
    useAgentControls,
    computeSha256Hex,
  };
}
