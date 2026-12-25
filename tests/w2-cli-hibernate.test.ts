import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { runCli } from '../bin/cli.mjs';
import { buildHelpText, parseCliFlags, validateCliInvocation } from '../bin/commands.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

interface RecordedCall {
  method: string;
  params: unknown;
}

function createFakeRpc(handler?: (method: string, params: unknown) => unknown) {
  const calls: RecordedCall[] = [];
  const call = async (method: string, params?: unknown) => {
    calls.push({ method, params });
    if (handler) return handler(method, params);
    return { ok: true };
  };
  return { calls, call };
}

async function captureOutput<T>(fn: () => Promise<T>): Promise<{ result: T; stdout: string; stderr: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const origWrite = process.stdout.write.bind(process.stdout);
  const origLog = console.log;
  const origErr = console.error;
  process.stdout.write = ((chunk: unknown) => {
    out.push(String(chunk));
    return true;
  }) as typeof process.stdout.write;
  console.log = (...args: unknown[]) => out.push(args.map(String).join(' ') + '\n');
  console.error = (...args: unknown[]) => err.push(args.map(String).join(' ') + '\n');
  try {
    const result = await fn();
    return { result, stdout: out.join(''), stderr: err.join('') };
  } finally {
    process.stdout.write = origWrite;
    console.log = origLog;
    console.error = origErr;
  }
}

test('F06 CLI：validateCliInvocation 放行 --discard-unsaved 并拒绝野生 flag', () => {
  assert.deepEqual(validateCliInvocation(['env', 'hibernate', 'demo', '--discard-unsaved']), {
    ok: true,
    group: 'env',
    sub: 'hibernate',
  });
  assert.deepEqual(validateCliInvocation(['env', 'hibernate', '--discard-unsaved', 'demo']), {
    ok: true,
    group: 'env',
    sub: 'hibernate',
  });
  assert.deepEqual(parseCliFlags(['env', 'hibernate', '--discard-unsaved', 'demo']), {
    flags: { 'discard-unsaved': true },
    rest: ['env', 'hibernate', 'demo'],
  });
  assert.deepEqual(validateCliInvocation(['env', 'hibernate', '--idle']), {
    ok: true,
    group: 'env',
    sub: 'hibernate',
  });

  for (const argv of [
    ['env', 'hibernate', 'demo', '--force-discard'],
    ['env', 'hibernate', 'demo', '--bogus-flag'],
    ['env', 'hibernate', 'demo', '--skip-dirty-check'],
  ]) {
    const res = validateCliInvocation(argv);
    assert.equal(res.ok, false, `野生 flag 应被拒绝: ${argv.join(' ')}`);
    assert.match(res.reason ?? '', /未知选项/);
  }
});

