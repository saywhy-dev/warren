/**
 * 浏览器观测子命令处理器：snapshot / read / find / get / is / diff / info / events / console / network / detect-login。
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { emitUntrustedText, parseKvFlags, print } from '../formatters.mjs';
import { toCsv } from '../output-guard.mjs';

function parseFieldsFlag(raw) {
  if (typeof raw !== 'string') return undefined;
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function resolveSnapshotScope(flags) {
  if (typeof flags.scope === 'string') return flags.scope;
  if (flags.viewport) return 'viewport';
  if (flags['full-page']) return 'full_page';
  return undefined;
}

async function handleSnapshot(ctx) {
  const { flags, asJson, environmentId, call } = ctx;
  const compact = Boolean(flags.interactive || flags.compact) && !asJson;
  const res = await call('browser.snapshot', {
    id: environmentId,
    scope: resolveSnapshotScope(flags),
    limit: typeof flags.limit === 'string' ? Number(flags.limit) : undefined,
    maxDepth: typeof flags.depth === 'string' ? Number(flags.depth) : undefined,
    maxTokens: typeof flags['max-tokens'] === 'string' ? Number(flags['max-tokens']) : undefined,
    compact: Boolean(flags.interactive || flags.compact),
    includeNodes: asJson ? true : undefined,
    urls: Boolean(flags.urls),
    boxes: Boolean(flags.boxes),
    includeCursor: flags.cursor ? true : undefined,
    filter: typeof flags.filter === 'string' ? flags.filter : undefined,
    noFold: Boolean(flags['no-fold']),
    includeActionMarks: Boolean(flags['action-marks']),
    includeStableLocator: Boolean(flags.locator),
    interactiveOnly: Boolean(flags.interactive),
    selector: typeof flags.selector === 'string' ? flags.selector : undefined,
  });
  if (compact && typeof res.compact === 'string') {
    emitUntrustedText(res.compact, flags, { source: 'snapshot', url: res.url });
  } else {
    print(res, asJson);
  }
  return 0;
}

async function collectReadUrls(args, flags, readStdin) {
  const extraUrls = args.slice(3).filter((u) => /^https?:\/\//i.test(u));
  if (!flags.stdin) return extraUrls;
  const stdinText = await readStdin();
  for (const line of stdinText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (/^https?:\/\//i.test(trimmed)) extraUrls.push(trimmed);
  }
  return extraUrls;
}

function emitBatchReadResult(batch, flags, asJson) {
  const items = Array.isArray(batch?.items) ? batch.items : [];
  if (typeof flags.out === 'string' && flags.out.trim()) {
    const dest = path.resolve(flags.out.trim());
    mkdirSync(path.dirname(dest), { recursive: true });
    const body = dest.endsWith('.csv')
      ? toCsv(
          items.map((r) => ({
            url: r.url,
            ok: r.ok,
            title: r.title ?? '',
            text: r.text ?? '',
            error: r.error ?? '',
          })),
        )
      : JSON.stringify(batch, null, 2);
    writeFileSync(dest, body + '\n', 'utf8');
    print({ out: dest, total: batch.total, ok: batch.ok, failed: batch.failed, durationMs: batch.durationMs }, asJson);
    return;
  }
  if (asJson) {
    print(batch, true);
    return;
  }
  const blocks = [
    `read-batch: ${batch.ok}/${batch.total} ok (concurrency=${batch.concurrency}, ${batch.durationMs}ms)`,
    ...items.map((it) =>
      it.ok
        ? `\n=== ${it.title || it.url} (${it.url}) ===\n${it.text ?? ''}`
        : `\n=== [FAILED] ${it.url} ===\n${it.error ?? 'unknown error'}`,
    ),
  ];
  emitUntrustedText(blocks.join('\n'), flags, { source: 'read-batch' });
}

function buildReadOptions(flags) {
  const where = flags.where ? parseKvFlags(flags.where) : undefined;
  return {
    selector: typeof flags.selector === 'string' ? flags.selector : undefined,
    data: Boolean(flags.data),
    links: flags.links,
    scroll: Boolean(flags.scroll),
    match: typeof flags.match === 'string' ? flags.match : undefined,
    outline: Boolean(flags.outline),
    filter: typeof flags.filter === 'string' ? flags.filter : undefined,
    llms: typeof flags.llms === 'string' ? flags.llms : undefined,
    block: typeof flags.block === 'string' ? flags.block : undefined,
    fields: parseFieldsFlag(flags.fields),
    where: where && Object.keys(where).length > 0 ? where : undefined,
    limit: typeof flags.limit === 'string' ? Number(flags.limit) : undefined,
  };
}

function formatReadRowsForCsv(res) {
  if (Array.isArray(res.dataSlice?.rows)) return res.dataSlice.rows;
  if (Array.isArray(res.links)) return res.links;
  if (Array.isArray(res.outline)) return res.outline;
  return [{ url: res.url, title: res.title, text: res.text }];
}

function emitSingleReadResult(res, flags, asJson) {
  const textOut =
    res.siteNotes?.length && !asJson
      ? `# site-notes\n${res.siteNotes.map((n) => `- [${n.site}] ${n.content}`).join('\n')}\n\n${res.text}`
      : res.text;
  if (typeof flags.out === 'string' && flags.out.trim()) {
    const dest = path.resolve(flags.out.trim());
    mkdirSync(path.dirname(dest), { recursive: true });
    const body = dest.endsWith('.csv')
      ? toCsv(formatReadRowsForCsv(res))
      : asJson || flags.data || flags.links || res.dataSlice
        ? JSON.stringify(res, null, 2)
        : textOut;
    writeFileSync(dest, body + '\n', 'utf8');
    print({ out: dest, bytes: Buffer.byteLength(body), url: res.url, title: res.title }, asJson);
    return;
  }
  if (asJson) {
    print(res, true);
    return;
  }
  if (res.dataSlice) {
    emitUntrustedText(JSON.stringify(res.dataSlice, null, 2), flags, { source: 'read-data', url: res.url });
  } else if (flags.data && res.dataSummary) {
    emitUntrustedText(
      JSON.stringify(
        {
          url: res.url,
          blocks: res.dataSummary,
          hint: '加 --block=<idx|source> --fields=... --where=k=v 切片读取',
        },
        null,
        2,
      ),
      flags,
      { source: 'read-data', url: res.url },
    );
  } else if (flags.data || flags.links) {
    emitUntrustedText(JSON.stringify(res, null, 2), flags, { source: 'read', url: res.url });
  } else {
    emitUntrustedText(textOut, flags, { source: 'read', url: res.url });
  }
}

async function handleRead(ctx) {
  const { args, flags, asJson, environmentId, call, readStdin, withLease, commonTimeout } = ctx;
  const extraUrls = await collectReadUrls(args, flags, readStdin);
  const readOpts = buildReadOptions(flags);
  const batchParams = {
    concurrency: typeof flags.concurrency === 'string' ? Number(flags.concurrency) : undefined,
    ...commonTimeout,
    selector: readOpts.selector,
    data: readOpts.data,
    links: readOpts.links,
    outline: readOpts.outline,
    filter: readOpts.filter,
    block: readOpts.block,
    fields: readOpts.fields,
    where: readOpts.where,
    limit: readOpts.limit,
  };

  if (extraUrls.length > 0) {
    const batch = await call('browser.readBatch', { id: environmentId, urls: extraUrls, ...batchParams });
    emitBatchReadResult(batch, flags, asJson);
    return 0;
  }

  const res = readOpts.scroll
    ? await withLease(environmentId, flags, 'warren browser read --scroll', (leaseId) =>
        call('browser.read', { id: environmentId, leaseId, ...readOpts }),
      )
    : await call('browser.read', { id: environmentId, ...readOpts });

  if (typeof flags.links === 'string' && flags.links.trim() && !flags.list && Array.isArray(res.links)) {
    const urls = res.links
      .map((l) => l.href)
      .filter((u) => /^https?:\/\//i.test(u))
      .slice(0, 20);
    if (urls.length > 0) {
      const batch = await call('browser.readBatch', {
        id: environmentId,
        urls,
        ...batchParams,
        links: undefined,
      });
      emitBatchReadResult(batch, flags, asJson);
      return 0;
    }
  }

  emitSingleReadResult(res, flags, asJson);
  return 0;
}

const READ_FIND_ACTIONS = new Set(['text', 'html', 'value', 'attr', 'box', 'visible', 'enabled', 'checked']);

async function handleFind(ctx) {
  const { args, flags, environmentId, call, withLease, autoDialogOpt, emitObserved } = ctx;
  const [, , , by, spec, action, val] = args;
  if (!by || !spec || !action) {
    console.error('用法: warren browser find <env> <by> <spec> <action> [value] [--name=...]');
    return 1;
  }
  const execFind = (leaseId) =>
    call('browser.find', {
      id: environmentId,
      leaseId,
      by,
      spec,
      action,
      value: val,
      name: typeof flags.name === 'string' ? flags.name : undefined,
      attr: typeof flags.attr === 'string' ? flags.attr : val,
      ...autoDialogOpt,
    });
  const out = READ_FIND_ACTIONS.has(action)
    ? await execFind(undefined)
    : await withLease(environmentId, flags, `warren browser find ${action}`, execFind);
  emitObserved('find', out);
  return 0;
}

async function handleGet(ctx) {
  const { args, flags, environmentId, call, emitObserved } = ctx;
  const prop = args[3];
  if (!prop) {
    console.error('用法: warren browser get <env> <url|title|text|html|value|attr|box> [target] [--attr=name]');
    return 1;
  }
  emitObserved(
    'get',
    await call('browser.get', {
      id: environmentId,
      prop,
      target: args[4],
      attr: typeof flags.attr === 'string' ? flags.attr : args[5],
    }),
  );
  return 0;
}

async function handleIs(ctx) {
  const { args, asJson, environmentId, call } = ctx;
  const stateName = args[3];
  const target = args[4];
  if (!stateName || !target) {
    console.error('用法: warren browser is <env> <visible|enabled|checked> <target>');
    return 1;
  }
  print(await call('browser.is', { id: environmentId, state: stateName, target }), asJson);
  return 0;
}

async function handleDiff(ctx) {
  const { args, flags, asJson, environmentId, call, withLease, emitObserved } = ctx;
  const kind = args[3] || 'snapshot';
  if (kind === 'screenshot') {
    const a = args[4];
    const b = args[5];
    if (!a || !b) {
      console.error(
        '用法: warren browser diff <env> screenshot <a.png> <b.png> [--threshold=0.05] [--output=diff.png]',
      );
      return 1;
    }
    const res = await call('browser.diff', {
      id: environmentId,
      kind: 'screenshot',
      a: path.resolve(a),
      b: path.resolve(b),
      threshold: typeof flags.threshold === 'string' ? Number(flags.threshold) : undefined,
      outputPath: typeof flags.output === 'string' ? path.resolve(flags.output) : undefined,
    });
    print(res, asJson);
    return res.match ? 0 : 1;
  }
  if (kind === 'urls') {
    const a = args[4];
    const b = args[5];
    if (!a || !b) {
      console.error('用法: warren browser diff <env> urls <urlA> <urlB> [-i]');
      return 1;
    }
    print(
      await withLease(environmentId, flags, 'warren browser diff urls', (leaseId) =>
        call('browser.diffUrls', {
          id: environmentId,
          leaseId,
          a,
          b,
          interactiveOnly: Boolean(flags.interactive),
        }),
      ),
      asJson,
    );
    return 0;
  }
  emitObserved(
    'diff',
    await call('browser.diff', {
      id: environmentId,
      kind: 'snapshot',
      interactiveOnly: Boolean(flags.interactive),
    }),
  );
  return 0;
}

export const BROWSER_READ_HANDLERS = {
  snapshot: handleSnapshot,
  read: handleRead,
  find: handleFind,
  get: handleGet,
  is: handleIs,
  diff: handleDiff,
  info: async (ctx) => {
    print(await ctx.call('browser.info', { id: ctx.environmentId }), ctx.asJson);
    return 0;
  },
  events: async (ctx) => {
    ctx.emitObserved('events', await ctx.call('browser.events', { id: ctx.environmentId }));
    return 0;
  },
  console: async (ctx) => {
    ctx.emitObserved('console', await ctx.call('browser.console', { id: ctx.environmentId }));
    return 0;
  },
  network: async (ctx) => {
    ctx.emitObserved('network', await ctx.call('browser.network', { id: ctx.environmentId }));
    return 0;
  },
  'detect-login': async (ctx) => {
    print(await ctx.call('browser.detectLoginFields', { id: ctx.environmentId, space: ctx.flags.space }), ctx.asJson);
    return 0;
  },
};
