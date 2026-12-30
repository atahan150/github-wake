import assert from 'node:assert/strict'
import { test } from 'node:test'
import { finishLocal, release, renew, requireLease, take } from '../plugin/src/leases.mjs'
import { text } from '../plugin/src/i18n.mjs'
import { eligible, subscribe } from '../plugin/src/ownership.mjs'
import { ask, notify, resume, transferQuestion } from '../plugin/src/questions.mjs'
import { ingest } from '../plugin/src/queue.mjs'
import { bindAccount } from '../plugin/src/store.mjs'
import { identify } from '../plugin/src/targets.mjs'
import { fixture, initialBook, thread } from './support.mjs'

async function setup(t) {
  const ctx = fixture(t)
  ctx.settings.mode = 'active'
  bindAccount(ctx.db, '11', ctx.now())
  const agents = ['one', 'two'].map(id => ({
    terminalId: 'term_' + id, agent: 'codex', sessionId: id, state: 'done'
  }))
  const notices = []
  ctx.host.call = async (method, params) => {
    if (method === 'workspace.list') return { workspaces: [{ hostId: 'local', id: 'w' }], truncated: false }
    if (method === 'terminal.list') return { terminals: agents.map(row => ({ id: row.terminalId })), truncated: false }
    if (method === 'agents.list') return { agents }
    if (method === 'notifications.show') {
      notices.push(params)
      throw new Error('notification unavailable')
    }
    assert.fail('unexpected host call')
  }
  const first = (await identify(ctx, { terminal_handle: 'term_one' })).target_id
  const second = (await identify(ctx, { terminal_handle: 'term_two' })).target_id
  ctx.api.repo = async full_name => ({ id: '31', full_name })
  await subscribe(ctx, first, 'org/example', initialBook(ctx, first))
  const [older] = ingest(ctx, [thread('2026-01-01T10:01:00Z')])
  const [lease] = take(ctx, { target_id: first }).jobs
  const [newer] = ingest(ctx, [thread('2026-01-01T10:02:00Z')])
  return {
    ctx, first, second, notices, agents, older, newer,
    input: { target_id: first, job_id: older.job_id, lease_id: lease.lease_id,
      question: 'Which choice should I use?', request_id: 'ask-example' }
  }
}

test('question_survives: a retried ask and a failed desktop notice leave exactly one open question', async t => {
  const { ctx, first, notices, older, newer, input } = await setup(t)
  const id = ask(ctx, input)
  assert.equal(ask(ctx, input), id)
  assert.throws(() => ask(ctx, { ...input, question: 'Changed?' }), /request_conflict/)
  assert.throws(() => renew(ctx, input), /invalid_lease/)
  assert.deepEqual(eligible(ctx, first).map(row => row.job_id), [newer.job_id])
  assert.deepEqual(await Promise.all([notify(ctx, id), notify(ctx, id)]), [false, false])
  ctx.reopen()
  assert.equal(ask(ctx, input), id)
  assert.equal(await notify(ctx, id), false)
  assert.deepEqual(notices, [{ title: 'A GitHub task needs an answer' }])
  const job = ctx.db.prepare('SELECT state, lease_id FROM jobs WHERE job_id=?').get(older.job_id)
  assert.deepEqual({ ...job }, { state: 'soru_bekliyor', lease_id: null })
  assert.equal(ctx.db.prepare('SELECT count(*) AS n FROM questions WHERE resumed_by IS NULL').get().n, 1)
})

test('resume: only the live holder can resume a question and a replay returns the same lease', async t => {
  const { ctx, first, second, agents, input, newer } = await setup(t)
  ctx.db.prepare('UPDATE jobs SET detail_opened=1 WHERE job_id=?').run(input.job_id)
  const id = ask(ctx, input)
  await subscribe(ctx, second, 'org/example')
  const resumeInput = { question_id: id, answer_ref: 'owner reply', request_id: 'resume-example', target_id: second }
  await assert.rejects(resume(ctx, resumeInput), /question_owner/)
  const [other] = take(ctx, { target_id: second }).jobs
  assert.equal(other.job_id, newer.job_id)
  release(ctx, { ...other, target_id: second, reason: 'Handing back' })

  agents[1].sessionId = 'replacement'
  await assert.rejects(transferQuestion(ctx, id, second), { code: 'offline' })
  agents[1].sessionId = 'two'
  // A question can be transferred independently of its repository subscription.
  await subscribe(ctx, first, 'org/example')
  assert.equal(await transferQuestion(ctx, id, second), second)
  await assert.rejects(resume(ctx, { ...resumeInput, target_id: first }), /question_owner/)
  const lease = await resume(ctx, resumeInput)
  assert.notEqual(lease.lease_id, input.lease_id)
  assert.equal(lease.expires_at, ctx.now() + 600_000)
  assert.equal(requireLease(ctx, { ...lease, target_id: second }, { current: true }).detail_opened, 1)
  assert.deepEqual(await resume(ctx, resumeInput), lease)
  await assert.rejects(resume(ctx, { ...resumeInput, answer_ref: 'different' }), /request_conflict/)
  assert.deepEqual(eligible(ctx, first), [])
  finishLocal(ctx, { ...lease, target_id: second, result: 'completed' })
  assert.deepEqual(eligible(ctx, first).map(row => row.job_id), [newer.job_id])
  assert.equal(ctx.db.prepare('SELECT answer_ref FROM questions WHERE question_id=?').get(id).answer_ref, 'owner reply')
})

