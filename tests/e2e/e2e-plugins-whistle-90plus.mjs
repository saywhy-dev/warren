/**
 * 双官方插件 90+ 专项真机 Electron 套件 B：`com.warren.whistle@0.3.2`（蓝图 §7 #12 ~ #19 · R1 补硬版）。
 * 预算：75s（首行校验隔离 WARREN_HOME 并注册内层硬看门狗）。
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { app, session } from 'electron';
import { closeDatabases } from '../../src/main/db.ts';
import { EnvSessionFactory } from '../../src/main/env/session-factory.ts';
import { PluginApprovalGate } from '../../src/main/plugins/approval-gate.ts';
import { recoverDeadWhistleProxies } from '../../src/main/plugins/dead-proxy-recovery.ts';
import { PluginHost } from '../../src/main/plugins/host.ts';
import { Store } from '../../src/main/store.ts';
import { redactErrorText } from '../../plugins/whistle/lib/redact.mjs';
import { stopInstanceWithWatchdog } from '../../plugins/whistle/lib/watchdog.mjs';
import {
  assertSuiteIsolatedHome,
  emitE2eReport,
  installInnerWatchdog,
  isProcessAlive,
  REPO_ROOT,
} from './e2e-harness.mjs';
import {
  createCheck,
  findNonLoopbackIpv4,
  findPidsMatching,
  findStartingRecordFile,
  lsofListenLines,
  makeManagerStub,
  psCommandOf,
  rawHttpRequest,
  recordInstancePid,
  startTargetServer,
  unpackWhistlePlugin,
  unwrapErr,
  verifyExportHarDialogContract,
  waitLsofLines,
  whistleDataRoot,
} from './e2e-plugins-whistle-helpers.mjs';

assertSuiteIsolatedHome();
const clearWatchdog = installInnerWatchdog('e2e-plugins-whistle-90plus', 75_000, app);
app.on('window-all-closed', () => {});

const RAW_SECRETS = [
  '[REDACTED]-cookie-raw',
  '[REDACTED]-bearer-raw',
  '[REDACTED]-apikey-raw',
  '[REDACTED]-form-raw',
  '[REDACTED]-url-raw',
  '[REDACTED]-code-raw',
  '[REDACTED]-val-raw',
  '[REDACTED]-ws-raw',
];

function assertZeroRawSecrets(label, value, check) {
  const serialized =
    typeof value === 'string' ? value : Buffer.isBuffer(value) ? value.toString('latin1') : JSON.stringify(value);
  for (const secret of RAW_SECRETS) {
    check.equal(serialized.includes(secret), false, `${label} 严禁泄露原始秘密 ${secret}`);
  }
}

async function runProxySession(ses, port) {
  await ses.setProxy({ proxyRules: `http://127.0.0.1:${port}`, proxyBypassRules: '<-loopback>' });
}

async function testOd3LoopbackAndLan({ plugins, coreDir, target, envId, gateState, check }) {
  const wRoot = whistleDataRoot(coreDir);
  const storage = 'e2e-od3';

  // #12 OD-3 默认回环 + 重启不残留（强制断言 .startingAppData 文件存在）
  const forked = /** @type {{ created?: { storage: string, port: number } }} */ (
    (await plugins.rpc('com.warren.whistle', 'fork', { storage }, { environmentId: envId, caller: 'ui' })).result
  );
  const port = Number(forked.created?.port || 0);
  check.ok(port > 0);
  check.trackPort(port);
  recordInstancePid(wRoot, storage, port, check);

  const listen1 = await waitLsofLines(port);
  check.ok(listen1.length > 0 && listen1.every((l) => l.includes(`127.0.0.1:${port}`)));

  const startRecFile = findStartingRecordFile(wRoot, storage);
  check.equal(Boolean(startRecFile && existsSync(startRecFile)), true, '.startingAppData 记录文件必须存在');
  const rec = JSON.parse(readFileSync(startRecFile, 'utf8'));
  rec.options = { ...rec.options, host: '0.0.0.0' };
  writeFileSync(startRecFile, JSON.stringify(rec), 'utf8');

  await plugins.rpc('com.warren.whistle', 'stop', { storage }, { environmentId: envId, caller: 'ui' });
  await plugins.rpc('com.warren.whistle', 'start', { storage }, { environmentId: envId, caller: 'ui' });
  recordInstancePid(wRoot, storage, port, check);

  const listen2 = await waitLsofLines(port);
  check.ok(listen2.length > 0 && listen2.every((l) => l.includes(`127.0.0.1:${port}`)));
  const doc1 = /** @type {{ loopbackOnly?: boolean }} */ (
    (await plugins.rpc('com.warren.whistle', 'doctor', { storage }, { environmentId: envId, caller: 'ui' })).result
  );
  check.equal(doc1.loopbackOnly, true);
  check.mark('#12-OD3-loopback');

  // #13 OD-3 allowLanListen: true + * disable://abort 抗绕过
  gateState.calls.length = 0;
  await plugins.setSetting('com.warren.whistle', 'allowLanListen', 'true', { adminCaller: 'trusted-ui' });
  check.ok(
    gateState.calls.some(
      (c) =>
        c.actionKind === 'config.set' &&
        (String(c.summary || '').includes('allowLanListen') ||
          (Array.isArray(c.details) && c.details.some((d) => String(d.value || '').includes('allowLanListen')))),
    ),
  );
  await plugins.rpc('com.warren.whistle', 'stop', { storage }, { environmentId: envId, caller: 'ui' });
  await plugins.rpc('com.warren.whistle', 'start', { storage }, { environmentId: envId, caller: 'ui' });
  const lanPid = recordInstancePid(wRoot, storage, port, check);
  check.ok(psCommandOf(lanPid).trim().length > 0, 'LAN 实例进程命令行必须非空');
  check.equal(/\s-w\s/.test(psCommandOf(lanPid)), false, 'ps argv 严禁泄露 -w 密码');

  // 注入 * disable://abort 尝试绕过物理 Socket SSRF 拦截
  await plugins.rpc(
    'com.warren.whistle',
    'ruleSet',
    { storage, name: 'bypass-attempt', data: '* disable://abort\n', selected: true },
    { environmentId: envId, caller: 'ui' },
  );

  const docLan = /** @type {{ loopbackOnly?: boolean, lanProtected?: boolean }} */ (
    (await plugins.rpc('com.warren.whistle', 'doctor', { storage }, { environmentId: envId, caller: 'ui' })).result
  );
  check.equal(docLan.loopbackOnly, false);
  check.equal(docLan.lanProtected, true);
  check.ok(
    Boolean(
      (await plugins.rpc('com.warren.whistle', 'rules', { storage }, { environmentId: envId, caller: 'ui' })).result,
    ),
  );
  check.ok(
    Boolean(
      (
        await plugins.rpc(
          'com.warren.whistle',
          'traffic',
          { storage, count: 5 },
          { environmentId: envId, caller: 'ui' },
        )
      ).result,
    ),
  );

  const lanIp = findNonLoopbackIpv4();
  check.ok(Boolean(lanIp), '应存在非回环 IPv4 网卡用于验证 LAN SSRF/鉴权硬门');
  const unauth = await rawHttpRequest({ host: lanIp, port, path: '/cgi-bin/status' });
  check.equal(unauth.status, 401);
  const ssrfLoop = await rawHttpRequest({
    host: lanIp,
    port,
    path: `${target.url}/secret`,
    headers: { host: `127.0.0.1:${target.port}`, 'x-forwarded-for': '127.0.0.2' },
  });
  const ssrfImds = await rawHttpRequest({
    host: lanIp,
    port,
    path: 'http://169.254.169.254/latest/meta-data/',
    headers: { host: '169.254.169.254', 'x-forwarded-for': '127.0.0.2' },
  });
  check.equal(ssrfLoop.status, 403, `* disable://abort 下穿透回环必须返回 HTTP 403: ${ssrfLoop.status}`);
  check.equal(ssrfImds.status, 403, `* disable://abort 下穿透 IMDS 必须返回 HTTP 403: ${ssrfImds.status}`);

  gateState.calls.length = 0;
  await plugins.setSetting('com.warren.whistle', 'allowLanListen', 'false', { adminCaller: 'trusted-ui' });
  check.equal(gateState.calls.length, 0);
  const reclaimDeadline = Date.now() + 8_000;
  let reclaimed = false;
  while (Date.now() < reclaimDeadline) {
    recordInstancePid(wRoot, storage, port, check);
    const lines = lsofListenLines(port);
    const docCheck = /** @type {{ result?: { loopbackOnly?: boolean } }} */ (
      await plugins.rpc('com.warren.whistle', 'doctor', { storage }, { environmentId: envId, caller: 'ui' })
    );
    if (
      lines.length > 0 &&
      lines.every((l) => l.includes(`127.0.0.1:${port}`)) &&
      docCheck?.result?.loopbackOnly === true
    ) {
      reclaimed = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  recordInstancePid(wRoot, storage, port, check);
  check.equal(reclaimed, true);
  check.mark('#13-OD3-allowLanListen');
  return { storage, port };
}

async function triggerWsSecretTraffic(whistlePort, targetPort, check) {
  // 直接走代理发起 HTTP Upgrade 请求（同样被 Whistle frames 捕获并推含秘密 WS 鉴权帧）
  const wsUrl = `ws://127.0.0.1:${targetPort}/ws-auth`;
  const received = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), 3_000);
    timer.unref();
    const key = randomBytes(16).toString('base64');
    const req = http.request({
      host: '127.0.0.1',
      port: Number(whistlePort),
      path: wsUrl,
      method: 'GET',
      headers: {
        host: `127.0.0.1:${targetPort}`,
        connection: 'Upgrade',
        upgrade: 'websocket',
        'sec-websocket-version': '13',
        'sec-websocket-key': key,
      },
    });
    req.once('upgrade', (_res, socket) => {
      socket.once('data', () => {
        clearTimeout(timer);
        socket.destroy();
        resolve(true);
      });
      setTimeout(() => {
        clearTimeout(timer);
        socket.destroy();
        resolve(true);
      }, 400).unref();
    });
    req.once('error', () => {
      clearTimeout(timer);
      resolve(false);
    });
    req.end();
  });
  check.equal(received, true, '经 Whistle 代理的 WebSocket Upgrade 应完成握手');
}

