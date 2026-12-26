/**
 * 浏览器动作子命令处理器：导航、点击、表单、键鼠、滚动、上传与下载。
 */
import path from 'node:path';

/**
 * @param {string} label
 * @param {string} rpcMethod
 * @param {string} usage
 * @param {((flags: Record<string, unknown>) => Record<string, unknown>)=} extraParams
 */
function simpleTargetAction(label, rpcMethod, usage, extraParams) {
  return async (ctx) => {
    const target = ctx.args[3];
    if (!target) {
      console.error(usage);
      return 1;
    }
    ctx.emitAction(
      `${label} ${target}`,
      await ctx.withLease(ctx.environmentId, ctx.flags, `warren browser ${label}`, (leaseId) =>
        ctx.call(rpcMethod, {
          id: ctx.environmentId,
          leaseId,
          target,
          ...(extraParams ? extraParams(ctx.flags) : {}),
          ...ctx.deltaOpt,
          ...ctx.autoDialogOpt,
          ...ctx.commonTimeout,
        }),
      ),
    );
    return 0;
  };
}

async function handleOpen(ctx) {
  const { args, flags, asJson, environmentId, call, withLease, deltaOpt, commonTimeout, emitAction } = ctx;
  const navRes = await withLease(environmentId, flags, 'warren browser open', (leaseId) =>
    call('browser.navigate', {
      id: environmentId,
      leaseId,
      url: args[3],
      waitUntil: typeof flags['wait-until'] === 'string' ? flags['wait-until'] : undefined,
      ...(flags.read ? {} : deltaOpt),
      ...commonTimeout,
    }),
  );
  if (flags.read) {
    const readRes = await call('browser.read', {
      id: environmentId,
      selector: typeof flags.selector === 'string' ? flags.selector : undefined,
      outline: Boolean(flags.outline),
      filter: typeof flags.filter === 'string' ? flags.filter : undefined,
    });
    if (asJson) ctx.print({ navigation: navRes, read: readRes }, true);
    else ctx.emitUntrustedText(readRes.text ?? '', flags, { source: 'read', url: readRes.url });
  } else {
    emitAction(`open ${args[3] ?? ''}`.trim(), navRes);
  }
  return 0;
}

async function handleFill(ctx) {
  const { args, flags, environmentId, call, withLease, deltaOpt, autoDialogOpt, commonTimeout, emitAction } = ctx;
  const target = args[3];
  const value = args[4];
  if (!target || value === undefined) {
    console.error('用法: warren browser fill <env> <target> <value> [--submit] [--clear=false]');
    return 1;
  }
  emitAction(
    `fill ${target}`,
    await withLease(environmentId, flags, 'warren browser fill', (leaseId) =>
      call('browser.fill', {
        id: environmentId,
        leaseId,
        target,
        value,
        submit: Boolean(flags.submit),
        clearFirst: flags.clear === false || flags.clear === 'false' ? false : undefined,
        ...deltaOpt,
        ...autoDialogOpt,
        ...commonTimeout,
      }),
    ),
  );
  return 0;
}

async function handleType(ctx) {
  const { args, flags, environmentId, call, withLease, autoDialogOpt, commonTimeout, emitAction } = ctx;
  const target = args[3];
  const text = args[4];
  if (!target || text === undefined) {
    console.error('用法: warren browser type <env> <target> <text> [--delay=30]');
    return 1;
  }
  emitAction(
    `type ${target}`,
    await withLease(environmentId, flags, 'warren browser type', async (leaseId) => {
      await call('browser.focus', { id: environmentId, leaseId, target, ...autoDialogOpt, ...commonTimeout });
      return call('browser.keyboardType', {
        id: environmentId,
        leaseId,
        text,
        delay: typeof flags.delay === 'string' ? Number(flags.delay) : undefined,
        ...autoDialogOpt,
      });
    }),
  );
  return 0;
}

async function handlePress(ctx) {
  const { args, flags, environmentId, call, withLease, deltaOpt, autoDialogOpt, commonTimeout, emitAction } = ctx;
  const hasTarget = args.length >= 5;
  const target = hasTarget ? args[3] : undefined;
  const key = hasTarget ? args[4] : args[3];
  if (!key) {
    console.error('用法: warren browser press <env> [target] <chord>');
    return 1;
  }
  emitAction(
    `press ${key}`,
    await withLease(environmentId, flags, 'warren browser press', (leaseId) =>
      call('browser.press', {
        id: environmentId,
        leaseId,
        ...(target ? { target, chord: key } : { key }),
        delay: typeof flags.delay === 'string' ? Number(flags.delay) : undefined,
        ...deltaOpt,
        ...autoDialogOpt,
        ...commonTimeout,
      }),
    ),
  );
  return 0;
}

