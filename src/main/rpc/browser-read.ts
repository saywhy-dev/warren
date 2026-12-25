/**
 * 浏览器域读取、等待与诊断类 RPC 端点（snapshot/read/readBatch/get/is/diff/vitals/a11y/react/webmcp 等）。
 */
import { markSnapshotFresh } from '../browser/ops/action-delta.ts';
import { inspectPropOnClient, inspectStateOnClient } from '../browser/ops/batch.ts';
import { sessionContextTracker } from '../browser/ops/context-tracker.ts';
import { auditAccessibility, collectVitals, inspectReactTree } from '../browser/ops/diagnostics.ts';
import { diffScreenshots, diffSnapshots, getLastSnapshot, rememberSnapshot } from '../browser/ops/diff.ts';
import type { InspectProp, InspectState } from '../browser/ops/inspector.ts';
import { readPage } from '../browser/ops/reader.ts';
import { formatCompactSnapshot } from '../browser/ops/snapshot-compact.ts';
import { listWebMcpTools } from '../browser/ops/webmcp.ts';
import {
  asLoadState,
  asOptionalTargetInput,
  asScreenshotOptions,
  asSelectorState,
  asSnapshotOptions,
  asStringArray,
  asTargetInput,
  asUrlMatcher,
  asWaitEventKind,
  asWaitOptions,
  asWaitPredicate,
} from '../browser/parse-params.ts';
import { scopeKeyOf } from './browser-helpers.ts';
import { RpcError, type RpcDomainTable } from './types.ts';

