import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import {
  buildShieldHtml,
  MAX_SHIELD_STEPS,
  normalizeDockAnchor,
  normalizeShieldSteps,
  redactShieldText,
  shouldShieldAnimate,
} from '../src/main/ui/input-shield-view.ts';
import { emitVisualAction } from '../src/main/browser/actions.ts';
import type { PageContext, VisualActionEvent } from '../src/main/browser/ctx.ts';

test('shouldShieldAnimate：仅在挂载+可见+agent+未开启减弱动态时启用动态光效', () => {
  assert.equal(
    shouldShieldAnimate({ attached: true, visible: true, mode: 'agent', reducedMotion: false, hidden: false }),
    true,
  );
  assert.equal(shouldShieldAnimate({ attached: false, visible: true, mode: 'agent', reducedMotion: false }), false);
  assert.equal(shouldShieldAnimate({ attached: true, visible: false, mode: 'agent', reducedMotion: false }), false);
  assert.equal(shouldShieldAnimate({ attached: true, visible: true, mode: 'idle', reducedMotion: false }), false);
  assert.equal(shouldShieldAnimate({ attached: true, visible: true, mode: 'agent', reducedMotion: true }), false);
  assert.equal(
    shouldShieldAnimate({ attached: true, visible: true, mode: 'agent', reducedMotion: false, hidden: true }),
    false,
  );
});

test('normalizeDockAnchor：仅接受 bottom-center 与 top-right-compact，未知值回落 bottom-center', () => {
  assert.equal(normalizeDockAnchor('top-right-compact'), 'top-right-compact');
  assert.equal(normalizeDockAnchor('bottom-center'), 'bottom-center');
  assert.equal(normalizeDockAnchor('invalid-anchor'), 'bottom-center');
  assert.equal(normalizeDockAnchor(undefined), 'bottom-center');
});

test('redactShieldText：脱敏密码框、Bearer、API Key、敏感 URL 参数并保留正常中文操作标签', () => {
  assert.equal(redactShieldText('click("通过审核")'), 'click("通过审核")');
  assert.equal(redactShieldText('fill("密码", "hunter2")'), 'fill("密码", "[REDACTED]")');
  assert.equal(redactShieldText('password=mySecretValue'), 'password=[REDACTED]');
  assert.equal(redactShieldText('密码：998877'), '密码：[REDACTED]');
  assert.equal(redactShieldText('Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.secret'), 'Authorization: [REDACTED]');
  assert.equal(
    redactShieldText('goto https://example.com/login?token=abc123&user=alice'),
    'goto https://example.com/login?token=[REDACTED]&user=alice',
  );
  assert.equal(
    redactShieldText('goto https://ghp_secret_tok@github.com/org/repo'),
    'goto https://%5BREDACTED%5D@github.com/org/repo',
  );
  assert.equal(
    redactShieldText('goto https://alice:hunter2@example.com/app'),
    'goto https://alice:%5BREDACTED%5D@example.com/app',
  );
  assert.equal(redactShieldText('api_key=sk-test-secret'), 'api_key=[REDACTED]');
  assert.equal(redactShieldText('  hello\n\tworld  '), 'hello world');
  const long = 'x'.repeat(100);
  const truncated = redactShieldText(long, 20);
  assert.equal(truncated.length, 20);
  assert.ok(truncated.endsWith('…'));
});

test('normalizeShieldSteps：过滤非法条目、脱敏字段并仅保留最新 5 条', () => {
  const input = [
    { label: '   ', at: 1 },
    { label: 'step-1', at: 10, tone: 'info' as const },
    { label: 'step-2', detail: 'token=secret-2', at: 20, tone: 'success' as const },
    { label: 'step-3', at: 30, tone: 'warning' as const },
    { label: 'step-4', at: 40, tone: 'danger' as const },
    { label: 'step-5', at: 50, tone: 'info' as const },
    { label: 'step-6', detail: 'fill("密码", "raw-pass")', at: 60 },
  ];
  const steps = normalizeShieldSteps(input);
  assert.equal(steps.length, MAX_SHIELD_STEPS);
  assert.deepEqual(
    steps.map((s) => s.label),
    ['step-2', 'step-3', 'step-4', 'step-5', 'step-6'],
  );
  assert.equal(steps[0]?.detail, 'token=[REDACTED]');
  assert.equal(steps[0]?.tone, 'success');
  assert.equal(steps[4]?.detail, 'fill("密码", "[REDACTED]")');
  assert.equal(steps[4]?.tone, undefined);
});

