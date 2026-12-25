/**
 * 全屏工作台 Presets 预设编排子标签（场景切换 / 参数编辑脏态守卫 / 显式错误重试 / 导入导出）。
 * 无构建纯浏览器 ESM：严禁 JSX、TS 语法、CSS import 或裸 npm 包。
 */
export function createPresetsTab(ctx) {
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
    Empty,
    EmptyDescription,
    EmptyHeader,
    EmptyMedia,
    EmptyTitle,
    Field,
    FieldLabel,
    Icon,
    IconButton,
    Input,
    Switch,
    Textarea,
    cardSurfaceClass,
    cn,
    SCENARIO_LIST,
    errorMessage,
    notifySuccess,
    notifyError,
    notifyInfo,
    copyText,
    isImeEvent,
    createDirtyGuard,
    DirtyGuardDialog,
    ErrorBanner,
    ConfirmDialog,
  } = ctx;
  const { useEffect, useState } = React;

  function PresetsTab({ instance, busy, run, signalTick, onDirtyChange }) {
    const [presets, setPresets] = useState([]);
    const [listError, setListError] = useState('');
    const [profile, setProfile] = useState(null);
    const [profileError, setProfileError] = useState('');
    const [selectedId, setSelectedId] = useState('');
    const [definition, setDefinition] = useState(null);
    const [detailError, setDetailError] = useState('');
    const [revision, setRevision] = useState(null);
    const [variables, setVariables] = useState({});
    const [layers, setLayers] = useState({});
    const [localUrl, setLocalUrl] = useState('');
    const [formDirty, setFormDirty] = useState(false);
    const [preview, setPreview] = useState(null);
    const [importOpen, setImportOpen] = useState(false);
    const [importId, setImportId] = useState('');
    const [importTitle, setImportTitle] = useState('');
    const [importText, setImportText] = useState('');
    const [exportText, setExportText] = useState(null);
    const [deleteTarget, setDeleteTarget] = useState(null);
    const [clearProfileOpen, setClearProfileOpen] = useState(false);
    const [reloadNonce, setReloadNonce] = useState(0);
    const [dirtyGuard] = useState(() =>
      createDirtyGuard('当前预设参数存在未应用的修改，切换后将丢失调整，确定离开吗？'),
    );

    useEffect(() => {
      dirtyGuard.setDirty(formDirty);
      onDirtyChange?.(formDirty);
    }, [dirtyGuard, formDirty, onDirtyChange]);
    useEffect(
      () => () => {
        dirtyGuard.setDirty(false);
        onDirtyChange?.(false);
      },
      [dirtyGuard, onDirtyChange],
    );

    useEffect(() => {
      let cancelled = false;
      rpc
        .call('presetList')
        .then((res) => {
          if (cancelled) return;
          setPresets(Array.isArray(res?.presets) ? res.presets : []);
          setListError('');
        })
        .catch((err) => {
          if (!cancelled) {
            setPresets([]);
            setListError(errorMessage(err));
          }
        });
      return () => {
        cancelled = true;
      };
    }, [signalTick, reloadNonce]);

    useEffect(() => {
      if (!instance?.storage) return undefined;
      let cancelled = false;
      rpc
        .call('profileGet', { storage: instance.storage })
        .then((res) => {
          if (cancelled) return;
          setProfile(res?.profile ?? null);
          setProfileError('');
        })
        .catch((err) => {
          if (!cancelled) {
            setProfile(null);
            setProfileError(errorMessage(err));
          }
        });
      return () => {
        cancelled = true;
      };
    }, [instance?.storage, signalTick, reloadNonce]);

    const activePresetId = presets.some((p) => p.id === selectedId)
      ? selectedId
      : (presets.find((p) => p.id === profile?.presetId)?.id ?? presets[0]?.id ?? '');

    useEffect(() => {
      if (!activePresetId) return undefined;
      let cancelled = false;
      rpc
        .call('presetGet', { id: activePresetId })
        .then((res) => {
          if (cancelled) return;
          const def = res.definition;
          setDefinition(def);
          setRevision(res.revision);
          setDetailError('');
          const nextVars = {};
          for (const [k, d] of Object.entries(def?.variables ?? {})) {
            nextVars[k] = d.default ?? '';
          }
          setVariables(nextVars);
          const nextLayers = {};
          for (const layer of def?.layers ?? []) {
            nextLayers[layer.id] = layer.enabled !== false;
          }
          setLayers(nextLayers);
          setLocalUrl('');
          setFormDirty(false);
          setPreview(null);
        })
        .catch((err) => {
          if (!cancelled) {
            setDefinition(null);
            setDetailError(errorMessage(err));
          }
        });
      return () => {
        cancelled = true;
      };
    }, [activePresetId, reloadNonce]);

    const selectPreset = (presetId) => {
      if (presetId === activePresetId) return;
      dirtyGuard.run(() => {
        setFormDirty(false);
        setSelectedId(presetId);
      });
    };

    const doPreview = async (scenarioOverride) => {
      if (!activePresetId) return null;
      try {
        const res = await rpc.call('presetPreview', {
          storage: instance.storage,
          id: activePresetId,
          variables,
          ...(localUrl.trim() ? { localUrl: localUrl.trim() } : {}),
          ...(scenarioOverride ? { scenario: scenarioOverride } : { layers }),
        });
        setPreview(res);
        return res;
      } catch (err) {
        notifyError('预设预览失败', err);
        return null;
      }
    };

    const doApply = async (scenarioOverride) => {
      if (!instance.alive) {
        notifyError('无法应用预设', '请先启动实例');
        return;
      }
      let currentPreview = preview;
      if (!currentPreview || scenarioOverride) {
        currentPreview = await doPreview(scenarioOverride);
      }
      if (!currentPreview) return;
      if ((currentPreview.errors?.length ?? 0) > 0) {
        notifyError('预设校验未通过，无法应用', currentPreview.errors.map((e) => e.message).join('；'));
        return;
      }
      const applied = await run(
        () =>
          rpc.call('presetApply', {
            storage: instance.storage,
            id: activePresetId,
            revision,
            variables,
            ...(localUrl.trim() ? { localUrl: localUrl.trim() } : {}),
            ...(scenarioOverride ? { scenario: scenarioOverride } : { layers }),
            expectedHash: currentPreview.hash,
            allowWarnings: true,
          }),
        '应用预设失败',
        '预设已应用到实例',
        `${currentPreview.lineCount} 行 · ${currentPreview.hash.slice(0, 10)}`,
      );
      if (applied) setFormDirty(false);
    };

    const doImportSave = async () => {
      if (!importText.trim()) return;
      const res = await run(async () => {
        const imported = await rpc.call('presetImport', {
          text: importText,
          id: importId.trim() || undefined,
          title: importTitle.trim() || undefined,
        });
        if (!imported.ok) {
          throw new Error(imported.errors?.map((e) => e.message).join('; ') || '导入失败');
        }
        const def = { ...imported.draft };
        delete def.draft;
        return rpc.call('presetSave', { definition: def });
      }, '导入规则为预设失败');
      if (res?.presetId) {
        setFormDirty(false);
        setSelectedId(res.presetId);
        setImportOpen(false);
        notifySuccess('已保存为预设', `${res.presetId} · r${res.revision}`);
      }
    };

    const doImportFromCurrentRule = async () => {
      try {
        const res = await rpc.call('ruleGet', { storage: instance.storage, name: 'warren' });
        if (res?.rule?.data) {
          setImportText(res.rule.data);
          notifyInfo('已读取当前实例 warren 规则组');
        } else {
          notifyInfo('当前实例暂无 warren 规则组');
        }
      } catch (err) {
        notifyError('读取当前规则失败', err);
      }
    };

    const retryAll = () => {
      setListError('');
      setDetailError('');
      setProfileError('');
      setReloadNonce((n) => n + 1);
    };

    const handleImportInputKeyDown = (e) => {
      if (isImeEvent(e)) return;
      if (e.key === 'Enter' && !busy && importText.trim()) {
        e.preventDefault();
        void doImportSave();
      }
    };

    const renderImportInput = (label, value, onChange, placeholder) =>
      h(
        Field,
        null,
        h(FieldLabel, null, label),
        h(Input, { value, onChange, onKeyDown: handleImportInputKeyDown, placeholder }),
      );

    return h(
      'div',
      { className: 'flex h-full min-h-0 flex-col overflow-hidden bg-canvas', 'data-slot': 'whistle-presets' },
      h(
        'div',
        { className: 'flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-4 py-2.5 text-xs' },
        h(
          'div',
          { className: 'flex flex-wrap items-center gap-1.5' },
          h('span', { className: 'font-medium text-muted-foreground' }, '一键场景切换：'),
          ...SCENARIO_LIST.map((sc) =>
            h(
              Button,
              {
                key: sc.id,
                size: 'xs',
                variant: 'outline',
                disabled: busy || !instance.alive || !activePresetId,
                title: sc.desc,
                onClick: () => void doApply(sc.id),
              },
              sc.label,
            ),
          ),
        ),
        profile
          ? h(
              'div',
              { className: 'ml-auto flex items-center gap-2' },
              h(
                Badge,
                { variant: 'success', className: 'font-mono text-[11px]' },
                `已应用 ${profile.presetId} r${profile.revision}`,
              ),
              h(
                Button,
                { size: 'xs', variant: 'ghost', disabled: busy, onClick: () => setClearProfileOpen(true) },
                '清除记录',
              ),
            )
          : null,
        h(
          Button,
          {
            size: 'xs',
            className: profile ? '' : 'ml-auto',
            onClick: () => {
              setImportId('');
              setImportTitle('');
              setImportText('');
              setImportOpen(true);
            },
          },
          h(Icon, { name: 'Plus', className: 'size-3' }),
          '导入规则为预设',
        ),
      ),

      h(ErrorBanner, {
        dataSlot: 'whistle-presets-error',
        message: listError
          ? `加载预设列表失败：${listError}`
          : profileError
            ? `读取预设应用状态失败：${profileError}`
            : '',
        onRetry: retryAll,
      }),

      listError && presets.length === 0
        ? h(
            'div',
            { className: 'flex flex-1 items-center justify-center p-6 text-xs text-muted-foreground' },
            '请点击上方「重试」重新加载预设列表。',
          )
        : presets.length === 0
          ? h(
              'div',
              { className: 'flex flex-1 items-center justify-center p-6' },
              h(
                'div',
                { className: cn(cardSurfaceClass, 'max-w-md p-6') },
                h(
                  Empty,
                  null,
                  h(
                    EmptyHeader,
                    null,
                    h(EmptyMedia, { variant: 'icon' }, h(Icon, { name: 'Sliders' })),
                    h(EmptyTitle, null, '还没有已保存的预设'),
                    h(
                      EmptyDescription,
                      null,
                      '点击上方「导入规则为预设」，把现有 Whistle 规则导入为可按场景切换的结构化预设。',
                    ),
                  ),
                ),
              ),
            )
          : h(
              'div',
              { className: 'flex min-h-0 flex-1 overflow-hidden' },
              h(
                'aside',
                {
                  className:
                    'flex w-[244px] shrink-0 flex-col gap-1 border-r border-border bg-sheet-inset/35 min-h-0 overflow-y-auto p-2',
                },
                ...presets.map((preset) => {
                  const isSelected = activePresetId === preset.id;
                  return h(
                    'div',
                    {
                      key: preset.id,
                      className: cn(
                        'group/preset-row flex items-center gap-1.5 rounded-[var(--radius-md)] border px-2.5 py-2 transition-none',
                        isSelected
                          ? 'border-surface-selected-border bg-surface-selected'
                          : 'border-transparent hover:bg-surface-hover',
                      ),
                    },
                    h(
                      'button',
                      {
                        type: 'button',
                        onClick: () => selectPreset(preset.id),
                        className:
                          'flex min-w-0 flex-1 cursor-pointer flex-col gap-0.5 text-left outline-none focus-visible:[box-shadow:0_0_0_1px_var(--border-focus)]',
                      },
                      h('span', { className: 'truncate text-xs font-medium text-foreground' }, preset.name),
                      h(
                        'span',
                        {
                          className:
                            'truncate font-mono text-[length:var(--font-size-micro)] text-muted-foreground tabular-nums',
                        },
                        `${preset.id} · r${preset.revision}`,
                      ),
                    ),
                    h(
                      'div',
                      {
                        className: cn(
                          'flex shrink-0 items-center gap-0.5 transition-opacity',
                          isSelected
                            ? 'opacity-100'
                            : 'opacity-0 group-hover/preset-row:opacity-100 focus-within:opacity-100',
                        ),
                      },
                      h(
                        IconButton,
                        {
                          size: 'icon-xs',
                          variant: 'ghost',
                          title: '导出 JSON',
                          'aria-label': `导出预设 ${preset.name}`,
                          onClick: () =>
                            void rpc
                              .call('presetExport', { id: preset.id })
                              .then((res) => setExportText(JSON.stringify(res.definition, null, 2)))
                              .catch((err) => notifyError('导出预设失败', err)),
                        },
                        h(Icon, { name: 'Download', className: 'size-3' }),
                      ),
                      h(
                        IconButton,
                        {
                          size: 'icon-xs',
                          variant: 'destructive-ghost',
                          title: '删除预设',
                          'aria-label': `删除预设 ${preset.name}`,
                          onClick: () => setDeleteTarget(preset.id),
                        },
                        h(Icon, { name: 'Trash', className: 'size-3' }),
                      ),
                    ),
                  );
                }),
              ),

              h(
                'section',
                { className: 'flex min-w-0 flex-1 flex-col gap-3 overflow-y-auto bg-canvas p-4 text-xs' },
                detailError
                  ? h(ErrorBanner, {
                      message: `读取预设详情失败：${detailError}`,
                      className: 'rounded-[var(--radius-md)] border px-3.5 py-2.5',
                      onRetry: retryAll,
                    })
                  : definition
                    ? h(
                        React.Fragment,
                        null,
                        h(
                          'div',
                          { className: 'flex flex-wrap items-center gap-2' },
                          h('span', { className: 'text-sm font-semibold text-foreground' }, definition.name),
                          h(Badge, { variant: 'outline', className: 'font-mono' }, `${definition.id} · r${revision}`),
                          formDirty ? h(Badge, { variant: 'warning' }, '未应用修改') : null,
                          h(
                            'div',
                            { className: 'ml-auto flex items-center gap-1.5' },
                            h(Button, { size: 'xs', variant: 'outline', onClick: () => void doPreview() }, '预览合成'),
                            h(
                              Button,
                              {
                                size: 'xs',
                                variant: 'default',
                                disabled: busy || !instance.alive,
                                onClick: () => void doApply(),
                              },
                              '应用到当前实例',
                            ),
                          ),
                        ),
                        h(
                          'div',
                          { className: cn(cardSurfaceClass, 'flex flex-col gap-3 p-3.5') },
                          h(
                            Field,
                            null,
                            h(FieldLabel, null, '本地服务地址（可选，自动提取端口）'),
                            h(Input, {
                              value: localUrl,
                              onChange: (e) => {
                                setLocalUrl(e.target.value);
                                setFormDirty(true);
                                setPreview(null);
                              },
                              placeholder: 'http://127.0.0.1:5173',
                              className: 'font-mono text-xs',
                            }),
                          ),
                          Object.keys(definition.variables || {}).length > 0
                            ? h(
                                'div',
                                { className: 'grid grid-cols-1 gap-2.5 sm:grid-cols-2' },
                                ...Object.entries(definition.variables).map(([key, desc]) =>
                                  h(
                                    Field,
                                    { key },
                                    h(FieldLabel, null, `${desc.label || key}${desc.required ? ' *' : ''}`),
                                    h(Input, {
                                      value: String(variables[key] ?? ''),
                                      onChange: (e) => {
                                        setVariables({ ...variables, [key]: e.target.value });
                                        setFormDirty(true);
                                        setPreview(null);
                                      },
                                      className: 'font-mono text-xs',
                                    }),
                                  ),
                                ),
                              )
                            : null,
                        ),
                        h(
                          'div',
                          { className: cn(cardSurfaceClass, 'flex flex-col gap-2.5 p-3.5') },
                          h(
                            'span',
                            { className: 'font-medium text-foreground' },
                            `规则层 (${(definition.layers || []).length})`,
                          ),
                          h(
                            'div',
                            { className: 'grid grid-cols-1 gap-2 sm:grid-cols-2' },
                            ...(definition.layers || []).map((layer) =>
                              h(
                                'label',
                                {
                                  key: layer.id,
                                  className:
                                    'flex items-center justify-between gap-2 rounded-[var(--radius-md)] border border-border bg-sheet-inset px-3 py-2 text-xs',
                                },
                                h(
                                  'span',
                                  { className: 'truncate font-mono text-foreground' },
                                  `${layer.id} (${layer.kind})`,
                                ),
                                h(Switch, {
                                  size: 'sm',
                                  checked: Boolean(layers[layer.id]),
                                  onCheckedChange: (checked) => {
                                    setLayers({ ...layers, [layer.id]: Boolean(checked) });
                                    setFormDirty(true);
                                    setPreview(null);
                                  },
                                }),
                              ),
                            ),
                          ),
                        ),
                        preview
                          ? h(
                              'div',
                              { className: cn(cardSurfaceClass, 'flex flex-col gap-2 p-3.5') },
                              h(
                                'div',
                                { className: 'flex items-center justify-between' },
                                h(
                                  'span',
                                  { className: 'font-medium text-foreground tabular-nums' },
                                  `预览结果：${preview.lineCount} 行 · ${preview.charCount} 字符`,
                                ),
                                h(
                                  'span',
                                  { className: 'font-mono text-[11px] text-muted-foreground' },
                                  preview.hash.slice(0, 12),
                                ),
                              ),
                              ...(preview.errors || []).map((e, i) =>
                                h(
                                  'p',
                                  { key: `pe-${i}-${e.message}`, className: 'text-[var(--danger-text)]' },
                                  e.message,
                                ),
                              ),
                              ...(preview.warnings || []).map((w, i) =>
                                h(
                                  'p',
                                  { key: `pw-${i}-${w.message}`, className: 'text-[var(--warning-text)]' },
                                  w.message,
                                ),
                              ),
                              h(
                                'pre',
                                {
                                  className:
                                    'max-h-60 overflow-auto rounded-[var(--radius-md)] border border-border bg-sheet-inset p-3 font-mono text-[11px] leading-[1.6] text-foreground',
                                },
                                preview.rules || '# (空规则)',
                              ),
                            )
                          : null,
                      )
                    : null,
              ),
            ),

      h(
        Dialog,
        { open: importOpen, onOpenChange: setImportOpen },
        h(
          DialogContent,
          null,
          h(
            DialogHeader,
            null,
            h(DialogTitle, null, '导入规则为预设'),
            h(
              DialogDescription,
              null,
              '支持粘贴 Whistle 规则文本或从当前实例 warren 组读取，自动分层保存为可切换预设。',
            ),
          ),
          h(
            'div',
            { className: 'flex flex-col gap-3' },
            h(
              'div',
              { className: 'grid grid-cols-2 gap-2' },
              renderImportInput('预设 ID（可选）', importId, (e) => setImportId(e.target.value), 'my-project'),
              renderImportInput('预设名称（可选）', importTitle, (e) => setImportTitle(e.target.value), '项目代理预设'),
            ),
            h(
              Field,
              null,
              h(
                'div',
                { className: 'flex items-center justify-between' },
                h(FieldLabel, null, '规则文本'),
                instance.alive
                  ? h(
                      Button,
                      { size: 'xs', variant: 'ghost', onClick: () => void doImportFromCurrentRule() },
                      '读取 warren 规则组',
                    )
                  : null,
              ),
              h(Textarea, {
                value: importText,
                onChange: (e) => setImportText(e.target.value),
                placeholder: '粘贴 Whistle 规则文本…',
                className: 'min-h-36 font-mono text-xs',
              }),
            ),
          ),
          h(
            DialogFooter,
            null,
            h(Button, { variant: 'ghost', onClick: () => setImportOpen(false) }, '取消'),
            h(Button, { disabled: busy || !importText.trim(), onClick: () => void doImportSave() }, '导入并保存'),
          ),
        ),
      ),

      h(
        Dialog,
        { open: Boolean(exportText), onOpenChange: (o) => !o && setExportText(null) },
        h(
          DialogContent,
          null,
          h(DialogHeader, null, h(DialogTitle, null, '预设 JSON 定义')),
          h(
            'pre',
            {
              className:
                'max-h-72 overflow-auto rounded-[var(--radius-md)] border border-border bg-sheet-inset p-3 font-mono text-[11px] leading-[1.6]',
            },
            exportText || '',
          ),
          h(
            DialogFooter,
            null,
            h(Button, { variant: 'outline', onClick: () => void copyText(exportText || '', '预设 JSON') }, '复制 JSON'),
            h(Button, { onClick: () => setExportText(null) }, '关闭'),
          ),
        ),
      ),

      h(DirtyGuardDialog, { guard: dirtyGuard }),

      h(ConfirmDialog, {
        open: clearProfileOpen,
        onOpenChange: setClearProfileOpen,
        title: '清除预设应用记录',
        description: '将移除该实例的预设来源记录（不会删除当前已写入 Whistle 的规则文本）。',
        confirmLabel: '确认清除',
        busy,
        onConfirm: async () => {
          await run(
            () => rpc.call('profileClear', { storage: instance.storage }),
            '清除 Profile 记录失败',
            '已清除预设应用记录',
          );
          setClearProfileOpen(false);
        },
      }),

      h(ConfirmDialog, {
        open: Boolean(deleteTarget),
        onOpenChange: (o) => !o && setDeleteTarget(null),
        title: `删除预设「${deleteTarget || ''}」`,
        description: '删除后不可恢复，已写入实例的规则文本不会自动删改。',
        confirmLabel: '删除',
        busy,
        onConfirm: async () => {
          if (!deleteTarget) return;
          await run(() => rpc.call('presetDelete', { id: deleteTarget }), '删除预设失败', `已删除预设 ${deleteTarget}`);
          setDeleteTarget(null);
        },
      }),
    );
  }

  return { PresetsTab };
}
