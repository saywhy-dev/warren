/**
 * 套件 A（`com.warren.accounts` 90+ 11 项真机验收）辅助模块。
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import vm from 'node:vm';
import { registerTrackedPort, REPO_ROOT } from './e2e-harness.mjs';

export function toBase32(buf) {
  const alpha = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += alpha[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += alpha[(value << (5 - bits)) & 31];
  return out;
}

export function createFixtureServer(routes, bindHost = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
      const handler = routes[reqUrl.pathname];
      if (!handler) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('not found');
        return;
      }
      const body = typeof handler === 'function' ? handler(reqUrl) : handler;
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(body);
    });
    server.once('error', reject);
    server.listen(0, bindHost, () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('invalid server address'));
        return;
      }
      registerTrackedPort(addr.port);
      const urlHost = bindHost.includes(':') ? `[${bindHost}]` : bindHost;
      resolve({
        server,
        port: addr.port,
        origin: `http://${urlHost}:${addr.port}`,
        close: () => new Promise((r) => server.close(() => r(undefined))),
      });
    });
  });
}

export function readFixtureHtml(name) {
  return readFileSync(path.join(REPO_ROOT, 'fixtures', 'login', name), 'utf8');
}

export function unpackAccountsPlugin(destDir) {
  const tgz = path.join(REPO_ROOT, 'build', 'official-plugins', 'com.warren.accounts-0.2.0.tgz');
  mkdirSync(destDir, { recursive: true });
  execFileSync('tar', ['-xzf', tgz, '-C', destDir, '--strip-components=1']);
  return destDir;
}

export function createCheck() {
  const state = { assertions: 0, passedScenarios: /** @type {string[]} */ ([]) };
  return {
    state,
    equal(a, b, msg) {
      state.assertions += 1;
      assert.equal(a, b, msg);
    },
    notEqual(a, b, msg) {
      state.assertions += 1;
      assert.notEqual(a, b, msg);
    },
    ok(v, msg) {
      state.assertions += 1;
      assert.ok(v, msg);
    },
    mark(id) {
      state.passedScenarios.push(id);
    },
  };
}

export async function enableFocusEmulation(wc) {
  try {
    if (!wc.debugger.isAttached()) wc.debugger.attach('1.3');
    await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
  } catch (err) {
    console.warn('[e2e-acct] focus emulation skipped:', err instanceof Error ? err.message : String(err));
  }
}

export async function waitPageReady(win, url) {
  await win.loadURL(url);
  await enableFocusEmulation(win.webContents);
  await win.webContents.executeJavaScript(
    'new Promise((r) => (document.readyState === "complete" ? r(true) : window.addEventListener("load", () => r(true), { once: true })))',
  );
  await new Promise((r) => setTimeout(r, 80));
}

export async function ensureIframeReady(win, targetOrigin) {
  const deadline = Date.now() + 4_000;
  let lastUrls = [];
  while (Date.now() < deadline) {
    const frames = win.webContents.mainFrame.framesInSubtree;
    lastUrls = frames.map((f) => ({ url: f.url, origin: f.origin }));
    const hit = frames.find((f) => f !== win.webContents.mainFrame && String(f.url).startsWith(targetOrigin));
    if (hit) {
      await new Promise((r) => setTimeout(r, 180));
      return hit;
    }
    await new Promise((r) => setTimeout(r, 60));
  }
  throw new Error(`iframe ${targetOrigin} 未就绪; frames=${JSON.stringify(lastUrls)}`);
}

export function makeEnvManagerStub(envState, controller) {
  return /** @type {import('../../src/main/environments.ts').EnvironmentManager} */ (
    /** @type {unknown} */ ({
      list: () => [envState],
      get: () => envState,
      controllerFor: () => controller,
      acquire: () => ({ id: 'lease-e2e-acct90', owner: 'plugin:com.warren.accounts', space: 'agent' }),
      release: () => {},
      withInputContext: async (_id, _space, _tab, fn) => fn(),
      withScreenshotContext: async (_id, _space, fn) => fn(),
      consoleEntries: () => [],
      memoryInputs: () => ({ environments: [], shellProcesses: [] }),
      revertPluginManagedConfigs: async () => [],
    })
  );
}

export async function unwrapPluginError(promise) {
  try {
    const res = await promise;
    if (res && typeof res === 'object' && res.ok === false) {
      return res;
    }
    return null;
  } catch (err) {
    return err;
  }
}

/**
 * 统计真实 CDP `Input.insertText` 派发次数（不篡改行为，只计数）。
 * @param {import('electron').WebContents} wc
 */
export function countInsertTextCalls(wc) {
  const dbg = wc.debugger;
  const orig = dbg.sendCommand.bind(dbg);
  let count = 0;
  dbg.sendCommand = (method, params, sessionId) => {
    if (method === 'Input.insertText') count += 1;
    return orig(method, params, sessionId);
  };
  return {
    get: () => count,
    reset: () => {
      count = 0;
    },
    restore: () => {
      dbg.sendCommand = orig;
    },
  };
}

/**
 * 在独立 VM 沙箱内用受控时钟实测 `remainingSeconds <= 2` 临界翻页前置等待：
 * - 起始时刻固定在 `29_200ms`（`remainingSeconds === 1 <= 2`）；
 * - `waitForTimeout` 立即推进时钟至新周期 `30_050ms`；
 * - 断言等待发生在 `fillSecret` 之前，且填入码严格等于新周期 T=1 码而非旧周期 T=0 码。
 */
