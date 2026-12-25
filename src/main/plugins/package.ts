export const PLUGIN_API_VERSION = '4' as const;

import semver from 'semver';
import { isPermission, tierOf } from '../../shared/permissions.ts';
import type { Permission } from '../../shared/permissions.ts';
import { validateCommandInputSchema } from './schema-validator.ts';
import type {
  PluginCommandDecl,
  PluginContributes,
  PluginRuntime,
  PluginSettingDescriptor,
  PluginSkillDecl,
  PluginSurfaceDecl,
  PluginSurfaceKind,
} from '../../shared/types.ts';

/**
 * 插件包契约。
 *
 * 顶层 package.json 提供 npm 身份与版本；`warren` 字段提供 Warren 运行时契约。
 * 不再读取独立的 manifest.json。
 */
export interface PluginPackage {
  id: string;
  /** npm 包名（package.json#name） */
  packageName: string;
  name: string;
  version: string;
  apiVersion: typeof PLUGIN_API_VERSION;
  runtime: PluginRuntime;
  description?: string;
  /** runtime=sandbox 的后端入口 */
  server?: string;
  /** runtime=host 的子进程入口 */
  host?: string;
  /** 插件前端 ESM */
  app?: string;
  /** 可选前端样式表（最多 4 个包内相对 `.css` 路径） */
  styles?: string[];
  icon?: string;
  /** 可选插件 Skill 声明（包内 SKILL.md 及参考文档） */
  skill?: PluginSkillDecl;
  engines?: { warren?: string };
  permissions: Permission[];
  contributes: PluginContributes;
}

export interface PackageValidation {
  ok: boolean;
  errors: string[];
  package?: PluginPackage;
  /** 声明里被静默降级的能力，必须显示给用户 */
  downgraded: Permission[];
}

const SURFACE_KINDS: readonly PluginSurfaceKind[] = [
  'railPage',
  'settingsSection',
  'envAction',
  'inspectorTab',
  'envBadge',
  'popover',
  'commandBarAction',
  'statusBadge',
];
const SETTING_TYPES = ['string', 'number', 'boolean', 'select', 'secret'];
const NAME_RE = /^[a-z0-9][a-z0-9-]*$/;
export const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9.-]*$/;
const PACKAGE_NAME_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i;
/** 命令名就是插件导出的函数名，允许 camelCase */
const COMMAND_RE = /^[a-zA-Z][a-zA-Z0-9_-]*$/;
const RPC_METHOD_RE = /^[a-zA-Z0-9_-]+(\.[a-zA-Z0-9_-]+)*$/;

/** 插件目录内的相对路径：不许绝对路径、不许 `..`、不许盘符、不许顶层保留前缀 `_v`。 */
export function isSafeRelativePath(entry: string): boolean {
  if (!entry || entry.startsWith('/') || entry.startsWith('\\')) return false;
  if (entry.includes('..')) return false;
  if (/^[a-zA-Z]:/.test(entry)) return false;
  const normalized = entry
    .replace(/\\/g, '/')
    .replace(/^(?:\.\/)+/, '')
    .toLowerCase();
  if (normalized === '_v' || normalized.startsWith('_v/')) return false;
  return true;
}

/**
 * 使用标准 SemVer 2.0 校验 `engines.warren` 区间（支持 `^0.3.5`、`~0.3.5`、`>=0.3.0 <1.0.0`、`*`）。
 */
export function satisfiesEngines(range: string | undefined, version: string): boolean {
  if (!range || range.trim() === '*') return true;
  const trimmedRange = range.trim();
  const validRange = semver.validRange(trimmedRange);
  if (!validRange) return false;
  const cleanVersion = semver.valid(version.trim());
  if (!cleanVersion) return false;
  return semver.satisfies(cleanVersion, validRange, { includePrerelease: false });
}

function objectAt(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : undefined;
}

