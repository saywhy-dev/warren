/**
 * 双官方插件 90+ 专项真机 Electron 套件 A：`com.warren.accounts`（蓝图 §7 #1 ~ #11 · R1 补硬版）。
 * 预算：75s（首行校验隔离 WARREN_HOME 并注册内层硬看门狗）。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { app, BrowserWindow, session } from 'electron';
import { BrowserController } from '../../src/main/browser/controller.ts';
import { closeDatabases } from '../../src/main/db.ts';
import { PluginApprovalGate } from '../../src/main/plugins/approval-gate.ts';
import { PluginHost } from '../../src/main/plugins/host.ts';
import { Store } from '../../src/main/store.ts';
import { WindowLayerManager } from '../../src/main/ui/layer-manager.ts';
import { OverlayHost } from '../../src/main/ui/overlay-host.ts';
import { assertSuiteIsolatedHome, emitE2eReport, installInnerWatchdog, REPO_ROOT, waitFor } from './e2e-harness.mjs';
import {
  countInsertTextCalls,
  createCheck,
  createFixtureServer,
  ensureIframeReady,
  makeEnvManagerStub,
  readFixtureHtml,
  toBase32,
  unpackAccountsPlugin,
  unwrapPluginError,
  verifyTotpRolloverBoundary,
  waitPageReady,
} from './e2e-plugins-account-helpers.mjs';

assertSuiteIsolatedHome();
const clearWatchdog = installInnerWatchdog('e2e-plugins-account-90plus', 75_000, app);
app.on('window-all-closed', () => {});
app.commandLine.appendSwitch('site-per-process');

const TEST_PW = '[REDACTED]-secret-1';
const TEST_UNICODE_PW = '  [REDACTED]-密🔑  ';
const TEST_TOTP_SECRET = toBase32(Buffer.from('[REDACTED]-seed!', 'utf8'));

async function checkOd2Entries({ plugins, envState, win, overlayHost, srvA, gateState, check, unrestrictedId }) {
  // 旧 approvalNonce 在真实 OverlayHost 上二次重放必须拒绝
  const nonce = 'e2e-acct-replay-nonce-1';
  const replayPromise = overlayHost.open({
    kind: 'pluginApproval',
    approvalNonce: nonce,
    actionKind: 'account.unrestrictedFill',
    pluginId: 'com.warren.accounts',
    pluginName: '账号管理',
    title: '审批重放测试',
    summary: `origin=${srvA.origin}`,
    riskWarnings: ['unrestricted'],
    details: [{ label: '目标站点 Origin', value: srvA.origin }],
  });
  await waitFor(
    () => overlayHost.currentState()?.kind,
    (k) => k === 'pluginApproval',
    2_000,
  );
  check.equal(overlayHost.resolveApproval(nonce, true), true, '首次使用有效 approvalNonce 应成功');
  check.equal(await replayPromise, true, '审批承诺应 resolve(true)');
  check.equal(overlayHost.resolveApproval(nonce, true), false, '旧 approvalNonce 二次重放必须返回 false');

  await waitPageReady(win, `${srvA.origin}/simple-login`);
  gateState.calls.length = 0;

  const entries = [
    () =>
      plugins.run('com.warren.accounts', 'fill', {
        environmentId: envState.id,
        caller: 'agent',
        input: { id: unrestrictedId, environmentId: envState.id, space: 'agent' },
      }),
    () =>
      plugins.rpc(
        'com.warren.accounts',
        'fill',
        { id: unrestrictedId, environmentId: envState.id, space: 'agent' },
        { environmentId: envState.id, caller: 'ui' },
      ),
    () =>
      plugins.rpc(
        'com.warren.accounts',
        'fill',
        { id: unrestrictedId, environmentId: envState.id, space: 'agent', fields: { password: '#pw' } },
        { environmentId: envState.id, caller: 'ui' },
      ),
    () =>
      plugins.rpc(
        'com.warren.accounts',
        'fill',
        { id: unrestrictedId, environmentId: envState.id, space: 'person' },
        { environmentId: envState.id, caller: 'ui' },
      ),
    () =>
      plugins.rpc(
        'com.warren.accounts',
        'autoFill',
        { id: unrestrictedId, environmentId: envState.id, space: 'agent' },
        { environmentId: envState.id, caller: 'ui' },
      ),
  ];

  for (const [idx, invoke] of entries.entries()) {
    const before = gateState.calls.length;
    const res = await invoke();
    check.ok(Boolean(res), `OD-2 入口 #${idx + 1} 应返回结果`);
    const added = gateState.calls.slice(before);
    check.equal(added.length, 1, `OD-2 入口 #${idx + 1} 同批仅弹 1 次审批`);
    check.equal(added[0].actionKind, 'account.unrestrictedFill');
    check.equal(added[0].unrestrictedFillMeta?.origin, srvA.origin);
  }

  // autoLogin 单步精确校验 1 次审批与完整 origin
  const beforeAuto = gateState.calls.length;
  await plugins.rpc(
    'com.warren.accounts',
    'autoLogin',
    { id: unrestrictedId, environmentId: envState.id, space: 'agent', maxSteps: 1 },
    { environmentId: envState.id, caller: 'ui' },
  );
  const autoCalls = gateState.calls.slice(beforeAuto);
  check.equal(autoCalls.length, 1, 'autoLogin 单步 unrestricted 必须精确触发 1 次审批');
  check.equal(autoCalls[0].actionKind, 'account.unrestrictedFill');
  check.equal(autoCalls[0].unrestrictedFillMeta?.origin, srvA.origin);

  // 并发双发不合并
  const noncesBefore = gateState.calls.length;
  await Promise.all([
    plugins.rpc(
      'com.warren.accounts',
      'fill',
      { id: unrestrictedId, environmentId: envState.id, space: 'agent', fields: { password: '#pw' } },
      { environmentId: envState.id, caller: 'ui' },
    ),
    plugins.rpc(
      'com.warren.accounts',
      'fill',
      { id: unrestrictedId, environmentId: envState.id, space: 'agent', fields: { password: '#pw' } },
      { environmentId: envState.id, caller: 'ui' },
    ),
  ]);
  const pair = gateState.calls.slice(noncesBefore);
  check.equal(pair.length, 2, '并发双发严禁合并');
  check.notEqual(pair[0].approvalNonce, pair[1].approvalNonce);

  // documentVersion 漂移拦截
  const beforeVer = gateState.calls.length;
  gateState.onBeforeApprove = () => {
    envState.spaces[1].tabs[0].documentVersion += 1;
  };
  const verErr = await unwrapPluginError(
    plugins.rpc(
      'com.warren.accounts',
      'fill',
      { id: unrestrictedId, environmentId: envState.id, space: 'agent', fields: { password: '#pw' } },
      { environmentId: envState.id, caller: 'ui' },
    ),
  );
  gateState.onBeforeApprove = null;
  check.ok(verErr && /TARGET_CHANGED/i.test(String(verErr.message)), `documentVersion 变化应拦截: ${verErr}`);
  check.equal(gateState.calls.length, beforeVer + 1);

  // 后台无窗 / 隐藏态 fail-closed
  gateState.headless = true;
  const headlessErr = await unwrapPluginError(
    plugins.rpc(
      'com.warren.accounts',
      'fill',
      { id: unrestrictedId, environmentId: envState.id, space: 'agent' },
      { environmentId: envState.id, caller: 'ui' },
    ),
  );
  gateState.headless = false;
  check.equal(headlessErr?.code, 'PLUGIN_APPROVAL_REQUIRED_HEADLESS');

  gateState.visible = false;
  const hiddenErr = await unwrapPluginError(
    plugins.rpc(
      'com.warren.accounts',
      'fill',
      { id: unrestrictedId, environmentId: envState.id, space: 'agent' },
      { environmentId: envState.id, caller: 'ui' },
    ),
  );
  gateState.visible = true;
  check.equal(hiddenErr?.code, 'PLUGIN_APPROVAL_WINDOW_HIDDEN');
  check.mark('#1-OD2-5-entries');
}

async function waitDetectedPasswordTarget(plugins, envId, timeoutMs = 4_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const det =
      /** @type {{ result?: { fields?: { password?: { target?: unknown } }, password?: { target?: unknown } } }} */ (
        await plugins.rpc(
          'com.warren.accounts',
          'detectFields',
          { environmentId: envId, space: 'agent' },
          { environmentId: envId, caller: 'ui' },
        )
      );
    const pw = det?.result?.fields?.password || det?.result?.password;
    if (pw?.target) return pw.target;
    await new Promise((r) => setTimeout(r, 80));
  }
  return null;
}

