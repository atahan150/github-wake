import assert from 'node:assert/strict'
import { test } from 'node:test'
import { finishLocal, renew, requireLease, take } from '../plugin/src/leases.mjs'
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
  const [older, newer] = ingest(ctx, [
    thread('2026-01-01T10:01:00Z'), thread('2026-01-01T10:02:00Z')
  ])
  const [lease] = take(ctx, { target_id: first }).jobs
  return {
    ctx, first, second, notices, agents, older, newer,
    input: { target_id: first, job_id: older.job_id, lease_id: lease.lease_id,
      question: 'Which choice should I use?', request_id: 'ask-example' }
  }
}

test('question_survives: a retried ask and a failed desktop notice leave exactly one open question', async t => {
  const { ctx, first, notices, older, input } = await setup(t)
  const id = ask(ctx, input)
  assert.equal(ask(ctx, input), id)
  assert.throws(() => ask(ctx, { ...input, question: 'Changed?' }), /request_conflict/)
  assert.throws(() => renew(ctx, input), /invalid_lease/)
  assert.deepEqual(eligible(ctx, first), [])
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
  assert.deepEqual(take(ctx, { target_id: second }).jobs, [])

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