function normalizeCommands(raw: unknown, errors: string[]): PluginCommandDecl[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    errors.push('warren.contributes.commands 必须是数组');
    return [];
  }
  const commands: PluginCommandDecl[] = [];
  for (const item of raw) {
    const value = objectAt(item);
    if (!value) {
      errors.push('命令声明必须是 { name, summary } 对象');
      continue;
    }
    const name = typeof value.name === 'string' ? value.name : '';
    if (!COMMAND_RE.test(name)) {
      errors.push(`命令名非法: ${JSON.stringify(name)}`);
      continue;
    }
    const summary = typeof value.summary === 'string' ? value.summary.trim() : '';
    if (!summary) errors.push(`命令 ${name} 缺少 summary`);
    let timeoutMs: number | undefined;
    if (value.timeoutMs !== undefined) {
      if (
        typeof value.timeoutMs !== 'number' ||
        !Number.isInteger(value.timeoutMs) ||
        value.timeoutMs < 1_000 ||
        value.timeoutMs > 300_000
      ) {
        errors.push(`命令 ${name} 的 timeoutMs 必须是 1000..300000 之间的整数`);
      } else {
        timeoutMs = value.timeoutMs;
      }
    }
    let inputSchema: Record<string, unknown> | undefined;
    if (value.inputSchema !== undefined) {
      const schemaCheck = validateCommandInputSchema(value.inputSchema);
      if (!schemaCheck.ok || !schemaCheck.schema) {
        errors.push(`命令 ${name} 的 inputSchema 非法: ${schemaCheck.error ?? 'unknown'}`);
      } else {
        inputSchema = schemaCheck.schema;
      }
    }
    commands.push({
      name,
      summary: summary || name,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(inputSchema !== undefined ? { inputSchema } : {}),
    });
  }
  return commands;
}

function normalizeSettings(raw: unknown, errors: string[]): PluginSettingDescriptor[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    errors.push('warren.contributes.settings 必须是数组');
    return [];
  }
  const settings: PluginSettingDescriptor[] = [];
  for (const item of raw) {
    const value = objectAt(item);
    if (!value) {
      errors.push('设置声明非法');
      continue;
    }
    const key = typeof value.key === 'string' ? value.key : '';
    if (!/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(key)) {
      errors.push(`设置 key 非法: ${JSON.stringify(key)}`);
      continue;
    }
    const type = typeof value.type === 'string' ? value.type : '';
    if (!SETTING_TYPES.includes(type)) {
      errors.push(`设置 ${key} 的 type 非法: ${JSON.stringify(type)}`);
      continue;
    }
    const label = typeof value.label === 'string' ? value.label.trim() : '';
    if (!label) errors.push(`设置 ${key} 缺少 label`);
    const options = Array.isArray(value.options)
      ? value.options.filter((option): option is string => typeof option === 'string')
      : undefined;
    if (type === 'select' && (!options || !options.length)) errors.push(`设置 ${key} 是 select 但没有 options`);
    const fallback = value.default;
    if (fallback !== undefined && !['string', 'number', 'boolean'].includes(typeof fallback)) {
      errors.push(`设置 ${key} 的 default 类型非法`);
      continue;
    }
    if (value.reloadOnChange !== undefined && typeof value.reloadOnChange !== 'boolean') {
      errors.push(`设置 ${key} 的 reloadOnChange 必须是布尔值`);
      continue;
    }
    settings.push({
      key,
      type: type as PluginSettingDescriptor['type'],
      label: label || key,
      description: typeof value.description === 'string' ? value.description : undefined,
      default: fallback as string | number | boolean | undefined,
      options,
      ...(value.reloadOnChange === true ? { reloadOnChange: true } : {}),
    });
  }
  return settings;
}

function normalizeSurfaces(raw: unknown, errors: string[]): PluginSurfaceDecl[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    errors.push('warren.contributes.surfaces 必须是数组');
    return [];
  }
  const surfaces: PluginSurfaceDecl[] = [];
  for (const item of raw) {
    const value = objectAt(item);
    if (!value) {
      errors.push('面声明非法');
      continue;
    }
    const kind = typeof value.kind === 'string' ? value.kind : '';
    if (!(SURFACE_KINDS as readonly string[]).includes(kind)) {
      errors.push(`未知的挂载类型: ${JSON.stringify(value.kind)}`);
      continue;
    }
    const id = typeof value.id === 'string' ? value.id : '';
    if (!NAME_RE.test(id)) {
      errors.push(`面 id 非法: ${JSON.stringify(id)}`);
      continue;
    }
    const title = typeof value.title === 'string' ? value.title.trim() : '';
    if (!title) errors.push(`面 ${kind}/${id} 缺少 title`);
    if (kind === 'envAction' && typeof value.command !== 'string') {
      errors.push(`envAction ${id} 必须声明 command`);
    }
    let requiresRunning: boolean | undefined;
    if (value.requiresRunning !== undefined) {
      if (typeof value.requiresRunning !== 'boolean') {
        errors.push(`面 ${kind}/${id} 的 requiresRunning 必须是布尔值`);
      } else {
        requiresRunning = value.requiresRunning;
      }
    }
    surfaces.push({
      kind: kind as PluginSurfaceKind,
      id,
      title: title || id,
      description: typeof value.description === 'string' ? value.description : undefined,
      icon: typeof value.icon === 'string' ? value.icon : undefined,
      command: typeof value.command === 'string' ? value.command : undefined,
      path: typeof value.path === 'string' ? value.path : undefined,
      shortcut: typeof value.shortcut === 'string' ? value.shortcut : undefined,
      ...(requiresRunning !== undefined ? { requiresRunning } : {}),
    });
  }
  return surfaces;
}