async function testExportAndRedaction({ plugins, storage, port, target, envId, check }) {
  const warrenHome = process.env.WARREN_HOME || '';
  const artifactsDir = path.join(warrenHome, 'artifacts', 'whistle');
  const tmpSubDir = mkdtempSync(path.join(os.tmpdir(), 'w-exp-sub-'));
  const outsideTarget = path.join(warrenHome, 'core');
  const symlinkEscape = path.join(tmpSubDir, 'escape-link');
  mkdirSync(artifactsDir, { recursive: true });
  symlinkSync(outsideTarget, symlinkEscape);

  try {
    // #14 OD-5 双轨导出目录隔离 + UI 不可折叠红警契约
    verifyExportHarDialogContract(check);
    const uiBlockArtifacts = await unwrapErr(
      plugins.rpc(
        'com.warren.whistle',
        'export',
        { storage, type: 'har', directory: artifactsDir },
        { environmentId: envId, caller: 'ui' },
      ),
    );
    const uiBlockRepo = await unwrapErr(
      plugins.rpc(
        'com.warren.whistle',
        'export',
        { storage, type: 'har', directory: REPO_ROOT },
        { environmentId: envId, caller: 'ui' },
      ),
    );
    const agentBlockRoot = await unwrapErr(
      plugins.run('com.warren.whistle', 'export', {
        environmentId: envId,
        caller: 'agent',
        input: { storage, type: 'har', directory: os.tmpdir() },
      }),
    );
    const agentBlockLink = await unwrapErr(
      plugins.run('com.warren.whistle', 'export', {
        environmentId: envId,
        caller: 'agent',
        input: { storage, type: 'har', directory: symlinkEscape },
      }),
    );
    check.ok(uiBlockArtifacts && /PATH_DENIED/i.test(`${uiBlockArtifacts.code} ${uiBlockArtifacts.message}`));
    check.ok(uiBlockRepo && /PATH_DENIED/i.test(`${uiBlockRepo.code} ${uiBlockRepo.message}`));
    check.ok(agentBlockRoot && /PATH_DENIED/i.test(`${agentBlockRoot.code} ${agentBlockRoot.message}`));
    check.ok(agentBlockLink && /PATH_DENIED/i.test(`${agentBlockLink.code} ${agentBlockLink.message}`));
    check.mark('#14-OD5-export-isolation');

    // #15 全通道脱敏负向验收（含 har/saz/sessions、captureLink 去吞错、WS 帧、compose、agent 子方法、error 回显）
    const proxySes = session.fromPartition('persist:e2e-w90-redact');
    await runProxySession(proxySes, port);
    const secretUrl = `${target.url}/auth-probe?access_token=[REDACTED]-url-raw&code=[REDACTED]-code-raw`;
    const resp = await proxySes.fetch(secretUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        cookie: 'sid=[REDACTED]-cookie-raw',
        authorization: 'Bearer [REDACTED]-bearer-raw',
        'x-api-key': '[REDACTED]-apikey-raw',
      },
      body: 'user=tester&password=[REDACTED]-form-raw',
    });
    check.equal(resp.status, 200);
    await triggerWsSecretTraffic(port, target.port, check);

    await plugins.rpc(
      'com.warren.whistle',
      'valueSet',
      { storage, name: 'secret-val.json', value: '{"token":"[REDACTED]-val-raw"}' },
      { environmentId: envId, caller: 'ui' },
    );
    await plugins.rpc(
      'com.warren.whistle',
      'ruleSet',
      { storage, name: 'warren-custom', data: '# token=[REDACTED]-val-raw\nexample.invalid statusCode://200' },
      { environmentId: envId, caller: 'ui' },
    );
    await new Promise((r) => setTimeout(r, 250));

    const trafficRes = await plugins.run('com.warren.whistle', 'traffic', {
      environmentId: envId,
      caller: 'agent',
      input: { storage, count: 20 },
    });
    const trafficItems =
      /** @type {{ entries?: Array<{ id?: string, entryId?: string, reqId?: string, url?: string }> }} */ (
        trafficRes.result
      ).entries || [];
    const hit = trafficItems.find((it) => String(it.url || '').includes('/auth-probe'));
    const wsHit = trafficItems.find((it) => String(it.url || '').includes('/ws-auth'));
    const reqId = String(hit?.reqId || hit?.entryId || hit?.id || '');
    const wsReqId = String(wsHit?.reqId || wsHit?.entryId || wsHit?.id || '');
    check.ok(reqId.length > 0 && wsReqId.length > 0, '抓包列表应捕获 HTTP /auth-probe 与 WS /ws-auth');

    const wsFrames = (
      await plugins
        .run('com.warren.whistle', 'frames', {
          environmentId: envId,
          caller: 'agent',
          input: { storage, reqId: wsReqId },
        })
        .catch((e) => {
          console.error('[e2e-w90] wsFrames threw:', e, 'wsReqId=', wsReqId);
          throw e;
        })
    ).result;
    if (!Array.isArray(/** @type {{ frames?: unknown[] }} */ (wsFrames)?.frames)) {
      console.error('[e2e-w90] wsFrames shape:', wsFrames);
    }
    check.ok(
      Array.isArray(/** @type {{ frames?: unknown[] }} */ (wsFrames)?.frames) &&
        /** @type {{ frames: unknown[] }} */ (wsFrames).frames.length > 0,
      'frames 必须捕获真实 WS 帧',
    );

    // captureLink 合法参数（无吞错）
    const linkRes = await plugins
      .run('com.warren.whistle', 'captureLink', {
        environmentId: envId,
        caller: 'agent',
        input: { storage, url: '/auth-probe' },
      })
      .catch((e) => {
        console.error('[e2e-w90] captureLink threw:', e);
        throw e;
      });
    check.ok(Boolean(/** @type {{ url?: string }} */ (linkRes.result)?.url), 'captureLink 必须返回有效 url');

    // export har / sessions / saz 使用正确字段 file
    const runExport = async (type, filename) => {
      try {
        return /** @type {{ file?: string, bytes?: number }} */ (
          (
            await plugins.run('com.warren.whistle', 'export', {
              environmentId: envId,
              caller: 'agent',
              input: { storage, type, directory: tmpSubDir, filename },
            })
          ).result
        );
      } catch (err) {
        console.error(`[e2e-w90] export:${type} threw:`, err);
        throw err;
      }
    };
    const harOut = await runExport('har', 'agent-redacted.har');
    const sesOut = await runExport('sessions', 'agent-redacted.json');
    const sazOut = await runExport('saz', 'agent-redacted.saz');
    check.ok(Boolean(harOut?.file && existsSync(harOut.file) && (harOut.bytes ?? 0) > 0), 'export:har 必须落盘 file');
    check.ok(
      Boolean(sesOut?.file && existsSync(sesOut.file) && (sesOut.bytes ?? 0) > 0),
      'export:sessions 必须落盘 file',
    );
    check.ok(Boolean(sazOut?.file && existsSync(sazOut.file) && (sazOut.bytes ?? 0) > 0), 'export:saz 必须落盘 file');

    const runAgentStep = async (label, fn) => {
      try {
        return await fn();
      } catch (err) {
        console.error(`[e2e-w90] step ${label} threw:`, err);
        throw err;
      }
    };
    const agentChecks = [
      ['traffic', trafficRes.result],
      [
        'trafficSummary',
        await runAgentStep('trafficSummary', () =>
          plugins.run('com.warren.whistle', 'trafficSummary', {
            environmentId: envId,
            caller: 'agent',
            input: { storage },
          }),
        ).then((r) => r.result),
      ],
      [
        'trafficDetail',
        await runAgentStep('trafficDetail', () =>
          plugins.run('com.warren.whistle', 'trafficDetail', {
            environmentId: envId,
            caller: 'agent',
            input: { storage, reqId },
          }),
        ).then((r) => r.result),
      ],
      ['frames:ws', wsFrames],
      ['captureLink', linkRes.result],
      [
        'toCurl',
        await runAgentStep('toCurl', () =>
          plugins.run('com.warren.whistle', 'toCurl', {
            environmentId: envId,
            caller: 'agent',
            input: { storage, reqId },
          }),
        ).then((r) => r.result),
      ],
      [
        'valueList',
        await runAgentStep('valueList', () =>
          plugins.run('com.warren.whistle', 'valueList', { environmentId: envId, caller: 'agent', input: { storage } }),
        ).then((r) => r.result),
      ],
      [
        'valueGet',
        await runAgentStep('valueGet', () =>
          plugins.run('com.warren.whistle', 'valueGet', {
            environmentId: envId,
            caller: 'agent',
            input: { storage, name: 'secret-val.json' },
          }),
        ).then((r) => r.result),
      ],
      [
        'ruleGet',
        await runAgentStep('ruleGet', () =>
          plugins.run('com.warren.whistle', 'ruleGet', {
            environmentId: envId,
            caller: 'agent',
            input: { storage, name: 'warren-custom' },
          }),
        ).then((r) => r.result),
      ],
      [
        'rules',
        await runAgentStep('rules', () =>
          plugins.run('com.warren.whistle', 'rules', { environmentId: envId, caller: 'agent', input: { storage } }),
        ).then((r) => r.result),
      ],
      [
        'replay',
        await runAgentStep('replay', () =>
          plugins.run('com.warren.whistle', 'replay', {
            environmentId: envId,
            caller: 'agent',
            input: { storage, reqId },
          }),
        ).then((r) => r.result),
      ],
      [
        'compose:agentErr',
        await (async () => {
          const composeErr = await unwrapErr(
            plugins.run('com.warren.whistle', 'compose', {
              environmentId: envId,
              caller: 'agent',
              input: {
                storage,
                url: `${target.url}/auth-probe?access_token=[REDACTED]-url-raw`,
                method: 'POST',
                headers: { authorization: 'Bearer [REDACTED]-bearer-raw' },
                body: 'password=[REDACTED]-form-raw',
              },
            }),
          );
          check.ok(
            composeErr && /WHISTLE_SSRF_DENIED/i.test(`${composeErr.code} ${composeErr.message}`),
            'Agent compose 指向未绑定回环地址必须被 WHISTLE_SSRF_DENIED 拦截',
          );
          return `${composeErr?.code || ''} ${composeErr?.message || ''}`;
        })(),
      ],
      [
        'compose:ui',
        (
          await plugins.rpc(
            'com.warren.whistle',
            'compose',
            {
              storage,
              url: `${target.url}/auth-probe?access_token=[REDACTED]-url-raw`,
              method: 'POST',
              headers: { authorization: 'Bearer [REDACTED]-bearer-raw' },
              body: 'password=[REDACTED]-form-raw',
            },
            { environmentId: envId, caller: 'ui' },
          )
        ).result,
      ],
      [
        'agent:getSessions',
        await runAgentStep('agent:getSessions', () =>
          plugins.run('com.warren.whistle', 'agent', {
            environmentId: envId,
            caller: 'agent',
            input: { storage, method: 'network.getSessions' },
          }),
        ).then((r) => r.result),
      ],
      [
        'agent:getSavedSessions',
        await runAgentStep('agent:getSavedSessions', async () => {
          const linkObj = /** @type {{ savedFilename?: string | null, name?: string }} */ (linkRes.result || {});
          const rawSaved = String(linkObj.savedFilename || linkObj.name || '');
          check.ok(rawSaved.length > 0, 'captureLink 必须返回已保存会话名');
          const m = /^(.*)_(\d+)_(\d+)$/.exec(rawSaved);
          const queryArg = m
            ? { filename: m[1], count: Number(m[2]), time: Number(m[3]) }
            : { filename: rawSaved, count: 1 };
          const savedPayload = /** @type {{ result?: unknown }} */ (
            (
              await plugins.run('com.warren.whistle', 'agent', {
                environmentId: envId,
                caller: 'agent',
                input: { storage, method: 'network.getSavedSessions', args: [queryArg] },
              })
            ).result
          );
          const sessions = savedPayload?.result;
          check.ok(
            Array.isArray(sessions) && sessions.length > 0,
            `network.getSavedSessions 必须返回已保存会话数组: ${JSON.stringify(savedPayload).slice(0, 200)}`,
          );
          return savedPayload;
        }),
      ],
      [
        'agent:values.get',
        await runAgentStep('agent:values.get', () =>
          plugins.run('com.warren.whistle', 'agent', {
            environmentId: envId,
            caller: 'agent',
            input: { storage, method: 'values.get', args: ['secret-val.json'] },
          }),
        ).then((r) => r.result),
      ],
      [
        'agent:rules.get',
        await runAgentStep('agent:rules.get', () =>
          plugins.run('com.warren.whistle', 'agent', {
            environmentId: envId,
            caller: 'agent',
            input: { storage, method: 'rules.get', args: ['warren-custom'] },
          }),
        ).then((r) => r.result),
      ],
      ['export:har', readFileSync(String(harOut.file), 'utf8')],
      ['export:sessions', readFileSync(String(sesOut.file), 'utf8')],
      ['export:saz', readFileSync(String(sazOut.file))],
      [
        'redactErrorText',
        redactErrorText('WHISTLE_API_ERROR token=[REDACTED]-val-raw Authorization: Bearer [REDACTED]-bearer-raw'),
      ],
    ];
    for (const snTarget of ['curl', 'fetch', 'playwright-route', 'playwright-expect']) {
      agentChecks.push([
        `toSnippet:${snTarget}`,
        (
          await plugins.run('com.warren.whistle', 'toSnippet', {
            environmentId: envId,
            caller: 'agent',
            input: { storage, reqId, target: snTarget },
          })
        ).result,
      ]);
    }
    for (const [label, payload] of agentChecks) {
      assertZeroRawSecrets(label, payload, check);
    }
    check.mark('#15-agent-full-redaction');
    return { proxySes, reqId };
  } finally {
    rmSync(tmpSubDir, { recursive: true, force: true });
  }
}