async function checkOopifAndSandbox({ plugins, envState, win, srvA, srvOopif, gateState, check, unrestrictedId }) {
  const frameBOrigin = srvOopif.origin;
  const insertCounter = countInsertTextCalls(win.webContents);
  try {
    await waitPageReady(win, `${srvA.origin}/oopif`);
    const frameB = await ensureIframeReady(win, frameBOrigin);
    await frameB.executeJavaScript('const el = document.querySelector("#f-pw"); if (el) el.value = "";');
    const oopifTarget = await waitDetectedPasswordTarget(plugins, envState.id);
    check.ok(oopifTarget, 'OOPIF 跨源子帧必须成功检出 password target');
    const oopifFieldArgs = { fields: { password: oopifTarget } };

    insertCounter.reset();
    const agentOopifErr = await unwrapPluginError(
      plugins.run('com.warren.accounts', 'fill', {
        environmentId: envState.id,
        caller: 'agent',
        input: {
          id: unrestrictedId,
          environmentId: envState.id,
          space: 'agent',
          allowCrossOriginFrame: true,
          ...oopifFieldArgs,
        },
      }),
    );
    check.ok(agentOopifErr && /PATH_DENIED/i.test(`${agentOopifErr.code} ${agentOopifErr.message}`));
    check.equal(insertCounter.get(), 0, 'Agent 跨源拒填严禁发出 Input.insertText');
    check.equal(await frameB.executeJavaScript('document.querySelector("#f-pw")?.value || ""'), '');

    gateState.calls.length = 0;
    insertCounter.reset();
    gateState.onBeforeApprove = async () => {
      await frameB.executeJavaScript(`location.replace(${JSON.stringify(`${frameBOrigin}/frame-alt`)})`);
      await new Promise((r) => setTimeout(r, 150));
    };
    const navToctouErr = await unwrapPluginError(
      plugins.rpc(
        'com.warren.accounts',
        'fill',
        {
          id: unrestrictedId,
          environmentId: envState.id,
          space: 'agent',
          allowCrossOriginFrame: true,
          ...oopifFieldArgs,
        },
        { environmentId: envState.id, caller: 'ui' },
      ),
    );
    gateState.onBeforeApprove = null;
    const oopifReq = gateState.calls.find((c) => c.unrestrictedFillMeta?.frameOrigin === frameBOrigin);
    check.ok(Boolean(oopifReq), 'UI 跨源子帧审批 metadata 必须包含 frameOrigin');
    check.equal(oopifReq?.unrestrictedFillMeta?.origin, srvA.origin);
    check.ok(
      navToctouErr &&
        /PATH_DENIED|FILL_UNCONFIRMED|TARGET_CHANGED/i.test(`${navToctouErr.code} ${navToctouErr.message}`),
    );
    check.equal(insertCounter.get(), 0, 'TOCTOU 中止路径严禁发出 Input.insertText');

    // #3 sandbox iframe 全变体硬拒
    await waitPageReady(win, `${srvA.origin}/sandbox-page`);
    const sbFrame = await ensureIframeReady(win, frameBOrigin);
    const sbTarget = await waitDetectedPasswordTarget(plugins, envState.id, 3_000);
    const sbFieldArgs = sbTarget ? { fields: { password: sbTarget } } : { fields: { password: '#sb-pw' } };
    insertCounter.reset();
    const sbAgentErr = await unwrapPluginError(
      plugins.run('com.warren.accounts', 'fill', {
        environmentId: envState.id,
        caller: 'agent',
        input: { id: unrestrictedId, environmentId: envState.id, space: 'agent', ...sbFieldArgs },
      }),
    );
    check.ok(sbAgentErr && /SANDBOX_FRAME_DENIED/i.test(`${sbAgentErr.code} ${sbAgentErr.message}`));
    const sbUiErr = await unwrapPluginError(
      plugins.rpc(
        'com.warren.accounts',
        'fill',
        {
          id: unrestrictedId,
          environmentId: envState.id,
          space: 'agent',
          allowCrossOriginFrame: true,
          ...sbFieldArgs,
        },
        { environmentId: envState.id, caller: 'ui' },
      ),
    );
    check.ok(sbUiErr && /SANDBOX_FRAME_DENIED/i.test(`${sbUiErr.code} ${sbUiErr.message}`));
    check.equal(insertCounter.get(), 0, 'sandbox 拒填严禁发出 Input.insertText');
    check.equal(await sbFrame.executeJavaScript('document.querySelector("#sb-pw")?.value || ""'), '');
    check.mark('#2-OOPIF-TOCTOU');
    check.mark('#3-sandbox-hard-deny');
  } finally {
    insertCounter.restore();
  }
}

