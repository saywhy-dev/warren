/**
 * 表单填值辅助：控件解包（`<label>`/包装器）、DataGrid 单元格内联激活、视口中心可见性与键入/回读校验。
 */
import type { ActionReceipt, FillWarning } from '../../shared/types.ts';
import { ignoreExpectedCleanupError } from '../../shared/expected-error.ts';
import { abortableSleep, type PageContext } from './ctx.ts';
import { dispatchMouseClick } from './actions.ts';
import { ACTIVE_READBACK_JS, RESOLVE_FILL_CONTROL_FN } from './dom-scripts.ts';
import { richErr } from './errors.ts';
import { isMac, keyEvents } from './input.ts';
import { boxCenter } from './locator.ts';
import { evalOnNode, nodeIdFor, scrollIntoView } from './page-helpers.ts';

export interface FillOutcome {
  status: 'done' | 'assign' | 'needsinput' | 'error';
  message?: string;
  type?: string;
  isPassword?: boolean;
  isContentEditable?: boolean;
  selectedAll?: boolean;
  prevValue?: string;
  prevLength?: number;
  maxLength?: number;
}

/** 解析 `<label>` 或单控件容器内部真实的 fillable 元素；命中 `<label>`/包装器时返回其 `backendNodeId`。 */
export async function resolveFillControl(ctx: PageContext, backendNodeId: number, sessionId?: string): Promise<number> {
  const nodeId = await nodeIdFor(ctx, backendNodeId, sessionId).catch((err: unknown) => {
    ignoreExpectedCleanupError(err, 'cdp-node-gone', { context: 'browser:fill:resolveNodeId' });
    return 0;
  });
  if (!nodeId) return backendNodeId;
  const resolved = await ctx
    .sendOn<{ object?: { objectId?: string } }>(sessionId, 'DOM.resolveNode', { nodeId })
    .catch((err: unknown) => {
      ignoreExpectedCleanupError(err, 'cdp-node-gone', { context: 'browser:fill:resolveNode' });
      return null;
    });
  const outerObjectId = resolved?.object?.objectId;
  if (!outerObjectId) return backendNodeId;
  try {
    const res = await ctx
      .sendOn<{ result?: { objectId?: string } }>(sessionId, 'Runtime.callFunctionOn', {
        objectId: outerObjectId,
        functionDeclaration: RESOLVE_FILL_CONTROL_FN,
        returnByValue: false,
      })
      .catch((err: unknown) => {
        ignoreExpectedCleanupError(err, 'cdp-node-gone', { context: 'browser:fill:resolveControlCall' });
        return null;
      });
    const innerObjectId = res?.result?.objectId;
    if (!innerObjectId) return backendNodeId;
    try {
      const desc = await ctx
        .sendOn<{ node?: { backendNodeId?: number } }>(sessionId, 'DOM.describeNode', { objectId: innerObjectId })
        .catch((err: unknown) => {
          ignoreExpectedCleanupError(err, 'cdp-node-gone', { context: 'browser:fill:describeControl' });
          return null;
        });
      return typeof desc?.node?.backendNodeId === 'number' ? desc.node.backendNodeId : backendNodeId;
    } finally {
      await ctx
        .sendOn(sessionId, 'Runtime.releaseObject', { objectId: innerObjectId })
        .catch((err: unknown) =>
          ignoreExpectedCleanupError(err, 'cdp-node-gone', { context: 'browser:fill:releaseInner' }),
        );
    }
  } finally {
    await ctx
      .sendOn(sessionId, 'Runtime.releaseObject', { objectId: outerObjectId })
      .catch((err: unknown) =>
        ignoreExpectedCleanupError(err, 'cdp-node-gone', { context: 'browser:fill:releaseOuter' }),
      );
  }
}

