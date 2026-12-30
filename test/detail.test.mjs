import assert from 'node:assert/strict'
import { test } from 'node:test'
import { detail } from '../plugin/src/detail.mjs'
import { take } from '../plugin/src/leases.mjs'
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

test('detail: a merged job shows every waiting comment, also after an unopened lease expires', async t => {
  const ctx = fixture(t)
  ctx.settings.mode = 'active'
  bindAccount(ctx.db, '11', ctx.now())
  ctx.api.repo = async full_name => ({ id: '31', full_name })
  await subscribe(ctx, 'agent', 'org/example', initialBook(ctx, 'agent'))
  const subject = { type: 'Issue', title: 'Example', url: origin + issue }
  ingest(ctx, [thread(at(1), { subject })])
  ctx.db.exec("UPDATE jobs SET state='tamam', result='completed'")
  ingest(ctx, [thread(at(3), { subject })])
  ingest(ctx, [thread(at(5), { subject })])
  take(ctx, { target_id: 'agent' })
  ctx.clock.advance(600_000)
  const [job] = take(ctx, { target_id: 'agent' }).jobs
  assert.equal(job.updated_at, at(5).replace('Z', '.000Z'))
  const comment = (id, time) => ({ id, issue_url: origin + issue, created_at: at(time), body: 'Example comment' })
  pages(t, ctx, [
    [issue, apiResponse(topic(issue))],
    [issue + '/comments?per_page=100', apiResponse([comment(1, 1), comment(2, 3), comment(3, 4)])]
  ])
  const result = await detail(ctx, { target_id: 'agent', job_id: job.job_id, lease_id: job.lease_id })
  assert.deepEqual(result.events.map(event => event.id), ['issue_comment:2', 'issue_comment:3'])
})
