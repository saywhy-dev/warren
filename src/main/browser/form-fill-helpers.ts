/**
 * 表单填值辅助：控件解包（`<label>`/包装器）、DataGrid 单元格内联激活、视口中心可见性与键入/回读校验。
 */
import type { ActionReceipt, FillWarning, TargetInput } from '../../shared/types.ts';
import { ignoreExpectedCleanupError } from '../../shared/expected-error.ts';
import { abortableSleep, type PageContext } from './ctx.ts';
import { dispatchMouseClick } from './actions.ts';
import { ACTIVE_READBACK_JS, RESOLVE_FILL_CONTROL_FN } from './dom-scripts.ts';
import { richErr } from './errors.ts';
import { checkActionable, requiredStates } from './actionability.ts';
import {
  inspectAuthoritativeFrame,
  isNodeInSandboxedFrame,
  resolveNodeFrameId,
  sandboxDeniedError,
  type AuthoritativeFrameInfo,
} from './frame-security.ts';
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

interface PreFocusInputMeta {
  tagName: string;
  type: string;
}

/** 页内统一焦点判定（兼容 open DOM 与 closed ShadowRoot 宿主链上溯）。 */
const IS_TARGET_ACTUALLY_FOCUSED_FN = `
  const isTargetActuallyFocused = (el) => {
    const doc = el.ownerDocument || document;
    const target = el.tagName?.toLowerCase() === 'label' && el.control ? el.control : el;
    const docFocused = typeof doc.hasFocus === 'function' ? Boolean(doc.hasFocus()) : true;
    const hasActive = Boolean('activeElement' in doc && doc.activeElement);
    if (!hasActive) return { docFocused, hasActive: false, targetFocused: true };
    let active = doc.activeElement;
    while (active && active.shadowRoot && active.shadowRoot.activeElement) {
      active = active.shadowRoot.activeElement;
    }
    if (active === target) return { docFocused, hasActive: true, targetFocused: true };
    const root = target.getRootNode ? target.getRootNode() : null;
    if (root && root.host && !root.host.shadowRoot) {
      let matchesFocus = false;
      try {
        matchesFocus = typeof target.matches === 'function' && Boolean(target.matches(':focus'));
      } catch {
        matchesFocus = false;
      }
      if (matchesFocus) {
        let cur = root.host;
        while (cur) {
          if (cur === active) return { docFocused, hasActive: true, targetFocused: true };
          cur = cur.getRootNode ? cur.getRootNode().host || null : null;
        }
      }
    }
    return { docFocused, hasActive: true, targetFocused: false };
  };
`;