/**
 * 现代 DataGrid / Spreadsheet 单元格智能填值（`[role=gridcell]`/`[role=cell]`/`<td>`）：
 * 双击激活内联编辑器（必要时补按 Enter）→ 等编辑器聚焦（≤1s）→ 全选替换并按 Enter 提交 →
 * 读回 `cellChange: { before, after }`；若触发校验错误则按 Escape 退出并抛 `GRID_EDIT_REJECTED`。
 */
export async function tryFillGridCell(
  ctx: PageContext,
  backendNodeId: number,
  nodeId: number,
  value: string,
  since: number,
  sessionId?: string,
): Promise<({ ok: true; cellChange: { before: string; after: string } } & ActionReceipt) | null> {
  const probe = (await evalOnNode(
    ctx,
    nodeId,
    `(el) => {
      if (!el || el.nodeType !== 1) return null;
      const role = (el.getAttribute?.('role') || '').toLowerCase();
      const tag = (el.tagName || '').toUpperCase();
      const isCell = role === 'gridcell' || role === 'cell' || tag === 'TD';
      if (!isCell) return null;
      const alreadyEditable = el.isContentEditable || tag === 'INPUT' || tag === 'TEXTAREA';
      if (alreadyEditable) return null;
      return { isGridCell: true, before: String(el.innerText ?? el.textContent ?? '').replace(/\\s+/g, ' ').trim() };
    }`,
    sessionId,
  ).catch((err: unknown) => {
    ignoreExpectedCleanupError(err, 'cdp-node-gone', { context: 'browser:fillGrid:probe' });
    return null;
  })) as { isGridCell?: boolean; before?: string } | null;
  if (!probe || probe.isGridCell !== true) return null;
  const beforeText = typeof probe.before === 'string' ? probe.before : '';

  const center = await boxCenter(ctx, backendNodeId, undefined, sessionId);
  // 1. 双击激活网格编辑器
  await dispatchMouseClick(ctx, center, { clickCount: 2 });

  const hasActiveEditor = async (): Promise<boolean> => {
    const active = (await evalOnNode(
      ctx,
      nodeId,
      `(el) => {
        const a = document.activeElement;
        if (!a || a === document.body) return false;
        const tag = (a.tagName || '').toUpperCase();
        const role = (a.getAttribute?.('role') || '').toLowerCase();
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || a.isContentEditable || role === 'textbox' || role === 'combobox') {
          return true;
        }
        return Boolean(el.querySelector('input, textarea, select, [contenteditable="true"]'));
      }`,
      sessionId,
    ).catch((err: unknown) => {
      ignoreExpectedCleanupError(err, 'cdp-node-gone', { context: 'browser:fillGrid:activeEditor' });
      return false;
    })) as boolean;
    return active === true;
  };

  let editorReady = false;
  for (let i = 0; i < 6; i += 1) {
    if (await hasActiveEditor()) {
      editorReady = true;
      break;
    }
    if (i === 2) {
      const [eDown, eUp] = keyEvents('Enter');
      await ctx.sendInput('Input.dispatchKeyEvent', eDown!);
      await ctx.sendInput('Input.dispatchKeyEvent', eUp!);
    }
    await abortableSleep(150);
  }
  if (!editorReady) return null;

  // 2. 全选并写入新值后按 Enter 提交
  await ctx.sendInput('Input.dispatchKeyEvent', {
    type: 'rawKeyDown',
    commands: ['selectAll'],
    key: 'a',
    code: 'KeyA',
    windowsVirtualKeyCode: 65,
    modifiers: isMac() ? 4 : 2,
  });
  await ctx.sendInput('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: 'a',
    code: 'KeyA',
    windowsVirtualKeyCode: 65,
    modifiers: isMac() ? 4 : 2,
  });
  const [bsDown, bsUp] = keyEvents('Backspace');
  await ctx.sendInput('Input.dispatchKeyEvent', bsDown!);
  await ctx.sendInput('Input.dispatchKeyEvent', bsUp!);
  if (value.length > 0) await ctx.sendInput('Input.insertText', { text: value });
  const [enterDown, enterUp] = keyEvents('Enter');
  await ctx.sendInput('Input.dispatchKeyEvent', enterDown!);
  await ctx.sendInput('Input.dispatchKeyEvent', enterUp!);
  await abortableSleep(150);

  // 3. 检查是否出现校验错误并读回单元格新值
  const verify = (await evalOnNode(
    ctx,
    nodeId,
    `(el) => {
      const invalid = el.getAttribute?.('aria-invalid') === 'true' || Boolean(el.querySelector?.('[aria-invalid="true"]'));
      const errNode = el.querySelector?.('[role="alert"], .error, .invalid-feedback') || document.querySelector?.('[role="alert"]');
      const errText = invalid && errNode ? String(errNode.textContent || '').trim() : '';
      const after = String(el.innerText ?? el.textContent ?? '').replace(/\\s+/g, ' ').trim();
      return { invalid, errText, after };
    }`,
    sessionId,
  ).catch(() => ({ invalid: false, errText: '', after: value }))) as {
    invalid: boolean;
    errText: string;
    after: string;
  };

  if (verify.invalid) {
    const [escDown, escUp] = keyEvents('Escape');
    await ctx.sendInput('Input.dispatchKeyEvent', escDown!);
    await ctx.sendInput('Input.dispatchKeyEvent', escUp!);
    throw richErr('GRID_EDIT_REJECTED', `表格单元格编辑被拒绝：${verify.errText || '校验未通过'}`);
  }

  return {
    ok: true,
    cellChange: { before: beforeText, after: verify.after },
    ...ctx.pending.receiptSince(since),
  };
}