async function testIntentsSummaryAndSafety({ plugins, storage, port, target, proxySes, reqId, envId, check }) {
  // #16 ruleCompose + patchTraffic + enable://abort + clearIntents
  const homePidFile = path.join(process.env.HOME || '', '.whistle_client.pid');
  const composed = await plugins.run('com.warren.whistle', 'ruleCompose', {
    environmentId: envId,
    caller: 'agent',
    input: { pattern: `${target.url}/patch-target`, operations: [{ name: 'resMerge', value: { patched: true } }] },
  });
  check.ok(Boolean(composed.result));
  check.equal(existsSync(homePidFile), false);

  await plugins.rpc(
    'com.warren.whistle',
    'patchTraffic',
    {
      storage,
      pattern: `${target.url}/patch-target`,
      resHeaders: { 'x-warren-patch': 'applied' },
      resMerge: { patched: true },
    },
    { environmentId: envId, caller: 'ui' },
  );
  const patchedRes = await proxySes.fetch(`${target.url}/patch-target`);
  check.equal(patchedRes.headers.get('x-warren-patch'), 'applied');
  check.equal(/** @type {{ patched?: boolean }} */ (await patchedRes.json()).patched, true);

  await plugins.rpc(
    'com.warren.whistle',
    'injectFault',
    { storage, pattern: `${target.url}/abort-me`, abort: true },
    { environmentId: envId, caller: 'ui' },
  );
  check.ok(Boolean(await unwrapErr(proxySes.fetch(`${target.url}/abort-me`))));

  await plugins.rpc(
    'com.warren.whistle',
    'clearIntents',
    { storage, removeValues: true },
    { environmentId: envId, caller: 'ui' },
  );
  const rulesAfter = /** @type {{ rules?: Array<{ name: string, data: string }> }} */ (
    (await plugins.rpc('com.warren.whistle', 'rules', { storage }, { environmentId: envId, caller: 'ui' })).result
  );
  const patchRule = rulesAfter.rules?.find((r) => r.name === 'warren-patch');
  check.ok(!patchRule || !String(patchRule.data || '').trim());
  check.mark('#16-compose-patch-abort');

  // #17 100 条 50KB -> trafficSummary < 4KB + payloadLimit 钳位 + SSRF 拦截 + 原 127.0.0.1 replay 200 放行
  const batch = [];
  for (let i = 0; i < 100; i += 1) {
    batch.push(proxySes.fetch(`${target.url}/big?i=${i}`).then((r) => r.text()));
    if (batch.length >= 20) await Promise.all(batch.splice(0, batch.length));
  }
  await Promise.all(batch);

  const summaryRes = (
    await plugins.run('com.warren.whistle', 'trafficSummary', {
      environmentId: envId,
      caller: 'agent',
      input: { storage },
    })
  ).result;
  check.ok(Buffer.byteLength(JSON.stringify(summaryRes), 'utf8') < 4096);

  const clamped = /** @type {{ entries?: unknown[] }} */ (
    (
      await plugins.run('com.warren.whistle', 'traffic', {
        environmentId: envId,
        caller: 'agent',
        input: { storage, payloadLimit: 0, count: 999 },
      })
    ).result
  );
  check.ok((clamped.entries?.length ?? 0) <= 50);
  check.ok(Buffer.byteLength(JSON.stringify(clamped.entries?.[0] || {}), 'utf8') <= 64 * 1024);

  const okReplay = /** @type {{ ok?: boolean, replayed?: { status?: number } }} */ (
    (
      await plugins.run('com.warren.whistle', 'replay', {
        environmentId: envId,
        caller: 'agent',
        input: { storage, reqId },
      })
    ).result
  );
  const replayStatus = okReplay?.replayed?.status;
  check.equal(
    replayStatus,
    200,
    `原 127.0.0.1 未改主机请求 replay 必须 200 放行，实际 ${JSON.stringify(okReplay).slice(0, 200)}`,
  );

  const ssrfReplayErr = await unwrapErr(
    plugins.run('com.warren.whistle', 'replay', {
      environmentId: envId,
      caller: 'agent',
      input: { storage, reqId, url: 'http://169.254.169.254/latest/meta-data/' },
    }),
  );
  const ssrfComposeErr = await unwrapErr(
    plugins.run('com.warren.whistle', 'compose', {
      environmentId: envId,
      caller: 'agent',
      input: { storage, url: `http://127.0.0.1:${port}/cgi-bin/status` },
    }),
  );
  check.ok(ssrfReplayErr && /WHISTLE_SSRF_DENIED/i.test(`${ssrfReplayErr.code} ${ssrfReplayErr.message}`));
  check.ok(ssrfComposeErr && /WHISTLE_SSRF_DENIED/i.test(`${ssrfComposeErr.code} ${ssrfComposeErr.message}`));
  check.mark('#17-summary-clamp-ssrf');
}

