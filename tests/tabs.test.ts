import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { BrowserWindow, Session } from 'electron';
import { TabList, closeAgentOnlySet, closeSet } from '../src/main/domain/tabs.ts';
import { NEW_TAB_URL, TabManager, isCrossOriginSubframeUrl, newTabUrl } from '../src/main/tabs.ts';
import { WindowLayerManager } from '../src/main/ui/layer-manager.ts';
import type { TabState } from '../src/shared/types.ts';

const NOW = '2026-01-01T00:00:00.000Z';

function tab(id: string): TabState {
  return {
    id,
    space: 'person',
    title: id,
    url: `https://example.com/${id}`,
    loading: false,
    audible: false,
    muted: false,
    createdAt: NOW,
  };
}

function listOf(...ids: string[]): TabList {
  const list = new TabList();
  for (const id of ids) list.add(tab(id), { activate: false });
  return list;
}

test('第一个标签无条件激活，后面的按 activate 决定', () => {
  const list = new TabList();
  list.add(tab('a'), { activate: false });
  assert.equal(list.activeId, 'a', '第一个标签必须激活，否则环境启动了却没有页面在前台');

  list.add(tab('b'), { activate: false });
  assert.equal(list.activeId, 'a', '后台标签不抢激活');

  list.add(tab('c'), { activate: true });
  assert.equal(list.activeId, 'c');
});

test('关掉当前标签选右边邻居', () => {
  const list = listOf('a', 'b', 'c');
  list.select('b');

  const result = list.remove('b');
  assert.equal(result.empty, false);
  assert.equal(result.nextActiveId, 'c', '右边邻居优先');
  assert.equal(list.activeId, 'c');
  assert.deepEqual(
    list.list.map((item) => item.id),
    ['a', 'c'],
  );
});

test('关掉最右边那个则选左边', () => {
  const list = listOf('a', 'b', 'c');
  list.select('c');

  assert.equal(list.remove('c').nextActiveId, 'b');
});

test('关掉非当前标签不动激活', () => {
  const list = listOf('a', 'b', 'c');
  list.select('c');

  const result = list.remove('a');
  assert.equal(result.nextActiveId, 'c');
  assert.equal(list.activeId, 'c');
});

test('关掉最后一个标签返回 empty，激活清空', () => {
  const list = listOf('a');
  list.select('a');

  const result = list.remove('a');
  assert.equal(result.empty, true, 'empty=true 时调用方要停掉整个环境');
  assert.equal(list.activeId, undefined);
  assert.equal(list.size, 0);
});

test('关掉不存在的标签是幂等的', () => {
  const list = listOf('a', 'b');
  list.select('a');

  const result = list.remove('nope');
  assert.equal(result.empty, false);
  assert.equal(result.nextActiveId, 'a');
  assert.equal(list.size, 2);
});

test('select 只接受已知 id', () => {
  const list = listOf('a', 'b');
  assert.equal(list.select('b'), true);
  assert.equal(list.activeId, 'b');
  assert.equal(list.select('nope'), false);
  assert.equal(list.activeId, 'b', '失败的 select 不能改变激活');
});

test('resolve 支持 1-based 序号和 tabId', () => {
  const list = listOf('a', 'b', 'c');
  assert.equal(list.resolve(1), 'a');
  assert.equal(list.resolve(3), 'c');
  assert.equal(list.resolve('2'), 'b', '数字字符串按序号解析，和 ⌘1..9 一致');
  assert.equal(list.resolve('b'), 'b', '非数字字符串按 tabId 解析');
  assert.equal(list.resolve(0), undefined);
  assert.equal(list.resolve(4), undefined);
  assert.equal(list.resolve('nope'), undefined);
});

test('update 改字段但不动 id，未知 id 返回 false', () => {
  const list = listOf('a');
  assert.equal(list.update('a', { title: '改过了', loading: true }), true);
  assert.equal(list.get('a')?.title, '改过了');
  assert.equal(list.get('a')?.loading, true);
  assert.equal(list.update('nope', { title: 'x' }), false);
});

test('reorder 只改顺序，不动激活', () => {
  const list = listOf('a', 'b', 'c');
  list.select('b');

  assert.equal(list.reorder(0, 2), true, '把第一个挪到最后');
  assert.deepEqual(
    list.list.map((item) => item.id),
    ['b', 'c', 'a'],
  );
  assert.equal(list.activeId, 'b', '拖拽排序不能让当前标签换人');
});

