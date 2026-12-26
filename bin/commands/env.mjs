/**
 * 环境、分组、事件、扩展、截图哈希与证据包 CLI 命令组。
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { usageOf } from '../commands.mjs';
import {
  formatCliError,
  formatDoctorLine,
  formatEnvLine,
  formatEventLine,
  formatEvidenceLine,
  formatExtensionLine,
  formatGroupLine,
  formatShotDiffLine,
  print,
} from '../formatters.mjs';

function enrichUnsavedEditsError(error, id) {
  const errObj = error instanceof Error ? error : new Error(String(error));
  const code = errObj.code;
  const existing = /** @type {Record<string, unknown>} */ (
    errObj.details && typeof errObj.details === 'object' ? errObj.details : {}
  );
  const existingHint = typeof existing.hint === 'string' ? existing.hint : '';
  const existingRemedy = typeof existing.remedy === 'string' ? existing.remedy : '';
  const targetLabel = id || '<name>';
  return Object.assign(new Error(errObj.message), {
    code: code ?? 'ENV_HAS_UNSAVED_EDITS',
    reason: errObj.reason,
    expiredAt: errObj.expiredAt,
    details: {
      ...existing,
      hint: existingHint.includes('--discard-unsaved')
        ? existingHint
        : existingHint
          ? `${existingHint}；休眠唤醒会重载页面并可能丢失未提交内容，确认放弃请显式传 --discard-unsaved。`
          : '目标环境含未提交编辑或编辑状态未知；休眠释放浏览器进程并保留登录存储与标签网址，唤醒会重新加载页面并可能丢失未提交内容。确认放弃请显式传 --discard-unsaved。',
      remedy: existingRemedy.includes('--discard-unsaved')
        ? existingRemedy
        : `warren env hibernate ${targetLabel} --discard-unsaved`,
    },
  });
}

async function handleEnvStatus(ctx) {
  const { asJson, handshake, cliVersion, protocolVersion, minCompatibleRpcProtocol } = ctx;
  const hs =
    typeof handshake === 'function'
      ? await handshake()
      : {
          connected: false,
          compatible: true,
          rpcProtocolVersion: protocolVersion ?? 2,
          minCompatibleRpcProtocol: minCompatibleRpcProtocol ?? 1,
        };
  const payload = { cliVersion, ...hs };
  if (asJson) {
    print(payload, true);
    return 0;
  }
  const lines = [
    `warren CLI ${cliVersion} · rpcProtocol=${payload.rpcProtocolVersion} (minServer=${payload.minCompatibleRpcProtocol})`,
    payload.connected
      ? `桌面核心: 已连接${payload.appVersion ? ` (${payload.appVersion})` : ''}${payload.serverProtocolVersion !== undefined ? ` · serverProtocol=${payload.serverProtocolVersion}` : ''} · 兼容=${payload.compatible ? '是' : '否'}`
      : '桌面核心: 未连接（先启动 Warren 桌面端）',
  ];
  if (!payload.compatible && payload.message) lines.push(`  异常: ${payload.message}`);
  if (!payload.compatible && payload.remedy) lines.push(`  建议: ${payload.remedy}`);
  print(lines.join('\n'), false);
  return 0;
}

async function handleEnvCreate(ctx) {
  const { id, flags, asJson, call } = ctx;
  print(
    await call('env.create', {
      id: id ?? flags.id,
      ...(typeof flags.name === 'string' ? { name: flags.name } : {}),
      ...(typeof flags.group === 'string' && flags.group && flags.group !== 'none' ? { groupId: flags.group } : {}),
      proxy: typeof flags.proxy === 'string' ? flags.proxy : undefined,
      startUrl: typeof flags['start-url'] === 'string' ? flags['start-url'] : undefined,
      headed: flags.headed === undefined ? undefined : flags.headed !== false && flags.headed !== 'false',
    }),
    asJson,
  );
  return 0;
}

async function handleEnvHibernate(ctx) {
  const { id, flags, asJson, call } = ctx;
  const discardUnsaved = flags['discard-unsaved'] === true || flags['discard-unsaved'] === 'true';
  if (flags.idle && discardUnsaved) {
    console.error(
      '用法: warren env hibernate <name> [--discard-unsaved] | warren env hibernate --idle（批量休眠始终跳过含未保存编辑的环境）',
    );
    return 1;
  }
  const params = flags.idle ? { idle: true } : discardUnsaved ? { id, discardUnsaved: true } : { id };
  try {
    print(await call('env.hibernate', params), asJson);
    return 0;
  } catch (error) {
    const errObj = error instanceof Error ? error : new Error(String(error));
    if (errObj.code === 'ENV_HAS_UNSAVED_EDITS' || /ENV_HAS_UNSAVED_EDITS/.test(errObj.message)) {
      formatCliError(enrichUnsavedEditsError(error, id), asJson);
      return 1;
    }
    throw error;
  }
}

