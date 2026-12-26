/**
 * 插件管理、脚手架创建与跨插件命令/RPC 调用 CLI 命令组（表驱动分发）。
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { usageOf } from '../commands.mjs';
import { formatPluginCommandLine, formatPluginLine, formatPluginLogLine, print } from '../formatters.mjs';
import { handlePluginDoctor } from './plugin-doctor.mjs';
import {
  formatSchemaHelpLines,
  normalizeInstallSource,
  resolveJsonInput,
  scaffoldPluginFiles,
  VALID_TEMPLATES,
} from './plugin-helpers.mjs';
import { handlePluginPack } from './plugin-pack.mjs';
import { handlePluginSafeMode } from './plugin-safe-mode.mjs';

async function printPluginRunIndex(call) {
  let plugins = [];
  let offline = '';
  try {
    plugins = await call('plugin.list');
  } catch (error) {
    offline = `（当前连不上 Warren 实例，未列出已安装插件：${error?.code ?? error?.message ?? error}）`;
  }
  console.log(offline ? '已安装插件的命令：' + offline : '已安装插件的命令：');
  for (const plugin of plugins) {
    const commands = plugin.contributes?.commands?.length
      ? plugin.contributes.commands.map((item) => item.name).join(', ')
      : '（无）';
    console.log(`  ${plugin.id.padEnd(24)} ${plugin.name.padEnd(20)} ${commands}`);
  }
  console.log('');
  console.log('用法: warren plugin run <id> <command> [--env <环境>] [--input=\'{"k":1}\'] [--lease=<leaseId>]');
  return 0;
}

function printOfflinePluginRunHelp(id, command, wantsHelp, offline) {
  if (wantsHelp && command && command !== '--help' && command !== '-h') {
    console.log(`${id} ${command}`);
    console.log(`  ${offline}\n`);
    console.log(`用法: warren plugin run ${id} ${command} [--env <环境>] [--input='{"k":1}']\n`);
    console.log('（--help 只打印帮助，不执行命令）');
    return 0;
  }
  console.log(`${id}  ${offline}`);
  console.log(`用法: warren plugin run ${id} <command> [--env <环境>] [--input='{"k":1}'] [--lease=<leaseId>]`);
  return command ? 0 : 1;
}

function printCommandSchemaHelp(plugin, id, command) {
  const found = (plugin.contributes?.commands ?? []).find((item) => item.name === command);
  if (!found) {
    console.error(
      `插件 ${id} 没有命令 ${command}；可用：${(plugin.contributes?.commands ?? []).map((c) => c.name).join(', ')}`,
    );
    return 1;
  }
  console.log(`${plugin.id} ${found.name}`);
  console.log(`  ${found.summary ?? ''}`);
  for (const line of formatSchemaHelpLines(found.inputSchema)) console.log(line);
  console.log('');
  console.log(`用法: warren plugin run ${id} ${found.name} [--env <环境>] [--input='{"k":1}' | --input=- | --stdin]\n`);
  console.log('（--help 只打印帮助，不执行命令）');
  return 0;
}

async function printPluginRunHelp(id, command, wantsHelp, call) {
  let offline = '';
  const plugins = await call('plugin.list').catch((error) => {
    offline = `（当前连不上 Warren 实例，未能读取插件清单：${error?.code ?? error?.message ?? error}）`;
    return [];
  });
  if (offline) return printOfflinePluginRunHelp(id, command, wantsHelp, offline);
  const plugin = plugins.find((item) => item.id === id);
  if (!plugin) {
    console.error(`没有插件 ${id}`);
    return 1;
  }
  if (wantsHelp && command && command !== '--help' && command !== '-h') {
    return printCommandSchemaHelp(plugin, id, command);
  }
  const lines = [
    `${plugin.id} v${plugin.version}  (${plugin.runtime}${plugin.status ? `, ${plugin.status}` : ''})`,
    plugin.description ?? '',
    '',
    '命令:',
    ...(plugin.contributes?.commands?.length
      ? plugin.contributes.commands.map((item) => `  ${item.name.padEnd(20)} ${item.summary}`)
      : ['  （这个插件没有声明命令）']),
    '',
    `用法: warren plugin run ${id} <command> [--env <环境>] [--input='{"k":1}'] [--lease=<leaseId>]`,
  ];
  console.log(lines.filter((line) => line !== undefined).join('\n'));
  return command ? 0 : 1;
}

async function handlePluginRun({ args, flags, asJson, call, readStdin }) {
  const id = args[2];
  const command = args[3];
  for (let i = args.length - 1; i >= 2; i -= 1) {
    if (args[i] === '--help' || args[i] === '-h') args.splice(i, 1);
  }
  if (!id) return printPluginRunIndex(call);
  const wantsHelp = Boolean(flags.help) || Boolean(flags.h);
  if (!command || command === '--help' || command === '-h' || wantsHelp) {
    return printPluginRunHelp(id, command, wantsHelp, call);
  }
  print(
    await call('plugin.run', {
      id,
      command,
      env: typeof flags.env === 'string' ? flags.env : '',
      input: await resolveJsonInput(flags, readStdin),
      leaseId: typeof flags.lease === 'string' ? flags.lease : undefined,
    }),
    asJson,
  );
  return 0;
}

async function resolveNonSecretConfigValue(args, call, pluginId, key) {
  // Fail-Closed：位置参数模式必须成功核实目标插件与设置项声明，且明确非 secret
  let plugins;
  try {
    plugins = await call('plugin.list');
  } catch (error) {
    console.error(
      `CONFIG_SCHEMA_UNAVAILABLE: 无法校验设置项 "${key}" 类型（${error?.code ?? error?.message ?? error}）；请修复连接或改用 --stdin`,
    );
    return { ok: false };
  }
  if (!Array.isArray(plugins)) {
    console.error(`CONFIG_SCHEMA_UNAVAILABLE: plugin.list 返回格式异常，拒绝位置参数写入 "${key}"`);
    return { ok: false };
  }
  const targetPlugin = plugins.find((item) => item?.id === pluginId);
  if (!targetPlugin) {
    console.error(`PLUGIN_NOT_FOUND: 未找到插件 ${pluginId}，拒绝位置参数写入 "${key}"`);
    return { ok: false };
  }
  const settingDesc = targetPlugin.contributes?.settings?.find((item) => item?.key === key);
  if (!settingDesc) {
    console.error(`SETTING_NOT_DECLARED: 插件 ${pluginId} 未声明设置项 "${key}"，拒绝位置参数写入`);
    return { ok: false };
  }
  if (settingDesc.type === 'secret') {
    console.error(
      args[5] !== undefined
        ? `SECRET_ARGV_FORBIDDEN: 禁止通过命令行位置参数明文传递 secret 设置项 "${key}"；请改用 --stdin（可配合 --raw 保留尾随换行）`
        : `SECRET_ARGV_FORBIDDEN: 写入 secret 设置项 "${key}" 必须通过 --stdin 传入`,
    );
    return { ok: false };
  }
  if (args[5] === undefined) {
    console.error('用法: warren plugin config <id> set <key> [<value> | --stdin [--raw]]');
    return { ok: false };
  }
  return { ok: true, value: args[5] };
}

async function handlePluginConfig({ args, flags, asJson, call, readStdin }) {
  if (args[3] !== 'set') {
    print(await call('plugin.list'), asJson, formatPluginLine);
    return 0;
  }
  const pluginId = args[2];
  const key = args[4];
  if (!pluginId || !key) {
    console.error('用法: warren plugin config <id> set <key> [<value> | --stdin [--raw]]');
    return 1;
  }
  if (flags.stdin && args[5] !== undefined) {
    console.error('CLI_BAD_ARGS: 禁止同时传入 --stdin 与位置参数值，请只选其一');
    return 1;
  }
  let value;
  if (flags.stdin) {
    const raw = await readStdin();
    value = flags.raw === true ? raw : raw.replace(/\r?\n$/, '');
  } else {
    const checked = await resolveNonSecretConfigValue(args, call, pluginId, key);
    if (!checked.ok) return 1;
    value = checked.value;
  }
  print(await call('plugin.config.set', { id: pluginId, key, value }), asJson);
  return 0;
}

async function handlePluginCreate({ args, flags }) {
  const id = args[2];
  const template = typeof flags.template === 'string' ? flags.template : 'ui-sandbox';
  if (!id || !/^[a-z0-9][a-z0-9.-]*$/.test(id) || !VALID_TEMPLATES.has(template)) {
    console.error(
      '用法: warren plugin create <id> [--template=command|ui-sandbox|host-service] [--dir=路径] [--name=显示名]',
    );
    console.error('  id 只能用小写字母、数字、点、连字符，例如 com.acme.notes');
    return 1;
  }
  const dir = path.resolve(typeof flags.dir === 'string' ? flags.dir : `./${id}`);
  const name = typeof flags.name === 'string' ? flags.name : id;
  if (existsSync(dir)) {
    console.error(`目录已存在，不覆盖: ${dir}`);
    return 1;
  }
  for (const [relPath, content] of scaffoldPluginFiles(id, name, template)) {
    const target = path.join(dir, relPath);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content, 'utf8');
  }
  console.log(`已生成插件骨架 (${template}): ${dir}`);
  console.log(`  package.json    id=${id} name=${name}`);
  console.log(`下一步: cd ${dir} && npm install && npm run build && warren plugin dev ${dir}`);
  return 0;
}

async function handlePluginDev({ args, flags, asJson, call }) {
  if (flags.unlink || args[2] === 'unlink') {
    const targetId =
      typeof flags.unlink === 'string' && flags.unlink.trim()
        ? flags.unlink.trim()
        : args[2] === 'unlink'
          ? args[3]
          : args[2];
    if (!targetId) {
      console.error('用法: warren plugin dev --unlink <id>');
      return 1;
    }
    print(await call('plugin.devUnlink', { id: targetId }), asJson);
    return 0;
  }
  if (!args[2]) {
    console.error('用法: warren plugin dev <dir | --unlink <id>>');
    return 1;
  }
  print(await call('plugin.devLink', { path: path.resolve(args[2]) }), asJson);
  return 0;
}

const PLUGIN_HANDLERS = {
  list: async ({ asJson, call }) => {
    print(await call('plugin.list'), asJson, formatPluginLine);
    return 0;
  },
  install: async ({ args, flags, asJson, call }) => {
    if (!args[2]) {
      console.error('用法: warren plugin install <path:目录|npm:包名[@版本]|git:仓库#ref> [--allow-tag-move]');
      return 1;
    }
    const payload = { source: normalizeInstallSource(args[2]) };
    if (flags['allow-tag-move'] === true) payload.allowTagMove = true;
    print(await call('plugin.install', payload), asJson);
    return 0;
  },
  update: async ({ args, flags, asJson, call }) => {
    if (!args[2]) {
      console.error('用法: warren plugin update <id> [--allow-tag-move]');
      return 1;
    }
    const payload = { id: args[2] };
    if (flags['allow-tag-move'] === true) payload.allowTagMove = true;
    print(await call('plugin.update', payload), asJson);
    return 0;
  },
  doctor: handlePluginDoctor,
  pack: handlePluginPack,
  'safe-mode': handlePluginSafeMode,
  create: handlePluginCreate,
  dev: handlePluginDev,
  enable: async ({ args, asJson, call }) => {
    print(await call('plugin.enable', { id: args[2] }), asJson);
    return 0;
  },
  disable: async ({ args, asJson, call }) => {
    print(await call('plugin.disable', { id: args[2] }), asJson);
    return 0;
  },
  uninstall: async ({ args, flags, asJson, call }) => {
    const purgeData = flags['purge-data'] === true;
    print(await call('plugin.uninstall', purgeData ? { id: args[2], purgeData: true } : { id: args[2] }), asJson);
    return 0;
  },
  grant: async ({ args, asJson, call }) => {
    print(await call('plugin.grant', { id: args[2], permissions: args.slice(3) }), asJson);
    return 0;
  },
  revoke: async ({ args, asJson, call }) => {
    if (!args[2] || args.length < 4) {
      console.error('用法: warren plugin revoke <id> <perm...>');
      return 1;
    }
    print(await call('plugin.revoke', { id: args[2], permissions: args.slice(3) }), asJson);
    return 0;
  },
  reload: async ({ args, asJson, call }) => {
    print(await call('plugin.reload', { id: args[2] }), asJson);
    return 0;
  },
  status: async ({ args, asJson, call }) => {
    const plugins = await call('plugin.list');
    const wanted = args[2] ? plugins.filter((plugin) => plugin.id === args[2]) : plugins;
    if (!wanted.length) {
      console.error(`没有插件 ${args[2]}`);
      return 1;
    }
    print(wanted, asJson, formatPluginLine);
    return 0;
  },
  logs: async ({ args, flags, asJson, call }) => {
    print(await call('plugin.logs', { id: args[2], limit: Number(flags.n ?? 50) }), asJson, formatPluginLogLine);
    return 0;
  },
  commands: async ({ asJson, call }) => {
    const plugins = await call('plugin.list');
    const rows = plugins.flatMap((plugin) =>
      (plugin.contributes?.commands ?? []).map((command) => ({
        pluginId: plugin.id,
        plugin: plugin.name,
        enabled: plugin.enabled,
        status: plugin.status,
        name: command.name,
        summary: command.summary,
      })),
    );
    if (!rows.length) {
      console.log('没有插件注册命令。');
      return 0;
    }
    print(rows, asJson, formatPluginCommandLine);
    return 0;
  },
  config: handlePluginConfig,
  skill: async ({ args, asJson, call }) => {
    const id = args[2];
    if (!id) {
      console.error('用法: warren plugin skill <id> [--json]');
      return 1;
    }
    const doc = await call('plugin.readSkill', { id });
    if (asJson) print(doc, true);
    else process.stdout.write(doc.markdown);
    return 0;
  },
  'skill-exposure': async ({ args, asJson, call }) => {
    const id = args[2];
    const rawMode = String(args[3] ?? '').toLowerCase();
    if (!id || !['on', 'off', 'true', 'false'].includes(rawMode)) {
      console.error('用法: warren plugin skill-exposure <id> <on|off>');
      return 1;
    }
    print(await call('plugin.setSkillExposed', { id, exposed: rawMode === 'on' || rawMode === 'true' }), asJson);
    return 0;
  },
  run: handlePluginRun,
  rpc: async ({ args, flags, asJson, call, readStdin }) => {
    const id = args[2];
    const method = args[3];
    if (!id || !method) {
      console.error(
        '用法: warren plugin rpc <id> <method> [--input=\'{"k":1}\' | --input=- | --stdin] [--lease=<leaseId>] [--env=<环境>]',
      );
      return 1;
    }
    print(
      await call('plugin.rpc', {
        id,
        method,
        input: await resolveJsonInput(flags, readStdin),
        leaseId: typeof flags.lease === 'string' ? flags.lease : undefined,
        environmentId: typeof flags.env === 'string' ? flags.env : undefined,
      }),
      asJson,
    );
    return 0;
  },
};

export async function runPluginCommand(input) {
  const sub = input.args[1];
  const handler = sub && Object.hasOwn(PLUGIN_HANDLERS, sub) ? PLUGIN_HANDLERS[sub] : undefined;
  if (!handler) {
    console.error(usageOf('plugin'));
    return 1;
  }
  return handler(input);
}
