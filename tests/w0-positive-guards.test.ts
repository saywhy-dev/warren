import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { Session, WebContents } from 'electron';
import { executeBatch, type BatchClient } from '../src/main/browser/ops/batch.ts';
import { closeDatabases, openDatabase } from '../src/main/db.ts';
import { Telemetry } from '../src/main/telemetry.ts';
import { validateProxyUrl } from '../src/shared/validation.ts';

function makeFakeWebContents(id: number): WebContents & EventEmitter {
  const emitter = new EventEmitter();
  return Object.assign(emitter, { id }) as unknown as WebContents & EventEmitter;
}

interface FakeSessionHarness {
  session: Session;
  emitCompleted: (details: {
    id: number;
    webContentsId: number;
    method: string;
    url: string;
    statusCode: number;
    resourceType: string;
  }) => void;
  emitError: (details: {
    id: number;
    webContentsId: number;
    method: string;
    url: string;
    resourceType: string;
    error: string;
  }) => void;
}

function makeFakeSession(): FakeSessionHarness {
  let onCompleted: ((details: unknown) => void) | null = null;
  let onError: ((details: unknown) => void) | null = null;

  const session = {
    webRequest: {
      onBeforeRequest: (
        _filter: unknown,
        listener?: ((details: unknown, cb: (res: object) => void) => void) | null,
      ) => {
        void listener;
      },
      onCompleted: (_filterOrNull: unknown, listener?: (details: unknown) => void) => {
        onCompleted =
          typeof _filterOrNull === 'function' ? (_filterOrNull as (details: unknown) => void) : (listener ?? null);
      },
      onErrorOccurred: (_filterOrNull: unknown, listener?: (details: unknown) => void) => {
        onError =
          typeof _filterOrNull === 'function' ? (_filterOrNull as (details: unknown) => void) : (listener ?? null);
      },
    },
  } as unknown as Session;

  return {
    session,
    emitCompleted: (details) => {
      onCompleted?.(details);
    },
    emitError: (details) => {
      onError?.(details);
    },
  };
}

function makeBatchClient(log: string[]): BatchClient {
  let url = 'https://example.test/start';
  let title = 'Start';
  return {
    currentUrl: () => url,
    title: async () => title,
    async navigate(nextUrl: string) {
      log.push(`goto:${nextUrl}`);
      url = nextUrl;
      title = 'Workspace';
      return { url };
    },
    goBack() {
      log.push('back');
    },
    goForward() {
      log.push('forward');
    },
    async reload() {
      log.push('reload');
      return { url };
    },
    async click(target) {
      log.push(`click:${String(target)}`);
      throw Object.assign(new Error(`元素不存在：${String(target)}`), { code: 'TARGET_NOT_FOUND' });
    },
    async dblclick() {
      log.push('dblclick');
    },
    async hover() {
      log.push('hover');
    },
    async focus() {
      log.push('focus');
    },
    async fill(target, value) {
      log.push(`fill:${String(target)}=${value}`);
      return { filled: true, target: String(target) };
    },
    async selectOption() {
      log.push('select');
    },
    async press() {
      log.push('press');
    },
    async waitForTimeout() {
      log.push('wait');
    },
    async snapshot() {
      return [];
    },
    async snapshotWithRefs() {
      return [{ role: 'button', name: 'Retry', ref: '@1' }];
    },
    async events() {
      return [];
    },
    async evaluate() {
      log.push('eval');
      return null;
    },
    async getProp(prop) {
      log.push(`get:${prop}`);
      return prop === 'title' ? title : url;
    },
    async checkState() {
      log.push('is');
      return true;
    },
  };
}