async function handleEnvUpdate(ctx) {
  const { id, flags, asJson, call } = ctx;
  const patch = {
    name: typeof flags.name === 'string' ? flags.name : undefined,
    proxy: typeof flags.proxy === 'string' ? flags.proxy : undefined,
    trustedCa:
      flags['trusted-ca'] === undefined ? undefined : flags['trusted-ca'] === 'none' ? null : flags['trusted-ca'],
    startUrl: typeof flags['start-url'] === 'string' ? flags['start-url'] : undefined,
    headed: flags.headed === undefined ? undefined : flags.headed !== false && flags.headed !== 'false',
  };
  if (Object.values(patch).every((v) => v === undefined)) {
    console.error(
      '用法: warren env update <env> [--name=<新名字>] [--proxy=<url|none>] [--trusted-ca=<pem路径|none>] [--start-url=<url>] [--headed=false]',
    );
    return 1;
  }
  print(await call('env.update', { id, ...patch }), asJson);
  return 0;
}

const ENV_HANDLERS = {
  list: async ({ asJson, call }) => {
    print(await call('env.list'), asJson, formatEnvLine);
    return 0;
  },
  status: handleEnvStatus,
  create: handleEnvCreate,
  start: async ({ id, asJson, call }) => {
    print(await call('env.start', { id }), asJson);
    return 0;
  },
  stop: async ({ id, asJson, call }) => {
    print(await call('env.stop', { id }), asJson);
    return 0;
  },
  hibernate: handleEnvHibernate,
  'clear-cache': async ({ id, asJson, call }) => {
    print(await call('env.clearCache', id ? { id } : {}), asJson);
    return 0;
  },
  wake: async ({ id, asJson, call }) => {
    print(await call('env.wake', { id }), asJson);
    return 0;
  },
  remove: async ({ id, asJson, call }) => {
    print(await call('env.remove', { id }), asJson);
    return 0;
  },
  update: handleEnvUpdate,
  select: async ({ id, asJson, call }) => {
    print(await call('env.select', { id }), asJson);
    return 0;
  },
  acquire: async ({ id, flags, asJson, acquire }) => {
    print(await acquire(id, flags), asJson);
    return 0;
  },
  renew: async ({ id, flags, asJson, call }) => {
    print(await call('env.renew', { id, leaseId: flags.lease }), asJson);
    return 0;
  },
  release: async ({ id, flags, asJson, call }) => {
    print(
      await call('env.release', {
        id,
        leaseId: flags.lease,
        ...(typeof flags.session === 'string' && flags.session ? { sessionId: flags.session } : {}),
      }),
      asJson,
    );
    return 0;
  },
  finish: async ({ id, flags, asJson, call }) => {
    print(
      await call('env.finish', {
        id,
        ...(typeof flags.session === 'string' && flags.session ? { sessionId: flags.session } : {}),
        ...(typeof flags.lease === 'string' && flags.lease ? { leaseId: flags.lease } : {}),
      }),
      asJson,
    );
    return 0;
  },
  takeover: async ({ id, asJson, call }) => {
    print(await call('env.takeover', { id }), asJson);
    return 0;
  },
  egress: async ({ id, asJson, call }) => {
    print(await call('env.egress', { id }), asJson);
    return 0;
  },
  doctor: async ({ id, flags, asJson, call }) => {
    print(
      await call('env.doctor', {
        id,
        localPorts: typeof flags.ports === 'string' ? flags.ports.split(',').map(Number) : undefined,
      }),
      asJson,
      formatDoctorLine,
    );
    return 0;
  },
  move: async ({ id, flags, asJson, call }) => {
    if (typeof flags.group !== 'string') {
      console.error('用法: warren env move <env> --group=<分组ID|none>');
      return 1;
    }
    print(
      await call('env.moveToGroup', {
        id,
        groupId: flags.group === 'none' ? undefined : flags.group,
      }),
      asJson,
    );
    return 0;
  },
  reorder: async ({ args, flags, asJson, call }) => {
    const ids = args.slice(2);
    if (ids.length === 0) {
      console.error('用法: warren env reorder --group=<分组ID|none> <env-id...>');
      return 1;
    }
    print(
      await call('env.reorder', {
        groupId: flags.group === 'none' || flags.group === undefined ? undefined : flags.group,
        ids,
      }),
      asJson,
    );
    return 0;
  },
};

