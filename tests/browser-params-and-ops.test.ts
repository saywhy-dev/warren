import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Session, WebContents } from 'electron';
import {
  acceptDialog,
  dismissDialog,
  downloadCancel,
  downloadSaveAs,
  downloadStatus,
  emitVisualAction,
  moveAlongPath,
} from '../src/main/browser/actions.ts';
import { ACTIONABILITY_STATE_JS, ELEMENT_VISIBLE_JS, RELATION_CHECK_JS } from '../src/main/browser/dom-scripts.ts';
import { clearDownloads, getDownloadPath, listDownloads, wireDownloads } from '../src/main/browser/downloads.ts';
import {
  keyboardDown,
  keyboardInsert,
  keyboardPaste,
  keyboardPress,
  keyboardType,
  keyboardUp,
  mouseClick,
  mouseDown,
  mouseMove,
  mouseUp,
  mouseWheel,
} from '../src/main/browser/keymouse.ts';
import { auditAccessibility, collectVitals, inspectReactTree, printPdf } from '../src/main/browser/ops/diagnostics.ts';
import { applyEmulationSetting } from '../src/main/browser/ops/emulation.ts';
import { callWebMcpTool, listWebMcpTools } from '../src/main/browser/ops/webmcp.ts';
import {
  asClickOptions,
  asFillOptions,
  asMouseButton,
  asNavigateOptions,
  asTargetInput,
} from '../src/main/browser/parse-params.ts';
import { EnvPending } from '../src/main/browser/pending.ts';
import { attachSession, detachSession, markDialogHandled, peekDialog, send } from '../src/main/browser/session.ts';
import { createFakePageContext } from './helpers/fake-cdp.ts';

void test('parse-params + dom-scripts: 入参校验边界与共享脚本安全锚点', () => {
  assert.deepEqual(asTargetInput({ kind: 'css', selector: '#ok' }), { kind: 'selector', selector: '#ok' });
  assert.deepEqual(asTargetInput({ kind: 'role', role: 'button', name: 'Go' }), {
    kind: 'role',
    role: 'button',
    name: 'Go',
  });
  assert.deepEqual(asTargetInput('@3'), '@3');
  assert.throws(() => asTargetInput({ kind: 'bad' }), /非法的目标定位器/);
  assert.equal(asMouseButton('right'), 'right');
  assert.equal(asMouseButton('weird'), undefined);
  assert.deepEqual(asNavigateOptions({ waitUntil: 'domcontentloaded', timeoutMs: 3000 }), {
    referer: undefined,
    timeoutMs: 3000,
    waitUntil: 'domcontentloaded',
  });
  assert.equal(asClickOptions({ placement: 'after', position: { x: 1, y: 2 }, newTab: true }).placement, 'after');
  assert.equal(asFillOptions({ isSecret: true, submit: 1 }).isSecret, true);

  assert.match(RELATION_CHECK_JS, /tagGetter/);
  assert.match(ELEMENT_VISIBLE_JS, /isVisibleEl/);
  assert.match(ACTIONABILITY_STATE_JS, /isDisabledByFieldset/);
});

void test('browser/session: attachSession 并发幂等、OOPIF 子会话、dialog 归一空串 sessionId', async () => {
  const dbg = Object.assign(new EventEmitter(), {
    attached: false,
    sent: [] as Array<{ method: string; params: unknown; sessionId?: string }>,
    isAttached() {
      return this.attached;
    },
    attach() {
      this.attached = true;
    },
    detach(this: EventEmitter & { attached: boolean }) {
      this.attached = false;
      this.emit('detach');
    },
    async sendCommand(method: string, params?: Record<string, unknown>, sessionId?: string) {
      this.sent.push({ method, params, sessionId });
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'child-frame-1' } } };
      return {};
    },
  });
  const wc = Object.assign(new EventEmitter(), {
    id: 777,
    debugger: dbg,
    isDestroyed: () => false,
  }) as unknown as WebContents;

  await Promise.all([attachSession(wc), attachSession(wc)]);
  assert.equal(dbg.attached, true);

  // OOPIF attach
  dbg.emit('message', {}, 'Target.attachedToTarget', {
    sessionId: 'oopif-s1',
    targetInfo: { targetId: 't-1', type: 'iframe', url: 'https://sub.example.test' },
  });
  // dialog 空字符串 sessionId 必须归一为 undefined，防止 sendCommand('') 报错
  dbg.emit(
    'message',
    {},
    'Page.javascriptDialogOpening',
    { type: 'confirm', message: 'Proceed?', url: 'https://example.test' },
    '',
  );
  assert.equal(peekDialog(wc)?.sessionId, undefined);
  assert.equal(peekDialog(wc)?.type, 'confirm');

  await send(wc, 'Page.reload', {});
  markDialogHandled(wc);
  assert.equal(peekDialog(wc), null);

  dbg.emit('message', {}, 'Target.detachedFromTarget', { sessionId: 'oopif-s1' });
  detachSession(wc);
  assert.equal(dbg.attached, true, '引用计数为 1 时不应 detach');
  detachSession(wc);
  assert.equal(dbg.attached, false);
});