/** 在 `DOM.focus` 之前快照元素真实标签与 type，防止 `onfocus` 把 `password` 篡改为 `text` 后漏过秘密守卫。 */
export async function snapshotPreFocusInputMeta(
  ctx: PageContext,
  nodeId: number,
  sessionId?: string,
): Promise<PreFocusInputMeta> {
  const meta = (await evalOnNode(
    ctx,
    nodeId,
    `(el) => {
      const target = el && el.tagName?.toLowerCase() === 'label' && el.control ? el.control : el;
      const tagName = target && typeof target.tagName === 'string' ? target.tagName.toLowerCase() : '';
      const type = tagName === 'input' && typeof target.type === 'string' ? target.type.toLowerCase() : '';
      return { tagName, type };
    }`,
    sessionId,
  ).catch((err: unknown) => {
    console.warn('[browser:fill:preFocusMeta] probe failed:', err instanceof Error ? err.message : String(err));
    return null;
  })) as PreFocusInputMeta | null;
  return meta && typeof meta.tagName === 'string' ? meta : { tagName: '', type: '' };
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
        const root = el.getRootNode ? el.getRootNode() : null;
        // Closed Shadow DOM 兼容：el 位于闭合影子根时，elementFromPoint 仅能命中 shadow host
        if (root && root.host && !root.host.shadowRoot) {
          let hostCur = hit;
          while (hostCur) {
            if (hostCur === root.host) return true;
            hostCur = hostCur.assignedSlot || hostCur.parentElement || (hostCur.getRootNode && hostCur.getRootNode().host) || null;
          }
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

async function dispatchFillKeyInput(
  ctx: PageContext,
  value: string,
  clearFirst: boolean,
  isSecretFill: boolean,
  outcome: FillOutcome | null,
  options?: { skipBackspace?: boolean; onBeforeInsert?: () => Promise<void> },
): Promise<void> {
  if (clearFirst) {
    // 对富文本编辑器或未选中成功的控件，走 Chromium 原生 editing command `selectAll`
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
    const shouldBackspace = !options?.skipBackspace && (value === '' || (outcome?.prevLength ?? 0) > 0);
    if (shouldBackspace) {
      const [bsDown, bsUp] = keyEvents('Backspace');
      await ctx.sendInput('Input.dispatchKeyEvent', bsDown!);
      await ctx.sendInput('Input.dispatchKeyEvent', bsUp!);
    }
  }
  if (options?.onBeforeInsert) {
    await options.onBeforeInsert();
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

/**
 * 输入前一瞬间权威双闸门（A-01，严格 fail-closed）：
 * 1. 重新查询目标会话 `Page.getFrameTree` 校验 `frameId` / `securityOrigin` / `loaderId` 未漂移、
 *    `!isSandboxed` 且子帧 owner 链完整核验；
 * 2. 在目标节点上校验 `document.hasFocus()` 与最深活动元素 `activeLeaf === target`。
 * 任一异常或失配立即在零字节发送 `Input.insertText` 之前中止。
 */
async function assertPreInputFocusAndFrame(
  ctx: PageContext,
  nodeId: number,
  sessionId: string | undefined,
  baselineFrame: AuthoritativeFrameInfo | null,
  expected?: { frameId?: string; frameOrigin?: string; loaderId?: string },
): Promise<void> {
  if (!baselineFrame) {
    throw richErr('PATH_DENIED', '输入前缺少目标帧权威基线（fail-closed 拦截）');
  }
  const latest = await inspectAuthoritativeFrame(ctx, sessionId, expected?.frameId ?? baselineFrame.frameId);
  if (!latest) {
    throw richErr('PATH_DENIED', '输入前无法获取目标帧权威信息（fail-closed 拦截）');
  }
  if (latest.isSandboxed) throw sandboxDeniedError();
  const nodeSandboxed = await isNodeInSandboxedFrame(ctx, nodeId, sessionId);
  if (nodeSandboxed === true) throw sandboxDeniedError();
  if (latest.isSubframe && !latest.ownerChainVerified && (sessionId !== undefined || nodeSandboxed !== false)) {
    throw richErr('PATH_DENIED', '输入前无法证实子帧不含 sandbox（fail-closed 拦截）');
  }
  const expectedFrameId = expected?.frameId ?? baselineFrame.frameId;
  const expectedOrigin = expected?.frameOrigin ?? baselineFrame.securityOrigin;
  const expectedLoader = expected?.loaderId ?? baselineFrame.loaderId;
  if (
    (expectedFrameId && latest.frameId !== expectedFrameId) ||
    (expectedOrigin && latest.securityOrigin !== expectedOrigin) ||
    (expectedLoader && latest.loaderId && latest.loaderId !== expectedLoader)
  ) {
    throw richErr('PATH_DENIED', '输入前目标帧来源或文档已变化（TOCTOU 拦截），已中止输入');
  }

  let focusState: { docFocused?: boolean; hasActive?: boolean; targetFocused?: boolean } | null = null;
  try {
    focusState = (await evalOnNode(
      ctx,
      nodeId,
      `(el) => {
        ${IS_TARGET_ACTUALLY_FOCUSED_FN}
        return isTargetActuallyFocused(el);
      }`,
      sessionId,
    )) as { docFocused?: boolean; hasActive?: boolean; targetFocused?: boolean } | null;
  } catch (err) {
    console.warn('[browser:preInputFocus] check failed:', err instanceof Error ? err.message : String(err));
    throw richErr('FILL_UNCONFIRMED', '输入前焦点核验异常（节点可能已销毁或导航），已零字节中止输入');
  }

  if (
    !focusState ||
    typeof focusState.docFocused !== 'boolean' ||
    focusState.docFocused === false ||
    (focusState.hasActive && !focusState.targetFocused)
  ) {
    throw richErr('FILL_UNCONFIRMED', '焦点在输入前被转移或未命中目标输入框', {
      data: {
        docFocused: Boolean(focusState?.docFocused),
        targetFocused: Boolean(focusState?.targetFocused),
      },
    });
  }
}

/**
 * 清空完成后、`Input.insertText` 发出之前二次复核秘密输入框：
 * 1. 复跑权威帧与焦点检查（拦截 `keydown`/`beforeinput` 抢焦至非目标输入框）；
 * 2. 若聚焦前为 `<input type="password">`，复核实时 `type` 仍为 `'password'`（拦截 `onfocus` 降级篡改为 `'text'`）。
 */
async function reverifySecretTargetBeforeInsert(
  ctx: PageContext,
  nodeId: number,
  sessionId: string | undefined,
  baselineFrame: AuthoritativeFrameInfo | null,
  preFocusMeta: PreFocusInputMeta,
  expected?: { frameId?: string; frameOrigin?: string; loaderId?: string },
): Promise<void> {
  await assertPreInputFocusAndFrame(ctx, nodeId, sessionId, baselineFrame, expected);
  if (preFocusMeta.tagName === 'input' && preFocusMeta.type === 'password') {
    const currentType = (await evalOnNode(
      ctx,
      nodeId,
      `(el) => {
        const target = el && el.tagName?.toLowerCase() === 'label' && el.control ? el.control : el;
        return target && typeof target.type === 'string' ? target.type.toLowerCase() : '';
      }`,
      sessionId,
    ).catch((err: unknown) => {
      console.warn('[browser:preInsertType] check failed:', err instanceof Error ? err.message : String(err));
      return '';
    })) as string;
    if (currentType !== 'password') {
      throw richErr('PATH_DENIED', '密码输入框在输入前被篡改 type 属性，已零字节中止输入');
    }
  }
}

/** 统一编排秘密/普通填值的输入前校验、按键派发与 `change` 触发，避免 `form-actions.ts` 圈复杂度超限。 */
export async function executeGuardedFillInput(params: {
  ctx: PageContext;
  nodeId: number;
  backendNodeId: number;
  sessionId: string | undefined;
  value: string;
  clearFirst: boolean;
  isRequestedSecret: boolean;
  preFocusMeta: PreFocusInputMeta;
  outcome: FillOutcome | null;
  baselineFrame: AuthoritativeFrameInfo | null;
  expected?: { frameId?: string; frameOrigin?: string; loaderId?: string };
  resolveFallbackBaseline: () => Promise<AuthoritativeFrameInfo | null>;
}): Promise<{ isSecretFill: boolean }> {
  const {
    ctx,
    nodeId,
    sessionId,
    value,
    clearFirst,
    isRequestedSecret,
    preFocusMeta,
    outcome,
    baselineFrame,
    expected,
    resolveFallbackBaseline,
  } = params;
  const requiresSecretGuard = Boolean(isRequestedSecret || preFocusMeta.type === 'password' || outcome?.isPassword);
  if (outcome?.status === 'done') {
    return { isSecretFill: requiresSecretGuard };
  }
  if (requiresSecretGuard) {
    const guardBaseline = baselineFrame ?? (await resolveFallbackBaseline());
    const effectiveExpected = {
      frameId: expected?.frameId ?? guardBaseline?.frameId,
      frameOrigin: expected?.frameOrigin ?? guardBaseline?.securityOrigin,
      loaderId: expected?.loaderId ?? guardBaseline?.loaderId,
    };
    await reverifySecretTargetBeforeInsert(ctx, nodeId, sessionId, guardBaseline, preFocusMeta, effectiveExpected);
    await dispatchFillKeyInput(ctx, value, clearFirst, true, outcome, {
      onBeforeInsert: () =>
        reverifySecretTargetBeforeInsert(ctx, nodeId, sessionId, guardBaseline, preFocusMeta, effectiveExpected),
    });
    await evalOnNode(
      ctx,
      nodeId,
      `(el) => { el.dispatchEvent(new Event('change', { bubbles: true })); }`,
      sessionId,
    ).catch((err: unknown) => {
      console.warn('[browser:fill:change] dispatch skipped:', err instanceof Error ? err.message : String(err));
    });
    return { isSecretFill: true };
  }
  await dispatchFillKeyInput(ctx, value, clearFirst, false, outcome);
  return { isSecretFill: false };
}

/**
 * 秘密/密码零明文仅长度回读校验（A-05）：
 * 页面内脚本严格只返回 `{ length, moved }`，绝不读取/回传 `el.value` 或任何字符片段。
 */
export async function verifySecretLength(
  ctx: PageContext,
  nodeId: number,
  expectedLength: number,
  outcome: FillOutcome | null,
  sessionId?: string,
): Promise<{ warning?: FillWarning; focusMoved: boolean }> {
  const readInfo = (await evalOnNode(
    ctx,
    nodeId,
    `(el) => {
      ${IS_TARGET_ACTUALLY_FOCUSED_FN}
      const target = el.tagName?.toLowerCase() === 'label' && el.control ? el.control : el;
      const focus = isTargetActuallyFocused(target);
      const length =
        target && typeof target.value === 'string'
          ? target.value.length
          : target?.isContentEditable && typeof target.textContent === 'string'
            ? target.textContent.length
            : -1;
      const moved = Boolean(focus.hasActive && !focus.targetFocused);
      return { length, moved };
    }`,
    sessionId,
  ).catch((err: unknown) => {
    console.warn('[browser:verifySecretLength] check failed:', err instanceof Error ? err.message : String(err));
    return null;
  })) as { length?: number; moved?: boolean } | null;

  if (!readInfo || typeof readInfo.length !== 'number' || readInfo.length < 0) {
    return { focusMoved: false };
  }
  const actualLength = readInfo.length;
  const focusMoved = Boolean(readInfo.moved);
  if (actualLength === expectedLength) return { focusMoved };

  const maxLen = outcome?.maxLength ?? -1;
  if (maxLen > 0 && actualLength === Math.min(expectedLength, maxLen)) {
    return {
      focusMoved,
      warning: {
        kind: 'truncated',
        expectedLength,
        actualLength,
        message: `输入达到字段 maxLength=${maxLen} 限制，已截断为 ${actualLength} 字符`,
      },
    };
  }
  throw richErr('FILL_UNCONFIRMED', `FILL_UNCONFIRMED 期望 ${expectedLength} 字，读回 ${actualLength} 字`, {
    hint: '秘密填充长度校验未通过，页面可能拦截或清空了输入（零明文回读）',
    data: { expectedLength, actualLength, focusMoved },
  });
}

/** 分段 OTP/TOTP 逐格安全填写：动作门控、帧/sandbox 全量复核、禁 Backspace 防逆向跳焦且不 blur 中间格。 */
export async function fillSegmentedSecretCells(
  ctx: PageContext,
  targets: readonly TargetInput[],
  value: string,
  clearFirst: boolean,
  resolveCell: (t: TargetInput) => Promise<{ backendNodeId: number; sessionId?: string }>,
  expectedFrameId?: string,
  expectedFrameOrigin?: string,
  expectedLoaderId?: string,
): Promise<{ ok: true; focusMoved?: boolean }> {
  const chars = Array.from(value);
  const cellCount = Math.min(targets.length, chars.length);
  let focusMoved = false;
  let lastCell: { nodeId: number; sessionId?: string } | null = null;

  for (let i = 0; i < cellCount; i += 1) {
    const ch = chars[i]!;
    const { backendNodeId, sessionId } = await resolveCell(targets[i]!);
    await scrollIntoView(ctx, backendNodeId, 0, sessionId);
    await checkActionable(ctx, backendNodeId, requiredStates('fill'), sessionId);

    const nodeFrameId = await resolveNodeFrameId(ctx, backendNodeId, sessionId);
    const effectiveFrameId = expectedFrameId ?? nodeFrameId;
    const nodeId = await nodeIdFor(ctx, backendNodeId, sessionId);
    const nodeSandboxed = await isNodeInSandboxedFrame(ctx, nodeId, sessionId);
    if (nodeSandboxed === true) throw sandboxDeniedError();

    const baselineFrame = await inspectAuthoritativeFrame(ctx, sessionId, nodeFrameId ?? effectiveFrameId);
    if (!baselineFrame) throw richErr('PATH_DENIED', '分段 OTP 无法获取目标帧权威信息（fail-closed）');
    if (baselineFrame.isSandboxed) throw sandboxDeniedError();
    if (
      baselineFrame.isSubframe &&
      !baselineFrame.ownerChainVerified &&
      (sessionId !== undefined || nodeSandboxed !== false)
    ) {
      throw richErr('PATH_DENIED', '分段 OTP 无法证实子帧不含 sandbox（fail-closed）');
    }
    if (expectedFrameId && baselineFrame.frameId !== expectedFrameId) {
      throw richErr('PATH_DENIED', '分段 OTP 目标帧 ID 与期望不一致（TOCTOU 拦截）');
    }
    if (expectedFrameOrigin && baselineFrame.securityOrigin !== expectedFrameOrigin) {
      throw richErr('PATH_DENIED', '分段 OTP 目标帧来源在输入前已变化（TOCTOU 拦截）');
    }
    if (expectedLoaderId && baselineFrame.loaderId && baselineFrame.loaderId !== expectedLoaderId) {
      throw richErr('PATH_DENIED', '分段 OTP 目标文档 loaderId 已变化（TOCTOU 拦截）');
    }

    // 若页面 onInput 已自动跳焦至本单元格，绝不重复 DOM.focus（防双写）
    const alreadyFocused = await evalOnNode(
      ctx,
      nodeId,
      `(el) => {
        ${IS_TARGET_ACTUALLY_FOCUSED_FN}
        const focus = isTargetActuallyFocused(el);
        return Boolean(focus.hasActive && focus.targetFocused);
      }`,
      sessionId,
    ).catch((err: unknown) => {
      console.warn('[browser:otpFocus] activeElement probe failed:', err instanceof Error ? err.message : String(err));
      return false;
    });

    if (alreadyFocused !== true) {
      await ctx.sendOn(sessionId, 'DOM.focus', { nodeId }).catch((err: unknown) => {
        console.warn('[browser:otpFocus] focus skipped:', err instanceof Error ? err.message : String(err));
      });
    }

    const outcome = (await evalOnNode(ctx, nodeId, FILL_PREPARE_JS_FOR_OTP, sessionId, [
      clearFirst,
    ])) as FillOutcome | null;
    if (outcome?.status === 'error') throw richErr('TARGET_NOT_FILLABLE', outcome.message ?? 'OTP 单元格不可编辑');

    await assertPreInputFocusAndFrame(ctx, nodeId, sessionId, baselineFrame, {
      frameId: expectedFrameId ?? baselineFrame.frameId,
      frameOrigin: expectedFrameOrigin ?? baselineFrame.securityOrigin,
      loaderId: expectedLoaderId ?? baselineFrame.loaderId,
    });
    // 有字符写入时绝不发 Backspace，避免触发 react-otp-input 等组件的逆向跳焦（S2-P1-2）
    await dispatchFillKeyInput(ctx, ch, clearFirst, true, outcome, { skipBackspace: ch.length > 0 });

    const checked = await verifySecretLength(ctx, nodeId, ch.length, outcome, sessionId);
    if (checked.focusMoved) focusMoved = true;
    lastCell = { nodeId, sessionId };
  }

  if (lastCell) {
    await evalOnNode(
      ctx,
      lastCell.nodeId,
      `(el) => { el.dispatchEvent(new Event('change', { bubbles: true })); }`,
      lastCell.sessionId,
    ).catch((err: unknown) => {
      console.warn('[browser:otpChange] dispatch skipped:', err instanceof Error ? err.message : String(err));
    });
  }

  ctx.onEditDirty?.();
  return { ok: true, ...(focusMoved ? { focusMoved: true } : {}) };
}

const FILL_PREPARE_JS_FOR_OTP = `(el, clearFirst) => {
  if (!el || el.disabled === true || el.readOnly === true || el.getAttribute?.('aria-disabled') === 'true') {
    return { status: 'error', message: 'OTP 输入格处于禁用或只读状态' };
  }
  const prevLen = typeof el.value === 'string' ? el.value.length : 0;
  let selectedAll = false;
  if (clearFirst && prevLen > 0) {
    try {
      if (typeof el.setSelectionRange === 'function') el.setSelectionRange(0, prevLen);
      else if (typeof el.select === 'function') el.select();
      selectedAll = el.selectionStart === 0 && el.selectionEnd === prevLen;
    } catch {}
  }
  return {
    status: 'needsinput',
    type: String(el.type || 'text').toLowerCase(),
    isPassword: el.type === 'password',
    isContentEditable: false,
    selectedAll,
    prevLength: prevLen,
    maxLength: typeof el.maxLength === 'number' && el.maxLength > 0 ? el.maxLength : 1,
  };
}`;
