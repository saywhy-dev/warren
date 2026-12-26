/**
 * 表单、焦点、键盘组合与文件上传动作：fill / selectOption / setChecked / focus / press / setInputFiles。
 */
import type {
  ActionReceipt,
  FillOptions,
  FillWarning,
  PressOptions,
  SelectValue,
  TargetInput,
} from '../../shared/types.ts';
import { ignoreExpectedCleanupError } from '../../shared/expected-error.ts';
import { abortableSleep, activeCallSignal, throwIfCallCancelled, type PageContext } from './ctx.ts';
import { checkActionable, requiredStates, runAction } from './actionability.ts';
import { dispatchMouseClick, emitVisualAction, tname } from './actions.ts';
import { FILL_ASSIGN_JS, FILL_PREPARE_JS } from './dom-scripts.ts';
import {
  ensureFillCenterVisible,
  executeGuardedFillInput,
  fillSegmentedSecretCells,
  resolveFillControl,
  snapshotPreFocusInputMeta,
  tryFillGridCell,
  verifyFillReadback,
  verifySecretLength,
  type FillOutcome,
} from './form-fill-helpers.ts';
import { richErr } from './errors.ts';
import {
  inspectAuthoritativeFrame,
  isNodeInSandboxedFrame,
  resolveNodeFrameId,
  sandboxDeniedError,
} from './frame-security.ts';
import { keyEvents } from './input.ts';
import { boxCenter, boxPointAndRect, boxRect, frameOffsetFor } from './locator.ts';
import { heldModifiers } from './mouse-state.ts';
import { assertNoDialog, evalOnNode, nodeIdFor, resolveTarget, scrollIntoView } from './page-helpers.ts';
import { checkInputFiles } from './policy.ts';

/** 将 `SelectValue` 归一化为要依次匹配的字符串标签列表（供 ARIA 单选/多选 chip 共用）。 */
export function normalizeAriaSelectWants(value: SelectValue): string[] {
  if (value === null) return [];
  const list = Array.isArray(value) ? value : [value];
  const out: string[] = [];
  for (const item of list) {
    const label =
      typeof item === 'string'
        ? item
        : item && typeof item === 'object'
          ? (item.label ?? item.value ?? (item.index !== undefined ? String(item.index) : ''))
          : '';
    const trimmed = String(label ?? '').trim();
    if (trimmed) out.push(trimmed);
  }
  return out;
}

/** 针对一组可见 ARIA 选项执行安全匹配：精确优先；无精确匹配时仅当子串唯一命中才选，命中 >=2 报歧义不盲点。 */
export function matchAriaOption<T extends { label: string; value: string; disabled?: boolean }>(
  options: readonly T[],
  wanted: string,
): { status: 'hit'; option: T } | { status: 'not_found' } | { status: 'ambiguous'; matches: T[] } {
  const needle = wanted.trim().toLowerCase();
  const exact = options.filter(
    (o) => o.label.trim().toLowerCase() === needle || o.value.trim().toLowerCase() === needle,
  );
  if (exact.length === 1) return { status: 'hit', option: exact[0]! };
  if (exact.length > 1) return { status: 'ambiguous', matches: exact };

  const partial = options.filter(
    (o) => o.label.trim().toLowerCase().includes(needle) || o.value.trim().toLowerCase().includes(needle),
  );
  if (partial.length === 1) return { status: 'hit', option: partial[0]! };
  if (partial.length > 1) return { status: 'ambiguous', matches: partial };
  return { status: 'not_found' };
}

async function waitForReadOnlyUnlock(ctx: PageContext, nodeId: number, sessionId?: string): Promise<void> {
  // 兼容 readonly onfocus="this.removeAttribute('readonly')"：若已获焦且仍 readonly，先走一次原生 blur→focus（零属性篡改）
  await abortableSleep(40);
  const unlocked = await evalOnNode(
    ctx,
    nodeId,
    `(el) => new Promise((resolve) => {
      const check = () => !el.readOnly && el.getAttribute?.('aria-readonly') !== 'true';
      if (check()) { resolve(true); return; }
      const doc = el.ownerDocument || document;
      if (doc.activeElement === el && typeof el.blur === 'function' && typeof el.focus === 'function') {
        el.blur();
        el.focus();
      }
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => resolve(check()));
      else resolve(check());
    })`,
    sessionId,
  ).catch((err: unknown) => {
    console.warn('[browser:fill:readOnlyUnlock] probe failed:', err instanceof Error ? err.message : String(err));
    return false;
  });
  if (unlocked !== true) {
    throw richErr('TARGET_NOT_FILLABLE', 'readOnly 防自动填充输入框在聚焦后仍为只读状态');
  }
}

