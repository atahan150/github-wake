import assert from 'node:assert/strict'
import { test } from 'node:test'
import { recordEvent } from '../plugin/src/events.mjs'
import { feedbackDraft } from '../plugin/src/feedback.mjs'
import { bindAccount, transaction } from '../plugin/src/store.mjs'
import { ingest } from '../plugin/src/queue.mjs'
import { fixture, thread } from './support.mjs'

const input = (overrides = {}) => ({ target_id: 'agent', kind: 'bug', summary: 'Wake message arrives twice',
  details: 'The same wake-up arrived two times.', ...overrides })

function prepared(t) {
  const ctx = fixture(t)
  ctx.manifest = { version: '9.8.7' }
  ctx.platform = { run: async (name, args) => {
    assert.deepEqual([name, args], ['orca', ['--version']])
    return { exit: 0, stdout: '1.4.314\n', stderr: '' }
  } }
  return ctx
}

test('draft_title_is_shell_safe', async t => {
  const ctx = prepared(t)
  const { title } = await feedbackDraft(ctx, input({ summary: 'a"b `c` $(d) \\ \'e\'\nnew ! line' }), 'codex')
  assert.match(title, /^\[bug\] [\p{L}\p{N} .,:;()/_<>-]+$/u)
  assert.equal((await feedbackDraft(ctx, input({ kind: 'improvement' }), 'codex')).title,
    '[improvement] Wake message arrives twice')
  assert.equal((await feedbackDraft(ctx, input({ summary: 'Şu "iş" çöktü' }), 'codex')).title, '[bug] Şu iş çöktü')
  await assert.rejects(feedbackDraft(ctx, input({ summary: '"$!"' }), 'codex'), /invalid_input/)
})

test('draft_body: carries the environment and merged recent error codes; the agent text stays as written', async t => {
  const ctx = prepared(t)
  bindAccount(ctx.db, '11', ctx.now())
  ingest(ctx, [thread('2026-01-01T10:01:00Z', { repository: { id: 31, full_name: 'Acme-Co/billing-core' } })])
  const error = (at, detail) => transaction(ctx.db, () => recordEvent(ctx, 'hata', { at, detail }))
  error(ctx.now() - 86_400_001, { source: 'gh', code: 'too_old' })
  error(ctx.now() - 3, { source: 'orca', code: 'shared_code' })
  error(ctx.now() - 2, { code: 'sender_failed' })
  error(ctx.now() - 1, { source: 'gh', code: 'timeout' })
  const draft = await feedbackDraft(ctx, input({ codes: ['tool_failed', 'shared_code'],
    details: 'In one repository the "Orca" panel froze.\n\n- twice' }), 'codex')
  assert.equal(draft.repo, 'atahan150/github-wake')
  assert.equal(draft.mode, 'ask')
  assert.ok(draft.body.startsWith('### Details\n\nIn one repository the "Orca" panel froze.\n\n- twice\n'))
  assert.deepEqual(Object.keys(draft), ['repo', 'mode', 'title', 'body', 'steps'])
  assert.doesNotMatch(draft.body, /acme|billing/i)
  for (const line of ['GitHub Wake: 9.8.7', 'OS: ' + process.platform, 'Orca: 1.4.314', 'Delivery mode: observe',
    'Language: en', 'Agent: codex']) assert.ok(draft.body.includes('- ' + line), line)
  assert.deepEqual(draft.body.split('\n').filter(line => /^- [a-z_]+ \([a-z]+\)$/.test(line)),
    ['- tool_failed (agent)', '- shared_code (orca)', '- timeout (gh)', '- sender_failed (unknown)'])
  for (let n = 0; n < 12; n++) error(ctx.now(), { source: 'gh', code: 'many_' + String.fromCharCode(97 + n) })
  const many = await feedbackDraft(ctx, input({ codes: ['tool_failed'] }), 'codex')
  assert.equal(many.body.match(/^- [a-z_]+ \([a-z]+\)$/gm).length, 10)
})

test('draft_orca_version_unknown', async t => {
  const ctx = prepared(t)
  for (const platform of [undefined, { run: async () => { throw new Error('orca_missing') } },
    { run: async () => ({ exit: 0, stdout: 'failed at start' }) }]) {
    ctx.platform = platform
    assert.match((await feedbackDraft(ctx, input(), 'codex')).body, /^- Orca: unknown$/m)
  }
})

test('draft_event_has_only_kind', async t => {
  const ctx = prepared(t)
  assert.match((await feedbackDraft(ctx, input(), 'codex')).body, /hours\)\n\nNone\n$/)
  const rows = ctx.db.prepare('SELECT type, repo, job_id, detail FROM events').all()
  assert.deepEqual(rows.map(row => ({ ...row })), [
    { type: 'oneri_hazirlandi', repo: null, job_id: null, detail: '{"kind":"bug"}' }
  ])
})

test('draft_steps: asking covers new issues and comments and comes before sending', async t => {
  const ctx = prepared(t)
  for (const [locale, approval] of [['en', /new issue.*comment.*approv/i], ['tr', /yeni kayıt.*yorum.*onay/i]]) {
    ctx.settings.locale = locale
    ctx.settings.feedback = 'ask'
    const asked = (await feedbackDraft(ctx, input(), 'codex')).steps
    const at = asked.findIndex(step => approval.test(step))
    assert.ok(at > 0 && at < asked.findIndex(step => step.includes('gh issue create')))
    ctx.settings.feedback = 'open'
    const draft = await feedbackDraft(ctx, input(), 'codex')
    assert.ok(asked.some(step => /earlier approval does not cover|önceki onay yeni metni kapsamaz/.test(step)))
    assert.equal(draft.mode, 'open')
    assert.equal(draft.steps.length, asked.length - 1)
    assert.ok(!draft.steps.some(step => approval.test(step)))
  }
})

test('draft_off: stops before running Orca or recording an event', async t => {
  const ctx = prepared(t)
  ctx.settings.feedback = 'off'
  ctx.platform.run = () => assert.fail('unexpected command')
  await assert.rejects(feedbackDraft(ctx, input(), 'codex'), /feedback_off/)
  assert.equal(ctx.db.prepare('SELECT count(*) AS n FROM events').get().n, 0)
})