export async function runEnvCommand({
  args,
  flags,
  asJson,
  call,
  acquire,
  handshake,
  cliVersion = 'unknown',
  protocolVersion,
  minCompatibleRpcProtocol,
}) {
  const sub = args[1];
  const handler = sub && Object.hasOwn(ENV_HANDLERS, sub) ? ENV_HANDLERS[sub] : undefined;
  if (!handler) {
    console.error(usageOf('env'));
    return 1;
  }
  return handler({
    args,
    id: args[2],
    flags,
    asJson,
    call,
    acquire,
    handshake,
    cliVersion,
    protocolVersion,
    minCompatibleRpcProtocol,
  });
}

export async function runGroupCommand({ args, flags, asJson, call }) {
  switch (args[1]) {
    case 'list':
      print(await call('group.list'), asJson, formatGroupLine);
      return 0;
    case 'create':
      print(await call('group.create', { name: args.slice(2).join(' ') }), asJson);
      return 0;
    case 'rename':
      print(await call('group.rename', { id: args[2], name: args.slice(3).join(' ') }), asJson);
      return 0;
    case 'remove':
      print(await call('group.remove', { id: args[2] }), asJson);
      return 0;
    case 'collapse':
      print(await call('group.collapse', { id: args[2], collapsed: !flags.expand }), asJson);
      return 0;
    default:
      console.error(usageOf('group'));
      return 1;
  }
}

export async function runEventsCommand({ args, flags, asJson, call }) {
  const envId = args[1];
  if (!flags.follow) {
    print(await call('events.list', { environmentId: envId }), asJson, formatEventLine);
    return 0;
  }
  let stopped = false;
  process.on('SIGINT', () => {
    stopped = true;
  });
  process.on('SIGTERM', () => {
    stopped = true;
  });
  const initial = await call('events.list', { environmentId: envId });
  let lastId = initial.at(-1)?.id;
  for (const item of initial.slice(-10)) {
    console.log(asJson ? JSON.stringify(item) : formatEventLine(item));
  }
  while (!stopped) {
    await new Promise((resolve) => setTimeout(resolve, 600));
    if (stopped) break;
    const next = await call('events.since', { environmentId: envId, afterId: lastId });
    for (const item of next) {
      lastId = item.id;
      console.log(asJson ? JSON.stringify(item) : formatEventLine(item));
    }
  }
  return 0;
}

export async function runShotCommand({ args, asJson }) {
  if (args[1] !== 'diff') {
    console.error(usageOf('shot'));
    return 1;
  }
  const [a, b] = [args[2], args[3]];
  if (!a || !b) {
    console.error('用法: warren shot diff <a.png> <b.png>');
    return 1;
  }
  const stat = (p) => {
    const abs = path.resolve(p);
    if (!existsSync(abs)) {
      throw Object.assign(new Error(`文件不存在: ${abs}`), { code: 'NOT_FOUND' });
    }
    const bytes = readFileSync(abs);
    return { path: abs, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  };
  const [ra, rb] = [stat(a), stat(b)];
  print({ same: ra.sha256 === rb.sha256, a: ra, b: rb }, asJson, formatShotDiffLine);
  return ra.sha256 === rb.sha256 ? 0 : 1;
}

export async function runExtensionCommand({ args, flags, asJson, call }) {
  switch (args[1]) {
    case 'list':
      print(await call('extension.list', { id: args[2] }), asJson, formatExtensionLine);
      return 0;
    case 'add': {
      const id = args[2];
      const dir = args[3] && path.resolve(args[3]);
      if (!id || !dir) {
        console.error('用法: warren extension add <env> <解包目录> [--name=<目录名>]');
        return 1;
      }
      print(
        await call('extension.add', { id, dir, name: typeof flags.name === 'string' ? flags.name : undefined }),
        asJson,
      );
      return 0;
    }
    case 'remove':
      print(await call('extension.remove', { id: args[2], name: args[3] }), asJson);
      return 0;
    default:
      console.error(usageOf('extension', ' <env> [解包目录|目录名]'));
      return 1;
  }
}

export async function runEvidenceCommand({ args, flags, asJson, call }) {
  if (args[1] !== 'capture' || !args[2]) {
    console.error('用法: warren evidence capture <env> [--name=<标签>] [--no-screenshot]');
    return 1;
  }
  print(
    await call('evidence.capture', {
      id: args[2],
      name: typeof flags.name === 'string' ? flags.name : undefined,
      screenshot: flags['no-screenshot'] !== true,
    }),
    asJson,
    formatEvidenceLine,
  );
  return 0;
}
