import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import { computeUnifiedLineDiff, diffScreenshots, diffSnapshots } from '../src/main/browser/ops/diff.ts';
import { decodePngRgba, encodePngRgba } from '../src/main/browser/png-codec.ts';
import { hasWriteSteps, parseBatchLines, summarizeNetworkDelta } from '../src/main/browser/ops/batch.ts';
import {
  executeSavedFlow,
  extractFlowCandidates,
  renderFlowUrl,
  sanitizeFlowSpec,
} from '../src/main/browser/ops/flow.ts';
import { Store } from '../src/main/store.ts';
import { closeDatabases } from '../src/main/db.ts';

test('diffSnapshots 忽略 [ref=@N] 漂移并生成干净行级统一 Diff', () => {
  const prev = {
    url: 'https://app.test/items',
    title: 'Items',
    nodes: [
      { role: 'button', name: 'Add', ref: '@1' },
      { role: 'button', name: 'Export', ref: '@2' },
    ],
  };
  const next = {
    url: 'https://app.test/items',
    title: 'Items',
    nodes: [
      { role: 'button', name: 'Banner Close', ref: '@1' },
      { role: 'button', name: 'Add', ref: '@2' },
      { role: 'button', name: 'Export', ref: '@3' },
    ],
  };
  const res = diffSnapshots(prev, next);
  assert.match(res.unifiedDiff, /^\+ - button "Banner Close"$/m);
  // ref 从 @1/@2 变成 @2/@3 的未变节点不应误报成修改行
  assert.doesNotMatch(res.unifiedDiff, /^- - button "Add"/m);
  assert.equal(computeUnifiedLineDiff('- button "A" [ref=@1]', '- button "A" [ref=@9]'), '');
});

test('diffScreenshots 纯 JS PNG 解码/编码与逐像素 RGBA 差分、差异图输出', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'warren-px-diff-'));
  try {
    const w = 4;
    const h = 4;
    const rgbaA = new Uint8Array(w * h * 4).fill(255);
    const rgbaB = new Uint8Array(w * h * 4).fill(255);
    // 修改 2 个像素为纯黑
    rgbaB[0] = 0;
    rgbaB[1] = 0;
    rgbaB[2] = 0;
    rgbaB[4] = 0;
    rgbaB[5] = 0;
    rgbaB[6] = 0;

    const bufA = encodePngRgba(w, h, rgbaA);
    const bufB = encodePngRgba(w, h, rgbaB);
    const decoded = decodePngRgba(bufB);
    assert.equal(decoded?.width, 4);
    assert.equal(decoded?.height, 4);
    assert.equal(decoded?.rgba[0], 0);

    const fileA = path.join(dir, 'a.png');
    const fileB = path.join(dir, 'b.png');
    const outDiff = path.join(dir, 'diff.png');
    await writeFile(fileA, bufA);
    await writeFile(fileB, bufB);

    const diff = await diffScreenshots(fileA, fileB, { threshold: 0.05, outputPath: outDiff });
    assert.equal(diff.match, false);
    assert.equal(diff.pixelCompared, true);
    assert.equal(diff.totalPixels, 16);
    assert.equal(diff.differentPixels, 2);
    assert.equal(diff.mismatchPercentage, 12.5);
    assert.equal(diff.diffPath, outDiff);
    assert.equal(existsSync(outDiff), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('summarizeNetworkDelta 按 SQLite 自增 id 游标增量统计，满 300 条后仍准确无漏', () => {
  const makeEntry = (id: number) => ({
    id,
    method: 'GET',
    url: `https://api.test/item/${id}`,
    status: 200,
    resourceType: 'xhr',
    at: '2026-11-26T00:00:00Z',
  });
  const before = Array.from({ length: 300 }, (_, i) => makeEntry(i + 1));
  // 模拟环形截断：保留最近 300 条（id 3..302），长度仍为 300
  const after = Array.from({ length: 300 }, (_, i) => makeEntry(i + 3));
  const delta = summarizeNetworkDelta(before, after);
  assert.deepEqual(delta, ['GET /item/301 -> 200', 'GET /item/302 -> 200']);
});

test('parseBatchLines 支持全量新动词与读写门控识别', () => {
  const steps = parseBatchLines(`
    check @1
    uncheck @2
    scroll down 400
    wait --load networkidle
    dialog accept "ok"
    find role button click
    frame main
    eval "document.title"
    screenshot --annotate /tmp/s.png
  `);
  assert.equal(steps.length, 9);
  assert.equal(hasWriteSteps(steps), true);

  const readOnly = parseBatchLines(`
    find role button text
    wait 100
    snapshot -i -u
  `);
  assert.equal(hasWriteSteps(readOnly), false);
});

test('Saved Flow 严守只读 GET 与脱敏边界，支持参数渲染、过滤投影、漂移检测与 SQLite 持久化', async () => {
  // 拒绝 POST 写请求
  assert.throws(
    () => sanitizeFlowSpec({ method: 'POST' as never, urlTemplate: 'https://api.test/orders' }),
    /仅允许只读 GET/,
  );

  // 自动剥离 Cookie / Authorization 等认证头
  const { site, spec } = sanitizeFlowSpec({
    method: 'GET',
    urlTemplate: 'https://api.test/items?q={{query}}',
    headers: {
      Accept: 'application/json',
      Cookie: 'sid=secret',
      Authorization: 'Bearer secret_token_123456',
      'X-API-Key': 'abc',
    },
    extractPath: 'data.items',
    fields: ['id', 'title', 'missingField'],
  });
  assert.equal(site, 'api.test');
  assert.deepEqual(spec.headers, { Accept: 'application/json' });

  // 参数渲染 URL 编码
  assert.equal(renderFlowUrl(spec.urlTemplate, { query: 'a b&c=1' }), 'https://api.test/items?q=a%20b%26c%3D1');
  assert.throws(() => renderFlowUrl(spec.urlTemplate, {}), /缺少必填参数/);

  // 遥测候选提取忽略非 GET 与静态资源
  const candidates = extractFlowCandidates([
    { method: 'POST', url: 'https://api.test/mutate', status: 200, resourceType: 'xhr', at: 'x' },
    { method: 'GET', url: 'https://api.test/app.js', status: 200, resourceType: 'script', at: 'x' },
    { method: 'GET', url: 'https://api.test/users?page=2&token=secret', status: 200, resourceType: 'xhr', at: 'x' },
  ]);
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0]?.suggestedTemplate, 'https://api.test/users?page={{page}}');

  // 执行过滤、投影与 schemaDrift 告警
  const dir = await mkdtemp(path.join(tmpdir(), 'warren-flow-db-'));
  try {
    const store = new Store(dir);
    await store.load();
    const saved = store.saveFlow('search-items', site, spec, 'agent');
    assert.equal(store.getSavedFlow('search-items')?.site, 'api.test');
    assert.equal(store.listSavedFlows().length, 1);

    const runRes = await executeSavedFlow(
      saved,
      async (url) => ({
        ok: true,
        status: 200,
        statusText: 'OK',
        url,
        headers: {},
        body: JSON.stringify({
          data: {
            items: [
              { id: 1, title: 'Alpha', status: 'open' },
              { id: 2, title: 'Beta', status: 'closed' },
            ],
          },
        }),
      }),
      { params: { query: 'test' }, where: { status: 'open' }, limit: 10 },
    );
    assert.equal(runRes.count, 1);
    assert.deepEqual(runRes.rows, [{ id: 1, title: 'Alpha', missingField: undefined }]);
    assert.deepEqual(runRes.schemaDrift?.missingFields, ['missingField']);

    assert.equal(store.removeSavedFlow('search-items'), true);
    assert.equal(store.getSavedFlow('search-items'), undefined);
  } finally {
    closeDatabases();
    await rm(dir, { recursive: true, force: true });
  }
});

