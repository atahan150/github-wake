import assert from 'node:assert/strict'
import { test } from 'node:test'
import { eventStatus } from '../plugin/src/events.mjs'
import { finishLocal, take } from '../plugin/src/leases.mjs'
import { subscribe } from '../plugin/src/ownership.mjs'
import { ask, resume } from '../plugin/src/questions.mjs'
import { ingest } from '../plugin/src/queue.mjs'
import { bindAccount } from '../plugin/src/store.mjs'
import { identify } from '../plugin/src/targets.mjs'
import { wake } from '../plugin/src/wake.mjs'
import { fixture, initialBook, thread } from './support.mjs'

async function setup(t) {
  const ctx = fixture(t)
  ctx.settings.mode = 'active'
  bindAccount(ctx.db, '11', ctx.now())
  const agents = ['a', 'b'].map(id => ({
    terminalId: 'term_' + id, agent: 'codex', sessionId: id, state: 'done'
  }))
  ctx.host.call = async method => {
    if (method === 'workspace.list') return { workspaces: [{ id: 'w', hostId: 'local' }], truncated: false }
    if (method === 'terminal.list') return { terminals: agents.map(agent => ({ id: agent.terminalId })), truncated: false }
    if (method === 'agents.list') return { agents }
    assert.fail('unexpected host call')
  }
  const a = (await identify(ctx, { terminal_handle: 'term_a' })).target_id
  const b = (await identify(ctx, { terminal_handle: 'term_b' })).target_id
  ctx.api.repo = async full_name => ({ id: full_name.endsWith('other') ? '32' : '31', full_name })
  await subscribe(ctx, a, 'org/example', initialBook(ctx, a))
  await subscribe(ctx, a, 'org/other', initialBook(ctx, a))
  const sent = []
  const sender = { async send(target, beforeSend) {
    if (!beforeSend()) return 'refused'
    sent.push(target.target_id)
    return 'accepted'
  } }
  const runner = wake(ctx, sender, ctx.clock)
  return { ctx, agents, a, b, sent, sender, runner }
}

function add(ctx, id, repoId = 31) {
  const [job] = ingest(ctx, [thread('2026-01-01T10:01:00Z', {
    id: String(id), repository: { id: repoId, full_name: repoId === 31 ? 'org/example' : 'org/other' }
  })])
  return job
}

const state = (ctx, job) => ctx.db.prepare('SELECT state FROM jobs WHERE job_id=?').get(job.job_id).state
const wakeEvents = (ctx, job) => ctx.db.prepare(`
  SELECT type, detail FROM events WHERE job_id=? AND wake_id IS NOT NULL ORDER BY id
`).all(job.job_id).map(row => [row.type, JSON.parse(row.detail)])

test('wake: ten jobs across two repositories share one warning at five seconds', async t => {
  const { ctx, a, b, sent, runner } = await setup(t)
  const first = add(ctx, 21)
  await runner.evaluate(a)
  await ctx.clock.advanceAsync(2_000)
  for (let id = 22; id <= 30; id++) add(ctx, id, 32)
  await runner.evaluate(a)
  await runner.evaluate(b)
  await ctx.clock.advanceAsync(2_999)
  assert.deepEqual(sent, [])
  await ctx.clock.advanceAsync(1)
  assert.deepEqual(sent, [a])
  assert.equal(state(ctx, first), 'teslim_edildi')
  add(ctx, 31)
  await runner.evaluate(a)
  await ctx.clock.advanceAsync(5_000)
  assert.deepEqual(sent, [a])
  assert.equal(take(ctx, { target_id: a, limit: 20 }).jobs.length, 11)
  const events = ctx.db.prepare("SELECT * FROM events WHERE type='uyandirma_gonderildi'").all()
  assert.equal(events.length, 10)
  assert.equal(new Set(events.map(event => event.wake_id)).size, 1)
  assert.deepEqual(JSON.parse(events.find(event => event.job_id === first.job_id).detail),
    { github_seconds: 0, local_seconds: 5 })
  runner.cancel()
})

