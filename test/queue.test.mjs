import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { ingest } from '../plugin/src/queue.mjs'
import { bindAccount, openStore } from '../plugin/src/store.mjs'
import { fixture, thread } from './support.mjs'

const at02 = '2026-01-01T10:02:00.000Z'
const at05 = '2026-01-01T10:05:00.000Z'

function installed(t) {
  const ctx = fixture(t)
  bindAccount(ctx.db, '11', ctx.now())
  ctx.clock.advance(6 * 60_000)
  return ctx
}

test('read_before_first_poll: read PR and later comment each queue once without a subscriber', t => {
  const ctx = installed(t)
  const read = thread('2026-01-01T10:02:00Z', { unread: false, last_read_at: '2026-01-01T10:03:00Z' })
  const page = [
    thread('2026-01-01T09:59:59Z'), thread('2026-01-01T10:00:00Z'),
    ...Array(100).fill(read), { ...read, last_read_at: '2026-01-01T10:04:00Z' },
    thread(at05)
  ]
  const created = ingest(ctx, page)
  assert.deepEqual(created.map(j => j.updated_at), [at02, at05])
  assert.deepEqual(created.map(j => j.state), ['bekliyor', 'bekliyor'])
  assert.notEqual(created[0].job_id, created[1].job_id)
  assert.equal(created[0].account_id, '11')
  assert.equal(created[0].thread_id, '21')
  assert.equal(created[0].repo_id, '31')
  assert.equal(created[0].repo, 'org/example')
  assert.equal(created[0].reason, 'mention')
  assert.equal(created[0].subject_type, 'PullRequest')
  assert.equal(created[0].subject_url, read.subject.url)
  ctx.reopen()
  assert.deepEqual(ingest(ctx, page), [])
  assert.equal(ctx.db.prepare('SELECT count(*) AS n FROM jobs').get().n, 2)
})

test('ingest: a stale page never regresses a job, separate threads may share a timestamp', t => {
  const ctx = installed(t)
  const newer = thread(at05)
  assert.equal(ingest(ctx, [newer]).length, 1)
  ctx.db.exec("UPDATE jobs SET state='tamam'")
  assert.deepEqual(ingest(ctx, [thread(at02), { ...newer, unread: false, last_read_at: at05 }]), [])
  const job = ctx.db.prepare('SELECT * FROM jobs').get()
  assert.equal(job.state, 'tamam')
  assert.equal(job.unread, 0)
  assert.equal(job.last_read_at, at05)
  const [other] = ingest(ctx, [thread(at05, { id: '22' })])
  assert.equal(other.thread_id, '22')
  assert.throws(() => ctx.db.exec("UPDATE jobs SET thread_id='21' WHERE thread_id='22'"), /UNIQUE/)
})

test('ingest: accepts summaries without a URL and discards raw body and response fields', t => {
  const ctx = installed(t)
  const subject = { type: 'Release', title: 'x'.repeat(500), url: null, body: 'discard-body' }
  const [job] = ingest(ctx, [thread(at02, { subject, extra: 'discard-response' })])
  assert.ok(job)
  assert.equal(job.subject_url, null)
  assert.equal(job.subject_type, 'Release')
  assert.ok(job.title.length > 0 && job.title.length < 500)
  assert.doesNotMatch(JSON.stringify(job), /discard-/)
  assert.equal(readFileSync(ctx.path).includes('discard-'), false)
})

test('ingest: rejects invalid versions or identifiers and rolls back the whole page', t => {
  const ctx = installed(t)
  for (const bad of [
    { updated_at: 'later' }, { updated_at: '2026-02-30T00:00:00Z' }, { id: '' },
    { repository: { id: Number.MAX_SAFE_INTEGER + 1, full_name: 'org/example' } }
  ]) {
    assert.throws(() => ingest(ctx, [thread(at02), thread(at05, bad)]), /invalid_thread/)
    assert.equal(ctx.db.prepare('SELECT count(*) AS n FROM jobs').get().n, 0)
  }
})

test('ingest: a frozen account cannot change the queue', t => {
  const ctx = installed(t)
  bindAccount(ctx.db, '22', ctx.now())
  assert.throws(() => ingest(ctx, [thread(at05)]), /account_frozen/)
  assert.equal(ctx.db.prepare('SELECT count(*) AS n FROM jobs').get().n, 0)
})

test('ingest: missing or malformed read metadata cannot block a valid version', t => {
  const ctx = installed(t)
  const [job] = ingest(ctx, [thread(at02, { unread: undefined, last_read_at: 'invalid' })])
  assert.equal(job.state, 'bekliyor')
  assert.equal(job.last_read_at, null)
  assert.equal(job.unread, null)
})

test('queue migration preserves a previous installation boundary', t => {
  const ctx = fixture(t)
  const legacyPath = ctx.path + '-v1'
  const legacy = new DatabaseSync(legacyPath)
  try {
    legacy.exec(`
      CREATE TABLE scan (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1) DEFAULT 1,
        account_id TEXT NOT NULL UNIQUE, installed_at TEXT NOT NULL,
        frozen INTEGER NOT NULL DEFAULT 0 CHECK (frozen IN (0, 1)),
        last_success TEXT, next_at INTEGER NOT NULL DEFAULT 0,
        incomplete INTEGER NOT NULL DEFAULT 0 CHECK (incomplete IN (0, 1)), error TEXT
      ) STRICT;
      CREATE TABLE validators (
        account_id TEXT NOT NULL REFERENCES scan(account_id), url TEXT NOT NULL,
        etag TEXT, last_modified TEXT, next_url TEXT, PRIMARY KEY (account_id, url)
      ) STRICT;
      PRAGMA user_version = 1;
      INSERT INTO scan(account_id, installed_at) VALUES ('11', '2026-01-01T10:00:00.000Z');
    `)
  } finally {
    legacy.close()
  }
  ctx.db.close()
  ctx.db = openStore(legacyPath)
  assert.equal(ingest(ctx, [thread('2026-01-01T10:00:00Z')]).length, 0)
  assert.equal(ingest(ctx, [thread(at02)]).length, 1)
})
