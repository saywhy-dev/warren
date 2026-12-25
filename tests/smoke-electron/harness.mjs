import { existsSync, lstatSync, mkdirSync, mkdtempSync, readlinkSync, realpathSync, rmSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_WATCHDOG_MS = 90_000;
const MAX_SUBMIT_BODY_BYTES = 64 * 1024;
const MAX_DELAY_MS = 15_000;

function tryLstat(targetPath) {
  try {
    return lstatSync(targetPath);
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return null;
    throw err;
  }
}

function canonicalizePath(targetPath, seen = new Set()) {
  const resolved = path.resolve(targetPath);
  const missingSegments = [];
  let cursor = resolved;
  while (true) {
    const stat = tryLstat(cursor);
    if (stat) {
      if (stat.isSymbolicLink() && !existsSync(cursor)) {
        if (seen.has(cursor)) {
          throw new Error(`检测到循环符号链接：${cursor}`);
        }
        seen.add(cursor);
        const linkTarget = path.resolve(path.dirname(cursor), readlinkSync(cursor));
        return canonicalizePath(path.join(linkTarget, ...missingSegments), seen);
      }
      if (existsSync(cursor)) {
        return path.join(realpathSync(cursor), ...missingSegments);
      }
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    missingSegments.unshift(path.basename(cursor));
    cursor = parent;
  }
  return path.join(cursor, ...missingSegments);
}

function isSameOrInside(candidate, base) {
  const rel = path.relative(base, candidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * 硬断言隔离目录绝不触碰宿主机真实 `~/.warren`（含符号链接、子目录与包含它的父目录）。
 */
export function assertIsolatedWarrenHome(candidate) {
  if (typeof candidate !== 'string' || !candidate.trim()) {
    throw new Error('隔离 WARREN_HOME 必须是非空路径');
  }
  const realHomeDefault = canonicalizePath(path.join(os.homedir(), '.warren'));
  const rawHomeDefault = path.resolve(os.homedir(), '.warren');
  const resolvedCandidate = path.resolve(candidate);
  const realCandidate = canonicalizePath(candidate);

  if (
    isSameOrInside(resolvedCandidate, rawHomeDefault) ||
    isSameOrInside(realCandidate, realHomeDefault) ||
    isSameOrInside(rawHomeDefault, resolvedCandidate) ||
    isSameOrInside(realHomeDefault, realCandidate)
  ) {
    throw new Error(`拒绝使用宿主机真实数据目录作为冒烟 WARREN_HOME：${resolvedCandidate}`);
  }
  return realCandidate;
}

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function readRequestBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(Object.assign(new Error('请求体超过大小限制'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function parseSubmittedFieldNames(contentType, rawBody) {
  if (!rawBody) return [];
  if (contentType.includes('application/json')) {
    try {
      const parsed = JSON.parse(rawBody);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? Object.keys(parsed) : [];
    } catch {
      return [];
    }
  }
  if (contentType.includes('application/x-www-form-urlencoded')) {
    return [...new Set([...new URLSearchParams(rawBody).keys()])];
  }
  return [];
}

function renderPersonHtml(reloadCount) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>Person Space Fixture</title>
  <style>
    body { margin: 0; font-family: system-ui, sans-serif; background: #fff5f5; color: #1f2937; padding: 24px; }
    .space-banner { width: 100%; height: 56px; background: #dc2626; color: #ffffff; border-radius: 8px; display: flex; align-items: center; padding: 0 16px; font-weight: 700; box-sizing: border-box; }
    .panel { margin-top: 16px; display: grid; gap: 12px; max-width: 520px; }
    textarea { width: 100%; min-height: 96px; padding: 8px; box-sizing: border-box; }
  </style>
</head>
<body data-space="person">
  <div id="person-banner" class="space-banner">PERSON SPACE · #dc2626</div>
  <main class="panel">
    <p>Reload count: <strong id="reload-count">${reloadCount}</strong></p>
    <div>
      <button id="person-action-btn" type="button">Person Action</button>
      <span id="person-click-count">0</span>
    </div>
    <label for="draft-note">草稿备忘</label>
    <textarea id="draft-note" name="draftNote" placeholder="在此输入未提交草稿"></textarea>
  </main>
  <script>
    (() => {
      let clicks = 0;
      const btn = document.getElementById('person-action-btn');
      const out = document.getElementById('person-click-count');
      btn?.addEventListener('click', () => {
        clicks += 1;
        if (out) out.textContent = String(clicks);
      });
    })();
  </script>
</body>
</html>`;
}

function renderAgentHtml(reloadCount, submitCount) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>Agent Space Fixture</title>
  <style>
    body { margin: 0; font-family: system-ui, sans-serif; background: #eff6ff; color: #1e293b; padding: 24px; }
    .space-banner { width: 100%; height: 56px; background: #2563eb; color: #ffffff; border-radius: 8px; display: flex; align-items: center; padding: 0 16px; font-weight: 700; box-sizing: border-box; }
    .panel { margin-top: 16px; display: grid; gap: 12px; max-width: 520px; }
  </style>
</head>
<body data-space="agent">
  <div id="agent-banner" class="space-banner">AGENT SPACE · #2563eb</div>
  <main class="panel">
    <p>Agent reload count: <strong id="agent-reload-count">${reloadCount}</strong></p>
    <p>Submit count: <strong id="agent-submit-count">${submitCount}</strong></p>
    <div>
      <button id="agent-action-btn" type="button">Agent Action</button>
      <span id="agent-click-count">0</span>
    </div>
    <form id="agent-form" method="post" action="/submit">
      <label for="agent-task-input">任务标记</label>
      <input id="agent-task-input" name="task" type="text" value="smoke-check" />
      <button id="agent-submit-btn" type="submit">提交</button>
    </form>
  </main>
  <script>
    (() => {
      let clicks = 0;
      const btn = document.getElementById('agent-action-btn');
      const out = document.getElementById('agent-click-count');
      btn?.addEventListener('click', () => {
        clicks += 1;
        if (out) out.textContent = String(clicks);
      });
    })();
  </script>
</body>
</html>`;
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(body);
}

/**
 * 启动本地 `127.0.0.1:0` 双空间确定性靶场 HTTP Server（零外部网络依赖）。
 * 仅记录提交次数、字段名与字节长度，绝不采集表单明文或凭据值。
 */
export async function createDualSpaceFixtureServer() {
  let personReloadCount = 0;
  let agentReloadCount = 0;
  /** @type {Array<{ seq: number; at: string; byteLength: number; fields: string[] }>} */
  const submissions = [];
  const sockets = new Set();
  const delayTimers = new Set();

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const method = (req.method ?? 'GET').toUpperCase();

    if (method === 'GET' && reqUrl.pathname === '/person') {
      personReloadCount += 1;
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(renderPersonHtml(personReloadCount));
      return;
    }

    if (method === 'GET' && reqUrl.pathname === '/agent') {
      agentReloadCount += 1;
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(renderAgentHtml(agentReloadCount, submissions.length));
      return;
    }

    if (method === 'POST' && reqUrl.pathname === '/submit') {
      try {
        const rawBody = await readRequestBody(req, MAX_SUBMIT_BODY_BYTES);
        const contentType = String(req.headers['content-type'] ?? '');
        const entry = {
          seq: submissions.length + 1,
          at: new Date().toISOString(),
          byteLength: Buffer.byteLength(rawBody, 'utf8'),
          fields: parseSubmittedFieldNames(contentType, rawBody),
        };
        submissions.push(entry);
        sendJson(res, 200, {
          ok: true,
          submitCount: submissions.length,
          personReloadCount,
          agentReloadCount,
          entry,
        });
      } catch (err) {
        const statusCode =
          typeof err === 'object' && err !== null && 'statusCode' in err ? Number(err.statusCode) : 400;
        sendJson(res, statusCode, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (method === 'GET' && reqUrl.pathname === '/stats') {
      sendJson(res, 200, {
        personReloadCount,
        agentReloadCount,
        submitCount: submissions.length,
        submissions,
      });
      return;
    }

    if (method === 'GET' && reqUrl.pathname === '/delayed') {
      const requested = Number(reqUrl.searchParams.get('ms') ?? '50');
      const delayMs = Number.isFinite(requested) ? Math.min(Math.max(0, Math.round(requested)), MAX_DELAY_MS) : 50;
      const timer = setTimeout(() => {
        delayTimers.delete(timer);
        if (res.writableEnded || res.destroyed) return;
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(
          `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8" /><title>Delayed Fixture</title></head><body><p>delayed ${escapeHtml(delayMs)}ms</p></body></html>`,
        );
      }, delayMs);
      delayTimers.add(timer);
      res.once('close', () => {
        if (delayTimers.has(timer)) {
          clearTimeout(timer);
          delayTimers.delete(timer);
        }
      });
      return;
    }

    sendJson(res, 404, { ok: false, error: `未知靶场路由：${method} ${reqUrl.pathname}` });
  });

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve(undefined);
    });
  });

  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('靶场 HTTP 服务未拿到有效 TCP 端口');
  }
  const baseUrl = `http://127.0.0.1:${address.port}`;

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    for (const timer of delayTimers) clearTimeout(timer);
    delayTimers.clear();
    for (const socket of sockets) {
      socket.destroy();
    }
    sockets.clear();
    await new Promise((resolve) => server.close(() => resolve(undefined)));
  };

  return {
    server,
    port: address.port,
    baseUrl,
    urls: {
      person: `${baseUrl}/person`,
      agent: `${baseUrl}/agent`,
      submit: `${baseUrl}/submit`,
      stats: `${baseUrl}/stats`,
      delayed: `${baseUrl}/delayed`,
    },
    resetStats() {
      personReloadCount = 0;
      agentReloadCount = 0;
      submissions.length = 0;
    },
    close,
  };
}

function killChildSync(child, signal = 'SIGTERM') {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform !== 'win32' && typeof child.pid === 'number' && child.pid > 0) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // 子进程不是进程组长或已退出时，回退仅向主 PID 发信号
    }
  }
  try {
    child.kill(signal);
  } catch {
    // 进程可能已退出
  }
}