async function checkPslAndPorts({ plugins, envState, win, srvA, srvB, check }) {
  const { originOf } = await import('../../plugins/account-manager/ui/origin-clipboard.js');
  const aliceRes = await plugins.rpc(
    'com.warren.accounts',
    'create',
    { name: 'Alice GH Pages', url: 'https://alice.github.io/login', username: 'alice', password: TEST_PW },
    { environmentId: envState.id, caller: 'ui' },
  );
  const aliceId = /** @type {{ id: string }} */ (aliceRes.result).id;
  const bobMatch = await plugins.rpc(
    'com.warren.accounts',
    'match',
    { url: 'https://bob.github.io/login' },
    { environmentId: envState.id, caller: 'ui' },
  );
  const bobList = /** @type {{ matches: Array<{ account: { id: string } }> }} */ (bobMatch.result).matches;
  check.equal(
    bobList.some((m) => m.account.id === aliceId),
    false,
  );

  for (const badHost of ['*.github.io', 'https://vercel.app', '*.cloudfront.net']) {
    const err = await unwrapPluginError(
      plugins.rpc(
        'com.warren.accounts',
        'create',
        {
          name: `Bad ${badHost}`,
          url: badHost.startsWith('http') ? badHost : undefined,
          allowedHosts: badHost.startsWith('http') ? undefined : [badHost],
          username: 'u',
          password: TEST_PW,
        },
        { environmentId: envState.id, caller: 'ui' },
      ),
    );
    check.ok(err && /ACCOUNT_INVALID_DOMAIN/i.test(`${err.code} ${err.message}`));
  }

  const serverJs = readFileSync(path.join(REPO_ROOT, 'plugins', 'account-manager', 'server.js'), 'utf8');
  const t0 = performance.now();
  const modObj = { exports: {} };
  const ctx = vm.createContext({
    module: modObj,
    exports: modObj.exports,
    console,
    TextEncoder,
    TextDecoder,
    URL,
    URLSearchParams,
    Buffer,
    crypto: globalThis.crypto,
    setTimeout,
    clearTimeout,
  });
  new vm.Script(serverJs, { filename: 'account-manager/server.js' }).runInContext(ctx);
  const vmMs = performance.now() - t0;
  check.ok(vmMs < 50, `server.js VM 冷启动耗时必须 < 50ms，实测 ${vmMs.toFixed(2)}ms`);
  check.mark('#4-PSL-VM-coldstart');

  // #5 协议降级实际 fill 拒填 + originOf 显式标出 http:// + 端口隔离
  const httpsLocalRes = await plugins.rpc(
    'com.warren.accounts',
    'create',
    { name: 'HTTPS Local', url: `https://127.0.0.1:${srvA.port}/login`, username: 'd', password: TEST_PW },
    { environmentId: envState.id, caller: 'ui' },
  );
  const httpsLocalId = /** @type {{ id: string }} */ (httpsLocalRes.result).id;
  const downgradeMatch = await plugins.rpc(
    'com.warren.accounts',
    'match',
    { url: `${srvA.origin}/simple-login` },
    { environmentId: envState.id, caller: 'ui' },
  );
  const dgHit = /** @type {{ matches: Array<{ account: { id: string }, protocolDowngrade?: boolean }> }} */ (
    downgradeMatch.result
  ).matches.find((m) => m.account.id === httpsLocalId);
  check.ok(!dgHit || dgHit.protocolDowngrade === true, 'HTTPS 账号遇 HTTP 必须标记降级或拒匹配');
  check.equal(originOf(`${srvA.origin}/simple-login`).startsWith('http://'), true, 'UI originOf 必须显式保留 http://');

  await waitPageReady(win, `${srvA.origin}/simple-login`);
  const dgAgentErr = await unwrapPluginError(
    plugins.run('com.warren.accounts', 'fill', {
      environmentId: envState.id,
      caller: 'agent',
      input: { id: httpsLocalId, environmentId: envState.id, space: 'agent' },
    }),
  );
  const dgUiErr = await unwrapPluginError(
    plugins.rpc(
      'com.warren.accounts',
      'fill',
      { id: httpsLocalId, environmentId: envState.id, space: 'agent' },
      { environmentId: envState.id, caller: 'ui' },
    ),
  );
  check.ok(
    dgAgentErr && /PATH_DENIED/i.test(`${dgAgentErr.code} ${dgAgentErr.message}`),
    'Agent 协议降级 fill 必须拒填',
  );
  check.ok(dgUiErr && /PATH_DENIED/i.test(`${dgUiErr.code} ${dgUiErr.message}`), 'UI 未豁免协议降级 fill 必须拒填');
  check.equal(await win.webContents.executeJavaScript('document.querySelector("#pw")?.value || ""'), '');

  const portARes = await plugins.rpc(
    'com.warren.accounts',
    'create',
    { name: 'Local Port A', url: `${srvA.origin}/simple-login`, username: 'la', password: TEST_PW },
    { environmentId: envState.id, caller: 'ui' },
  );
  const portAId = /** @type {{ id: string }} */ (portARes.result).id;
  const portBMatch = await plugins.rpc(
    'com.warren.accounts',
    'match',
    { url: `${srvB.origin}/simple-login` },
    { environmentId: envState.id, caller: 'ui' },
  );
  const portBList = /** @type {{ matches: Array<{ account: { id: string } }> }} */ (portBMatch.result).matches;
  check.equal(
    portBList.some((m) => m.account.id === portAId),
    false,
  );

  const intraRes = await plugins.rpc(
    'com.warren.accounts',
    'create',
    { name: 'Intranet 8080', url: 'http://intranet.local:8080/login', username: 'in', password: TEST_PW },
    { environmentId: envState.id, caller: 'ui' },
  );
  const intraId = /** @type {{ id: string }} */ (intraRes.result).id;
  const intraOk = await plugins.rpc(
    'com.warren.accounts',
    'match',
    { url: 'http://intranet.local:8080/app' },
    { environmentId: envState.id, caller: 'ui' },
  );
  const intraBad = await plugins.rpc(
    'com.warren.accounts',
    'match',
    { url: 'http://intranet.local:8081/app' },
    { environmentId: envState.id, caller: 'ui' },
  );
  check.ok(
    /** @type {{ matches: Array<{ account: { id: string } }> }} */ (intraOk.result).matches.some(
      (m) => m.account.id === intraId,
    ),
  );
  check.equal(
    /** @type {{ matches: Array<{ account: { id: string } }> }} */ (intraBad.result).matches.some(
      (m) => m.account.id === intraId,
    ),
    false,
  );
  check.mark('#5-downgrade-port-isolation');
  return { vmMs: Number(vmMs.toFixed(2)) };
}

