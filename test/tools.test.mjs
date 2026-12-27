import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ingest } from '../plugin/src/queue.mjs'
import { bindAccount } from '../plugin/src/store.mjs'
import { tools } from '../plugin/src/tools.mjs'
import { apiResponse } from './fixtures/github.mjs'
import { fixture, samplePlaybook, thread } from './support.mjs'

const version = '2026-01-01T10:02:00Z'

async function setup(t) {
  const ctx = fixture(t)
  ctx.settings.mode = 'active'
  bindAccount(ctx.db, '11', ctx.now())
  const agents = ['a', 'b'].map(terminal => ({
    terminalId: 'term_' + terminal, agent: 'codex', sessionId: terminal, state: 'done'
  }))
  const notices = []
  ctx.host.call = async (method, params) => {
    if (method === 'workspace.list') return { workspaces: [{ id: 'w', hostId: 'local' }], truncated: false }
    if (method === 'terminal.list') return { terminals: agents.map(agent => ({ id: agent.terminalId })), truncated: false }
    if (method === 'agents.list') return { agents }
    if (method === 'notifications.show') {
      notices.push([params, ctx.db.isTransaction])
      return { delivered: true }
    }
    assert.fail('unexpected host call')
  }
  ctx.api.account = async () => '11'
  ctx.api.repo = async full_name => {
    assert.equal(ctx.db.isTransaction, false)
    return { id: '31', full_name }
  }
  const { call, list } = tools(ctx)
  const first = await call('whoami', { terminal_handle: 'term_a' })
  const second = await call('whoami', { terminal_handle: 'term_b' })
  assert.deepEqual(first, { target_id: first.target_id, mode: 'active', provider: 'codex' })
  const a = { target_id: first.target_id }
  const b = { target_id: second.target_id }
  await call('subscribe', { ...a, request_id: 'subscribe', repo: 'org/example', playbook: samplePlaybook })
  return { ctx, call, list, a, b, notices, agents }
}

function add(ctx, id = '21') {
  return ingest(ctx, [thread(version, { id, subject: {
    type: 'Release', title: 'Example', url: 'https://api.github.com/repos/org/example/releases/7'
  } })])[0]
}

test('tools: advertises the 15 tools with matching strict input schemas and work instructions', async () => {
  const { list, call } = tools({ settings: { locale: 'tr' } })
  const specs = list()
  assert.deepEqual(specs.map(row => row.name), [
    'whoami', 'subscribe', 'playbook_get', 'playbook_set', 'subscriptions', 'unsubscribe', 'take', 'detail',
    'renew', 'ask', 'resume', 'finish', 'release', 'status', 'feedback_draft'
  ])
  assert.match(specs[0].description, /sahibinin bu oturuma veya görev tanımına verdiği talimat/i)
  assert.deepEqual(specs.find(row => row.name === 'status').inputSchema.required, ['target_id', 'job_id'])
  assert.ok(specs.every(row => row.inputSchema.additionalProperties === false))
  await assert.rejects(call('whoami', {}), /invalid_input/)
  await assert.rejects(call('take', { target_id: 'example' }), /invalid_input/)
  await assert.rejects(call('finish', { target_id: 'example', request_id: 'x', job_id: 'j', result: 'completed' }),
    /invalid_input/)
  await assert.rejects(call('status', { target_id: 'example', job_id: 'j', lease_id: 'unexpected' }), /invalid_input/)
})

test('whoami_handle_only: rejects a pairing code', async t => {
  const { call, list, a } = await setup(t)
  await assert.rejects(call('whoami', { pairing_code: 'obsolete-code' }), /invalid_input/)
  await assert.rejects(call('whoami', { terminal_handle: 'term_a', pairing_code: 'obsolete-code' }), /invalid_input/)
  const { inputSchema } = list().find(row => row.name === 'whoami')
  assert.deepEqual(inputSchema.required, ['terminal_handle'])
  assert.deepEqual(Object.keys(inputSchema.properties), ['terminal_handle'])
  assert.equal((await call('whoami', { terminal_handle: 'term_a' })).target_id, a.target_id)
})

