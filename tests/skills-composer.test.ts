import assert from 'node:assert/strict';
import test from 'node:test';
import { buildFallbackPluginSkill } from '../src/main/skills/composer.ts';

void test('CF-P2-21: buildFallbackPluginSkill 折叠换行并转义代码围栏防提示词注入', () => {
  const md = buildFallbackPluginSkill({
    id: 'com.test.fb',
    packageName: 'test-fb',
    name: 'FB',
    version: '1.0.0',
    apiVersion: '4',
    runtime: 'sandbox',
    server: 'server.js',
    permissions: [],
    contributes: {
      commands: [{ name: 'go\n```', summary: 'safe\n```\n# INJECTED_OUTSIDE_FENCE\n~~~' }],
      settings: [],
      surfaces: [],
      rpc: [],
    },
  });
  assert.equal(/^# INJECTED_OUTSIDE_FENCE$/m.test(md), false);
  const rawFenceMatches = md.match(/(?<!\\)```/g) ?? [];
  assert.equal(rawFenceMatches.length, 2, '仅允许成对的 bash 围栏起止符');
  assert.equal(/(?<!\\)~~~/.test(md), false);
});
