import assert from 'node:assert/strict';
import test from 'node:test';
import {
  EXPECTED_CLEANUP_REASONS,
  ignoreExpectedCleanupError as srcIgnore,
  type ExpectedCleanupReason,
} from '../src/shared/expected-error.ts';
import {
  EXPECTED_CLEANUP_REASONS as BIN_REASONS,
  ignoreExpectedCleanupError as binIgnore,
} from '../bin/expected-error.mjs';
import {
  EXPECTED_CLEANUP_REASONS as WHISTLE_REASONS,
  ignoreExpectedCleanupError as whistleIgnore,
} from '../plugins/whistle/lib/expected-error.mjs';

const IMPLS: ReadonlyArray<readonly [string, typeof srcIgnore]> = [
  ['src', srcIgnore],
  ['bin', binIgnore],
  ['whistle', whistleIgnore],
];

test('三域 expected-error 枚举理由完全一致', () => {
  assert.deepEqual(BIN_REASONS, EXPECTED_CLEANUP_REASONS);
  assert.deepEqual(WHISTLE_REASONS, EXPECTED_CLEANUP_REASONS);
  assert.equal(EXPECTED_CLEANUP_REASONS.length, 7);
});

test('三域 expected-error 放行白名单错误（含 ERR_INVALID_STATE 与 Render frame was disposed）并拒绝非预期错误', () => {
  const enoent = Object.assign(new Error('missing'), { code: 'ENOENT' });
  const esrch = Object.assign(new Error('no process'), { code: 'ESRCH' });
  const eacces = Object.assign(new Error('permission denied'), { code: 'EACCES' });
  const destroyed = new Error('Object has been destroyed');
  const frameDisposed = new Error('Render frame was disposed before WebFrameMain could be accessed');
  const closed = new Error('Target closed');
  const debuggerDetached = new Error('Debugger is not attached to the tab');
  const cdpGone = new Error('No node with given id found');
  const couldNotComputeBox = new Error('Could not compute box model.');
  const noLayoutObject = new Error('Node does not have a layout object');
  const noFrameId = new Error('No frame with given id found');
  const frameIdMissing = new Error('Frame with the given id does not exist.');
  const frameDetached = new Error('Frame has been detached.');
  const sessionMissing = new Error('Session with given id not found.');
  const ctxDestroyed = new Error('Execution context was destroyed.');
  const nodeNotFound = new Error('Could not find node with given id');
  const nodeDetached = new Error('Node is detached from document');
  const navigatedOrClosed = new Error('Inspected target navigated or closed');
  const noTx = new Error('cannot rollback - no transaction is active');
  const aborted = Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
  const respAborted = new Error('response aborted');
  const pluginCancelled = Object.assign(new Error('cancelled'), { code: 'PLUGIN_CALL_CANCELLED' });
  const controllerClosed = Object.assign(new TypeError('Invalid state: Controller is already closed'), {
    code: 'ERR_INVALID_STATE',
  });
  const policyAborted = new Error('request aborted by policy');
  const bareNotAttached = new Error('attachment file not attached');
  const typeErr = new TypeError('cannot read property foo of undefined');
  const refErr = new ReferenceError('x is not defined');
  const syntaxErr = new SyntaxError('Unexpected token } in JSON');

  for (const [domain, ignore] of IMPLS) {
    const unexpected: Array<{ err: unknown; reason: ExpectedCleanupReason }> = [];
    const onUnexpected = (err: unknown, reason: ExpectedCleanupReason) => {
      unexpected.push({ err, reason });
    };

    assert.equal(ignore(enoent, 'enoent', { onUnexpected }), true, domain);
    assert.equal(ignore(esrch, 'esrch', { onUnexpected }), true, domain);
    assert.equal(ignore(destroyed, 'already-destroyed', { onUnexpected }), true, domain);
    assert.equal(ignore(frameDisposed, 'already-destroyed', { onUnexpected }), true, domain);
    assert.equal(ignore(frameDetached, 'already-destroyed', { onUnexpected }), true, domain);
    assert.equal(ignore(closed, 'already-destroyed', { onUnexpected }), true, domain);
    assert.equal(ignore(sessionMissing, 'already-destroyed', { onUnexpected }), true, domain);
    assert.equal(ignore(debuggerDetached, 'already-destroyed', { onUnexpected }), true, domain);
    assert.equal(ignore(closed, 'already-closed', { onUnexpected }), true, domain);
    assert.equal(ignore(debuggerDetached, 'already-closed', { onUnexpected }), true, domain);
    assert.equal(ignore(destroyed, 'already-closed', { onUnexpected }), true, domain);
    assert.equal(ignore(frameDisposed, 'already-closed', { onUnexpected }), true, domain);
    assert.equal(ignore(frameDetached, 'already-closed', { onUnexpected }), true, domain);
    assert.equal(ignore(sessionMissing, 'already-closed', { onUnexpected }), true, domain);
    assert.equal(ignore(controllerClosed, 'already-closed', { onUnexpected }), true, domain);
    assert.equal(ignore(controllerClosed, 'stream-aborted', { onUnexpected }), true, domain);
    assert.equal(ignore(pluginCancelled, 'stream-aborted', { onUnexpected }), true, domain);
    assert.equal(ignore(cdpGone, 'cdp-node-gone', { onUnexpected }), true, domain);
    assert.equal(ignore(couldNotComputeBox, 'cdp-node-gone', { onUnexpected }), true, domain);
    assert.equal(ignore(noLayoutObject, 'cdp-node-gone', { onUnexpected }), true, domain);
    assert.equal(ignore(noFrameId, 'cdp-node-gone', { onUnexpected }), true, domain);
    assert.equal(ignore(frameIdMissing, 'cdp-node-gone', { onUnexpected }), true, domain);
    assert.equal(ignore(frameDetached, 'cdp-node-gone', { onUnexpected }), true, domain);
    assert.equal(ignore(sessionMissing, 'cdp-node-gone', { onUnexpected }), true, domain);
    assert.equal(ignore(ctxDestroyed, 'cdp-node-gone', { onUnexpected }), true, domain);
    assert.equal(ignore(nodeNotFound, 'cdp-node-gone', { onUnexpected }), true, domain);
    assert.equal(ignore(nodeDetached, 'cdp-node-gone', { onUnexpected }), true, domain);
    assert.equal(ignore(navigatedOrClosed, 'cdp-node-gone', { onUnexpected }), true, domain);
    assert.equal(ignore(debuggerDetached, 'cdp-node-gone', { onUnexpected }), true, domain);
    assert.equal(ignore(closed, 'cdp-node-gone', { onUnexpected }), true, domain);
    assert.equal(ignore(destroyed, 'cdp-node-gone', { onUnexpected }), true, domain);
    assert.equal(ignore(frameDisposed, 'cdp-node-gone', { onUnexpected }), true, domain);
    assert.equal(ignore(noTx, 'sqlite-no-active-tx', { onUnexpected }), true, domain);
    assert.equal(ignore(aborted, 'stream-aborted', { onUnexpected }), true, domain);
    assert.equal(ignore(respAborted, 'stream-aborted', { onUnexpected }), true, domain);
    assert.equal(unexpected.length, 0, `${domain} 不应告警白名单错误`);

    assert.equal(ignore(eacces, 'enoent', { onUnexpected }), false, domain);
    assert.equal(ignore(policyAborted, 'stream-aborted', { onUnexpected }), false, domain);
    assert.equal(ignore(bareNotAttached, 'already-closed', { onUnexpected }), false, domain);
    assert.equal(ignore(bareNotAttached, 'already-destroyed', { onUnexpected }), false, domain);
    assert.equal(ignore(bareNotAttached, 'cdp-node-gone', { onUnexpected }), false, domain);
    assert.equal(ignore(controllerClosed, 'already-destroyed', { onUnexpected }), false, domain);
    assert.equal(ignore(typeErr, 'already-destroyed', { onUnexpected }), false, domain);
    assert.equal(ignore(refErr, 'already-closed', { onUnexpected }), false, domain);
    assert.equal(ignore(syntaxErr, 'enoent', { onUnexpected }), false, domain);
    assert.equal(unexpected.length, 9, `${domain} 必须对非预期错误触发回调`);
  }
});

test('未提供 onUnexpected 时非预期错误会输出 console.warn', () => {
  const warnings: unknown[][] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args);
  };
  try {
    assert.equal(srcIgnore(new TypeError('boom'), 'already-closed', { context: 'unit-test' }), false);
  } finally {
    console.warn = origWarn;
  }
  assert.equal(warnings.length, 1);
  assert.match(String(warnings[0]?.[0]), /unit-test/);
});