async function assertFillBaselineFrame(
  ctx: PageContext,
  backendNodeId: number,
  sessionId: string | undefined,
  opts: FillOptions,
  isRequestedSecret: boolean,
) {
  const needsFrameCheck = Boolean(
    isRequestedSecret ||
    opts.forbidSandboxFrame ||
    opts.expectedFrameId ||
    opts.expectedFrameOrigin ||
    opts.expectedLoaderId,
  );
  if (!needsFrameCheck) return null;
  const nodeFrameId = await resolveNodeFrameId(ctx, backendNodeId, sessionId);
  const baselineFrame = await inspectAuthoritativeFrame(ctx, sessionId, nodeFrameId ?? opts.expectedFrameId);
  if (!baselineFrame) {
    throw richErr('PATH_DENIED', '无法获取目标帧权威元数据（fail-closed 拦截）');
  }
  if (baselineFrame.isSandboxed && (isRequestedSecret || opts.forbidSandboxFrame)) {
    throw sandboxDeniedError();
  }
  if (opts.expectedFrameId && baselineFrame.frameId !== opts.expectedFrameId) {
    throw richErr('PATH_DENIED', '目标帧 ID 与期望不一致（TOCTOU 拦截），已中止输入');
  }
  if (opts.expectedFrameOrigin && baselineFrame.securityOrigin !== opts.expectedFrameOrigin) {
    throw richErr('PATH_DENIED', '目标帧来源与期望不一致（TOCTOU 拦截），已中止输入');
  }
  if (opts.expectedLoaderId && baselineFrame.loaderId && baselineFrame.loaderId !== opts.expectedLoaderId) {
    throw richErr('PATH_DENIED', '目标文档 loaderId 已变化（TOCTOU 拦截），已中止输入');
  }
  return baselineFrame;
}

async function assertNodeSandboxBeforeFocus(
  ctx: PageContext,
  nodeId: number,
  sessionId: string | undefined,
  baselineFrame: { isSubframe: boolean; ownerChainVerified: boolean } | null,
): Promise<void> {
  const nodeSandboxed = await isNodeInSandboxedFrame(ctx, nodeId, sessionId);
  if (nodeSandboxed === true) throw sandboxDeniedError();
  if (
    baselineFrame?.isSubframe &&
    !baselineFrame.ownerChainVerified &&
    (sessionId !== undefined || nodeSandboxed !== false)
  ) {
    throw richErr('PATH_DENIED', '无法证实目标子帧不含 sandbox（fail-closed 拦截）');
  }
}

export async function fill(
  ctx: PageContext,
  target: TargetInput,
  value: string,
  opts: FillOptions = {},
): Promise<
  {
    ok: true;
    warning?: FillWarning;
    focusMoved?: boolean;
    cellChange?: { before: string; after: string };
  } & ActionReceipt