function normalizeRpc(raw: unknown, errors: string[]): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    errors.push('warren.contributes.rpc 必须是数组');
    return [];
  }
  const methods: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !RPC_METHOD_RE.test(item)) {
      errors.push(`rpc 方法名非法: ${JSON.stringify(item)}`);
      continue;
    }
    methods.push(item);
  }
  return methods;
}

function normalizeSkill(raw: unknown, errors: string[]): PluginSkillDecl | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw === 'string') {
    const entry = raw.trim();
    if (!isSafeRelativePath(entry)) {
      errors.push(`warren.skill 必须是包内相对路径: ${JSON.stringify(raw)}`);
      return undefined;
    }
    return { entry };
  }
  const value = objectAt(raw);
  if (!value) {
    errors.push('warren.skill 必须是相对路径字符串或 { entry, summary?, triggers?, references? } 对象');
    return undefined;
  }
  const entry = typeof value.entry === 'string' ? value.entry.trim() : '';
  if (!isSafeRelativePath(entry)) {
    errors.push(`warren.skill.entry 必须是包内相对路径: ${JSON.stringify(value.entry)}`);
    return undefined;
  }
  let summary: string | undefined;
  if (value.summary !== undefined) {
    if (typeof value.summary !== 'string') {
      errors.push('warren.skill.summary 必须是字符串');
    } else {
      const trimmed = value.summary.trim();
      if (trimmed.length > 240) errors.push('warren.skill.summary 不能超过 240 个字符');
      else if (trimmed) summary = trimmed;
    }
  }
  let triggers: string[] | undefined;
  if (value.triggers !== undefined) {
    if (!Array.isArray(value.triggers)) {
      errors.push('warren.skill.triggers 必须是字符串数组');
    } else {
      const cleaned = value.triggers
        .filter((item): item is string => typeof item === 'string')
        .map((item) => item.trim())
        .filter(Boolean);
      if (cleaned.length > 16) errors.push('warren.skill.triggers 最多 16 项');
      else if (cleaned.length) triggers = [...new Set(cleaned)];
    }
  }
  let references: string[] | undefined;
  if (value.references !== undefined) {
    if (!Array.isArray(value.references)) {
      errors.push('warren.skill.references 必须是相对路径字符串数组');
    } else if (value.references.length > 8) {
      errors.push('warren.skill.references 最多 8 个文件');
    } else {
      const valid: string[] = [];
      for (const item of value.references) {
        if (typeof item !== 'string' || !isSafeRelativePath(item.trim())) {
          errors.push(`warren.skill.references 路径非法: ${JSON.stringify(item)}`);
          continue;
        }
        valid.push(item.trim());
      }
      if (valid.length) references = [...new Set(valid)];
    }
  }
  return {
    entry,
    ...(summary ? { summary } : {}),
    ...(triggers ? { triggers } : {}),
    ...(references ? { references } : {}),
  };
}

const MAX_PLUGIN_STYLES = 4;

