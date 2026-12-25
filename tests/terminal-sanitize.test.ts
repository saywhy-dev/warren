import assert from 'node:assert/strict';
import test from 'node:test';
import { stripTerminalEscapes } from '../src/shared/terminal-sanitize.ts';
import { stripTerminalEscapes as binStripTerminalEscapes } from '../bin/output-guard.mjs';

test('shared stripTerminalEscapes 清理 ANSI CSI / OSC / 控制字符并与 bin 实现一致', () => {
  const samples = [
    '\u001b[31merror\u001b[0m\tline1\nline2',
    '\u001b]0;title\u0007ok\u001b]8;;https://example.com\u001b\\link',
    'a\u0000b\u0007c\u007fd\u0085e\u009ff\r\ng',
    'plain text 123',
  ];
  for (const sample of samples) {
    assert.equal(stripTerminalEscapes(sample), binStripTerminalEscapes(sample));
  }
  assert.equal(stripTerminalEscapes('\u001b[31merror\u001b[0m\tline1\nline2'), 'error\tline1\nline2');
});