test('request_replay: take and finish replay across restart, and GitHub writes run once after commit', async t => {
  const { ctx, call, a } = await setup(t)
  const row = add(ctx)
  const input = { ...a, request_id: 'take' }
  const first = await call('take', input)
  ctx.reopen()
  const again = tools(ctx).call
  assert.deepEqual(await again('take', { request_id: 'take', ...a }), first)
  await assert.rejects(again('take', { ...input, limit: 1 }), /request_conflict/)
  const [{ job_id, lease_id }] = first.jobs
  assert.equal(job_id, row.job_id)
  assert.ok(!Object.hasOwn(first.jobs[0], 'account_id'))
  const requested = []
  let persisted
  ctx.api.request = async method => {
    requested.push(method)
    const job = ctx.db.prepare('SELECT state FROM jobs WHERE job_id=?').get(job_id)
    persisted = job.state === 'tamam' && !ctx.db.isTransaction
    if (method === 'PATCH') return apiResponse(null, 205)
    return apiResponse(thread(version, { unread: !requested.includes('PATCH') }))
  }
  const finish = { ...a, job_id, lease_id, request_id: 'finish', result: 'completed' }
  const [one, two] = await Promise.all([again('finish', finish), again('finish', finish)])
  assert.equal(persisted, true)
  assert.deepEqual(two, one)
  const outcome = { job_id, result: 'completed', github_close: 'confirmed' }
  ctx.db.prepare('UPDATE tool_requests SET response=? WHERE target_id=? AND request_id=?')
    .run(JSON.stringify({ ...outcome, trash_gmail: true }), a.target_id, finish.request_id)
  ctx.reopen()
  assert.deepEqual(await tools(ctx).call('finish', finish), outcome)
  assert.deepEqual(one, outcome)
  assert.deepEqual(await call('status', { ...a, job_id }),
    { ...outcome, state: 'tamam', expires_at: null, question: null })
  assert.deepEqual(requested, ['GET', 'PATCH', 'GET'])
})

test('tools: rejects another target, an old lease, a replaced session and observe mutations', async t => {
  const { ctx, call, a, b, agents } = await setup(t)
  add(ctx)
  const [{ job_id, lease_id }] = (await call('take', { ...a, request_id: 'take' })).jobs
  await assert.rejects(call('status', { ...b, job_id }), /job_owner/)
  await assert.rejects(call('detail', { ...b, job_id, lease_id }), /invalid_lease/)
  assert.deepEqual(await call('release', { ...a, job_id, lease_id, request_id: 'release', reason: 'Paused' }),
    { state: 'bekliyor' })
  await call('take', { ...a, request_id: 'take2' })
  await assert.rejects(call('renew', { ...a, job_id, lease_id, request_id: 'renew' }), /invalid_lease/)
  ctx.canDeliver = () => false
  await assert.rejects(call('take', { ...a, request_id: 'take3' }), /delivery_paused/)
  ctx.db.prepare('UPDATE scan SET frozen=1').run()
  await assert.rejects(call('take', { ...a, request_id: 'take3' }), /account_frozen/)
  ctx.db.prepare('UPDATE scan SET frozen=0').run()
  ctx.settings.mode = 'observe'
  await assert.rejects(call('take', { ...a, request_id: 'take3' }), /inactive_mode/)
  assert.equal((await call('subscriptions', { ...a, cursor: null })).items.length, 1)
  agents[0].sessionId = 'replacement'
  await assert.rejects(call('subscriptions', a), /offline/)
})

test('tools: request capture rolls back a claim and cursors cannot cross target or generation', async t => {
  const { ctx, call, a, b } = await setup(t)
  const first = add(ctx)
  add(ctx, '22')
  ctx.db.exec(`
    CREATE TRIGGER fail_request BEFORE INSERT ON tool_requests BEGIN SELECT raise(ABORT, 'capture failed'); END;
  `)
  await assert.rejects(call('take', { ...a, request_id: 'claim', limit: 1 }), /capture failed/)
  assert.equal(ctx.db.prepare('SELECT state FROM jobs WHERE job_id=?').get(first.job_id).state, 'bekliyor')
  ctx.db.exec('DROP TRIGGER fail_request')
  const page = await call('take', { ...a, request_id: 'claim', limit: 1 })
  assert.ok(page.next_cursor)
  await assert.rejects(call('take', { ...b, request_id: 'page', cursor: page.next_cursor }), /invalid_cursor/)
  await call('subscribe', { ...a, request_id: 'changed', repo: 'org/example', reasons: ['mention'] })
  await assert.rejects(call('take', { ...a, request_id: 'page', cursor: page.next_cursor }), /invalid_cursor/)
})

test('tools: ask and resume expose the question and new lease, with one notification after commit', async t => {
  const { ctx, call, a, notices } = await setup(t)
  add(ctx)
  const [{ job_id, lease_id }] = (await call('take', { ...a, request_id: 'take' })).jobs
  const question = { ...a, job_id, lease_id, request_id: 'ask', question: 'Which option?' }
  const answer = await call('ask', question)
  assert.equal(answer.notified, true)
  ctx.reopen()
  assert.deepEqual(await call('ask', question), answer)
  assert.deepEqual(notices, [[{ title: 'A GitHub task needs an answer' }, false]])
  assert.equal((await call('status', { ...a, job_id })).question.question_id, answer.question_id)
  const resumed = await call('resume', { ...a, question_id: answer.question_id, request_id: 'resume', answer_ref: 'Reply' })
  assert.notEqual(resumed.lease_id, lease_id)
  const view = await call('detail', { ...a, job_id, lease_id: resumed.lease_id })
  assert.equal(view.supported, false)
  assert.equal(view.summary.subject_type, 'Release')
})