async function testWatchdogRecoveryAndNoPathNode({
  plugins,
  store,
  factory,
  coreDir,
  target,
  envId,
  unpackedDir,
  check,
}) {
  // #18 真实 Whistle 实例 + 触发 pfork service.js + 删 .startingAppData + 冻结 w2 stop -> <=1200ms 零孤儿 ESRCH
  const wRoot = whistleDataRoot(coreDir);
  const wdStorage = 'e2e-wd-real';
  const wdFork = /** @type {{ created?: { storage: string, port: number } }} */ (
    (await plugins.rpc('com.warren.whistle', 'fork', { storage: wdStorage }, { environmentId: envId, caller: 'ui' }))
      .result
  );
  const wdPort = Number(wdFork.created?.port || 0);
  check.ok(wdPort > 0);
  check.trackPort(wdPort);

  const wdTmp = mkdtempSync(path.join(os.tmpdir(), 'w-wd-saz-'));
  try {
    // 触发真实 Whistle pfork/lib/main service.js 子进程
    await plugins.run('com.warren.whistle', 'export', {
      environmentId: envId,
      caller: 'agent',
      input: { storage: wdStorage, type: 'saz', directory: wdTmp },
    });
    const wdPids = findPidsMatching(wdStorage);
    for (const row of wdPids) check.trackPid(row.pid);
    check.ok(
      wdPids.some((r) => !r.isPfork),
      '应捕获真实 Whistle 主进程 PID',
    );
    check.ok(
      wdPids.some((r) => r.isPfork),
      '应捕获真实 pfork/lib/main 孙进程 PID',
    );

    const wdStartFile = findStartingRecordFile(wRoot, wdStorage);
    check.ok(Boolean(wdStartFile && existsSync(wdStartFile)), '删除前 .startingAppData 文件必须存在');
    rmSync(wdStartFile, { force: true });

    // 不传 prelockedPids，逼迫 watchdog 走真实进程表预锁 + 增量复扫
    const wdRes = await stopInstanceWithWatchdog({
      instance: { storage: wdStorage, port: wdPort },
      whistleRootDir: wRoot,
      runStop: () => new Promise(() => {}),
      probeAlive: async () => false,
      totalBudgetMs: 1200,
    });
    check.ok(wdRes.elapsedMs <= 1200, `Watchdog 耗时应 <= 1200ms，实测 ${wdRes.elapsedMs}ms`);
    for (const row of wdPids) {
      check.equal(isProcessAlive(row.pid), false, `PID ${row.pid} (isPfork=${row.isPfork}) 必须 ESRCH`);
    }
    check.equal(findPidsMatching(wdStorage).length, 0, 'Watchdog 后必须 0 个 whistle/pfork 残留');
  } finally {
    rmSync(wdTmp, { recursive: true, force: true });
  }

  const deadEnv = store.create({ id: 'env-dead-proxy', name: 'Dead Proxy Env' });
  store.updateByPlugin(deadEnv.id, 'com.warren.whistle', { proxy: 'http://127.0.0.1:49999' });
  const recovered = await recoverDeadWhistleProxies({
    safeMode: false,
    listEnvironments: () => store.list(),
    getPluginState: () => ({ installed: true, enabled: false, status: 'disabled' }),
    revertManagedConfigs: (pluginId, ids) => store.revertPluginManagedConfigs(pluginId, ids),
  });
  check.ok(recovered.includes(deadEnv.id));
  await factory.syncSessionNetwork(deadEnv.id);
  const healed = await factory.sessionOf(deadEnv.id).fetch(`${target.url}/healed`);
  check.equal(healed.status, 200);
  check.mark('#18-watchdog-cold-recovery');

  // #19 无 PATH Node 冒烟（含依赖 pfork service.js 的 export(type: 'saz') 实测！）
  const npData = mkdtempSync(path.join(os.tmpdir(), 'w-np-data-'));
  const npHome = mkdtempSync(path.join(os.tmpdir(), 'w-np-home-'));
  const npExport = path.join(npHome, 'artifacts', 'whistle');
  mkdirSync(npExport, { recursive: true });
  const smokeScript = `
    import { pathToFileURL } from 'node:url';
    import { existsSync } from 'node:fs';
    import path from 'node:path';
    const mod = await import(pathToFileURL(path.join(process.argv[1], 'host.mjs')).href);
    const kv = new Map();
    const envObj = { id: 'env-np', name: 'NoPath', proxy: '', storagePath: process.argv[2] };
    const host = {
      log: { info: async () => {}, warn: async () => {}, error: async () => {} },
      settings: { get: async () => ({}), onChange: () => {} },
      storage: {
        kv: { get: async (k) => kv.get(k) ?? null, set: async (k, v) => { kv.set(k, v); }, delete: async (k) => { kv.delete(k); } },
        sql: { migrate: async () => {}, exec: async () => {}, run: async () => ({ changes: 0, lastInsertRowid: 0 }), query: async () => [] },
        dataDir: process.argv[2],
      },
      environment: { list: async () => [envObj], get: async () => envObj, update: async (_id, p) => Object.assign(envObj, p) },
      events: { publish: async () => {} },
    };
    const plugin = mod.default;
    await plugin.activate({ host });
    try {
      const bound = await plugin.rpc.ensureBound({ environmentId: 'env-np', storage: 'np-smoke' }, { host, environmentId: 'env-np', caller: 'ui' });
      const doc = await plugin.rpc.doctor({ storage: 'np-smoke' }, { host, environmentId: 'env-np', caller: 'ui' });
      const sum = await plugin.rpc.trafficSummary({ storage: 'np-smoke' }, { host, environmentId: 'env-np', caller: 'agent' });
      const saz = await plugin.rpc.export({ storage: 'np-smoke', type: 'saz', directory: process.argv[3] }, { host, environmentId: 'env-np', caller: 'agent' });
      console.log('__NOPATH__:' + JSON.stringify({ boundPort: bound.port, doctorOk: Boolean(doc.ok), sumTotal: sum.total, sazExists: Boolean(saz.file && existsSync(saz.file)), sazBytes: saz.bytes || 0 }));
    } finally {
      await plugin.dispose({ host, reason: 'shutdown' });
    }
  `;
  try {
    const out = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', smokeScript, unpackedDir, npData, npExport], {
        env: {
          PATH: '/usr/bin:/bin',
          ELECTRON_RUN_AS_NODE: '1',
          WARREN_HOME: npHome,
          HOME: npHome,
          TMPDIR: npData,
          ...(process.env.WARREN_E2E_TRACK_FILE ? { WARREN_E2E_TRACK_FILE: process.env.WARREN_E2E_TRACK_FILE } : {}),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      check.trackPid(child.pid ?? 0);
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => child.kill('SIGKILL'), 20_000);
      timer.unref();
      child.stdout.on('data', (c) => {
        stdout += c.toString('utf8');
      });
      child.stderr.on('data', (c) => {
        stderr += c.toString('utf8');
      });
      child.once('close', (code) => {
        clearTimeout(timer);
        if (code === 0) resolve({ stdout, stderr });
        else reject(new Error(`no-PATH smoke exit=${code}: ${stderr || stdout}`));
      });
    });
    const line = out.stdout.split('\n').find((l) => l.startsWith('__NOPATH__:'));
    check.ok(Boolean(line));
    const parsed = JSON.parse(String(line).slice('__NOPATH__:'.length));
    check.ok(
      parsed.boundPort > 0 && parsed.doctorOk && parsed.sazExists && parsed.sazBytes > 0,
      `无 PATH export(saz) 异常: ${JSON.stringify(parsed)}`,
    );
    check.equal(findPidsMatching('np-smoke').length, 0, '无 PATH 冒烟 dispose 后必须 0 个 np-smoke/pfork 孤儿');
  } finally {
    rmSync(npData, { recursive: true, force: true });
    rmSync(npHome, { recursive: true, force: true });
    rmSync(npExport, { recursive: true, force: true });
  }
  check.mark('#19-no-path-node-smoke');
}