test('buildShieldHtml：采用 WebGL2 空心四边物理光场、高对比深液态玻璃双形态灵动岛、避让锚点与零 XSS 写入', () => {
  const html = buildShieldHtml();
  // WebGL2 光场 + CSS 降级 + 停帧
  assert.ok(html.includes('id="shield-canvas"'));
  assert.ok(html.includes('webgl2'));
  assert.ok(html.includes('sampleDiaSpectrum'));
  assert.ok(html.includes('srgbToOklab'));
  assert.ok(html.includes('haloNoise'));
  assert.ok(html.includes('buildHollowBorderGeometry'));
  assert.ok(html.includes('cancelAnimationFrame'));
  assert.ok(html.includes('visibilitychange'));
  assert.ok(html.includes('data-renderer="webgl2"'));
  assert.ok(html.includes('id="aura"'));
  assert.ok(html.includes('id="prism-ring"'));
  assert.ok(html.includes('id="sweep"'));
  assert.ok(html.includes('id="target-box"'));
  assert.ok(html.includes('id="ripple"'));
  assert.ok(html.includes('data-phase="acting"'));
  assert.ok(html.includes('data-stale="false"'));
  assert.ok(html.includes('prefers-reduced-motion: reduce'));
  assert.ok(html.includes('__warrenShieldStats'));

  // 高对比深液态玻璃材质（兼容深/浅色网页）
  assert.ok(html.includes('--hud-fg: #f8fafc;'));
  assert.ok(html.includes('--hud-accent: #93c5fd;'));
  assert.ok(html.includes('--hud-muted: #cbd5e1;'));
  assert.ok(html.includes('body[data-theme="light"]'));
  assert.ok(!html.includes('--hud-bg: rgba(255, 255, 255'));
  assert.ok(html.includes('white-space: nowrap'));
  assert.ok(html.includes('flex-shrink: 0'));

  // 双形态灵动岛与底部检查器避让锚点
  assert.ok(html.includes('id="island-wrap"'));
  assert.ok(html.includes('id="island-drawer"'));
  assert.ok(html.includes('id="chip-toggle"'));
  assert.ok(html.includes('id="drawer-steps"'));
  assert.ok(html.includes('id="drawer-collapse-btn"'));
  assert.ok(html.includes('data-anchor="bottom-center"'));
  assert.ok(html.includes('body[data-anchor="top-right-compact"]'));
  assert.ok(html.includes('warren-action://open-inspector'));
  assert.ok(html.includes('warren-action://takeover'));
  assert.ok(html.includes('warren-action://finish'));
  assert.ok(html.includes('点击「接管」可暂停'));
  assert.ok(!html.includes('点击顶栏「接管」可暂停'));

  // 安全铁律：杜绝 innerHTML / outerHTML / insertAdjacentHTML 动态注入
  assert.ok(!html.includes('innerHTML'));
  assert.ok(!html.includes('outerHTML'));
  assert.ok(!html.includes('insertAdjacentHTML'));
  assert.ok(html.includes('textContent'));
});

test('buildShieldHtml 内联 sanitizeText 与主进程脱敏对齐（含单用户名 token、user:pass 与敏感 query）', () => {
  const html = buildShieldHtml();
  const start = html.indexOf('const URL_RE =');
  const end = html.indexOf('const state = {');
  assert.ok(start > 0 && end > start, '应能提取内联 sanitizeText 定义');
  const snippet = `${html.slice(start, end)}\nsanitizeText;`;
  const sanitizeText = vm.runInNewContext(snippet, { URL }) as (raw: string, maxLen?: number) => string;

  assert.equal(
    sanitizeText('goto https://tok_secret@host.test/dashboard'),
    'goto https://%5BREDACTED%5D@host.test/dashboard',
  );
  assert.equal(
    sanitizeText('goto https://alice:hunter2@host.test/path?token=sec123&x-api-key=k1&ok=1', 200),
    'goto https://alice:%5BREDACTED%5D@host.test/path?token=[REDACTED]&x-api-key=[REDACTED]&ok=1',
  );
  assert.equal(
    sanitizeText('proxy socks5://ghp_only_token@127.0.0.1:1080'),
    'proxy socks5://%5BREDACTED%5D@127.0.0.1:1080',
  );
  assert.equal(sanitizeText('fill("密码", "raw-secret")'), 'fill("密码", "[REDACTED]")');
  assert.equal(sanitizeText('Authorization: Bearer eyJabc.secret'), 'Authorization: [REDACTED]');
  assert.equal(sanitizeText('click("提交订单")'), 'click("提交订单")');
});

