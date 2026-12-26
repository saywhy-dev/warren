/**
 * 套件 B（`com.warren.whistle@0.3.2` 90+ 8 项真机验收）辅助模块。
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { readStartingRecord } from '../../plugins/whistle/lib/lan-guard.mjs';
import { createExportHarDialog } from '../../plugins/whistle/ui/export-har-dialog.js';
import { registerTrackedPid, registerTrackedPort, REPO_ROOT } from './e2e-harness.mjs';

export function createCheck() {
  const state = {
    assertions: 0,
    passedScenarios: /** @type {string[]} */ ([]),
    spawnedPids: new Set(),
    ports: new Set(),
  };
  return {
    state,
    equal(a, b, msg) {
      state.assertions += 1;
      assert.equal(a, b, msg);
    },
    ok(v, msg) {
      state.assertions += 1;
      assert.ok(v, msg);
    },
    mark(id) {
      state.passedScenarios.push(id);
    },
    trackPid(pid) {
      if (Number.isInteger(pid) && pid > 0) {
        state.spawnedPids.add(pid);
        registerTrackedPid(pid);
      }
    },
    trackPort(port) {
      if (Number.isInteger(port) && port > 0) {
        state.ports.add(port);
        registerTrackedPort(port);
      }
    },
  };
}

function encodeWsTextFrame(text) {
  const payload = Buffer.from(text, 'utf8');
  if (payload.length < 126) {
    return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  }
  const header = Buffer.alloc(4);
  header[0] = 0x81;
  header[1] = 126;
  header.writeUInt16BE(payload.length, 2);
  return Buffer.concat([header, payload]);
}

function handleWsUpgrade(req, socket) {
  const key = String(req.headers['sec-websocket-key'] || '');
  if (!key) {
    socket.destroy();
    return;
  }
  const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
  socket.write(
    [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '\r\n',
    ].join('\r\n'),
  );
  // 立即回推一帧包含秘密字段的 WS 鉴权帧，验证 Whistle Agent `frames` 全量脱敏
  socket.write(encodeWsTextFrame(JSON.stringify({ type: 'auth_ack', auth: '[REDACTED]-ws-raw' })));
  socket.on('data', () => {});
  socket.on('error', () => {});
}

export function startTargetServer(check) {
  return new Promise((resolve, reject) => {
    const bigPayload = 'X'.repeat(50 * 1024);
    const openSockets = new Set();
    const server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
      if (reqUrl.pathname === '/big') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, pad: bigPayload }));
        return;
      }
      if (reqUrl.pathname === '/patch-target') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, from: 'origin' }));
        return;
      }
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json', 'x-target': 'e2e' });
        res.end(
          JSON.stringify({
            ok: true,
            path: reqUrl.pathname,
            echoPassword: Buffer.concat(chunks).toString('utf8').includes('form-raw') ? '[REDACTED]-form-raw' : 'none',
          }),
        );
      });
    });
    server.on('connection', (sock) => {
      openSockets.add(sock);
      sock.once('close', () => openSockets.delete(sock));
    });
    server.on('upgrade', (req, sock) => {
      openSockets.add(sock);
      sock.once('close', () => openSockets.delete(sock));
      handleWsUpgrade(req, sock);
    });
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('invalid target address'));
        return;
      }
      check.trackPort(addr.port);
      resolve({
        port: addr.port,
        url: `http://127.0.0.1:${addr.port}`,
        close: () =>
          new Promise((r) => {
            for (const sock of openSockets) sock.destroy();
            openSockets.clear();
            server.closeAllConnections?.();
            server.close(() => r(undefined));
          }),
      });
    });
  });
}

export function unpackWhistlePlugin(destDir) {
  const tgz = path.join(REPO_ROOT, 'build', 'official-plugins', 'com.warren.whistle-0.3.2.tgz');
  mkdirSync(destDir, { recursive: true });
  execFileSync('tar', ['-xzf', tgz, '-C', destDir, '--strip-components=1']);
  return destDir;
}

