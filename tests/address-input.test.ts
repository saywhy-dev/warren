import assert from 'node:assert/strict';
import test from 'node:test';
import { addressSecurity, resolveAddressInput } from '../src/renderer/lib/address-input.ts';

test('裸主机名补 https，本地回环补 http', () => {
  assert.equal(resolveAddressInput('example.com'), 'https://example.com/');
  assert.equal(resolveAddressInput('example.com/a?b=1#c'), 'https://example.com/a?b=1#c');
  assert.equal(resolveAddressInput('127.0.0.1:8899'), 'http://127.0.0.1:8899/');
  assert.equal(resolveAddressInput('localhost:8899/login'), 'http://localhost:8899/login');
  assert.equal(resolveAddressInput('LOCALHOST:8899/login'), 'http://localhost:8899/login');
  assert.equal(resolveAddressInput('例子.测试'), 'https://xn--fsqu00a.xn--0zwm56d/');
});

test('显式协议原样保留，仅放行 http/https 与只读内置页 warren://newtab、warren://demo', () => {
  assert.equal(resolveAddressInput('http://example.com/x'), 'http://example.com/x');
  assert.equal(resolveAddressInput('https://example.com'), 'https://example.com/');
  assert.equal(resolveAddressInput('warren://newtab'), 'warren://newtab');
  assert.equal(resolveAddressInput('warren://newtab/'), 'warren://newtab/');
  assert.equal(resolveAddressInput('warren://demo'), 'warren://demo');
  assert.equal(resolveAddressInput('warren://demo/?role=agent#top'), 'warren://demo/?role=agent#top');
  assert.equal(resolveAddressInput('warren://NewTab/section?a=1#h'), 'warren://newtab/section?a=1#h');
  assert.equal(resolveAddressInput('warren://DEMO/?role=person'), 'warren://demo/?role=person');
  assert.equal(resolveAddressInput('file:///etc/passwd'), null);
  assert.equal(resolveAddressInput('javascript:alert(1)'), null);
  assert.equal(resolveAddressInput('data:text/html,<script>alert(1)</script>'), null);
  assert.equal(resolveAddressInput('warren://evil'), null);
  assert.equal(resolveAddressInput('warren://settings'), null);
  assert.equal(resolveAddressInput('warren://user:pass@demo'), null);
  assert.equal(resolveAddressInput('warren://demo:8080'), null);
});

test('不是地址的输入返回 null——不静默发给搜索引擎', () => {
  assert.equal(resolveAddressInput(''), null);
  assert.equal(resolveAddressInput('   '), null);
  assert.equal(resolveAddressInput('怎么修 electron 的坑'), null);
  assert.equal(resolveAddressInput('hello world'), null);
  assert.equal(resolveAddressInput('just-a-word'), null);
});

test('连接安全状态只看协议', () => {
  assert.equal(addressSecurity('https://example.com'), 'secure');
  assert.equal(addressSecurity('http://127.0.0.1:8899'), 'insecure');
  assert.equal(addressSecurity('about:blank'), 'none');
  assert.equal(addressSecurity(''), 'none');
});
