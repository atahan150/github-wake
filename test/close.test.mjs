import assert from 'node:assert/strict'
import { test } from 'node:test'
import { closeThread, reconcileClosures } from '../plugin/src/close.mjs'
import { finishLocal, take } from '../plugin/src/leases.mjs'
import { subscribe } from '../plugin/src/ownership.mjs'
import { ingest } from '../plugin/src/queue.mjs'
import { bindAccount } from '../plugin/src/store.mjs'
import { apiResponse } from './fixtures/github.mjs'
import { fixture, initialBook, thread } from './support.mjs'

const endpoint = '/notifications/threads/21'
const event = (minute = 1, overrides = {}) => thread('2026-01-01T10:0' + minute + ':00Z', overrides)
const jobs = ctx => ctx.db.prepare('SELECT * FROM jobs ORDER BY updated_at').all()

async function finished(t) {
  const ctx = fixture(t)
  ctx.settings.mode = 'active'
  bindAccount(ctx.db, '11', ctx.now())
  ctx.api.repo = async full_name => ({ id: '31', full_name })
  ctx.api.account = async () => '11'
  await subscribe(ctx, 'agent', 'org/example', initialBook(ctx, 'agent'))
  ingest(ctx, [event()])
  const [{ job_id, lease_id }] = take(ctx, { target_id: 'agent' }).jobs
  finishLocal(ctx, { job_id, lease_id, target_id: 'agent', result: 'completed' })
  return { ctx, job_id }
}

const timeline = '/repos/org/example/issues/7/timeline?per_page=100'
const commented = user => ({ event: 'commented', user: { id: user }, created_at: '2026-01-01T10:01:40Z' })

function withComment(row, comment) {
  return { ...row, subject: { ...row.subject, latest_comment_url: 'https://api.github.com/repos/org/example/issues/comments/' + comment } }
}

function requests(t, ctx, ...replies) {
  const calls = []
  const methods = replies.map(([method]) => method)
  ctx.api.request = async (method, path) => {
    if (path === timeline) return apiResponse([commented(99)])
    calls.push([method, path])
    const [, reply] = replies.shift() ?? []
    if (reply instanceof Error) throw reply
    return typeof reply === 'function' ? reply() : reply
  }
  t.after(() => assert.deepEqual(calls, methods.map(method => [method, endpoint])))
}

test('late_read_update: enqueues an already-read comment found after writing and preserves the local result', async t => {
  const { ctx, job_id } = await finished(t)
  let intent
  requests(t, ctx,
    ['GET', apiResponse(event())],
    ['PATCH', () => {
      const [row] = jobs(ctx)
      intent = [row.close_mode, row.close_state, ctx.db.isTransaction]
      return apiResponse(null, 205)
    }],
    ['GET', apiResponse(event(2, { unread: false }))]
  )
  assert.equal(await closeThread(ctx, job_id), 'deferred')
  assert.deepEqual(intent, ['read', 'uncertain', false])
  assert.deepEqual(jobs(ctx).map(row => [row.state, row.close_state]), [
    ['tamam', 'deferred'], ['bekliyor', 'deferred']
  ])
  assert.equal(jobs(ctx)[0].result, 'completed')
})

test('close: preflight finds new work and skips writing; read mode accepts an already-read thread', async t => {
  const a = await finished(t)
  requests(t, a.ctx, ['GET', apiResponse(event(2, { unread: false }))])
  assert.equal(await closeThread(a.ctx, a.job_id), 'deferred')
  assert.equal(jobs(a.ctx).filter(row => row.state === 'bekliyor').length, 1)

  const b = await finished(t)
  requests(t, b.ctx, ['GET', apiResponse(event(1, { unread: false }))])
  assert.equal(await closeThread(b.ctx, b.job_id), 'confirmed')
  assert.equal(jobs(b.ctx)[0].close_state, 'confirmed')
  assert.equal(await closeThread(b.ctx, b.job_id), 'confirmed')
})

test('close: done mode still deletes a read thread and accepts only confirmed disappearance', async t => {
  const { ctx, job_id } = await finished(t)
  ctx.settings.close = 'done'
  requests(t, ctx,
    ['GET', apiResponse(event(1, { unread: false }))],
    ['DELETE', apiResponse(null, 204)],
    ['GET', apiResponse(null, 404)]
  )
  assert.equal(await closeThread(ctx, job_id), 'confirmed')
  assert.equal(jobs(ctx)[0].close_mode, 'done')

  const missing = await finished(t)
  missing.ctx.settings.close = 'done'
  requests(t, missing.ctx, ['GET', apiResponse(null, 404)])
  assert.equal(await closeThread(missing.ctx, missing.job_id), 'uncertain')
})

