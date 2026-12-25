/**
 * 全屏工作台 Values 数据区子标签（搜索、JSON 格式化、重命名冲突校验、草稿保活与删除确认）。
 * 无构建纯浏览器 ESM：严禁 JSX、TS 语法、CSS import 或裸 npm 包。
 */
export function createValuesTab(ctx, { LineNumberEditor }) {
  const {
    h,
    React,
    rpc,
    Badge,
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
    IconButton,
    Input,
    Kbd,
    Textarea,
    cn,
    errorMessage,
    notifyError,
    copyText,
    formatBytes,
    isImeEvent,
    StoppedInstanceEmpty,
    ErrorBanner,
    ConfirmDialog,
  } = ctx;
  const { useEffect, useRef, useState } = React;

  function ValuesTab({ instance, busy, run, signalTick, onDirtyChange }) {
    const [query, setQuery] = useState('');
    const [values, setValues] = useState([]);
    const [listError, setListError] = useState('');
    const [valueError, setValueError] = useState('');
    const [reloadNonce, setReloadNonce] = useState(0);
    const [selectedName, setSelectedName] = useState('');
    const [loadedMap, setLoadedMap] = useState({});
    const [draftMap, setDraftMap] = useState({});
    const [newOpen, setNewOpen] = useState(false);
    const [newName, setNewName] = useState('');
    const [newBody, setNewBody] = useState('{\n  "ok": true\n}');
    const [renameOpen, setRenameOpen] = useState(false);
    const [renameTarget, setRenameTarget] = useState('');
    const [deleteTarget, setDeleteTarget] = useState(null);
    const loadedMapRef = useRef({});
    const draftMapRef = useRef({});

    const keyOf = (name) => `${instance?.storage || ''}:${name}`;

    const setLoadedEntry = (key, value) => {
      loadedMapRef.current = { ...loadedMapRef.current, [key]: value };
      setLoadedMap((prev) => ({ ...prev, [key]: value }));
    };

    const setDraftEntry = (key, value) => {
      draftMapRef.current = { ...draftMapRef.current, [key]: value };
      setDraftMap((prev) => ({ ...prev, [key]: value }));
    };

    const deleteDraftEntry = (key) => {
      if (Object.hasOwn(draftMapRef.current, key)) {
        const nextRef = { ...draftMapRef.current };
        delete nextRef[key];
        draftMapRef.current = nextRef;
      }
      setDraftMap((prev) => {
        if (!Object.hasOwn(prev, key)) return prev;
        const next = { ...prev };
        delete next[key];
        return next;
      });
    };

    const deleteLoadedEntry = (key) => {
      if (Object.hasOwn(loadedMapRef.current, key)) {
        const nextRef = { ...loadedMapRef.current };
        delete nextRef[key];
        loadedMapRef.current = nextRef;
      }
      setLoadedMap((prev) => {
        if (!Object.hasOwn(prev, key)) return prev;
        const next = { ...prev };
        delete next[key];
        return next;
      });
    };

    useEffect(() => {
      if (!instance?.storage || !instance?.alive) return undefined;
      let cancelled = false;
      rpc
        .call('valueList', { storage: instance.storage, query: query.trim() || undefined })
        .then((res) => {
          if (cancelled) return;
          setValues(Array.isArray(res?.values) ? res.values : []);
          setListError('');
        })
        .catch((err) => {
          if (!cancelled) {
            setValues([]);
            setListError(errorMessage(err));
          }
        });
      return () => {
        cancelled = true;
      };
    }, [instance?.storage, instance?.alive, query, signalTick, reloadNonce]);

    const activeName = values.some((v) => v.name === selectedName) ? selectedName : (values[0]?.name ?? '');
    const activeKey = activeName ? keyOf(activeName) : '';

    useEffect(() => {
      if (!instance?.storage || !instance?.alive || !activeName) return undefined;
      let cancelled = false;
      const key = `${instance.storage}:${activeName}`;
      rpc
        .call('valueGet', { storage: instance.storage, name: activeName })
        .then((res) => {
          if (cancelled) return;
          const text = String(res?.value ?? '');
          const prevDraft = draftMapRef.current[key];
          const prevLoaded = loadedMapRef.current[key];
          const currentlyDirty = prevDraft !== undefined && prevDraft !== prevLoaded;
          setLoadedEntry(key, text);
          setValueError('');
          // 存在未保存编辑时，刷新绝不覆盖当前草稿
          if (!currentlyDirty && prevDraft !== undefined) {
            deleteDraftEntry(key);
          }
        })
        .catch((err) => {
          if (!cancelled) {
            setValueError(errorMessage(err));
            notifyError(`读取 Value ${activeName} 失败`, err);
          }
        });
      return () => {
        cancelled = true;
      };
    }, [instance?.storage, instance?.alive, activeName, signalTick, reloadNonce]);

    const hasAnyDirty = Object.keys(draftMap).some((k) => {
      const loaded = loadedMap[k] !== undefined ? loadedMap[k] : '';
      return draftMap[k] !== loaded;
    });

    useEffect(() => {
      onDirtyChange?.(hasAnyDirty);
    }, [hasAnyDirty, onDirtyChange]);
    useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);

    if (!instance.alive) {
      return h(StoppedInstanceEmpty, {
        icon: 'Package',
        description: '启动 Whistle 实例后即可管理 `{mock.json}` 等 Values 数据区条目。',
      });
    }

    const activeItem = values.find((v) => v.name === activeName);
    const loadedValue = activeKey && loadedMap[activeKey] !== undefined ? loadedMap[activeKey] : '';
    const editorValue = activeKey ? (draftMap[activeKey] !== undefined ? draftMap[activeKey] : loadedValue) : '';
    const isDirty = Boolean(activeKey) && draftMap[activeKey] !== undefined && draftMap[activeKey] !== loadedValue;

    const saveValue = async () => {
      if (!activeName || busy || !isDirty) return;
      const key = keyOf(activeName);
      const valueToSave = editorValue;
      const res = await run(
        () => rpc.call('valueSet', { storage: instance.storage, name: activeName, value: valueToSave }),
        '保存 Value 失败',
        `Value ${activeName} 已保存`,
      );
      if (res) {
        setLoadedEntry(key, valueToSave);
        deleteDraftEntry(key);
      }
    };

    const formatJson = () => {
      if (!activeKey) return;
      try {
        const parsed = JSON.parse(editorValue);
        setDraftEntry(activeKey, JSON.stringify(parsed, null, 2));
      } catch (err) {
        notifyError('正文不是合法 JSON', err);
      }
    };

    const renameValueItem = async () => {
      if (!activeName || busy) return;
      const oldName = activeName;
      const nextName = renameTarget.trim();
      if (!nextName || nextName === oldName) return;
      if (values.some((item) => item.name === nextName)) {
        notifyError('重命名 Value 失败', `已存在同名 Value「${nextName}」`);
        return;
      }
      if (query.trim()) {
        try {
          const allRes = await rpc.call('valueList', { storage: instance.storage });
          if (Array.isArray(allRes?.values) && allRes.values.some((item) => item.name === nextName)) {
            notifyError('重命名 Value 失败', `已存在同名 Value「${nextName}」`);
            return;
          }
        } catch (err) {
          notifyError('重命名校验失败，已取消重命名', err);
          return;
        }
      }
      const oldKey = keyOf(oldName);
      const newKey = keyOf(nextName);
      const hadDraft = Object.hasOwn(draftMapRef.current, oldKey);
      const oldDraft = draftMapRef.current[oldKey];
      const hadLoaded = Object.hasOwn(loadedMapRef.current, oldKey);
      const oldLoaded = loadedMapRef.current[oldKey];
      const res = await run(
        () => rpc.call('valueRename', { storage: instance.storage, name: oldName, newName: nextName }),
        '重命名 Value 失败',
        `已重命名为 ${nextName}`,
      );
      if (res) {
        if (hadLoaded) {
          setLoadedEntry(newKey, oldLoaded);
          deleteLoadedEntry(oldKey);
        }
        if (hadDraft) {
          setDraftEntry(newKey, oldDraft);
          deleteDraftEntry(oldKey);
        }
        setValues((prev) => prev.map((item) => (item.name === oldName ? { ...item, name: nextName } : item)));
        setSelectedName(nextName);
        setRenameOpen(false);
      }
    };

    const createValue = () => {
      const createdName = newName.trim();
      if (!createdName || busy) return;
      void run(
        () => rpc.call('valueSet', { storage: instance.storage, name: createdName, value: newBody }),
        '创建 Value 失败',
        `已创建 ${createdName}`,
      ).then((res) => {
        if (res) {
          const createdKey = keyOf(createdName);
          setLoadedEntry(createdKey, newBody);
          deleteDraftEntry(createdKey);
          setSelectedName(createdName);
          setNewOpen(false);
        }
      });
    };

    const handleEditorKeyDown = (e) => {
      if (isImeEvent(e)) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        void saveValue();
      }
    };

    return h(
      'div',
      { className: 'flex h-full min-h-0 overflow-hidden bg-canvas', 'data-slot': 'whistle-values' },
      h(
        'aside',
        { className: 'flex w-[244px] shrink-0 flex-col border-r border-border bg-sheet-inset/35 min-h-0' },
        h(
          'div',
          { className: 'flex shrink-0 flex-col gap-2 border-b border-border p-2.5' },
          h(
            'div',
            { className: 'flex items-center justify-between gap-1.5' },
            h('span', { className: 'text-xs font-medium text-foreground' }, `Values (${values.length})`),
            h(
              Button,
              {
                size: 'xs',
                variant: 'outline',
                onClick: () => {
                  setNewName('');
                  setNewBody('{\n  "ok": true\n}');
                  setNewOpen(true);
                },
              },
              h(Icon, { name: 'Plus', className: 'size-3' }),
              '新建 Value',
            ),
          ),
          h(Input, {
            value: query,
            onChange: (e) => setQuery(e.target.value),
            onKeyDown: (e) => {
              if (isImeEvent(e)) return;
              if (e.key === 'Escape' && query) {
                e.preventDefault();
                setQuery('');
              }
            },
            placeholder: '搜索 Value 名称…',
            className: 'text-xs',
          }),
        ),
        h(ErrorBanner, {
          message: listError,
          className: 'm-2 rounded-[var(--radius-sm)] border px-2.5 py-1.5 text-[11px]',
          onRetry: () => {
            setListError('');
            setReloadNonce((n) => n + 1);
          },
        }),
        h(
          'div',
          { className: 'flex flex-1 min-h-0 flex-col gap-1 overflow-y-auto p-2' },
          values.length === 0
            ? h('p', { className: 'px-2 py-4 text-center text-xs text-muted-foreground' }, '暂无 Value')
            : values.map((item) => {
                const isSelected = activeName === item.name;
                const itemKey = keyOf(item.name);
                const itemDirty =
                  draftMap[itemKey] !== undefined &&
                  loadedMap[itemKey] !== undefined &&
                  draftMap[itemKey] !== loadedMap[itemKey];
                return h(
                  'button',
                  {
                    key: item.name,
                    type: 'button',
                    onClick: () => setSelectedName(item.name),
                    className: cn(
                      'flex w-full cursor-pointer items-center justify-between gap-2 rounded-[var(--radius-md)] border px-2.5 py-2 text-left transition-none outline-none',
                      'focus-visible:[box-shadow:0_0_0_1px_var(--border-focus)]',
                      isSelected
                        ? 'border-surface-selected-border bg-surface-selected'
                        : 'border-transparent hover:bg-surface-hover',
                    ),
                  },
                  h(
                    'span',
                    { className: 'flex min-w-0 flex-1 items-center gap-1.5' },
                    h('span', { className: 'truncate font-mono text-xs font-medium text-foreground' }, item.name),
                    itemDirty
                      ? h('span', {
                          'aria-label': '未保存',
                          className: 'size-1.5 shrink-0 rounded-full bg-[var(--warning)]',
                        })
                      : null,
                  ),
                  h(
                    'span',
                    {
                      className:
                        'shrink-0 font-mono text-[length:var(--font-size-micro)] text-muted-foreground tabular-nums',
                    },
                    formatBytes(item.size),
                  ),
                );
              }),
        ),
      ),

      h(
        'section',
        { className: 'flex min-w-0 flex-1 flex-col min-h-0 overflow-hidden bg-canvas' },
        activeName
          ? h(
              React.Fragment,
              null,
              h(
                'div',
                { className: 'flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-4 py-2.5' },
                h('span', { className: 'font-mono text-sm font-semibold text-foreground' }, activeName),
                activeItem
                  ? h(Badge, { variant: 'outline', className: 'font-mono tabular-nums' }, formatBytes(activeItem.size))
                  : null,
                isDirty ? h(Badge, { variant: 'warning' }, '未保存') : null,
                h(
                  'div',
                  { className: 'ml-auto flex flex-wrap items-center gap-1.5' },
                  h(
                    Button,
                    { size: 'xs', variant: 'outline', onClick: () => void copyText(`{${activeName}}`, '规则引用语法') },
                    h(Icon, { name: 'Copy', className: 'size-3' }),
                    `复制 {${activeName}}`,
                  ),
                  h(Button, { size: 'xs', variant: 'outline', onClick: formatJson }, 'JSON 格式化'),
                  h(
                    Button,
                    {
                      size: 'xs',
                      variant: 'ghost',
                      onClick: () => {
                        setRenameTarget(activeName);
                        setRenameOpen(true);
                      },
                    },
                    h(Icon, { name: 'Pencil', className: 'size-3' }),
                    '重命名',
                  ),
                  h(
                    IconButton,
                    {
                      size: 'icon-sm',
                      variant: 'destructive-ghost',
                      title: `删除 ${activeName}`,
                      'aria-label': `删除 ${activeName}`,
                      onClick: () => setDeleteTarget(activeName),
                    },
                    h(Icon, { name: 'Trash', className: 'size-3.5' }),
                  ),
                  h(
                    Button,
                    { size: 'xs', variant: 'default', disabled: busy || !isDirty, onClick: () => void saveValue() },
                    h(Icon, { name: 'Save', className: 'size-3' }),
                    '保存',
                    h(Kbd, { className: 'ml-0.5 h-4 min-w-0 px-1 text-[10px]' }, '⌘S'),
                  ),
                ),
              ),
              h(ErrorBanner, {
                message: valueError ? `读取失败：${valueError}` : '',
                onRetry: () => {
                  setValueError('');
                  setReloadNonce((n) => n + 1);
                },
              }),
              h(
                'div',
                { className: 'flex min-h-0 flex-1 flex-col p-3.5', onKeyDown: handleEditorKeyDown },
                h(LineNumberEditor, {
                  value: editorValue,
                  ariaLabel: `编辑 Value ${activeName}`,
                  placeholder: '{\n  "ok": true\n}',
                  onChange: (e) => setDraftEntry(activeKey, e.target.value),
                }),
              ),
            )
          : h(
              'div',
              { className: 'flex flex-1 items-center justify-center p-6 text-xs text-muted-foreground' },
              '在左侧选择或新建 Value（可在规则中以 `resBody://{name}` 引用）。',
            ),
      ),

      h(
        Dialog,
        { open: newOpen, onOpenChange: setNewOpen },
        h(
          DialogContent,
          null,
          h(
            DialogHeader,
            null,
            h(DialogTitle, null, '新建 Value'),
            h(DialogDescription, null, '在 Whistle 规则里可通过 `{名称}` 引用该正文。'),
          ),
          h(
            'div',
            { className: 'flex flex-col gap-3' },
            h(
              Field,
              null,
              h(FieldLabel, null, '名称'),
              h(Input, {
                value: newName,
                onChange: (e) => setNewName(e.target.value),
                onKeyDown: (e) => {
                  if (isImeEvent(e)) return;
                  if (e.key === 'Enter' && !busy && newName.trim()) {
                    e.preventDefault();
                    createValue();
                  }
                },
                placeholder: '例如 mock-user.json',
                className: 'font-mono text-xs',
              }),
            ),
            h(
              Field,
              null,
              h(FieldLabel, null, '正文内容'),
              h(Textarea, {
                value: newBody,
                onChange: (e) => setNewBody(e.target.value),
                className: 'min-h-32 font-mono text-xs',
              }),
            ),
          ),
          h(
            DialogFooter,
            null,
            h(Button, { variant: 'ghost', onClick: () => setNewOpen(false) }, '取消'),
            h(Button, { disabled: busy || !newName.trim(), onClick: createValue }, '创建'),
          ),
        ),
      ),

      h(
        Dialog,
        { open: renameOpen, onOpenChange: setRenameOpen },
        h(
          DialogContent,
          null,
          h(DialogHeader, null, h(DialogTitle, null, `重命名 ${activeName}`)),
          h(
            Field,
            null,
            h(FieldLabel, null, '新名称'),
            h(Input, {
              value: renameTarget,
              onChange: (e) => setRenameTarget(e.target.value),
              onKeyDown: (e) => {
                if (isImeEvent(e)) return;
                if (e.key === 'Enter' && !busy && renameTarget.trim() && renameTarget.trim() !== activeName) {
                  e.preventDefault();
                  void renameValueItem();
                }
              },
              className: 'font-mono text-xs',
            }),
          ),
          h(
            DialogFooter,
            null,
            h(Button, { variant: 'ghost', onClick: () => setRenameOpen(false) }, '取消'),
            h(
              Button,
              {
                disabled: busy || !renameTarget.trim() || renameTarget.trim() === activeName,
                onClick: () => void renameValueItem(),
              },
              '确认重命名',
            ),
          ),
        ),
      ),

      h(ConfirmDialog, {
        open: Boolean(deleteTarget),
        onOpenChange: (open) => {
          if (!open) setDeleteTarget(null);
        },
        title: `删除 Value「${deleteTarget || ''}」`,
        description: '删除后引用该 Value 的规则将不再返回此正文。',
        confirmLabel: '删除',
        busy,
        onConfirm: async () => {
          if (!deleteTarget) return;
          const target = deleteTarget;
          const key = keyOf(target);
          const res = await run(
            () => rpc.call('valueRemove', { storage: instance.storage, name: target }),
            '删除 Value 失败',
            `已删除 ${target}`,
          );
          if (res) {
            deleteDraftEntry(key);
            deleteLoadedEntry(key);
          }
          setDeleteTarget(null);
        },
      }),
    );
  }

  return { ValuesTab };
}