const rows = ctx => ['jobs', 'questions'].map(table =>
  ctx.db.prepare('SELECT * FROM ' + table + ' ORDER BY 1').all().map(row => ({ ...row })))
const refused = (ctx, code) => error => {
  assert.equal(error.message, code)
  assert.equal(error.hint, text(ctx.settings.locale, code + '_hint'))
  assert.ok(error.hint.includes('request_id'))
  return true
}

test('resume: unread newer work comes first, one lease per thread, and a refusal changes nothing', async t => {
  const { ctx, first, input, older, newer } = await setup(t)
  const target = { target_id: first }
  const answer = { ...target, question_id: ask(ctx, input), answer_ref: 'owner reply', request_id: 'resume-older' }
  const before = rows(ctx)
  await assert.rejects(resume(ctx, answer), refused(ctx, 'newer_activity'))
  assert.deepEqual(rows(ctx), before)

  const [second] = take(ctx, target).jobs
  assert.equal(second.job_id, newer.job_id)
  await assert.rejects(resume(ctx, answer), refused(ctx, 'thread_busy'))
  const later = { ...target, answer_ref: 'second reply', request_id: 'resume-newer',
    question_id: ask(ctx, { ...second, ...target, question: 'And this one?', request_id: 'ask-newer' }) }
  assert.equal(ctx.db.prepare('SELECT count(*) AS n FROM questions WHERE resumed_by IS NULL').get().n, 2)

  const lease = await resume(ctx, answer)
  assert.equal(lease.job_id, older.job_id)
  await assert.rejects(resume(ctx, later), refused(ctx, 'thread_busy'))
  const [latest] = ingest(ctx, [thread('2026-01-01T10:03:00Z')])
  assert.deepEqual(await resume(ctx, answer), lease)
  finishLocal(ctx, { ...lease, ...target, result: 'completed' })
  await assert.rejects(resume(ctx, later), refused(ctx, 'newer_activity'))
  const [last] = take(ctx, target).jobs
  assert.equal(last.job_id, latest.job_id)
  finishLocal(ctx, { ...last, ...target, result: 'no_op' })
  assert.equal((await resume(ctx, later)).job_id, newer.job_id)
})

test('resume: an expired lease in the thread is recovered instead of blocking the answer', async t => {
  for (const opened of [1, 0]) {
    const { ctx, first, input, newer } = await setup(t)
    const answer = { target_id: first, question_id: ask(ctx, input), answer_ref: 'reply', request_id: 'resume' }
    take(ctx, { target_id: first })
    ctx.db.prepare('UPDATE jobs SET detail_opened=? WHERE job_id=?').run(opened, newer.job_id)
    ctx.clock.advance(600_000)
    const state = () => ctx.db.prepare('SELECT state FROM jobs WHERE job_id=?').get(newer.job_id).state
    if (opened) {
      assert.equal((await resume(ctx, answer)).job_id, input.job_id)
      assert.equal(state(), 'inceleme')
    } else {
      await assert.rejects(resume(ctx, answer), refused(ctx, 'newer_activity'))
      assert.equal(state(), 'isleniyor')
      assert.equal(take(ctx, { target_id: first }).jobs[0].job_id, newer.job_id)
    }
  }
})

test('resume: newer work the holder cannot take never blocks the answer', async t => {
  const blocked = {
    filtered: ({ ctx, first }) => subscribe(ctx, first, 'org/example', { reasons: ['assign'] }),
    'other subscriber': ({ ctx, second }) => subscribe(ctx, second, 'org/example'),
    'behind a review': ({ ctx, newer }) => {
      ctx.db.prepare("UPDATE jobs SET state='inceleme' WHERE job_id=?").run(newer.job_id)
      ingest(ctx, [thread('2026-01-01T10:03:00Z')])
    }
  }
  for (const [name, arrange] of Object.entries(blocked)) {
    const state = await setup(t)
    const { ctx, first, input } = state
    const question_id = ask(ctx, input)
    await arrange(state)
    const { job_id } = await resume(ctx, { target_id: first, question_id, answer_ref: 'reply', request_id: 'resume' })
    assert.equal(job_id, input.job_id, name)
  }
})