void test('finalizeActionDelta 与 buildHierarchicalAxNodes 锁死变化回执与 AX 树缩进/剪枝/合并语义', async () => {
  const { finalizeActionDelta } = await import('../src/main/browser/ops/action-delta.ts');
  const { buildHierarchicalAxNodes } = await import('../src/main/browser/ax-tree.ts');

  const delta = await finalizeActionDelta(
    {
      client: {
        currentUrl: () => 'https://app.test/next',
        title: async () => 'Next',
        snapshot: async () => [],
        snapshotWithRefs: async () => [
          { role: 'dialog', name: 'Confirm', ref: '@1' },
          { role: 'button', name: 'Proceed', ref: '@2' },
        ],
        smartSettle: async () => {},
        evaluate: async () => 'Confirm dialog opened',
        consumeHealedRefs: () => [{ ref: '@2', role: 'button', name: 'Proceed', reason: 'unique-role-name' }],
        peekUnhandledSideEffects: () => ({}),
      },
      scopeKey: 'test-scope-delta',
      networkEntries: () => [
        { id: 1, method: 'POST', url: 'https://app.test/api/go', status: 200, resourceType: 'xhr', at: 'x' },
      ],
      resolveContextHints: () => ({
        siteNotes: [{ site: 'app.test', content: 'note', updatedBy: 'human', updatedAt: 'x' }],
      }),
      recordLoopProbe: () => 'loop-warn',
    },
    {
      beforeSnap: { url: 'https://app.test/start', title: 'Start', nodes: [] },
      beforeNet: [],
      beforeLastNetId: 0,
      startedAt: Date.now(),
    },
  );
  assert.equal(delta.changed, true);
  assert.equal(delta.urlChanged, true);
  assert.match(delta.openedText ?? '', /Confirm dialog opened \[Proceed @2\]/);
  assert.deepEqual(delta.network, ['POST /api/go -> 200']);
  assert.equal(delta.loopWarning, 'loop-warn');
  assert.equal(delta.contextHints?.siteNotes?.[0]?.site, 'app.test');

  const rawNodes = [
    { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Page' }, childIds: ['2', '5', '6', '7'] },
    { nodeId: '2', role: { value: 'dialog' }, name: { value: 'Modal' }, childIds: ['3', '4'] },
    { nodeId: '3', role: { value: 'button' }, name: { value: 'OK' }, childIds: ['3a'] },
    { nodeId: '3a', role: { value: 'StaticText' }, name: { value: 'OK' }, childIds: [] },
    { nodeId: '4', role: { value: 'combobox' }, name: { value: 'Lang' }, childIds: ['4p'] },
    { nodeId: '4p', role: { value: 'MenuListPopup' }, name: { value: '' }, childIds: ['4o1', '4o2'] },
    { nodeId: '4o1', role: { value: 'option' }, name: { value: 'English' }, childIds: [] },
    { nodeId: '4o2', role: { value: 'option' }, name: { value: '中文' }, childIds: [] },
    { nodeId: '5', role: { value: 'StaticText' }, name: { value: 'Hello' }, childIds: [] },
    { nodeId: '6', role: { value: 'StaticText' }, name: { value: 'World' }, childIds: [] },
    { nodeId: '7', ignored: true, role: { value: 'none' }, name: { value: '' }, childIds: ['8'] },
    { nodeId: '8', role: { value: 'link' }, name: { value: 'More' }, childIds: [] },
  ];
  const tree = buildHierarchicalAxNodes(rawNodes, { frameId: 'f1', loaderId: 'l1' }, true, 100);
  const okBtn = tree.find((n) => n.role === 'button' && n.name === 'OK');
  assert.equal(okBtn?.depth, 1);
  assert.equal(okBtn?.containerScope, 'dialog:Modal');
  assert.equal(tree.filter((n) => n.role === 'StaticText' && n.name === 'OK').length, 0, '冗余子 StaticText 应剪除');
  const combo = tree.find((n) => n.role === 'combobox');
  assert.deepEqual(combo?.optionsSummary, ['English', '中文']);
  const merged = tree.find((n) => n.role === 'StaticText');
  assert.equal(merged?.name, 'Hello World');
  assert.ok(tree.some((n) => n.role === 'link' && n.name === 'More'));
});

void test('decodePngRgba 覆盖 Gray / GrayA / RGB / RGBA、全部 5 种行滤镜与畸形输入拒绝', () => {
  const buildChunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    return Buffer.concat([len, Buffer.from(type, 'ascii'), data, Buffer.alloc(4)]);
  };
  const makePng = (width: number, height: number, colorType: number, scanlines: number[]) => {
    const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8;
    ihdr[9] = colorType;
    return Buffer.concat([
      sig,
      buildChunk('IHDR', ihdr),
      buildChunk('IDAT', deflateSync(Buffer.from(scanlines))),
      buildChunk('IEND', Buffer.alloc(0)),
    ]);
  };

  // Gray (colorType=0), 2x2: row0 filter=Sub, row1 filter=Up
  const gray = decodePngRgba(makePng(2, 2, 0, [1, 10, 20, 2, 5, 5]));
  assert.deepEqual([...(gray?.rgba ?? [])], [10, 10, 10, 255, 30, 30, 30, 255, 15, 15, 15, 255, 35, 35, 35, 255]);

  // GrayA (colorType=4), 1x2: row0 filter=None, row1 filter=Average
  const grayA = decodePngRgba(makePng(1, 2, 4, [0, 80, 200, 3, 10, 5]));
  assert.deepEqual([...(grayA?.rgba ?? [])], [80, 80, 80, 200, 50, 50, 50, 105]);

  // RGB (colorType=2), 2x2: row0 filter=None, row1 filter=Paeth
  const rgb = decodePngRgba(makePng(2, 2, 2, [0, 10, 20, 30, 40, 50, 60, 4, 1, 2, 3, 4, 5, 6]));
  assert.deepEqual([...(rgb?.rgba ?? [])], [10, 20, 30, 255, 40, 50, 60, 255, 11, 22, 33, 255, 44, 55, 66, 255]);

  // 非 PNG 签名 / 截断 / 不支持的 colorType / 损坏 zlib 均返回 null
  assert.equal(decodePngRgba(Buffer.from('not-a-png')), null);
  assert.equal(decodePngRgba(makePng(1, 1, 3, [0, 0])), null);
  const badZlib = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    buildChunk('IHDR', Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0])),
    buildChunk('IDAT', Buffer.from([0xde, 0xad, 0xbe, 0xef])),
    buildChunk('IEND', Buffer.alloc(0)),
  ]);
  assert.equal(decodePngRgba(badZlib), null);
});
