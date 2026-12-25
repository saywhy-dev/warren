/**
 * 全屏工作台 Doctor 环境诊断与快捷意图操作子标签。
 * 无构建纯浏览器 ESM：严禁 JSX、TS 语法、CSS import 或裸 npm 包。
 */
export const DOCTOR_CHECK_LABELS = {
  alive: '实例存活',
  'https-capture': 'HTTPS 解密抓包',
  'rules-live': '规则引擎响应',
  'root-ca': '根证书 (Root CA)',
};

export function createDoctorTab(ctx) {
  const {
    h,
    React,
    rpc,
    Badge,
    Button,
    Card,
    CardContent,
    CardDescription,
    CardHeader,
    CardTitle,
    Checkbox,
    Icon,
    Separator,
    StatusDot,
    cardSurfaceClass,
    cn,
    errorMessage,
    ConfirmDialog,
    QuickMockForm,
    QuickFaultForm,
    MapLocalForm,
  } = ctx;
  const { useEffect, useState } = React;

  function DoctorTab({ instance, busy, run, signalTick }) {
    const [doctorRes, setDoctorRes] = useState(null);
    const [doctorError, setDoctorError] = useState('');
    const [agentRes, setAgentRes] = useState(null);
    const [agentError, setAgentError] = useState('');
    const [nonce, setNonce] = useState(0);
    const [removeValuesOnClear, setRemoveValuesOnClear] = useState(false);
    const [confirmClearIntents, setConfirmClearIntents] = useState(false);

    useEffect(() => {
      if (!instance?.storage) return undefined;
      let cancelled = false;
      rpc
        .call('doctor', { storage: instance.storage })
        .then((res) => {
          if (cancelled) return;
          setDoctorRes(res);
          setDoctorError('');
        })
        .catch((err) => {
          if (!cancelled) {
            setDoctorRes(null);
            setDoctorError(errorMessage(err));
          }
        });
      if (instance.alive) {
        rpc
          .call('agentStatus', { storage: instance.storage })
          .then((res) => {
            if (!cancelled) {
              setAgentRes(res);
              setAgentError('');
            }
          })
          .catch((err) => {
            if (!cancelled) {
              setAgentRes(null);
              setAgentError(errorMessage(err));
            }
          });
      }
      return () => {
        cancelled = true;
      };
    }, [instance?.storage, instance?.alive, nonce, signalTick]);

    const repairAction = async (method, args, label) => {
      await run(() => rpc.call('agent', { storage: instance.storage, method, args }), `${label}失败`, `${label}成功`);
      setNonce((n) => n + 1);
    };

    const liveAgentRes = instance?.alive ? agentRes : null;

    return h(
      'div',
      { className: 'flex h-full flex-col gap-4 overflow-y-auto bg-canvas p-4 text-xs', 'data-slot': 'whistle-doctor' },
      // 上半区：3 张快捷意图操作卡
      h(
        'div',
        { className: 'flex flex-col gap-2.5' },
        h(
          'div',
          { className: 'flex flex-wrap items-center justify-between gap-2' },
          h(
            'div',
            { className: 'flex items-center gap-2' },
            h(Icon, { name: 'Zap', className: 'size-3.5 text-muted-foreground' }),
            h('span', { className: 'text-sm font-semibold text-foreground' }, '快捷调试意图'),
            h('span', { className: 'text-xs text-muted-foreground' }, '写入受控调试组，不覆盖主规则'),
          ),
          h(
            'div',
            { className: 'flex items-center gap-2' },
            h(
              'label',
              { className: 'flex items-center gap-1.5 text-xs text-muted-foreground' },
              h(Checkbox, { checked: removeValuesOnClear, onCheckedChange: (v) => setRemoveValuesOnClear(Boolean(v)) }),
              h('span', null, '同步清理 Mock Value'),
            ),
            h(
              Button,
              {
                size: 'xs',
                variant: 'destructive',
                disabled: busy || !instance.alive,
                onClick: () => setConfirmClearIntents(true),
              },
              '一键清空临时调试组',
            ),
          ),
        ),
        !instance.alive
          ? h(
              'div',
              { className: cn(cardSurfaceClass, 'p-4 text-muted-foreground') },
              '实例停止时不可执行意图写入，请先在顶部工作台启动实例。',
            )
          : h(
              'div',
              { className: 'grid grid-cols-1 gap-3 lg:grid-cols-3' },
              h(
                Card,
                { className: 'flex flex-col gap-3 py-3.5' },
                h(
                  CardHeader,
                  { className: 'px-4 pb-0' },
                  h(CardTitle, { className: 'text-sm' }, '快速 Mock 接口'),
                  h(CardDescription, { className: 'text-xs' }, '写入 Value 并启用 warren-mock 组'),
                ),
                h(
                  CardContent,
                  { className: 'flex flex-1 flex-col px-4' },
                  h(QuickMockForm, { storage: instance.storage, defaultUrl: '' }),
                ),
              ),
              h(
                Card,
                { className: 'flex flex-col gap-3 py-3.5' },
                h(
                  CardHeader,
                  { className: 'px-4 pb-0' },
                  h(CardTitle, { className: 'text-sm' }, '故障与限速注入'),
                  h(CardDescription, { className: 'text-xs' }, '延迟 / 限速 / disable://encoding|cache → warren-fault'),
                ),
                h(
                  CardContent,
                  { className: 'flex flex-1 flex-col px-4' },
                  h(QuickFaultForm, { storage: instance.storage, defaultUrl: '' }),
                ),
              ),
              h(
                Card,
                { className: 'flex flex-col gap-3 py-3.5' },
                h(
                  CardHeader,
                  { className: 'px-4 pb-0' },
                  h(CardTitle, { className: 'text-sm' }, '本地端口 / 目录映射'),
                  h(CardDescription, { className: 'text-xs' }, '线上地址映射本地服务 → warren-local'),
                ),
                h(
                  CardContent,
                  { className: 'flex flex-1 flex-col px-4' },
                  h(MapLocalForm, { storage: instance.storage, defaultUrl: '' }),
                ),
              ),
            ),
      ),

      h(Separator),

      // 下半区：Doctor 健康体检
      h(
        'div',
        { className: 'flex flex-col gap-3' },
        h(
          'div',
          { className: 'flex flex-wrap items-center gap-2' },
          h(Icon, { name: 'Shield', className: 'size-3.5 text-muted-foreground' }),
          h('span', { className: 'text-sm font-semibold text-foreground' }, 'Doctor 健康体检与 Agent API 状态'),
          doctorRes
            ? h(Badge, { variant: doctorRes.ok ? 'success' : 'destructive' }, doctorRes.ok ? '全部健康' : '存在异常项')
            : null,
          h(
            'div',
            { className: 'ml-auto flex flex-wrap items-center gap-1.5' },
            instance.alive && doctorRes && !doctorRes.httpsCapture
              ? h(
                  Button,
                  {
                    size: 'xs',
                    variant: 'outline',
                    onClick: () => void repairAction('setEnableHTTPS', [true], '开启 HTTPS 解密'),
                  },
                  '修复：开启 HTTPS 解密',
                )
              : null,
            instance.alive && doctorRes && !doctorRes.allowMultipleChoice
              ? h(
                  Button,
                  {
                    size: 'xs',
                    variant: 'outline',
                    onClick: () => void repairAction('rules.setMultiSelect', [true], '开启多选规则'),
                  },
                  '修复：开启多选规则',
                )
              : null,
            instance.alive && liveAgentRes?.rules?.disabled
              ? h(
                  Button,
                  {
                    size: 'xs',
                    variant: 'outline',
                    onClick: () => void repairAction('rules.turnOn', [], '启用全局规则'),
                  },
                  '修复：启用全局规则',
                )
              : null,
            instance.alive
              ? h(
                  Button,
                  {
                    size: 'xs',
                    variant: 'outline',
                    disabled: busy,
                    onClick: () =>
                      void run(
                        () => rpc.call('clearDnsCache', { storage: instance.storage }),
                        '清理 DNS 缓存失败',
                        'DNS 与本地地址缓存已清理',
                      ),
                  },
                  '清 DNS 缓存',
                )
              : null,
            h(
              Button,
              { size: 'xs', variant: 'outline', onClick: () => setNonce((n) => n + 1) },
              h(Icon, { name: 'Refresh', className: 'size-3' }),
              '重新体检',
            ),
          ),
        ),
        ...[
          instance.alive && agentError ? ['agent', '代理状态读取失败', agentError, () => setAgentError('')] : null,
          doctorError ? ['doctor', '体检失败', doctorError, () => setDoctorError('')] : null,
        ]
          .filter(Boolean)
          .map(([key, label, msg, clear]) =>
            h(
              'div',
              {
                key,
                role: 'alert',
                className:
                  'flex items-center justify-between gap-2 rounded-[var(--radius-md)] border border-danger-border/40 bg-danger-soft px-3.5 py-2 text-xs text-danger-text',
              },
              h('span', { className: 'min-w-0 flex-1' }, `${label}：${msg}`),
              h(Button, { size: 'xs', variant: 'outline', onClick: () => (clear(), setNonce((n) => n + 1)) }, '重试'),
            ),
          ),
        doctorRes
          ? h(
              'div',
              { className: 'grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4' },
              ...(doctorRes.checks || []).map((chk) => {
                const label = DOCTOR_CHECK_LABELS[chk.name] || chk.name;
                return h(
                  'div',
                  {
                    key: chk.name,
                    className: cn(
                      cardSurfaceClass,
                      'flex items-center justify-between gap-2 px-3.5 py-2.5',
                      !chk.ok && 'border-[var(--danger-border)]/45',
                    ),
                  },
                  h(
                    'div',
                    { className: 'flex min-w-0 items-center gap-2' },
                    h(StatusDot, { tone: chk.ok ? 'success' : 'error' }),
                    h('span', { className: 'truncate text-xs font-medium text-foreground', title: chk.name }, label),
                  ),
                  h(Badge, { variant: chk.ok ? 'success' : 'destructive' }, chk.ok ? '正常' : '异常'),
                );
              }),
            )
          : doctorError
            ? null
            : h('p', { className: 'text-muted-foreground' }, '正在体检…'),
        liveAgentRes
          ? h(
              'div',
              { className: cn(cardSurfaceClass, 'flex flex-col gap-2.5 p-3.5') },
              h('span', { className: 'text-xs font-medium text-foreground' }, 'Agent API 运行态'),
              h(
                'div',
                { className: 'grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-5' },
                ...[
                  ['版本', liveAgentRes.status?.version || '—', 'neutral'],
                  ['HTTPS 解密', liveAgentRes.https ? '已开启' : '已关闭', liveAgentRes.https ? 'success' : 'warning'],
                  [
                    '全局规则',
                    liveAgentRes.rules?.disabled ? '已暂停' : '已启用',
                    liveAgentRes.rules?.disabled ? 'warning' : 'success',
                  ],
                  [
                    '多选规则',
                    liveAgentRes.rules?.multiSelect ? '已开启' : '已关闭',
                    liveAgentRes.rules?.multiSelect ? 'success' : 'warning',
                  ],
                  [
                    '插件开关',
                    liveAgentRes.plugins?.disabled ? '已停用' : '已启用',
                    liveAgentRes.plugins?.disabled ? 'warning' : 'neutral',
                  ],
                ].map(([label, value, tone]) =>
                  h(
                    'div',
                    {
                      key: label,
                      className:
                        'flex flex-col gap-0.5 rounded-[var(--radius-sm)] border border-border bg-sheet-inset px-3 py-2',
                    },
                    h('span', { className: 'text-[length:var(--font-size-micro)] text-subtle-foreground' }, label),
                    h(
                      'span',
                      {
                        className: cn(
                          'font-mono text-xs font-medium',
                          tone === 'success'
                            ? 'text-[var(--success-text)]'
                            : tone === 'warning'
                              ? 'text-[var(--warning-text)]'
                              : 'text-foreground',
                        ),
                      },
                      value,
                    ),
                  ),
                ),
              ),
            )
          : null,
      ),
      h(ConfirmDialog, {
        open: confirmClearIntents,
        onOpenChange: setConfirmClearIntents,
        title: '清空临时调试组？',
        description: removeValuesOnClear
          ? '将停用并清空 warren-mock / warren-fault / warren-local 受控调试组，并同步清理关联的 Mock Value。'
          : '将停用并清空 warren-mock / warren-fault / warren-local 受控调试组（保留 Mock Value）。',
        confirmLabel: '确认清空',
        busy,
        onConfirm: async () => {
          await run(
            () => rpc.call('clearIntents', { storage: instance.storage, removeValues: removeValuesOnClear }),
            '清空临时调试规则失败',
            '已停用并清空临时调试组',
          );
        },
      }),
    );
  }

  return { DoctorTab };
}
