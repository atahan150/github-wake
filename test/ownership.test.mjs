import assert from 'node:assert/strict'
import { test } from 'node:test'
import { eligible, subscribe, subscriptions, unsubscribe } from '../plugin/src/ownership.mjs'
import { ingest } from '../plugin/src/queue.mjs'
import { bindAccount } from '../plugin/src/store.mjs'
import { fixture, initialBook, samplePlaybook, thread } from './support.mjs'

function installed(t) {
  const ctx = fixture(t)
  bindAccount(ctx.db, '11', ctx.now())
  ctx.api.repo = async full_name => ({ id: '31', full_name })
  return ctx
}

function queued(ctx, id, reason = 'mention', type = 'PullRequest', repoId = 31) {
  return ingest(ctx, [thread('2026-01-01T10:02:00Z', {
    id, reason, subject: { type }, repository: { id: repoId, full_name: 'org/example' }
  })])[0]
}

test('takeover: rules are OR within a field, AND across fields, and do not drop unmatched jobs', async t => {
  const ctx = installed(t)
  const one = queued(ctx, '21')
  const two = queued(ctx, '22', 'review_requested', 'Issue')
  const three = queued(ctx, '23', 'comment', 'Issue')
  const first = await subscribe(ctx, 'first', 'org/example', initialBook(ctx, 'first'))
  assert.deepEqual(first, { generation: 1, waiting: 3, held: 0, playbook: { text: samplePlaybook, version: 1 } })
  ctx.db.prepare("UPDATE jobs SET state='teslim_edildi' WHERE job_id=?").run(one.job_id)
  const filter = { reasons: ['review_requested', 'mention'], subject_types: ['PullRequest', 'Issue'] }
  const second = await subscribe(ctx, 'second', 'org/example', filter)
  assert.equal(second.generation, first.generation + 1)
  assert.equal(second.waiting, 2)
  assert.deepEqual(eligible(ctx, 'first'), [])
  assert.deepEqual(eligible(ctx, 'second').map(job => [job.job_id, job.state]), [
    [one.job_id, 'bekliyor'], [two.job_id, 'bekliyor']
  ])
  assert.deepEqual(await subscribe(ctx, 'second', 'org/example', {
    reasons: ['mention', 'review_requested', 'mention'], subject_types: ['Issue', 'PullRequest']
  }), second)
  assert.throws(() => unsubscribe(ctx, 'first', 'org/example', first.generation), /stale_subscription/)
  assert.throws(() => unsubscribe(ctx, 'second', 'org/example', first.generation), /stale_subscription/)
  unsubscribe(ctx, 'second', 'Org/Example', second.generation)
  assert.deepEqual(eligible(ctx, 'second'), [])
  const third = await subscribe(ctx, 'first', 'org/example')
  assert.equal(third.generation, second.generation + 1)
  assert.deepEqual(eligible(ctx, 'first').map(job => job.job_id), [one.job_id, two.job_id, three.job_id])
})

test('ownership: a reused repository name keeps the original ID bound and held work intact', async t => {
  const ctx = installed(t)
  const original = queued(ctx, '21')
  const leased = queued(ctx, '22')
  const asked = queued(ctx, '23')
  const newerRepo = queued(ctx, '24', 'mention', 'Issue', 32)
  ctx.db.prepare("UPDATE jobs SET state='isleniyor' WHERE job_id=?").run(leased.job_id)
  ctx.db.prepare("UPDATE jobs SET state='soru_bekliyor' WHERE job_id=?").run(asked.job_id)
  await subscribe(ctx, 'old', 'org/example', initialBook(ctx, 'old'))
  ctx.api.repo = async full_name => ({ id: '32', full_name })
  await subscribe(ctx, 'new', 'org/example', initialBook(ctx, 'new'))
  ctx.reopen()
  assert.deepEqual(eligible(ctx, 'old').map(job => job.job_id), [original.job_id])
  assert.deepEqual(eligible(ctx, 'new').map(job => job.job_id), [newerRepo.job_id])

  ctx.api.repo = async full_name => ({ id: '31', full_name })
  assert.equal((await subscribe(ctx, 'replacement', 'org/example')).held, 2)
  assert.deepEqual(ctx.db.prepare('SELECT state FROM jobs WHERE thread_id IN (?, ?) ORDER BY thread_id')
    .all('22', '23').map(row => row.state), ['isleniyor', 'soru_bekliyor'])
})