function normalizeStyles(raw: unknown, errors: string[]): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    errors.push('warren.styles 必须是相对 .css 路径数组');
    return undefined;
  }
  if (raw.length > MAX_PLUGIN_STYLES) {
    errors.push(`warren.styles 最多允许 ${MAX_PLUGIN_STYLES} 个样式文件`);
    return undefined;
  }
  const styles: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') {
      errors.push(`warren.styles 项必须是字符串: ${JSON.stringify(item)}`);
      continue;
    }
    const trimmed = item.trim();
    if (!isSafeRelativePath(trimmed)) {
      errors.push(`warren.styles 必须是包内安全相对路径: ${JSON.stringify(item)}`);
      continue;
    }
    const normalized = trimmed.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
    const segments = normalized.split('/').filter(Boolean);
    if (segments.some((seg) => seg.toLowerCase() === 'node_modules')) {
      errors.push(`warren.styles 禁止指向 node_modules: ${JSON.stringify(item)}`);
      continue;
    }
    if (!/\.css$/i.test(normalized)) {
      errors.push(`warren.styles 仅允许 .css 文件: ${JSON.stringify(item)}`);
      continue;
    }
    if (!styles.includes(normalized)) styles.push(normalized);
  }
  return styles.length ? styles : undefined;
}

function readStringField(record: Record<string, unknown>, key: string): string {
  return typeof record[key] === 'string' ? (record[key] as string) : '';
}

function validateBaseMetadata(
  pkg: Record<string, unknown>,
  warren: Record<string, unknown>,
  errors: string[],
): { packageName: string; version: string; id: string; name: string; description?: string } {
  const packageName = readStringField(pkg, 'name').trim();
  if (!PACKAGE_NAME_RE.test(packageName)) {
    errors.push(`package.json#name 非法: ${JSON.stringify(packageName)}`);
  }

  const version = readStringField(pkg, 'version').trim();
  if (!semver.valid(version)) {
    errors.push(`package.json#version 非法: ${JSON.stringify(version)}`);
  }

  const id = readStringField(warren, 'id');
  if (!PLUGIN_ID_RE.test(id) || id.includes('..')) {
    errors.push(`warren.id 非法: ${JSON.stringify(id)}`);
  }

  const apiVersion = readStringField(warren, 'apiVersion');
  if (apiVersion !== PLUGIN_API_VERSION) {
    errors.push(`warren.apiVersion 必须是 ${PLUGIN_API_VERSION}，收到 ${JSON.stringify(apiVersion)}`);
  }

  const name = readStringField(warren, 'name');
  if (!name) errors.push('warren.name 不能为空');

  const descRaw = typeof pkg.description === 'string' ? pkg.description.trim() : '';
  return { packageName, version, id, name, description: descRaw || undefined };
}

function validateRuntimeAndEntries(
  warren: Record<string, unknown>,
  errors: string[],
): { runtime?: PluginRuntime; server?: string; host?: string; app?: string; icon?: string } {
  const runtimeRaw = warren.runtime;
  const runtime: PluginRuntime | undefined = runtimeRaw === 'sandbox' || runtimeRaw === 'host' ? runtimeRaw : undefined;
  if (!runtime) {
    errors.push(`warren.runtime 只能是 sandbox 或 host，收到 ${JSON.stringify(runtimeRaw)}`);
  }

  const server = readStringField(warren, 'server');
  const host = readStringField(warren, 'host');
  if (runtime === 'sandbox' && !isSafeRelativePath(server)) {
    errors.push(`runtime=sandbox 时 warren.server 必须是包内相对路径: ${JSON.stringify(server)}`);
  }
  if (runtime === 'host' && !isSafeRelativePath(host)) {
    errors.push(`runtime=host 时 warren.host 必须是包内相对路径: ${JSON.stringify(host)}`);
  }
  if (runtime === 'sandbox' && host) errors.push('runtime=sandbox 不应声明 warren.host');
  if (runtime === 'host' && server) errors.push('runtime=host 不应声明 warren.server');

  const app = readStringField(warren, 'app');
  if (app && !isSafeRelativePath(app)) errors.push(`warren.app 必须是包内相对路径: ${JSON.stringify(app)}`);

  const icon = readStringField(warren, 'icon');
  if (icon && !isSafeRelativePath(icon)) errors.push(`warren.icon 必须是包内相对路径: ${JSON.stringify(icon)}`);

  return {
    runtime,
    server: runtime === 'sandbox' ? server : undefined,
    host: runtime === 'host' ? host : undefined,
    app: app || undefined,
    icon: icon || undefined,
  };
}