test('reorder 越界返回 false 且不改动', () => {
  const list = listOf('a', 'b');
  assert.equal(list.reorder(0, 2), false);
  assert.equal(list.reorder(-1, 0), false);
  assert.equal(list.reorder(1, 1), true, '挪到自己身上是合法的空操作');
  assert.deepEqual(
    list.list.map((item) => item.id),
    ['a', 'b'],
  );
});

test('closeSet 给出「关闭其他 / 关闭右侧」的目标，顺序从右往左', () => {
  const tabs = listOf('a', 'b', 'c', 'd').list;

  assert.deepEqual(closeSet(tabs, 'b', 'others'), ['d', 'c', 'a'], '从右往左，逐个关不掉下标');
  assert.deepEqual(closeSet(tabs, 'b', 'right'), ['d', 'c']);
  assert.deepEqual(closeSet(tabs, 'd', 'right'), [], '最右一个的右边是空的');
  assert.deepEqual(closeSet(tabs, 'nope', 'others'), [], '未知 id 不猜');
});

void test('newTabUrl / isCrossOriginSubframeUrl / closeAgentOnlySet 基础行为锁', () => {
  assert.equal(NEW_TAB_URL, 'warren://newtab');
  assert.equal(newTabUrl('env a/b'), 'warren://newtab/?env=env%20a%2Fb');

  assert.equal(isCrossOriginSubframeUrl('https://app.test/x', 'about:blank'), false);
  assert.equal(isCrossOriginSubframeUrl('https://app.test/x', 'about:srcdoc'), false);
  assert.equal(isCrossOriginSubframeUrl('https://app.test/x', 'javascript:void(0)'), false);
  assert.equal(isCrossOriginSubframeUrl('https://app.test/x', 'https://app.test/y'), false);
  assert.equal(isCrossOriginSubframeUrl('https://app.test/x', 'https://other.test/y'), true);
  assert.equal(isCrossOriginSubframeUrl('https://app.test/x', 'data:text/html,hi'), true);
  assert.equal(isCrossOriginSubframeUrl('', 'https://app.test/y'), true);
  assert.equal(isCrossOriginSubframeUrl('not-a-url', 'https://app.test/y'), true);
  assert.equal(isCrossOriginSubframeUrl('https://app.test/x', 'not-a-url'), true);

  const list = new TabList();
  list.add({ ...tab('h1'), openedBy: 'human' }, { activate: true });
  list.add({ ...tab('a1'), openedBy: 'agent' }, { activate: false });
  list.add({ ...tab('p1'), openedBy: 'popup' }, { activate: false });
  assert.deepEqual(closeAgentOnlySet(list.list, 'h1'), ['p1', 'a1']);

  const agentOnly = new TabList();
  agentOnly.add({ ...tab('a1'), openedBy: 'agent' }, { activate: true });
  agentOnly.add({ ...tab('a2'), openedBy: 'agent' }, { activate: false });
  assert.deepEqual(closeAgentOnlySet(agentOnly.list, 'a1'), ['a2'], '全为 agent 标签时至少保留 1 个激活标签');
});

