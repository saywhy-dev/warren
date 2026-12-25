import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { installSkill, SKILL_STAMP_FILE, skillStatus } from '../src/main/agent-integration.ts';
import { SKILL_INJECT_BEGIN, SKILL_INJECT_END, type PluginSkillEntry } from '../src/main/skills/composer.ts';
import { collectSystemDiagnostics } from '../src/main/system-doctor.ts';

test('collectSystemDiagnostics 浏览器环境池统计读取 manager 运行时列表而非静态 store', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE IF NOT EXISTS dummy (id TEXT PRIMARY KEY)');

  const report = await collectSystemDiagnostics({
    appVersion: '0.1.0-test',
    dataDir: os.tmpdir(),
    coreDir: path.join(os.tmpdir(), 'warren-nonexistent-core'),
    socketPath: path.join(os.tmpdir(), 'warren-nonexistent.sock'),
    runtimeFile: path.join(os.tmpdir(), 'warren-nonexistent-runtime.json'),
    skillSourceDir: path.join(os.tmpdir(), 'warren-nonexistent-skills'),
    db,
    store: {
      // 模拟 SQLite 静态表始终为 stopped
      list: () => [
        {
          id: 'env-1',
          name: 'One',
          storagePath: '/tmp/1',
          createdBy: 'human',
          status: 'stopped',
          headed: true,
          order: 0,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
          spaces: [],
          activeSpaceId: 'person',
          owner: 'none',
        },
        {
          id: 'env-2',
          name: 'Two',
          storagePath: '/tmp/2',
          createdBy: 'human',
          status: 'stopped',
          headed: true,
          order: 1,
          createdAt: '2026-01-01T00:00:01.000Z',
          updatedAt: '2026-01-01T00:00:01.000Z',
          spaces: [],
          activeSpaceId: 'person',
          owner: 'none',
        },
      ],
      listGroups: () => [],
      events: () => [],
    },
    manager: {
      list: () => [
        {
          id: 'env-1',
          name: 'One',
          storagePath: '/tmp/1',
          createdBy: 'human',
          status: 'running',
          headed: true,
          order: 0,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
          spaces: [],
          activeSpaceId: 'person',
          owner: 'none',
        },
        {
          id: 'env-2',
          name: 'Two',
          storagePath: '/tmp/2',
          createdBy: 'human',
          status: 'dormant',
          headed: true,
          order: 1,
          createdAt: '2026-01-01T00:00:01.000Z',
          updatedAt: '2026-01-01T00:00:01.000Z',
          spaces: [],
          activeSpaceId: 'person',
          owner: 'none',
        },
      ],
      maxRunning: 8,
      hasActiveAgentLease: () => true,
    },
    plugins: {
      list: async () => [],
    },
  });

  const envCheck = report.checks.find((c) => c.id === 'environments');
  assert.ok(envCheck);
  assert.match(envCheck.detail, /共 2 个环境 · 运行中 1 \/ 休眠 1（上限 8） · Agent 持权中/);

  const sqliteCheck = report.checks.find((c) => c.id === 'sqlite');
  assert.ok(sqliteCheck);
  assert.equal(sqliteCheck.label, '本地数据库引擎');
  assert.doesNotMatch(sqliteCheck.detail, /journal_mode=/);

  const rpcCheck = report.checks.find((c) => c.id === 'rpc');
  assert.ok(rpcCheck);
  assert.equal(rpcCheck.label, 'Agent 本地通信服务');
  assert.doesNotMatch(rpcCheck.detail, /runtime\.json/);
});

test('collectSystemDiagnostics 补传 plugins.skillEntries()，消除含启用插件时的 Skill 同步矛盾', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'warren-doctor-skill-'));
  const home = path.join(root, 'home');
  const skillSource = path.join(root, 'skills');
  const db = new DatabaseSync(':memory:');
  try {
    await mkdir(home, { recursive: true });
    await mkdir(path.join(skillSource, 'warren'), { recursive: true });
    await writeFile(
      path.join(skillSource, 'warren', 'SKILL.md'),
      `# Warren\n\n${SKILL_INJECT_BEGIN}\n${SKILL_INJECT_END}\n`,
      'utf8',
    );

    const enabledPluginSkill: PluginSkillEntry = {
      id: 'com.test.demo',
      name: 'Demo Plugin',
      version: '1.0.0',
      digest: 'd1',
      enabled: true,
      skillExposed: true,
      summary: '演示插件能力',
      triggers: ['demo'],
      hasExplicitSkill: true,
      markdown: '# Demo\n',
      skillSha: 'sha-demo-1',
      bytes: 7,
      references: [],
    };

    // 先把含已启用插件的 Skill 安装到全部目标目录之一
    await installSkill(home, skillSource, 'agents', [enabledPluginSkill]);

    const report = await collectSystemDiagnostics({
      appVersion: '0.1.0-test',
      dataDir: root,
      coreDir: root,
      socketPath: path.join(root, 'envd.sock'),
      runtimeFile: path.join(root, 'runtime.json'),
      skillSourceDir: skillSource,
      homeDir: home,
      db,
      store: { list: () => [], listGroups: () => [], events: () => [] },
      manager: { list: () => [], maxRunning: 8, hasActiveAgentLease: () => false },
      plugins: {
        list: async () => [],
        skillEntries: async () => [enabledPluginSkill],
      },
    });

    const skillCheck = report.checks.find((c) => c.id === 'skills');
    assert.ok(skillCheck);
    assert.equal(skillCheck.status, 'ok', '补传 skillEntries 后已同步目录不应被误判待更新');
    assert.doesNotMatch(skillCheck.detail, /待更新/);
  } finally {
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('skillStatus：0 个已启用插件时即使磁盘旧 .warren-skill 戳残留 5 个插件，也不再误报 5 Skill', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'warren-skill-zero-'));
  const home = path.join(root, 'home');
  const skillSource = path.join(root, 'skills');
  try {
    await mkdir(home, { recursive: true });
    await mkdir(path.join(skillSource, 'warren'), { recursive: true });
    await writeFile(
      path.join(skillSource, 'warren', 'SKILL.md'),
      `# Warren\n\n${SKILL_INJECT_BEGIN}\n${SKILL_INJECT_END}\n`,
      'utf8',
    );

    const stalePlugins = Array.from({ length: 5 }, (_, idx) => ({
      id: `com.stale.p${idx + 1}`,
      name: `Stale ${idx + 1}`,
      version: '1.0.0',
      skillSha: `sha-${idx + 1}`,
    }));
    const installed = await installSkill(home, skillSource, 'agents', []);
    // 模拟用户宿主机 ~/.agents/skills/warren/.warren-skill 中残留此前启用过 5 个插件的旧戳
    await writeFile(
      path.join(path.dirname(installed.path), SKILL_STAMP_FILE),
      JSON.stringify({
        sha256: installed.sha256,
        composedSha: 'stale-composed-sha-with-5-plugins',
        enabledPlugins: stalePlugins,
      }),
      'utf8',
    );

    const statuses = await skillStatus(home, skillSource, []);
    const agents = statuses.find((s) => s.id === 'agents');
    assert.ok(agents);
    assert.equal(agents.installed, true);
    assert.equal(agents.upToDate, false, '磁盘旧戳与当前 0 插件不一致，应标记待同步');
    assert.deepEqual(agents.enabledPlugins, [], '0 插件时绝不能把磁盘旧戳的 5 个插件误报为当前生效数');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