export function lsofListenLines(port) {
  try {
    const out = execFileSync('/usr/sbin/lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN'], { encoding: 'utf8' });
    return out
      .split('\n')
      .slice(1)
      .map((l) => l.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

export function psCommandOf(pid) {
  try {
    return execFileSync('/bin/ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' }).trim();
  } catch {
    return '';
  }
}

export function findPidsMatching(storage) {
  try {
    const out = execFileSync('/bin/ps', ['-axo', 'pid=,ppid=,command='], { encoding: 'utf8' });
    const enc = encodeURIComponent(storage);
    const hits = [];
    for (const raw of out.split('\n')) {
      const m = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(raw);
      if (!m) continue;
      const pid = Number(m[1]);
      const ppid = Number(m[2]);
      const cmd = m[3];
      if (pid === process.pid) continue;
      const matchedStorage =
        cmd.includes(`#${storage}#`) ||
        cmd.includes(`%23${storage}%23`) ||
        cmd.includes(`"storage":"${storage}"`) ||
        cmd.includes(`%22storage%22%3A%22${enc}%22`) ||
        new RegExp(`(?:^|\\s)(?:-S|--storage)(?:=|\\s+)${storage}(?:\\s|$)`).test(cmd);
      if (matchedStorage && /(?:whistle|starting|bootstrap\.js|pfork)/i.test(cmd)) {
        hits.push({ pid, ppid, isPfork: /pfork(?:\/|\\)lib(?:\/|\\)main/i.test(cmd), cmd });
      }
    }
    return hits;
  } catch {
    return [];
  }
}

export function findNonLoopbackIpv4() {
  const ifaces = os.networkInterfaces();
  for (const list of Object.values(ifaces)) {
    if (!Array.isArray(list)) continue;
    for (const info of list) {
      if (info && info.family === 'IPv4' && !info.internal && info.address) {
        return info.address;
      }
    }
  }
  return '';
}

export function rawHttpRequest({ host, port, path: reqPath, headers = {} }) {
  return new Promise((resolve) => {
    const req = http.request({ host, port, path: reqPath, method: 'GET', headers, timeout: 3_000 }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('timeout', () => {
      req.destroy();
      resolve({ status: 0, body: 'timeout' });
    });
    req.on('error', (err) => resolve({ status: 0, body: err.message }));
    req.end();
  });
}

export function findStartingRecordFile(whistleRoot, storage) {
  const dir = path.join(whistleRoot, '.startingAppData');
  for (const name of [`#${storage}#`, `%23${storage}%23`]) {
    const file = path.join(dir, name);
    if (existsSync(file)) return file;
  }
  return '';
}

export function recordInstancePid(whistleRoot, storage, port, check) {
  const rec = readStartingRecord(whistleRoot, storage, port);
  if (rec?.pid) check.trackPid(Number(rec.pid));
  for (const row of findPidsMatching(storage)) {
    check.trackPid(row.pid);
  }
  return Number(rec?.pid || 0);
}

export async function waitLsofLines(port, timeoutMs = 4_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const lines = lsofListenLines(port);
    if (lines.length > 0) return lines;
    await new Promise((r) => setTimeout(r, 80));
  }
  return [];
}

export async function unwrapErr(promise) {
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

export function whistleDataRoot(coreDir) {
  return path.join(coreDir, 'plugin-data', 'com.warren.whistle', 'whistle');
}

export function makeManagerStub(store, factory) {
  return /** @type {import('../../src/main/environments.ts').EnvironmentManager} */ (
    /** @type {unknown} */ ({
      list: () => store.list(),
      get: (id) => store.get(id),
      update: (id, patch) => store.update(id, patch),
      updateByPlugin: (id, pluginId, patch) => store.updateByPlugin(id, pluginId, patch),
      syncSessionNetwork: (id) => factory.syncSessionNetwork(id),
      revertPluginManagedConfigs: (pluginId, ids) => store.revertPluginManagedConfigs(pluginId, ids),
      memoryInputs: () => ({ environments: [], shellProcesses: [] }),
    })
  );
}

function walkVNodes(node, visit) {
  if (!node || typeof node !== 'object') return;
  visit(node);
  const children = Array.isArray(node.children) ? node.children : [];
  for (const ch of children) walkVNodes(ch, visit);
}

/** 验证 `ExportHarDialog` 默认渲染不可折叠红色风险警告且默认未勾选脱敏（明文 `includeSensitive: true`）。 */
export function verifyExportHarDialogContract(check) {
  const h = (type, props, ...children) => ({ type, props: props || {}, children });
  const stub = (name) => name;
  const { ExportHarDialog } = createExportHarDialog({
    h,
    Button: stub('Button'),
    Dialog: stub('Dialog'),
    DialogContent: stub('DialogContent'),
    DialogDescription: stub('DialogDescription'),
    DialogFooter: stub('DialogFooter'),
    DialogHeader: stub('DialogHeader'),
    DialogTitle: stub('DialogTitle'),
    Field: stub('Field'),
    FieldLabel: stub('FieldLabel'),
    Icon: stub('Icon'),
    Input: stub('Input'),
    isImeEvent: () => false,
  });

  const treePlain = ExportHarDialog({
    open: true,
    onOpenChange: () => {},
    exportDir: '/tmp/user-export',
    setExportDir: () => {},
    redactedOnly: false,
    setRedactedOnly: () => {},
    busy: false,
    onConfirm: () => {},
  });

  let alertNode = /** @type {{ props?: Record<string, unknown> } | null} */ (null);
  let toggleNode = /** @type {{ props?: Record<string, unknown> } | null} */ (null);
  let submitLabel = '';
  walkVNodes(treePlain, (n) => {
    if (n.props?.['data-slot'] === 'whistle-export-plaintext-warning') alertNode = n;
    if (n.props?.['data-slot'] === 'whistle-export-redact-toggle') toggleNode = n;
    if (n.type === 'Button' && n.props?.variant === 'destructive') {
      submitLabel = n.children.join('');
    }
  });
  check.ok(Boolean(alertNode), 'ExportHarDialog 必须渲染 whistle-export-plaintext-warning');
  check.equal(alertNode?.props?.role, 'alert', '红色警告横幅必须带 role="alert"');
  check.equal(toggleNode?.props?.checked, false, '默认必须未勾选仅导出脱敏（默认原始明文）');
  check.ok(submitLabel.includes('明文'), '默认主按钮应明确标注原始明文 HAR');

  const treeRedacted = ExportHarDialog({
    open: true,
    onOpenChange: () => {},
    exportDir: '/tmp/user-export',
    setExportDir: () => {},
    redactedOnly: true,
    setRedactedOnly: () => {},
    busy: false,
    onConfirm: () => {},
  });
  let redactedSubmit = '';
  walkVNodes(treeRedacted, (n) => {
    if (n.type === 'Button' && n.props?.variant === 'default') {
      redactedSubmit = n.children.join('');
    }
  });
  check.ok(redactedSubmit.includes('脱敏'), '勾选脱敏开关后按钮文案应切换为脱敏 HAR');
}
