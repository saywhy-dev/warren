import type {
  ActionDelta,
  ActionSideEffects,
  BatchResult,
  BatchStepOutcome,
  BatchStopReason,
  BatchSummary,
  NetworkEntry,
  RefHealNotice,
  SiteNote,
  SnapshotResult,
  TargetInput,
} from '../../../shared/types.ts';
import { abortableSleep, type PageContext } from '../ctx.ts';
import { mouseWheel } from '../keymouse.ts';
import { foldDeltaItems, summarizeApiNetworkDelta } from './action-delta.ts';
import { hasWriteSteps, parseBatchLines, type BatchStep } from './batch-parser.ts';
import { diffSnapshots, type SnapshotDiffResult } from './diff.ts';
import {
  checkTargetState,
  readTargetProperty,
  targetFromBy,
  type InspectProp,
  type InspectState,
} from './inspector.ts';
import { readPage } from './reader.ts';
import { formatCompactSnapshot } from './snapshot-compact.ts';
import { ignoreExpectedCleanupError } from '../../../shared/expected-error.ts';

export { hasWriteSteps, parseBatchLines, type BatchStep };

export interface BatchStepResult {
  step: number;
  cmd: string;
  ok: boolean;
  outcome?: BatchStepOutcome;
  result?: unknown;
  error?: { code: string; message: string; details?: unknown };
}

export interface BatchDeltaReceipt {
  urlChanged: boolean;
  titleChanged: boolean;
  url: string;
  title: string;
  events: unknown[];
  networkSummary: string[];
  interactiveDelta: SnapshotDiffResult;
  /** 统一精简 ActionDelta 视图，供紧凑回执渲染器直接消费。 */
  actionDelta?: ActionDelta;
}

export interface BatchHardStop {
  code: string;
  step: number;
  completedSteps: number;
  message: string;
  details?: unknown;
}

export interface BatchClient {
  /** 真实 BrowserController 提供只读页面上下文，轻量单测桩可省略并走可选回调。 */
  readonly page?: PageContext;
  currentUrl(): string;
  title(): Promise<string>;
  navigate(url: string): Promise<unknown>;
  goBack(): void;
  goForward(): void;
  reload(): Promise<unknown>;
  click(target: TargetInput): Promise<unknown>;
  dblclick(target: TargetInput): Promise<unknown>;
  hover(target: TargetInput): Promise<unknown>;
  focus(target: TargetInput): Promise<unknown>;
  fill(target: TargetInput, value: string, opts?: { submit?: boolean }): Promise<unknown>;
  selectOption(target: TargetInput, value: string): Promise<unknown>;
  press(target: string | TargetInput, chord?: string): Promise<unknown>;
  check?(target: TargetInput): Promise<unknown>;
  uncheck?(target: TargetInput): Promise<unknown>;
  setInputFiles?(target: TargetInput, files: string | string[]): Promise<unknown>;
  acceptDialog?(prompt?: string): Promise<unknown>;
  dismissDialog?(): Promise<unknown>;
  mouseWheel?(deltaX: number, deltaY: number): Promise<unknown>;
  scrollIntoView?(target: TargetInput): Promise<unknown>;
  selectFrame?(ref: string): Promise<unknown>;
  screenshot?(opts?: { path?: string; fullPage?: boolean; annotate?: boolean }): Promise<unknown>;
  waitFor?(predicate: {
    text?: string;
    selector?: string;
    url?: string;
    loadState?: 'load' | 'domcontentloaded' | 'networkidle';
  }): Promise<void>;
  waitForLoadState?(state: 'load' | 'domcontentloaded' | 'networkidle', opts?: { timeoutMs?: number }): Promise<void>;
  smartSettle?(opts?: { maxWaitMs?: number; quietMs?: number }): Promise<unknown>;
  waitForTimeout(ms: number): Promise<void>;
  snapshot(opts?: { interactiveOnly?: boolean; urls?: boolean; maxDepth?: number }): Promise<SnapshotResult['nodes']>;
  snapshotWithRefs(opts?: {
    interactiveOnly?: boolean;
    urls?: boolean;
    maxDepth?: number;
  }): Promise<SnapshotResult['nodes']>;
  events(): Promise<unknown[]>;
  evaluate(fn: string, arg?: unknown): Promise<unknown>;
  getProp?(prop: InspectProp, target?: TargetInput, attr?: string): Promise<unknown>;
  checkState?(state: InspectState, target: TargetInput): Promise<boolean>;
  peekUnhandledSideEffects?(): ActionSideEffects;
  consumeHealedRefs?(): RefHealNotice[];
  lastNavigationError?(): { url: string; error: string; at: string } | null;
}

