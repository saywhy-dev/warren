/**
 * 核心持久层门面：委托 `EnvironmentRepository` 与 `SiteMemoryRepository` 操作同一 `warren.db` 连接，
 * 负责存储路径对账、运行期事件审计流水及统一调用入口。
 */
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type {
  AppSettings,
  Creator,
  DomainPref,
  Environment,
  EnvironmentConfig,
  EventRecord,
  EventsPage,
  Group,
  SavedFlowRecord,
  SavedFlowSpec,
  SavedFlowSummary,
  SiteNote,
  UrlHistoryEntry,
  ViewportPresetId,
} from '../shared/types';
import { openDatabase } from './db.ts';
import type { EnvironmentPatch } from './domain/environment.ts';
import {
  EVENT_LIMIT,
  normalizeSiteKey,
  rowToEvent,
  type RememberedTab,
  type Row,
  type RunningSnapshot,
} from './store/common.ts';
import { EnvironmentRepository } from './store/environments.ts';
import { SiteMemoryRepository } from './store/memory.ts';

export { EVENT_LIMIT, normalizeSiteKey, type RememberedTab, type RunningSnapshot };

export class Store {
  #dbFile: string;
  #db?: DatabaseSync;
  #recorded = 0;
  #onEventRecorded?: (cursor: number) => void;
  #envs: EnvironmentRepository;
  #memory: SiteMemoryRepository;

  constructor(dir: string) {
    this.#dbFile = path.join(dir, 'warren.db');
    const getDb = () => this.database;
    this.#envs = new EnvironmentRepository(dir, getDb);
    this.#memory = new SiteMemoryRepository(getDb);
  }

  get file(): string {
    return this.#dbFile;
  }