> {
  assertNoDialog(ctx);
  const since = Date.now();
  return runAction({
    name: `fill ${tname(target)}`,
    timeoutMs: opts.timeoutMs,
    attempt: async (retry) => {
      const isRequestedSecret = Boolean(opts.isSecret);
      if (isRequestedSecret && opts.segmentedTargets && opts.segmentedTargets.length >= 4) {
        const segRes = await fillSegmentedSecretCells(
          ctx,
          opts.segmentedTargets,
          value,
          opts.clearFirst !== false,
          (t) => resolveTarget(ctx, t),
          opts.expectedFrameId,
          opts.expectedFrameOrigin,
          opts.expectedLoaderId,
        );
        return { ...segRes, ...ctx.pending.receiptSince(since) };
      }

      const { backendNodeId: initialBackendId, sessionId } = await resolveTarget(ctx, target);
      const backendNodeId = await resolveFillControl(ctx, initialBackendId, sessionId);
      const baselineFrame = await assertFillBaselineFrame(ctx, backendNodeId, sessionId, opts, isRequestedSecret);

      await scrollIntoView(ctx, backendNodeId, retry, sessionId);
      // 若目标是尚未展开编辑器的 DataGrid 单元格（非秘密填值时才走单元格激活协议，F-09）
      if (!isRequestedSecret && backendNodeId === initialBackendId) {
        const maybeNodeId = await nodeIdFor(ctx, backendNodeId, sessionId).catch((err: unknown) => {
          ignoreExpectedCleanupError(err, 'cdp-node-gone', { context: 'browser:fill:gridNodeId' });
          return 0;
        });
        if (maybeNodeId) {
          const gridResult = await tryFillGridCell(ctx, backendNodeId, maybeNodeId, value, since, sessionId);
          if (gridResult) {
            ctx.onEditDirty?.();
            return gridResult;
          }
        }
      }
      if (!opts.readOnlyAntiAutofill) {
        await checkActionable(ctx, backendNodeId, requiredStates('fill'), sessionId);
      } else {
        await checkActionable(ctx, backendNodeId, ['visible', 'stable', 'enabled'], sessionId);
      }
      await ensureFillCenterVisible(ctx, backendNodeId, sessionId);
      const fillRect = await boxRect(ctx, backendNodeId, sessionId).catch((err: unknown) => {
        ignoreExpectedCleanupError(err, 'cdp-node-gone', { context: 'browser:fill:boxRect' });
        return undefined;
      });
      if (fillRect) {
        // 严禁把填进去的 value 放进 label，避免密码/凭据明文出现在遮罩层
        emitVisualAction(
          ctx,
          'fill',
          fillRect.x + fillRect.width / 2,
          fillRect.y + fillRect.height / 2,
          fillRect,
          `fill ${tname(target)}`,
        );
      }
      const nodeId = await nodeIdFor(ctx, backendNodeId, sessionId);
      if (isRequestedSecret || opts.forbidSandboxFrame) {
        await assertNodeSandboxBeforeFocus(ctx, nodeId, sessionId, baselineFrame);
      }
      const preFocusMeta = await snapshotPreFocusInputMeta(ctx, nodeId, sessionId);
      await ctx
        .sendOn(sessionId, 'DOM.focus', { nodeId })
        .catch((err: unknown) => ignoreExpectedCleanupError(err, 'cdp-node-gone', { context: 'browser:fill:focus' }));

      if (opts.readOnlyAntiAutofill) {
        await waitForReadOnlyUnlock(ctx, nodeId, sessionId);
      }

      const clearFirst = opts.clearFirst !== false;
      const numberInvalid = !isRequestedSecret && value.trim() !== '' && Number.isNaN(Number(value.trim()));
      const outcome = (await evalOnNode(ctx, nodeId, FILL_PREPARE_JS, sessionId, [
        clearFirst,
        numberInvalid,
        isRequestedSecret,
      ])) as FillOutcome | null;
      if (outcome?.status === 'error') throw richErr('TARGET_NOT_FILLABLE', outcome.message ?? 'fill 失败');
      if (outcome?.status === 'assign') {
        const assigned = (await evalOnNode(ctx, nodeId, FILL_ASSIGN_JS, sessionId, [value])) as {
          status: 'done' | 'error';
          message?: string;
        } | null;
        if (assigned?.status === 'error') throw richErr('TARGET_NOT_FILLABLE', assigned.message ?? 'fill 失败');
        outcome.status = 'done';
      }
      const { isSecretFill } = await executeGuardedFillInput({
        ctx,
        nodeId,
        backendNodeId,
        sessionId,
        value,
        clearFirst,
        isRequestedSecret,
        preFocusMeta,
        outcome,
        baselineFrame,
        expected: {
          frameId: opts.expectedFrameId,
          frameOrigin: opts.expectedFrameOrigin,
          loaderId: opts.expectedLoaderId,
        },
        resolveFallbackBaseline: () =>
          assertFillBaselineFrame(ctx, backendNodeId, sessionId, { ...opts, forbidSandboxFrame: true }, true),
      });

      const readback =
        outcome?.status === 'done'
          ? { focusMoved: false }
          : isSecretFill
            ? await verifySecretLength(ctx, nodeId, value.length, outcome, sessionId)
            : await verifyFillReadback(ctx, nodeId, value, outcome, sessionId);

      if (opts.submit) {
        const [enterDown, enterUp] = keyEvents('Enter');
        await ctx.sendInput('Input.dispatchKeyEvent', enterDown!);
        await ctx.sendInput('Input.dispatchKeyEvent', enterUp!);
      }

      ctx.onEditDirty?.();
      return {
        ok: true,
        ...(readback.warning ? { warning: readback.warning } : {}),
        ...(readback.focusMoved ? { focusMoved: readback.focusMoved } : {}),
        ...ctx.pending.receiptSince(since),
      };
    },
  });
}

