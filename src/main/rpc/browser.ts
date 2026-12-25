/**
 * 浏览器观测、导航、输入动作、等待、批处理与诊断域 RPC 端点。
 */
import { validateNavigationUrl } from '../../shared/validation.ts';
import { printPdf } from '../browser/ops/diagnostics.ts';
import { diffSnapshots } from '../browser/ops/diff.ts';
import { applyEmulationSetting } from '../browser/ops/emulation.ts';
import { callWebMcpTool } from '../browser/ops/webmcp.ts';
import { asEmulationSetting, asFetchOptions, asNavigateOptions } from '../browser/parse-params.ts';
import { asArgsRecord, withOptionalDelta } from './browser-helpers.ts';
import { browserInteractionEndpoints } from './browser-interaction.ts';
import { browserReadEndpoints } from './browser-read.ts';
import type { RpcDomainTable } from './types.ts';

const browserNavigationEndpoints: RpcDomainTable = {
  // ── 导航与会话设置（write）────────────────────────────────────
  'browser.navigate': {
    kind: 'change',
    summary: '导航到指定 URL',
    params: ['id', 'url', 'leaseId', 'waitUntil?', 'includeDelta?'],
    gate: 'write',
    wake: true,
    handler: (ctx) => {
      const url = validateNavigationUrl(ctx.str('url'));
      return withOptionalDelta(ctx, () => ctx.controller().navigate(url, asNavigateOptions(ctx.params)));
    },
  },
  'browser.reload': {
    kind: 'change',
    summary: '刷新当前页',
    params: ['id', 'leaseId', 'waitUntil?', 'includeDelta?'],
    gate: 'write',
    wake: true,
    handler: (ctx) => withOptionalDelta(ctx, () => ctx.controller().reload(asNavigateOptions(ctx.params))),
  },
  'browser.goBack': {
    kind: 'change',
    summary: '后退',
    params: ['id', 'leaseId', 'includeDelta?'],
    gate: 'write',
    wake: true,
    handler: (ctx) =>
      withOptionalDelta(ctx, async () => {
        const c = ctx.controller();
        c.goBack();
        if (ctx.params.includeDelta === true) {
          await c.waitForLoadState('domcontentloaded', { timeoutMs: 3000 }).catch((err: unknown) => {
            console.warn('[rpc:browser] goBack waitForLoadState skipped:', err);
          });
        }
        return c.navigationState();
      }),
  },
  'browser.goForward': {
    kind: 'change',
    summary: '前进',
    params: ['id', 'leaseId', 'includeDelta?'],
    gate: 'write',
    wake: true,
    handler: (ctx) =>
      withOptionalDelta(ctx, async () => {
        const c = ctx.controller();
        c.goForward();
        if (ctx.params.includeDelta === true) {
          await c.waitForLoadState('domcontentloaded', { timeoutMs: 3000 }).catch((err: unknown) => {
            console.warn('[rpc:browser] goForward waitForLoadState skipped:', err);
          });
        }
        return c.navigationState();
      }),
  },
  'browser.set': {
    kind: 'change',
    summary: '设置设备仿真（viewport/device/geo/offline/headers/media/tz/locale/reset）',
    params: ['id', 'setting', 'leaseId'],
    gate: 'write',
    wake: true,
    handler: (ctx) => applyEmulationSetting(ctx.controller().page, asEmulationSetting(ctx.params.setting)),
  },
  'browser.frame.select': {
    kind: 'change',
    summary: '切换当前定位与快照聚焦的 frame',
    params: ['id', 'target', 'leaseId'],
    gate: 'write',
    wake: true,
    handler: (ctx) => ctx.controller().selectFrame(ctx.str('target')),
  },
  'browser.webmcp.call': {
    kind: 'change',
    summary: '调用页面声明的 WebMCP 工具',
    params: ['id', 'tool', 'args?', 'leaseId'],
    gate: 'write',
    wake: true,
    handler: (ctx) => callWebMcpTool(ctx.controller().page, ctx.str('tool'), asArgsRecord(ctx.params.args)),
  },
  'browser.pdf': {
    kind: 'change',
    summary: '导出当前页为 PDF 文件',
    params: ['id', 'path', 'landscape?', 'printBackground?', 'leaseId'],
    gate: 'write',
    wake: true,
    handler: (ctx) =>
      printPdf(ctx.controller().page, {
        path: ctx.str('path'),
        landscape: Boolean(ctx.params.landscape),
        printBackground: ctx.params.printBackground !== false,
        scale: ctx.num('scale'),
      }),
  },
  'browser.diffUrls': {
    kind: 'change',
    summary: '依次打开两个 URL 并对比语义快照差异',
    params: ['id', 'a', 'b', 'interactiveOnly?', 'leaseId'],
    gate: 'write',
    wake: true,
    handler: async (ctx) => {
      const urlA = validateNavigationUrl(ctx.str('a'));
      const urlB = validateNavigationUrl(ctx.str('b'));
      const interactiveOnly = Boolean(ctx.params.interactiveOnly);
      const c = ctx.controller();
      await c.navigate(urlA);
      const nodesA = await c.snapshot({ interactiveOnly });
      const snapA = { url: c.currentUrl(), title: await c.title(), nodes: nodesA };
      await c.navigate(urlB);
      const nodesB = await c.snapshot({ interactiveOnly });
      const snapB = { url: c.currentUrl(), title: await c.title(), nodes: nodesB };
      return diffSnapshots(snapA, snapB);
    },
  },
  'browser.downloadSaveAs': {
    kind: 'change',
    summary: '将指定下载另存到安全路径',
    params: ['id', 'downloadId', 'path', 'leaseId'],
    gate: 'write',
    wake: true,
    handler: (ctx) => ctx.controller().downloadSaveAs(ctx.str('downloadId'), ctx.str('path')),
  },
  'browser.downloadCancel': {
    kind: 'change',
    summary: '取消指定进行中下载',
    params: ['id', 'downloadId', 'leaseId'],
    gate: 'write',
    wake: true,
    handler: (ctx) => ctx.controller().downloadCancel(ctx.str('downloadId')),
  },
  'browser.evaluate': {
    kind: 'change',
    summary: '在主世界执行表达式或函数（逃生舱）',
    params: ['id', 'fn', 'arg?', 'timeoutMs?', 'leaseId'],
    gate: 'write',
    wake: true,
    handler: (ctx) => ctx.controller().evaluate(ctx.str('fn'), ctx.params.arg, { timeoutMs: ctx.num('timeoutMs') }),
  },
  'browser.fetch': {
    kind: 'change',
    summary: '带环境身份上下文发起同站或页面 fetch（逃生舱）',
    params: ['id', 'url', 'method?', 'headers?', 'body?', 'cache?', 'credentials?', 'saveAs?', 'leaseId'],
    gate: 'write',
    wake: true,
    handler: (ctx) => ctx.controller().fetch(ctx.str('url'), asFetchOptions(ctx.params)),
  },
  'browser.cdp': {
    kind: 'change',
    summary: '直接发送受策略门控的白名单 CDP 命令（逃生舱）',
    params: ['id', 'method', 'params?', 'leaseId'],
    gate: 'write',
    wake: true,
    handler: (ctx) => ctx.controller().cdp(ctx.str('method'), asArgsRecord(ctx.params.params)),
  },
  'browser.clearDataForOrigin': {
    kind: 'change',
    summary: '清除单个 origin 的站点存储与 cookie',
    params: ['id', 'origin', 'types?', 'leaseId'],
    gate: 'write',
    wake: true,
    handler: (ctx) => ctx.controller().clearDataForOrigin(ctx.str('origin'), ctx.optStr('types')),
  },
};

export const browserRpcEndpoints: RpcDomainTable = {
  ...browserNavigationEndpoints,
  ...browserInteractionEndpoints,
  ...browserReadEndpoints,
};