  get database(): DatabaseSync {
    if (!this.#db) throw new Error('store.load() 必须先调用');
    return this.#db;
  }

  async load(): Promise<void> {
    this.#db = openDatabase(this.#dbFile);
    this.#reconcileStoragePaths();
    this.#pruneEvents();
  }

  #reconcileStoragePaths(): void {
    const sessionsRoot = path.resolve(path.dirname(this.#dbFile), 'sessions') + path.sep;
    const rows = this.database.prepare('SELECT id, storage_path, trusted_ca FROM environments').all() as Row[];
    const claimed = new Set<string>();
    for (const row of rows) {
      const currentStoragePath = typeof row.storage_path === 'string' ? row.storage_path : '';
      if (currentStoragePath.startsWith(sessionsRoot)) claimed.add(currentStoragePath);
    }
    const updates: Array<{ id: string; storagePath: string; trustedCa: string | null }> = [];
    for (const row of rows) {
      const id = String(row.id);
      const currentStoragePath = typeof row.storage_path === 'string' ? row.storage_path : '';
      // 已位于当前 dataRoot/sessions/ 下（含复用池槽位）时保留原路径，仅跨根搬迁时定向重定位
      if (currentStoragePath.startsWith(sessionsRoot)) continue;
      const slotName = currentStoragePath ? path.basename(currentStoragePath) : '';
      const hasSessionsParent =
        Boolean(currentStoragePath) && path.basename(path.dirname(currentStoragePath)) === 'sessions';
      const isSafeSlot =
        hasSessionsParent &&
        Boolean(slotName) &&
        slotName !== '.' &&
        slotName !== '..' &&
        !slotName.includes('/') &&
        !slotName.includes('\\');
      let expected = isSafeSlot ? path.join(sessionsRoot, slotName) : this.storagePathFor(id);
      if (claimed.has(expected)) {
        expected = this.storagePathFor(id);
      }
      while (claimed.has(expected)) {
        expected = this.storagePathFor(`${id}-${randomUUID().slice(0, 8)}`);
      }
      claimed.add(expected);
      if (currentStoragePath === expected) continue;
      const currentCa = typeof row.trusted_ca === 'string' && row.trusted_ca ? row.trusted_ca : null;
      const nextCa =
        currentCa && currentCa.startsWith(currentStoragePath + path.sep)
          ? path.join(expected, path.relative(currentStoragePath, currentCa))
          : currentCa;
      updates.push({ id, storagePath: expected, trustedCa: nextCa });
    }
    if (updates.length === 0) return;
    const stmt = this.database.prepare('UPDATE environments SET storage_path = ?, trusted_ca = ? WHERE id = ?');
    this.database.exec('BEGIN IMMEDIATE');
    try {
      for (const item of updates) {
        stmt.run(item.storagePath, item.trustedCa, item.id);
      }
      this.database.exec('COMMIT');
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }

  #count(table: 'environments' | 'groups' | 'events'): number {
    const row = this.database.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as Row | undefined;
    return Number(row?.n ?? 0);
  }

  // ── 环境 / 分组 / 运行态 / 标签快照 ─────────────────────────────

  storagePathFor = (id: string): string => this.#envs.storagePathFor(id);
  updateStoragePath = (id: string, storagePath: string): void => {
    const conflict = this.database
      .prepare('SELECT id FROM environments WHERE storage_path = ? AND id <> ? LIMIT 1')
      .get(storagePath, id) as { id?: string } | undefined;
    if (conflict?.id) {
      throw Object.assign(
        new Error(`ENV_STORAGE_COLLISION: storage_path ${storagePath} already used by ${conflict.id}`),
        { code: 'ENV_STORAGE_COLLISION' },
      );
    }
    this.database.prepare('UPDATE environments SET storage_path = ? WHERE id = ?').run(storagePath, id);
  };
  listConfigs = (): EnvironmentConfig[] => this.#envs.listConfigs();
  list = (): Environment[] => this.#envs.list();
  get = (id: string): Environment | undefined => this.#envs.get(id);
  configFor = (id: string): EnvironmentConfig | undefined => this.#envs.configFor(id);
  create = (input: {
    id: string;
    name?: string;
    proxy?: string;
    startUrl?: string;
    headed?: boolean;
    groupId?: string | null;
    operationId?: string;
    createdBy?: Creator;
  }): Environment => this.#envs.create(input);
  createWithStatus = (input: {
    id: string;
    name?: string;
    proxy?: string | null;
    startUrl?: string;
    headed?: boolean;
    groupId?: string | null;
    operationId?: string;
    createdBy?: Creator;
  }): { environment: Environment; created: boolean } => this.#envs.createWithStatus(input);
  update = (id: string, patch: EnvironmentPatch): Environment => this.#envs.update(id, patch);
  updateByPlugin = (
    id: string,
    pluginId: string,
    patch: { proxy?: string | null; trustedCa?: string | null },
  ): Environment => this.#envs.updateByPlugin(id, pluginId, patch);
  revertPluginManagedConfigs = (pluginId: string, envIds?: ReadonlyArray<string>): string[] =>
    this.#envs.revertPluginManagedConfigs(pluginId, envIds);
  remove = (id: string): void => this.#envs.remove(id);
  moveToGroup = (id: string, groupId: string | undefined): Environment => this.#envs.moveToGroup(id, groupId);
  reorderEnvironments = (groupId: string | undefined, orderedIds: string[]): void =>
    this.#envs.reorderEnvironments(groupId, orderedIds);

  listGroups = (): Group[] => this.#envs.listGroups();
  groupFor = (id: string): Group | undefined => this.#envs.groupFor(id);
  createGroup = (input: { id?: string; name: string }): Group => this.#envs.createGroup(input);
  renameGroup = (id: string, name: string): Group => this.#envs.renameGroup(id, name);
  setGroupCollapsed = (id: string, collapsed: boolean): Group => this.#envs.setGroupCollapsed(id, collapsed);
  removeGroup = (id: string): { detached: number } => this.#envs.removeGroup(id);
  reorderGroups = (orderedIds: string[]): void => this.#envs.reorderGroups(orderedIds);

  runningSnapshot = (): RunningSnapshot => this.#envs.runningSnapshot();
  saveRunning = (snapshot: RunningSnapshot): void => this.#envs.saveRunning(snapshot);
  tabsFor = (envId: string): RememberedTab[] => this.#envs.tabsFor(envId);
  saveTabs = (envId: string, tabs: RememberedTab[]): void => this.#envs.saveTabs(envId, tabs);

  // ── 应用设置 / 地址历史 / 按域偏好 / 站点记忆 / Saved Flows ──────

  appSettings = (): AppSettings => this.#memory.appSettings();
  setAppSettings = (patch: Partial<AppSettings>): AppSettings => this.#memory.setAppSettings(patch);
  setEnvPinned = (envId: string, pinned: boolean): AppSettings => this.#memory.setEnvPinned(envId, pinned);
  recordUrlHistory = (rawUrl: string): void => this.#memory.recordUrlHistory(rawUrl);
  searchUrlHistory = (query: string, limit = 8): UrlHistoryEntry[] => this.#memory.searchUrlHistory(query, limit);
  clearUrlHistory = (): number => this.#memory.clearUrlHistory();
  domainPref = (envId: string, origin: string): DomainPref | undefined => this.#memory.domainPref(envId, origin);
  listDomainPrefs = (envId?: string): DomainPref[] => this.#memory.listDomainPrefs(envId);
  setDomainPref = (
    envId: string,
    origin: string,
    patch: { zoomFactor?: number; viewportPreset?: ViewportPresetId | null },
  ): DomainPref => this.#memory.setDomainPref(envId, origin, patch);
  removeDomainPref = (envId: string, origin: string): boolean => this.#memory.removeDomainPref(envId, origin);

  getSiteNote = (site: string): SiteNote | undefined => this.#memory.getSiteNote(site);
  listSiteNotes = (): SiteNote[] => this.#memory.listSiteNotes();
  matchSiteNotesForUrl = (rawUrl: string): SiteNote[] => this.#memory.matchSiteNotesForUrl(rawUrl);
  setSiteNote = (site: string, content: string, updatedBy = 'human'): SiteNote =>
    this.#memory.setSiteNote(site, content, updatedBy);
  appendSiteNote = (site: string, text: string, updatedBy = 'human'): SiteNote =>
    this.#memory.appendSiteNote(site, text, updatedBy);
  removeSiteNote = (site: string): boolean => this.#memory.removeSiteNote(site);

  getSavedFlow = (name: string): SavedFlowRecord | undefined => this.#memory.getSavedFlow(name);
  listSavedFlows = (): SavedFlowRecord[] => this.#memory.listSavedFlows();
  matchSavedFlowsForUrl = (rawUrl: string): SavedFlowSummary[] => this.#memory.matchSavedFlowsForUrl(rawUrl);
  saveFlow = (name: string, site: string, spec: SavedFlowSpec, updatedBy = 'agent'): SavedFlowRecord =>
    this.#memory.saveFlow(name, site, spec, updatedBy);
  removeSavedFlow = (name: string): boolean => this.#memory.removeSavedFlow(name);

  // ── 事件流水 ────────────────────────────────────────────────────

  setEventListener(listener: ((cursor: number) => void) | undefined): void {
    this.#onEventRecorded = listener;
  }

  latestEventCursor(): number {
    const row = this.database.prepare('SELECT COALESCE(MAX(rowid), 0) AS cursor FROM events').get() as Row | undefined;
    return Number(row?.cursor ?? 0);
  }

  record(event: EventRecord): EventRecord {
    const result = this.database
      .prepare(
        'INSERT OR REPLACE INTO events (id, environment_id, type, actor, message, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(event.id, event.environmentId ?? null, event.type, event.actor, event.message, event.createdAt);
    this.#recorded += 1;
    if (this.#recorded % 100 === 0 && this.#count('events') > EVENT_LIMIT) this.#pruneEvents();
    const cursor = Number(result.lastInsertRowid ?? 0);
    if (cursor > 0) this.#onEventRecorded?.(cursor);
    return event;
  }

  eventsPage(options: { envId?: string; beforeId?: number; afterId?: number; limit?: number } = {}): EventsPage {
    const limit =
      Number.isFinite(options.limit) && (options.limit ?? 0) > 0 ? Math.min(500, Math.floor(options.limit!)) : 100;
    const latestCursor = this.latestEventCursor();
    const hasAfter = options.afterId !== undefined && Number.isFinite(options.afterId);
    const hasBefore = options.beforeId !== undefined && Number.isFinite(options.beforeId);
    const where: string[] = [];
    const args: Array<string | number> = [];

    if (typeof options.envId === 'string' && options.envId !== '') {
      where.push('environment_id = ?');
      args.push(options.envId);
    }
    if (hasAfter) {
      where.push('rowid > ?');
      args.push(Math.max(0, Math.floor(options.afterId!)));
    }
    if (hasBefore) {
      where.push('rowid < ?');
      args.push(Math.floor(options.beforeId!));
    }

    const order = hasAfter ? 'ASC' : 'DESC';
    const sql = `SELECT rowid, * FROM events ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY rowid ${order} LIMIT ?`;
    args.push(limit + 1);
    const rawRows = this.database.prepare(sql).all(...args) as Array<Row & { rowid: number }>;
    const hasMore = rawRows.length > limit;
    const slice = hasMore ? rawRows.slice(0, limit) : rawRows;
    const nextCursor = hasMore && slice.length > 0 ? Number(slice[slice.length - 1]!.rowid) : null;
    const events = (hasAfter ? slice : [...slice].reverse()).map(rowToEvent);
    return {
      events,
      nextCursor,
      latestCursor,
    };
  }

  events(environmentId?: string, limit = 100): EventRecord[] {
    const size = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 100;
    const rows =
      environmentId === undefined
        ? this.database.prepare('SELECT * FROM events ORDER BY created_at DESC, rowid DESC LIMIT ?').all(size)
        : this.database
            .prepare('SELECT * FROM events WHERE environment_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?')
            .all(environmentId, size);
    return (rows as Row[]).map(rowToEvent).reverse();
  }

  eventsSince(
    options: { environmentId?: string; afterId?: string; since?: string; limit?: number } = {},
  ): EventRecord[] {
    const size =
      Number.isFinite(options.limit) && (options.limit ?? 0) > 0 ? Math.min(500, Math.floor(options.limit!)) : 100;
    let afterRowId = 0;
    if (options.afterId) {
      const anchor = this.database.prepare('SELECT rowid FROM events WHERE id = ?').get(options.afterId) as
        { rowid?: number } | undefined;
      if (anchor && typeof anchor.rowid === 'number') afterRowId = anchor.rowid;
    }
    const where: string[] = [];
    const args: Array<string | number> = [];
    if (options.environmentId) {
      where.push('environment_id = ?');
      args.push(options.environmentId);
    }
    if (afterRowId > 0) {
      where.push('rowid > ?');
      args.push(afterRowId);
    } else if (options.since) {
      where.push('created_at > ?');
      args.push(options.since);
    }
    const sql = `SELECT * FROM events ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY rowid ASC LIMIT ?`;
    args.push(size);
    return (this.database.prepare(sql).all(...args) as Row[]).map(rowToEvent);
  }

  #pruneEvents(): void {
    this.database
      .prepare(
        `DELETE FROM events WHERE id IN (
           SELECT id FROM events ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET ?
         )`,
      )
      .run(EVENT_LIMIT);
  }
}