test('tools: a session replaced during repository lookup cannot change ownership', async t => {
  const { ctx, call, a, b, agents } = await setup(t)
  ctx.api.repo = async full_name => {
    agents[1].sessionId = 'replaced'
    return { id: '31', full_name }
  }
  await assert.rejects(call('subscribe', { ...b, repo: 'org/example', request_id: 'attempt' }), /offline/)
  assert.equal((await call('subscriptions', a)).items[0].target_id, a.target_id)
  assert.equal(ctx.db.prepare('SELECT count(*) AS n FROM tool_requests WHERE target_id=?').get(b.target_id).n, 0)
})

test('status: an active lease stays visible to its holder during repository takeover', async t => {
  const { ctx, call, a, b } = await setup(t)
  add(ctx)
  const [{ job_id, expires_at }] = (await call('take', { ...a, request_id: 'take' })).jobs
  await call('subscribe', { ...b, repo: 'org/example', request_id: 'takeover' })
  assert.equal((await call('status', { ...a, job_id })).expires_at, expires_at)
  await assert.rejects(call('status', { ...b, job_id }), /job_owner/)
})

test('local_book: verified sessions can read, and only the current subscriber can write', async t => {
  const { ctx, call, a, b, agents } = await setup(t)
  ctx.api.repo = () => assert.fail('unexpected network lookup')
  ctx.canDeliver = () => false
  add(ctx)
  const name = { repo: 'oRG/EXAmple' }
  const get = target => call('playbook_get', { ...target, ...name })
  const set = target => call('playbook_set', { ...target, ...name,
    request_id: 'update', base_version: 1, text: 'Updated playbook from the owner.' })
  assert.deepEqual(await get(b), { playbook: { text: samplePlaybook, version: 1,
    changed_by: { target_id: a.target_id, provider: 'codex' }, changed_at: ctx.now() } })
  await assert.rejects(set(b), /stale_subscription/)
  ctx.settings.mode = 'observe'
  await assert.rejects(get(a), /inactive_mode/)
  await assert.rejects(set(a), /inactive_mode/)
  ctx.settings.mode = 'active'
  assert.deepEqual(await set(a), { version: 2 })
  agents[1].sessionId = 'new-session'
  await assert.rejects(get(b), /offline/)
  await assert.rejects(set(b), /offline/)

  ingest(ctx, [thread(version, { id: '25', repository: { id: 32, full_name: 'org/just-jobs' } })])
  assert.deepEqual(await call('playbook_get', { ...a, repo: 'ORG/just-jobs' }), { playbook: null })
  await assert.rejects(call('playbook_get', { ...a, repo: 'org/missing' }), /repo_unavailable/)
  ingest(ctx, [thread(version, { id: '26', repository: { id: 33, full_name: 'org/example' } })])
  await assert.rejects(get(a), /ambiguous_repo/)
})

test('lease_lock: writes are atomic, blocked by any live lease, and replay before the new lease check', async t => {
  const { ctx, call, a, b } = await setup(t)
  const input = { ...a, repo: 'org/example', request_id: 'write', base_version: 1,
    text: 'Updated instructions for the owner.' }
  const [original, duplicate] = await Promise.all([call('playbook_set', input), call('playbook_set', input)])
  assert.deepEqual(original, { version: 2 })
  assert.deepEqual(duplicate, original)
  const [job] = ingest(ctx, [thread(version, { id: '25', repository: { id: 32, full_name: 'org/second' } })])
  const setLease = (target, expires) => ctx.db.prepare(`
    UPDATE jobs SET state='isleniyor', lease_target_id=?, expires_at=? WHERE job_id=?
  `).run(target, expires, job.job_id)
  setLease(a.target_id, ctx.now() + 1)
  assert.deepEqual(await call('playbook_set', input), original)
  await assert.rejects(call('playbook_set', { ...input, text: 'A different playbook draft.' }), /request_conflict/)
  const next = { ...input, request_id: 'next', base_version: 2 }
  await assert.rejects(call('playbook_set', next), /playbook_locked_during_job/)
  setLease(b.target_id, ctx.now() + 1)
  assert.deepEqual(await call('playbook_set', next), { version: 3 })
  setLease(a.target_id, ctx.now())
  const last = { ...next, request_id: 'last', base_version: 3 }
  const hostCall = ctx.host.call
  ctx.host.call = async (method, input) => {
    const answer = await hostCall(method, input)
    if (method === 'agents.list') ctx.db.prepare('UPDATE subscriptions SET target_id=?').run(b.target_id)
    return answer
  }
  await assert.rejects(call('playbook_set', last), /stale_subscription/)
  ctx.host.call = hostCall
  ctx.db.prepare('UPDATE subscriptions SET target_id=?').run(a.target_id)
  assert.deepEqual(await call('playbook_set', last), { version: 4 })
  assert.equal(ctx.db.prepare('SELECT count(*) AS n FROM playbook_versions').get().n, 4)
})