async function checkDomScenarios({ plugins, envState, win, srvA, check }) {
  const localAccRes = await plugins.rpc(
    'com.warren.accounts',
    'create',
    {
      name: 'Fixture Login',
      url: `${srvA.origin}/`,
      username: 'tester@example.test',
      password: TEST_PW,
      totpSecret: TEST_TOTP_SECRET,
    },
    { environmentId: envState.id, caller: 'ui' },
  );
  const localAccId = /** @type {{ id: string }} */ (localAccRes.result).id;

  // #6 分级蜜罐 + readonly onfocus 防自动填充框
  await waitPageReady(win, `${srvA.origin}/honeypot-readonly`);
  await plugins.rpc(
    'com.warren.accounts',
    'fill',
    { id: localAccId, environmentId: envState.id, space: 'agent' },
    { environmentId: envState.id, caller: 'ui' },
  );
  const hpState = await win.webContents.executeJavaScript(`({
    hp1: document.getElementById('hp-offscreen').value,
    hp2: document.getElementById('hp-opacity').value,
    hp3: document.getElementById('hp-clip').value,
    hp4: document.getElementById('hp-bwignore').value,
    realRo: document.getElementById('real-pw').hasAttribute('readonly'),
    realLen: document.getElementById('real-pw').value.length,
  })`);
  check.equal(hpState.hp1, '');
  check.equal(hpState.hp2, '');
  check.equal(hpState.hp3, '');
  check.equal(hpState.hp4, '');
  check.equal(hpState.realRo, false);
  check.equal(hpState.realLen, TEST_PW.length);
  check.mark('#6-honeypot-readonly');

  // #7 注册/改密页与二合一按钮
  await waitPageReady(win, `${srvA.origin}/signup-dual-btn`);
  const signupDetect = /** @type {{ formKind?: string }} */ (
    (
      await plugins.rpc(
        'com.warren.accounts',
        'detectFields',
        { environmentId: envState.id, space: 'agent' },
        { environmentId: envState.id, caller: 'ui' },
      )
    ).result
  );
  check.ok(signupDetect.formKind === 'signup' || signupDetect.formKind === 'change-password');
  const signupAutoErr = await unwrapPluginError(
    plugins.rpc(
      'com.warren.accounts',
      'autoFill',
      { id: localAccId, environmentId: envState.id, space: 'agent' },
      { environmentId: envState.id, caller: 'ui' },
    ),
  );
  check.equal(signupAutoErr?.code, 'ACCOUNT_FORM_NOT_LOGIN');

  await waitPageReady(win, `${srvA.origin}/signup-dual-btn?mode=dual`);
  await plugins.rpc(
    'com.warren.accounts',
    'fill',
    { id: localAccId, environmentId: envState.id, space: 'agent', submit: true },
    { environmentId: envState.id, caller: 'ui' },
  );
  const clicked = await win.webContents.executeJavaScript('window.__clicked');
  check.ok(Array.isArray(clicked) && clicked.includes('primary'));
  check.equal(clicked.includes('resend'), false);
  check.equal(clicked.includes('wechat'), false);
  check.mark('#7-signup-dual-btn');

  // #8 多步登录 + SPA 懒加载 + 6 格分段 OTP + 错密停机 + TOTP 临界翻页等待
  await verifyTotpRolloverBoundary(TEST_TOTP_SECRET, check);
  await waitPageReady(win, `${srvA.origin}/multistep-otp`);
  const autoRes = /** @type {{ completed?: boolean, stepsExecuted?: number }} */ (
    (
      await plugins.rpc(
        'com.warren.accounts',
        'autoLogin',
        { id: localAccId, environmentId: envState.id, space: 'agent', maxSteps: 3, waitMs: 4000 },
        { environmentId: envState.id, caller: 'ui' },
      )
    ).result
  );
  const multiState = await win.webContents.executeJavaScript('window.__multi');
  check.equal(autoRes.completed, true);
  check.equal(autoRes.stepsExecuted, 3);
  check.equal(String(multiState.otp).length, 6);

  await waitPageReady(win, `${srvA.origin}/multistep-otp?reject=1`);
  const rejectRes = /** @type {{ pausedReason?: string }} */ (
    (
      await plugins.rpc(
        'com.warren.accounts',
        'autoLogin',
        { id: localAccId, environmentId: envState.id, space: 'agent', maxSteps: 3, waitMs: 2500 },
        { environmentId: envState.id, caller: 'ui' },
      )
    ).result
  );
  check.equal(rejectRes.pausedReason, 'password-rejected');
  check.equal(await win.webContents.executeJavaScript('window.__multi.pwAttempts'), 1);
  check.mark('#8-multistep-otp');

  // #9 Captcha 正向停机
  await waitPageReady(win, `${srvA.origin}/captcha-turnstile`);
  const capDetect = /** @type {{ hasCaptcha?: boolean, captchaKind?: string }} */ (
    (
      await plugins.rpc(
        'com.warren.accounts',
        'detectFields',
        { environmentId: envState.id, space: 'agent' },
        { environmentId: envState.id, caller: 'ui' },
      )
    ).result
  );
  check.equal(capDetect.hasCaptcha, true);
  check.ok(Boolean(capDetect.captchaKind));
  const capAuto = /** @type {{ pausedReason?: string }} */ (
    (
      await plugins.rpc(
        'com.warren.accounts',
        'autoLogin',
        { id: localAccId, environmentId: envState.id, space: 'agent', maxSteps: 2 },
        { environmentId: envState.id, caller: 'ui' },
      )
    ).result
  );
  check.equal(capAuto.pausedReason, 'captcha');
  check.mark('#9-captcha-stop');

  // #10 受控表单（模拟 React _valueTracker）+ 首尾空格/Unicode 仅长度回读 + 夺焦零明文
  const uniAccRes = await plugins.rpc(
    'com.warren.accounts',
    'create',
    { name: 'Unicode Space', url: `${srvA.origin}/`, username: 'uni@example.test', password: TEST_UNICODE_PW },
    { environmentId: envState.id, caller: 'ui' },
  );
  const uniAccId = /** @type {{ id: string }} */ (uniAccRes.result).id;
  await waitPageReady(win, `${srvA.origin}/controlled-form`);
  await plugins.rpc(
    'com.warren.accounts',
    'fill',
    { id: uniAccId, environmentId: envState.id, space: 'agent' },
    { environmentId: envState.id, caller: 'ui' },
  );
  const ctrlState = await win.webContents.executeJavaScript(
    '({ events: window.__events, disabled: document.getElementById("ctrl-submit").disabled })',
  );
  check.equal(ctrlState.disabled, false, '受控表单提交按钮应解锁');
  check.equal(ctrlState.events.pwLen, TEST_UNICODE_PW.length);
  check.ok(ctrlState.events.trustedInput >= 2, '受控 _valueTracker 应收到受信任输入事件');

  await waitPageReady(win, `${srvA.origin}/controlled-form?trap=blur`);
  const blurErr = await unwrapPluginError(
    plugins.rpc(
      'com.warren.accounts',
      'fill',
      { id: uniAccId, environmentId: envState.id, space: 'agent' },
      { environmentId: envState.id, caller: 'ui' },
    ),
  );
  check.ok(blurErr && /FILL_UNCONFIRMED/i.test(`${blurErr.code} ${blurErr.message}`));
  check.equal(String(blurErr.message).includes('-密🔑'), false);
  check.mark('#10-controlled-unicode-readback');
}

