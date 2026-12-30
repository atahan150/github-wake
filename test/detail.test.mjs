import assert from 'node:assert/strict'
import { test } from 'node:test'
import { detail } from '../plugin/src/detail.mjs'
import { finishLocal, take } from '../plugin/src/leases.mjs'
import { subscribe } from '../plugin/src/ownership.mjs'
import { ingest } from '../plugin/src/queue.mjs'
import { bindAccount } from '../plugin/src/store.mjs'
import { apiResponse } from './fixtures/github.mjs'
import { fixture, initialBook, thread } from './support.mjs'

const origin = 'https://api.github.com'
const pull = '/repos/org/example/pulls/7'
const issue = '/repos/org/example/issues/7'
const at = minute => '2026-01-01T10:0' + minute + ':00Z'
const topic = (path, extra = {}) => ({ number: 7, url: origin + path, created_at: at(1), body: 'Opening', ...extra })

async function setup(t, { type = 'PullRequest', url = origin + pull, prior = false, legacyUrl = null } = {}) {
  const ctx = fixture(t)
  ctx.settings.mode = 'active'
  bindAccount(ctx.db, '11', ctx.now())
  ctx.api.repo = async full_name => ({ id: '31', full_name })
  await subscribe(ctx, 'agent', 'org/example', initialBook(ctx, 'agent'))
  if (prior) {
    ingest(ctx, [thread(at(2))])
    ctx.db.exec("UPDATE jobs SET state='tamam'")
  }
  const [row] = ingest(ctx, [thread(at(6), { subject: { type, title: 'Example', url } })])
  if (legacyUrl) ctx.db.prepare('UPDATE jobs SET subject_url=? WHERE job_id=?').run(legacyUrl, row.job_id)
  const [job] = take(ctx, { target_id: 'agent' }).jobs
  assert.equal(job.job_id, row.job_id)
  if (legacyUrl) assert.equal(job.subject_url, null)
  return { ctx, row, input: { target_id: 'agent', job_id: row.job_id, lease_id: job.lease_id } }
}

function pages(t, ctx, responses) {
  ctx.api.request = async (method, path) => {
    assert.equal(method, 'GET')
    assert.ok(responses.length, 'unexpected GitHub request')
    const [expected, result] = responses.shift()
    assert.equal(path, expected)
    return typeof result === 'function' ? result() : result
  }
  t.after(() => assert.equal(responses.length, 0))
}

test('typed_events: loads same-ID events by type and keeps only the work version window', async t => {
  const { ctx, input } = await setup(t, { prior: true })
  const comment = (id, time) => ({ id, issue_url: origin + issue, created_at: at(time), body: 'Example comment' })
  const reviewEvent = (id, type, time) => ({
    id, pull_request_url: origin + pull, [type]: at(time), body: 'Example review'
  })
  pages(t, ctx, [
    [pull, apiResponse(topic(pull))],
    [issue + '/comments?per_page=100', apiResponse([
      comment(1, 2), { ...comment(7, 3), updated_at: at(7), body: 'Edited later' }, comment(8, 7)
    ])],
    [pull + '/comments?per_page=100', apiResponse([reviewEvent(7, 'created_at', 4)])],
    [pull + '/reviews?per_page=100', apiResponse([reviewEvent(7, 'submitted_at', 5)])]
  ])
  const result = await detail(ctx, input)
  assert.deepEqual(result.events.map(event => event.id), ['issue_comment:7', 'review_comment:7', 'review:7'])
  assert.deepEqual(result.events.map(event => event.at), [3, 4, 5].map(n => at(n).replace('Z', '.000Z')))
  assert.equal(result.events[0].body, 'Edited later')
  assert.equal(result.incomplete, false)
  assert.equal(result.next_cursor, null)
  assert.equal(ctx.db.prepare('SELECT detail_opened FROM jobs WHERE job_id=?').get(input.job_id).detail_opened, 1)
})

test('detail: presents a new issue opening without comments and a Release as a verified summary', async t => {
  const issueJob = await setup(t, { type: 'Issue', url: origin + issue })
  pages(t, issueJob.ctx, [
    [issue, apiResponse(topic(issue))], [issue + '/comments?per_page=100', apiResponse([])]
  ])
  const result = await detail(issueJob.ctx, issueJob.input)
  assert.equal(result.supported, true)
  assert.equal(result.summary.opening.body, 'Opening')
  assert.deepEqual(result.events, [])

  const releaseUrl = origin + '/repos/org/example/releases/8'
  const releaseJob = await setup(t, { type: 'Release', url: releaseUrl })
  const release = await detail(releaseJob.ctx, releaseJob.input)
  assert.equal(release.supported, false)
  assert.equal(release.summary.subject_url, releaseUrl)
  assert.deepEqual(release.events, [])
})