test('page_books: each page carries its unique repository playbooks and legacy guidance', async t => {
  const { ctx, call, a } = await setup(t)
  add(ctx, '21')
  add(ctx, '22')
  ingest(ctx, [thread(version, { id: '25', subject: { type: 'Release' },
    repository: { id: 32, full_name: 'org/legacy' } })])
  ctx.db.prepare("INSERT INTO subscriptions VALUES ('11', '32', 'org/legacy', ?, 1, '[]', '[]')").run(a.target_id)
  const first = await call('take', { ...a, request_id: 'one', limit: 2 })
  assert.deepEqual(first.jobs.map(job => job.repo_id), ['31', '31'])
  assert.deepEqual(first.playbooks, { 31: { playbook: { text: samplePlaybook, version: 1 } } })
  ctx.settings.locale = 'tr'
  const second = await call('take', { ...a, request_id: 'two', cursor: first.next_cursor })
  assert.deepEqual(second.playbooks, { 32: { playbook: null, hint: 'Depo talimatını sahibinden iste.' } })
  const [{ job_id, lease_id }] = second.jobs
  const detail = await call('detail', { ...a, job_id, lease_id })
  assert.equal(detail.playbook, null)
  assert.equal(detail.hint, second.playbooks[32].hint)
  assert.deepEqual((await call('take', { ...a, request_id: 'three' })).playbooks, {})
})

test('feedback_tool: drafts locally in any delivery state and respects the off setting', async t => {
  const { ctx, call, a } = await setup(t)
  const draft = { ...a, kind: 'bug', summary: 'Wake arrives twice', details: 'The same wake arrived two times.' }
  let runs = 0
  ctx.platform = { run: async () => { runs++; return { exit: 0, stdout: '1.4.314' } } }
  ctx.api.request = () => assert.fail('unexpected GitHub request')
  ctx.api.account = () => assert.fail('unexpected GitHub request')
  ctx.settings.mode = 'observe'
  ctx.canDeliver = () => false
  ctx.db.prepare('UPDATE scan SET frozen=1').run()
  const requests = () => ctx.db.prepare('SELECT count(*) AS n FROM tool_requests').get().n
  const before = requests()
  const reply = await call('feedback_draft', { ...draft, codes: ['tool_failed'] })
  assert.deepEqual(Object.keys(reply), ['repo', 'mode', 'title', 'body', 'steps'])
  assert.match(reply.body, /- Agent: codex/)
  assert.equal(requests(), before)
  for (const codes of [['../x'], ['Tool_failed'], Array(11).fill('tool_failed')]) {
    await assert.rejects(call('feedback_draft', { ...draft, codes }), /invalid_input/)
  }
  await assert.rejects(call('feedback_draft', { ...draft, summary: 'a'.repeat(121) }), /invalid_input/)
  await assert.rejects(call('feedback_draft', { ...draft, details: 'a'.repeat(4001) }), /invalid_input/)
  await assert.rejects(call('feedback_draft', { ...draft, kind: 'other' }), /invalid_input/)
  await assert.rejects(call('feedback_draft', { ...draft, target_id: 'unknown' }), /offline/)
  ctx.settings.feedback = 'off'
  await assert.rejects(call('feedback_draft', draft), /feedback_off/)
  await assert.rejects(call('feedback_draft', { ...draft, target_id: 'unknown' }), /offline/)
  assert.equal(runs, 1)
})

test('feedback_tool: works before a GitHub account is known', async t => {
  const { ctx, call, a } = await setup(t)
  ctx.db.exec('PRAGMA foreign_keys=OFF; DELETE FROM scan')
  ctx.platform = { run: async () => ({ exit: 0, stdout: '1.4.314' }) }
  assert.equal((await call('feedback_draft', { ...a, kind: 'improvement', summary: 'Idea', details: 'An idea.' })).mode, 'ask')
})
