/**
 * Whistle 抓包浏览、排障链接、健康检查与官方 Agent API 门面模块。
 */
import { agentApiFor, agentApiRequirements, resolveAgentMethod } from '../agent-api.mjs';
import { inspectBinding, isLanListenEnabled, rememberWhistleRoot } from './lan-guard.mjs';
import { assertComposeTargetSafe } from './net-safety.mjs';
import { redactAgentResult, redactSessionObject } from './redact.mjs';
import { assertSafeRulesWrite } from './rules-presets.mjs';
import { PROBE_TIMEOUT_MS, effectiveWhistleWriteCaller, envBoundTo, fail, requireInstance } from './shared.mjs';
import {
  liveAgentInstance,
  matchesSessionFilters,
  selectTraffic,
  trafficFilters,
  trafficSessionObjects,
  tryGetSessionsViaAgentApi,
} from './traffic-normalize.mjs';
import { call, callJson, resolveW2, statusOf, whistleRoot } from './w2-client.mjs';

export { normalizeTrafficEntry, requireLiveAgentInstance } from './traffic-normalize.mjs';
export { exportData, harEntry, toCurl } from './traffic-export.mjs';
export { compose, replay, restoreRedactedJsonFields } from './traffic-replay.mjs';
export { trafficDetail, trafficSummary } from './traffic-summary.mjs';

export async function traffic(host, input) {
  const instance = await requireInstance(host, input && input.storage);
  const status = /** @type {{ storage?: string, version?: string | null } | null} */ (await statusOf(instance.port));
  if (!status) fail('WHISTLE_INSTANCE_DOWN', `实例 ${instance.storage} 没在跑`);
  const apiSessions = await tryGetSessionsViaAgentApi(host, instance, status, input);
  if (apiSessions) {
    const rows = Object.fromEntries(apiSessions.map((item, idx) => [String(item.id || idx), item]));
    const entries = selectTraffic(rows, input);
    const lastEntryId = entries.length ? entries[entries.length - 1].entryId : null;
    const ids = entries.map((item) => item.entryId);
    return {
      source: 'whistle-live',
      filterMode: 'server-sessions',
      storage: instance.storage,
      port: instance.port,
      capturedAt: new Date().toISOString(),
      cursor: {
        newIds: ids.slice(0, 200),
        newIdsTotal: ids.length,
        lastId: lastEntryId,
        endId: lastEntryId,
      },
      next: {
        endId: lastEntryId,
        lastId: lastEntryId,
      },
      summary: {
        total: entries.length,
        methods: [...new Set(entries.map((item) => item.method).filter(Boolean))],
        statuses: [...new Set(entries.map((item) => item.status).filter((item) => item != null))],
      },
      entries,
    };
  }
  const params = new URLSearchParams();
  if (input && input.ids) params.set('ids', [].concat(input.ids).join(','));
  if (input && input.statusQuery) params.set('status', [].concat(input.statusQuery).join(','));
  if (input && input.startTime != null) params.set('startTime', String(input.startTime));
  if (input && input.lastRowId != null) params.set('lastRowId', String(input.lastRowId));
  if (input && input.dumpCount != null) params.set('dumpCount', String(input.dumpCount));
  // Whistle treats *any* dumpCount key as snapshot mode, where it ignores count.
  if (input && input.dumpCount == null && input && input.count != null) {
    params.set('count', String(input.count));
  }
  const data = await callJson(instance.port, `/cgi-bin/get-data?${params.toString()}`);
  const entries = selectTraffic(data.data && data.data.data, input);
  return {
    source: 'whistle-live',
    storage: instance.storage,
    port: instance.port,
    capturedAt: new Date().toISOString(),
    cursor: {
      newIds: (data.data?.newIds || []).slice(0, 200),
      newIdsTotal: (data.data?.newIds || []).length,
      lastId: data.data?.lastId ?? null,
      endId: data.data?.endId ?? null,
    },
    next: {
      endId: data.data?.endId ?? null,
      lastId: data.data?.lastId ?? null,
    },
    summary: {
      total: entries.length,
      methods: [...new Set(entries.map((item) => item.method).filter(Boolean))],
      statuses: [...new Set(entries.map((item) => item.status).filter((item) => item != null))],
    },
    entries,
  };
}

