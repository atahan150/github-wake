import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as events from '../plugin/src/events.mjs'
import { take } from '../plugin/src/leases.mjs'
import { subscribe } from '../plugin/src/ownership.mjs'
import { poll } from '../plugin/src/poll.mjs'
import { ingest } from '../plugin/src/queue.mjs'
import { bindAccount } from '../plugin/src/store.mjs'
import { fixture, initialBook, thread } from './support.mjs'

test('an event failure rolls back the whole page and logs only committed rows', t => {
  const ctx = fixture(t)
  const lines = []
  ctx.logEvent = line => lines.push(line)
  bindAccount(ctx.db, '11', ctx.now())
  ctx.clock.advance(1_000)
  const first = thread(new Date(ctx.now()).toISOString())
  ctx.db.exec(`
    CREATE TRIGGER reject_waiting BEFORE INSERT ON events WHEN NEW.type='beklemede'
    BEGIN SELECT RAISE(ABORT, 'event rejected'); END;
  `)
  assert.throws(() => ingest(ctx, [first]), /event rejected/)
  assert.equal(ctx.db.prepare('SELECT count(*) AS n FROM jobs').get().n, 0)
  assert.equal(ctx.db.prepare('SELECT count(*) AS n FROM events').get().n, 0)
  assert.deepEqual(lines, [])
  ctx.db.exec('DROP TRIGGER reject_waiting')
  assert.equal(ingest(ctx, [first]).length, 1)
  assert.equal(ingest(ctx, [first]).length, 0)
  ctx.reopen()
  assert.deepEqual(ctx.db.prepare('SELECT type FROM events ORDER BY id').all().map(e => e.type),
    ['bildirim_geldi', 'beklemede'])
  assert.equal(lines.length, 2)
  assert.equal(ctx.db.prepare("SELECT strict FROM pragma_table_list WHERE name='events'").get().strict, 1)
})

test('a failed poll cleans expired events and enforces the count limit with tied times', async t => {
  const ctx = fixture(t)
  const cutoff = ctx.now() - 30 * 86_400_000
  ctx.db.prepare("INSERT INTO events (at_ms, type, detail) VALUES (?, 'hata', '{}')").run(cutoff - 1)
  ctx.db.prepare(`
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<20002)
    INSERT INTO events (at_ms, type, detail) SELECT ?, 'hata', '{}' FROM n
  `).run(cutoff)
  ctx.api = { account: async () => { throw Object.assign(new Error('private subprocess output'), { code: 'gh_missing' }) } }
  assert.equal((await poll(ctx)).error, 'gh_missing')
  const { n, oldest } = ctx.db.prepare('SELECT count(*) AS n, min(id) AS oldest FROM events').get()
  assert.equal(n, 20_000)
  assert.equal(oldest, 5)
  const latest = events.recentEvents(ctx.db)
  assert.equal(latest.length, 50)
  assert.deepEqual(latest.slice(0, 2).map(row => row.id), [20004, 20003])
  const event = ctx.db.prepare('SELECT type, detail FROM events ORDER BY id DESC LIMIT 1').get()
  assert.equal(event.type, 'hata')
  assert.deepEqual(JSON.parse(event.detail), { source: 'gh', code: 'gh_missing' })
})

test('claiming a job saved before the migration never invents a local duration', async t => {
  const ctx = fixture(t)
  bindAccount(ctx.db, '11', ctx.now())
  ctx.clock.advance(5_000)
  ctx.db.prepare(`
    INSERT INTO jobs (job_id, account_id, thread_id, updated_at, repo_id, repo, reason, subject_type, title)
    VALUES ('legacy', '11', '21', '2026-01-01T10:00:01.000Z', '31', 'org/example', 'mention', 'Issue', 'Title')
  `).run()
  ctx.settings.mode = 'active'
  ctx.api.repo = async full_name => ({ id: '31', full_name })
  await subscribe(ctx, 'target', 'org/example', initialBook(ctx, 'target'))
  const [job] = take(ctx, { target_id: 'target' }).jobs
  assert.equal(job.job_id, 'legacy')
  assert.deepEqual(events.recentEvents(ctx.db)[0].detail, { github_seconds: 4, local_seconds: null })
})