export interface BatchNoteStore {
  getSiteNote(site: string): SiteNote | undefined;
  setSiteNote(site: string, content: string, updatedBy?: string): SiteNote;
  appendSiteNote(site: string, text: string, updatedBy?: string): SiteNote;
  matchSiteNotesForUrl(url: string): SiteNote[];
}

const READ_INSPECT_PROPS = new Set<InspectProp>(['url', 'title', 'text', 'html', 'value', 'attr', 'box']);
const READ_INSPECT_STATES = new Set<InspectState>(['visible', 'enabled', 'checked']);

function badRequest(message: string): Error {
  return Object.assign(new Error(message), { code: 'BAD_REQUEST' });
}

/** 读取目标属性，优先走统一 `inspector.ts` 并兼容轻量测试桩。 */
export async function inspectPropOnClient(
  controller: BatchClient,
  prop: InspectProp,
  target?: TargetInput,
  attr?: string,
): Promise<unknown> {
  if (controller.page) return readTargetProperty(controller.page, prop, target, attr);
  if (controller.getProp) return controller.getProp(prop, target, attr);
  throw Object.assign(new Error('getProp 不可用'), { code: 'INTERNAL' });
}

/** 读取目标布尔状态，优先走统一 `inspector.ts` 并兼容轻量测试桩。 */
export async function inspectStateOnClient(
  controller: BatchClient,
  state: InspectState,
  target: TargetInput,
): Promise<boolean> {
  if (controller.page) return checkTargetState(controller.page, state, target);
  if (controller.checkState) return controller.checkState(state, target);
  throw Object.assign(new Error('checkState 不可用'), { code: 'INTERNAL' });
}

/** 统一派发 `find` / 单目标元素操作，供 `executeBatch` 与 `browser.find` RPC 共用。 */
export async function executeFindAction(options: {
  controller: BatchClient;
  target: TargetInput;
  action: string;
  value?: string;
  attr?: string;
  runInput?: <T>(fn: () => Promise<T>) => Promise<T>;
}): Promise<unknown> {
  const { controller, target, action, value, attr } = options;
  if (READ_INSPECT_PROPS.has(action as InspectProp) && action !== 'url' && action !== 'title') {
    return inspectPropOnClient(controller, action as InspectProp, target, attr ?? value);
  }
  if (READ_INSPECT_STATES.has(action as InspectState)) {
    return { ok: await inspectStateOnClient(controller, action as InspectState, target) };
  }
  const runInput = options.runInput ?? ((fn) => fn());
  switch (action) {
    case 'click':
      return runInput(() => controller.click(target));
    case 'dblclick':
      return runInput(() => controller.dblclick(target));
    case 'hover':
      return runInput(() => controller.hover(target));
    case 'focus':
      return runInput(() => controller.focus(target));
    case 'check':
      if (!controller.check) throw Object.assign(new Error('check 不可用'), { code: 'INTERNAL' });
      return runInput(() => controller.check!(target));
    case 'uncheck':
      if (!controller.uncheck) throw Object.assign(new Error('uncheck 不可用'), { code: 'INTERNAL' });
      return runInput(() => controller.uncheck!(target));
    case 'fill':
      return runInput(() => controller.fill(target, value ?? ''));
    case 'press':
      return runInput(() => controller.press(target, value ?? 'Enter'));
    case 'select':
      return runInput(() => controller.selectOption(target, value ?? ''));
    default:
      throw badRequest(`未知 find 动作：${action}`);
  }
}