test('late_receipt: a claimed lease and a transferred subscription survive an old receipt', async t => {
  const { ctx, a, b, runner, sender } = await setup(t)
  const first = add(ctx, 21)
  const transferred = add(ctx, 22, 32)
  const started = Promise.withResolvers()
  const receipt = Promise.withResolvers()
  sender.send = (_, beforeSend) => { assert.equal(beforeSend(), true); started.resolve(); return receipt.promise }
  await runner.evaluate(a)
  const tick = ctx.clock.advanceAsync(5_000)
  assert.equal(await Promise.race([started.promise.then(() => true), tick.then(() => false)]), true)
  const [acquired] = take(ctx, { target_id: a, limit: 1 }).jobs
  assert.equal(acquired.job_id, first.job_id)
  await subscribe(ctx, b, 'org/other')
  receipt.resolve('held')
  await tick
  assert.equal(state(ctx, first), 'isleniyor')
  assert.equal(state(ctx, transferred), 'bekliyor')
  const audit = ctx.db.prepare(`
    SELECT job_id, detail FROM events WHERE type='uyandirma_kabul' ORDER BY id
  `).all()
  assert.deepEqual(audit.map(event => [event.job_id, JSON.parse(event.detail).receipt]),
    [[first.job_id, 'held'], [transferred.job_id, 'held']])
  assert.equal(take(ctx, { target_id: b }).jobs[0].job_id, transferred.job_id)
})

test('wake: transferring one repository leaves other jobs attached to the original warning', async t => {
  const { ctx, a, b, runner, sender } = await setup(t)
  const retained = add(ctx, 21)
  const transferred = add(ctx, 22, 32)
  const started = Promise.withResolvers()
  const receipt = Promise.withResolvers()
  sender.send = (_, beforeSend) => { assert.equal(beforeSend(), true); started.resolve(); return receipt.promise }
  await runner.evaluate(a)
  const tick = ctx.clock.advanceAsync(5_000)
  assert.equal(await Promise.race([started.promise.then(() => true), tick.then(() => false)]), true)
  await subscribe(ctx, b, 'org/other')
  receipt.resolve('accepted')
  await tick
  assert.equal(state(ctx, retained), 'teslim_edildi')
  assert.equal(state(ctx, transferred), 'bekliyor')
})

test('wake: a receipt arriving after cancellation leaves no event and never uses the closed store', async t => {
  const { ctx, a, runner, sender } = await setup(t)
  const job = add(ctx, 21)
  const started = Promise.withResolvers()
  const receipt = Promise.withResolvers()
  sender.send = (_, beforeSend) => { assert.equal(beforeSend(), true); started.resolve(); return receipt.promise }
  await runner.evaluate(a)
  const tick = ctx.clock.advanceAsync(5_000)
  assert.equal(await Promise.race([started.promise.then(() => true), tick.then(() => false)]), true)
  const prior = wakeEvents(ctx, job)
  assert.equal(prior[0][0], 'uyandirma_gonderildi')
  runner.cancel()
  ctx.db.close()
  receipt.resolve('accepted')
  await assert.doesNotReject(tick)
  ctx.reopen()
  assert.deepEqual(wakeEvents(ctx, job), prior)
  assert.equal(state(ctx, job), 'bekliyor')
})

test('wake: a transfer that prevents the send leaves no delivery events or latest error', async t => {
  const { ctx, a, b, runner, sender } = await setup(t)
  const job = add(ctx, 21)
  sender.send = async (_, beforeSend) => {
    await subscribe(ctx, b, 'org/example')
    return beforeSend() ? 'accepted' : 'refused'
  }
  await runner.evaluate(a)
  await ctx.clock.advanceAsync(5_000)
  assert.deepEqual(wakeEvents(ctx, job), [])
  assert.equal(eventStatus(ctx.db, job.job_id).last_error, null)
  assert.equal(ctx.db.prepare('SELECT count(*) AS n FROM wake_attempts').get().n, 0)
  assert.equal(take(ctx, { target_id: b }).jobs[0].job_id, job.job_id)
})

test('wake: rejection and a missing Orca command are errors after a send was attempted', async t => {
  for (const receipt of ['refused', 'orca_missing']) {
    const { ctx, a, runner, sender } = await setup(t)
    const job = add(ctx, 21)
    sender.send = async (_, beforeSend) => beforeSend() ? receipt : 'refused'
    await runner.evaluate(a)
    await ctx.clock.advanceAsync(5_000)
    assert.deepEqual(wakeEvents(ctx, job).slice(1), [
      ['uyandirma_basarisiz', { receipt }], ['hata', { source: 'send', code: receipt }]
    ])
    assert.equal(eventStatus(ctx.db, job.job_id).last_error.code, receipt)
    assert.equal(ctx.db.prepare('SELECT count(*) AS n FROM wake_attempts').get().n, 0)
    assert.equal(state(ctx, job), 'bekliyor')
  }
})

