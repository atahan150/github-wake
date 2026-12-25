import { dirname, join } from "node:path"
import assert from 'node:assert/strict'
import { readFileSync, statSync, readdirSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { activeAccount, bindAccount, openStore, schemaVersion, transaction } from '../plugin/src/store.mjs'
import { fixture } from './support.mjs'

test('account_restart: preserves the installation time and freezes on identity change', t => {
  const ctx = fixture(t)
  assert.throws(() => activeAccount(ctx.db), /account_missing/)
  const first = bindAccount(ctx.db, '11', ctx.now())
  assert.deepEqual(first, { installed_at: '2026-01-01T10:00:00.000Z', frozen: false })
  ctx.db.exec("UPDATE scan SET last_success='2026-01-01T10:01:00.000Z', incomplete=1")
  ctx.clock.advance(120_000)
  ctx.reopen()
  assert.deepEqual(bindAccount(ctx.db, '11', ctx.now()), first)
  assert.deepEqual(bindAccount(ctx.db, '22', ctx.now()), { ...first, frozen: true })
  ctx.reopen()
  assert.throws(() => activeAccount(ctx.db), /account_frozen/)
  assert.deepEqual(bindAccount(ctx.db, '11', ctx.now()), first)
  const restored = activeAccount(ctx.db)
  assert.equal(restored.account_id, '11')
  assert.equal(restored.last_success, '2026-01-01T10:01:00.000Z')
  assert.equal(restored.incomplete, 1)
})

test('scan: validates the account and enforces one binding and scoped validators', t => {
  const { db, now } = fixture(t)
  assert.throws(() => bindAccount(db, '', now()), /invalid_account/)
  bindAccount(db, '11', now())
  assert.throws(() => db.exec("INSERT INTO scan(account_id, installed_at) VALUES ('22', 'x')"), /constraint failed/)
  const insert = db.prepare('INSERT INTO validators(account_id, url, etag) VALUES (?, ?, ?)')
  insert.run('11', '/page', 'v1')
  assert.throws(() => insert.run('22', '/page', 'v1'), /FOREIGN KEY/)
  assert.throws(() => insert.run('11', '/page', 'v2'), /UNIQUE/)
})

test('bindAccount: rejects invalid times before changing the account binding', t => {
  const { db, now } = fixture(t)
  const invalid = [null, '', false, undefined, NaN, Infinity, String(now()), 8.64e15 + 1, -8.64e15 - 1]
  for (const value of invalid) assert.throws(() => bindAccount(db, '11', value), /invalid_time/)
  assert.throws(() => activeAccount(db), /account_missing/)
  const first = bindAccount(db, '11', now())
  for (const value of invalid) assert.throws(() => bindAccount(db, '22', value), /invalid_time/)
  assert.equal(activeAccount(db).installed_at, first.installed_at)
})

test('transaction: takes write lock before callback and rolls back errors', t => {
  const { db, path } = fixture(t)
  const other = new DatabaseSync(path)
  t.after(() => other.close())
  db.exec('CREATE TABLE example (id INTEGER)')
  const add = () => db.exec('INSERT INTO example VALUES (1)')
  assert.throws(() => transaction(db, () => {
    assert.throws(() => other.exec('BEGIN IMMEDIATE'), /locked/)
    add()
    throw new Error('rollback')
  }), /rollback/)
  let ran = false
  assert.throws(() => transaction(db, async () => { ran = true }), /async_transaction/)
  assert.equal(ran, false)
  assert.throws(() => transaction(db, () => { add(); return Promise.resolve() }), /async_transaction/)
  assert.equal(db.prepare('SELECT count(*) AS n FROM example').get().n, 0)
  assert.equal(transaction(db, () => { add(); return 42 }), 42)
  assert.equal(db.prepare('SELECT count(*) AS n FROM example').get().n, 1)
})

test('openStore: refuses unknown schema versions and does not replace corrupt data', t => {
  const { db, path } = fixture(t)
  db.exec('PRAGMA user_version = 999')
  db.close()
  assert.throws(() => openStore(path), /unsupported_schema/)
  writeFileSync(path, 'damaged')
  assert.throws(() => openStore(path), /database/)
  assert.equal(readFileSync(path, 'utf8'), 'damaged')
})

test('openStore: refuses a truncated existing database', t => {
  const { db, path } = fixture(t)
  db.close()
  writeFileSync(path, '')
  assert.throws(() => openStore(path), /empty_database/)
  assert.equal(readFileSync(path).length, 0)
})

test('fixture: deterministic identifiers, cancellable timers and no live dependencies', t => {
  const ctx = fixture(t)
  const fired = []
  const cancel = ctx.clock.after(10, () => fired.push('cancelled'))
  ctx.clock.after(20, () => fired.push(ctx.id()))
  ctx.clock.after(5, () => fired.push(ctx.id()))
  cancel()
  ctx.clock.advance(10)
  assert.deepEqual(fired, ['1'])
  ctx.clock.advance(10)
  assert.deepEqual(fired, ['1', '2'])
  assert.throws(() => ctx.api.request(), /unexpected/)
  assert.throws(() => ctx.host.terminal.sendText(), /unexpected/)
  assert.throws(() => ctx.platform.run(), /unexpected/)
})

test('migration_12: preserves existing subscriptions, work and recorded responses', t => {
  const ctx = fixture(t)
  bindAccount(ctx.db, '11', ctx.now())
  ctx.db.exec(`
    DROP TABLE IF EXISTS playbook_versions;
    DROP TABLE IF EXISTS hidden_repos;
    PRAGMA user_version=12;
    INSERT INTO subscriptions VALUES ('11', '31', 'org/example', 'legacy', 4, '[]', '[]');
    INSERT INTO jobs (job_id, account_id, thread_id, updated_at, repo_id, repo, reason, subject_type, title)
    VALUES ('old', '11', '21', '2026-01-01T10:01:00.000Z', '31', 'org/example', 'mention', 'Issue', 'Example');
    INSERT INTO tool_requests VALUES ('legacy', 'previous', 'example', '{"generation":4}');
  `)
  for (let open = 0; open < 2; open++) {
    ctx.reopen()
    assert.equal(ctx.db.prepare('PRAGMA user_version').get().user_version, schemaVersion)
    assert.equal(ctx.db.prepare("SELECT strict FROM pragma_table_list WHERE name='playbook_versions'").get().strict, 1)
    assert.equal(ctx.db.prepare('SELECT count(*) AS n FROM playbook_versions').get().n, 0)
    assert.equal(ctx.db.prepare('SELECT generation FROM subscriptions').get().generation, 4)
    assert.equal(ctx.db.prepare('SELECT job_id FROM jobs').get().job_id, 'old')
    assert.equal(ctx.db.prepare('SELECT response FROM tool_requests').get().response, '{"generation":4}')
  }
})

test('backup_before_migration', t => {
  const ctx = fixture(t)
  const dir = dirname(ctx.path)
  openStore(':memory:').close()
  assert.equal(readdirSync(dir).some(s => s.includes('before')), false)
  for (const suffix of ['', '-1']) {
    ctx.db.exec('PRAGMA user_version=13')
    ctx.reopen()
    const path = join(dir, 'github-wake.before-v13' + suffix + '.sqlite')
    assert.equal(statSync(path).mode & 0o777, 0o600)
    const backup = new DatabaseSync(path, { readOnly: true })
    assert.equal(backup.prepare('PRAGMA user_version').get().user_version, 13)
    backup.close()
  }
})
