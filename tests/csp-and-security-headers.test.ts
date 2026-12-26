import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import path from 'node:path';

void test('CF-P2-22: 渲染层壳层 CSP 包含 base-uri self 与 object-src none', () => {
  const html = readFileSync(path.resolve(import.meta.dirname, '..', 'src', 'renderer', 'index.html'), 'utf8');
  const match = /http-equiv="Content-Security-Policy"\s+content="([^"]+)"/i.exec(html);
  assert.ok(match && match[1], '必须声明 Content-Security-Policy meta');
  const csp = match[1];
  assert.match(csp, /base-uri\s+'self'/i);
  assert.match(csp, /object-src\s+'none'/i);
});
