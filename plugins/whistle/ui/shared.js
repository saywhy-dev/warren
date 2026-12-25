/**
 * Whistle UI 共享上下文聚合工厂与通用空态/弹窗原语（对外返回形状 100% 兼容）。
 * 拆分为严格 3 个文件（shared-utils.js + shared-components.js + shared.js），避免 warren-plugin:// 请求瀑布。
 */
import { createWhistleDebugComponents } from './shared-components.js';
import { createWhistleSharedUtils } from './shared-utils.js';

export function createWhistleUiContext(app) {
  const { h, React, ui, rpc, shell, useSignal } = app;
  const { useState } = React;
  const {
    AlertDialog,
    AlertDialogAction,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle,
    Button,
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
    Empty,
    EmptyDescription,
    EmptyHeader,
    EmptyMedia,
    EmptyTitle,
    Field,
    FieldLabel,
    Icon,
    Input,
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
    cardSurfaceClass,
    cn,
  } = ui;

  const utils = createWhistleSharedUtils({ h, React, ui, rpc, shell, useSignal });
  const debugComponents = createWhistleDebugComponents({ h, React, ui, rpc }, utils);
  const { BIND_NONE, isImeEvent, newInstanceFormRequest, notifySuccess, notifyError } = utils;

  function StoppedInstanceEmpty({ icon, description }) {
    return h(
      'div',
      { className: 'flex h-full items-center justify-center p-6' },
      h(
        'div',
        { className: cn(cardSurfaceClass, 'max-w-md p-6') },
        h(
          Empty,
          null,
          h(
            EmptyHeader,
            null,
            h(EmptyMedia, { variant: 'icon' }, h(Icon, { name: icon })),
            h(EmptyTitle, null, '实例已停止'),
            h(EmptyDescription, null, description),
          ),
        ),
      ),
    );
  }

  function ErrorBanner({ message, onRetry, dataSlot, className = '' }) {
    if (!message) return null;
    return h(
      'div',
      {
        ...(dataSlot ? { 'data-slot': dataSlot } : {}),
        className: cn(
          'flex shrink-0 items-center justify-between gap-2 border-danger-border/40 bg-danger-soft text-xs text-danger-text',
          className || 'border-b px-4 py-2',
        ),
      },
      h('span', { className: 'min-w-0 flex-1 break-words' }, message),
      onRetry ? h(Button, { size: 'xs', variant: 'outline', onClick: onRetry }, '重试') : null,
    );
  }

  function ConfirmDialog({
    open,
    onOpenChange,
    title,
    description,
    confirmLabel = '确认',
    destructive = true,
    busy,
    onConfirm,
  }) {
    return h(
      AlertDialog,
      { open, onOpenChange },
      h(
        AlertDialogContent,
        null,
        h(
          AlertDialogHeader,
          null,
          h(AlertDialogTitle, null, title),
          description ? h(AlertDialogDescription, null, description) : null,
        ),
        h(
          AlertDialogFooter,
          null,
          h(AlertDialogCancel, { disabled: busy }, '取消'),
          h(
            AlertDialogAction,
            {
              variant: destructive ? 'destructive' : 'default',
              disabled: busy,
              onClick: async () => {
                await onConfirm();
                onOpenChange(false);
              },
            },
            confirmLabel,
          ),
        ),
      ),
    );
  }

  function NewInstanceDialog({
    environments,
    busy,
    run,
    defaultBindEnvId = '',
    compact = false,
    variant = 'default',
    triggerLabel = '新建实例',
    onCreated,
  }) {
    const [open, setOpen] = useState(false);
    const [storage, setStorage] = useState('');
    const [hostPattern, setHostPattern] = useState('');
    const [targetPort, setTargetPort] = useState('');
    const [bindTo, setBindTo] = useState(defaultBindEnvId || BIND_NONE);

    const handleOpenChange = (next) => {
      setOpen(next);
      if (next) {
        setStorage('');
        setHostPattern('');
        setTargetPort('');
        setBindTo(defaultBindEnvId || BIND_NONE);
      }
    };

    const create = async () => {
      const targetBindEnvId = bindTo === BIND_NONE ? '' : String(bindTo || '');
      const result = await run(
        () =>
          rpc.call('fork', {
            storage: storage.trim(),
            hostPattern: hostPattern.trim(),
            targetPort: Number(targetPort) || 0,
          }),
        '新建实例失败',
      );
      if (!result) return;
      const created = result.created;
      if (targetBindEnvId) {
        await run(() => rpc.call('bind', { storage: created.storage, environmentId: targetBindEnvId }), '绑定环境失败');
      }
      notifySuccess(`实例 ${created.storage} 已创建`, `端口 :${created.port}`);
      setOpen(false);
      onCreated?.(created);
    };

    const handleInputKeyDown = (event) => {
      if (isImeEvent(event)) return;
      if (event.key === 'Enter' && !busy) {
        event.preventDefault();
        void create();
      }
    };

    return h(
      React.Fragment,
      null,
      h(
        Button,
        { size: compact ? 'xs' : 'sm', variant, onClick: () => handleOpenChange(true) },
        h(Icon, { name: 'Plus', className: 'size-3.5' }),
        triggerLabel,
      ),
      h(
        Dialog,
        { open, onOpenChange: handleOpenChange },
        h(
          DialogContent,
          null,
          h(
            'div',
            { 'data-slot': 'whistle-new', className: 'flex flex-col gap-4' },
            h(
              DialogHeader,
              null,
              h(DialogTitle, null, '新建 Whistle 代理实例'),
              h(DialogDescription, null, '一个实例 = 一个独立 whistle@2.10.16 进程：独立端口、规则、Values 与抓包。'),
            ),
            h(
              'div',
              { className: 'flex flex-col gap-3' },
              h(
                Field,
                null,
                h(FieldLabel, { htmlFor: 'whistle-storage' }, '实例名（storage）'),
                h(Input, {
                  id: 'whistle-storage',
                  value: storage,
                  onChange: (event) => setStorage(event.target.value),
                  onKeyDown: handleInputKeyDown,
                  placeholder: '例如 feat-a（留空自动起名）',
                }),
              ),
              h(
                Field,
                null,
                h(FieldLabel, { htmlFor: 'whistle-host' }, '初始映射域名/路径（可选）'),
                h(Input, {
                  id: 'whistle-host',
                  value: hostPattern,
                  onChange: (event) => setHostPattern(event.target.value),
                  onKeyDown: handleInputKeyDown,
                  placeholder: '例如 app.example.com/static/',
                }),
              ),
              h(
                Field,
                null,
                h(FieldLabel, { htmlFor: 'whistle-port' }, '本地服务端口（可选）'),
                h(Input, {
                  id: 'whistle-port',
                  value: targetPort,
                  onChange: (event) => setTargetPort(event.target.value),
                  onKeyDown: handleInputKeyDown,
                  placeholder: '例如 5173（搭配上方地址自动生成规则）',
                }),
              ),
              h(
                Field,
                null,
                h(FieldLabel, null, '创建后绑定到环境'),
                h(
                  Select,
                  { value: bindTo, onValueChange: (value) => setBindTo(value) },
                  h(
                    SelectTrigger,
                    null,
                    h(SelectValue, { placeholder: '先不绑定' }, (value) =>
                      value && value !== BIND_NONE
                        ? (environments.find((env) => env.id === value)?.name ?? String(value))
                        : '先不绑定',
                    ),
                  ),
                  h(
                    SelectContent,
                    null,
                    h(SelectItem, { value: BIND_NONE }, '先不绑定'),
                    ...environments.map((env) => h(SelectItem, { key: env.id, value: env.id }, env.name)),
                  ),
                ),
              ),
            ),
            h(
              DialogFooter,
              null,
              h(Button, { variant: 'ghost', onClick: () => setOpen(false) }, '取消'),
              h(Button, { disabled: busy, onClick: create }, '创建实例'),
            ),
          ),
        ),
      ),
    );
  }

  /** 主窗面用宿主原生表单（覆盖原生网页视图之上）；独立浮窗仍用 NewInstanceDialog。 */
  function NewInstanceFormButton({
    environments,
    busy,
    run,
    defaultBindEnvId = '',
    compact = false,
    variant = 'default',
    triggerLabel = '新建实例',
    onCreated,
  }) {
    const [opening, setOpening] = useState(false);

    const openForm = async () => {
      if (opening || busy) return;
      setOpening(true);
      try {
        const values = await shell.openForm(newInstanceFormRequest({ environments, defaultBindEnvId }));
        if (!values) return;
        const bindTo = values.bindTo === BIND_NONE ? '' : String(values.bindTo || '');
        const result = await run(
          () =>
            rpc.call('fork', {
              storage: String(values.storage || '').trim(),
              hostPattern: String(values.hostPattern || '').trim(),
              targetPort: Number(values.targetPort) || 0,
            }),
          '新建实例失败',
        );
        if (!result) return;
        const created = result.created;
        if (bindTo) {
          await run(() => rpc.call('bind', { storage: created.storage, environmentId: bindTo }), '绑定环境失败');
        }
        notifySuccess(`实例 ${created.storage} 已创建`, `端口 :${created.port}`);
        onCreated?.(created);
      } catch (err) {
        notifyError('新建实例失败', err);
      } finally {
        setOpening(false);
      }
    };

    return h(
      Button,
      { size: compact ? 'xs' : 'sm', variant, disabled: busy || opening, onClick: () => void openForm() },
      h(Icon, { name: 'Plus', className: 'size-3.5' }),
      triggerLabel,
    );
  }

  return {
    app,
    h,
    React,
    ui,
    rpc,
    shell,
    useSignal,
    ...ui,
    ...utils,
    StoppedInstanceEmpty,
    ErrorBanner,
    ConfirmDialog,
    NewInstanceDialog,
    NewInstanceFormButton,
    ...debugComponents,
  };
}
