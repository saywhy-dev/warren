/**
 * 环境、分组、运行态与标签快照仓储（全同步 SQLite 事务操作，无伪 async）。
 */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { Creator, Environment, EnvironmentConfig, Group } from '../../shared/types';
import {
  validateEnvironmentName,
  validateNewEnvironmentId,
  validateProxyUrl,
  validateStartUrl,
} from '../../shared/validation.ts';
import { tx } from '../db.ts';
import { createEnvironmentConfig, safeEnvKey, toEnvironment, type EnvironmentPatch } from '../domain/environment.ts';
import {
  createGroup,
  detachGroupEnvironments,
  moveToGroup,
  nextOrder,
  renameGroup,
  reorderBy,
  setGroupCollapsed,
} from '../domain/group.ts';
import { rowToConfig, rowToGroup, warnStore, type RememberedTab, type Row, type RunningSnapshot } from './common.ts';

const COMMAND_DEDUP_DOMAIN_ENV_CREATE = 'env.create';
const COMMAND_DEDUP_MAX_ROWS = 1000;

function runImmediate<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export class EnvironmentRepository {
  #dir: string;
  #db: () => DatabaseSync;

  constructor(dir: string, getDb: () => DatabaseSync) {
    this.#dir = dir;
    this.#db = getDb;
  }

  storagePathFor(id: string): string {
    return path.join(this.#dir, 'sessions', safeEnvKey(id));
  }

  insertConfig(config: EnvironmentConfig): void {
    this.#db()
      .prepare(
        `INSERT OR REPLACE INTO environments
           (id, name, storage_path, proxy, trusted_ca, proxy_owner_plugin, ca_owner_plugin, proxy_before_plugin, ca_before_plugin, created_by, approval, start_url, headed, group_id, sort_order, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        config.id,
        config.name,
        config.storagePath,
        config.proxy ?? null,
        config.trustedCa ?? null,
        config.proxyOwnerPlugin ?? null,
        config.caOwnerPlugin ?? null,
        config.proxyBeforePlugin ?? null,
        config.caBeforePlugin ?? null,
        config.createdBy,
        config.approval ?? null,
        config.startUrl ?? null,
        config.headed ? 1 : 0,
        config.groupId ?? null,
        config.order,
        config.createdAt,
        config.updatedAt,
      );
  }

  insertGroup(group: Group): void {
    this.#db()
      .prepare(
        `INSERT OR REPLACE INTO groups (id, name, sort_order, collapsed, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(group.id, group.name, group.order, group.collapsed ? 1 : 0, group.createdAt, group.updatedAt);
  }

  #configsInGroup(groupId?: string): EnvironmentConfig[] {
    const db = this.#db();
    const rows =
      groupId === undefined
        ? db.prepare('SELECT * FROM environments WHERE group_id IS NULL').all()
        : db.prepare('SELECT * FROM environments WHERE group_id = ?').all(groupId);
    return (rows as Row[]).map(rowToConfig);
  }

  list(): Environment[] {
    const rows = this.#db().prepare('SELECT * FROM environments ORDER BY sort_order, rowid').all() as Row[];
    return rows.map((row) => toEnvironment(rowToConfig(row)));
  }

  listConfigs(): EnvironmentConfig[] {
    const rows = this.#db().prepare('SELECT * FROM environments ORDER BY sort_order, rowid').all() as Row[];
    return rows.map(rowToConfig);
  }

  get(id: string): Environment | undefined {
    const config = this.configFor(id);
    return config ? toEnvironment(config) : undefined;
  }

  configFor(id: string): EnvironmentConfig | undefined {
    const row = this.#db().prepare('SELECT * FROM environments WHERE id = ?').get(id) as Row | undefined;
    return row ? rowToConfig(row) : undefined;
  }

  create(input: {
    id: string;
    name?: string;
    proxy?: string | null;
    startUrl?: string;
    headed?: boolean;
    groupId?: string | null;
    operationId?: string;
    createdBy?: Creator;
  }): Environment {
    return this.createWithStatus(input).environment;
  }

  #allocateUniqueStoragePath(id: string): string {
    const db = this.#db();
    const existsInDb = db.prepare('SELECT 1 FROM environments WHERE storage_path = ? LIMIT 1');
    const isTaken = (candidate: string): boolean => Boolean(existsInDb.get(candidate)) || existsSync(candidate);
    const initial = this.storagePathFor(id);
    if (!isTaken(initial)) return initial;
    for (let i = 0; i < 64; i += 1) {
      const candidate = this.storagePathFor(`${id}-${randomUUID().slice(0, 8)}`);
      if (!isTaken(candidate)) return candidate;
    }
    throw Object.assign(new Error(`ENV_STORAGE_COLLISION: unable to allocate unique storage path for ${id}`), {
      code: 'ENV_STORAGE_COLLISION',
    });
  }

  createWithStatus(input: {
    id: string;
    name?: string;
    proxy?: string | null;
    startUrl?: string;
    headed?: boolean;
    groupId?: string | null;
    operationId?: string;
    createdBy?: Creator;
  }): { environment: Environment; created: boolean } {
    validateNewEnvironmentId(input.id);
    const startUrl = validateStartUrl(input.startUrl);
    const groupId = typeof input.groupId === 'string' && input.groupId.trim() ? input.groupId.trim() : undefined;
    const operationId =
      typeof input.operationId === 'string' && input.operationId.trim() ? input.operationId.trim() : undefined;
    const db = this.#db();
    return runImmediate(db, () => {
      if (operationId) {
        const dedupRow = db
          .prepare('SELECT entity_id FROM command_dedup WHERE domain = ? AND operation_id = ?')
          .get(COMMAND_DEDUP_DOMAIN_ENV_CREATE, operationId) as { entity_id?: string } | undefined;
        if (dedupRow?.entity_id) {
          const existingByOp = this.configFor(String(dedupRow.entity_id));
          if (existingByOp) return { environment: toEnvironment(existingByOp), created: false };
        }
      }
      if (this.configFor(input.id)) {
        throw Object.assign(new Error(`ENV_EXISTS: environment ${input.id} already exists`), { code: 'ENV_EXISTS' });
      }
      if (groupId && !this.groupFor(groupId)) {
        throw Object.assign(new Error(`GROUP_NOT_FOUND: unknown group ${groupId}`), { code: 'GROUP_NOT_FOUND' });
      }
      const config = createEnvironmentConfig({
        id: input.id,
        name: input.name,
        storagePath: this.#allocateUniqueStoragePath(input.id),
        proxy: input.proxy,
        startUrl,
        headed: input.headed,
        groupId,
        createdBy: input.createdBy,
        order: nextOrder(this.#configsInGroup(groupId)),
      });
      this.insertConfig(config);
      if (operationId) {
        db.prepare(
          `INSERT OR REPLACE INTO command_dedup (domain, operation_id, entity_id, created_at)
           VALUES (?, ?, ?, ?)`,
        ).run(COMMAND_DEDUP_DOMAIN_ENV_CREATE, operationId, config.id, config.createdAt);
        db.prepare(
          `DELETE FROM command_dedup
           WHERE rowid NOT IN (
             SELECT rowid FROM command_dedup ORDER BY created_at DESC, rowid DESC LIMIT ?
           )`,
        ).run(COMMAND_DEDUP_MAX_ROWS);
      }
      return { environment: toEnvironment(config), created: true };
    });
  }

  update(id: string, patch: EnvironmentPatch): Environment {
    const db = this.#db();
    return tx(db, () => {
      const config = this.configFor(id);
      if (!config) {
        throw Object.assign(new Error(`ENV_NOT_FOUND: unknown environment ${id}`), { code: 'ENV_NOT_FOUND' });
      }
      const nextProxy = patch.proxy === undefined ? config.proxy : (validateProxyUrl(patch.proxy) ?? undefined);
      let nextTrustedCa = patch.trustedCa === undefined ? config.trustedCa : (patch.trustedCa ?? undefined);
      let proxyOwnerPlugin = config.proxyOwnerPlugin;
      let proxyBeforePlugin = config.proxyBeforePlugin;
      let caOwnerPlugin = config.caOwnerPlugin;
      let caBeforePlugin = config.caBeforePlugin;

      // 人类/外部显式修改 proxy：仅当实际代理值发生变化时才清空 proxy 归属与前置快照，并在未显式传 trustedCa 时自动回退残留受管 CA（M9）
      const proxyActuallyChanged = patch.proxy !== undefined && nextProxy !== (config.proxy ?? undefined);
      if (proxyActuallyChanged) {
        proxyOwnerPlugin = undefined;
        proxyBeforePlugin = undefined;
        if (patch.trustedCa === undefined && caOwnerPlugin) {
          nextTrustedCa = caBeforePlugin ?? undefined;
          caOwnerPlugin = undefined;
          caBeforePlugin = undefined;
        }
      }
      const caActuallyChanged = patch.trustedCa !== undefined && nextTrustedCa !== (config.trustedCa ?? undefined);
      if (caActuallyChanged) {
        caOwnerPlugin = undefined;
        caBeforePlugin = undefined;
      }

      const next: EnvironmentConfig = {
        ...config,
        ...(patch.name === undefined ? {} : { name: validateEnvironmentName(patch.name) }),
        proxy: nextProxy,
        trustedCa: nextTrustedCa,
        proxyOwnerPlugin,
        caOwnerPlugin,
        proxyBeforePlugin,
        caBeforePlugin,
        ...(patch.approval === undefined ? {} : { approval: patch.approval ?? undefined }),
        ...(patch.startUrl === undefined ? {} : { startUrl: validateStartUrl(patch.startUrl) }),
        ...(patch.headed === undefined ? {} : { headed: patch.headed }),
        updatedAt: new Date().toISOString(),
      };
      this.insertConfig(next);
      return toEnvironment(next);
    });
  }

  /**
   * 插件更新环境代理/CA（单 SQLite 同步事务，零中间 await）：
   * - 首次接管快照原值进 `*_before_plugin` 并记 `*_owner_plugin`；
   * - 传 `null` 释放时必须匹配当前归属，否则抛 `PLUGIN_CONFIG_NOT_OWNED`，匹配则恢复前置快照。
   */
  updateByPlugin(
    id: string,
    pluginId: string,
    patch: { proxy?: string | null; trustedCa?: string | null },
  ): Environment {
    const db = this.#db();
    return tx(db, () => {
      const config = this.configFor(id);
      if (!config) {
        throw Object.assign(new Error(`ENV_NOT_FOUND: unknown environment ${id}`), { code: 'ENV_NOT_FOUND' });
      }
      let nextProxy = config.proxy;
      let proxyOwnerPlugin = config.proxyOwnerPlugin;
      let proxyBeforePlugin = config.proxyBeforePlugin;
      let nextTrustedCa = config.trustedCa;
      let caOwnerPlugin = config.caOwnerPlugin;
      let caBeforePlugin = config.caBeforePlugin;

      if (patch.proxy !== undefined) {
        const normalized = validateProxyUrl(patch.proxy);
        if (normalized === null) {
          if (proxyOwnerPlugin !== pluginId) {
            throw Object.assign(
              new Error(`PLUGIN_CONFIG_NOT_OWNED: 环境 ${id} 的 proxy 当前不由插件 ${pluginId} 托管`),
              { code: 'PLUGIN_CONFIG_NOT_OWNED' },
            );
          }
          nextProxy = proxyBeforePlugin ?? undefined;
          proxyOwnerPlugin = undefined;
          proxyBeforePlugin = undefined;
        } else {
          if (proxyOwnerPlugin && proxyOwnerPlugin !== pluginId) {
            throw Object.assign(
              new Error(`PLUGIN_CONFIG_NOT_OWNED: 环境 ${id} 的 proxy 正由插件 ${proxyOwnerPlugin} 托管`),
              { code: 'PLUGIN_CONFIG_NOT_OWNED' },
            );
          }
          if (!proxyOwnerPlugin) {
            proxyBeforePlugin = config.proxy ?? undefined;
            proxyOwnerPlugin = pluginId;
          }
          nextProxy = normalized;
        }
      }

      if (patch.trustedCa !== undefined) {
        const normalizedCa = patch.trustedCa === null || patch.trustedCa === '' ? null : patch.trustedCa;
        if (normalizedCa === null) {
          if (caOwnerPlugin !== pluginId) {
            throw Object.assign(
              new Error(`PLUGIN_CONFIG_NOT_OWNED: 环境 ${id} 的 trustedCa 当前不由插件 ${pluginId} 托管`),
              { code: 'PLUGIN_CONFIG_NOT_OWNED' },
            );
          }
          nextTrustedCa = caBeforePlugin ?? undefined;
          caOwnerPlugin = undefined;
          caBeforePlugin = undefined;
        } else {
          if (caOwnerPlugin && caOwnerPlugin !== pluginId) {
            throw Object.assign(
              new Error(`PLUGIN_CONFIG_NOT_OWNED: 环境 ${id} 的 trustedCa 正由插件 ${caOwnerPlugin} 托管`),
              { code: 'PLUGIN_CONFIG_NOT_OWNED' },
            );
          }
          if (!caOwnerPlugin) {
            caBeforePlugin = config.trustedCa ?? undefined;
            caOwnerPlugin = pluginId;
          }
          nextTrustedCa = normalizedCa;
        }
      }

      const next: EnvironmentConfig = {
        ...config,
        proxy: nextProxy,
        trustedCa: nextTrustedCa,
        proxyOwnerPlugin,
        caOwnerPlugin,
        proxyBeforePlugin,
        caBeforePlugin,
        updatedAt: new Date().toISOString(),
      };
      this.insertConfig(next);
      return toEnvironment(next);
    });
  }

  /** 单事务回退指定插件托管的环境 proxy/trustedCa 至前置快照值；传 `envIds` 时仅回退子集。 */
  revertPluginManagedConfigs(pluginId: string, envIds?: ReadonlyArray<string>): string[] {
    const db = this.#db();
    const filterSet = envIds ? new Set(envIds) : undefined;
    if (filterSet && filterSet.size === 0) return [];
    return tx(db, () => {
      const rows = db
        .prepare('SELECT * FROM environments WHERE proxy_owner_plugin = ? OR ca_owner_plugin = ?')
        .all(pluginId, pluginId) as Row[];
      const reverted: string[] = [];
      const now = new Date().toISOString();
      for (const row of rows) {
        const config = rowToConfig(row);
        if (filterSet && !filterSet.has(config.id)) continue;
        let nextProxy = config.proxy;
        let proxyOwnerPlugin = config.proxyOwnerPlugin;
        let proxyBeforePlugin = config.proxyBeforePlugin;
        let nextTrustedCa = config.trustedCa;
        let caOwnerPlugin = config.caOwnerPlugin;
        let caBeforePlugin = config.caBeforePlugin;

        if (proxyOwnerPlugin === pluginId) {
          nextProxy = proxyBeforePlugin ?? undefined;
          proxyOwnerPlugin = undefined;
          proxyBeforePlugin = undefined;
        }
        if (caOwnerPlugin === pluginId) {
          nextTrustedCa = caBeforePlugin ?? undefined;
          caOwnerPlugin = undefined;
          caBeforePlugin = undefined;
        }
        this.insertConfig({
          ...config,
          proxy: nextProxy,
          trustedCa: nextTrustedCa,
          proxyOwnerPlugin,
          caOwnerPlugin,
          proxyBeforePlugin,
          caBeforePlugin,
          updatedAt: now,
        });
        reverted.push(config.id);
      }
      return reverted;
    });
  }

  remove(id: string): void {
    const db = this.#db();
    const kvPrefix = `env:${id}:`;
    tx(db, () => {
      db.prepare('DELETE FROM environments WHERE id = ?').run(id);
      db.prepare('DELETE FROM dormant_state WHERE env_id = ?').run(id);
      db.prepare('DELETE FROM running_state WHERE env_id = ?').run(id);
      db.prepare('DELETE FROM env_tabs WHERE env_id = ?').run(id);
      // PB5：使用 substr 精确前缀匹配清理按环境作用域存储的插件 KV，严禁用 LIKE 误伤 env_1 vs enva1
      db.prepare("DELETE FROM plugin_values WHERE scope = 'kv' AND substr(key, 1, length(?)) = ?").run(
        kvPrefix,
        kvPrefix,
      );
      db.prepare('DELETE FROM domain_prefs WHERE env_id = ?').run(id);
      const pinnedRow = db.prepare("SELECT value FROM app_settings WHERE key = 'pinnedEnvIds'").get() as
        { value?: string } | undefined;
      if (pinnedRow && typeof pinnedRow.value === 'string') {
        try {
          const parsed: unknown = JSON.parse(pinnedRow.value);
          if (Array.isArray(parsed) && parsed.includes(id)) {
            const cleaned = [
              ...new Set(
                parsed.filter(
                  (item): item is string => typeof item === 'string' && item.trim().length > 0 && item !== id,
                ),
              ),
            ];
            db.prepare("UPDATE app_settings SET value = ?, updated_at = ? WHERE key = 'pinnedEnvIds'").run(
              JSON.stringify(cleaned),
              new Date().toISOString(),
            );
          }
        } catch (error) {
          warnStore('remove:prunePinnedEnvIds', error);
        }
      }
    });
  }

  moveToGroup(id: string, groupId: string | undefined): Environment {
    const config = this.configFor(id);
    if (!config) {
      throw Object.assign(new Error(`ENV_NOT_FOUND: unknown environment ${id}`), { code: 'ENV_NOT_FOUND' });
    }
    const moved = moveToGroup(config, groupId, this.listGroups(), this.list());
    this.insertConfig(moved);
    return toEnvironment(moved);
  }

  reorderEnvironments(groupId: string | undefined, orderedIds: string[]): void {
    const inGroup = this.#configsInGroup(groupId);
    const orderById = new Map(reorderBy(inGroup, orderedIds).map((item, index) => [item.id, index]));
    const now = new Date().toISOString();
    const db = this.#db();
    tx(db, () => {
      const stmt = db.prepare('UPDATE environments SET sort_order = ?, updated_at = ? WHERE id = ?');
      for (const [id, order] of orderById) stmt.run(order, now, id);
    });
  }

  listGroups(): Group[] {
    const rows = this.#db().prepare('SELECT * FROM groups ORDER BY sort_order, rowid').all() as Row[];
    return rows.map(rowToGroup);
  }

  groupFor(id: string): Group | undefined {
    const row = this.#db().prepare('SELECT * FROM groups WHERE id = ?').get(id) as Row | undefined;
    return row ? rowToGroup(row) : undefined;
  }

  createGroup(input: { id?: string; name: string }): Group {
    const group = createGroup({ ...input, order: nextOrder(this.listGroups()) });
    if (this.groupFor(group.id)) {
      throw Object.assign(new Error(`GROUP_EXISTS: group ${group.id} already exists`), { code: 'GROUP_EXISTS' });
    }
    this.insertGroup(group);
    return group;
  }

  renameGroup(id: string, name: string): Group {
    const group = this.groupFor(id);
    if (!group) throw Object.assign(new Error(`GROUP_NOT_FOUND: unknown group ${id}`), { code: 'GROUP_NOT_FOUND' });
    const renamed = renameGroup(group, name);
    this.insertGroup(renamed);
    return renamed;
  }

  setGroupCollapsed(id: string, collapsed: boolean): Group {
    const group = this.groupFor(id);
    if (!group) throw Object.assign(new Error(`GROUP_NOT_FOUND: unknown group ${id}`), { code: 'GROUP_NOT_FOUND' });
    const next = setGroupCollapsed(group, collapsed);
    this.insertGroup(next);
    return next;
  }

  removeGroup(id: string): { detached: number } {
    if (!this.groupFor(id)) {
      throw Object.assign(new Error(`GROUP_NOT_FOUND: unknown group ${id}`), { code: 'GROUP_NOT_FOUND' });
    }
    const existing = this.list();
    const detached = existing.filter((env) => env.groupId === id).length;
    const before = new Map(existing.map((env) => [env.id, env]));
    const next = detachGroupEnvironments(existing, id);
    const db = this.#db();
    tx(db, () => {
      const updateEnv = db.prepare('UPDATE environments SET group_id = ?, sort_order = ?, updated_at = ? WHERE id = ?');
      for (const config of next) {
        const prev = before.get(config.id);
        if (prev && prev.groupId === config.groupId && prev.order === config.order) continue;
        updateEnv.run(config.groupId ?? null, config.order, config.updatedAt, config.id);
      }
      db.prepare('DELETE FROM groups WHERE id = ?').run(id);
    });
    return { detached };
  }

  reorderGroups(orderedIds: string[]): void {
    const orderById = new Map(reorderBy(this.listGroups(), orderedIds).map((group, index) => [group.id, index]));
    const now = new Date().toISOString();
    const db = this.#db();
    tx(db, () => {
      const stmt = db.prepare('UPDATE groups SET sort_order = ?, updated_at = ? WHERE id = ?');
      for (const [id, order] of orderById) stmt.run(order, now, id);
    });
  }

  runningSnapshot(): RunningSnapshot {
    const db = this.#db();
    const rows = db.prepare('SELECT env_id, selected FROM running_state').all() as Row[];
    const selected = rows.find((row) => row.selected === 1)?.env_id;
    const dormant = (db.prepare('SELECT env_id FROM dormant_state').all() as Row[]).map((row) => String(row.env_id));
    return {
      running: rows.map((row) => String(row.env_id)),
      selected: selected === undefined ? undefined : String(selected),
      dormant,
    };
  }

  saveRunning(snapshot: RunningSnapshot): void {
    try {
      const db = this.#db();
      tx(db, () => {
        db.exec('DELETE FROM running_state');
        const insert = db.prepare('INSERT OR REPLACE INTO running_state (env_id, selected) VALUES (?, ?)');
        for (const id of snapshot.running) insert.run(id, snapshot.selected === id ? 1 : 0);
        db.exec('DELETE FROM dormant_state');
        const insertDormant = db.prepare('INSERT OR REPLACE INTO dormant_state (env_id, slept_at) VALUES (?, ?)');
        for (const id of snapshot.dormant ?? []) insertDormant.run(id, new Date().toISOString());
      });
    } catch (error) {
      warnStore('saveRunning', error);
    }
  }

  tabsFor(envId: string): RememberedTab[] {
    const rows = this.#db()
      .prepare('SELECT space, url, active FROM env_tabs WHERE env_id = ? ORDER BY position')
      .all(envId) as Row[];
    return rows.map((row) => ({
      space: row.space === 'agent' ? 'agent' : 'person',
      url: String(row.url),
      active: row.active === 1,
    }));
  }

  saveTabs(envId: string, tabs: RememberedTab[]): void {
    try {
      const db = this.#db();
      tx(db, () => {
        db.prepare('DELETE FROM env_tabs WHERE env_id = ?').run(envId);
        const insert = db.prepare(
          'INSERT OR REPLACE INTO env_tabs (env_id, position, space, url, active) VALUES (?, ?, ?, ?, ?)',
        );
        tabs.forEach((tab, index) => insert.run(envId, index, tab.space, tab.url, tab.active ? 1 : 0));
      });
    } catch (error) {
      warnStore('saveTabs', error);
    }
  }
}