test('正向守护①：代理 URL 漏协议时拒绝并给出协议示例指引，补协议后通过校验', () => {
  assert.throws(
    () => validateProxyUrl('127.0.0.1:7890'),
    (error: unknown) => {
      const err = error as Error & { code?: string };
      assert.equal(err.code, 'BAD_REQUEST');
      assert.match(err.message, /缺少协议前缀/);
      assert.match(err.message, /http:\/\//);
      assert.match(err.message, /https:\/\//);
      assert.match(err.message, /socks4:\/\//);
      assert.match(err.message, /socks5:\/\//);
      assert.match(err.message, /http:\/\/127\.0\.0\.1:\d+/);
      return true;
    },
  );

  assert.equal(validateProxyUrl('http://127.0.0.1:7890'), 'http://127.0.0.1:7890');
  assert.equal(validateProxyUrl('  socks5://127.0.0.1:1080/  '), 'socks5://127.0.0.1:1080');
  assert.equal(validateProxyUrl(''), null);
  assert.equal(validateProxyUrl('none'), null);
  assert.equal(validateProxyUrl(null), null);
});

test('正向守护②：Telemetry 落库后解绑/停机/休眠不丢历史，仅显式清理该环境时删除且不影响邻环境', () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'warren-w0-telemetry-'));
  const dbPath = path.join(tmpDir, 'warren.db');
  try {
    const db = openDatabase(dbPath);
    const telemetry = new Telemetry(db);
    const fakeSession = makeFakeSession();
    const alphaWc = makeFakeWebContents(101);
    const betaWc = makeFakeWebContents(202);

    telemetry.attachSession(fakeSession.session);
    telemetry.attachTab('env-alpha', 'tab-a1', alphaWc);
    telemetry.attachTab('env-beta', 'tab-b1', betaWc);

    alphaWc.emit('console-message', {}, 'error', 'alpha failed to boot', 42, 'https://alpha.test/app.js');
    betaWc.emit('console-message', {}, 'info', 'beta ready', 7, 'https://beta.test/main.js');

    fakeSession.emitCompleted({
      id: 1,
      webContentsId: 101,
      method: 'GET',
      url: 'https://alpha.test/api/profile?token=super-secret',
      statusCode: 200,
      resourceType: 'xhr',
    });
    fakeSession.emitError({
      id: 2,
      webContentsId: 101,
      method: 'POST',
      url: 'https://alpha.test/api/save',
      resourceType: 'xhr',
      error: 'net::ERR_CONNECTION_REFUSED',
    });
    fakeSession.emitCompleted({
      id: 3,
      webContentsId: 202,
      method: 'GET',
      url: 'https://beta.test/api/health',
      statusCode: 204,
      resourceType: 'xhr',
    });

    // 模拟停机/休眠解绑（仅清内存映射，保留 SQLite 历史）
    telemetry.forgetEnv('env-alpha');
    telemetry.detachTab('tab-b1');
    telemetry.detachSession(fakeSession.session);

    const alphaConsoleAfterStop = telemetry.consoleEntries('env-alpha');
    const alphaNetworkAfterStop = telemetry.networkEntries('env-alpha');
    assert.equal(alphaConsoleAfterStop.length, 1);
    assert.equal(alphaConsoleAfterStop[0]?.message, 'alpha failed to boot');
    assert.equal(alphaNetworkAfterStop.length, 2);
    assert.equal(alphaNetworkAfterStop[0]?.status, 200);
    assert.equal(alphaNetworkAfterStop[0]?.url.includes('super-secret'), false);
    assert.equal(alphaNetworkAfterStop[1]?.error, 'net::ERR_CONNECTION_REFUSED');

    // 关闭原 DatabaseSync 连接后重新打开磁盘同一 .db 文件，验证真正落盘与全部关键字段完整
    closeDatabases();
    const reopenedDb = openDatabase(dbPath);
    const reopened = new Telemetry(reopenedDb);

    const alphaConsoleReopened = reopened.consoleEntries('env-alpha');
    assert.equal(alphaConsoleReopened.length, 1);
    assert.equal(alphaConsoleReopened[0]?.level, 'error');
    assert.equal(alphaConsoleReopened[0]?.message, 'alpha failed to boot');
    assert.equal(alphaConsoleReopened[0]?.line, 42);
    assert.equal(alphaConsoleReopened[0]?.source, 'app.js');
    assert.equal(alphaConsoleReopened[0]?.tabId, 'tab-a1');

    const alphaNetworkReopened = reopened.networkEntries('env-alpha');
    assert.equal(alphaNetworkReopened.length, 2);
    const okEntry = alphaNetworkReopened.find((entry) => entry.status === 200);
    const errEntry = alphaNetworkReopened.find((entry) => entry.error === 'net::ERR_CONNECTION_REFUSED');
    assert.ok(okEntry, '重开库后应保留 200 网络摘要');
    assert.equal(okEntry.method, 'GET');
    assert.equal(okEntry.url.includes('super-secret'), false);
    assert.match(okEntry.url, /^https:\/\/alpha\.test\/api\/profile/);
    assert.equal(okEntry.tabId, 'tab-a1');
    assert.ok(errEntry, '重开库后应保留失败网络摘要');
    assert.equal(errEntry.method, 'POST');
    assert.equal(errEntry.url, 'https://alpha.test/api/save');
    assert.equal(errEntry.status, 0);
    assert.equal(errEntry.tabId, 'tab-a1');

    const betaConsoleBeforeClear = reopened.consoleEntries('env-beta');
    assert.equal(betaConsoleBeforeClear.length, 1);
    assert.equal(betaConsoleBeforeClear[0]?.level, 'info');
    assert.equal(betaConsoleBeforeClear[0]?.line, 7);
    assert.equal(betaConsoleBeforeClear[0]?.source, 'main.js');
    assert.equal(betaConsoleBeforeClear[0]?.tabId, 'tab-b1');

    const betaNetworkBeforeClear = reopened.networkEntries('env-beta');
    assert.equal(betaNetworkBeforeClear.length, 1);
    assert.equal(betaNetworkBeforeClear[0]?.method, 'GET');
    assert.equal(betaNetworkBeforeClear[0]?.status, 204);
    assert.equal(betaNetworkBeforeClear[0]?.url, 'https://beta.test/api/health');
    assert.equal(betaNetworkBeforeClear[0]?.tabId, 'tab-b1');

    // 显式清理 env-alpha：只清该环境，邻环境 env-beta 完整保留
    reopened.clear('env-alpha');
    assert.deepEqual(reopened.consoleEntries('env-alpha'), []);
    assert.deepEqual(reopened.networkEntries('env-alpha'), []);

    const betaConsole = reopened.consoleEntries('env-beta');
    const betaNetwork = reopened.networkEntries('env-beta');
    assert.equal(betaConsole.length, 1);
    assert.equal(betaConsole[0]?.message, 'beta ready');
    assert.equal(betaConsole[0]?.tabId, 'tab-b1');
    assert.equal(betaNetwork.length, 1);
    assert.equal(betaNetwork[0]?.url, 'https://beta.test/api/health');
    assert.equal(betaNetwork[0]?.status, 204);
  } finally {
    closeDatabases();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('正向守护③：executeBatch 在 bail: true 下遇错保留前序结果、中止后续步骤并返回准确中止位置', async () => {
  const executed: string[] = [];
  const client = makeBatchClient(executed);

  const out = await executeBatch({
    steps: [
      { cmd: 'goto', url: 'https://example.test/form' },
      { cmd: 'fill', target: '#name', value: 'warren' },
      { cmd: 'click', target: '#missing-submit' },
      { cmd: 'get', prop: 'title' },
    ],
    bail: true,
    settleMs: 0,
    controller: client,
  });

  assert.equal(out.ok, false);
  assert.equal(out.abortedAt, 3);
  assert.equal(out.results.length, 3);
  assert.deepEqual(executed, ['goto:https://example.test/form', 'fill:#name=warren', 'click:#missing-submit']);

  assert.equal(out.results[0]?.step, 1);
  assert.equal(out.results[0]?.cmd, 'goto');
  assert.equal(out.results[0]?.ok, true);
  assert.deepEqual(out.results[0]?.result, { url: 'https://example.test/form' });

  assert.equal(out.results[1]?.step, 2);
  assert.equal(out.results[1]?.cmd, 'fill');
  assert.equal(out.results[1]?.ok, true);
  assert.deepEqual(out.results[1]?.result, { filled: true, target: '#name' });

  assert.equal(out.results[2]?.step, 3);
  assert.equal(out.results[2]?.cmd, 'click');
  assert.equal(out.results[2]?.ok, false);
  assert.equal(out.results[2]?.error?.code, 'TARGET_NOT_FOUND');
});
