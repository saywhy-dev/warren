/**
 * Whistle 2.10.16 离线纯函数规则构造器 `ruleCompose`（W-04）。
 *
 * 直接从 `bin/api.js` 加载纯函数 `createPattern` / `createOperation` / `createRule` /
 * `utils.createKeyValue`：不走在线 `/cgi-bin/status`，且离线调用绝对不写入或触碰 `.whistle_client.pid`。
 */
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { effectiveWhistleWriteCaller, fail, notifyChanged, RULE_NAME } from './shared.mjs';
import { isLanListenEnabled } from './lan-guard.mjs';
import { resolveW2, requireRunningInstance } from './w2-client.mjs';
import { assertSafeRulesWrite, setRule, toggleRule, writeValueRaw } from './rules-presets.mjs';

const require = createRequire(import.meta.url);
/** @type {Map<string, { createPattern: Function, createOperation: Function, createRule: Function, createKeyValue: Function }>} */
const builderCache = new Map();

function resolveApiJsPath(w2) {
  if (w2?.source === 'bundled' && w2.scriptFile) {
    const candidate = path.join(path.dirname(w2.scriptFile), 'api.js');
    if (existsSync(candidate)) return candidate;
  }
  if (w2?.scriptFile && existsSync(w2.scriptFile)) {
    const candidate = path.join(path.dirname(w2.scriptFile), 'api.js');
    if (existsSync(candidate)) return candidate;
  }
  const bundledFallback = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    '..',
    'node_modules',
    'whistle',
    'bin',
    'api.js',
  );
  if (existsSync(bundledFallback)) return bundledFallback;
  fail('WHISTLE_API_LOAD_FAILED', '无法定位 whistle/bin/api.js 纯函数规则构造器');
}

export function loadOfficialRuleBuilder(w2) {
  const apiPath = resolveApiJsPath(w2);
  const cached = builderCache.get(apiPath);
  if (cached) return cached;
  const api = require(apiPath);
  if (
    typeof api?.createPattern !== 'function' ||
    typeof api?.createOperation !== 'function' ||
    typeof api?.createRule !== 'function' ||
    typeof api?.utils?.createKeyValue !== 'function'
  ) {
    fail('WHISTLE_API_LOAD_FAILED', `whistle/bin/api.js (${apiPath}) 缺少规则构造纯函数`);
  }
  const builder = {
    createPattern: api.createPattern,
    createOperation: api.createOperation,
    createRule: api.createRule,
    createKeyValue: api.utils.createKeyValue,
  };
  builderCache.set(apiPath, builder);
  return builder;
}

function normalizePatternInput(input) {
  if (input?.patterns !== undefined) return input.patterns;
  if (input?.pattern !== undefined) return input.pattern;
  return '*';
}

function normalizeOperationsAndValues(builder, rawOps, inputValues) {
  /** @type {Array<{ name: string, value: string }>} */
  const generatedValues = [];
  const rawList = Array.isArray(rawOps) ? rawOps : rawOps !== undefined && rawOps !== null ? [rawOps] : [];
  const opsForWhistle = [];

  for (const op of rawList) {
    if (typeof op === 'string') {
      opsForWhistle.push(op);
      continue;
    }
    if (!op || typeof op !== 'object') continue;
    const name = String(op.name || '').trim();
    if (!name) continue;
    if (op.inline === true && op.value !== undefined) {
      const [key, block] = builder.createKeyValue(op.value, name);
      generatedValues.push({ name: key, value: block });
      opsForWhistle.push({ name, value: `{${key}}` });
      continue;
    }
    if (op.valueName && typeof op.valueName === 'string') {
      opsForWhistle.push({ name, value: `{${op.valueName.trim()}}` });
      continue;
    }
    if (op.value && typeof op.value === 'object') {
      const [key, block] = builder.createKeyValue(op.value, name);
      generatedValues.push({ name: key, value: block });
      opsForWhistle.push({ name, value: `{${key}}` });
      continue;
    }
    opsForWhistle.push({ name, value: op.value ?? '' });
  }

  if (inputValues && typeof inputValues === 'object' && !Array.isArray(inputValues)) {
    for (const [k, v] of Object.entries(inputValues)) {
      const key = String(k || '').trim();
      if (!key) continue;
      generatedValues.push({
        name: key,
        value: typeof v === 'string' ? v : JSON.stringify(v, null, 2),
      });
    }
  }

  return { opsForWhistle, generatedValues };
}