/**
 * 选择下拉选项：同时支持原生 `<select>`（含 `option.disabled` 校验与 `availableOptions` 反馈）
 * 和现代 SPA 自定义 ARIA `combobox` / `listbox`。
 */
export async function selectOption(
  ctx: PageContext,
  target: TargetInput,
  value: SelectValue,
  opts: { timeoutMs?: number; by?: 'auto' | 'value' | 'label' | 'index' } = {},
): Promise<{ selected: string[]; kind?: 'native' | 'aria' } & ActionReceipt> {
  assertNoDialog(ctx);
  const since = Date.now();
  const byMode = opts.by ?? 'auto';
  return runAction({
    name: `selectOption ${tname(target)}`,
    timeoutMs: opts.timeoutMs,
    attempt: async (retry) => {
      const { backendNodeId, sessionId } = await resolveTarget(ctx, target);
      await scrollIntoView(ctx, backendNodeId, retry, sessionId);
      await checkActionable(ctx, backendNodeId, requiredStates('selectOption'), sessionId);
      const selectRect = await boxRect(ctx, backendNodeId, sessionId).catch((err: unknown) => {
        ignoreExpectedCleanupError(err, 'cdp-node-gone', { context: 'browser:selectOption:boxRect' });
        return undefined;
      });
      if (selectRect) {
        emitVisualAction(
          ctx,
          'select',
          selectRect.x + selectRect.width / 2,
          selectRect.y + selectRect.height / 2,
          selectRect,
          `select ${tname(target)}`,
        );
      }
      const nodeId = await nodeIdFor(ctx, backendNodeId, sessionId);

      // 先判定元素是原生 <select> 还是 ARIA combobox/listbox
      const inspect = (await evalOnNode(
        ctx,
        nodeId,
        `(el) => {
          const isNative = el instanceof HTMLSelectElement;
          const role = (el.getAttribute && el.getAttribute('role') || '').toLowerCase();
          return { isNative, role, isAria: role === 'combobox' || role === 'listbox' || el.getAttribute?.('aria-haspopup') === 'listbox' };
        }`,
        sessionId,
      )) as { isNative: boolean; role: string; isAria: boolean } | null;

      if (inspect?.isNative) {
        const res = (await evalOnNode(
          ctx,
          nodeId,
          `(el) => {
            const norm = ${JSON.stringify(value)};
            const byMode = ${JSON.stringify(byMode)};
            const wants = norm === null ? [] : Array.isArray(norm) ? norm : [norm];
            const available = Array.from(el.options).slice(0, 30).map((o) => ({
              value: o.value,
              label: (o.label || o.text || '').trim(),
              index: o.index,
              disabled: Boolean(o.disabled),
            }));
            const match = (opt, w) => {
              const label = (opt.label || opt.text || '').trim();
              if (typeof w === 'string') {
                if (byMode === 'value') return opt.value === w;
                if (byMode === 'label') return label === w;
                if (byMode === 'index') return String(opt.index) === w;
                return opt.value === w || label === w || opt.text === w;
              }
              if (w && typeof w === 'object') {
                if (w.value !== undefined && opt.value !== w.value) return false;
                if (w.label !== undefined && label !== w.label && opt.text !== w.label) return false;
                if (w.index !== undefined && opt.index !== w.index) return false;
                return true;
              }
              return false;
            };
            if (wants.length === 0) {
              el.value = '';
              el.selectedIndex = -1;
            } else {
              const matched = [];
              for (const opt of el.options) {
                if (wants.some((w) => match(opt, w))) matched.push(opt);
              }
              if (matched.length === 0) {
                return { status: 'not_found', available };
              }
              const disabledHit = matched.find((o) => o.disabled);
              if (disabledHit) {
                return { status: 'disabled', option: { value: disabledHit.value, label: (disabledHit.label || disabledHit.text || '').trim() }, available };
              }
              let first = true;
              for (const opt of el.options) {
                const hit = matched.includes(opt);
                if (el.multiple) opt.selected = hit;
                else if (hit && first) { opt.selected = true; first = false; }
                else if (!el.multiple) opt.selected = false;
              }
            }
            el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
            return { status: 'ok', selected: Array.from(el.selectedOptions).map((o) => o.value) };
          }`,
          sessionId,
        )) as
          | { status: 'ok'; selected: string[] }
          | { status: 'not_found'; available: Array<Record<string, unknown>> }
          | { status: 'disabled'; option: { value: string; label: string }; available: Array<Record<string, unknown>> };

        if (res.status === 'not_found') {
          throw richErr('TARGET_NOT_FOUND', `下拉框中找不到匹配选项：${JSON.stringify(value)}`, {
            hint: '请从 availableOptions 中选择存在的 value 或 label',
            data: { availableOptions: res.available },
          });
        }
        if (res.status === 'disabled') {
          throw richErr(
            'NOT_ACTIONABLE',
            `选项 "${res.option.label || res.option.value}" 处于 disabled 状态，不可选择`,
            {
              data: { availableOptions: res.available },
            },
          );
        }
        ctx.onEditDirty?.();
        return { selected: res.selected, kind: 'native', ...ctx.pending.receiptSince(since) };
      }

      if (inspect?.isAria) {
        // 自定义 ARIA combobox / listbox / 多值 chip-typeahead：逐项展开、筛选、唯一匹配并点击
        const wants = normalizeAriaSelectWants(value);
        if (wants.length === 0) {
          return { selected: [], kind: 'aria', ...ctx.pending.receiptSince(since) };
        }
        const selectedAll: string[] = [];
        const offset = sessionId ? await frameOffsetFor(ctx, sessionId) : { x: 0, y: 0 };

        for (const wantedLabel of wants) {
          const center = await boxCenter(ctx, backendNodeId, undefined, sessionId);
          if (inspect.role !== 'listbox') {
            await dispatchMouseClick(ctx, center);
            await abortableSleep(120);
          }
          // 若 combobox 自身或内部带输入筛选框，输入筛选词触发异步/本地过滤
          const isTypeahead = (await evalOnNode(
            ctx,
            nodeId,
            `(el) => {
              const input = el.tagName === 'INPUT' ? el : el.querySelector?.('input');
              if (!input || input.disabled || input.readOnly) return false;
              input.focus();
              input.value = '';
              input.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
              return true;
            }`,
            sessionId,
          ).catch((err: unknown) => {
            ignoreExpectedCleanupError(err, 'cdp-node-gone', { context: 'browser:formActions:typeahead' });
            return false;
          })) as boolean;
          if (isTypeahead) {
            await ctx.sendInput('Input.insertText', { text: wantedLabel });
            await abortableSleep(150);
          }

          const collected = (await evalOnNode(
            ctx,
            nodeId,
            `(el) => {
              const controlsId = el.getAttribute?.('aria-controls') || el.getAttribute?.('aria-owns');
              const scope = (controlsId && document.getElementById(controlsId)) || (el.getAttribute?.('role') === 'listbox' ? el : document);
              const opts = Array.from(scope.querySelectorAll('[role="option"]')).filter((o) => {
                const r = o.getBoundingClientRect();
                const cs = getComputedStyle(o);
                return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none';
              });
              return opts.slice(0, 40).map((o, idx) => {
                const r = o.getBoundingClientRect();
                return {
                  index: idx,
                  label: (o.textContent || '').trim(),
                  value: o.getAttribute('data-value') || o.getAttribute('value') || (o.textContent || '').trim(),
                  disabled: o.getAttribute('aria-disabled') === 'true',
                  x: r.left + r.width / 2,
                  y: r.top + r.height / 2,
                };
              });
            }`,
            sessionId,
          )) as Array<{ index: number; label: string; value: string; disabled: boolean; x: number; y: number }>;

          const available = (collected ?? []).map(({ index, label, value: val, disabled }) => ({
            index,
            label,
            value: val,
            disabled,
          }));
          const matched = matchAriaOption(collected ?? [], wantedLabel);
          if (matched.status === 'not_found') {
            throw richErr('TARGET_NOT_FOUND', `ARIA 下拉列表中未找到选项：${wantedLabel}`, {
              hint: '请从 availableOptions 中选择可见的选项文本',
              data: { availableOptions: available },
            });
          }
          if (matched.status === 'ambiguous') {
            throw richErr(
              'TARGET_AMBIGUOUS',
              `ARIA 选项 "${wantedLabel}" 命中多个候选（${matched.matches.map((m) => m.label).join(', ')}），请传更精确的选项文本`,
              { data: { availableOptions: available } },
            );
          }
          if (matched.option.disabled) {
            throw richErr('NOT_ACTIONABLE', `ARIA 选项 "${matched.option.label}" 处于禁用状态`, {
              data: { availableOptions: available },
            });
          }
          await dispatchMouseClick(ctx, { x: matched.option.x + offset.x, y: matched.option.y + offset.y });
          selectedAll.push(matched.option.value);
          if (wants.length > 1) await abortableSleep(100);
        }

        if (selectedAll.length > 0) ctx.onEditDirty?.();
        return { selected: selectedAll, kind: 'aria', ...ctx.pending.receiptSince(since) };
      }

      throw richErr('TARGET_NOT_FILLABLE', `selectOption 失败：目标既不是 <select> 也不是 ARIA combobox/listbox`);
    },
  });
}