test('close: observe mode, open questions and changed accounts prevent writes', async t => {
  const paused = await finished(t)
  paused.ctx.settings.mode = 'observe'
  paused.ctx.api.account = async () => assert.fail('unexpected account lookup')
  requests(t, paused.ctx)
  assert.equal(await closeThread(paused.ctx, paused.job_id), 'deferred')

  const blocked = await finished(t)
  ingest(blocked.ctx, [event(2)])
  blocked.ctx.db.exec("UPDATE jobs SET state='soru_bekliyor' WHERE state='bekliyor'")
  requests(t, blocked.ctx)
  assert.equal(await closeThread(blocked.ctx, blocked.job_id), 'deferred')

  const changed = await finished(t)
  let account = '11'
  changed.ctx.api.account = async () => account
  requests(t, changed.ctx, ['GET', () => {
    account = '22'
    return apiResponse(event())
  }])
  assert.equal(await closeThread(changed.ctx, changed.job_id), 'deferred')
})

test('close: newer finished work waits for an older open question and one write then closes the thread', async t => {
  const { ctx, job_id } = await finished(t)
  ingest(ctx, [event(2)])
  const [{ job_id: newer, lease_id }] = take(ctx, { target_id: 'agent' }).jobs
  finishLocal(ctx, { job_id: newer, lease_id, target_id: 'agent', result: 'no_op' })
  ctx.db.prepare("UPDATE jobs SET state='soru_bekliyor' WHERE job_id=?").run(job_id)
  ctx.canDeliver = () => true
  requests(t, ctx,
    ['GET', apiResponse(event(2))],
    ['PATCH', apiResponse(null, 205)],
    ['GET', apiResponse(event(2, { unread: false }))]
  )
  const { request } = ctx.api
  ctx.api.request = async () => assert.fail('wrote or read while a question was open')
  assert.equal(await closeThread(ctx, newer), 'deferred')
  await reconcileClosures(ctx)

  ctx.api.request = request
  ctx.db.prepare("UPDATE jobs SET state='tamam' WHERE job_id=?").run(job_id)
  assert.equal(await closeThread(ctx, job_id), 'confirmed')
  assert.deepEqual(jobs(ctx).map(row => row.close_state), ['confirmed', 'confirmed'])
})

test('close: refuses writes when the thread or repository does not match', async t => {
  for (const fields of [{ id: '22' }, { repository: { id: 32, full_name: 'org/example' } }]) {
    const { ctx, job_id } = await finished(t)
    requests(t, ctx, ['GET', apiResponse(event(1, fields))])
    assert.equal(await closeThread(ctx, job_id), 'uncertain')
    assert.equal(jobs(ctx).length, 1)
  }
})

test('close: loss of a read response leaves durable uncertainty and rechecks before any retry', async t => {
  const { ctx, job_id } = await finished(t)
  requests(t, ctx,
    ['GET', apiResponse(event())],
    ['PATCH', new Error('write response lost')],
    ['GET', new Error('network unavailable')]
  )
  assert.equal(await closeThread(ctx, job_id), 'uncertain')
  ctx.reopen()
  assert.equal(jobs(ctx)[0].close_state, 'uncertain')
  requests(t, ctx, ['GET', apiResponse(event(1, { unread: false }))])
  assert.equal(await closeThread(ctx, job_id), 'confirmed')
  assert.equal(jobs(ctx)[0].state, 'tamam')
  const events = ctx.db.prepare(`
    SELECT type, detail FROM events WHERE job_id=? AND type IN ('github_kapandi', 'hata') ORDER BY id
  `).all(job_id)
  assert.deepEqual(events.map(row => [row.type, JSON.parse(row.detail)]), [
    ['github_kapandi', { mode: 'read', state: 'uncertain' }],
    ['hata', { source: 'close', code: 'write_unconfirmed' }],
    ['github_kapandi', { mode: 'read', state: 'confirmed' }]
  ])
})

test('close: a rollback of the attempt event prevents the GitHub write', async t => {
  const { ctx, job_id } = await finished(t)
  ctx.db.exec(`
    CREATE TRIGGER reject_close_event BEFORE INSERT ON events WHEN NEW.type='github_kapanis_basladi'
    BEGIN SELECT RAISE(ABORT, 'event rejected'); END;
  `)
  requests(t, ctx, ['GET', apiResponse(event())])
  await assert.rejects(closeThread(ctx, job_id), /event rejected/)
  assert.equal(jobs(ctx)[0].close_state, 'deferred')
  assert.equal(jobs(ctx)[0].close_mode, null)
})

test('close: a lost done response does not authorize repeating DELETE on the same version', async t => {
  const { ctx, job_id } = await finished(t)
  ctx.settings.close = 'done'
  requests(t, ctx,
    ['GET', apiResponse(event())],
    ['DELETE', new Error('write response lost')],
    ['GET', apiResponse(null, 404)]
  )
  assert.equal(await closeThread(ctx, job_id), 'uncertain')
  ctx.reopen()
  requests(t, ctx, ['GET', apiResponse(event(1, { unread: false }))])
  assert.equal(await closeThread(ctx, job_id), 'uncertain')
})

