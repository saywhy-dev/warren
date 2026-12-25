/**
 * 浏览器高级操作子命令处理器：wait / dialog / eval / frame / pdf / set / webmcp / vitals / a11y / react / screenshot / highlight。
 */
import path from 'node:path';
import { formatFrameLine, formatScreenshotLine, parseJsonArg, print } from '../formatters.mjs';

function resolveWaitRequest(args, flags, environmentId, commonTimeout) {
  const arg3 = args[3];
  if (typeof flags.text === 'string') {
    return ['browser.waitFor', { id: environmentId, predicate: { text: flags.text }, ...commonTimeout }];
  }
  if (typeof flags.url === 'string') {
    return ['browser.waitForURL', { id: environmentId, matcher: flags.url, ...commonTimeout }];
  }
  if (typeof flags.load === 'string') {
    return ['browser.waitForLoadState', { id: environmentId, state: flags.load, ...commonTimeout }];
  }
  if (typeof flags.fn === 'string') {
    return ['browser.waitForFunction', { id: environmentId, fn: flags.fn, ...commonTimeout }];
  }
  if (typeof flags.event === 'string') {
    return ['browser.waitForEvent', { id: environmentId, kind: flags.event, ...commonTimeout }];
  }
  if (arg3 && /^\d+$/.test(arg3)) {
    return ['browser.waitForTimeout', { id: environmentId, ms: Number(arg3) }];
  }
  if (arg3) {
    return [
      'browser.waitForSelector',
      {
        id: environmentId,
        target: arg3,
        state: typeof flags.state === 'string' ? flags.state : undefined,
        ...commonTimeout,
      },
    ];
  }
  return null;
}

async function handleWait(ctx) {
  const req = resolveWaitRequest(ctx.args, ctx.flags, ctx.environmentId, ctx.commonTimeout);
  if (!req) {
    console.error(
      '用法: warren browser wait <env> <ms|selector> [--state=visible] [--text=...] [--url=...] [--load=networkidle] [--fn=...] [--event=download]',
    );
    return 1;
  }
  print(await ctx.call(req[0], req[1]), ctx.asJson);
  return 0;
}

async function handleDialog(ctx) {
  const { args, flags, asJson, environmentId, call, withLease, deltaOpt, emitAction } = ctx;
  const action = args[3];
  if (action === 'accept') {
    emitAction(
      'dialog accept',
      await withLease(environmentId, flags, 'warren browser dialog accept', (leaseId) =>
        call('browser.acceptDialog', { id: environmentId, leaseId, prompt: args[4], ...deltaOpt }),
      ),
    );
    return 0;
  }
  if (action === 'dismiss') {
    emitAction(
      'dialog dismiss',
      await withLease(environmentId, flags, 'warren browser dialog dismiss', (leaseId) =>
        call('browser.dismissDialog', { id: environmentId, leaseId, ...deltaOpt }),
      ),
    );
    return 0;
  }
  if (action === 'policy') {
    print(
      await withLease(environmentId, flags, 'warren browser dialog policy', (leaseId) =>
        call('browser.dialogPolicy', { id: environmentId, leaseId, policy: args[4] ?? 'none' }),
      ),
      asJson,
    );
    return 0;
  }
  console.error('用法: warren browser dialog <env> <accept [prompt]|dismiss|policy <none|accept|dismiss>>');
  return 1;
}