test('a scan removes expired rows without discarding the exact cutoff', async t => {
  const ctx = fixture(t)
  const cutoff = ctx.now() - 30 * 86_400_000
  const insert = ctx.db.prepare("INSERT INTO events (at_ms, type, detail) VALUES (?, 'hata', '{}')")
  insert.run(cutoff - 1)
  insert.run(cutoff)
  ctx.api = { account: async () => '11', request: async () => ({ status: 200, headers: {}, data: [] }) }
  assert.equal((await poll(ctx)).added, 0)
  assert.deepEqual(ctx.db.prepare('SELECT at_ms, type FROM events ORDER BY id').all().map(row => [row.at_ms, row.type]),
    [[cutoff, 'hata'], [ctx.now(), 'tarama_tamamlandi']])
})

test('hour_flag: the last-hour error is independent of list size and wake failures', t => {
  const ctx = fixture(t)
  const add = ctx.db.prepare("INSERT INTO events (at_ms, type, detail) VALUES (?, ?, '{}')")
  add.run(ctx.now() + 500_000, 'hata')
  add.run(ctx.now() - 3_540_000, 'hata')
  add.run(ctx.now() - 1, 'uyandirma_basarisiz')
  for (let i = 0; i < 51; i++) add.run(ctx.now(), 'tarama_tamamlandi')
  assert.equal(events.recentEvents(ctx.db).length, 50)
  assert.ok(events.recentEvents(ctx.db).every(row => row.at_ms >= ctx.now()))
  assert.equal(events.hasRecentError?.(ctx.db, ctx.now()), true)
  ctx.clock.advance(60_000)
  assert.equal(events.hasRecentError(ctx.db, ctx.now()), false)
})

test('scope_before_limit: repository matching is case-insensitive and precedes the 50 row limit', t => {
  const ctx = fixture(t)
  const add = ctx.db.prepare("INSERT INTO events (at_ms, type, repo, detail) VALUES (?, ?, ?, '{}')")
  add.run(ctx.now() - 1000, 'bildirim_geldi', 'org/first')
  for (let i = 0; i < 51; i++) add.run(ctx.now(), 'tarama_tamamlandi', 'org/second')
  add.run(ctx.now(), 'hata', 'org/second')
  assert.deepEqual(events.recentEvents(ctx.db, { repos: ['ORG/FIRST'] }).map(row => row.repo), ['org/first'])
  assert.equal(events.hasRecentError(ctx.db, ctx.now()), true)
})

test('event filters apply before the row limit and combine with repository scope', t => {
  const ctx = fixture(t)
  const add = ctx.db.prepare("INSERT INTO events (at_ms, type, repo, detail) VALUES (?, ?, ?, '{}')")
  add.run(ctx.now() - 3, 'hata', 'org/first')
  add.run(ctx.now() - 2, 'uyandirma_basarisiz', 'org/first')
  add.run(ctx.now() - 1, 'hata', 'org/second')
  for (let i = 0; i < 51; i++) add.run(ctx.now(), 'bildirim_geldi', 'org/first')
  for (let i = 0; i < 51; i++) add.run(ctx.now(), 'tarama_tamamlandi', null)

  const types = (repo, filters) => events.recentEvents(ctx.db, { ...filters, repos: repo ? [repo] : undefined }).map(row => row.type)
  assert.deepEqual(new Set(types(null, { showScans: false })), new Set(['bildirim_geldi']))
  assert.deepEqual(new Set(types(null, { showScans: true })), new Set(['tarama_tamamlandi']))
  assert.deepEqual(types('ORG/FIRST', { showScans: true, errorsOnly: true }), ['uyandirma_basarisiz', 'hata'])
})

test('events_repos', t => {
  const { db } = fixture(t)
  for (const repo of ['org/a','org/b','org/c',null]) {
    db.prepare("INSERT INTO events(at_ms,type,repo,detail) VALUES (1,'x',?,'{}')").run(repo)
  }
  assert.deepEqual(events.recentEvents(db, { repos: ['org/a','org/b'] }).map(e => e.repo), ['org/b','org/a'])
  assert.deepEqual(events.recentEvents(db, { repos: [] }), [])
  assert.equal(events.recentEvents(db).length, 4)
})