function extractInlineRuleBody(rawValueBlock, key) {
  const text = String(rawValueBlock ?? '');
  const lines = text.split('\n');
  if (
    lines.length >= 2 &&
    lines[0].startsWith('```') &&
    lines[0].includes(key) &&
    lines[lines.length - 1].startsWith('```')
  ) {
    return lines.slice(1, -1).join('\n');
  }
  return text;
}

/**
 * @param {any} host
 * @param {any} [input]
 * @param {{ caller?: string } | undefined} [ctx]
 */
export async function ruleCompose(host, input = {}, ctx = undefined) {
  /** @type {{ source?: string, scriptFile?: string } | null} */
  let w2 = null;
  if (host?.settings) {
    try {
      w2 = await resolveW2(host);
    } catch (err) {
      if (/** @type {{ code?: string }} */ (err)?.code !== 'WHISTLE_W2_NOT_FOUND') throw err;
    }
  }
  const builder = loadOfficialRuleBuilder(w2);

  const rawRulesList = Array.isArray(input?.rules) ? input.rules : null;
  const ruleSpecs = rawRulesList ?? [
    {
      patterns: normalizePatternInput(input),
      operations: input?.operations ?? input?.operation ?? [],
    },
  ];

  const lines = [];
  const valuesMap = /** @type {Record<string, string>} */ ({});
  const valueBlocks = [];

  for (const spec of ruleSpecs) {
    const patterns = spec.patterns ?? spec.pattern ?? '*';
    const opsInput = spec.operations ?? spec.operation ?? [];
    const { opsForWhistle, generatedValues } = normalizeOperationsAndValues(builder, opsInput, spec.values);
    const patternStr = builder.createPattern(patterns) || '*';
    const opStr = builder.createOperation(opsForWhistle);
    if (!opStr || !String(opStr).trim()) {
      fail('BAD_REQUEST', 'ruleCompose 需要至少一个有效的 operation');
    }
    const line = builder.createRule(patterns, opsForWhistle);
    lines.push(line || `${patternStr} ${opStr}`);
    for (const item of generatedValues) {
      valuesMap[item.name] = extractInlineRuleBody(item.value, item.name);
      valueBlocks.push(item.value);
    }
  }

  if (input?.values && typeof input.values === 'object' && !Array.isArray(input.values)) {
    for (const [k, v] of Object.entries(input.values)) {
      const key = String(k || '').trim();
      if (!key) continue;
      valuesMap[key] = typeof v === 'string' ? v : JSON.stringify(v, null, 2);
    }
  }

  const rulesText = `${lines.join('\n')}\n`;
  const settings = (await host?.settings?.get?.()) || {};
  assertSafeRulesWrite(rulesText, {
    caller: effectiveWhistleWriteCaller(ctx),
    allowLan: isLanListenEnabled(settings),
  });
  const result = {
    rules: rulesText,
    values: valuesMap,
    valueBlocks,
    offline: true,
    applied: false,
  };

  if (input?.apply && typeof input.apply === 'object' && input.apply.storage) {
    const storage = String(input.apply.storage).trim();
    const { instance } = await requireRunningInstance(host, { storage });
    for (const [k, v] of Object.entries(valuesMap)) {
      await writeValueRaw(instance.port, k, v);
    }
    const groupName = String(input.apply.name || RULE_NAME).trim() || RULE_NAME;
    const setRes = await setRule(
      host,
      {
        storage: instance.storage,
        name: groupName,
        rules: rulesText,
        allowErrors: true,
      },
      ctx,
    );
    const enabled = input.apply.enabled !== false;
    if (!enabled) {
      await toggleRule(host, { storage: instance.storage, name: groupName, enabled: false });
    }
    await notifyChanged(host, 'ruleCompose', { storage: instance.storage, name: groupName });
    return {
      ...result,
      offline: false,
      applied: true,
      storage: instance.storage,
      name: groupName,
      enabled,
      verified: Boolean(setRes?.verified),
      hash: setRes?.hash,
    };
  }

  return result;
}