async function handleSelect(ctx) {
  const { args, flags, environmentId, call, withLease, deltaOpt, autoDialogOpt, commonTimeout, emitAction } = ctx;
  const target = args[3];
  const values = args.slice(4);
  if (!target || values.length === 0) {
    console.error('用法: warren browser select <env> <target> <value...> [--by=auto|value|label|index]');
    return 1;
  }
  const value = values.length === 1 ? values[0] : values;
  emitAction(
    `select ${target}`,
    await withLease(environmentId, flags, 'warren browser select', (leaseId) =>
      call('browser.selectOption', {
        id: environmentId,
        leaseId,
        target,
        value,
        by: typeof flags.by === 'string' ? flags.by : undefined,
        ...deltaOpt,
        ...autoDialogOpt,
        ...commonTimeout,
      }),
    ),
  );
  return 0;
}

async function handleDrag(ctx) {
  const { args, flags, environmentId, call, withLease, deltaOpt, autoDialogOpt, commonTimeout, emitAction } = ctx;
  const source = args[3];
  const target = args[4];
  if (!source || !target) {
    console.error('用法: warren browser drag <env> <source> <target> [--placement=center|before|after]');
    return 1;
  }
  emitAction(
    `drag ${source} -> ${target}`,
    await withLease(environmentId, flags, 'warren browser drag', (leaseId) =>
      call('browser.drag', {
        id: environmentId,
        leaseId,
        source,
        target,
        placement: typeof flags.placement === 'string' ? flags.placement : undefined,
        steps: typeof flags.steps === 'string' ? Number(flags.steps) : undefined,
        ...deltaOpt,
        ...autoDialogOpt,
        ...commonTimeout,
      }),
    ),
  );
  return 0;
}

function handleFileTargetAction(label, rpcMethod, usage, includeTimeout) {
  return async (ctx) => {
    const target = ctx.args[3];
    const files = ctx.args.slice(4).map((p) => path.resolve(p));
    if (!target || files.length === 0) {
      console.error(usage);
      return 1;
    }
    ctx.emitAction(
      `${label} ${target}`,
      await ctx.withLease(ctx.environmentId, ctx.flags, `warren browser ${label}`, (leaseId) =>
        ctx.call(rpcMethod, {
          id: ctx.environmentId,
          leaseId,
          target,
          paths: files,
          ...ctx.deltaOpt,
          ...ctx.autoDialogOpt,
          ...(includeTimeout ? ctx.commonTimeout : {}),
        }),
      ),
    );
    return 0;
  };
}

async function handleScroll(ctx) {
  const { args, flags, asJson, environmentId, call, withLease, autoDialogOpt, print } = ctx;
  const dirRaw = (args[3] ?? 'down').toLowerCase();
  const isDir = dirRaw === 'up' || dirRaw === 'down' || dirRaw === 'left' || dirRaw === 'right';
  const amount = Number(isDir ? (args[4] ?? 500) : (args[3] ?? 500));
  const px = Number.isFinite(amount) ? amount : 500;
  const deltaX = dirRaw === 'left' ? -px : dirRaw === 'right' ? px : 0;
  const deltaY = dirRaw === 'up' ? -px : dirRaw === 'down' || !isDir ? px : 0;
  print(
    await withLease(environmentId, flags, 'warren browser scroll', (leaseId) =>
      call('browser.mouseWheel', { id: environmentId, leaseId, deltaX, deltaY, ...autoDialogOpt }),
    ),
    asJson,
  );
  return 0;
}

async function handleScrollIntoView(ctx) {
  const { args, flags, asJson, environmentId, call, withLease, autoDialogOpt, print } = ctx;
  const target = args[3];
  if (!target) {
    console.error('用法: warren browser scrollintoview <env> <target>');
    return 1;
  }
  print(
    await withLease(environmentId, flags, 'warren browser scrollintoview', (leaseId) =>
      call('browser.scrollIntoView', { id: environmentId, leaseId, target, ...autoDialogOpt }),
    ),
    asJson,
  );
  return 0;
}