test('detail: rejects foreign or wrong-repo links and does not follow a response redirect', async t => {
  for (const url of ['https://outside.example/repos/org/example/issues/7',
    origin + '/repos/org/other/issues/7', origin + '/repos/org/example/pulls/7']) {
    const { ctx, row, input } = await setup(t, { type: 'Issue', url, legacyUrl: url })
    assert.equal(row.subject_url, null)
    const result = await detail(ctx, input)
    assert.equal(result.summary.subject_url, null)
    assert.equal(result.incomplete, true)
  }

  const { ctx, input } = await setup(t, { type: 'Issue', url: origin + issue })
  pages(t, ctx, [[issue, apiResponse(null, 302, { location: 'https://outside.example' })]])
  const redirect = await detail(ctx, input)
  assert.equal(redirect.incomplete, true)
  assert.equal(redirect.summary.opening, undefined)
})

test('detail: keeps known events on incomplete pages and never reads outside the repo or after lease expiry', async t => {
  const { ctx, input } = await setup(t, { type: 'Issue', url: origin + issue })
  const list = issue + '/comments'
  const event = { id: 7, issue_url: origin + issue, created_at: at(3), body: 'Known content' }
  pages(t, ctx, [
    [issue, apiResponse(topic(issue))],
    [list + '?per_page=100', apiResponse([event], 200, {
      link: '<' + origin + '/repositories/31/issues/7/comments?page=2&per_page=100>; rel="next"'
    })],
    [list + '?page=2&per_page=100', apiResponse([], 200, {
      link: '<' + origin + '/repositories/32/issues/7/comments?page=3>; rel="next"'
    })]
  ])
  const partial = await detail(ctx, input)
  assert.equal(partial.incomplete, true)
  assert.deepEqual(partial.events.map(row => row.id), ['issue_comment:7'])

  pages(t, ctx, [
    [issue, () => { ctx.clock.advance(600_000); return apiResponse(topic(issue)) }]
  ])
  await assert.rejects(detail(ctx, input), /invalid_lease/)
})

test('detail: pages normalized events and prevents a renamed repository from sharing another ID', async t => {
  const { ctx, input } = await setup(t, { type: 'Issue', url: origin + issue })
  const events = Array.from({ length: 21 }, (_, index) => ({
    id: 100 + index, issue_url: origin + issue, created_at: at(3), body: 'Page example'
  })).reverse()
  const chain = [[issue, apiResponse(topic(issue))], [issue + '/comments?per_page=100', apiResponse(events)]]
  pages(t, ctx, [...chain, ...chain])
  const first = await detail(ctx, input)
  const second = await detail(ctx, { ...input, cursor: first.next_cursor })
  assert.equal(first.events.length, 20)
  assert.equal(first.next_cursor, 'issue_comment:119')
  assert.deepEqual(second.events.map(event => event.id), ['issue_comment:120'])
  assert.equal(second.next_cursor, null)

  ctx.api.repo = async full_name => ({ id: '32', full_name })
  const mismatched = await detail(ctx, input)
  assert.equal(mismatched.summary.subject_url, null)
  assert.equal(mismatched.incomplete, true)
})

test('detail: reading a job merges the older waiting ones it covers, and only then', async t => {
  const ctx = fixture(t)
  ctx.settings.mode = 'active'
  bindAccount(ctx.db, '11', ctx.now())
  ctx.api.repo = async full_name => ({ id: '31', full_name })
  await subscribe(ctx, 'agent', 'org/example', { ...initialBook(ctx, 'agent'), reasons: ['mention'] })
  const subject = { type: 'Issue', title: 'Example', url: origin + issue }
  const add = (minute, extra) => ingest(ctx, [thread(at(minute), { subject, ...extra })])[0].job_id
  const state = id => Object.values(ctx.db.prepare('SELECT state, result FROM jobs WHERE job_id=?').get(id))
  add(1)
  ctx.db.exec("UPDATE jobs SET state='tamam', result='completed'")
  const asked = add(2)
  ctx.db.prepare("UPDATE jobs SET state='soru_bekliyor' WHERE job_id=?").run(asked)
  const older = add(3)
  const filtered = add(4, { reason: 'comment' })
  const elsewhere = add(4, { id: '22' })
  const newest = add(5)
  const job = take(ctx, { target_id: 'agent' }).jobs.find(row => row.job_id === newest)
  const later = add(6)
  const input = { target_id: 'agent', job_id: job.job_id, lease_id: job.lease_id }
  const comment = (id, time) => ({ id, issue_url: origin + issue, created_at: at(time), body: 'Example comment' })
  const comments = apiResponse([comment(1, 1), comment(2, 3), comment(3, 4)])
  pages(t, ctx, [
    [issue, apiResponse(null, 500)],
    [issue, apiResponse(topic(issue))], [issue + '/comments?per_page=100', comments],
    [issue, apiResponse(topic(issue))], [issue + '/comments?per_page=100', comments]
  ])
  assert.equal((await detail(ctx, input)).incomplete, true)
  assert.deepEqual(state(older), ['bekliyor', null])
  // Reading again must still show everything the merged jobs announced.
  for (let i = 0; i < 2; i++) {
    const result = await detail(ctx, input)
    assert.deepEqual(result.events.map(event => event.id), ['issue_comment:2', 'issue_comment:3'])
    assert.deepEqual(state(older), ['tamam', 'merged'])
  }
  assert.equal(ctx.db.prepare("SELECT count(*) AS n FROM events WHERE type='is_birlesti'").get().n, 1)
  assert.deepEqual(state(asked), ['soru_bekliyor', null])
  assert.deepEqual(state(elsewhere), ['isleniyor', null])
  for (const id of [filtered, later]) assert.deepEqual(state(id), ['bekliyor', null])
})