function validateEnginesAndPermissions(
  warren: Record<string, unknown>,
  errors: string[],
): { engines?: { warren?: string }; permissions: Permission[]; downgraded: Permission[] } {
  let engines: { warren?: string } | undefined;
  if (warren.engines !== undefined) {
    const value = objectAt(warren.engines);
    if (!value) {
      errors.push('warren.engines 必须是对象');
    } else if (value.warren !== undefined && typeof value.warren !== 'string') {
      errors.push('warren.engines.warren 必须是字符串');
    } else if (typeof value.warren === 'string') {
      const range = value.warren.trim();
      if (range && range !== '*' && !semver.validRange(range)) {
        errors.push(`warren.engines.warren 区间语法非法: ${JSON.stringify(value.warren)}`);
      } else {
        engines = { warren: value.warren };
      }
    }
  }

  const declared = Array.isArray(warren.permissions) ? warren.permissions : [];
  const permissions: Permission[] = [];
  const downgraded: Permission[] = [];
  for (const item of declared) {
    if (typeof item !== 'string' || !isPermission(item)) {
      errors.push(`未知权限: ${JSON.stringify(item)}`);
      continue;
    }
    if (tierOf(item) === 'denied') {
      downgraded.push(item);
      continue;
    }
    permissions.push(item);
  }
  return { engines, permissions, downgraded };
}

function validateContributes(rawContributes: unknown, permissions: Permission[], errors: string[]): PluginContributes {
  const contributesRaw = objectAt(rawContributes) ?? {};
  const contributes: PluginContributes = {
    commands: normalizeCommands(contributesRaw.commands, errors),
    settings: normalizeSettings(contributesRaw.settings, errors),
    surfaces: normalizeSurfaces(contributesRaw.surfaces, errors),
    rpc: normalizeRpc(contributesRaw.rpc, errors),
  };

  if (contributes.surfaces.length && !permissions.includes('ui.mount')) {
    errors.push('声明了 surfaces 就必须声明 ui.mount 权限');
  }
  if (contributes.rpc.length && !permissions.includes('rpc.serve')) {
    errors.push('声明了 rpc 就必须声明 rpc.serve 权限');
  }
  if (contributes.settings.length && !permissions.includes('storage.write')) {
    errors.push('声明了 settings 就必须声明 storage.write 权限');
  }
  return contributes;
}

/** 校验一个完整 package.json。 */
export function validatePluginPackage(raw: unknown): PackageValidation {
  const errors: string[] = [];
  const pkg = objectAt(raw);
  if (!pkg) return { ok: false, errors: ['package.json 不是对象'], downgraded: [] };

  const warren = objectAt(pkg.warren);
  if (!warren) {
    const packageName = readStringField(pkg, 'name').trim();
    if (!PACKAGE_NAME_RE.test(packageName)) errors.push(`package.json#name 非法: ${JSON.stringify(packageName)}`);
    const version = readStringField(pkg, 'version').trim();
    if (!semver.valid(version)) errors.push(`package.json#version 非法: ${JSON.stringify(version)}`);
    return { ok: false, errors: [...errors, '缺少 package.json#warren'], downgraded: [] };
  }

  const meta = validateBaseMetadata(pkg, warren, errors);
  const entry = validateRuntimeAndEntries(warren, errors);
  const styles = normalizeStyles(warren.styles, errors);
  const skill = normalizeSkill(warren.skill, errors);
  const { engines, permissions, downgraded } = validateEnginesAndPermissions(warren, errors);
  const contributes = validateContributes(warren.contributes, permissions, errors);

  if (errors.length || !entry.runtime) return { ok: false, errors, downgraded };

  return {
    ok: true,
    errors: [],
    downgraded,
    package: {
      id: meta.id,
      packageName: meta.packageName,
      name: meta.name,
      version: meta.version,
      apiVersion: PLUGIN_API_VERSION,
      runtime: entry.runtime,
      description: meta.description,
      server: entry.server,
      host: entry.host,
      app: entry.app,
      ...(styles ? { styles } : {}),
      icon: entry.icon,
      skill,
      engines,
      permissions,
      contributes,
    },
  };
}

/** 升级时比较权限，新增的 confirm/denied 能力必须让用户重新确认 */
export function diffPermissions(
  before: Permission[],
  after: Permission[],
): { added: Permission[]; removed: Permission[] } {
  const beforeSet = new Set(before);
  const afterSet = new Set(after);
  return {
    added: after.filter((permission) => !beforeSet.has(permission)),
    removed: before.filter((permission) => !afterSet.has(permission)),
  };
}

export function needsUserConfirmation(permissions: Permission[]): Permission[] {
  return permissions.filter((permission) => tierOf(permission) === 'confirm');
}