async function handleDownload(ctx) {
  const { args, flags, asJson, environmentId, call, withLease, print } = ctx;
  const action = args[3];
  const downloadId = args[4];
  if (!action || !downloadId) {
    console.error('用法: warren browser download <env> <status|save|cancel> <downloadId> [destPath]');
    return 1;
  }
  if (action === 'status') {
    print(await call('browser.downloadStatus', { id: environmentId, downloadId }), asJson);
    return 0;
  }
  if (action === 'save') {
    const dest = args[5] ? path.resolve(args[5]) : undefined;
    if (!dest) {
      console.error('用法: warren browser download <env> save <downloadId> <destPath>');
      return 1;
    }
    print(
      await withLease(environmentId, flags, 'warren browser download save', (leaseId) =>
        call('browser.downloadSaveAs', { id: environmentId, leaseId, downloadId, path: dest }),
      ),
      asJson,
    );
    return 0;
  }
  if (action === 'cancel') {
    print(
      await withLease(environmentId, flags, 'warren browser download cancel', (leaseId) =>
        call('browser.downloadCancel', { id: environmentId, leaseId, downloadId }),
      ),
      asJson,
    );
    return 0;
  }
  console.error('用法: warren browser download <env> <status|save|cancel> <downloadId> [destPath]');
  return 1;
}

export const BROWSER_ACTION_HANDLERS = {
  open: handleOpen,
  back: async (ctx) => {
    ctx.emitAction(
      'back',
      await ctx.withLease(ctx.environmentId, ctx.flags, 'warren browser back', (leaseId) =>
        ctx.call('browser.goBack', { id: ctx.environmentId, leaseId, ...ctx.deltaOpt }),
      ),
    );
    return 0;
  },
  forward: async (ctx) => {
    ctx.emitAction(
      'forward',
      await ctx.withLease(ctx.environmentId, ctx.flags, 'warren browser forward', (leaseId) =>
        ctx.call('browser.goForward', { id: ctx.environmentId, leaseId, ...ctx.deltaOpt }),
      ),
    );
    return 0;
  },
  reload: async (ctx) => {
    ctx.emitAction(
      'reload',
      await ctx.withLease(ctx.environmentId, ctx.flags, 'warren browser reload', (leaseId) =>
        ctx.call('browser.reload', {
          id: ctx.environmentId,
          leaseId,
          waitUntil: typeof ctx.flags['wait-until'] === 'string' ? ctx.flags['wait-until'] : undefined,
          ...ctx.deltaOpt,
          ...ctx.commonTimeout,
        }),
      ),
    );
    return 0;
  },
  click: simpleTargetAction(
    'click',
    'browser.click',
    '用法: warren browser click <env> <target> [--new-tab] [--humanize] [--no-wait] [--no-changes]',
    (flags) => ({
      button: typeof flags.button === 'string' ? flags.button : undefined,
      newTab: flags['new-tab'] === true,
      humanize: flags.humanize === true ? true : undefined,
      noWaitAfter: flags['no-wait'] === true,
    }),
  ),
  dblclick: simpleTargetAction(
    'dblclick',
    'browser.dblclick',
    '用法: warren browser dblclick <env> <target>',
    (flags) => ({
      humanize: flags.humanize === true ? true : undefined,
      noWaitAfter: flags['no-wait'] === true,
    }),
  ),
  hover: simpleTargetAction('hover', 'browser.hover', '用法: warren browser hover <env> <target>', (flags) => ({
    humanize: flags.humanize === true ? true : undefined,
  })),
  focus: simpleTargetAction('focus', 'browser.focus', '用法: warren browser focus <env> <target>'),
  fill: handleFill,
  type: handleType,
  press: handlePress,
  check: simpleTargetAction('check', 'browser.check', '用法: warren browser check <env> <target>'),
  uncheck: simpleTargetAction('uncheck', 'browser.uncheck', '用法: warren browser uncheck <env> <target>'),
  select: handleSelect,
  drag: handleDrag,
  drop: handleFileTargetAction('drop', 'browser.drop', '用法: warren browser drop <env> <target> <file...>', true),
  scroll: handleScroll,
  scrollintoview: handleScrollIntoView,
  upload: handleFileTargetAction(
    'upload',
    'browser.setInputFiles',
    '用法: warren browser upload <env> <target> <file...>',
    false,
  ),
  download: handleDownload,
};
