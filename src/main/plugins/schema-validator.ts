/**
 * 主进程插件命令 `inputSchema` 校验器（PC1，基于 `ajv` v8）。
 *
 * 架构红线：
 * - 严格限主进程 `src/main/plugins/` 使用，严禁被 `src/renderer/**`、`src/shared/**` 或 `bin/**` 导入；
 * - 零静态 `electron` 导入，可直接被 `node --test` 直跑加载；
 * - 支持 Draft-07 与 JSON Schema 2020-12；
 * - 硬拒 `http://` / `https://` 远端 `$ref`，单 schema 序列化上限 `16 KiB`；
 * - 运行期按 `(pluginId, digest, commandName)` 缓存编译函数（防 OOM 有界淘汰）。
 */
import Ajv, { type ErrorObject, type ValidateFunction } from 'ajv';
import Ajv2020 from 'ajv/dist/2020.js';

export const MAX_INPUT_SCHEMA_BYTES = 16 * 1024;
const MAX_COMPILED_CACHE = 500;

export interface SchemaValidationIssue {
  path: string;
  keyword: string;
  message: string;
}

export interface SchemaCheckResult {
  ok: boolean;
  errors: SchemaValidationIssue[];
}

function createAjvPair() {
  const draft7 = new Ajv({
    allErrors: true,
    strict: false,
    validateFormats: false,
    loadSchema: undefined,
  });
  const draft2020 = new Ajv2020({
    allErrors: true,
    strict: false,
    validateFormats: false,
    loadSchema: undefined,
  });
  return { draft7, draft2020 };
}

function usesDraft2020(schema: Record<string, unknown>): boolean {
  return typeof schema.$schema === 'string' && schema.$schema.includes('2020-12');
}

function isRemoteRefValue(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('#')) return false;
  return trimmed.includes('://') || trimmed.startsWith('//');
}

function findRemoteRefs(node: unknown, pathLabel = '$', seen = new Set<object>()): string[] {
  if (!node || typeof node !== 'object') return [];
  if (seen.has(node as object)) return [];
  seen.add(node as object);
  const hits: string[] = [];
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) {
      hits.push(...findRemoteRefs(node[i], `${pathLabel}[${i}]`, seen));
    }
    return hits;
  }
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    const childPath = `${pathLabel}.${key}`;
    if (
      (key === '$ref' || key === '$dynamicRef' || key === '$recursiveRef') &&
      typeof value === 'string' &&
      isRemoteRefValue(value)
    ) {
      hits.push(`${childPath} -> ${value.trim()}`);
      continue;
    }
    if (key === '$id' && typeof value === 'string' && isRemoteRefValue(value)) {
      // $id 仅作标识不发请求；但实例编译时会浅拷贝剥离顶层 $id
      continue;
    }
    hits.push(...findRemoteRefs(value, childPath, seen));
  }
  return hits;
}

function stripTopLevelId(schema: Record<string, unknown>): Record<string, unknown> {
  if (!Object.hasOwn(schema, '$id')) return schema;
  const { $id: _ignored, ...rest } = schema;
  return rest;
}

function schemaUsesObjectFallback(schema: Record<string, unknown>): boolean {
  if (schema.type === 'object') return true;
  if (Array.isArray(schema.type)) return schema.type.includes('object');
  if (schema.type !== undefined) return false;
  return Boolean(schema.properties && typeof schema.properties === 'object');
}

function formatAjvErrors(errors: ErrorObject[] | null | undefined): SchemaValidationIssue[] {
  if (!errors || errors.length === 0) return [];
  return errors.map((err) => ({
    path: err.instancePath || '/',
    keyword: err.keyword,
    message: err.message ?? '校验失败',
  }));
}