test('wake: busy or missing targets are silent, and busy events invalidate a done sample', async t => {
  const { ctx, a, agents, sent, runner } = await setup(t)
  add(ctx, 21)
  await runner.evaluate(a)
  await ctx.clock.advanceAsync(3_000)
  agents[0].state = 'working'
  await runner.evaluate(a)
  agents[0].state = 'done'
  await ctx.clock.advanceAsync(2_000)
  assert.deepEqual(sent, [])
  for (const status of ['working', 'blocked', 'waiting', 'offline']) {
    agents[0].state = status
    await runner.evaluate(a)
    await ctx.clock.advanceAsync(5_000)
  }
  assert.deepEqual(sent, [])
  runner.cancel()
})

test('wake: an open question delays neither other work nor a new comment on its own thread', async t => {
  for (const arrive of [ctx => add(ctx, 22, 32), ctx => ingest(ctx, [thread('2026-01-01T10:02:00Z')])[0]]) {
    const { ctx, a, agents, sent, runner } = await setup(t)
    const asked = add(ctx, 21)
    const [{ job_id, lease_id }] = take(ctx, { target_id: a }).jobs
    ask(ctx, { target_id: a, job_id, lease_id, request_id: 'ask', question: 'Proceed?' })
    await runner.evaluate(a)
    await ctx.clock.advanceAsync(5_000)
    assert.deepEqual(sent, [])

    const work = arrive(ctx)
    // An agent waiting in its own prompt is still never interrupted.
    agents[0].state = 'waiting'
    await runner.evaluate(a)
    await ctx.clock.advanceAsync(5_000)
    assert.deepEqual(sent, [])
    agents[0].state = 'done'
    await runner.evaluate(a)
    await ctx.clock.advanceAsync(5_000)
    assert.deepEqual(sent, [a])
    assert.deepEqual(take(ctx, { target_id: a }).jobs.map(row => row.job_id), [work.job_id])
    assert.equal(state(ctx, asked), 'soru_bekliyor')
    runner.cancel()
  }
})

test('wake: a warning whose work was held before it was claimed does not silence the subscriber', async t => {
  const { ctx, a, b, sent, runner } = await setup(t)
  add(ctx, 21)
  const [{ job_id, lease_id }] = take(ctx, { target_id: a }).jobs
  const question_id = ask(ctx, { target_id: a, job_id, lease_id, request_id: 'ask', question: 'Proceed?' })
  await subscribe(ctx, b, 'org/example')
  const [newer] = ingest(ctx, [thread('2026-01-01T10:02:00Z')])
  await runner.evaluate(b)
  await ctx.clock.advanceAsync(5_000)
  assert.deepEqual(sent, [b])

  const lease = await resume(ctx, { target_id: a, question_id, answer_ref: 'reply', request_id: 'resume' })
  assert.deepEqual(take(ctx, { target_id: b }).jobs, [])
  finishLocal(ctx, { ...lease, target_id: a, result: 'completed' })
  await runner.evaluate(b)
  await ctx.clock.advanceAsync(5_000)
  assert.deepEqual(sent, [b, b])
  assert.equal(take(ctx, { target_id: b }).jobs[0].job_id, newer.job_id)
  runner.cancel()
})

test('wake: an empty page for one repository keeps the warning for work in another', async t => {
  const { ctx, a, sent, runner } = await setup(t)
  const work = add(ctx, 21)
  await runner.evaluate(a)
  await ctx.clock.advanceAsync(5_000)
  assert.deepEqual(take(ctx, { target_id: a, repo: 'org/other' }).jobs, [])
  await runner.evaluate(a)
  await ctx.clock.advanceAsync(5_000)
  assert.deepEqual(sent, [a])
  assert.equal(state(ctx, work), 'teslim_edildi')
  runner.cancel()
})