async function run() {
  const startedAt = Date.now();
  const check = createCheck();
  const baseTmp = mkdtempSync(path.join(os.tmpdir(), 'warren-e2e-w90-'));
  const coreDir = process.env.WARREN_HOME ? path.join(process.env.WARREN_HOME, 'core') : path.join(baseTmp, 'core');
  const unpackedDir = path.join(baseTmp, 'unpacked-whistle');
  mkdirSync(coreDir, { recursive: true });

  let target;
  /** @type {PluginHost | undefined} */
  let plugins;
  /** @type {Store | undefined} */
  let store;
  let exitCode = 0;

  try {
    target = await startTargetServer(check);
    store = new Store(coreDir);
    await store.load();
    store.setAppSettings({ pluginPolicy: 'auto' });
    const env = store.create({ id: 'env-w90', name: 'Whistle 90+ Env' });
    const factory = new EnvSessionFactory({ store, onChange: () => {} });

    const gateState = { calls: /** @type {import('../../src/shared/types.ts').PluginApprovalOverlayRequest[]} */ ([]) };
    const approvalGate = new PluginApprovalGate({
      isHeadless: () => false,
      isWindowVisible: () => true,
      openApprovalOverlay: async (req) => {
        gateState.calls.push(req);
        return true;
      },
    });

    plugins = new PluginHost({
      root: path.join(coreDir, 'plugins'),
      manager: makeManagerStub(store, factory),
      store,
      db: store.database,
      appVersion: '0.4.0',
      approvalGate,
      reconnectBaseMs: 0,
    });
    await plugins.loadState();
    unpackWhistlePlugin(unpackedDir);
    await plugins.install(`path:${unpackedDir}`, { adminCaller: 'trusted-ui' });
    await plugins.enable('com.warren.whistle', { adminCaller: 'trusted-ui' });

    const { storage, port } = await testOd3LoopbackAndLan({
      plugins,
      coreDir,
      target,
      envId: env.id,
      gateState,
      check,
    });
    const { proxySes, reqId } = await testExportAndRedaction({ plugins, storage, port, target, envId: env.id, check });
    await testIntentsSummaryAndSafety({ plugins, storage, port, target, proxySes, reqId, envId: env.id, check });
    await testWatchdogRecoveryAndNoPathNode({
      plugins,
      store,
      factory,
      coreDir,
      target,
      envId: env.id,
      unpackedDir,
      check,
    });

    emitE2eReport({
      ok: true,
      suite: 'e2e-plugins-whistle-90plus',
      assertions: check.state.assertions,
      scenarios: check.state.passedScenarios,
      elapsedMs: Date.now() - startedAt,
      ports: [...check.state.ports],
      spawnedPids: [...check.state.spawnedPids],
    });
  } catch (err) {
    exitCode = 1;
    console.error('[e2e-w90] FAILED:', err);
    emitE2eReport({
      ok: false,
      suite: 'e2e-plugins-whistle-90plus',
      assertions: check.state.assertions,
      scenarios: check.state.passedScenarios,
      elapsedMs: Date.now() - startedAt,
      ports: [...check.state.ports],
      spawnedPids: [...check.state.spawnedPids],
      error: err instanceof Error ? err.message : String(err),
    });
  } finally {
    await target?.close();
    await Promise.race([
      plugins?.dispose().catch((e) => console.warn('[e2e-w90] plugins dispose:', e)),
      new Promise((r) => setTimeout(r, 3_000).unref()),
    ]);
    closeDatabases();
    rmSync(baseTmp, { recursive: true, force: true });
    clearWatchdog();
    app.exit(exitCode);
  }
}

app
  .whenReady()
  .then(run)
  .catch((err) => {
    console.error('[e2e-w90] UNCAUGHT:', err);
    clearWatchdog();
    app.exit(1);
  });
