import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { assertIsolatedWarrenHome, createIsolatedHarness } from './smoke-electron/harness.mjs';

function canConnectPort(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    const done = (connected: boolean) => {
      socket.destroy();
      resolve(connected);
    };
    socket.setTimeout(300, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

test('harness 硬断言拒绝宿主机真实 ~/.warren、其子目录与父目录', async () => {
  const realWarrenHome = path.join(os.homedir(), '.warren');
  const subDir = path.join(realWarrenHome, 'smoke-should-never-exist');

  assert.throws(() => assertIsolatedWarrenHome(realWarrenHome), /拒绝使用宿主机真实数据目录/);
  assert.throws(() => assertIsolatedWarrenHome(subDir), /拒绝使用宿主机真实数据目录/);
  assert.throws(() => assertIsolatedWarrenHome(os.homedir()), /拒绝使用宿主机真实数据目录/);
  assert.throws(() => assertIsolatedWarrenHome(''), /非空路径/);

  await assert.rejects(() => createIsolatedHarness({ warrenHome: realWarrenHome }), /拒绝使用宿主机真实数据目录/);
  await assert.rejects(() => createIsolatedHarness({ warrenHome: subDir }), /拒绝使用宿主机真实数据目录/);
  assert.equal(existsSync(subDir), false, '拒绝后不得提前创建子目录');

  const linkParent = mkdtempSync(path.join(os.tmpdir(), 'warren-smoke-link-'));
  try {
    const linkToReal = path.join(linkParent, 'warren-symlink');
    symlinkSync(realWarrenHome, linkToReal);
    assert.throws(() => assertIsolatedWarrenHome(linkToReal), /拒绝使用宿主机真实数据目录/);
    assert.throws(() => assertIsolatedWarrenHome(path.join(linkToReal, 'nested-child')), /拒绝使用宿主机真实数据目录/);
    await assert.rejects(() => createIsolatedHarness({ warrenHome: linkToReal }), /拒绝使用宿主机真实数据目录/);
  } finally {
    rmSync(linkParent, { recursive: true, force: true });
  }
});

test('双空间靶场提供差异化 /person 与 /agent 响应、准确重载/提交计数与受控 /delayed', async () => {
  const harness = await createIsolatedHarness({ watchdogMs: 15_000 });
  try {
    const person1 = await (await fetch(harness.urls.person)).text();
    const person2 = await (await fetch(harness.urls.person)).text();
    const agent1 = await (await fetch(harness.urls.agent)).text();

    assert.match(person1, /<title>Person Space Fixture<\/title>/);
    assert.match(person1, /#dc2626/);
    assert.match(person1, /id="draft-note"/);
    assert.match(person1, /id="reload-count">1</);
    assert.match(person2, /id="reload-count">2</);

    assert.match(agent1, /<title>Agent Space Fixture<\/title>/);
    assert.match(agent1, /#2563eb/);
    assert.match(agent1, /id="agent-form"/);
    assert.match(agent1, /id="agent-reload-count">1</);
    assert.notEqual(person1, agent1);

    const submit1 = await fetch(harness.urls.submit, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ step: 1, token: 'ignored-by-stats' }),
    });
    assert.equal(submit1.status, 200);
    const submit1Json = (await submit1.json()) as { ok: boolean; submitCount: number };
    assert.equal(submit1Json.ok, true);
    assert.equal(submit1Json.submitCount, 1);

    const submit2 = await fetch(harness.urls.submit, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'task=second-check',
    });
    assert.equal(submit2.status, 200);

    const stats = (await (await fetch(harness.urls.stats)).json()) as {
      personReloadCount: number;
      agentReloadCount: number;
      submitCount: number;
      submissions: Array<{ fields: string[] }>;
    };
    assert.equal(stats.personReloadCount, 2);
    assert.equal(stats.agentReloadCount, 1);
    assert.equal(stats.submitCount, 2);
    assert.deepEqual(stats.submissions[0]?.fields, ['step', 'token']);
    assert.deepEqual(stats.submissions[1]?.fields, ['task']);
    // 确认 /stats 不回传请求体明文值
    assert.equal(JSON.stringify(stats).includes('ignored-by-stats'), false);
    assert.equal(JSON.stringify(stats).includes('second-check'), false);

    const delayedStart = Date.now();
    const delayedRes = await fetch(`${harness.urls.delayed}?ms=40`);
    const delayedElapsed = Date.now() - delayedStart;
    assert.equal(delayedRes.status, 200);
    assert.match(await delayedRes.text(), /delayed 40ms/);
    assert.ok(delayedElapsed >= 30, `期望延迟至少 30ms，实际 ${delayedElapsed}ms`);
  } finally {
    await harness.close();
  }
});

test('close() 幂等且彻底清理临时目录与释放动态端口（零残留）', async () => {
  const customParent = mkdtempSync(path.join(os.tmpdir(), 'warren-smoke-check-'));
  const customHome = path.join(customParent, 'nested-home');
  let harness: Awaited<ReturnType<typeof createIsolatedHarness>> | undefined;

  try {
    harness = await createIsolatedHarness({ warrenHome: customHome, watchdogMs: 15_000 });
    const savedHome = harness.warrenHome;
    const savedPort = harness.port;

    assert.equal(existsSync(savedHome), true);
    assert.equal(await canConnectPort(savedPort), true);

    await harness.close();
    await harness.close();

    assert.equal(existsSync(savedHome), false, 'close() 后隔离 WARREN_HOME 必须已删除');
    assert.equal(await canConnectPort(savedPort), false, 'close() 后动态端口必须不可连接');
  } finally {
    await harness?.close();
    rmSync(customParent, { recursive: true, force: true });
  }
});

test('close() 对忽略 SIGTERM 的子进程超时升级 SIGKILL 后确实将其终止', async () => {
  const harness = await createIsolatedHarness({ watchdogMs: 15_000 });
  const child = spawn(
    process.execPath,
    ['-e', "process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 1000);"],
    {
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'ignore'],
    },
  );
  harness.trackChild(child);
  const pid = child.pid;
  assert.ok(typeof pid === 'number' && pid > 0, '子进程应具有有效 PID');

  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('等待子进程打印 ready 超时')), 5000);
      let output = '';
      child.stdout?.on('data', (chunk: Buffer) => {
        output += chunk.toString('utf8');
        if (output.includes('ready')) {
          clearTimeout(timer);
          resolve();
        }
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`子进程提前退出: code=${String(code)}`));
      });
    });

    await harness.close();

    assert.throws(
      () => process.kill(pid, 0),
      (err: unknown) => {
        const code = typeof err === 'object' && err !== null && 'code' in err ? String(err.code) : '';
        return code === 'ESRCH';
      },
      `close() 完成后忽略 SIGTERM 的子进程 pid=${pid} 应已终止（ESRCH）`,
    );
  } finally {
    try {
      process.kill(process.platform !== 'win32' ? -pid : pid, 'SIGKILL');
    } catch {
      // 预期已退出
    }
    await harness.close();
  }
});
