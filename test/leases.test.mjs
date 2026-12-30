import assert from 'node:assert/strict'
import { test } from 'node:test'
import { finishLocal, recover, release, renew, take } from '../plugin/src/leases.mjs'
import { eligible, subscribe } from '../plugin/src/ownership.mjs'
import { ingest } from '../plugin/src/queue.mjs'
import { bindAccount } from '../plugin/src/store.mjs'
import { fixture, initialBook, thread } from './support.mjs'

async function installed(t) {
  const ctx = fixture(t)
  ctx.settings.mode = 'active'
  bindAccount(ctx.db, '11', ctx.now())
  ctx.api.repo = async full_name => ({ id: '31', full_name })
  await subscribe(ctx, 'agent', 'org/example', initialBook(ctx, 'agent'))
  return ctx
}

function queued(ctx, id, minute) {
  return ingest(ctx, [thread('2026-01-01T10:0' + minute + ':00Z', { id })])[0]
}

function claim(ctx, target_id = 'agent') {
  const [job] = take(ctx, { target_id, limit: 1 }).jobs
  assert.ok(job)
  return { target_id, job_id: job.job_id, lease_id: job.lease_id }
}

const job = (ctx, id) => ctx.db.prepare('SELECT * FROM jobs WHERE job_id=?').get(id)

test('lease_race: concurrent pulls and batches cannot lease two versions of one thread', async t => {
  const ctx = await installed(t)
  const older = queued(ctx, '21', 1)
  const newer = queued(ctx, '21', 2)
  const input = { target_id: 'agent' }
  const [a, b] = await Promise.all([
    Promise.resolve().then(() => take(ctx, input)),
    Promise.resolve().then(() => take(ctx, input))
  ])
  assert.equal(a.jobs.length + b.jobs.length, 1)
  assert.equal(a.jobs[0].job_id, newer.job_id)
  assert.equal(a.jobs[0].expires_at, ctx.now() + 600_000)
  assert.deepEqual(eligible(ctx, 'agent'), [])
  assert.equal(finishLocal(ctx, {
    ...input, job_id: newer.job_id, lease_id: a.jobs[0].lease_id, result: 'no_op'
  }).state, 'tamam')
  assert.equal(job(ctx, older.job_id).result, 'merged')
  assert.deepEqual(take(ctx, input).jobs, [])
})

test('lease: renews before expiry and rejects old credentials after expiry and recovery', async t => {
  const ctx = await installed(t)
  const row = queued(ctx, '21', 1)
  const first = claim(ctx)
  assert.throws(() => renew(ctx, { ...first, target_id: 'other' }), /invalid_lease/)
  ctx.clock.advance(599_999)
  assert.equal(renew(ctx, first), ctx.now() + 600_000)
  ctx.clock.advance(600_000)
  assert.throws(() => renew(ctx, first), /invalid_lease/)
  assert.throws(() => finishLocal(ctx, { ...first, result: 'completed' }), /invalid_lease/)
  assert.deepEqual(recover(ctx), { requeued: 1, review: 0 })
  const second = claim(ctx)
  assert.equal(second.job_id, first.job_id)
  assert.notEqual(second.lease_id, first.lease_id)
  assert.throws(() => release(ctx, { ...first, reason: 'Stopped' }), /invalid_lease/)
  assert.equal(job(ctx, row.job_id).lease_id, second.lease_id)
  assert.equal(release(ctx, { ...second, reason: 'Stopped' }), 'bekliyor')
})

test('lease: old owner may finish a valid lease after takeover, while the new owner waits', async t => {
  const ctx = await installed(t)
  const older = queued(ctx, '21', 1)
  const first = claim(ctx)
  const newer = queued(ctx, '21', 2)
  await subscribe(ctx, 'next', 'org/example')
  assert.throws(() => renew(ctx, first), /stale_subscription/)
  assert.throws(() => release(ctx, { ...first, reason: 'Stopped' }), /stale_subscription/)
  assert.deepEqual(take(ctx, { target_id: 'next' }).jobs, [])
  assert.throws(() => finishLocal(ctx, { ...first, result: 'done' }), /invalid_result/)
  const finished = finishLocal(ctx, { ...first, result: 'queued', note: 'Accepted' })
  assert.equal(finished.job_id, older.job_id)
  assert.equal(finished.result, 'queued')
  assert.equal(finished.note, 'Accepted')
  assert.equal(claim(ctx, 'next').job_id, newer.job_id)
  assert.throws(() => finishLocal(ctx, { ...first, result: 'completed' }), /invalid_lease/)
})