export async function verifyTotpRolloverBoundary(totpSecret, check) {
  const serverJs = readFileSync(path.join(REPO_ROOT, 'plugins', 'account-manager', 'server.js'), 'utf8');
  let fakeNow = 29_200;
  const timeline = [];
  const modObj = { exports: {} };
  const FakeDate = /** @type {typeof Date} */ (
    /** @type {unknown} */ (
      Object.assign(
        function (...args) {
          if (args.length === 0) return new Date(fakeNow);
          return new Date(.../** @type {[number]} */ (args));
        },
        { now: () => fakeNow, parse: Date.parse, UTC: Date.UTC },
      )
    )
  );
  const fakeSetTimeout = (fn, ms, ...args) => {
    const delay = Math.max(0, Number(ms) || 0);
    timeline.push({ event: 'wait', ms: delay, at: fakeNow });
    fakeNow += delay;
    return setTimeout(() => fn(...args), 0);
  };
  const ctx = vm.createContext({
    module: modObj,
    exports: modObj.exports,
    Date: FakeDate,
    console,
    TextEncoder,
    TextDecoder,
    URL,
    URLSearchParams,
    Buffer,
    crypto: globalThis.crypto,
    setTimeout: fakeSetTimeout,
    clearTimeout,
  });
  new vm.Script(serverJs, { filename: 'account-manager/server.js' }).runInContext(ctx);
  const plugin = modObj.exports;

  const kv = new Map();
  const rows = new Map();
  let nextId = 1;
  const filledValues = [];
  const targetUrl = 'http://127.0.0.1:18991/totp';
  const host = {
    log: { info: async () => {}, warn: async () => {}, error: async () => {} },
    events: { publish: async () => {} },
    storage: {
      kv: {
        get: async (k) => kv.get(k) ?? null,
        set: async (k, v) => {
          kv.set(k, v);
        },
      },
      sql: {
        migrate: async () => {},
        exec: async () => {},
        run: async (sql, params = []) => {
          if (/INSERT INTO accounts/i.test(sql)) {
            const id = nextId++;
            rows.set(id, {
              id,
              name: params[0],
              url: params[1],
              urls: params[2],
              username: params[3],
              password: params[4],
              totp_secret: params[5],
              extra_fields: params[6] || '[]',
              note: params[7] || '',
              tags: params[8] || '[]',
              display_aliases: params[9] || '[]',
              app_hints: params[10] || '[]',
              manual_verification_hint: params[11] || '',
              selectors: params[12] || '{}',
              allowed_hosts: params[13] || '[]',
              env_ids: params[14] || '[]',
              match_mode: params[15] || 'auto',
              pinned: params[16] || 0,
              use_count: 0,
              last_used_at: '',
              deleted_at: '',
              created_at: params[17] || new Date(fakeNow).toISOString(),
              updated_at: params[18] || new Date(fakeNow).toISOString(),
            });
            return { changes: 1, lastInsertRowid: id };
          }
          return { changes: 1, lastInsertRowid: 0 };
        },
        query: async (sql, params = []) => {
          if (/FROM accounts/i.test(sql)) {
            if (params.length > 0 && rows.has(Number(params[0]))) return [rows.get(Number(params[0]))];
            return [...rows.values()];
          }
          return [];
        },
      },
    },
    browser: {
      url: async () => targetUrl,
      detectLoginFields: async () => ({
        url: targetUrl,
        step: 'totp-only',
        formKind: 'mfa',
        hasCaptcha: false,
        fields: { totp: { target: { css: '#otp' }, kind: 'totp' } },
        pageKey: { envId: 'env-totp', spaceId: 'agent', tabId: 't1', documentVersion: 1 },
      }),
      waitForTimeout: async (ms) => {
        timeline.push({ event: 'wait', ms, at: fakeNow });
        fakeNow += Math.max(0, Number(ms));
      },
      fillSecret: async (_envId, _target, val) => {
        timeline.push({ event: 'fillSecret', at: fakeNow });
        filledValues.push(String(val));
        return { filled: true };
      },
    },
  };

  await plugin.activate({ host });
  const created = await plugin.rpc.create(
    { name: 'TOTP Rollover', url: targetUrl, username: 'otp', totpSecret },
    { host, environmentId: 'env-totp', caller: 'ui' },
  );
  // T=0 旧码（29_200ms，remainingSeconds=1）
  const oldCode = (await plugin.rpc.totpCode({ id: created.id }, { host, environmentId: 'env-totp', caller: 'ui' }))
    .code;
  // T=1 预期新码（30_500ms）
  fakeNow = 30_500;
  const freshCode = (await plugin.rpc.totpCode({ id: created.id }, { host, environmentId: 'env-totp', caller: 'ui' }))
    .code;
  // 回到临界点 29_200ms 执行真实 fill
  fakeNow = 29_200;
  await plugin.rpc.fill(
    { id: created.id, environmentId: 'env-totp', space: 'agent', fields: { totp: '#otp' } },
    { host, environmentId: 'env-totp', caller: 'ui' },
  );
  check.ok(timeline.length >= 2, '临界翻页必须先 wait 再 fillSecret');
  check.equal(timeline[0].event, 'wait', 'TOTP 等待必须前置在 fillSecret 之前');
  check.equal(timeline[1].event, 'fillSecret', '等待新周期后才进入 fillSecret');
  check.equal(filledValues[0], freshCode, '填入的 OTP 必须严格等于新周期 T=1 码');
  if (oldCode !== freshCode) {
    check.notEqual(filledValues[0], oldCode, '不得填入即将过期的旧周期 T=0 码');
  }
}