/** 安装/清单校验期：验证 `inputSchema` 为合法对象、`<= 16 KiB`、无远端 `$ref` 且通过 `ajv.validateSchema`。 */
export function validateCommandInputSchema(raw: unknown): {
  ok: boolean;
  error?: string;
  schema?: Record<string, unknown>;
} {
  if (raw === undefined) return { ok: true };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'inputSchema 必须是 JSON Schema 对象' };
  }
  const schema = raw as Record<string, unknown>;
  let serialized: string;
  try {
    serialized = JSON.stringify(schema);
  } catch {
    return { ok: false, error: 'inputSchema 无法序列化为 JSON' };
  }
  if (Buffer.byteLength(serialized, 'utf8') > MAX_INPUT_SCHEMA_BYTES) {
    return { ok: false, error: `inputSchema 序列化大小超过 ${MAX_INPUT_SCHEMA_BYTES} 字节上限` };
  }
  const remoteRefs = findRemoteRefs(schema);
  if (remoteRefs.length > 0) {
    return { ok: false, error: `inputSchema 禁止远端/非本地引用: ${remoteRefs[0]}` };
  }

  // 每次新建局部临时 Ajv 实例，杜绝全局单例因重复 `$id` 互相污染
  const pair = createAjvPair();
  const validator = usesDraft2020(schema) ? pair.draft2020 : pair.draft7;
  let validMeta = false;
  try {
    validMeta = Boolean(validator.validateSchema(schema));
  } catch (error) {
    return { ok: false, error: `inputSchema 元校验异常: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (!validMeta) {
    const detail = formatAjvErrors(validator.errors)
      .map((item) => `${item.path}: ${item.message}`)
      .join('; ');
    return { ok: false, error: `inputSchema 不是合法 JSON Schema: ${detail || 'unknown'}` };
  }
  try {
    validator.compile(stripTopLevelId(schema));
  } catch (error) {
    return { ok: false, error: `inputSchema 编译失败: ${error instanceof Error ? error.message : String(error)}` };
  }
  return { ok: true, schema };
}

/** 运行期校验器：按 `(pluginId, digest, commandName)` 缓存编译结果。 */
export class PluginSchemaValidator {
  #ajv = createAjvPair();
  #cache = new Map<string, { validate: ValidateFunction; fallbackToEmptyObject: boolean }>();

  #compileAndCache(
    key: string,
    schema: Record<string, unknown>,
  ): { validate: ValidateFunction; fallbackToEmptyObject: boolean } {
    const engine = usesDraft2020(schema) ? this.#ajv.draft2020 : this.#ajv.draft7;
    // 剥离顶层 `$id` 后编译，彻底避免重复 `$id` 导致 ajv 抛出 already exists
    const compiled = engine.compile(stripTopLevelId(schema));
    if (this.#cache.size >= MAX_COMPILED_CACHE) {
      const oldest = this.#cache.keys().next().value;
      if (oldest !== undefined) this.#cache.delete(oldest);
    }
    const entry = { validate: compiled, fallbackToEmptyObject: schemaUsesObjectFallback(schema) };
    this.#cache.set(key, entry);
    return entry;
  }

  validateInput(
    pluginId: string,
    digest: string,
    commandName: string,
    schema: Record<string, unknown>,
    input: unknown,
  ): SchemaCheckResult {
    const key = `${pluginId}\0${digest}\0${commandName}`;
    // 命中缓存直接复用已编译校验函数，避免每次重复跑元校验
    let entry = this.#cache.get(key);
    if (!entry) {
      const check = validateCommandInputSchema(schema);
      if (!check.ok || !check.schema) {
        return {
          ok: false,
          errors: [{ path: '/', keyword: 'schema', message: check.error ?? 'inputSchema 非法' }],
        };
      }
      entry = this.#compileAndCache(key, check.schema);
    }
    const candidate = input === undefined && entry.fallbackToEmptyObject ? {} : input;
    const valid = Boolean(entry.validate(candidate));
    if (valid) return { ok: true, errors: [] };
    return { ok: false, errors: formatAjvErrors(entry.validate.errors) };
  }

  clearPlugin(pluginId: string): void {
    const prefix = `${pluginId}\0`;
    for (const key of [...this.#cache.keys()]) {
      if (key.startsWith(prefix)) this.#cache.delete(key);
    }
  }
}

/** 将 JSON Schema 渲染为 compact Markdown 参数表（供兜底 SKILL.md 复用）。 */
export function renderInputSchemaMarkdown(schema: Record<string, unknown> | undefined): string[] {
  if (!schema || typeof schema !== 'object') return [];
  const props = schema.properties;
  if (!props || typeof props !== 'object' || Array.isArray(props)) return [];
  const required = new Set(Array.isArray(schema.required) ? schema.required.map(String) : []);
  const entries = Object.entries(props as Record<string, Record<string, unknown>>);
  if (entries.length === 0) return [];
  const lines = ['| 字段 | 类型 | 必填 | 说明 |', '|---|---|---|---|'];
  for (const [name, prop] of entries) {
    const typeLabel = Array.isArray(prop?.type)
      ? prop.type.map(String).join(' | ')
      : prop?.enum && Array.isArray(prop.enum)
        ? `enum(${prop.enum.map((v) => JSON.stringify(v)).join(', ')})`
        : typeof prop?.type === 'string'
          ? prop.type
          : 'any';
    const reqLabel = required.has(name) ? '是' : '否';
    const descParts: string[] = [];
    if (typeof prop?.description === 'string' && prop.description.trim()) {
      descParts.push(prop.description.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim());
    }
    if (prop?.default !== undefined) {
      descParts.push(`默认 \`${JSON.stringify(prop.default)}\``);
    }
    lines.push(`| \`${name}\` | \`${typeLabel}\` | ${reqLabel} | ${descParts.join('；') || '—'} |`);
  }
  return lines;
}