/**
 * 计算本次批处理期间新增的网络请求摘要。
 */
export function summarizeNetworkDelta(before: NetworkEntry[], after: NetworkEntry[]): string[] {
  let added: NetworkEntry[];
  const lastBeforeId = before.length > 0 ? before[before.length - 1]!.id : undefined;
  const hasIds = after.some((e) => typeof e.id === 'number');
  if (hasIds) {
    const cursor = typeof lastBeforeId === 'number' ? lastBeforeId : 0;
    added = after.filter((e) => typeof e.id === 'number' && e.id > cursor);
  } else {
    const start = Math.min(before.length, after.length);
    added = after.slice(start);
  }
  return added.slice(-20).map((entry) => {
    let shortUrl = entry.url;
    if (URL.canParse(entry.url)) {
      const u = new URL(entry.url);
      shortUrl = `${u.pathname}${u.search}`;
    }
    return `${entry.method} ${shortUrl} -> ${entry.status || (entry.error ?? 'ERR')}`;
  });
}

interface StepExecCtx {
  controller: BatchClient;
  store?: BatchNoteStore;
  runInput: <T>(fn: () => Promise<T>) => Promise<T>;
  runScreenshot: <T>(fn: () => Promise<T>) => Promise<T>;
}

async function execHistoryStep(cmd: 'back' | 'forward', ctx: StepExecCtx): Promise<unknown> {
  if (cmd === 'back') ctx.controller.goBack();
  else ctx.controller.goForward();
  if (ctx.controller.waitForLoadState) {
    await ctx.controller.waitForLoadState('domcontentloaded', { timeoutMs: 3000 }).catch((err: unknown) => {
      const code = (err as { code?: string } | null)?.code;
      if (code === 'TIMEOUT' || code === 'PLUGIN_CALL_CANCELLED') return;
      ignoreExpectedCleanupError(err, 'cdp-node-gone', { context: 'browser:batch:historyWait' });
    });
  }
  return { url: ctx.controller.currentUrl() };
}

async function execScrollStep(step: Extract<BatchStep, { cmd: 'scroll' }>, ctx: StepExecCtx): Promise<unknown> {
  const amt = step.amount ?? 500;
  const dx = step.direction === 'left' ? -amt : step.direction === 'right' ? amt : 0;
  const dy = step.direction === 'up' ? -amt : step.direction === 'down' || !step.direction ? amt : 0;
  if (ctx.controller.page) return ctx.runInput(() => mouseWheel(ctx.controller.page!, dx, dy));
  if (ctx.controller.mouseWheel) return ctx.runInput(() => ctx.controller.mouseWheel!(dx, dy));
  return ctx.controller.evaluate(
    `() => { window.scrollBy(${dx}, ${dy}); return { x: window.scrollX, y: window.scrollY }; }`,
  );
}

async function execWaitStep(step: Extract<BatchStep, { cmd: 'wait' }>, ctx: StepExecCtx): Promise<unknown> {
  if (step.ms !== undefined) {
    await ctx.controller.waitForTimeout(step.ms);
    return { waitedMs: step.ms };
  }
  if (ctx.controller.waitFor) {
    await ctx.controller.waitFor({
      ...(step.selector ? { selector: step.selector } : {}),
      ...(step.text ? { text: step.text } : {}),
      ...(step.url ? { url: step.url } : {}),
      ...(step.loadState ? { loadState: step.loadState } : {}),
    });
  }
  return { ok: true };
}

async function execSnapshotStep(step: Extract<BatchStep, { cmd: 'snapshot' }>, ctx: StepExecCtx): Promise<unknown> {
  const nodes = await ctx.controller.snapshotWithRefs({
    interactiveOnly: step.interactive,
    urls: step.urls,
    maxDepth: step.maxDepth,
  });
  const url = ctx.controller.currentUrl();
  const title = await ctx.controller.title();
  if (!step.interactive) return { url, title, nodes };
  return formatCompactSnapshot({
    url,
    title,
    nodes,
    siteNotes: ctx.store?.matchSiteNotesForUrl(url),
    interactiveOnly: true,
    urls: step.urls,
    filter: step.filter,
    maxDepth: step.maxDepth,
  });
}

