import assert from 'node:assert/strict'
import { test } from 'node:test'
import { closeThread, reconcileClosures } from '../plugin/src/close.mjs'
import { eligible, subscribe } from '../plugin/src/ownership.mjs'
import { ingest } from '../plugin/src/queue.mjs'
import { bindAccount } from '../plugin/src/store.mjs'
import { jobStatus } from '../plugin/src/tool-state.mjs'
import { attachPanel, summary } from '../plugin/src/view.mjs'
import { fixture, initialBook, thread } from './support.mjs'

async function setup(t) {
  const ctx = fixture(t)
  const { db } = ctx
  ctx.settings.mode = 'active'
  ctx.canDeliver = () => true
  bindAccount(db, '11', ctx.now())
  ctx.api.repo = async full_name => ({ id: '31', full_name })
  await subscribe(ctx, 'a', 'org/example', initialBook(ctx, 'a'))
  const [job] = ingest(ctx, ['21','22','23'].map(id => thread('2026-01-01T10:01:00Z', { id })))
  db.exec(`
    UPDATE jobs SET state='soru_bekliyor' WHERE thread_id='21';
    INSERT INTO questions(question_id,account_id,job_id,target_id,question,asked_by,ask_request_id,asked_lease_id)
      SELECT 'q','11',job_id,'a','?','a','r','l' FROM jobs WHERE thread_id='21';
    UPDATE jobs SET state='isleniyor',lease_id='l',lease_target_id='a',expires_at=1 WHERE thread_id='22';
    INSERT INTO wake_groups VALUES ('w','a','held',NULL);
    INSERT INTO wake_jobs SELECT 'w',job_id,1 FROM jobs WHERE thread_id='23';
  `)
  const handlers = {}
  attachPanel({ panels: { handle(name, fn) { handlers[name] = fn }, post() {} } }, ctx)
  ctx.clock.advance(120000)
  const hide = () => handlers.hideRepo({ repo_id: '31' })
  const open = () => handlers.unhideRepo({ repo_id: '31' })
  const requests = []
  ctx.api.account = async () => { requests.push('account'); return '11' }
  ctx.api.request = async method => { requests.push(method); return {} }
  return { ctx, db, hide, open, job, requests }
}

test('hide_clears_repo', async t => {
  const { db, hide } = await setup(t)
  await hide()
  assert.equal(db.prepare("SELECT count(*) n FROM jobs WHERE state='gizlendi' AND lease_id IS NULL AND expires_at IS NULL AND lease_target_id IS NULL").get().n, 3)
  assert.deepEqual({ ...db.prepare('SELECT target_id,generation FROM subscriptions').get() }, { target_id: null, generation: 2 })
  for (const table of ['wake_groups','wake_jobs']) assert.equal(db.prepare('SELECT * FROM ' + table).get(), undefined)
  assert.ok(db.prepare('SELECT * FROM playbook_versions').get())
  assert.ok(db.prepare("SELECT * FROM events WHERE type='depo_gizlendi'").get())
})

test('hidden_skips_new', async t => {
  const { ctx, db, hide, requests } = await setup(t)
  await hide()
  const count = () => db.prepare('SELECT count(*) n FROM events').get().n
  const before = count()
  assert.deepEqual(ingest(ctx, [thread('2026-01-01T10:03:00Z')]), [])
  assert.equal(count(), before)
  assert.deepEqual(requests, [])
})

test('hidden_no_close', async t => {
  const { ctx, db, hide, requests } = await setup(t)
  db.exec("UPDATE jobs SET state='tamam'; UPDATE jobs SET close_state='uncertain' WHERE thread_id='22'")
  await hide()
  await reconcileClosures(ctx)
  assert.equal(db.prepare('SELECT count(*) n FROM jobs WHERE close_checked_at IS NOT NULL').get().n, 0)
  for (const { job_id } of db.prepare('SELECT job_id FROM jobs').all()) await closeThread(ctx, job_id)
  assert.deepEqual(requests, [])
})

test('newest_must_be_tamam', async t => {
  const { ctx, db, job, requests } = await setup(t)
  db.exec("UPDATE jobs SET state='tamam'")
  ingest(ctx, [thread('2026-01-01T10:03:00Z')])
  db.exec("UPDATE jobs SET state='gizlendi' WHERE updated_at LIKE '%10:03:%'")
  await closeThread(ctx, job.job_id)
  assert.deepEqual(requests, [])
  db.exec("UPDATE jobs SET state='gizlendi' WHERE thread_id='21'; UPDATE jobs SET state='tamam' WHERE updated_at LIKE '%10:03:%'")
  await closeThread(ctx, db.prepare("SELECT job_id FROM jobs WHERE updated_at LIKE '%10:03:%'").get().job_id)
  assert.ok(requests.includes('GET'))
})

test('unhide_ignores_old', async t => {
  const { ctx, hide, open } = await setup(t)
  await hide()
  await open()
  await subscribe(ctx, 'a', 'org/example')
  assert.deepEqual(ingest(ctx, [thread('2026-01-01T10:01:59Z'), thread('2026-01-01T10:02:00Z')]), [])
  const [fresh] = ingest(ctx, [thread('2026-01-01T10:02:00.001Z')])
  assert.equal(eligible(ctx, 'a')[0].job_id, fresh.job_id)
})

test('subscribe_refuses_hidden', async t => {
  const { ctx, hide } = await setup(t)
  await hide()
  await assert.rejects(subscribe(ctx, 'a', 'org/example'), /repo_hidden/)
})

test('status_hidden_job', async t => {
  const { ctx, hide, job } = await setup(t)
  await hide()
  initialBook(ctx, 'b')
  const status = jobStatus(ctx, { target_id: 'b', job_id: job.job_id })
  assert.equal(status.state, 'gizlendi')
  assert.equal(status.question, null)
})

test('summary_excludes_hidden', async t => {
  const { ctx, db, hide } = await setup(t)
  db.exec("UPDATE jobs SET state='tamam' WHERE thread_id='23'")
  await hide()
  const view = summary(ctx)
  assert.deepEqual(view.repositories, [])
  assert.deepEqual(view.questions, [])
  assert.equal(view.hidden_repos[0].repo_id, '31')
})