test('F06 CLI：env hibernate 默认不传 discardUnsaved，遇 ENV_HAS_UNSAVED_EDITS 退出非 0 并提示 --discard-unsaved', async () => {
  // 1. 默认干净环境成功
  const cleanRpc = createFakeRpc();
  const cleanRun = await captureOutput(() => runCli(['env', 'hibernate', 'demo'], { rpc: cleanRpc }));
  assert.equal(cleanRun.result, 0);
  assert.deepEqual(cleanRpc.calls, [{ method: 'env.hibernate', params: { id: 'demo' } }]);

  // 2. 含未保存编辑默认拒绝（文本模式）
  const dirtyRpc = createFakeRpc(() => {
    throw Object.assign(new Error('环境 demo 存在 1 个未保存编辑的标签'), {
      code: 'ENV_HAS_UNSAVED_EDITS',
    });
  });
  const dirtyRun = await captureOutput(() => runCli(['env', 'hibernate', 'demo'], { rpc: dirtyRpc }));
  assert.notEqual(dirtyRun.result, 0);
  assert.equal(dirtyRun.result, 1);
  assert.deepEqual(dirtyRpc.calls, [{ method: 'env.hibernate', params: { id: 'demo' } }]);
  assert.match(dirtyRun.stderr, /ENV_HAS_UNSAVED_EDITS/);
  assert.match(dirtyRun.stderr, /--discard-unsaved/);
  assert.match(dirtyRun.stderr, /warren env hibernate demo --discard-unsaved/);

  // 3. 含未保存编辑默认拒绝（--json 模式仍输出结构化错误与 --discard-unsaved 提示）
  const dirtyJsonRpc = createFakeRpc(() => {
    throw Object.assign(new Error('环境 demo 存在未提交编辑'), {
      code: 'ENV_HAS_UNSAVED_EDITS',
      details: { hint: '检测到编辑状态' },
    });
  });
  const dirtyJsonRun = await captureOutput(() => runCli(['env', 'hibernate', 'demo', '--json'], { rpc: dirtyJsonRpc }));
  assert.equal(dirtyJsonRun.result, 1);
  const parsed = JSON.parse(dirtyJsonRun.stderr) as {
    ok: boolean;
    error: { code: string; details?: { hint?: string; remedy?: string } };
  };
  assert.equal(parsed.ok, false);
  assert.equal(parsed.error.code, 'ENV_HAS_UNSAVED_EDITS');
  assert.match(parsed.error.details?.hint ?? '', /检测到编辑状态/);
  assert.match(parsed.error.details?.hint ?? '', /--discard-unsaved/);
  assert.match(parsed.error.details?.remedy ?? '', /--discard-unsaved/);

  // 4. 显式 --discard-unsaved=false 不得开启放弃未保存内容
  const falseRpc = createFakeRpc();
  const falseRun = await captureOutput(() =>
    runCli(['env', 'hibernate', 'demo', '--discard-unsaved=false'], { rpc: falseRpc }),
  );
  assert.equal(falseRun.result, 0);
  assert.deepEqual(falseRpc.calls, [{ method: 'env.hibernate', params: { id: 'demo' } }]);

  // 5. 显式传 --discard-unsaved 时准确向 RPC 透传 discardUnsaved: true 并返回 0
  const discardRpc = createFakeRpc();
  const discardRun = await captureOutput(() =>
    runCli(['env', 'hibernate', 'demo', '--discard-unsaved'], { rpc: discardRpc }),
  );
  assert.equal(discardRun.result, 0);
  assert.deepEqual(discardRpc.calls, [{ method: 'env.hibernate', params: { id: 'demo', discardUnsaved: true } }]);

  // 6. 批量 --idle 不得叠加 --discard-unsaved
  const idleRpc = createFakeRpc();
  const idleRun = await captureOutput(() => runCli(['env', 'hibernate', '--idle'], { rpc: idleRpc }));
  assert.equal(idleRun.result, 0);
  assert.deepEqual(idleRpc.calls, [{ method: 'env.hibernate', params: { idle: true } }]);

  const comboRpc = createFakeRpc();
  const comboRun = await captureOutput(() =>
    runCli(['env', 'hibernate', '--idle', '--discard-unsaved'], { rpc: comboRpc }),
  );
  assert.equal(comboRun.result, 1);
  assert.deepEqual(comboRpc.calls, []);
  assert.match(comboRun.stderr, /批量休眠始终跳过含未保存编辑的环境/);
});

test('F06 文档与帮助文案：诚实说明重载丢失未提交内容且不含无损休眠误导词', () => {
  const forbiddenPatterns = [/无损休眠/, /无损恢复/, /秒级无损/, /lossless\s+(?:hibernate|wake|restore)/i];
  const helpText = buildHelpText();
  const targets: Array<{ name: string; text: string; required: RegExp[] }> = [
    {
      name: 'bin/commands.mjs',
      text: helpText,
      required: [/重新加载/, /未提交/, /--discard-unsaved/, /hibernate --idle/],
    },
    {
      name: 'README.zh-CN.md',
      text: readFileSync(path.join(REPO_ROOT, 'README.zh-CN.md'), 'utf8'),
      required: [/重新加载/, /未提交/, /--discard-unsaved/, /Cookie \/ 会话存储/],
    },
    {
      name: 'README.md',
      text: readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8'),
      required: [/reloads pages/i, /unsaved/i, /--discard-unsaved/, /cookies\/session storage/i],
    },
    {
      name: 'skills/warren/SKILL.md',
      text: readFileSync(path.join(REPO_ROOT, 'skills', 'warren', 'SKILL.md'), 'utf8'),
      required: [/重新加载/, /未提交/, /--discard-unsaved/, /ENV_HAS_UNSAVED_EDITS/],
    },
  ];

  for (const target of targets) {
    for (const pattern of forbiddenPatterns) {
      assert.doesNotMatch(target.text, pattern, `${target.name} 不应包含误导表述: ${pattern}`);
    }
    for (const req of target.required) {
      assert.match(target.text, req, `${target.name} 缺少诚实边界说明: ${req}`);
    }
  }
});