export async function ensureFillCenterVisible(
  ctx: PageContext,
  backendNodeId: number,
  sessionId?: string,
): Promise<void> {
  // 若输入框位于局部滚动容器内且中心点正被同级悬浮条/底栏半遮挡（如 uitp:overlapped），
  // 主动尝试 center/start 滚出遮挡区，避免页面 input 监听因 elementFromPoint 未命中而清空输入。
  const checkCenterHit = async () => {
    const nid = await nodeIdFor(ctx, backendNodeId, sessionId).catch((err: unknown) => {
      ignoreExpectedCleanupError(err, 'cdp-node-gone', { context: 'browser:fillCenter:nodeId' });
      return 0;
    });
    if (!nid) return true;
    const ok = await evalOnNode(
      ctx,
      nid,
      `(el) => {
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return true;
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        if (cx < 0 || cy < 0 || cx >= innerWidth || cy >= innerHeight) return false;
        let hit = document.elementFromPoint(cx, cy);
        while (hit && hit.shadowRoot) {
          const inner = hit.shadowRoot.elementFromPoint(cx, cy);
          if (!inner || inner === hit) break;
          hit = inner;
        }
        const parentOf = (n) => n.assignedSlot || n.parentElement || (n.getRootNode && n.getRootNode().host) || null;
        let cur = hit;
        while (cur) {
          if (cur === el) return true;
          cur = parentOf(cur);
        }
        return Boolean(hit && hit.nodeType === 1 && hit.tagName === 'LABEL' && hit.control === el);
      }`,
      sessionId,
    ).catch((err: unknown) => {
      ignoreExpectedCleanupError(err, 'cdp-node-gone', { context: 'browser:fillCenter:hit' });
      return true;
    });
    return ok === true;
  };
  if (!(await checkCenterHit())) {
    await scrollIntoView(ctx, backendNodeId, 1, sessionId);
    if (!(await checkCenterHit())) await scrollIntoView(ctx, backendNodeId, 3, sessionId);
  }
}