/**
 * 创建强隔离冒烟测试底座：
 * - 强制在 `os.tmpdir()`（或经安全断言的自定义隔离路径）分配 `WARREN_HOME`；
 * - 硬拒绝宿主机真实 `~/.warren`；
 * - 启动双空间动态端口靶场 HTTP Server；
 * - 内置 `watchdogMs` 超时自杀器，并在 `close()` / 退出时清理子进程、端口与临时目录。
 */
export async function createIsolatedHarness(options = {}) {
  const watchdogMs = options.watchdogMs ?? DEFAULT_WATCHDOG_MS;
  const keepTempDir = Boolean(options.keepTempDir);
  const prefix = options.prefix ?? 'warren-smoke-';

  let warrenHome;
  if (options.warrenHome !== undefined) {
    warrenHome = assertIsolatedWarrenHome(options.warrenHome);
    mkdirSync(warrenHome, { recursive: true });
  } else {
    warrenHome = assertIsolatedWarrenHome(mkdtempSync(path.join(os.tmpdir(), prefix)));
  }

  let fixture;
  try {
    fixture = await createDualSpaceFixtureServer();
  } catch (error) {
    if (!keepTempDir) {
      rmSync(warrenHome, { recursive: true, force: true });
    }
    throw error;
  }

  const trackedChildren = new Set();
  let closed = false;

  const cleanupDirSync = () => {
    if (keepTempDir) return;
    try {
      rmSync(warrenHome, { recursive: true, force: true });
    } catch {
      // 忽略清理竞争
    }
  };

  const onProcessExit = () => {
    for (const child of trackedChildren) {
      killChildSync(child, 'SIGKILL');
    }
    trackedChildren.clear();
    cleanupDirSync();
  };
  process.once('exit', onProcessExit);

  const watchdogTimer = setTimeout(() => {
    console.error(`[smoke-harness] 超过 watchdogMs=${watchdogMs}ms，强制回收子进程与临时目录并退出(124)`);
    for (const child of trackedChildren) {
      killChildSync(child, 'SIGKILL');
    }
    trackedChildren.clear();
    void fixture.close().finally(() => {
      cleanupDirSync();
      process.exit(124);
    });
  }, watchdogMs);
  watchdogTimer.unref?.();

  const trackChild = (child) => {
    trackedChildren.add(child);
    child.once('exit', () => trackedChildren.delete(child));
    return child;
  };

  const close = async () => {
    if (closed) return;
    closed = true;
    clearTimeout(watchdogTimer);
    process.off('exit', onProcessExit);

    const pendingKills = [...trackedChildren].map(async (child) => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      await new Promise((resolve) => {
        let settled = false;
        let finalTimer;
        const done = () => {
          if (settled) return;
          settled = true;
          clearTimeout(forceTimer);
          clearTimeout(finalTimer);
          resolve(undefined);
        };
        const forceTimer = setTimeout(() => {
          killChildSync(child, 'SIGKILL');
          finalTimer = setTimeout(done, 1000);
          finalTimer.unref?.();
        }, 2000);
        forceTimer.unref?.();
        child.once('exit', done);
        killChildSync(child, 'SIGTERM');
      });
    });
    await Promise.all(pendingKills);
    trackedChildren.clear();

    await fixture.close();
    cleanupDirSync();
  };

  return {
    warrenHome,
    fixtureUrl: fixture.baseUrl,
    port: fixture.port,
    urls: fixture.urls,
    server: fixture.server,
    env: {
      WARREN_HOME: warrenHome,
    },
    trackChild,
    resetStats: fixture.resetStats,
    close,
  };
}
