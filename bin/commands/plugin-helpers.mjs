/**
 * 插件 CLI 辅助函数：安装源规范化、脚手架文件生成、schema 帮助格式化与 JSON 输入解析。
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { parseJsonArg } from '../formatters.mjs';

const ESBUILD_VERSION_RANGE = '^0.28.2';
export const VALID_TEMPLATES = new Set(['command', 'ui-sandbox', 'host-service']);

/**
 * 规范化本地安装源：
 * 直接把规范化后的 `path:<absPath>` 传给主进程 `plugin.install`（不再经由 CLI 侧临时 staging 绕行，
 * 避免触发 `agent-rpc` 对 `displaySource` / `stagedSource` 的 `PLUGIN_PARAM_FORBIDDEN` 硬拒）。
 */
export function normalizeInstallSource(rawSource) {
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

export function formatSchemaHelpLines(schema) {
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

export async function resolveJsonInput(flags, readStdin) {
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

function buildCommandTemplate(id, name, shortName, packageName, skillMd) {
  const files = new Map();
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
    devDependencies: { esbuild: ESBUILD_VERSION_RANGE },
    warren: {
      id,
      name,
      apiVersion: '4',
      runtime: 'sandbox',
      server: 'server.js',
      skill: { entry: 'SKILL.md', summary: `${name} 命令插件`, triggers: [shortName] },
      engines: { warren: '>=0.3.5' },
      permissions: ['environment.read'],
      contributes: { commands: [{ name: 'hello', summary: '示例命令：回显当前环境' }] },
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

function buildHostServiceTemplate(id, name, shortName, packageName, skillMd) {
  const files = new Map();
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
    devDependencies: { esbuild: ESBUILD_VERSION_RANGE },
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

function buildUiSandboxTemplate(id, name, shortName, packageName, skillMd) {
  const files = new Map();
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
    devDependencies: { esbuild: ESBUILD_VERSION_RANGE },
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
        surfaces: [{ kind: 'railPage', id: 'main', title: name, icon: 'Plug', path: shortName }],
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

export function scaffoldPluginFiles(id, name, template) {
  const shortName = String(id).split('.').at(-1) || 'plugin';
  const packageName = `warren-plugin-${shortName}`;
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
  if (template === 'command') return buildCommandTemplate(id, name, shortName, packageName, skillMd);
  if (template === 'host-service') return buildHostServiceTemplate(id, name, shortName, packageName, skillMd);
  return buildUiSandboxTemplate(id, name, shortName, packageName, skillMd);
}