async function checkClipboardGuard(check) {
  const { createCopyTextHelper } = await import('../../plugins/account-manager/ui/origin-clipboard.js');
  let clipVal = '';
  const fakeClipboard = {
    writeText: async (v) => {
      clipVal = String(v);
    },
    readText: async () => clipVal,
  };
  let copyFn =
    /** @type {((text: string, label: string, opts?: Record<string, unknown>) => Promise<boolean>) | null} */ (
      createCopyTextHelper({ notify: () => {} })
    );
  // 默认 30_000ms 配置断言（调用后立即覆盖取消）
  if (copyFn) await copyFn(TEST_PW, '密码', { sensitive: true, clipboard: fakeClipboard });
  check.equal(globalThis.__warrenAccountClipboardGuard?.clearAfterMs, 30_000, '默认敏感剪贴板清零周期必须为 30_000ms');

  if (copyFn) await copyFn(TEST_PW, '密码', { sensitive: true, clearAfterMs: 120, clipboard: fakeClipboard });
  copyFn = null;
  await new Promise((r) => setTimeout(r, 220));
  check.equal(clipVal, '');

  const copyFn2 = createCopyTextHelper({ notify: () => {} });
  await copyFn2(TEST_PW, '密码', { sensitive: true, clearAfterMs: 150, clipboard: fakeClipboard });
  clipVal = 'user-new-text';
  await new Promise((r) => setTimeout(r, 240));
  check.equal(clipVal, 'user-new-text');
  check.mark('#11-clipboard-30s-guard');
}