/**
 * 幂等勾选 / 取消勾选（checkbox / radio / switch / menuitemcheckbox）。
 * - 状态已符合目标时直接返回 `{ ok: true, changed: false, checked }`，绝不误反选；
 * - radio 不允许 `uncheck`（符合 HTML 规范，报 `NOT_ACTIONABLE`）；
 * - 隐藏的原生 `<input type="checkbox|radio">` 自动尝试点击其关联 `<label>` 或 DOM `.click()`。
 */
export async function setChecked(
  ctx: PageContext,
  target: TargetInput,
  wantChecked: boolean,
  opts: { timeoutMs?: number } = {},
): Promise<{ ok: true; checked: boolean; changed: boolean } & ActionReceipt> {
  assertNoDialog(ctx);
  const since = Date.now();
  const action = wantChecked ? 'check' : 'uncheck';
  return runAction({
    name: `${action} ${tname(target)}`,
    timeoutMs: opts.timeoutMs,
    attempt: async (retry) => {
      const { backendNodeId, sessionId } = await resolveTarget(ctx, target);
      const nodeId = await nodeIdFor(ctx, backendNodeId, sessionId);
      const state = (await evalOnNode(
        ctx,
        nodeId,
        `(el) => {
          const tagGetter = Object.getOwnPropertyDescriptor(Element.prototype, 'tagName')?.get;
          const safeTag = (n) => {
            try { return n && n.nodeType === 1 ? String(tagGetter ? tagGetter.call(n) : n.tagName).toLowerCase() : ''; }
            catch { return ''; }
          };
          let ctrl = el;
          if (safeTag(ctrl) === 'label' && ctrl.control) ctrl = ctrl.control;
          const tag = safeTag(ctrl);
          const inputType = tag === 'input' ? String(ctrl.type || '').toLowerCase() : '';
          const role = String(ctrl.getAttribute?.('role') || '').toLowerCase();
          const isCheckable =
            (tag === 'input' && (inputType === 'checkbox' || inputType === 'radio')) ||
            /^(checkbox|radio|switch|menuitemcheckbox|menuitemradio)$/.test(role);
          if (!isCheckable) return { checkable: false };
          const isRadio = inputType === 'radio' || role === 'radio' || role === 'menuitemradio';
          const disabled = Boolean(ctrl.disabled || ctrl.getAttribute?.('aria-disabled') === 'true');
          const checked = tag === 'input' ? Boolean(ctrl.checked) : ctrl.getAttribute?.('aria-checked') === 'true';
          const r = ctrl.getBoundingClientRect();
          const cs = getComputedStyle(ctrl);
          const visible = r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity) > 0;
          return { checkable: true, isRadio, disabled, checked, visible };
        }`,
        sessionId,
      )) as {
        checkable: boolean;
        isRadio?: boolean;
        disabled?: boolean;
        checked?: boolean;
        visible?: boolean;
      } | null;

      if (!state?.checkable) {
        throw richErr('TARGET_NOT_ACTIONABLE', '目标不是 checkbox / radio / switch 控件');
      }
      if (state.disabled) {
        throw richErr('NOT_ACTIONABLE', '控件处于 disabled 状态，无法切换勾选');
      }
      if (state.isRadio && !wantChecked) {
        throw richErr('NOT_ACTIONABLE', 'radio 单选框不支持 uncheck，请选择同组其他单选项');
      }
      if (state.checked === wantChecked) {
        return { ok: true, checked: wantChecked, changed: false, ...ctx.pending.receiptSince(since) };
      }

      if (state.visible) {
        await scrollIntoView(ctx, backendNodeId, retry, sessionId);
        await checkActionable(ctx, backendNodeId, requiredStates(action), sessionId);
        const { x, y, rect } = await boxPointAndRect(ctx, backendNodeId, undefined, sessionId);
        emitVisualAction(ctx, 'check', x, y, rect, `${action} ${tname(target)}`);
        await dispatchMouseClick(ctx, { x, y });
      } else {
        // 隐藏的原生 checkbox（sr-only / opacity:0）：尝试关联 label 点击，否则原生 DOM click
        const postNodeId = await nodeIdFor(ctx, backendNodeId, sessionId);
        await evalOnNode(
          ctx,
          postNodeId,
          `(el) => {
            const ctrl = el.tagName?.toLowerCase() === 'label' && el.control ? el.control : el;
            const lbl = (ctrl.labels && ctrl.labels[0]) || (ctrl.id ? document.querySelector('label[for="' + CSS.escape(ctrl.id) + '"]') : null);
            if (lbl && typeof lbl.click === 'function') lbl.click();
            else if (typeof ctrl.click === 'function') ctrl.click();
          }`,
          sessionId,
        );
      }

      // 验证是否切换成功
      const verifyNodeId = await nodeIdFor(ctx, backendNodeId, sessionId).catch((err: unknown) => {
        ignoreExpectedCleanupError(err, 'cdp-node-gone', { context: 'browser:formActions:verifyNodeId' });
        return 0;
      });
      const afterChecked = verifyNodeId
        ? await evalOnNode(
            ctx,
            verifyNodeId,
            `(el) => {
              const ctrl = el.tagName?.toLowerCase() === 'label' && el.control ? el.control : el;
              return ctrl.tagName?.toLowerCase() === 'input'
                ? Boolean(ctrl.checked)
                : ctrl.getAttribute?.('aria-checked') === 'true';
            }`,
            sessionId,
          ).catch(() => wantChecked)
        : wantChecked;

      if (Boolean(afterChecked) !== wantChecked) {
        throw richErr('NOT_ACTIONABLE', `点击后勾选状态未变为 ${wantChecked}`);
      }
      ctx.onEditDirty?.();
      return { ok: true, checked: wantChecked, changed: true, ...ctx.pending.receiptSince(since) };
    },
  });
}