async function execNoteStep(step: Extract<BatchStep, { cmd: 'note' }>, ctx: StepExecCtx): Promise<unknown> {
  if (!ctx.store) throw Object.assign(new Error('store 不可用'), { code: 'INTERNAL' });
  if (step.action === 'set') return ctx.store.setSiteNote(step.site, step.text ?? '', 'agent');
  if (step.action === 'append') return ctx.store.appendSiteNote(step.site, step.text ?? '', 'agent');
  return ctx.store.getSiteNote(step.site) ?? null;
}

type MatchStep<S, K extends BatchStep['cmd']> = S extends { cmd: infer C } ? (K extends C ? S : never) : never;
type StepByCmd<K extends BatchStep['cmd']> = MatchStep<BatchStep, K>;

const STEP_HANDLERS: {
  [K in BatchStep['cmd']]: (step: StepByCmd<K>, ctx: StepExecCtx) => Promise<unknown>;
} = {
  goto: (step, ctx) => ctx.controller.navigate(step.url),
  open: (step, ctx) => ctx.controller.navigate(step.url),
  back: (_step, ctx) => execHistoryStep('back', ctx),
  forward: (_step, ctx) => execHistoryStep('forward', ctx),
  reload: (_step, ctx) => ctx.controller.reload(),
  click: (step, ctx) =>
    executeFindAction({ controller: ctx.controller, target: step.target, action: 'click', runInput: ctx.runInput }),
  dblclick: (step, ctx) =>
    executeFindAction({ controller: ctx.controller, target: step.target, action: 'dblclick', runInput: ctx.runInput }),
  hover: (step, ctx) =>
    executeFindAction({ controller: ctx.controller, target: step.target, action: 'hover', runInput: ctx.runInput }),
  focus: (step, ctx) =>
    executeFindAction({ controller: ctx.controller, target: step.target, action: 'focus', runInput: ctx.runInput }),
  check: (step, ctx) =>
    executeFindAction({ controller: ctx.controller, target: step.target, action: 'check', runInput: ctx.runInput }),
  uncheck: (step, ctx) =>
    executeFindAction({ controller: ctx.controller, target: step.target, action: 'uncheck', runInput: ctx.runInput }),
  scrollintoview: (step, ctx) =>
    ctx.controller.scrollIntoView
      ? ctx.runInput(() => ctx.controller.scrollIntoView!(step.target))
      : ctx.runInput(() => ctx.controller.hover(step.target)),
  scroll: execScrollStep,
  fill: (step, ctx) =>
    ctx.runInput(() => ctx.controller.fill(step.target, step.value, step.submit ? { submit: true } : undefined)),
  type: (step, ctx) =>
    ctx.runInput(() => ctx.controller.fill(step.target, step.value, step.submit ? { submit: true } : undefined)),
  press: (step, ctx) =>
    ctx.runInput(() =>
      step.target !== undefined ? ctx.controller.press(step.target, step.key) : ctx.controller.press(step.key),
    ),
  select: (step, ctx) => ctx.runInput(() => ctx.controller.selectOption(step.target, step.value)),
  wait: execWaitStep,
  dialog: async (step, ctx) => {
    if (step.action === 'accept' && ctx.controller.acceptDialog) return ctx.controller.acceptDialog(step.prompt);
    if (step.action === 'dismiss' && ctx.controller.dismissDialog) return ctx.controller.dismissDialog();
    throw Object.assign(new Error('dialog 控制不可用'), { code: 'INTERNAL' });
  },
  upload: async (step, ctx) => {
    if (!ctx.controller.setInputFiles) throw Object.assign(new Error('upload 不可用'), { code: 'INTERNAL' });
    return ctx.runInput(() => ctx.controller.setInputFiles!(step.target, step.files));
  },
  find: (step, ctx) =>
    executeFindAction({
      controller: ctx.controller,
      target: targetFromBy(step.by, step.spec, step.name),
      action: step.action,
      value: step.value,
      attr: step.attr,
      runInput: ctx.runInput,
    }),
  frame: async (step, ctx) => {
    if (!ctx.controller.selectFrame) throw Object.assign(new Error('frame 切换不可用'), { code: 'INTERNAL' });
    return ctx.controller.selectFrame(step.target);
  },
  eval: (step, ctx) => ctx.controller.evaluate(`() => (${step.expr})`),
  screenshot: async (step, ctx) => {
    if (!ctx.controller.screenshot) throw Object.assign(new Error('screenshot 不可用'), { code: 'INTERNAL' });
    return ctx.runScreenshot(() =>
      ctx.controller.screenshot!({ path: step.path, fullPage: step.fullPage, annotate: step.annotate }),
    );
  },
  snapshot: execSnapshotStep,
  read: (step, ctx) =>
    readPage(ctx.controller, {
      selector: step.selector,
      data: step.data,
      links: step.links,
      scroll: step.scroll,
      outline: step.outline,
      filter: step.filter,
      siteNotes: ctx.store?.matchSiteNotesForUrl(ctx.controller.currentUrl()),
    }),
  get: (step, ctx) => inspectPropOnClient(ctx.controller, step.prop, step.target, step.attr),
  is: (step, ctx) => inspectStateOnClient(ctx.controller, step.state, step.target),
  note: execNoteStep,
};

