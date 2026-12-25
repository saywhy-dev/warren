/**
 * 账号管理插件数据访问层（SQLite 存储边界）。
 *
 * 独占职责：建表、版本迁移、写事务与 savepoint、CRUD、回收站与行映射。
 * 严格保持与调用方身份无关：仅接受显式布尔/字段查询参数，不读取或分支判断调用方角色。
 */
import { EQUIVALENT_DOMAINS_KV_KEY, MATCH_MODE_SET, accountError, isPlainObject } from './domain-policy.js';

const ACCOUNT_COLUMNS = `id, name, url, urls, username, password, totp_secret, extra_fields, note, tags,
  display_aliases, app_hints, manual_verification_hint,
  selectors, allowed_hosts, env_ids, match_mode, pinned, use_count, last_used_at, deleted_at,
  created_at, updated_at`;

const ACCOUNT_MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS accounts (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     name TEXT NOT NULL,
     url TEXT NOT NULL DEFAULT '',
     username TEXT NOT NULL DEFAULT '',
     password TEXT NOT NULL DEFAULT '',
     note TEXT NOT NULL DEFAULT '',
     tags TEXT NOT NULL DEFAULT '',
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL,
     display_aliases TEXT NOT NULL DEFAULT '[]',
     app_hints TEXT NOT NULL DEFAULT '[]',
     manual_verification_hint TEXT NOT NULL DEFAULT '',
     totp_secret TEXT NOT NULL DEFAULT '',
     urls TEXT NOT NULL DEFAULT '[]',
     extra_fields TEXT NOT NULL DEFAULT '{}',
     selectors TEXT NOT NULL DEFAULT '{}',
     allowed_hosts TEXT NOT NULL DEFAULT '[]',
     env_ids TEXT NOT NULL DEFAULT '[]',
     match_mode TEXT NOT NULL DEFAULT 'auto',
     pinned INTEGER NOT NULL DEFAULT 0,
     use_count INTEGER NOT NULL DEFAULT 0,
     last_used_at TEXT NOT NULL DEFAULT '',
     deleted_at TEXT NOT NULL DEFAULT ''
   );
   CREATE INDEX IF NOT EXISTS accounts_updated ON accounts (updated_at DESC, id DESC);`,
];

const EXTRA_SCHEMA_COLUMNS = [
  ['display_aliases', "TEXT NOT NULL DEFAULT '[]'"],
  ['app_hints', "TEXT NOT NULL DEFAULT '[]'"],
  ['manual_verification_hint', "TEXT NOT NULL DEFAULT ''"],
  ['totp_secret', "TEXT NOT NULL DEFAULT ''"],
  ['urls', "TEXT NOT NULL DEFAULT '[]'"],
  ['extra_fields', "TEXT NOT NULL DEFAULT '{}'"],
  ['selectors', "TEXT NOT NULL DEFAULT '{}'"],
  ['allowed_hosts', "TEXT NOT NULL DEFAULT '[]'"],
  ['env_ids', "TEXT NOT NULL DEFAULT '[]'"],
  ['match_mode', "TEXT NOT NULL DEFAULT 'auto'"],
  ['pinned', 'INTEGER NOT NULL DEFAULT 0'],
  ['use_count', 'INTEGER NOT NULL DEFAULT 0'],
  ['last_used_at', "TEXT NOT NULL DEFAULT ''"],
  ['deleted_at', "TEXT NOT NULL DEFAULT ''"],
];

const WRITABLE_COLUMNS = new Set([
  'name',
  'url',
  'urls',
  'username',
  'password',
  'totp_secret',
  'extra_fields',
  'note',
  'tags',
  'display_aliases',
  'app_hints',
  'manual_verification_hint',
  'selectors',
  'allowed_hosts',
  'env_ids',
  'match_mode',
  'pinned',
]);

function parseArray(value) {
  try {
    const parsed = JSON.parse(String(value || '[]'));
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch (err) {
    console.warn('[account-manager] store parseArray failed', err);
    return [];
  }
}

function parseStringMap(value) {
  try {
    const parsed = JSON.parse(String(value || '{}'));
    if (!isPlainObject(parsed)) return {};
    const out = {};
    for (const [key, item] of Object.entries(parsed)) {
      if (typeof item === 'string') out[key] = item;
      else if (item !== null && item !== undefined) out[key] = String(item);
    }
    return out;
  } catch (err) {
    console.warn('[account-manager] store parseStringMap failed', err);
    return {};
  }
}

export function parseSelectors(value) {
  try {
    const parsed = JSON.parse(String(value || '{}'));
    if (!isPlainObject(parsed)) return {};
    const out = {};
    for (const [key, item] of Object.entries(parsed)) {
      if (typeof item === 'string' && item.trim()) {
        out[key] = item.trim();
      } else if (isPlainObject(item)) {
        out[key] = item;
      }
    }
    return out;
  } catch (err) {
    console.warn('[account-manager] store parseSelectors failed', err);
    return {};
  }
}

export function toAccount(row) {
  return {
    id: Number(row.id),
    name: String(row.name),
    url: String(row.url ?? ''),
    urls: parseArray(row.urls),
    username: String(row.username ?? ''),
    password: String(row.password ?? ''),
    totpSecret: String(row.totp_secret ?? ''),
    extraFields: parseStringMap(row.extra_fields),
    note: String(row.note ?? ''),
    tags: String(row.tags ?? ''),
    displayAliases: parseArray(row.display_aliases),
    appHints: parseArray(row.app_hints),
    manualVerificationHint: String(row.manual_verification_hint ?? ''),
    selectors: parseSelectors(row.selectors),
    allowedHosts: parseArray(row.allowed_hosts),
    envIds: parseArray(row.env_ids),
    matchMode: MATCH_MODE_SET.has(String(row.match_mode || '')) ? String(row.match_mode) : 'auto',
    pinned: Boolean(row.pinned),
    useCount: Number(row.use_count ?? 0) || 0,
    lastUsedAt: String(row.last_used_at ?? ''),
    deletedAt: String(row.deleted_at ?? ''),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export async function migrateAccountsDb(storage) {
  await storage.sql.migrate(ACCOUNT_MIGRATIONS);
  const columns = await storage.sql.query('PRAGMA table_info(accounts)');
  const present = new Set(columns.map((column) => String(column.name)));
  for (const [name, definition] of EXTRA_SCHEMA_COLUMNS) {
    if (!present.has(name)) {
      await storage.sql.run(`ALTER TABLE accounts ADD COLUMN ${name} ${definition}`);
    }
  }
}

export async function rowOf(host, id) {
  const rows = await host.storage.sql.query(`SELECT ${ACCOUNT_COLUMNS} FROM accounts WHERE id = ?`, [id]);
  const row = rows[0];
  if (!row) throw accountError('ACCOUNT_NOT_FOUND', `账号 ${id} 不存在`);
  return row;
}

export async function queryAccountRows(host, options = {}) {
  const query = String(options.query || '');
  const tag = String(options.tag || '');
  const onlyDeleted = Boolean(options.onlyDeleted);
  const includeDeleted = Boolean(options.includeDeleted);
  const pinnedFirst = options.pinnedFirst !== false;
  const sortBy = String(options.sortBy || 'updated');
  const includeUsernameInSearch = Boolean(options.includeUsernameInSearch);

  const where = [];
  const params = [];
  if (onlyDeleted) {
    where.push("deleted_at != ''");
  } else if (!includeDeleted) {
    where.push("deleted_at = ''");
  }
  if (query) {
    const like = `%${query}%`;
    if (includeUsernameInSearch) {
      where.push(
        '(name LIKE ? OR url LIKE ? OR urls LIKE ? OR display_aliases LIKE ? OR username LIKE ? OR note LIKE ? OR tags LIKE ?)',
      );
      params.push(like, like, like, like, like, like, like);
    } else {
      where.push('(name LIKE ? OR url LIKE ? OR urls LIKE ? OR display_aliases LIKE ? OR note LIKE ? OR tags LIKE ?)');
      params.push(like, like, like, like, like, like);
    }
  }
  if (tag) {
    where.push('tags LIKE ?');
    params.push(`%${tag}%`);
  }

  const orderParts = [];
  if (pinnedFirst && !onlyDeleted) orderParts.push('pinned DESC');
  if (sortBy === 'recent') orderParts.push('last_used_at DESC, updated_at DESC, id DESC');
  else if (sortBy === 'frequent') orderParts.push('use_count DESC, last_used_at DESC, updated_at DESC, id DESC');
  else if (sortBy === 'name') orderParts.push('name COLLATE NOCASE ASC, id DESC');
  else orderParts.push('updated_at DESC, id DESC');

  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  return host.storage.sql.query(
    `SELECT ${ACCOUNT_COLUMNS} FROM accounts ${clause} ORDER BY ${orderParts.join(', ')} LIMIT 500`,
    params,
  );
}

export async function listAccountRowsByDeleted(host, includeDeleted, orderBy = 'updated_at DESC, id DESC LIMIT 500') {
  const where = includeDeleted ? '' : "WHERE deleted_at = ''";
  return host.storage.sql.query(`SELECT ${ACCOUNT_COLUMNS} FROM accounts ${where} ORDER BY ${orderBy}`);
}

export async function insertAccountRow(host, account, now) {
  const runResult = await host.storage.sql.run(
    `INSERT INTO accounts (
       name, url, urls, username, password, totp_secret, extra_fields, note, tags,
       display_aliases, app_hints, manual_verification_hint,
       selectors, allowed_hosts, env_ids, match_mode, pinned,
       use_count, last_used_at, deleted_at, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, '', '', ?, ?)`,
    [
      account.name,
      account.url,
      account.urls,
      account.username,
      account.password,
      account.totp_secret,
      account.extra_fields,
      account.note,
      account.tags,
      account.display_aliases,
      account.app_hints,
      account.manual_verification_hint,
      account.selectors,
      account.allowed_hosts,
      account.env_ids,
      account.match_mode || 'auto',
      account.pinned,
      now,
      now,
    ],
  );
  return runResult && runResult.lastInsertRowid ? Number(runResult.lastInsertRowid) : undefined;
}

export async function updateAccountRow(host, id, columnValues, now) {
  const sets = [];
  const params = [];
  for (const [column, value] of Object.entries(columnValues)) {
    if (!WRITABLE_COLUMNS.has(column)) {
      throw accountError('ACCOUNT_FIELD_INVALID', `非法更新列: ${column}`);
    }
    sets.push(`${column} = ?`);
    params.push(value);
  }
  if (!sets.length) throw accountError('ACCOUNT_NO_FIELDS', '没有要改的字段');
  sets.push('updated_at = ?');
  params.push(now, id);
  await host.storage.sql.run(`UPDATE accounts SET ${sets.join(', ')} WHERE id = ?`, params);
}

export async function overwriteAccountRow(host, id, account, now) {
  await host.storage.sql.run(
    `UPDATE accounts SET
       name = ?, url = ?, urls = ?, username = ?, password = ?, totp_secret = ?, extra_fields = ?,
       note = ?, tags = ?, display_aliases = ?, app_hints = ?,
       manual_verification_hint = ?,
       selectors = ?, allowed_hosts = ?, env_ids = ?, match_mode = ?, pinned = ?, updated_at = ?
     WHERE id = ?`,
    [
      account.name,
      account.url,
      account.urls,
      account.username,
      account.password,
      account.totp_secret,
      account.extra_fields,
      account.note,
      account.tags,
      account.display_aliases,
      account.app_hints,
      account.manual_verification_hint,
      account.selectors,
      account.allowed_hosts,
      account.env_ids,
      account.match_mode || 'auto',
      account.pinned,
      now,
      id,
    ],
  );
}

export async function loadEquivalentDomains(host) {
  if (!host || !host.storage || !host.storage.kv || typeof host.storage.kv.get !== 'function') {
    return [];
  }
  const raw = await host.storage.kv.get(EQUIVALENT_DOMAINS_KV_KEY);
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((group) => Array.isArray(group) && group.length >= 2)
    .map((group) =>
      group
        .map((item) =>
          String(item || '')
            .trim()
            .toLowerCase(),
        )
        .filter(Boolean),
    )
    .filter((group) => group.length >= 2);
}

export async function saveEquivalentDomains(host, groups) {
  if (!host || !host.storage || !host.storage.kv || typeof host.storage.kv.set !== 'function') {
    throw accountError('ACCOUNT_STORAGE_UNAVAILABLE', '当前运行时不支持 plugin KV 存储');
  }
  await host.storage.kv.set(EQUIVALENT_DOMAINS_KV_KEY, groups);
  return groups;
}

export async function deleteAccountRow(host, id) {
  await host.storage.sql.run('DELETE FROM accounts WHERE id = ?', [id]);
}

export async function trashAccountRow(host, id, now) {
  await host.storage.sql.run('UPDATE accounts SET deleted_at = ?, updated_at = ? WHERE id = ?', [now, now, id]);
}

export async function restoreAccountRow(host, id, now) {
  await host.storage.sql.run("UPDATE accounts SET deleted_at = '', updated_at = ? WHERE id = ?", [now, id]);
}

export async function purgeDeletedAccountRows(host) {
  const res = await host.storage.sql.run("DELETE FROM accounts WHERE deleted_at != ''");
  return res && res.changes !== undefined ? Number(res.changes) : 0;
}

export async function setPinnedRow(host, id, pinned, now) {
  await host.storage.sql.run('UPDATE accounts SET pinned = ?, updated_at = ? WHERE id = ?', [pinned, now, id]);
}

export async function saveSelectorsRow(host, id, serialized, now) {
  await host.storage.sql.run('UPDATE accounts SET selectors = ?, updated_at = ? WHERE id = ?', [serialized, now, id]);
}

export async function recordAccountUseRow(host, id, now) {
  await host.storage.sql.run('UPDATE accounts SET use_count = use_count + 1, last_used_at = ? WHERE id = ?', [now, id]);
}

export async function withImportTransaction(host, fn) {
  await host.storage.sql.exec('BEGIN');
  try {
    const withSavepoint = async (savepoint, work) => {
      await host.storage.sql.exec(`SAVEPOINT ${savepoint}`);
      try {
        const result = await work();
        await host.storage.sql.exec(`RELEASE SAVEPOINT ${savepoint}`);
        return { ok: true, result };
      } catch (err) {
        try {
          await host.storage.sql.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
          await host.storage.sql.exec(`RELEASE SAVEPOINT ${savepoint}`);
        } catch (rollbackErr) {
          console.warn('[account-manager] savepoint rollback cleanup failed', rollbackErr);
        }
        return { ok: false, error: err };
      }
    };
    const out = await fn({ withSavepoint });
    await host.storage.sql.exec('COMMIT');
    return out;
  } catch (err) {
    try {
      await host.storage.sql.exec('ROLLBACK');
    } catch (rollbackErr) {
      console.warn('[account-manager] transaction rollback cleanup failed', rollbackErr);
    }
    throw err;
  }
}