export async function focus(
  ctx: PageContext,
  target: TargetInput,
  opts: { timeoutMs?: number } = {},
): Promise<{ ok: true } & ActionReceipt> {
  const since = Date.now();
  return runAction({
    name: `focus ${tname(target)}`,
    timeoutMs: opts.timeoutMs,
    attempt: async () => {
      const { backendNodeId, sessionId } = await resolveTarget(ctx, target);
      await checkActionable(ctx, backendNodeId, requiredStates('focus'), sessionId);
      const focusRect = await boxRect(ctx, backendNodeId, sessionId).catch((err: unknown) => {
        ignoreExpectedCleanupError(err, 'cdp-node-gone', { context: 'browser:focus:boxRect' });
        return undefined;
      });
      if (focusRect) {
        emitVisualAction(
          ctx,
          'focus',
          focusRect.x + focusRect.width / 2,
          focusRect.y + focusRect.height / 2,
          focusRect,
          `focus ${tname(target)}`,
        );
      }
      const nodeId = await nodeIdFor(ctx, backendNodeId, sessionId);
      await ctx.sendOn(sessionId, 'DOM.focus', { nodeId });
      return { ok: true, ...ctx.pending.receiptSince(since) };
    },
  });
}

/**
 * press(sel?, chord, opts?)：形如 `press('Enter')` 是老全局 press(key)；
 * `press(sel, chord)` 先聚焦再按键。
 */