function runBatchStep(step: BatchStep, ctx: StepExecCtx): Promise<unknown> {
  const handler = STEP_HANDLERS[step.cmd] as (s: BatchStep, c: StepExecCtx) => Promise<unknown>;
  return handler(step, ctx);
}

const HARD_STOP_CODES = new Set(['CONTROL_REVOKED', 'ENV_BUSY', 'SPACE_FORBIDDEN']);
const UNKNOWN_OUTCOME_CODES = new Set([
  'TIMEOUT',
  'CONNECTION_CLOSED',
  'RPC_TIMEOUT',
  'ECONNRESET',
  'EPIPE',
  'ETIMEDOUT',
  'TARGET_CRASHED',
]);

function formatStepRefs(steps: number[]): string {
  return steps.map((step) => `#${step}`).join(', ');
}

function buildBatchRecoveryHint(summary: Omit<BatchSummary, 'recoveryHint'>): string | undefined {
  if (summary.stopReason === 'completed') return undefined;
  const doneNote =
    summary.succeededSteps.length > 0
      ? `已完成步骤（${formatStepRefs(summary.succeededSteps)}）已实际作用于页面且不会回滚`
      : '尚无已确认完成的步骤';
  if (summary.unknownSteps.length > 0) {
    return (
      `步骤 ${formatStepRefs(summary.unknownSteps)} 结果未知（超时或连接断开，可能已产生页面或服务端副作用）；` +
      `${doneNote}。重试前请先执行 warren browser snapshot 或 warren browser read 核对当前页面与外部状态，` +
      `仅续跑剩余未执行步骤，切勿盲目重放含提交/上传/支付的整批写操作。`
    );
  }
  const firstIssue = summary.failedSteps[0];
  const issueLabel = firstIssue !== undefined ? `步骤 #${firstIssue} 失败` : '批次未全部完成';
  return (
    `${issueLabel}；${doneNote}。` +
    `重试前请先执行 warren browser snapshot 或 warren browser read 核对当前页面状态，` +
    `仅续跑剩余未执行步骤，切勿盲目重放含提交/上传/支付的整批写操作。`
  );
}

interface BatchRunState {
  results: BatchStepResult[];
  succeededSteps: number[];
  failedSteps: number[];
  unknownSteps: number[];
  ok: boolean;
  abortedAt?: number;
  hardStop?: BatchHardStop;
}