export async function doctor(host, input) {
  const settings = (await host?.settings?.get?.()) || {};
  const rootDir = whistleRoot(settings);
  rememberWhistleRoot(rootDir);
  const instance = await requireInstance(host, input && input.storage);
  const authOpts = { settings, storageHint: instance.storage, whistleRootDir: rootDir };
  const status = /** @type {{ storage?: string, version?: string | null } | null} */ (
    await statusOf(instance.port, authOpts)
  );
  if (!status) {
    return {
      storage: instance.storage,
      port: instance.port,
      alive: false,
      ok: false,
      checks: [{ name: 'alive', ok: false, detail: '实例不响应 /cgi-bin/status' }],
    };
  }
  const checks = [];
  const jsonCheck = async (name, pathname) => {
    try {
      const data = await callJson(instance.port, pathname, authOpts);
      checks.push({ name, ok: data.ec === 0, detail: data });
      return data;
    } catch (error) {
      checks.push({ name, ok: false, detail: error.message });
      return null;
    }
  };
  checks.push({
    name: 'alive',
    ok: true,
    detail: { version: status.version, storage: status.storage },
  });
  const https = await jsonCheck('https-capture', '/cgi-bin/https-status');
  const rules = await jsonCheck('rules-live', '/cgi-bin/rules/list');
  const binding = inspectBinding(instance, settings, rootDir);
  checks.push({
    name: 'binding',
    ok: binding.loopbackOnly || binding.lanProtected,
    detail: binding,
  });
  const rootCa = await call(instance.port, '/cgi-bin/rootca?type=pem', { ...authOpts, timeoutMs: PROBE_TIMEOUT_MS })
    .then(async (response) => {
      const text = await response.text();
      const ok = response.ok && text.includes('BEGIN CERTIFICATE');
      checks.push({ name: 'root-ca', ok, detail: { present: ok } });
      return ok;
    })
    .catch((error) => {
      checks.push({ name: 'root-ca', ok: false, detail: error.message });
      return false;
    });
  return {
    storage: instance.storage,
    port: instance.port,
    alive: true,
    ok: checks.every((item) => item.ok),
    boundHost: binding.boundHost,
    loopbackOnly: binding.loopbackOnly,
    lanProtected: binding.lanProtected,
    httpsCapture: https?.enableCapture === true,
    http2Enabled: https?.enableHttp2 === true,
    allowMultipleChoice: rules?.allowMultipleChoice === true,
    rootCa,
    checks,
  };
}

const AGENT_READONLY_METHODS = new Set([
  'network.getStatus',
  'network.getSessions',
  'network.getFrames',
  'network.getSavedSessions',
  'rules.getStatus',
  'rules.getList',
  'rules.get',
  'rules.isMultiSelect',
  'values.getList',
  'values.get',
  'plugins.getStatus',
  'plugins.getList',
  'plugins.get',
  'isEnabledHTTPS',
  'getRootCA',
]);

async function assertUiAgentMethodSafe(host, instance, api, resolved, args) {
  if (resolved.canonical === 'network.request') {
    const reqArg = args[0] && typeof args[0] === 'object' ? args[0] : {};
    assertComposeTargetSafe({
      url: String(reqArg.url || ''),
      headers: reqArg.headers && typeof reqArg.headers === 'object' ? reqArg.headers : undefined,
      instance,
      caller: 'ui',
    });
    return;
  }
  if (resolved.group !== 'rules' || AGENT_READONLY_METHODS.has(resolved.canonical)) return;
  const settings = (await host?.settings?.get?.()) || {};
  const allowLan = isLanListenEnabled(settings);
  if (!allowLan) return;
  const first = args[0];
  if (first && typeof first === 'object') {
    for (const candidate of [first.value, first.data, first.rules]) {
      if (typeof candidate === 'string' && candidate.trim()) {
        assertSafeRulesWrite(candidate, { caller: 'ui', allowLan });
      }
    }
  }
  if (resolved.canonical === 'rules.select' || resolved.canonical === 'rules.moveToTop') {
    const ruleName = typeof first === 'string' ? first : String(first?.name || '');
    if (ruleName) {
      const ruleVal = await api.rules.get(ruleName);
      if (typeof ruleVal === 'string' && ruleVal) {
        assertSafeRulesWrite(ruleVal, { caller: 'ui', allowLan });
      }
    }
    return;
  }
  if (resolved.canonical === 'rules.turnOn') {
    const list = await api.rules.getList();
    for (const item of Array.isArray(list) ? list : []) {
      if (item && typeof item.value === 'string' && item.value) {
        assertSafeRulesWrite(item.value, { caller: 'ui', allowLan });
      }
    }
  }
}