export async function press(
  ctx: PageContext,
  selOrChord: string | TargetInput,
  chordOrOpts?: string | PressOptions,
  maybeOpts?: PressOptions,
): Promise<{ ok: true } & ActionReceipt> {
  assertNoDialog(ctx);
  const since = Date.now();
  let chord: string;
  let opts: PressOptions;
  if (typeof selOrChord === 'string' && (chordOrOpts === undefined || typeof chordOrOpts !== 'string')) {
    chord = selOrChord as string;
    opts = (chordOrOpts as PressOptions) ?? {};
  } else {
    if (typeof chordOrOpts !== 'string') throw richErr('BAD_REQUEST', 'press(sel, chord) 的 chord 必须是字符串');
    chord = chordOrOpts;
    opts = maybeOpts ?? {};
    await runAction({
      name: `press ${tname(selOrChord as TargetInput)} ${chord}`,
      timeoutMs: opts.timeoutMs,
      attempt: async () => {
        const { backendNodeId, sessionId } = await resolveTarget(ctx, selOrChord as TargetInput);
        const nodeId = await nodeIdFor(ctx, backendNodeId, sessionId);
        await ctx.sendOn(sessionId, 'DOM.focus', { nodeId });
        return { ok: true } as const;
      },
    });
  }
  const signal = activeCallSignal();
  throwIfCallCancelled(signal);
  const events = keyEvents(chord, { modifiers: heldModifiers(ctx.wc) });
  await ctx.sendInput('Input.dispatchKeyEvent', events[0] as Record<string, unknown>);
  try {
    if (opts.delay) await new Promise((r) => setTimeout(r, Math.min(150, Math.max(0, opts.delay!))));
  } finally {
    await ctx.sendInput('Input.dispatchKeyEvent', events[1] as Record<string, unknown>).catch((err: unknown) => {
      ignoreExpectedCleanupError(err, 'cdp-node-gone', { context: 'browser:formActions:keyUp' });
    });
  }
  throwIfCallCancelled(signal);
  return { ok: true, ...ctx.pending.receiptSince(since) };
}

export async function setInputFiles(
  ctx: PageContext,
  target: TargetInput,
  paths: string | string[],
): Promise<{ ok: true; files: string[] } & ActionReceipt> {
  const since = Date.now();
  const list = checkInputFiles(paths);
  const { statSync } = await import('node:fs');
  for (const p of list) {
    let st: ReturnType<typeof statSync>;
    try {
      st = statSync(p);
    } catch {
      throw richErr('PATH_DENIED', `文件不存在: ${p}`);
    }
    if (!st.isFile()) throw richErr('PATH_DENIED', `不是文件: ${p}`);
  }
  return runAction({
    name: `setInputFiles ${tname(target)}`,
    attempt: async () => {
      const { backendNodeId, sessionId } = await resolveTarget(ctx, target);
      const nodeId = await nodeIdFor(ctx, backendNodeId, sessionId);
      await ctx.sendOn(sessionId, 'DOM.setFileInputFiles', { nodeId, files: list });
      ctx.onEditDirty?.();
      return { ok: true, files: list, ...ctx.pending.receiptSince(since) };
    },
  });
}
