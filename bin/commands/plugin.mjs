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

const ESBUILD_VERSION_RANGE = '^0.28.2';
const VALID_TEMPLATES = new Set(['command', 'ui-sandbox', 'host-service']);

function scaffoldPluginFiles(id, name, template) {
  const shortName = String(id).split('.').at(-1) || 'plugin';
  const packageName = `warren-plugin-${shortName}`;
  const files = new Map();

  const skillMd = `---
description: ${JSON.stringify(`${name}（${id}）Warren 插件能力说明`)}
triggers: ${JSON.stringify([shortName, name])}
---

# ${name}

提供命令 \`hello\` 与可扩展 RPC 接口。

\`\`\`bash
warren plugin run ${id} hello
\`\`\`
`;

  if (template === 'command') {
    const pkg = {
      name: packageName,
      version: '0.1.0',
      description: `${name} 插件`,
      scripts: {
        build:
          'esbuild src/server.ts --bundle --platform=neutral --format=cjs --main-fields=module,main --outfile=server.js',
        watch:
          'esbuild src/server.ts --bundle --platform=neutral --format=cjs --main-fields=module,main --outfile=server.js --watch',
        test: 'node --test test/plugin.test.mjs',
      },
      devDependencies: {
        esbuild: ESBUILD_VERSION_RANGE,
      },
      warren: {
        id,
        name,
        apiVersion: '4',
        runtime: 'sandbox',
        server: 'server.js',
        skill: { entry: 'SKILL.md', summary: `${name} 命令插件`, triggers: [shortName] },
        engines: { warren: '>=0.3.5' },
        permissions: ['environment.read'],
        contributes: {
          commands: [{ name: 'hello', summary: '示例命令：回显当前环境' }],
        },
      },
    };
    files.set('package.json', `${JSON.stringify(pkg, null, 2)}\n`);
    files.set(
      'src/server.ts',
      `interface HelloContext {
  environmentId?: string;
  input?: unknown;
  host: {
    log: { info(message: string): Promise<void> };
    environment: { list(): Promise<Array<{ id: string }>> };
  };
}

export async function activate(ctx: HelloContext) {
  await ctx.host.log.info(${JSON.stringify(`${id} activated`)});
}

export async function hello(ctx: HelloContext) {
  const environments = await ctx.host.environment.list();
  return {
    pluginId: ${JSON.stringify(id)},
    environmentId: ctx.environmentId ?? null,
    input: ctx.input ?? null,
    environments: environments.length,
  };
}

export async function dispose() {
  // 清理资源
}
`,
    );
    files.set('SKILL.md', skillMd);
    files.set(
      'test/plugin.test.mjs',
      `import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

test('hello command returns environment count', async () => {
  const mod = require('../server.js');
  const res = await mod.hello({
    environmentId: 'env-demo',
    input: { ping: true },
    host: {
      log: { info: async () => {} },
      environment: { list: async () => [{ id: 'env-demo' }] },
    },
  });
  assert.equal(res.environments, 1);
  assert.equal(res.pluginId, ${JSON.stringify(id)});
});
`,
    );
    return files;
  }

  if (template === 'host-service') {
    const pkg = {
      name: packageName,
      version: '0.1.0',
      description: `${name} 宿主服务插件`,
      type: 'module',
      scripts: {
        build: 'esbuild src/host.ts --bundle --platform=node --format=esm --outfile=host.mjs',
        watch: 'esbuild src/host.ts --bundle --platform=node --format=esm --outfile=host.mjs --watch',
        test: 'node --test test/plugin.test.mjs',
      },
      devDependencies: {
        esbuild: ESBUILD_VERSION_RANGE,
      },
      warren: {
        id,
        name,
        apiVersion: '4',
        runtime: 'host',
        host: 'host.mjs',
        skill: { entry: 'SKILL.md', summary: `${name} Node 宿主服务插件`, triggers: [shortName] },
        engines: { warren: '>=0.3.5' },
        permissions: ['environment.read', 'storage.write', 'rpc.serve'],
        contributes: {
          commands: [{ name: 'hello', summary: '示例命令：返回宿主服务状态' }],
          rpc: ['status'],
        },
      },
    };
    files.set('package.json', `${JSON.stringify(pkg, null, 2)}\n`);
    files.set(
      'src/host.ts',
      `interface HostContext {
  environmentId?: string;
  input?: unknown;
  host: {
    log: { info(message: string): Promise<void> };
    environment: { list(): Promise<Array<{ id: string }>> };
    process?: { reportExternalPids(pids: number[]): Promise<{ accepted: number[]; rejected: number[] }> };
  };
}

const plugin = {
  async activate(ctx: HostContext) {
    await ctx.host.log.info(${JSON.stringify(`${id} host service activated`)});
  },
  async hello(ctx: HostContext) {
    const environments = await ctx.host.environment.list();
    return {
      pluginId: ${JSON.stringify(id)},
      pid: process.pid,
      environments: environments.length,
    };
  },
  async dispose() {
    // 停止后台守护进程并清空 reportExternalPids
  },
  rpc: {
    async status(_input: unknown, ctx: HostContext) {
      return plugin.hello(ctx);
    },
  },
};

export default plugin;
`,
    );
    files.set('SKILL.md', skillMd);
    files.set(
      'test/plugin.test.mjs',
      `import test from 'node:test';
import assert from 'node:assert/strict';
import plugin from '../host.mjs';

test('host-service status rpc works', async () => {
  const res = await plugin.rpc.status(null, {
    host: {
      log: { info: async () => {} },
      environment: { list: async () => [{ id: 'env-1' }] },
    },
  });
  assert.equal(res.pluginId, ${JSON.stringify(id)});
  assert.equal(res.environments, 1);
});
`,
    );
    return files;
  }

  // 默认模板：ui-sandbox（esbuild CJS 后端 + ESM TSX 前端 + Scoped CSS）
  const pkg = {
    name: packageName,
    version: '0.1.0',
    description: `${name} UI 扩展插件`,
    files: ['server.js', 'app.js', 'ui/', 'SKILL.md'],
    scripts: {
      build:
        'esbuild src/server.ts --bundle --platform=neutral --format=cjs --main-fields=module,main --outfile=server.js && esbuild src/app.tsx --bundle --platform=browser --format=esm --jsx=transform --jsx-factory=app.h --jsx-fragment=app.Fragment --outfile=app.js',
      watch:
        'esbuild src/server.ts --bundle --platform=neutral --format=cjs --main-fields=module,main --outfile=server.js --watch & esbuild src/app.tsx --bundle --platform=browser --format=esm --jsx=transform --jsx-factory=app.h --jsx-fragment=app.Fragment --outfile=app.js --watch & wait',
      test: 'node --test test/plugin.test.mjs',
    },
    devDependencies: {
      esbuild: ESBUILD_VERSION_RANGE,
    },
    warren: {
      id,
      name,
      apiVersion: '4',
      runtime: 'sandbox',
      server: 'server.js',
      app: 'app.js',
      styles: ['ui/style.css'],
      skill: { entry: 'SKILL.md', summary: `${name} 界面与命令扩展插件`, triggers: [shortName] },
      engines: { warren: '>=0.3.5' },
      permissions: ['environment.read', 'storage.write', 'ui.mount', 'rpc.serve'],
      contributes: {
        commands: [{ name: 'hello', summary: '示例命令：回显环境数量与 greeting 设置' }],
        settings: [
          {
            key: 'greeting',
            type: 'string',
            label: '问候语',
            default: '你好，Warren',
            description: '默认开启无感热推送，修改后不重启子进程',
          },
        ],
        surfaces: [
          {
            kind: 'railPage',
            id: 'main',
            title: name,
            icon: 'Plug',
            path: shortName,
          },
        ],
        rpc: ['status'],
      },
    },
  };
  files.set('package.json', `${JSON.stringify(pkg, null, 2)}\n`);
  files.set(
    'src/server.ts',
    `interface PluginContext {
  environmentId?: string;
  input?: unknown;
  host: {
    log: { info(message: string): Promise<void> };
    environment: { list(): Promise<Array<{ id: string }>> };
    settings: { get(): Promise<Record<string, string | number | boolean | undefined>> };
  };
}

export async function activate(ctx: PluginContext) {
  await ctx.host.log.info(${JSON.stringify(`${id} activated`)});
}

export async function hello(ctx: PluginContext) {
  const [environments, settings] = await Promise.all([ctx.host.environment.list(), ctx.host.settings.get()]);
  return {
    pluginId: ${JSON.stringify(id)},
    greeting: String(settings.greeting ?? '你好，Warren'),
    environments: environments.length,
    environmentId: ctx.environmentId ?? null,
  };
}

export const rpc = {
  async status(_input: unknown, ctx: PluginContext) {
    return hello(ctx);
  },
};

export async function dispose() {
  // 清理资源
}
`,
  );
  files.set(
    'src/app.tsx',
    `interface PluginApp {
  pluginId: string;
  React: {
    useEffect(fn: () => void | (() => void), deps?: unknown[]): void;
    useState<T>(init: T): [T, (next: T) => void];
  };
  h: (...args: unknown[]) => unknown;
  Fragment?: unknown;
  ui: {
    Button: unknown;
    Badge: unknown;
    SimpleMenu: unknown;
    cardSurfaceClass: string;
  };
  rpc: { call<T = unknown>(method: string, input?: unknown): Promise<T> };
  surfaces: {
    railPage(surface: { id: string; title: string; icon?: string; component: unknown }): void;
  };
}

export default function register(app: PluginApp) {
  const { React, ui, rpc } = app;
  const { Button, Badge } = ui;

  function MainPanel() {
    const [status, setStatus] = React.useState<{ greeting: string; environments: number } | null>(null);
    const refresh = () => {
      void rpc
        .call<{ greeting: string; environments: number }>('status')
        .then((res) => setStatus(res))
        .catch(() => undefined);
    };
    React.useEffect(() => {
      refresh();
    }, []);

    return (
      <>
        <div className="plugin-card-shell">
          <div className="plugin-header-row">
            <h2 className="plugin-title">{${JSON.stringify(name)}}</h2>
            <Badge variant="outline">{${JSON.stringify(id)}}</Badge>
          </div>
          <p className="plugin-greeting">{status ? \`\${status.greeting} · 环境数 \${status.environments}\` : '加载中…'}</p>
          <div className="plugin-actions">
            <Button onClick={refresh}>刷新状态</Button>
          </div>
        </div>
      </>
    );
  }

  app.surfaces.railPage({
    id: 'main',
    title: ${JSON.stringify(name)},
    icon: 'Plug',
    component: MainPanel,
  });
}
`,
  );
  files.set(
    'ui/style.css',
    `[data-plugin-scope="${id}"] .plugin-card-shell {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 20px;
  margin: 16px;
  border-radius: 12px;
  border: 1px solid var(--border);
  background: var(--bg-surface);
  color: var(--foreground);
}

[data-plugin-scope="${id}"] .plugin-header-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

[data-plugin-scope="${id}"] .plugin-title {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  color: var(--foreground);
}

[data-plugin-scope="${id}"] .plugin-greeting {
  margin: 0;
  font-size: 13px;
  color: var(--accent-text);
}

[data-plugin-scope="${id}"] .plugin-actions {
  display: flex;
  gap: 8px;
}
`,
  );
  files.set('SKILL.md', skillMd);
  files.set(
    'test/plugin.test.mjs',
    `import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

test('ui-sandbox hello returns greeting', async () => {
  const mod = require('../server.js');
  const res = await mod.hello({
    host: {
      log: { info: async () => {} },
      environment: { list: async () => [{ id: 'env-1' }] },
      settings: { get: async () => ({ greeting: 'hi' }) },
    },
  });
  assert.equal(res.greeting, 'hi');
  assert.equal(res.environments, 1);
});
`,
  );
  return files;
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
      const files = scaffoldPluginFiles(id, name, template);
      for (const [relPath, content] of files) {
        const target = path.join(dir, relPath);
        mkdirSync(path.dirname(target), { recursive: true });
        writeFileSync(target, content, 'utf8');
      }
      console.log(`已生成插件骨架 (${template}): ${dir}`);
      console.log(`  package.json    id=${id} name=${name}`);
      console.log(`下一步: cd ${dir} && npm install && npm run build && warren plugin dev ${dir}`);
      return 0;
    }
    case 'dev': {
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
    case 'revoke':
      if (!args[2] || args.length < 4) {
        console.error('用法: warren plugin revoke <id> <perm...>');
        return 1;
      }
      print(await call('plugin.revoke', { id: args[2], permissions: args.slice(3) }), asJson);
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
