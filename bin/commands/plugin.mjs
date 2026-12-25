/**
 * 插件管理、脚手架创建与跨插件命令/RPC 调用 CLI 命令组。
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { usageOf } from '../commands.mjs';
import { formatPluginCommandLine, formatPluginLine, formatPluginLogLine, parseJsonArg, print } from '../formatters.mjs';

/**
 * 规范化本地安装源：
 * 直接把规范化后的 `path:<absPath>` 传给主进程 `plugin.install`（不再经由 CLI 侧临时 staging 绕行，
 * 避免触发 `agent-rpc` 对 `displaySource` / `stagedSource` 的 `PLUGIN_PARAM_FORBIDDEN` 硬拒）。
 */
function normalizeInstallSource(rawSource) {
  const trimmed = String(rawSource || '').trim();
  if (!trimmed) return trimmed;
  if (trimmed.startsWith('npm:') || trimmed.startsWith('git:') || trimmed.startsWith('official:')) {
    return trimmed;
  }
  if (trimmed.startsWith('path:')) {
    const rawPath = trimmed.slice(5).trim();
    return rawPath ? `path:${path.resolve(rawPath)}` : trimmed;
  }
  if (
    trimmed.startsWith('/') ||
    trimmed.startsWith('./') ||
    trimmed.startsWith('../') ||
    trimmed === '.' ||
    trimmed === '..' ||
    existsSync(trimmed)
  ) {
    return `path:${path.resolve(trimmed)}`;
  }
  return trimmed;
}

function scaffoldPlugin(id, name) {
  const packageName = `warren-plugin-${String(id).split('.').at(-1)}`;
  const pkg = {
    name: packageName,
    version: '0.1.0',
    description: `${name} 插件`,
    warren: {
      id,
      name,
      apiVersion: '4',
      runtime: 'sandbox',
      server: 'server.js',
      engines: { warren: '>=0.1.0' },
      permissions: ['environment.read'],
      contributes: {
        commands: [{ name: 'hello', summary: '示例命令：回显当前环境' }],
      },
    },
  };
  const server = `/**
 * ${name} 插件。
 *
 * \`ctx.host\` 上是 host API（受 package.json#warren.permissions 门控），
 * \`ctx.input\` 是 CLI 传进来的 --input，\`ctx.environmentId\` 是当前环境。
 * 完整能力面看 warren 的 docs/PLUGIN-CAPABILITY-DESIGN.md。
 */
module.exports = {
  async activate(ctx) {
    await ctx.host.log.info('${id} activated');
  },

  async hello(ctx) {
    const environments = await ctx.host.environment.list();
    await ctx.host.log.info(\`看到 \${environments.length} 个环境\`);
    return { environmentId: ctx.environmentId ?? null, input: ctx.input ?? null, environments: environments.length };
  },
};
`;
  return { packageJson: JSON.stringify(pkg, null, 2) + '\n', server };
}

function formatSchemaHelpLines(schema) {
  if (!schema || typeof schema !== 'object' || typeof schema.properties !== 'object' || !schema.properties) return [];
  const required = new Set(Array.isArray(schema.required) ? schema.required.map(String) : []);
  const entries = Object.entries(schema.properties);
  if (!entries.length) return [];
  const lines = ['', '参数 (inputSchema):'];
  for (const [key, prop] of entries) {
    const typeLabel = Array.isArray(prop?.type)
      ? prop.type.join('|')
      : prop?.enum && Array.isArray(prop.enum)
        ? `enum(${prop.enum.join(',')})`
        : typeof prop?.type === 'string'
          ? prop.type
          : 'any';
    const req = required.has(key) ? '必填' : '可选';
    const desc = typeof prop?.description === 'string' ? prop.description : '';
    const def = prop?.default !== undefined ? ` (默认=${JSON.stringify(prop.default)})` : '';
    lines.push(`  ${key.padEnd(18)} ${typeLabel.padEnd(14)} ${req}  ${desc}${def}`.trimEnd());
  }
  return lines;
}