test('recover: an opened job remains for review after restart and holds its conversation', async t => {
  const ctx = await installed(t)
  const older = queued(ctx, '21', 1)
  const first = claim(ctx)
  queued(ctx, '21', 2)
  const unrelated = queued(ctx, '22', 3)
  ctx.db.prepare('UPDATE jobs SET detail_opened=1 WHERE job_id=?').run(first.job_id)
  assert.equal(claim(ctx).job_id, unrelated.job_id)
  ctx.clock.advance(600_000)
  ctx.reopen()

  assert.deepEqual(recover(ctx), { requeued: 1, review: 1 })
  assert.equal(job(ctx, older.job_id).state, 'inceleme')
  assert.deepEqual(eligible(ctx, 'agent').map(row => row.job_id), [unrelated.job_id])
  const next = claim(ctx)
  ctx.db.prepare('UPDATE jobs SET detail_opened=1 WHERE job_id=?').run(next.job_id)
  assert.equal(release(ctx, { ...next, reason: 'External operation may have run' }), 'inceleme')
  assert.equal(job(ctx, unrelated.job_id).release_reason, 'External operation may have run')
  assert.deepEqual(recover(ctx), { requeued: 0, review: 0 })
})

test('take: observes mode, leaves an asked job in place but not its thread, and pages the oldest available work', async t => {
  const ctx = await installed(t)
  const question = queued(ctx, '21', 1)
  const newer = queued(ctx, '21', 2)
  const first = queued(ctx, '22', 2)
  const second = queued(ctx, '23', 3)
  ctx.db.prepare("UPDATE jobs SET state='soru_bekliyor' WHERE job_id=?").run(question.job_id)
  const input = { target_id: 'agent', repo: 'Org/Example', limit: 1 }
  ctx.settings.mode = 'observe'
  assert.throws(() => take(ctx, input), /inactive_mode/)
  ctx.settings.mode = 'active'
  let cursor = null
  for (const expected of [newer, first, second]) {
    const page = take(ctx, { ...input, cursor })
    assert.deepEqual(page.jobs.map(row => row.job_id), [expected.job_id])
    cursor = page.next_cursor
    assert.equal(cursor, expected === second ? null : expected.job_id)
  }
  assert.equal(job(ctx, question.job_id).state, 'soru_bekliyor')
  assert.deepEqual(take(ctx, { target_id: 'agent' }).jobs, [])
})

test('take: waiting versions of one thread become one job at its newest state, with every reason', async t => {
  const ctx = await installed(t)
  const older = ingest(ctx, [thread('2026-01-01T10:01:00Z', { reason: 'review_requested' })])[0]
  const newer = queued(ctx, '21', 2)
  const other = queued(ctx, '22', 3)
  const page = take(ctx, { target_id: 'agent' })
  assert.deepEqual(page.jobs.map(row => row.job_id), [newer.job_id, other.job_id])
  assert.deepEqual(page.jobs.map(row => row.reasons), [['review_requested', 'mention'], ['mention']])
  const merged = job(ctx, older.job_id)
  assert.deepEqual([merged.state, merged.result, merged.finished_by], ['tamam', 'merged', 'agent'])
  assert.equal(ctx.db.prepare("SELECT job_id FROM events WHERE type='is_birlesti'").all().length, 1)
})

test('take: merging leaves asked, filtered and not yet claimed jobs alone', async t => {
  const ctx = await installed(t)
  const asked = queued(ctx, '21', 1)
  ctx.db.prepare("UPDATE jobs SET state='soru_bekliyor' WHERE job_id=?").run(asked.job_id)
  await subscribe(ctx, 'agent', 'org/example', { reasons: ['mention'] })
  const filtered = ingest(ctx, [thread('2026-01-01T10:02:00Z', { reason: 'comment' })])[0]
  const newest = queued(ctx, '21', 3)
  const waiting = [queued(ctx, '22', 4), queued(ctx, '22', 5)]
  assert.equal(claim(ctx).job_id, newest.job_id)
  assert.equal(job(ctx, asked.job_id).state, 'soru_bekliyor')
  for (const row of [filtered, ...waiting]) assert.equal(job(ctx, row.job_id).state, 'bekliyor')
})