export const browserReadEndpoints: RpcDomainTable = {
  // ── 观察、等待与只读诊断（read）──────────────────────────────
  'browser.snapshot': {
    kind: 'read',
    summary: '读取层次可访问性树、分配稳定自愈 @N 并按需输出缩进紧凑视图',
    params: [
      'id',
      'scope?',
      'interactiveOnly?',
      'compact?',
      'urls?',
      'filter?',
      'maxDepth?',
      'maxTokens?',
      'selector?',
      'boxes?',
      'noFold?',
    ],
    gate: 'read',
    wake: true,
    handler: async (ctx) => {
      const id = ctx.str('id');
      const controller = ctx.controller(id);
      const opts = asSnapshotOptions(ctx.params);
      const snapMeta =
        typeof controller.snapshotWithRefsMeta === 'function'
          ? await controller.snapshotWithRefsMeta(opts)
          : { nodes: await controller.snapshotWithRefs(opts), viewport: undefined };
      const { nodes, viewport } = snapMeta;
      const url = controller.currentUrl();
      const title = await controller.title();
      const rawSiteNotes = ctx.deps.store.matchSiteNotesForUrl?.(url) ?? [];
      const rawSavedFlows = ctx.deps.store.matchSavedFlowsForUrl?.(url) ?? [];
      const webmcp =
        ctx.params.compact && controller.page
          ? await listWebMcpTools(controller.page).catch((err) => {
              console.warn('[browser.snapshot] listWebMcpTools 失败:', err);
              return null;
            })
          : null;
      const scopeKey = scopeKeyOf(ctx, id);
      rememberSnapshot(scopeKey, { url, title, nodes, ...(viewport ? { viewport } : {}) });
      markSnapshotFresh(scopeKey);
      if (ctx.params.compact) {
        const hints = sessionContextTracker.consumeHints(scopeKey, url, {
          siteNotes: rawSiteNotes,
          savedFlows: rawSavedFlows,
          webmcpTools: webmcp?.tools ?? [],
        });
        return {
          url,
          title,
          ...(viewport ? { viewport } : {}),
          ...(hints.siteNotes.length > 0 ? { siteNotes: hints.siteNotes } : {}),
          ...(hints.savedFlows.length > 0 ? { savedFlows: hints.savedFlows } : {}),
          ...(hints.webmcpTools.length > 0 ? { webmcpTools: hints.webmcpTools } : {}),
          compact: formatCompactSnapshot({
            url,
            title,
            nodes,
            viewport,
            scope: opts.scope ?? 'full_page',
            siteNotes: hints.siteNotes,
            notesAlreadyLoadedLines: hints.notesAlreadyLoadedLines,
            savedFlows: hints.savedFlows,
            webmcpTools: hints.webmcpTools,
            interactiveOnly: opts.interactiveOnly,
            maxDepth: opts.maxDepth,
            maxNodes: opts.limit,
            maxTokens: opts.maxTokens,
            urls: opts.urls,
            filter: opts.filter,
            noFold: opts.noFold,
          }),
          ...(ctx.params.includeNodes === true ? { nodes } : {}),
        };
      }
      return {
        url,
        title,
        ...(viewport ? { viewport } : {}),
        ...(rawSiteNotes.length > 0 ? { siteNotes: rawSiteNotes } : {}),
        ...(rawSavedFlows.length > 0 ? { savedFlows: rawSavedFlows } : {}),
        nodes,
      };
    },
  },
  'browser.read': {
    kind: 'read',
    summary: '抽取页面干净正文、大纲、表格、过滤行、结构化 JSON（支持块/字段切片）与链接',
    params: [
      'id',
      'selector?',
      'data?',
      'links?',
      'scroll?',
      'match?',
      'outline?',
      'filter?',
      'llms?',
      'block?',
      'fields?',
      'where?',
      'limit?',
    ],
    gate: 'custom',
    wake: true,
    handler: (ctx) => {
      const id = ctx.str('id');
      // --scroll 会修改页面滚动位置，属于写副作用，必须持有有效 lease
      if (ctx.params.scroll) ctx.assertWritable(id);
      const c = ctx.controller(id);
      const siteNotes = ctx.deps.store.matchSiteNotesForUrl?.(c.currentUrl()) ?? [];
      const fields = Array.isArray(ctx.params.fields) ? (ctx.params.fields as unknown[]).map(String) : undefined;
      const where =
        ctx.params.where && typeof ctx.params.where === 'object' && !Array.isArray(ctx.params.where)
          ? Object.fromEntries(
              Object.entries(ctx.params.where as Record<string, unknown>).map(([k, v]) => [k, String(v)]),
            )
          : undefined;
      return readPage(c, {
        selector: ctx.optStr('selector'),
        data: Boolean(ctx.params.data),
        links:
          typeof ctx.params.links === 'boolean' || typeof ctx.params.links === 'string' ? ctx.params.links : undefined,
        scroll: Boolean(ctx.params.scroll),
        match: ctx.optStr('match'),
        maxScrolls: ctx.num('maxScrolls'),
        outline: Boolean(ctx.params.outline),
        filter: ctx.optStr('filter'),
        llms: ctx.params.llms === 'index' || ctx.params.llms === 'full' ? ctx.params.llms : undefined,
        block:
          typeof ctx.params.block === 'number' || typeof ctx.params.block === 'string' ? ctx.params.block : undefined,
        fields,
        where,
        limit: ctx.num('limit'),
        siteNotes,
      });
    },
  },
  'browser.readBatch': {
    kind: 'read',
    summary: '在环境隔离离屏读池并发读取多条 URL（不干扰当前 Tab）',
    params: [
      'id',
      'urls',
      'concurrency?',
      'timeoutMs?',
      'maxCharsPerPage?',
      'selector?',
      'data?',
      'links?',
      'outline?',
      'filter?',
      'block?',
      'fields?',
      'where?',
      'limit?',
    ],
    gate: 'read',
    wake: true,
    handler: async (ctx) => {
      const id = ctx.str('id');
      const urls = asStringArray(ctx.params.urls, 'urls');
      const fields = Array.isArray(ctx.params.fields) ? (ctx.params.fields as unknown[]).map(String) : undefined;
      const where =
        ctx.params.where && typeof ctx.params.where === 'object' && !Array.isArray(ctx.params.where)
          ? Object.fromEntries(
              Object.entries(ctx.params.where as Record<string, unknown>).map(([k, v]) => [k, String(v)]),
            )
          : undefined;
      if (typeof ctx.deps.manager.readUrlsBatch !== 'function') {
        throw new RpcError('UNAVAILABLE', '当前运行时不支持离屏并发读池 browser.readBatch');
      }
      return ctx.deps.manager.readUrlsBatch(id, urls, {
        concurrency: ctx.num('concurrency'),
        timeoutMs: ctx.num('timeoutMs'),
        maxCharsPerPage: ctx.num('maxCharsPerPage'),
        selector: ctx.optStr('selector'),
        data: Boolean(ctx.params.data),
        links:
          typeof ctx.params.links === 'boolean' || typeof ctx.params.links === 'string' ? ctx.params.links : undefined,
        outline: Boolean(ctx.params.outline),
        filter: ctx.optStr('filter'),
        block:
          typeof ctx.params.block === 'number' || typeof ctx.params.block === 'string' ? ctx.params.block : undefined,
        fields,
        where,
        limit: ctx.num('limit'),
      });
    },
  },
  'browser.get': {
    kind: 'read',
    summary: '读取页面或元素的 url/title/text/html/value/attr/box',
    params: ['id', 'prop', 'target?', 'attr?'],
    gate: 'read',
    wake: true,
    handler: (ctx) =>
      inspectPropOnClient(
        ctx.controller(),
        ctx.str('prop') as InspectProp,
        asOptionalTargetInput(ctx.params.target),
        ctx.optStr('attr'),
      ),
  },
  'browser.is': {
    kind: 'read',
    summary: '检查元素 visible/enabled/checked 状态',
    params: ['id', 'state', 'target'],
    gate: 'read',
    wake: true,
    handler: async (ctx) => ({
      ok: await inspectStateOnClient(
        ctx.controller(),
        ctx.str('state') as InspectState,
        asTargetInput(ctx.params.target),
      ),
    }),
  },
  'browser.diff': {
    kind: 'read',
    summary: '比对前后两次快照（含行级统一 Diff）或两张截图逐像素差异',
    params: ['id', 'kind?', 'a?', 'b?', 'interactiveOnly?', 'threshold?', 'outputPath?'],
    gate: 'read',
    wake: true,
    handler: async (ctx) => {
      if (ctx.params.kind === 'screenshot') {
        return diffScreenshots(ctx.str('a'), ctx.str('b'), {
          threshold: ctx.num('threshold'),
          outputPath: ctx.optStr('outputPath'),
        });
      }
      const id = ctx.str('id');
      const scopeKey = scopeKeyOf(ctx, id);
      const c = ctx.controller(id);
      const prev = getLastSnapshot(scopeKey) ?? { url: '', title: '', nodes: [] };
      const nodes = await c.snapshot({ interactiveOnly: Boolean(ctx.params.interactiveOnly) });
      const next = { url: c.currentUrl(), title: await c.title(), nodes };
      rememberSnapshot(scopeKey, next);
      return diffSnapshots(prev, next);
    },
  },
  'browser.screenshot': {
    kind: 'read',
    summary: '截图落盘并返回元数据（支持 --annotate 临时编号标注）',
    params: ['id', 'path?', 'fullPage?', 'format?', 'encoding?', 'annotate?'],
    gate: 'read',
    wake: true,
    handler: async (ctx) => {
      const id = ctx.str('id');
      const controller = ctx.controller(id);
      const run = () => controller.screenshot(asScreenshotOptions(ctx.params));
      if (typeof ctx.deps.manager.withScreenshotContext === 'function') {
        return ctx.deps.manager.withScreenshotContext(id, ctx.space, run);
      }
      const temporary = ctx.deps.manager.ensureOperable(id, ctx.space);
      let emulatedViewport = false;
      try {
        await ctx.deps.manager.ensureRenderFocus?.(id, ctx.space);
        if (temporary) emulatedViewport = await ctx.deps.manager.prepareBackgroundInput(id, ctx.space);
        return await run();
      } finally {
        if (emulatedViewport) await ctx.deps.manager.clearBackgroundInput(id, ctx.space);
        if (temporary) ctx.deps.manager.detachOperable(id, ctx.space);
      }
    },
  },
  'browser.highlight': {
    kind: 'read',
    summary: '在页面绘制高亮边框',
    params: ['id', 'target?'],
    gate: 'read',
    wake: true,
    handler: (ctx) => ctx.controller().highlight(asOptionalTargetInput(ctx.params.target)),
  },
  'browser.frame.list': {
    kind: 'read',
    summary: '列出页面所有 frame（含 OOPIF）',
    params: ['id'],
    gate: 'read',
    wake: true,
    handler: (ctx) => ctx.controller().listFrames(),
  },
  'browser.webmcp.list': {
    kind: 'read',
    summary: '发现当前页面声明的 WebMCP 工具（untrusted）',
    params: ['id'],
    gate: 'read',
    wake: true,
    handler: (ctx) => listWebMcpTools(ctx.controller().page),
  },
  'browser.vitals': {
    kind: 'read',
    summary: '采集页面 Core Web Vitals 与性能指标',
    params: ['id'],
    gate: 'read',
    wake: true,
    handler: (ctx) => collectVitals(ctx.controller().page),
  },
  'browser.a11y': {
    kind: 'read',
    summary: '执行结构化无障碍审计（WCAG）',
    params: ['id'],
    gate: 'read',
    wake: true,
    handler: (ctx) => auditAccessibility(ctx.controller().page),
  },
  'browser.react': {
    kind: 'read',
    summary: '只读检视 React Fiber 组件树与脱敏 props 键',
    params: ['id', 'maxNodes?'],
    gate: 'read',
    wake: true,
    handler: (ctx) => inspectReactTree(ctx.controller().page, { maxNodes: ctx.num('maxNodes') }),
  },
  'browser.waitFor': {
    kind: 'read',
    summary: '等待页面满足谓词条件',
    params: ['id', 'predicate', 'timeoutMs?'],
    gate: 'read',
    wake: true,
    handler: async (ctx) => {
      await ctx.controller().waitFor(asWaitPredicate(ctx.params.predicate), { timeoutMs: ctx.num('timeoutMs') });
      return { ok: true };
    },
  },
  'browser.waitForURL': {
    kind: 'read',
    summary: '等待 URL 匹配指定规则',
    params: ['id', 'matcher', 'timeoutMs?'],
    gate: 'read',
    wake: true,
    handler: (ctx) =>
      ctx.controller().waitForURL(asUrlMatcher(ctx.params.matcher), { timeoutMs: ctx.num('timeoutMs') }),
  },
  'browser.waitForSelector': {
    kind: 'read',
    summary: '等待元素达到指定状态（attached/visible/enabled...）',
    params: ['id', 'target', 'state?', 'timeoutMs?'],
    gate: 'read',
    wake: true,
    handler: (ctx) =>
      ctx.controller().waitForSelector(asTargetInput(ctx.params.target), {
        state: asSelectorState(ctx.params.state),
        timeoutMs: ctx.num('timeoutMs'),
      }),
  },
  'browser.waitForFunction': {
    kind: 'read',
    summary: '轮询等待页面内 JS 函数返回真值',
    params: ['id', 'fn', 'arg?', 'timeoutMs?', 'polling?'],
    gate: 'read',
    wake: true,
    handler: (ctx) => ctx.controller().waitForFunction(ctx.str('fn'), ctx.params.arg, asWaitOptions(ctx.params)),
  },
  'browser.waitForLoadState': {
    kind: 'read',
    summary: '等待页面加载状态（commit/domcontentloaded/load/networkidle）',
    params: ['id', 'state?', 'timeoutMs?', 'idleMs?'],
    gate: 'read',
    wake: true,
    handler: async (ctx) => {
      await ctx.controller().waitForLoadState(asLoadState(ctx.params.state), {
        timeoutMs: ctx.num('timeoutMs'),
        idleMs: ctx.num('idleMs'),
      });
      return { ok: true };
    },
  },
  'browser.waitForTimeout': {
    kind: 'read',
    summary: '等待固定毫秒数',
    params: ['id', 'ms?'],
    gate: 'read',
    wake: true,
    handler: async (ctx) => {
      await ctx.controller().waitForTimeout(ctx.num('ms') ?? 0);
      return { ok: true };
    },
  },
  'browser.waitForEvent': {
    kind: 'read',
    summary: '等待 popup / download / dialog / fileChooser 事件',
    params: ['id', 'kind', 'timeoutMs?'],
    gate: 'read',
    wake: true,
    handler: (ctx) =>
      ctx.controller().waitForEvent(asWaitEventKind(ctx.params.kind), { timeoutMs: ctx.num('timeoutMs') }),
  },
  'browser.info': {
    kind: 'read',
    summary: '查看 URL/标题/加载态/弹窗',
    params: ['id'],
    gate: 'read',
    wake: true,
    handler: (ctx) => ctx.controller().info(),
  },
  'browser.detectLoginFields': {
    kind: 'read',
    summary: '隔离世界探测当前页登录输入框与提交按钮',
    params: ['id', 'space?'],
    gate: 'read',
    wake: true,
    handler: (ctx) => ctx.controller().detectLoginFields(),
  },
  'browser.events': {
    kind: 'read',
    summary: '读取并消费弹窗/弹出标签/下载队列',
    params: ['id'],
    gate: 'read',
    wake: true,
    handler: (ctx) => ctx.controller().events(),
  },
  'browser.downloadStatus': {
    kind: 'read',
    summary: '查询下载任务进度与保存路径',
    params: ['id', 'downloadId'],
    gate: 'read',
    wake: true,
    handler: (ctx) => ctx.controller().downloadStatus(ctx.str('downloadId')),
  },
  'browser.console': {
    kind: 'read',
    summary: '查看页面 Console 摘要',
    params: ['id'],
    gate: 'read',
    wake: true,
    handler: (ctx) => ctx.deps.manager.consoleEntries(ctx.str('id')),
  },
  'browser.network': {
    kind: 'read',
    summary: '查看页面网络请求摘要',
    params: ['id'],
    gate: 'read',
    wake: true,
    handler: (ctx) => ctx.deps.manager.networkEntries(ctx.str('id')),
  },
};