export async function dispatchFillKeyInput(
  ctx: PageContext,
  value: string,
  clearFirst: boolean,
  isSecretFill: boolean,
  outcome: FillOutcome | null,
): Promise<void> {
  if (clearFirst) {
    // 对富文本编辑器或未选中成功的控件，走 Chromium 原生 editing command `selectAll` + Backspace
    if (!outcome?.selectedAll || outcome?.isContentEditable) {
      const modifiers = isMac() ? 4 : 2;
      await ctx.sendInput('Input.dispatchKeyEvent', {
        type: 'rawKeyDown',
        commands: ['selectAll'],
        key: 'a',
        code: 'KeyA',
        windowsVirtualKeyCode: 65,
        modifiers,
      });
      await ctx.sendInput('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: 'a',
        code: 'KeyA',
        windowsVirtualKeyCode: 65,
        modifiers,
      });
    }
    if (value === '' || (outcome?.prevLength ?? 0) > 0) {
      const [bsDown, bsUp] = keyEvents('Backspace');
      await ctx.sendInput('Input.dispatchKeyEvent', bsDown!);
      await ctx.sendInput('Input.dispatchKeyEvent', bsUp!);
    }
  }
  if (value.length === 0) return;
  // 混合输入：前 n-1 字符高速 insertText，最后一个 ASCII 可打印字符走真实 keyDown/keyUp，
  // 以便触发依赖 keydown/keyup 的 autocomplete / combobox / datepicker。
  const lastChar = value[value.length - 1]!;
  if (!isSecretFill && /^[\x20-\x7e]$/.test(lastChar)) {
    const prefix = value.slice(0, -1);
    if (prefix) await ctx.sendInput('Input.insertText', { text: prefix });
    const [down, up] = keyEvents(lastChar);
    await ctx.sendInput('Input.dispatchKeyEvent', down!);
    await ctx.sendInput('Input.dispatchKeyEvent', up!);
  } else {
    await ctx.sendInput('Input.insertText', { text: value });
  }
}

export async function verifyFillReadback(
  ctx: PageContext,
  nodeId: number,
  value: string,
  outcome: FillOutcome | null,
  sessionId?: string,
): Promise<{ warning?: FillWarning; focusMoved: boolean }> {
  // 分级回读校验：密码框或秘密填充直接跳过且绝不回显/回读明文
  const readInfo = (await evalOnNode(ctx, nodeId, ACTIVE_READBACK_JS, sessionId).catch((err: unknown) => {
    ignoreExpectedCleanupError(err, 'cdp-node-gone', { context: 'browser:fillReadback' });
    return null;
  })) as {
    value?: string;
    moved?: boolean;
  } | null;
  if (!readInfo || typeof readInfo.value !== 'string') return { focusMoved: false };
  const focusMoved = Boolean(readInfo.moved);
  const actual = readInfo.value;
  const norm = (s: string) =>
    outcome?.type === 'email' || outcome?.isContentEditable ? s.replace(/\s+/g, ' ').trim() : s;
  if (norm(actual) === norm(value)) return { focusMoved };

  const maxLen = outcome?.maxLength ?? -1;
  if (maxLen > 0 && actual === value.slice(0, maxLen)) {
    return {
      focusMoved,
      warning: {
        kind: 'truncated',
        expectedLength: value.length,
        actualLength: actual.length,
        message: `输入达到字段 maxLength=${maxLen} 限制，已截断为 ${actual.length} 字符`,
      },
    };
  }
  if (value.length > 0 && actual.length > 0 && actual !== (outcome?.prevValue ?? '')) {
    return {
      focusMoved,
      warning: {
        kind: 'formatted',
        expectedLength: value.length,
        actualLength: actual.length,
        message: `页面已对输入值做格式化改写（期望 ${value.length} 字，读回 ${actual.length} 字）`,
      },
    };
  }
  if (value.length > 0 || actual.length > 0) {
    throw richErr('FILL_UNCONFIRMED', `FILL_UNCONFIRMED 期望 ${value.length} 字，读回 ${actual.length} 字`, {
      hint: '页面可能拦截或吞掉了输入，请检查焦点是否落在自定义组件内或存在前置弹窗',
      data: { expectedLength: value.length, actualLength: actual.length, focusMoved },
    });
  }
  return { focusMoved };
}