test('subscriptions: pages by repository ID and supports a case-insensitive name filter', async t => {
  const ctx = installed(t)
  ctx.api.repo = async name => {
    assert.equal(ctx.db.isTransaction, false)
    return { id: name.split('-').at(-1), full_name: name }
  }
  for (let id = 100; id < 151; id++) await subscribe(ctx, 'agent', 'org/example-' + id, initialBook(ctx, 'agent'))
  await subscribe(ctx, 'other', 'org/example-200', initialBook(ctx, 'other'))

  const page = subscriptions(ctx, 'agent')
  assert.deepEqual(subscriptions(ctx, 'agent', null), page)
  assert.throws(() => subscriptions(ctx, 'agent', 100), /invalid_cursor/)
  assert.equal(page.items.length, 50)
  assert.equal(page.next_cursor, '149')
  assert.deepEqual(subscriptions(ctx, 'agent', page.next_cursor).items.map(row => row.repo_id), ['150'])
  assert.equal(subscriptions(ctx, 'agent', undefined, 'ORG/EXAMPLE-100').items[0].repo_id, '100')
  assert.equal(subscriptions(ctx, 'agent', undefined, 'org/example-200').items.length, 0)
})

test('subscribe: account freeze during repository resolution prevents ownership changes', async t => {
  const ctx = installed(t)
  ctx.api.repo = async full_name => {
    bindAccount(ctx.db, '22', ctx.now())
    return { id: '31', full_name }
  }
  await assert.rejects(subscribe(ctx, 'agent', 'org/example'), /account_frozen/)
  bindAccount(ctx.db, '11', ctx.now())
  assert.deepEqual(subscriptions(ctx, 'agent').items, [])
})

test('subscribe_book: only unchanged migrated subscriptions can omit the initial playbook', async t => {
  const ctx = installed(t)
  ctx.db.exec(`
    INSERT INTO targets VALUES ('agent', 'workspace', 'term_a', 'codex', 'session');
    INSERT INTO subscriptions VALUES ('11', '31', 'org/example', 'legacy', 4, '[]', '[]');
  `)
  assert.deepEqual(await subscribe(ctx, 'legacy', 'org/example'),
    { generation: 4, waiting: 0, held: 0, playbook: null })
  await assert.rejects(subscribe(ctx, 'agent', 'org/example'), /playbook_required/)
  await assert.rejects(subscribe(ctx, 'legacy', 'org/example', { reasons: ['mention'] }), /playbook_required/)
  for (const length of [19, 8001]) {
    await assert.rejects(subscribe(ctx, 'agent', 'org/example', { playbook: '🌿'.repeat(length) }), /invalid_input/)
  }
  const text = '\n' + '🌿'.repeat(18) + '\n'
  ctx.db.exec(`CREATE TRIGGER fail_subscription BEFORE UPDATE ON subscriptions
    BEGIN SELECT RAISE(ABORT, 'subscription failed'); END;`)
  await assert.rejects(subscribe(ctx, 'agent', 'org/example', { playbook: text }), /subscription failed/)
  assert.equal(ctx.db.prepare('SELECT count(*) AS n FROM playbook_versions').get().n, 0)
  assert.equal(ctx.db.prepare('SELECT generation FROM subscriptions').get().generation, 4)
  assert.equal(ctx.db.prepare("SELECT count(*) AS n FROM events WHERE type='talimat_degisti'").get().n, 0)
  ctx.db.exec('DROP TRIGGER fail_subscription')
  assert.deepEqual((await subscribe(ctx, 'agent', 'org/example', { playbook: text })).playbook, { text, version: 1 })
  ctx.api.repo = async full_name => ({ id: '32', full_name })
  await assert.rejects(subscribe(ctx, 'agent', 'org/second'), /playbook_required/)
  const large = '🌿'.repeat(7999) + '\n'
  assert.deepEqual((await subscribe(ctx, 'agent', 'org/second', { playbook: large })).playbook, { text: large, version: 1 })
})

test('subscribe_preserves: a stored book survives an attempted overwrite, transfer, unsubscribe and rename', async t => {
  const ctx = installed(t)
  ctx.db.exec("INSERT INTO targets VALUES ('first', 'workspace', 'term_a', 'codex', 'session')")
  const text = 'Safely triage the owner’s pending notifications.'
  const first = await subscribe(ctx, 'first', 'org/example', { playbook: text })
  assert.deepEqual(first.playbook, { text, version: 1 })
  const before = ctx.db.prepare('SELECT * FROM subscriptions').get()
  await assert.rejects(subscribe(ctx, 'next', 'org/example', { playbook: text }), /playbook_exists/)
  assert.deepEqual(ctx.db.prepare('SELECT * FROM subscriptions').get(), before)
  assert.deepEqual(await subscribe(ctx, 'first', 'org/example'), first)
  const moved = await subscribe(ctx, 'next', 'org/example')
  assert.deepEqual(moved.playbook, first.playbook)
  assert.equal(moved.generation, first.generation + 1)
  unsubscribe(ctx, 'next', 'org/example', moved.generation)
  const renamed = await subscribe(ctx, 'first', 'org/renamed')
  assert.deepEqual(renamed.playbook, first.playbook)
  assert.equal(ctx.db.prepare('SELECT repo FROM subscriptions').get().repo, 'org/renamed')
})