test('close: a durable DELETE acknowledgment can be verified after restart without another write', async t => {
  const { ctx, job_id } = await finished(t)
  ctx.settings.close = 'done'
  requests(t, ctx,
    ['GET', apiResponse(event())], ['DELETE', apiResponse(null, 204)], ['GET', new Error('disconnected')]
  )
  assert.equal(await closeThread(ctx, job_id), 'uncertain')
  ctx.reopen()
  assert.equal(jobs(ctx)[0].close_ack, 1)
  requests(t, ctx, ['GET', apiResponse(null, 404)])
  assert.equal(await closeThread(ctx, job_id), 'confirmed')
})

test('close: the latest finished version determines the outcome for the thread', async t => {
  const { ctx, job_id } = await finished(t)
  ingest(ctx, [event(2)])
  const [newer] = take(ctx, { target_id: 'agent' }).jobs
  finishLocal(ctx, { job_id: newer.job_id, lease_id: newer.lease_id, target_id: 'agent', result: 'no_op' })
  requests(t, ctx, ['GET', apiResponse(event(2, { unread: false }))])
  assert.equal(await closeThread(ctx, job_id), 'confirmed')
  assert.deepEqual(jobs(ctx).map(row => [row.result, row.close_state]), [
    ['completed', 'confirmed'], ['no_op', 'confirmed']
  ])
})

test('close: concurrent calls share one attempt and unfinished work found during preflight blocks writing', async t => {
  const a = await finished(t)
  requests(t, a.ctx,
    ['GET', apiResponse(event())],
    ['PATCH', apiResponse(null, 205)],
    ['GET', apiResponse(event(1, { unread: false }))]
  )
  assert.deepEqual(await Promise.all([closeThread(a.ctx, a.job_id), closeThread(a.ctx, a.job_id)]),
    ['confirmed', 'confirmed'])

  const b = await finished(t)
  requests(t, b.ctx, ['GET', () => {
    ingest(b.ctx, [event(2)])
    return apiResponse(event())
  }])
  assert.equal(await closeThread(b.ctx, b.job_id), 'deferred')
})

test('close: a newer finished version gets its own attempt after an older write', async t => {
  const { ctx, job_id } = await finished(t)
  const checking = Promise.withResolvers()
  const unblock = Promise.withResolvers()
  requests(t, ctx,
    ['GET', apiResponse(event())], ['PATCH', apiResponse(null, 205)],
    ['GET', () => { checking.resolve(); return unblock.promise }],
    ['GET', apiResponse(event(2))], ['PATCH', apiResponse(null, 205)],
    ['GET', apiResponse(event(2, { unread: false }))]
  )
  const older = closeThread(ctx, job_id)
  await checking.promise
  ingest(ctx, [event(2)])
  const [job] = take(ctx, { target_id: 'agent' }).jobs
  finishLocal(ctx, { ...job, target_id: 'agent', result: 'completed' })
  const newer = closeThread(ctx, job.job_id)
  unblock.resolve(apiResponse(event(2)))
  assert.deepEqual(await Promise.all([older, newer]), ['deferred', 'confirmed'])
})

test('close: our own comment found while closing is an echo, not new work', async t => {
  const { ctx, job_id } = await finished(t)
  const calls = []
  const replies = [
    apiResponse(withComment(event(2), 5)), apiResponse([commented(11)]), apiResponse([]), apiResponse(null, 205),
    apiResponse(withComment(event(2, { unread: false }), 5))
  ]
  ctx.api.request = async (method, path) => { calls.push([method, path]); return replies.shift() }
  assert.equal(await closeThread(ctx, job_id), 'confirmed')
  assert.deepEqual(calls, [
    ['GET', endpoint], ['GET', timeline],
    ['GET', '/repos/org/example/pulls/7/comments?sort=updated&direction=desc&per_page=100'], ['PATCH', endpoint], ['GET', endpoint]
  ])
  assert.deepEqual(jobs(ctx).map(row => [row.state, row.close_state]), [['tamam', 'confirmed']])
  const types = ctx.db.prepare("SELECT type FROM events WHERE type IN ('kendi_yorumu','bildirim_geldi')").all()
  assert.deepEqual(types.map(row => row.type).sort(), ['bildirim_geldi', 'kendi_yorumu'])
})

test('close: a comment by someone else found while closing still becomes new work', async t => {
  const { ctx, job_id } = await finished(t)
  const replies = [apiResponse(withComment(event(2), 6)), apiResponse([commented(99)])]
  ctx.api.request = async () => replies.shift()
  assert.equal(await closeThread(ctx, job_id), 'deferred')
  assert.deepEqual(jobs(ctx).map(row => row.state), ['tamam', 'bekliyor'])
})

test('close: stopping during the echo lookup leaves the closure unresolved instead of failing', async t => {
  const { ctx, job_id } = await finished(t)
  const stop = new AbortController()
  ctx.signal = stop.signal
  const replies = [apiResponse(withComment(event(2), 5)), () => { stop.abort(); throw new Error('aborted') }]
  ctx.api.request = async () => { const reply = replies.shift(); return typeof reply === 'function' ? reply() : reply }
  assert.equal(await closeThread(ctx, job_id), 'uncertain')
  assert.deepEqual(jobs(ctx).map(row => row.state), ['tamam'])
})