async function handleEval(ctx) {
  const { args, flags, environmentId, call, readStdin, withLease, commonTimeout, emitObserved } = ctx;
  const expr = args.slice(3).join(' ') || (await readStdin()).trim();
  if (!expr) {
    console.error('用法: warren browser eval <env> <jsExpr>');
    return 1;
  }
  const fn = /^\s*(?:async\s*)?(?:\(|[A-Za-z_$][\w$]*\s*=>|function\b)/.test(expr) ? expr : `() => (${expr})`;
  emitObserved(
    'eval',
    await withLease(environmentId, flags, 'warren browser eval', (leaseId) =>
      call('browser.evaluate', { id: environmentId, leaseId, fn, ...commonTimeout }),
    ),
  );
  return 0;
}

async function handleFrame(ctx) {
  const { args, flags, asJson, environmentId, call, withLease } = ctx;
  const action = args[3] ?? 'list';
  if (action === 'list') {
    print(await call('browser.frame.list', { id: environmentId }), asJson, formatFrameLine);
    return 0;
  }
  const target = action === 'select' ? args[4] : action;
  if (!target) {
    console.error('用法: warren browser frame <env> <list|main|index|frameId|urlSubstr>');
    return 1;
  }
  print(
    await withLease(environmentId, flags, 'warren browser frame', (leaseId) =>
      call('browser.frame.select', { id: environmentId, leaseId, target }),
    ),
    asJson,
  );
  return 0;
}

async function handlePdf(ctx) {
  const { args, flags, asJson, environmentId, call, withLease } = ctx;
  const outPath = args[3] ?? (typeof flags.output === 'string' ? flags.output : undefined);
  if (!outPath) {
    console.error('用法: warren browser pdf <env> <output.pdf> [--landscape] [--no-background] [--scale=1]');
    return 1;
  }
  print(
    await withLease(environmentId, flags, 'warren browser pdf', (leaseId) =>
      call('browser.pdf', {
        id: environmentId,
        leaseId,
        path: path.resolve(outPath),
        landscape: Boolean(flags.landscape),
        printBackground: !flags['no-background'],
        scale: typeof flags.scale === 'string' ? Number(flags.scale) : undefined,
      }),
    ),
    asJson,
  );
  return 0;
}

const SET_BUILDERS = {
  viewport: (args, flags) => ({
    kind: 'viewport',
    width: Number(args[4]),
    height: Number(args[5]),
    dpr: typeof flags.dpr === 'string' ? Number(flags.dpr) : undefined,
    mobile: Boolean(flags.mobile),
  }),
  device: (args) => ({ kind: 'device', device: args[4] ?? '' }),
  geo: (args) => ({
    kind: 'geo',
    latitude: Number(args[4]),
    longitude: Number(args[5]),
    accuracy: args[6] ? Number(args[6]) : undefined,
  }),
  offline: (args) => ({ kind: 'offline', offline: args[4] !== 'off' && args[4] !== 'false' }),
  headers: (args) => ({ kind: 'headers', headers: parseJsonArg(args[4] ?? '{}', 'headers json') }),
  media: (args) => {
    const val = (args[4] ?? '').toLowerCase();
    return {
      kind: 'media',
      ...(val === 'dark' || val === 'light' || val === 'no-preference' ? { colorScheme: val } : {}),
      ...(val === 'reduced-motion' || val === 'reduce' ? { reducedMotion: 'reduce' } : {}),
    };
  },
  tz: (args) => ({ kind: 'tz', timezoneId: args[4] ?? '' }),
  locale: (args) => ({ kind: 'locale', locale: args[4] ?? '' }),
  reset: () => ({ kind: 'reset' }),
};

async function handleSet(ctx) {
  const { args, flags, asJson, environmentId, call, withLease } = ctx;
  const kind = args[3];
  const builder = kind && Object.hasOwn(SET_BUILDERS, kind) ? SET_BUILDERS[kind] : undefined;
  if (!builder) {
    console.error(
      '用法: warren browser set <env> <viewport <w> <h>|device <name>|geo <lat> <lng>|offline <on|off>|headers <json>|media <dark|light|reduced-motion>|tz <iana>|locale <tag>|reset>',
    );
    return 1;
  }
  const setting = builder(args, flags);
  print(
    await withLease(environmentId, flags, `warren browser set ${kind}`, (leaseId) =>
      call('browser.set', { id: environmentId, leaseId, setting }),
    ),
    asJson,
  );
  return 0;
}

async function handleWebmcp(ctx) {
  const { args, flags, asJson, environmentId, call, withLease } = ctx;
  const action = args[3] ?? 'list';
  if (action === 'list') {
    print(await call('browser.webmcp.list', { id: environmentId }), asJson);
    return 0;
  }
  if (action === 'call') {
    const tool = args[4];
    if (!tool) {
      console.error("用法: warren browser webmcp <env> call <tool> [--args='{}']");
      return 1;
    }
    const toolArgs = typeof flags.args === 'string' ? parseJsonArg(flags.args, '--args') : {};
    print(
      await withLease(environmentId, flags, `warren browser webmcp call ${tool}`, (leaseId) =>
        call('browser.webmcp.call', { id: environmentId, leaseId, tool, args: toolArgs }),
      ),
      asJson,
    );
    return 0;
  }
  console.error("用法: warren browser webmcp <env> <list|call <tool> [--args='{}']>");
  return 1;
}

export const BROWSER_OPS_HANDLERS = {
  wait: handleWait,
  dialog: handleDialog,
  eval: handleEval,
  frame: handleFrame,
  pdf: handlePdf,
  set: handleSet,
  webmcp: handleWebmcp,
  vitals: async (ctx) => {
    ctx.emitObserved('vitals', await ctx.call('browser.vitals', { id: ctx.environmentId }));
    return 0;
  },
  a11y: async (ctx) => {
    ctx.emitObserved('a11y', await ctx.call('browser.a11y', { id: ctx.environmentId }));
    return 0;
  },
  react: async (ctx) => {
    ctx.emitObserved(
      'react',
      await ctx.call('browser.react', {
        id: ctx.environmentId,
        maxNodes: typeof ctx.flags['max-nodes'] === 'string' ? Number(ctx.flags['max-nodes']) : undefined,
      }),
    );
    return 0;
  },
  screenshot: async (ctx) => {
    print(
      await ctx.call('browser.screenshot', {
        id: ctx.environmentId,
        path: typeof ctx.flags.output === 'string' ? path.resolve(ctx.flags.output) : undefined,
        format: typeof ctx.flags.format === 'string' ? ctx.flags.format : undefined,
        fullPage: Boolean(ctx.flags['full-page']),
        encoding: ctx.flags.base64 === true ? 'base64' : undefined,
        annotate: Boolean(ctx.flags.annotate),
      }),
      ctx.asJson,
      formatScreenshotLine,
    );
    return 0;
  },
  highlight: async (ctx) => {
    const target = ctx.args[3] ? { kind: 'selector', selector: ctx.args[3] } : undefined;
    print(await ctx.call('browser.highlight', { id: ctx.environmentId, target }), ctx.asJson);
    return 0;
  },
};