async function run() {
  const startedAt = Date.now();
  const check = createCheck();
  const baseTmp = mkdtempSync(path.join(os.tmpdir(), 'warren-e2e-acct90-'));
  const coreDir = process.env.WARREN_HOME ? path.join(process.env.WARREN_HOME, 'core') : path.join(baseTmp, 'core');
  const unpackedDir = path.join(baseTmp, 'unpacked-accounts');
  mkdirSync(coreDir, { recursive: true });

  let srvA;
  let srvB;
  let srvOopif;
  /** @type {BrowserWindow | undefined} */
  let win;
  /** @type {OverlayHost | undefined} */
  let overlayHost;
  /** @type {PluginHost | undefined} */
  let plugins;
  let exitCode = 0;

  try {
    srvA = await createFixtureServer({
      '/simple-login': () =>
        '<!doctype html><html><body><form onsubmit="return false"><input id="u" type="email" autocomplete="username"><input id="pw" type="password" autocomplete="current-password"><button type="submit">登录</button></form></body></html>',
      '/sandbox-page': () =>
        `<!doctype html><html><body><iframe id="sb" sandbox="allow-same-origin allow-forms allow-scripts" src="${srvOopif?.origin}/sandbox-login"></iframe></body></html>`,
      '/honeypot-readonly': () => readFixtureHtml('honeypot-readonly.html'),
      '/signup-dual-btn': () => readFixtureHtml('signup-dual-btn.html'),
      '/captcha-turnstile': () => readFixtureHtml('captcha-turnstile.html'),
      '/controlled-form': () => readFixtureHtml('controlled-form.html'),
      '/multistep-otp': () => readFixtureHtml('multistep-otp.html'),
      '/oopif': () =>
        `<!doctype html><html><body><h1>Top</h1><iframe id="f" src="${srvOopif?.origin}/frame-login"></iframe></body></html>`,
    });
    srvB = await createFixtureServer({
      '/simple-login': () =>
        '<!doctype html><html><body><form><input id="u" type="email"><input id="pw" type="password"></form></body></html>',
    });
    srvOopif = await createFixtureServer(
      {
        '/frame-login': () =>
          '<!doctype html><html><body><form><input id="f-u" type="email" autocomplete="username"><input id="f-pw" type="password" autocomplete="current-password" onfocus="this.blur()"></form></body></html>',
        '/sandbox-login': () =>
          '<!doctype html><html><body><form><input id="sb-u" type="email" autocomplete="username"><input id="sb-pw" type="password" autocomplete="current-password"></form></body></html>',
        '/frame-alt': () =>
          '<!doctype html><html><body><form><input id="f-pw" type="password" autocomplete="current-password"></form></body></html>',
      },
      '::1',
    );

    const store = new Store(coreDir);
    await store.load();
    store.setAppSettings({ pluginPolicy: 'auto' });

    win = new BrowserWindow({
      show: false,
      width: 960,
      height: 680,
      webPreferences: {
        session: session.fromPartition('persist:e2e-acct90'),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
      },
    });
    const controller = new BrowserController(win.webContents);
    const layers = new WindowLayerManager(win, 8);
    overlayHost = new OverlayHost({
      window: win,
      layers,
      preloadPath: path.join(REPO_ROOT, '.vite', 'build', 'preload.cjs'),
      loadUrl: () => ({ devUrl: 'data:text/html,<html><body>overlay</body></html>' }),
    });

    const gateState = {
      calls: /** @type {import('../../src/shared/types.ts').PluginApprovalOverlayRequest[]} */ ([]),
      headless: false,
      visible: true,
      onBeforeApprove:
        /** @type {((req: import('../../src/shared/types.ts').PluginApprovalOverlayRequest) => unknown) | null} */ (
          null
        ),
    };
    const approvalGate = new PluginApprovalGate({
      isHeadless: () => gateState.headless,
      isWindowVisible: () => gateState.visible,
      hiddenWindowTimeoutMs: 250,
      openApprovalOverlay: async (req) => {
        gateState.calls.push(req);
        if (typeof gateState.onBeforeApprove === 'function') await gateState.onBeforeApprove(req);
        return true;
      },
    });

    const envState = {
      id: 'env-acct-90',
      name: 'Account 90+ Env',
      status: 'running',
      runtime: { runId: 'run-acct-1' },
      activeSpaceId: 'agent',
      spaces: [
        {
          id: 'person',
          activeTabId: 'tab-p1',
          tabs: [{ id: 'tab-p1', shortRef: 'p1', documentVersion: 1, sleeping: false }],
        },
        {
          id: 'agent',
          activeTabId: 'tab-a1',
          tabs: [{ id: 'tab-a1', shortRef: 'a1', documentVersion: 1, sleeping: false }],
        },
      ],
    };
    win.webContents.on('did-navigate', () => {
      envState.spaces[1].tabs[0].documentVersion += 1;
    });

    plugins = new PluginHost({
      root: path.join(coreDir, 'plugins'),
      manager: makeEnvManagerStub(envState, controller),
      store,
      db: store.database,
      appVersion: '0.4.0',
      approvalGate,
      reconnectBaseMs: 0,
    });
    await plugins.loadState();
    unpackAccountsPlugin(unpackedDir);
    await plugins.install(`path:${unpackedDir}`, { adminCaller: 'trusted-ui' });
    await plugins.enable('com.warren.accounts', { adminCaller: 'trusted-ui' });

    const unrRes = await plugins.rpc(
      'com.warren.accounts',
      'create',
      { name: 'Unrestricted Test', username: 'u@example.test', password: TEST_PW, totpSecret: TEST_TOTP_SECRET },
      { environmentId: envState.id, caller: 'ui' },
    );
    const unrestrictedId = /** @type {{ id: string }} */ (unrRes.result).id;

    await checkOd2Entries({ plugins, envState, win, overlayHost, srvA, gateState, check, unrestrictedId });
    await checkOopifAndSandbox({ plugins, envState, win, srvA, srvOopif, gateState, check, unrestrictedId });
    const pslStats = await checkPslAndPorts({ plugins, envState, win, srvA, srvB, check });
    await checkDomScenarios({ plugins, envState, win, srvA, check });
    await checkClipboardGuard(check);

    emitE2eReport({
      ok: true,
      suite: 'e2e-plugins-account-90plus',
      assertions: check.state.assertions,
      scenarios: check.state.passedScenarios,
      vmColdStartMs: pslStats.vmMs,
      elapsedMs: Date.now() - startedAt,
      ports: [srvA.port, srvB.port, srvOopif.port],
      spawnedPids: [],
    });
  } catch (err) {
    exitCode = 1;
    console.error('[e2e-acct90] FAILED:', err);
    emitE2eReport({
      ok: false,
      suite: 'e2e-plugins-account-90plus',
      assertions: check.state.assertions,
      scenarios: check.state.passedScenarios,
      elapsedMs: Date.now() - startedAt,
      ports: [srvA?.port, srvB?.port, srvOopif?.port].filter(Boolean),
      spawnedPids: [],
      error: err instanceof Error ? err.message : String(err),
    });
  } finally {
    await plugins?.dispose().catch((e) => console.warn('[e2e-acct90] plugins dispose:', e));
    overlayHost?.destroy();
    if (win && !win.isDestroyed()) win.destroy();
    await srvA?.close();
    await srvB?.close();
    await srvOopif?.close();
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
    console.error('[e2e-acct90] UNCAUGHT:', err);
    clearWatchdog();
    app.exit(1);
  });