async function runBatchStepsLoop(steps: BatchStep[], bail: boolean, ctx: StepExecCtx): Promise<BatchRunState> {
  const state: BatchRunState = { results: [], succeededSteps: [], failedSteps: [], unknownSteps: [], ok: true };
  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i]!;
    const stepNumber = i + 1;
    try {
      const out = await runBatchStep(step, ctx);
      state.succeededSteps.push(stepNumber);
      state.results.push({ step: stepNumber, cmd: step.cmd, ok: true, outcome: 'succeeded', result: out });
    } catch (error) {
      state.ok = false;
      const errObj = error as { code?: string; message?: string; details?: unknown };
      const code = errObj.code ?? 'ERROR';
      const message = errObj.message ?? String(error);
      const outcome: BatchStepOutcome = UNKNOWN_OUTCOME_CODES.has(code) ? 'unknown' : 'failed';
      if (outcome === 'unknown') state.unknownSteps.push(stepNumber);
      else state.failedSteps.push(stepNumber);
      state.results.push({
        step: stepNumber,
        cmd: step.cmd,
        ok: false,
        outcome,
        error: { code, message, ...(errObj.details ? { details: errObj.details } : {}) },
      });
      if (HARD_STOP_CODES.has(code) || (bail && code === 'DIALOG_OPEN')) {
        state.abortedAt = stepNumber;
        state.hardStop = {
          code,
          step: stepNumber,
          completedSteps: state.succeededSteps.length,
          message,
          ...(errObj.details ? { details: errObj.details } : {}),
        };
        break;
      }
      if (bail) {
        state.abortedAt = stepNumber;
        break;
      }
    }
  }
  return state;
}

function buildBatchSummary(
  totalSteps: number,
  state: BatchRunState,
  afterUrl: string,
  afterTitle: string,
): BatchSummary {
  const skippedSteps: number[] = [];
  for (let i = state.results.length; i < totalSteps; i += 1) skippedSteps.push(i + 1);
  const stopReason: BatchStopReason = state.hardStop
    ? 'hard-stop'
    : state.abortedAt !== undefined
      ? 'bail'
      : state.failedSteps.length > 0 || state.unknownSteps.length > 0
        ? 'completed-with-errors'
        : 'completed';
  const base: Omit<BatchSummary, 'recoveryHint'> = {
    totalSteps,
    succeededSteps: state.succeededSteps,
    failedSteps: state.failedSteps,
    skippedSteps,
    unknownSteps: state.unknownSteps,
    stopReason,
  };
  const recoveryHint = buildBatchRecoveryHint(base);
  const finalTarget =
    afterUrl || afterTitle
      ? { ...(afterUrl ? { url: afterUrl } : {}), ...(afterTitle ? { title: afterTitle } : {}) }
      : undefined;
  return {
    ...base,
    ...(recoveryHint ? { recoveryHint } : {}),
    ...(finalTarget ? { finalTarget } : {}),
  };
}