test('wake: persists ten attempts across restart and leaves an uncertain warning for review', async t => {
  const { ctx, a, sent, sender, runner } = await setup(t)
  for (let id = 21; id < 31; id++) {
    add(ctx, id)
    await runner.evaluate(a)
    await ctx.clock.advanceAsync(5_000)
    const [job] = take(ctx, { target_id: a }).jobs
    finishLocal(ctx, { ...job, target_id: a, result: 'completed' })
  }
  assert.equal(sent.length, 10)
  runner.cancel()
  ctx.reopen()
  const restarted = wake(ctx, sender, ctx.clock)
  const last = add(ctx, 31)
  await restarted.evaluate(a)
  await ctx.clock.advanceAsync(5_000)
  assert.equal(sent.length, 10)
  assert.equal(state(ctx, last), 'bekliyor')

  await ctx.clock.advanceAsync(3_600_000)
  sender.send = async (_, beforeSend) => { assert.equal(beforeSend(), true); return 'uncertain' }
  await restarted.evaluate(a)
  await ctx.clock.advanceAsync(5_000)
  const group = ctx.db.prepare('SELECT state, review_at FROM wake_groups WHERE target_id=?').get(a)
  assert.deepEqual({ ...group }, { state: 'uncertain', review_at: ctx.now() + 600_000 })
  await ctx.clock.advanceAsync(600_000)
  await restarted.evaluate(a)
  await ctx.clock.advanceAsync(5_000)
  assert.equal(ctx.db.prepare('SELECT count(*) AS n FROM wake_groups').get().n, 1)
  assert.equal(state(ctx, last), 'bekliyor')
  const failure = ctx.db.prepare("SELECT detail FROM events WHERE type='hata' AND job_id=?").get(last.job_id)
  assert.deepEqual(JSON.parse(failure.detail), { source: 'send', code: 'uncertain' })
})

test('wake_limit: the hourly cap follows the setting and none removes it', async t => {
  for (const [limit, expected] of [['5', 5], ['none', 12]]) {
    const { ctx, a, sent, runner } = await setup(t)
    ctx.settings.wake_limit = limit
    for (let id = 21; id < 33; id++) {
      add(ctx, id)
      await runner.evaluate(a)
      await ctx.clock.advanceAsync(5_000)
      const [job] = take(ctx, { target_id: a }).jobs
      if (job) finishLocal(ctx, { ...job, target_id: a, result: 'completed' })
    }
    assert.equal(sent.length, expected, limit)
    runner.cancel()
  }
})

test('wake: a refused send during a busy transition can retry when the target returns to done', async t => {
  const { ctx, a, agents, sender, runner } = await setup(t)
  const job = add(ctx, 21)
  let attempts = 0
  sender.send = async (_, beforeSend) => {
    if (++attempts > 1) return beforeSend() ? 'accepted' : 'refused'
    agents[0].state = 'working'
    return 'refused'
  }
  await runner.evaluate(a)
  await ctx.clock.advanceAsync(5_000)
  assert.equal(attempts, 1)
  assert.equal(ctx.db.prepare('SELECT count(*) AS n FROM wake_attempts').get().n, 0)
  assert.equal(state(ctx, job), 'bekliyor')
  assert.deepEqual(wakeEvents(ctx, job), [])
  assert.equal(eventStatus(ctx.db, job.job_id).last_error, null)
  agents[0].state = 'done'
  await runner.evaluate(a)
  await ctx.clock.advanceAsync(5_000)
  assert.equal(attempts, 2)
  assert.equal(state(ctx, job), 'teslim_edildi')
})

test('wake_ambiguous_waits', async t => {
  const { ctx, agents, a, runner, sent } = await setup(t)
  const job = add(ctx, 21)
  agents[1].sessionId = 'a'
  const errors = () => ctx.db.prepare("SELECT detail FROM events WHERE type='hata' AND target_id=?").all(a)
  await runner.evaluate(a)
  await ctx.clock.advanceAsync(5000)
  await runner.evaluate(a)
  assert.deepEqual(sent, [])
  assert.equal(state(ctx, job), 'bekliyor')
  assert.deepEqual(errors().map(e => JSON.parse(e.detail)), [{ code: 'ambiguous_session' }])
  await ctx.clock.advanceAsync(600000)
  await runner.evaluate(a)
  await ctx.clock.advanceAsync(5000)
  assert.equal(errors().length, 2)
})