async function resolveJsonInput(flags, readStdin) {
  if (flags.stdin || flags.input === '-') {
    const raw = await readStdin();
    if (!raw.trim()) return undefined;
    return parseJsonArg(raw, flags.stdin ? '--stdin' : '--input=-');
  }
  if (typeof flags.input === 'string') {
    return parseJsonArg(flags.input, '--input');
  }
  return undefined;
}

async function handlePluginRun({ args, flags, asJson, call, readStdin }) {
  const id = args[2];
  const command = args[3];
  for (let i = args.length - 1; i >= 2; i -= 1) {
    if (args[i] === '--help' || args[i] === '-h') args.splice(i, 1);
  }
  if (!id || command === '--help' || command === '-h') {
    let plugins = [];
    let offline = '';
    try {
      plugins = await call('plugin.list');
    } catch (error) {
      offline = `（当前连不上 Warren 实例，未列出已安装插件：${error?.code ?? error?.message ?? error}）`;
    }
    if (!id) {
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
  }
  const wantsHelp = Boolean(flags.help) || Boolean(flags.h);
  if (!command || command === '--help' || command === '-h' || wantsHelp) {
    let offline = '';
    const plugins = await call('plugin.list').catch((error) => {
      offline = `（当前连不上 Warren 实例，未能读取插件清单：${error?.code ?? error?.message ?? error}）`;
      return [];
    });
    if (offline) {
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
    const plugin = plugins.find((item) => item.id === id);
    if (!plugin) {
      console.error(`没有插件 ${id}`);
      return 1;
    }
    if (wantsHelp && command && command !== '--help' && command !== '-h') {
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
      console.log(
        `用法: warren plugin run ${id} ${found.name} [--env <环境>] [--input='{"k":1}' | --input=- | --stdin]\n`,
      );
      console.log('（--help 只打印帮助，不执行命令）');
      return 0;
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

export async function runPluginCommand({ args, flags, asJson, call, readStdin }) {
  switch (args[1]) {
    case 'list':
      print(await call('plugin.list'), asJson, formatPluginLine);
      return 0;
    case 'install': {
      if (!args[2]) {
        console.error('用法: warren plugin install <path:目录|npm:包名[@版本]|git:仓库#ref>');
        return 1;
      }
      print(await call('plugin.install', { source: normalizeInstallSource(args[2]) }), asJson);
      return 0;
    }
    case 'update': {
      if (!args[2]) {
        console.error('用法: warren plugin update <id>');
        return 1;
      }
      print(await call('plugin.update', { id: args[2] }), asJson);
      return 0;
    }
    case 'create': {
      const id = args[2];
      if (!id || !/^[a-z0-9][a-z0-9.-]*$/.test(id)) {
        console.error('用法: warren plugin create <id> [--dir=路径] [--name=显示名]');
        console.error('  id 只能用小写字母、数字、点、连字符，例如 com.acme.notes');
        return 1;
      }
      const dir = path.resolve(typeof flags.dir === 'string' ? flags.dir : `./${id}`);
      const name = typeof flags.name === 'string' ? flags.name : id;
      if (existsSync(dir)) {
        console.error(`目录已存在，不覆盖: ${dir}`);
        return 1;
      }
      const files = scaffoldPlugin(id, name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, 'package.json'), files.packageJson);
      writeFileSync(path.join(dir, 'server.js'), files.server);
      console.log(`已生成插件骨架: ${dir}`);
      console.log(`  package.json    id=${id} name=${name}`);
      console.log('  server.js       一个 hello 命令，改它');
      console.log(`下一步: warren plugin install path:${dir} && warren plugin enable ${id}`);
      return 0;
    }
    case 'enable':
      print(await call('plugin.enable', { id: args[2] }), asJson);
      return 0;
    case 'disable':
      print(await call('plugin.disable', { id: args[2] }), asJson);
      return 0;
    case 'uninstall': {
      const purgeData = Boolean(flags['purge-data']);
      print(await call('plugin.uninstall', purgeData ? { id: args[2], purgeData: true } : { id: args[2] }), asJson);
      return 0;
    }
    case 'grant':
      print(await call('plugin.grant', { id: args[2], permissions: args.slice(3) }), asJson);
      return 0;
    case 'reload':
      print(await call('plugin.reload', { id: args[2] }), asJson);
      return 0;
    case 'status': {
      const plugins = await call('plugin.list');
      const wanted = args[2] ? plugins.filter((plugin) => plugin.id === args[2]) : plugins;
      if (!wanted.length) {
        console.error(`没有插件 ${args[2]}`);
        return 1;
      }
      print(wanted, asJson, formatPluginLine);
      return 0;
    }
    case 'logs':
      print(await call('plugin.logs', { id: args[2], limit: Number(flags.n ?? 50) }), asJson, formatPluginLogLine);
      return 0;
    case 'commands': {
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
    }
    case 'config':
      if (args[3] === 'set') {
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
          value = flags.raw ? raw : raw.replace(/\r?\n$/, '');
        } else {
          // Fail-Closed：位置参数模式必须成功核实目标插件与设置项声明，且明确非 secret
          let plugins;
          try {
            plugins = await call('plugin.list');
          } catch (error) {
            console.error(
              `CONFIG_SCHEMA_UNAVAILABLE: 无法校验设置项 "${key}" 类型（${error?.code ?? error?.message ?? error}）；请修复连接或改用 --stdin`,
            );
            return 1;
          }
          if (!Array.isArray(plugins)) {
            console.error(`CONFIG_SCHEMA_UNAVAILABLE: plugin.list 返回格式异常，拒绝位置参数写入 "${key}"`);
            return 1;
          }
          const targetPlugin = plugins.find((item) => item?.id === pluginId);
          if (!targetPlugin) {
            console.error(`PLUGIN_NOT_FOUND: 未找到插件 ${pluginId}，拒绝位置参数写入 "${key}"`);
            return 1;
          }
          const settingDesc = targetPlugin.contributes?.settings?.find((item) => item?.key === key);
          if (!settingDesc) {
            console.error(`SETTING_NOT_DECLARED: 插件 ${pluginId} 未声明设置项 "${key}"，拒绝位置参数写入`);
            return 1;
          }
          if (settingDesc.type === 'secret') {
            console.error(
              args[5] !== undefined
                ? `SECRET_ARGV_FORBIDDEN: 禁止通过命令行位置参数明文传递 secret 设置项 "${key}"；请改用 --stdin（可配合 --raw 保留尾随换行）`
                : `SECRET_ARGV_FORBIDDEN: 写入 secret 设置项 "${key}" 必须通过 --stdin 传入`,
            );
            return 1;
          }
          if (args[5] === undefined) {
            console.error('用法: warren plugin config <id> set <key> [<value> | --stdin [--raw]]');
            return 1;
          }
          value = args[5];
        }
        print(await call('plugin.config.set', { id: pluginId, key, value }), asJson);
        return 0;
      }
      print(await call('plugin.list'), asJson, formatPluginLine);
      return 0;
    case 'skill': {
      const id = args[2];
      if (!id) {
        console.error('用法: warren plugin skill <id> [--json]');
        return 1;
      }
      const doc = await call('plugin.readSkill', { id });
      if (asJson) print(doc, true);
      else process.stdout.write(doc.markdown);
      return 0;
    }
    case 'skill-exposure': {
      const id = args[2];
      const rawMode = String(args[3] ?? '').toLowerCase();
      if (!id || !['on', 'off', 'true', 'false'].includes(rawMode)) {
        console.error('用法: warren plugin skill-exposure <id> <on|off>');
        return 1;
      }
      print(await call('plugin.setSkillExposed', { id, exposed: rawMode === 'on' || rawMode === 'true' }), asJson);
      return 0;
    }
    case 'run':
      return handlePluginRun({ args, flags, asJson, call, readStdin });
    case 'rpc': {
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
    }
    default:
      console.error(usageOf('plugin'));
      return 1;
  }
}
