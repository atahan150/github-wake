import { mergeTargets } from './merge-targets.mjs'
import { dirname, join } from 'node:path'
import { closeSync, openSync, rmSync, statSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'

const migrations = [
  `
    CREATE TABLE scan (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1) DEFAULT 1,
      account_id TEXT NOT NULL UNIQUE,
      installed_at TEXT NOT NULL,
      frozen INTEGER NOT NULL DEFAULT 0 CHECK (frozen IN (0, 1)),
      last_success TEXT,
      next_at INTEGER NOT NULL DEFAULT 0,
      incomplete INTEGER NOT NULL DEFAULT 0 CHECK (incomplete IN (0, 1)),
      error TEXT
    ) STRICT;

    CREATE TABLE validators (
      account_id TEXT NOT NULL REFERENCES scan(account_id),
      url TEXT NOT NULL,
      etag TEXT,
      last_modified TEXT,
      next_url TEXT,
      PRIMARY KEY (account_id, url)
    ) STRICT;
  `,
  `
    CREATE TABLE jobs (
      job_id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL REFERENCES scan(account_id),
      thread_id TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      repo_id TEXT NOT NULL,
      repo TEXT NOT NULL,
      reason TEXT NOT NULL,
      subject_type TEXT NOT NULL,
      subject_url TEXT,
      title TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'bekliyor',
      unread INTEGER,
      last_read_at TEXT,
      UNIQUE (account_id, thread_id, updated_at)
    ) STRICT;
  `,
  `
    ALTER TABLE scan ADD COLUMN failures INTEGER NOT NULL DEFAULT 0 CHECK (failures >= 0);
  `,
  `
    CREATE TABLE subscriptions (
      account_id TEXT NOT NULL REFERENCES scan(account_id),
      repo_id TEXT NOT NULL,
      repo TEXT NOT NULL COLLATE NOCASE,
      target_id TEXT,
      generation INTEGER NOT NULL CHECK (generation > 0),
      reasons TEXT NOT NULL,
      subject_types TEXT NOT NULL,
      PRIMARY KEY (account_id, repo_id)
    ) STRICT;
    CREATE INDEX subscriptions_target ON subscriptions(account_id, target_id, repo_id);
    CREATE INDEX jobs_repo ON jobs(account_id, repo_id);
  `,
  `
    ALTER TABLE jobs ADD COLUMN lease_id TEXT;
    ALTER TABLE jobs ADD COLUMN lease_target_id TEXT;
    ALTER TABLE jobs ADD COLUMN lease_generation INTEGER;
    ALTER TABLE jobs ADD COLUMN expires_at INTEGER;
    ALTER TABLE jobs ADD COLUMN detail_opened INTEGER NOT NULL DEFAULT 0 CHECK (detail_opened IN (0, 1));
    ALTER TABLE jobs ADD COLUMN result TEXT;
    ALTER TABLE jobs ADD COLUMN note TEXT;
    ALTER TABLE jobs ADD COLUMN release_reason TEXT;
    CREATE UNIQUE INDEX jobs_one_lease ON jobs(account_id, thread_id) WHERE state='isleniyor';
  `,
  `
    CREATE TABLE targets (
      target_id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      terminal_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      session_id TEXT NOT NULL,
      UNIQUE (workspace_id, terminal_id, provider, session_id)
    ) STRICT;
  `,
  `
    ALTER TABLE jobs ADD COLUMN lease_question_id TEXT;
    CREATE TABLE questions (
      question_id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL REFERENCES scan(account_id),
      job_id TEXT NOT NULL REFERENCES jobs(job_id),
      target_id TEXT NOT NULL,
      question TEXT NOT NULL,
      asked_by TEXT NOT NULL,
      ask_request_id TEXT NOT NULL,
      asked_lease_id TEXT NOT NULL,
      notified_at INTEGER,
      delivered INTEGER NOT NULL DEFAULT 0 CHECK (delivered IN (0, 1)),
      resumed_by TEXT,
      resume_request_id TEXT,
      answer_ref TEXT,
      resume_lease_id TEXT,
      resume_expires_at INTEGER,
      UNIQUE (account_id, asked_by, ask_request_id),
      UNIQUE (account_id, resumed_by, resume_request_id)
    ) STRICT;
    CREATE UNIQUE INDEX questions_one_open ON questions(job_id) WHERE resumed_by IS NULL;
  `,
  `
    ALTER TABLE jobs ADD COLUMN close_state TEXT NOT NULL DEFAULT 'deferred'
      CHECK (close_state IN ('deferred', 'confirmed', 'uncertain'));
    ALTER TABLE jobs ADD COLUMN close_mode TEXT CHECK (close_mode IN ('read', 'done'));
    ALTER TABLE jobs ADD COLUMN close_ack INTEGER NOT NULL DEFAULT 0 CHECK (close_ack IN (0, 1));
  `,
  `
    CREATE TABLE wake_groups (
      wake_id TEXT PRIMARY KEY,
      target_id TEXT NOT NULL UNIQUE,
      state TEXT NOT NULL CHECK (state IN ('uncertain', 'accepted', 'held')),
      review_at INTEGER
    ) STRICT;
    CREATE TABLE wake_jobs (
      wake_id TEXT NOT NULL REFERENCES wake_groups(wake_id) ON DELETE CASCADE,
      job_id TEXT NOT NULL REFERENCES jobs(job_id),
      generation INTEGER NOT NULL,
      PRIMARY KEY (wake_id, job_id)
    ) STRICT;
    CREATE TABLE wake_attempts (
      wake_id TEXT PRIMARY KEY,
      target_id TEXT NOT NULL,
      sent_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX wake_attempts_target ON wake_attempts(target_id, sent_at);
  `,
  `
    ALTER TABLE jobs ADD COLUMN finished_by TEXT;
    CREATE TABLE tool_requests (
      target_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      response TEXT NOT NULL,
      PRIMARY KEY (target_id, request_id)
    ) STRICT;
    CREATE TABLE tool_cursors (
      cursor_id TEXT PRIMARY KEY,
      scope TEXT NOT NULL,
      anchor TEXT NOT NULL
    ) STRICT;
  `,
  `
    ALTER TABLE scan ADD COLUMN github_retry_at INTEGER NOT NULL DEFAULT 0;
    UPDATE scan SET github_retry_at=next_at WHERE error='rate_limited';
    ALTER TABLE jobs ADD COLUMN close_checked_at INTEGER;
  `,
  `
    ALTER TABLE jobs ADD COLUMN recorded_at INTEGER;
    CREATE TABLE events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      at_ms INTEGER NOT NULL,
      type TEXT NOT NULL,
      job_id TEXT,
      thread_id TEXT,
      repo TEXT,
      target_id TEXT,
      provider TEXT,
      wake_id TEXT,
      question_id TEXT,
      detail TEXT NOT NULL CHECK (length(detail) <= 200 AND json_valid(detail))
    ) STRICT;
    CREATE INDEX events_recent ON events(at_ms DESC, id DESC);
    CREATE INDEX events_job_type ON events(job_id, type, at_ms DESC, id DESC);
  `,
  `
    CREATE TABLE playbook_versions (
      account_id TEXT NOT NULL REFERENCES scan(account_id),
      repo_id TEXT NOT NULL,
      version INTEGER NOT NULL CHECK (version > 0),
      text TEXT NOT NULL,
      changed_at INTEGER NOT NULL,
      changed_by TEXT NOT NULL CHECK (json_valid(changed_by)),
      PRIMARY KEY (account_id, repo_id, version)
    ) STRICT;
  `,
  (db, { now }) => mergeTargets(db, now),
  `CREATE TABLE IF NOT EXISTS hidden_repos (
    account_id TEXT NOT NULL REFERENCES scan(account_id), repo_id TEXT NOT NULL,
    repo TEXT NOT NULL COLLATE NOCASE, hidden_at TEXT NOT NULL, unhidden_at TEXT,
    PRIMARY KEY(account_id, repo_id)
  ) STRICT`
]

export const schemaVersion = migrations.length

function backup(db, path, version) {
  const base = join(dirname(path), 'github-wake.before-v' + version)
  for (let i = 0; ; i++) {
    const file = base + (i ? '-' + i : '') + '.sqlite'
    try {
      closeSync(openSync(file, 'wx', 0o600))
    } catch (error) {
      if (error.code === 'EEXIST') continue
      throw error
    }
    try {
      db.prepare('VACUUM INTO ?').run(file)
    } catch (error) {
      rmSync(file, { force: true })
      throw error
    }
    return
  }
}

const afterCommit = new WeakMap()

export function onCommit(db, fn) {
  const callbacks = afterCommit.get(db)
  if (!callbacks) throw new Error('transaction_required')
  callbacks.push(fn)
}

export function openStore(path, { now = Date.now } = {}) {
  // SQLite otherwise initializes a truncated file as a new, empty store.
  if (path !== ':memory:' && statSync(path, { throwIfNoEntry: false })?.size === 0) {
    throw new Error('empty_database')
  }
  const db = new DatabaseSync(path, { enableForeignKeyConstraints: true })
  try {
    const before = db.prepare('PRAGMA user_version').get().user_version
    if (path !== ':memory:' && before > 0 && before < schemaVersion) backup(db, path, before)
    transaction(db, () => {
      const { user_version: version } = db.prepare('PRAGMA user_version').get()
      if (version < 0 || version > migrations.length) throw new Error('unsupported_schema')
      for (const step of migrations.slice(version)) {
        if (typeof step === 'string') db.exec(step)
        else step(db, { now })
      }
      if (version < migrations.length) db.exec('PRAGMA user_version = ' + migrations.length)
    })
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

export function transaction(db, fn) {
  if (fn.constructor.name === 'AsyncFunction') throw new TypeError('async_transaction')
  db.exec('BEGIN IMMEDIATE')
  const callbacks = []
  afterCommit.set(db, callbacks)
  let result
  try {
    result = fn()
    if (typeof result?.then === 'function') throw new TypeError('async_transaction')
    db.exec('COMMIT')
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw error
  } finally {
    afterCommit.delete(db)
  }
  for (const callback of callbacks) callback()
  return result
}

export function commitMutation(ctx, fn) {
  return ctx.commitMutation ? ctx.commitMutation(fn) : transaction(ctx.db, fn)
}

export function bindAccount(db, accountId, now) {
  if (typeof accountId !== 'string' || !/^[1-9]\d*$/.test(accountId)) throw new Error('invalid_account')
  if (typeof now !== 'number' || !Number.isFinite(now) || Math.abs(now) > 8.64e15) throw new Error('invalid_time')
  const installedAt = new Date(now).toISOString()
  return transaction(db, () => {
    const row = db.prepare(`
      INSERT INTO scan(singleton, account_id, installed_at) VALUES (1, ?, ?)
      ON CONFLICT(singleton) DO UPDATE SET frozen = (scan.account_id <> excluded.account_id)
      RETURNING installed_at, frozen
    `).get(accountId, installedAt)
    return { installed_at: row.installed_at, frozen: Boolean(row.frozen) }
  })
}

export function activeAccount(db) {
  const row = db.prepare('SELECT * FROM scan').get()
  if (!row) throw new Error('account_missing')
  if (row.frozen) throw new Error('account_frozen')
  return row
}