void test('TabManager：休眠/物化保留 documentVersion 与 editSeq、跨源 subframe 标记 unknown、关签重开栈与 reload 同步失败回退', async () => {
  let nextWcId = 100;
  let nowMs = 1_000;
  let failSync = false;
  const events: string[] = [];

  class FakeWc extends EventEmitter {
    id = nextWcId++;
    destroyed = false;
    url = '';
    title = '';
    loading = false;
    audible = false;
    muted = false;
    throttling = true;
    devTools = false;
    isDestroyed() {
      return this.destroyed;
    }
    getURL() {
      return this.url;
    }
    getTitle() {
      return this.title;
    }
    isLoading() {
      return this.loading;
    }
    isCurrentlyAudible() {
      return this.audible;
    }
    isAudioMuted() {
      return this.muted;
    }
    isDevToolsOpened() {
      return this.devTools;
    }
    setAudioMuted(m: boolean) {
      this.muted = m;
    }
    setBackgroundThrottling(enabled: boolean) {
      this.throttling = enabled;
    }
    setWindowOpenHandler() {}
    getOSProcessId() {
      return 4321;
    }
    loadURL(u: string) {
      this.url = u;
      this.title = `Title:${u}`;
      return Promise.resolve();
    }
    reload() {}
    reloadIgnoringCache() {}
    close() {
      this.destroyed = true;
      this.emit('destroyed');
    }
  }

  class FakeView {
    webContents = new FakeWc();
    bounds = { x: 0, y: 0, width: 800, height: 600 };
    visible = false;
    setBounds(b: { x: number; y: number; width: number; height: number }) {
      this.bounds = { ...b };
    }
    getBounds() {
      return { ...this.bounds };
    }
    setVisible(v: boolean) {
      this.visible = v;
    }
    setBorderRadius() {}
    setBackgroundColor() {}
  }

  const children: FakeView[] = [];
  const win = {
    isDestroyed: () => false,
    webContents: { send: () => {} },
    contentView: {
      children,
      addChildView(v: FakeView, idx?: number) {
        if (typeof idx === 'number') children.splice(idx, 0, v);
        else children.push(v);
      },
      removeChildView(v: FakeView) {
        const i = children.indexOf(v);
        if (i >= 0) children.splice(i, 1);
      },
    },
  } as unknown as BrowserWindow;

  const layers = new WindowLayerManager(win);
  const mgr = new TabManager({
    envId: 'e1',
    space: 'person',
    window: win,
    layers,
    session: { fetch: async () => new Response('', { status: 404 }) } as unknown as Session,
    ensureNetworkSynced: async () => {
      if (failSync) throw new Error('SYNC_DOWN');
    },
    onChanged: () => {},
    onViewChanged: () => {},
    onEmpty: () => events.push('empty'),
    onEvent: (type) => events.push(type),
    createController: () => ({ attach: () => {}, detach: () => {} }) as never,
    onTabDestroyed: () => {},
    viewCtor: FakeView as never,
    now: () => nowMs,
  });

  // 1. 创建两个标签：t1 为激活，t2 在后台
  const t1 = mgr.create({ url: 'https://a.test/', activate: true });
  const t2 = mgr.create({ url: 'https://b.test/', activate: false });
  await new Promise((r) => setTimeout(r, 10));

  // 2. 跨源 subframe 导航标记 t2 为 unknown -> 禁止休眠；同源导航不标记
  const wc2 = t2.webContents as unknown as FakeWc;
  wc2.emit('did-frame-navigate', {}, 'https://b.test/inner', 200, 'OK', false);
  assert.equal(mgr.editDirtinessOf(t2.id), 'clean');
  wc2.emit('did-frame-navigate', {}, 'https://other.test/embed', 200, 'OK', false);
  assert.equal(mgr.editDirtinessOf(t2.id), 'unknown');
  assert.equal(mgr.editSeqOf(t2.id), 1);
  assert.equal(mgr.sleep(t2.id), false, 'unknown 脏态标签禁止休眠');

  // 3. 主框架导航重置 editDirtiness -> clean 但保留 editSeq 单调递增并递增 documentVersion
  wc2.emit('did-navigate', {}, 'https://b.test/next');
  assert.equal(mgr.editDirtinessOf(t2.id), 'clean');
  assert.equal(mgr.editSeqOf(t2.id), 1);
  const vBeforeSleep = mgr.item(t2.id).documentVersion!;
  assert.ok(vBeforeSleep >= 2);

  // 4. sleepIdle 休眠闲置干净后台标签 t2，物化后 documentVersion 严格递增且 editSeq 延续
  nowMs += 60_000;
  assert.equal(mgr.sleepIdle(30_000, nowMs), 1);
  assert.equal(mgr.item(t2.id).sleeping, true);
  const metrics = mgr.tabProcessMetrics();
  assert.equal(metrics.find((m) => m.id === t2.id)?.pid, undefined);
  assert.equal(metrics.find((m) => m.id === t1.id)?.pid, 4321);

  const woken = mgr.ensureMaterialized(t2.id)!;
  assert.ok(woken.documentVersion > vBeforeSleep);
  assert.equal(woken.editSeq, 1);
  assert.equal(mgr.list().find((item) => item.id === t2.id)?.sleeping, false);

  // 5. reload 网络同步失败回退 loading: false
  failSync = true;
  mgr.reload(t1.id);
  assert.equal(mgr.list().find((item) => item.id === t1.id)?.loading, true);
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(mgr.list().find((item) => item.id === t1.id)?.loading, false);
  failSync = false;

  // 6. 关签重开栈排除 about:blank 并按 LIFO 重开
  const blankTab = mgr.create({ url: 'about:blank', activate: false });
  assert.equal(mgr.close(blankTab.id), true);
  assert.equal(mgr.recentlyClosed.length, 0);
  assert.equal(mgr.close(t2.id), true);
  assert.equal(mgr.recentlyClosed.length, 1);
  const reopened = mgr.reopen();
  assert.ok(reopened);
  assert.ok(events.includes('tab.reopened'));

  mgr.destroy();
});