async function waiting(t, minutes) {
  const ctx = fixture(t)
  ctx.settings.mode = 'active'
  bindAccount(ctx.db, '11', ctx.now())
  ctx.api.repo = async full_name => ({ id: '31', full_name })
  await subscribe(ctx, 'agent', 'org/example', initialBook(ctx, 'agent'))
  const add = minute => ingest(ctx, [thread(at(minute), { subject: { type: 'Issue', title: 'Example', url: origin + issue } })])[0].job_id
  const ids = minutes.map(add)
  const claim = () => {
    const { job_id, lease_id } = take(ctx, { target_id: 'agent' }).jobs[0]
    return { target_id: 'agent', job_id, lease_id }
  }
  const state = id => ctx.db.prepare('SELECT state FROM jobs WHERE job_id=?').get(id).state
  return { ctx, add, ids, claim, state }
}
const said = (id, time) => ({ id, issue_url: origin + issue, created_at: time.length ? time : at(time), body: 'Example comment' })
const read = rows => [[issue, apiResponse(topic(issue))], [issue + '/comments?per_page=100', apiResponse(rows)]]

test('detail: a thread opened and answered before the agent looked shows both the opening and the answer', async t => {
  const { ctx, claim, add } = await waiting(t, [1, 2])
  pages(t, ctx, [...read([said(1, 2)]), ...read([said(1, 2), said(2, 3)])])
  const input = claim()
  const result = await detail(ctx, input)
  assert.equal(result.summary.opening.body, 'Opening')
  assert.equal(result.events.length, 1)
  finishLocal(ctx, { ...input, result: 'completed' })
  add(3)
  const next = await detail(ctx, claim())
  assert.equal(next.summary.opening, undefined)
  assert.deepEqual(next.events.map(row => row.id), ['issue_comment:2'])
})

test('detail: a waiting job outside the window that was read is not merged away', async t => {
  const { ctx, ids, claim, add, state } = await waiting(t, [1, 2])
  pages(t, ctx, [[issue, apiResponse(null, 500)], ...read([said(1, 1), said(2, 2), said(3, 3)])])
  const unread = claim()
  assert.equal(unread.job_id, ids[1])
  assert.equal((await detail(ctx, unread)).incomplete, true)
  finishLocal(ctx, { ...unread, result: 'queued' })
  add(3)
  const result = await detail(ctx, claim())
  assert.deepEqual(result.events.map(row => row.id), ['issue_comment:3'])
  assert.equal(state(ids[0]), 'bekliyor')
})

test('detail: older jobs merge only when the last page is handed over', async t => {
  const { ctx, ids, claim, state } = await waiting(t, [1, 2])
  const rows = Array.from({ length: 21 }, (_, i) => said(i + 1, '2026-01-01T10:01:' + String(i + 10) + 'Z'))
  pages(t, ctx, [...read(rows), ...read(rows)])
  const input = claim()
  const first = await detail(ctx, input)
  assert.equal(first.events.length, 20)
  assert.equal(state(ids[0]), 'bekliyor')
  const last = await detail(ctx, { ...input, cursor: first.next_cursor })
  assert.equal(last.next_cursor, null)
  assert.equal(state(ids[0]), 'tamam')
})

test('detail: the summary tells whether the thread is open, closed or merged now', async t => {
  for (const [extra, expected] of [[{ state: 'open' }, 'open'], [{ state: 'closed' }, 'closed'],
    [{ state: 'closed', merged: true }, 'merged'], [{ state: 'odd' }, undefined], [{}, undefined]]) {
    const { ctx, input } = await setup(t, { type: 'Issue', url: origin + issue })
    pages(t, ctx, [[issue, apiResponse(topic(issue, extra))], [issue + '/comments?per_page=100', apiResponse([])]])
    assert.equal((await detail(ctx, input)).summary.state, expected)
  }
})