function buildBatchActionDelta(
  controller: BatchClient,
  beforeSnap: SnapshotResult,
  afterUrl: string,
  afterTitle: string,
  interactiveDelta: SnapshotDiffResult,
  apiNetDelta: string[],
  afterEventsLength: number,
): ActionDelta {
  const foldedAdded = foldDeltaItems(
    interactiveDelta.added.map((n) => ({
      role: n.role,
      name: n.name,
      ...(n.ref ? { ref: n.ref } : {}),
      ...(n.value ? { value: n.value } : {}),
    })),
  );
  const foldedRemoved = foldDeltaItems(
    interactiveDelta.removed.map((n) => ({ role: n.role, name: n.name, ...(n.value ? { value: n.value } : {}) })),
  );
  const changedItems = interactiveDelta.changed.slice(0, 20).map((n) => ({
    role: n.role,
    name: n.name,
    ...(n.ref ? { ref: n.ref } : {}),
    ...(n.after.value !== undefined ? { value: n.after.value } : {}),
    ...(n.after.checked !== undefined ? { checked: n.after.checked } : {}),
    ...(n.after.disabled !== undefined ? { disabled: n.after.disabled } : {}),
    ...(n.after.selected !== undefined ? { selected: n.after.selected } : {}),
    ...(n.before.value !== undefined ? { beforeValue: n.before.value } : {}),
    ...(n.before.checked !== undefined ? { beforeChecked: n.before.checked } : {}),
    ...(n.before.disabled !== undefined ? { beforeDisabled: n.before.disabled } : {}),
  }));
  const healed = controller.consumeHealedRefs?.() ?? [];
  const sideEffects = controller.peekUnhandledSideEffects?.() ?? {};
  const navErrorRec = afterUrl.startsWith('chrome-error://') ? controller.lastNavigationError?.() : null;
  const foldedGroups = [...foldedAdded.foldedGroups, ...foldedRemoved.foldedGroups.map((g) => g.replace(/^\+ /, '- '))];
  const changed = Boolean(
    beforeSnap.url !== afterUrl ||
    beforeSnap.title !== afterTitle ||
    interactiveDelta.addedCount > 0 ||
    interactiveDelta.removedCount > 0 ||
    interactiveDelta.changedCount > 0 ||
    apiNetDelta.length > 0 ||
    afterEventsLength > 0 ||
    sideEffects.openDialog ||
    sideEffects.unhandledPopups?.length ||
    sideEffects.activeDownloads?.length,
  );
  return {
    changed,
    urlChanged: beforeSnap.url !== afterUrl,
    titleChanged: beforeSnap.title !== afterTitle,
    url: afterUrl,
    title: afterTitle,
    ...(navErrorRec?.error ? { navError: navErrorRec.error } : {}),
    ...(healed.length > 0 ? { healed } : {}),
    nodes: {
      added: foldedAdded.items.slice(0, 40),
      changed: changedItems,
      removed: foldedRemoved.items.slice(0, 20),
      ...(foldedGroups.length > 0 ? { foldedGroups } : {}),
    },
    network: apiNetDelta,
    sideEffects,
  };
}

/**
 * 顺序互斥批处理（非原子，失败不回滚已执行的页面/网络副作用）：
 * 支持 `--bail` 遇错立即中止，`hardStop` 无论是否传 `--bail` 一律立即中止，
 * 使用事件驱动 `smartSettle` 收敛后返回四态 `summary` 与自带 `@N` 的 Delta Receipt。
 */
export async function executeBatch(options: {
  steps: BatchStep[];
  bail?: boolean;
  noChanges?: boolean;
  noText?: boolean;
  controller: BatchClient;
  store?: BatchNoteStore;
  networkEntries?: () => NetworkEntry[];
  networkEntriesSince?: (afterId: number) => NetworkEntry[];
  prepareInput?: <T>(fn: () => Promise<T>) => Promise<T>;
  prepareScreenshot?: <T>(fn: () => Promise<T>) => Promise<T>;
  settleMs?: number;
}): Promise<
  Omit<BatchResult, 'delta' | 'results'> & {
    results: BatchStepResult[];
    delta: BatchDeltaReceipt;
  }
