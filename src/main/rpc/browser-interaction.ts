/**
 * 浏览器域交互类 RPC 端点（弹窗策略、页面点击/输入/拖拽/上传、键鼠底层与复合编排）。
 */
import {
  keyboardDown,
  keyboardInsert,
  keyboardPaste,
  keyboardPress,
  keyboardType,
  keyboardUp,
  mouseClick,
  mouseDown,
  mouseMove,
  mouseUp,
  mouseWheel,
} from '../browser/keymouse.ts';
import {
  executeBatch,
  executeFindAction,
  hasWriteSteps,
  parseBatchLines,
  type BatchStep,
} from '../browser/ops/batch.ts';
import { targetFromBy } from '../browser/ops/inspector.ts';
import {
  asClickOptions,
  asFillOptions,
  asFocusOptions,
  asMouseButton,
  asPasteContent,
  asSelectValue,
  asStringArray,
  asStringOrList,
  asTargetInput,
} from '../browser/parse-params.ts';
import { withOptionalDelta } from './browser-helpers.ts';
import { RpcError, type RpcDomainTable } from './types.ts';

export const browserInteractionEndpoints: RpcDomainTable = {
  // ── 弹窗处理（dialog）──────────────────────────────────────────
  'browser.acceptDialog': {
    kind: 'change',
    summary: '确认当前 JS 对话框',
    params: ['id', 'prompt?', 'leaseId', 'includeDelta?'],
    gate: 'dialog',
    wake: true,
    handler: (ctx) => withOptionalDelta(ctx, () => ctx.controller().acceptDialog(ctx.optStr('prompt'))),
  },
  'browser.dismissDialog': {
    kind: 'change',
    summary: '取消当前 JS 对话框',
    params: ['id', 'leaseId', 'includeDelta?'],
    gate: 'dialog',
    wake: true,
    handler: (ctx) => withOptionalDelta(ctx, () => ctx.controller().dismissDialog()),
  },
  'browser.dialogPolicy': {
    kind: 'change',
    summary: '设置自动弹窗处理策略（none/accept/dismiss）',
    params: ['id', 'policy', 'leaseId'],
    gate: 'dialog',
    wake: true,
    handler: (ctx) =>
      ctx
        .controller()
        .setDialogPolicy(
          ctx.params.policy === 'accept' || ctx.params.policy === 'dismiss' ? ctx.params.policy : 'none',
        ),
  },

  // ── 页面输入动作（input：租约 + 临时在屏挂接 + 弹窗保护）───────
  'browser.click': {
    kind: 'change',
    summary: '等待可用性并点击元素（支持 newTab/humanize/ActionDelta）',
    params: ['id', 'target', 'leaseId', 'newTab?', 'humanize?', 'includeDelta?'],
    gate: 'input',
    wake: true,
    handler: (ctx) =>
      withOptionalDelta(ctx, () =>
        ctx.controller().click(asTargetInput(ctx.params.target), asClickOptions(ctx.params)),
      ),
  },
  'browser.dblclick': {
    kind: 'change',
    summary: '真实两连击状态机双击元素',
    params: ['id', 'target', 'leaseId', 'includeDelta?'],
    gate: 'input',
    wake: true,
    handler: (ctx) =>
      withOptionalDelta(ctx, () =>
        ctx.controller().dblclick(asTargetInput(ctx.params.target), asClickOptions(ctx.params)),
      ),
  },
  'browser.hover': {
    kind: 'change',
    summary: '悬停元素',
    params: ['id', 'target', 'leaseId', 'includeDelta?'],
    gate: 'input',
    wake: true,
    handler: (ctx) =>
      withOptionalDelta(ctx, () =>
        ctx.controller().hover(asTargetInput(ctx.params.target), asClickOptions(ctx.params)),
      ),
  },
  'browser.drag': {
    kind: 'change',
    summary: '拖拽元素（支持 before/after/center 与 HTML5 降级）',
    params: ['id', 'source', 'target', 'leaseId', 'placement?', 'includeDelta?'],
    gate: 'input',
    wake: true,
    handler: (ctx) =>
      withOptionalDelta(ctx, () =>
        ctx
          .controller()
          .drag(asTargetInput(ctx.params.source), asTargetInput(ctx.params.target), asClickOptions(ctx.params)),
      ),
  },
  'browser.drop': {
    kind: 'change',
    summary: '向拖放区注入本地文件 DataTransfer',
    params: ['id', 'target', 'paths', 'leaseId', 'includeDelta?'],
    gate: 'input',
    wake: true,
    handler: (ctx) =>
      withOptionalDelta(ctx, () =>
        ctx.controller().dropFiles(asTargetInput(ctx.params.target), asStringArray(ctx.params.paths), {
          timeoutMs: ctx.num('timeoutMs'),
        }),
      ),
  },
  'browser.fill': {
    kind: 'change',
    summary: '智能清空并填写表单/富文本/表格单元格（支持 --submit）',
    params: ['id', 'target', 'value', 'leaseId', 'submit?', 'includeDelta?'],
    gate: 'input',
    wake: true,
    handler: (ctx) => {
      if (typeof ctx.params.value !== 'string') {
        throw Object.assign(new Error('missing string param: value'), { code: 'BAD_REQUEST' });
      }
      return withOptionalDelta(ctx, () =>
        ctx.controller().fill(asTargetInput(ctx.params.target), ctx.params.value as string, asFillOptions(ctx.params)),
      );
    },
  },
  'browser.selectOption': {
    kind: 'change',
    summary: '选择下拉选项（原生 select + ARIA combobox/listbox/多值 chip）',
    params: ['id', 'target', 'value', 'leaseId', 'by?', 'includeDelta?'],
    gate: 'input',
    wake: true,
    handler: (ctx) =>
      withOptionalDelta(ctx, () =>
        ctx.controller().selectOption(asTargetInput(ctx.params.target), asSelectValue(ctx.params.value), {
          timeoutMs: ctx.num('timeoutMs'),
          by:
            ctx.params.by === 'value' ||
            ctx.params.by === 'label' ||
            ctx.params.by === 'index' ||
            ctx.params.by === 'auto'
              ? ctx.params.by
              : undefined,
        }),
      ),
  },
  'browser.check': {
    kind: 'change',
    summary: '幂等勾选 checkbox/radio/switch',
    params: ['id', 'target', 'leaseId', 'includeDelta?'],
    gate: 'input',
    wake: true,
    handler: (ctx) =>
      withOptionalDelta(ctx, () =>
        ctx.controller().check(asTargetInput(ctx.params.target), { timeoutMs: ctx.num('timeoutMs') }),
      ),
  },
  'browser.uncheck': {
    kind: 'change',
    summary: '幂等取消勾选 checkbox/switch',
    params: ['id', 'target', 'leaseId', 'includeDelta?'],
    gate: 'input',
    wake: true,
    handler: (ctx) =>
      withOptionalDelta(ctx, () =>
        ctx.controller().uncheck(asTargetInput(ctx.params.target), { timeoutMs: ctx.num('timeoutMs') }),
      ),
  },
  'browser.scrollIntoView': {
    kind: 'change',
    summary: '将元素居中滚动至视口内',
    params: ['id', 'target', 'leaseId'],
    gate: 'input',
    wake: true,
    handler: (ctx) => ctx.controller().scrollIntoView(asTargetInput(ctx.params.target)),
  },
  'browser.focus': {
    kind: 'change',
    summary: '聚焦目标元素',
    params: ['id', 'target', 'leaseId', 'includeDelta?'],
    gate: 'input',
    wake: true,
    handler: (ctx) =>
      withOptionalDelta(ctx, () =>
        ctx.controller().focus(asTargetInput(ctx.params.target), asFocusOptions(ctx.params)),
      ),
  },
  'browser.press': {
    kind: 'change',
    summary: '发送按键/组合键',
    params: ['id', 'target?', 'key|chord', 'leaseId', 'includeDelta?'],
    gate: 'input',
    wake: true,
    handler: (ctx) =>
      withOptionalDelta(ctx, () => {
        if (ctx.params.target === undefined) return ctx.controller().press(ctx.str('key'));
        return ctx.controller().press(asTargetInput(ctx.params.target), ctx.str('chord'), {
          delay: ctx.num('delay'),
          timeoutMs: ctx.num('timeoutMs'),
        });
      }),
  },
  'browser.setInputFiles': {
    kind: 'change',
    summary: '向 file input 注入本地文件',
    params: ['id', 'target', 'paths', 'leaseId', 'includeDelta?'],
    gate: 'input',
    wake: true,
    handler: (ctx) =>
      withOptionalDelta(ctx, () =>
        ctx.controller().setInputFiles(asTargetInput(ctx.params.target), asStringOrList(ctx.params.paths)),
      ),
  },
  'browser.mouseClick': {
    kind: 'change',
    summary: '按视口坐标触发鼠标点击',
    params: ['id', 'x', 'y', 'button?', 'clickCount?', 'delay?', 'leaseId'],
    gate: 'input',
    wake: true,
    handler: (ctx) => mouseClick(ctx.controller().page, ctx.reqNum('x'), ctx.reqNum('y'), asClickOptions(ctx.params)),
  },
  'browser.mouseMove': {
    kind: 'change',
    summary: '移动鼠标指针到视口坐标',
    params: ['id', 'x', 'y', 'label?', 'leaseId'],
    gate: 'input',
    wake: true,
    handler: (ctx) =>
      mouseMove(ctx.controller().page, ctx.reqNum('x'), ctx.reqNum('y'), { label: ctx.optStr('label') }),
  },
  'browser.mouseDown': {
    kind: 'change',
    summary: '按下鼠标按键',
    params: ['id', 'button?', 'x?', 'y?', 'leaseId'],
    gate: 'input',
    wake: true,
    handler: (ctx) =>
      mouseDown(ctx.controller().page, { button: asMouseButton(ctx.params.button), x: ctx.num('x'), y: ctx.num('y') }),
  },
  'browser.mouseUp': {
    kind: 'change',
    summary: '释放鼠标按键',
    params: ['id', 'button?', 'x?', 'y?', 'leaseId'],
    gate: 'input',
    wake: true,
    handler: (ctx) =>
      mouseUp(ctx.controller().page, { button: asMouseButton(ctx.params.button), x: ctx.num('x'), y: ctx.num('y') }),
  },
  'browser.mouseWheel': {
    kind: 'change',
    summary: '触发鼠标滚轮滚动',
    params: ['id', 'deltaX?', 'deltaY?', 'label?', 'leaseId'],
    gate: 'input',
    wake: true,
    handler: (ctx) =>
      mouseWheel(ctx.controller().page, ctx.num('deltaX') ?? 0, ctx.num('deltaY') ?? 0, { label: ctx.optStr('label') }),
  },
  'browser.keyboardDown': {
    kind: 'change',
    summary: '按住指定键盘按键',
    params: ['id', 'key', 'leaseId'],
    gate: 'input',
    wake: true,
    handler: (ctx) => keyboardDown(ctx.controller().page, ctx.str('key')),
  },
  'browser.keyboardUp': {
    kind: 'change',
    summary: '释放指定键盘按键',
    params: ['id', 'key', 'leaseId'],
    gate: 'input',
    wake: true,
    handler: (ctx) => keyboardUp(ctx.controller().page, ctx.str('key')),
  },
  'browser.keyboardPress': {
    kind: 'change',
    summary: '按下并释放按键或组合键',
    params: ['id', 'chord', 'delay?', 'leaseId'],
    gate: 'input',
    wake: true,
    handler: (ctx) => keyboardPress(ctx.controller().page, ctx.str('chord'), { delay: ctx.num('delay') }),
  },
  'browser.keyboardType': {
    kind: 'change',
    summary: '逐字符键入文本',
    params: ['id', 'text', 'delay?', 'leaseId'],
    gate: 'input',
    wake: true,
    handler: (ctx) => keyboardType(ctx.controller().page, ctx.str('text'), { delay: ctx.num('delay') }),
  },
  'browser.keyboardInsert': {
    kind: 'change',
    summary: '直接向当前焦点插入文本（不走逐键仿真）',
    params: ['id', 'text', 'leaseId'],
    gate: 'input',
    wake: true,
    handler: (ctx) => keyboardInsert(ctx.controller().page, ctx.str('text')),
  },
  'browser.keyboardPaste': {
    kind: 'change',
    summary: '将纯文本或 HTML 粘贴到当前焦点',
    params: ['id', 'content', 'leaseId'],
    gate: 'input',
    wake: true,
    handler: (ctx) => keyboardPaste(ctx.controller().page, asPasteContent(ctx.params.content)),
  },

  // ── 复合编排（custom：读免租约、写必须过租约与输入上下文）──────
  'browser.find': {
    kind: 'change',
    summary: '语义定位器一步定位并执行动作或读取状态',
    params: ['id', 'by', 'spec', 'action', 'value?', 'name?', 'attr?', 'leaseId?'],
    gate: 'custom',
    wake: true,
    handler: async (ctx) => {
      const id = ctx.str('id');
      const target = targetFromBy(ctx.str('by'), ctx.str('spec'), ctx.optStr('name'));
      const action = ctx.str('action');
      const value =
        action === 'fill' || action === 'press' || action === 'select' ? ctx.str('value') : ctx.optStr('value');
      return executeFindAction({
        controller: ctx.controller(id),
        target,
        action,
        value,
        attr: ctx.optStr('attr'),
        runInput: (fn) => {
          ctx.assertWritable(id);
          return ctx.runWithInput(id, () => fn());
        },
      });
    },
  },
  'browser.batch': {
    kind: 'change',
    summary: '顺序互斥批处理（非原子，失败不回滚）并返回逐步状态摘要与 Delta Receipt',
    params: ['id', 'steps|script', 'bail?', 'noChanges?', 'leaseId?'],
    gate: 'custom',
    wake: true,
    handler: async (ctx) => {
      const id = ctx.str('id');
      const steps: BatchStep[] = Array.isArray(ctx.params.steps)
        ? (ctx.params.steps as BatchStep[])
        : typeof ctx.params.script === 'string'
          ? parseBatchLines(ctx.params.script)
          : [];
      if (steps.length === 0) throw new RpcError('BAD_REQUEST', 'batch steps or script is empty');
      if (hasWriteSteps(steps)) ctx.assertWritable(id);
      const c = ctx.controller(id);
      return executeBatch({
        steps,
        bail: Boolean(ctx.params.bail),
        noChanges: Boolean(ctx.params.noChanges),
        controller: c,
        store: ctx.deps.store,
        networkEntries: () => ctx.deps.manager.networkEntries(id),
        networkEntriesSince:
          typeof ctx.deps.manager.networkEntriesSince === 'function'
            ? (afterId) => ctx.deps.manager.networkEntriesSince(id, afterId)
            : undefined,
        prepareInput: (fn) => ctx.runWithInput(id, () => fn()),
        prepareScreenshot: (fn) =>
          typeof ctx.deps.manager.withScreenshotContext === 'function'
            ? ctx.deps.manager.withScreenshotContext(id, ctx.space, fn)
            : fn(),
      });
    },
  },
};