void test('buildShieldHtml：锁定主题 CSS 变量注入、接管/结束/轨迹交互脚本完整性与非法数据防御', () => {
  const html = buildShieldHtml();
  // CSS 变量完整覆盖深/浅/stale 状态
  for (const cssVar of [
    '--hud-bg:',
    '--hud-panel-bg:',
    '--hud-border:',
    '--hud-fg:',
    '--hud-accent:',
    '--hud-muted:',
    '--hud-dim:',
    '--hud-shadow:',
    '--orb-grad:',
    '--orb-core:',
    '--btn-takeover-bg:',
    '--btn-finish-bg:',
    '--btn-trace-bg:',
  ]) {
    assert.ok(html.includes(cssVar), `缺少主题 CSS 变量 ${cssVar}`);
  }
  assert.ok(html.includes('body[data-stale="true"]'));

  // 内联脚本提取与语法合法性校验（确保拆分后零模板注入 / 零语法破坏）
  const scriptMatches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.equal(scriptMatches.length, 1, '应有且仅有 1 个内联脚本块');
  const scriptSource = scriptMatches[0]![1]!;
  assert.doesNotThrow(() => new vm.Script(scriptSource), '内联脚本必须可被 V8 无误解析');

  // 接管/结束/折叠/避让/ESC 交互钩子完整性
  for (const token of [
    "chipToggle.addEventListener('click'",
    "drawerCollapseBtn.addEventListener('click'",
    "catchEl.addEventListener('pointerdown'",
    'window.__warrenShieldState =',
    'window.__warrenShieldAction =',
    'window.__warrenShieldClearTraces =',
    'window.__warrenShieldStats =',
    "nudgeTakeover.classList.remove('hidden')",
    "nudgeFinish.classList.remove('hidden')",
    "event.key === 'Escape'",
    'const MAX_STEPS = 5;',
  ]) {
    assert.ok(scriptSource.includes(token), `交互脚本缺少关键契约: ${token}`);
  }
  // 杜绝未插值模板变量泄露
  assert.ok(!html.includes('${'), 'HTML 输出不应包含未求值的模板插值占位符');
  assert.ok(!html.includes('document.write'), '禁止使用 document.write');
});

void test('redactShieldText 与 normalizeShieldSteps：非字符串、控制字符、非法时间戳与极端截断边界', () => {
  assert.equal(redactShieldText(undefined), '');
  assert.equal(redactShieldText(''), '');
  assert.equal(redactShieldText('   \x00\x07\x1f\x7f   '), '');
  assert.equal(redactShieldText('a\x00b\x7fc'), 'a b c');
  assert.equal(redactShieldText('abcdef', 0), '');
  assert.equal(redactShieldText('abcdef', 1), 'a');
  assert.equal(redactShieldText('Set-Cookie: sid=abc123'), 'Set-Cookie: [REDACTED]');
  assert.equal(redactShieldText('Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig'), 'Bearer [REDACTED]');

  assert.deepEqual(normalizeShieldSteps(undefined), []);
  assert.deepEqual(normalizeShieldSteps([{ label: 'ok', at: 1 }], 0), []);
  const sanitized = normalizeShieldSteps([
    null as unknown as { label: string; at: number },
    { label: 'bad-time', at: Number.NaN, tone: 'invalid' as 'info' },
    { label: 'neg-time', at: -5, detail: '   ' },
    { label: 'float-time', at: 123.9, detail: 'ok-detail', tone: 'danger' },
  ]);
  assert.deepEqual(sanitized, [
    { label: 'bad-time', at: 0 },
    { label: 'neg-time', at: 0 },
    { label: 'float-time', at: 123, detail: 'ok-detail', tone: 'danger' },
  ]);
});

void test('computeTagPosition：顶边目标自动翻至框下且零重叠，右边缘右对齐不越界', () => {
  const html = buildShieldHtml();
  const start = html.indexOf('const computeTagPosition =');
  const end = html.indexOf("chipToggle.addEventListener('click'");
  assert.ok(start > 0 && end > start, '应能提取 computeTagPosition 定义');
  const fnSrc = html.slice(start, end);
  const sandbox = {
    window: { innerWidth: 1200, innerHeight: 800 },
    state: { showControlPill: true, dockAnchor: 'bottom-center' },
  };
  const computeTagPosition = vm.runInNewContext(`${fnSrc}\ncomputeTagPosition;`, sandbox) as (
    rx: number,
    ry: number,
    rw: number,
    rh: number,
    tagW: number,
    tagH: number,
  ) => { left: number; top: number };

  // 顶部右侧按钮（类似 Promote Canary）：上方不足 22+6+8=36px，必须自动翻到框下方且右对齐不越界
  const topRight = computeTagPosition(1040, 22, 130, 38, 160, 22);
  assert.ok(topRight.top >= 22 + 38 + 6, `顶边目标标签应翻到框下且无重叠，实际 top=${topRight.top}`);
  assert.ok(topRight.left + 160 <= 1200 - 8, `右边缘标签不得溢出视口，实际 left=${topRight.left}`);

  // 中部目标：优先放在框上方且留 6px 间距，不压框上边
  const mid = computeTagPosition(300, 260, 140, 36, 130, 22);
  assert.equal(mid.top, 260 - 6 - 22);
  assert.equal(mid.left, 300);
});

void test('emitVisualAction：统一乘以页面 zoom 与模拟视口 scale，并支持扩展动作类型', () => {
  const emitted: VisualActionEvent[] = [];
  const fakeCtx = {
    wc: { getZoomFactor: () => 1.25 },
    getVisualScale: () => 0.5,
    onVisualAction: (action: VisualActionEvent) => emitted.push(action),
  } as unknown as PageContext;

  emitVisualAction(fakeCtx, 'dblclick', 200, 100, { x: 160, y: 80, width: 80, height: 40 }, 'Promote Canary');
  assert.equal(emitted.length, 1);
  assert.deepEqual(emitted[0], {
    kind: 'dblclick',
    x: 125,
    y: 63,
    rect: { x: 100, y: 50, width: 50, height: 25 },
    label: 'Promote Canary',
  });
});