> {
  const stepCtx: StepExecCtx = {
    controller: options.controller,
    store: options.store,
    runInput: options.prepareInput ?? ((fn) => fn()),
    runScreenshot: options.prepareScreenshot ?? ((fn) => fn()),
  };
  const netBefore = options.networkEntries ? options.networkEntries() : [];
  const beforeLastNetId =
    netBefore.length > 0 && typeof netBefore[netBefore.length - 1]!.id === 'number'
      ? netBefore[netBefore.length - 1]!.id!
      : 0;
  const beforeUrl = options.controller.currentUrl();
  const beforeTitle = await options.controller.title().catch((err: unknown) => {
    const code = (err as { code?: string } | null)?.code;
    if (code === 'TIMEOUT' || code === 'PLUGIN_CALL_CANCELLED') return '';
    ignoreExpectedCleanupError(err, 'cdp-node-gone', { context: 'browser:batch:beforeTitle' });
    return '';
  });
  const beforeNodes = options.noChanges
    ? []
    : await options.controller.snapshot({ interactiveOnly: true }).catch((err: unknown) => {
        const code = (err as { code?: string } | null)?.code;
        if (code === 'TIMEOUT' || code === 'PLUGIN_CALL_CANCELLED') return [];
        ignoreExpectedCleanupError(err, 'cdp-node-gone', { context: 'browser:batch:beforeSnapshot' });
        return [];
      });
  const beforeSnap: SnapshotResult = { url: beforeUrl, title: beforeTitle, nodes: beforeNodes };

  const state = await runBatchStepsLoop(options.steps, Boolean(options.bail), stepCtx);

  if (options.settleMs !== 0) {
    if (options.controller.smartSettle) {
      await options.controller
        .smartSettle({ maxWaitMs: 3000, quietMs: options.settleMs ?? 180 })
        .catch((err: unknown) => {
          const code = (err as { code?: string } | null)?.code;
          if (code === 'TIMEOUT' || code === 'PLUGIN_CALL_CANCELLED') return;
          ignoreExpectedCleanupError(err, 'cdp-node-gone', { context: 'browser:batch:settle' });
        });
    } else if ((options.settleMs ?? 150) > 0) {
      await abortableSleep(options.settleMs ?? 150);
    }
  }

  const afterUrl = options.controller.currentUrl();
  const afterTitle = await options.controller.title().catch((err: unknown) => {
    const code = (err as { code?: string } | null)?.code;
    if (code === 'TIMEOUT' || code === 'PLUGIN_CALL_CANCELLED') return '';
    ignoreExpectedCleanupError(err, 'cdp-node-gone', { context: 'browser:batch:afterTitle' });
    return '';
  });
  const afterNodes = options.noChanges
    ? []
    : await options.controller.snapshotWithRefs({ interactiveOnly: true }).catch((err: unknown) => {
        const code = (err as { code?: string } | null)?.code;
        if (code === 'TIMEOUT' || code === 'PLUGIN_CALL_CANCELLED') return [];
        ignoreExpectedCleanupError(err, 'cdp-node-gone', { context: 'browser:batch:afterSnapshot' });
        return [];
      });
  const afterEvents = await options.controller.events().catch((err: unknown) => {
    const code = (err as { code?: string } | null)?.code;
    if (code === 'TIMEOUT' || code === 'PLUGIN_CALL_CANCELLED') return [];
    ignoreExpectedCleanupError(err, 'cdp-node-gone', { context: 'browser:batch:afterEvents' });
    return [];
  });
  const useCursor = Boolean(options.networkEntriesSince && beforeLastNetId > 0);
  const afterNetAll = useCursor
    ? options.networkEntriesSince!(beforeLastNetId)
    : options.networkEntries
      ? options.networkEntries()
      : [];
  const netDelta = summarizeNetworkDelta(useCursor ? [] : netBefore, afterNetAll);
  const apiNetDelta = summarizeApiNetworkDelta(useCursor ? [] : netBefore, afterNetAll);
  const interactiveDelta = options.noChanges
    ? diffSnapshots({ url: beforeUrl, title: beforeTitle, nodes: [] }, { url: afterUrl, title: afterTitle, nodes: [] })
    : diffSnapshots(beforeSnap, { url: afterUrl, title: afterTitle, nodes: afterNodes });
  const actionDelta = options.noChanges
    ? undefined
    : buildBatchActionDelta(
        options.controller,
        beforeSnap,
        afterUrl,
        afterTitle,
        interactiveDelta,
        apiNetDelta,
        afterEvents.length,
      );

  return {
    ok: state.ok,
    ...(state.abortedAt !== undefined ? { abortedAt: state.abortedAt } : {}),
    ...(state.hardStop ? { hardStop: state.hardStop } : {}),
    results: state.results,
    summary: buildBatchSummary(options.steps.length, state, afterUrl, afterTitle),
    delta: {
      urlChanged: beforeUrl !== afterUrl,
      titleChanged: beforeTitle !== afterTitle,
      url: afterUrl,
      title: afterTitle,
      events: afterEvents,
      networkSummary: netDelta,
      interactiveDelta,
      ...(actionDelta ? { actionDelta } : {}),
    },
  };
}