void test('keymouse + actions: 坐标键鼠修饰键保持、DIALOG_OPEN 拦截、paste 与下载保存', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'warren-km-'));
  try {
    const harness = createFakePageContext({
      onSend: (method, params) => {
        if (
          method === 'Runtime.evaluate' &&
          typeof params?.expression === 'string' &&
          params.expression.includes('insertHTML')
        ) {
          return { result: { value: true } };
        }
        return undefined;
      },
    });
    harness.ctx.wc.getZoomFactor = () => 1.5;

    await moveAlongPath(harness.ctx, { x: 40, y: 60 }, true);
    assert.ok(harness.inputCalls.length >= 1);
    const beforeFlyoutMove = harness.inputCalls.length;
    await moveAlongPath(harness.ctx, { x: 74, y: 128 }, false);
    assert.deepEqual(
      harness.inputCalls.slice(beforeFlyoutMove).map((call) => [call.params?.type, call.params?.x, call.params?.y]),
      [
        ['mouseMoved', 40, 60],
        ['mouseMoved', 74, 128],
      ],
    );
    const beforeSamePointMove = harness.inputCalls.length;
    await moveAlongPath(harness.ctx, { x: 74, y: 128 }, false);
    assert.deepEqual(
      harness.inputCalls.slice(beforeSamePointMove).map((call) => [call.params?.type, call.params?.x, call.params?.y]),
      [['mouseMoved', 74, 128]],
    );
    emitVisualAction(harness.ctx, 'click', 10, 20, { x: 10, y: 20, width: 30, height: 40 }, 'Save');
    assert.equal(harness.visualActions.at(-1)?.x, 15);

    await mouseClick(harness.ctx, 100, 120, { label: 'btn' });
    await mouseDown(harness.ctx, { x: 10, y: 20 });
    await mouseMove(harness.ctx, 50, 60, { label: 'drag' });
    await mouseUp(harness.ctx);
    await mouseWheel(harness.ctx, 0, 120, { label: 'scroll' });
    assert.equal(harness.inputCalls.at(-1)?.params?.type, 'mouseWheel');

    await keyboardDown(harness.ctx, 'Shift');
    await keyboardPress(harness.ctx, 'a');
    await keyboardUp(harness.ctx, 'Shift');
    await keyboardType(harness.ctx, 'hi');
    await keyboardInsert(harness.ctx, ' world');
    await keyboardPaste(harness.ctx, { text: 'plain', html: '<b>rich</b>' });

    // Dialog 阻塞与 accept/dismiss
    harness.setDialog({ type: 'alert', message: 'Hi', url: 'https://example.test' });
    await assert.rejects(
      () => mouseClick(harness.ctx, 1, 1),
      (err: { code?: string }) => err.code === 'DIALOG_OPEN',
    );
    assert.deepEqual(await acceptDialog(harness.ctx, 'ok'), { ok: true, type: 'alert' });
    harness.setDialog({ type: 'confirm', message: 'Bye', url: 'https://example.test' });
    assert.deepEqual(await dismissDialog(harness.ctx), { ok: true, type: 'confirm' });

    // download wire + status + saveAs + cancel
    clearDownloads('env-dl');
    const sesEmitter = new EventEmitter();
    const pending = new EnvPending();
    wireDownloads(
      sesEmitter as unknown as Session,
      'env-dl',
      () => pending,
      () => undefined,
    );
    const dlItem = Object.assign(new EventEmitter(), {
      savePath: '',
      state: 'progressing',
      cancelled: false,
      getFilename: () => '../evil/report.txt',
      getURL: () => 'https://example.test/report.txt',
      setSavePath(p: string) {
        this.savePath = p;
      },
      getSavePath() {
        return this.savePath;
      },
      getReceivedBytes: () => 5,
      getTotalBytes: () => 5,
      isPaused: () => false,
      resume: () => undefined,
      getState() {
        return this.state;
      },
      cancel() {
        this.cancelled = true;
        this.state = 'cancelled';
      },
    });
    sesEmitter.emit('will-download', {}, dlItem);
    const items = listDownloads('env-dl');
    assert.equal(items.length, 1);
    const dlId = items[0]!.downloadId;
    assert.ok(getDownloadPath(dlId)?.endsWith('report.txt'));

    const savedSrc = items[0]!.savePath;
    const { writeFile } = await import('node:fs/promises');
    await writeFile(savedSrc, 'hello', 'utf8');
    dlItem.state = 'completed';
    dlItem.emit('done', {}, 'completed');

    harness.ctx.downloadById = (id) =>
      id === dlId ? { item: dlItem as never, url: items[0]!.url, filename: items[0]!.filename, path: savedSrc } : null;
    assert.equal(downloadStatus(harness.ctx, dlId).state, 'completed');
    const outPath = path.join(tmpDir, 'out.txt');
    const saved = await downloadSaveAs(harness.ctx, dlId, outPath);
    assert.equal(await readFile(saved.path, 'utf8'), 'hello');
    assert.deepEqual(downloadCancel(harness.ctx, dlId), { ok: true });
    assert.equal(dlItem.cancelled, true);
    clearDownloads('env-dl');
    assert.equal(listDownloads('env-dl').length, 0);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

void test('ops/diagnostics + emulation + webmcp: PDF 落盘、设备仿真校验、WebMCP 脱敏与转义剥离', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'warren-ops-'));
  try {
    const harness = createFakePageContext({
      onSend: (method, params) => {
        if (method === 'Page.printToPDF') {
          return { data: Buffer.from('%PDF-1.4 test').toString('base64') };
        }
        if (method === 'Runtime.evaluate') {
          const expr = typeof params?.expression === 'string' ? params.expression : '';
          if (expr.includes('largest-contentful-paint')) {
            return {
              result: {
                value: {
                  url: 'https://example.test',
                  ttfbMs: 12,
                  domContentLoadedMs: 80,
                  loadMs: 150,
                  fcpMs: 90,
                  lcpMs: 120,
                  cls: 0.01,
                  domNodes: 42,
                  resourceCount: 5,
                  jsHeapUsedMb: 8.5,
                },
              },
            };
          }
          if (expr.includes('html-has-lang')) {
            return {
              result: {
                value: { url: 'https://example.test', passed: true, errorCount: 0, warningCount: 0, issues: [] },
              },
            };
          }
          if (expr.includes('__reactFiber$')) {
            return { result: { value: { detected: true, version: '19.3.1', components: [] } } };
          }
          if (expr.includes('form[toolname]')) {
            if (expr.includes('const args =')) {
              return { result: { value: { ok: true, result: { token: 'sk-1234567890abcdef123456', ok: true } } } };
            }
            return {
              result: {
                value: [{ name: 'search\u001b[31m', description: 'desc\u001b[0m' + 'x'.repeat(250) }],
              },
            };
          }
        }
        return undefined;
      },
    });

    const pdfPath = path.join(tmpDir, 'out.pdf');
    const pdf = await printPdf(harness.ctx, { path: pdfPath, landscape: true });
    assert.equal(pdf.ok, true);
    assert.ok((await stat(pdfPath)).size > 5);

    const vitals = await collectVitals(harness.ctx);
    assert.equal(vitals.domNodes, 42);
    assert.equal((await auditAccessibility(harness.ctx)).passed, true);
    assert.equal((await inspectReactTree(harness.ctx)).version, '19.3.1');

    // Emulation
    assert.equal((await applyEmulationSetting(harness.ctx, { kind: 'viewport', width: 1440, height: 900 })).ok, true);
    assert.equal(
      (await applyEmulationSetting(harness.ctx, { kind: 'device', device: 'iphone-15' })).preset,
      'iPhone 15',
    );
    await assert.rejects(
      () => applyEmulationSetting(harness.ctx, { kind: 'device', device: 'nokia-3310' }),
      (err: { code?: string }) => err.code === 'BAD_REQUEST',
    );
    assert.equal(
      (await applyEmulationSetting(harness.ctx, { kind: 'geo', latitude: 31.2, longitude: 121.5 })).ok,
      true,
    );
    assert.equal((await applyEmulationSetting(harness.ctx, { kind: 'offline', offline: true })).offline, true);
    assert.equal((await applyEmulationSetting(harness.ctx, { kind: 'headers', headers: { 'x-test': '1' } })).count, 1);
    assert.equal((await applyEmulationSetting(harness.ctx, { kind: 'media', colorScheme: 'dark' })).ok, true);
    assert.equal((await applyEmulationSetting(harness.ctx, { kind: 'tz', timezoneId: 'UTC' })).ok, true);
    assert.equal((await applyEmulationSetting(harness.ctx, { kind: 'locale', locale: 'zh-CN' })).ok, true);
    assert.equal((await applyEmulationSetting(harness.ctx, { kind: 'reset' })).ok, true);

    // WebMCP 脱敏 + ANSI 剥离 + 200 字截断
    const listed = await listWebMcpTools(harness.ctx);
    assert.equal(listed.untrusted, true);
    assert.equal(listed.tools[0]?.name, 'search');
    assert.ok((listed.tools[0]?.description.length ?? 0) <= 200);
    assert.ok(!listed.tools[0]?.description.includes('\u001b'));

    const called = await callWebMcpTool(harness.ctx, 'search', { q: 'hi' });
    assert.equal(called.untrusted, true);
    assert.equal((called.result as { token: string }).token, '[REDACTED]');
    await assert.rejects(
      () => callWebMcpTool(harness.ctx, '   '),
      (err: { code?: string }) => err.code === 'BAD_REQUEST',
    );
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