export async function agent(host, input, ctx) {
  const registered = await requireInstance(host, input && input.storage);
  const instance = await liveAgentInstance(host, registered);
  const w2 = await resolveW2(host);
  const api = agentApiFor(instance, w2);
  const method = String((input && input.method) || '').trim();
  const args = Array.isArray(input && input.args) ? input.args : [];
  if (!method) {
    return {
      storage: instance.storage,
      port: instance.port,
      version: await api.network.getStatus(),
      requirements: agentApiRequirements(),
      methods: agentApiRequirements().methods,
    };
  }
  const resolved = resolveAgentMethod(method);
  if (!resolved || !api[resolved.group] || typeof api[resolved.group][resolved.action] !== 'function') {
    fail('WHISTLE_AGENT_METHOD_UNKNOWN', `未知官方 Agent API 方法 ${method}`);
  }
  if (effectiveWhistleWriteCaller(ctx) !== 'ui') {
    if (!AGENT_READONLY_METHODS.has(resolved.canonical)) {
      fail('WHISTLE_AGENT_METHOD_FORBIDDEN', `Agent 通道禁止调用写或发包方法: ${resolved.canonical}`);
    }
  } else {
    await assertUiAgentMethodSafe(host, instance, api, resolved, args);
  }
  const result = await api[resolved.group][resolved.action](...args);
  const includeValues = input && input.includeValues === true;
  const allowSensitive = ctx?.caller === 'ui' && input && input.includeSensitive === true;
  const shaped =
    !includeValues && Array.isArray(result)
      ? result.map((item) =>
          resolved.group === 'rules' && item && typeof item === 'object' ? { ...item, value: '' } : item,
        )
      : result;
  return {
    storage: instance.storage,
    port: instance.port,
    method: resolved.canonical,
    requestedMethod: method,
    result: allowSensitive ? shaped : redactAgentResult(shaped),
  };
}

export async function agentStatus(host, input) {
  const registered = await requireInstance(host, input && input.storage);
  const instance = await liveAgentInstance(host, registered);
  const w2 = await resolveW2(host);
  const api = agentApiFor(instance, w2);
  return {
    storage: instance.storage,
    port: instance.port,
    status: await api.network.getStatus(),
    rules: await api.rules.getStatus(),
    plugins: await api.plugins.getStatus(),
    https: await api.https.isEnabled(),
  };
}

export async function captureLink(host, input, ctx) {
  const registered = await requireInstance(host, input && input.storage);
  const instance = await liveAgentInstance(host, registered);
  let sessions = await trafficSessionObjects(host, input);
  const filters = trafficFilters(input);
  sessions = sessions.filter((session) => matchesSessionFilters(session, filters));
  if (!sessions.length) fail('WHISTLE_CAPTURE_EMPTY', '没有匹配过滤条件的抓包记录，无法生成排障链接');

  const includeSensitive = ctx?.caller === 'ui' && input?.includeSensitive === true;
  if (!includeSensitive) {
    sessions = sessions.map(redactSessionObject);
  }

  const w2 = await resolveW2(host);
  const api = agentApiFor(instance, w2);
  const name = String((input && input.name) || `warren-${instance.storage}-${Date.now()}`).trim();
  const savedRaw = await api.network.saveSessions(sessions, name);
  const savedFilename =
    typeof savedRaw === 'string'
      ? savedRaw
      : savedRaw && typeof savedRaw === 'object' && typeof savedRaw.filename === 'string'
        ? savedRaw.filename
        : null;
  const url = await api.network.createUrl(sessions);

  let opened = false;
  /** @type {string | null} */
  let tabId = null;
  /** @type {string | null} */
  let environmentId = String((input && input.environmentId) || '').trim() || null;
  if (input?.open === true) {
    if (!environmentId) {
      const bound = envBoundTo(await host.environment.list(), instance.port);
      environmentId = bound ? bound.id : null;
    }
    if (environmentId) {
      const tab = await host.browser.openTab(url, { environmentId, activate: true });
      opened = Boolean(tab);
      tabId = tab?.id ? String(tab.id) : null;
    }
  }

  return {
    storage: instance.storage,
    port: instance.port,
    count: sessions.length,
    name,
    savedFilename: savedFilename || null,
    url,
    opened,
    ...(environmentId ? { environmentId } : {}),
    ...(tabId ? { tabId } : {}),
  };
}
