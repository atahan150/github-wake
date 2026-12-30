import assert from 'node:assert/strict'
import { test } from 'node:test'
import { poll } from '../plugin/src/poll.mjs'
import { closeThread } from '../plugin/src/close.mjs'
import { github } from '../plugin/src/github.mjs'
import { detail } from '../plugin/src/detail.mjs'
import { take } from '../plugin/src/leases.mjs'
import { subscribe } from '../plugin/src/ownership.mjs'
import { ingest } from '../plugin/src/queue.mjs'
import { activeAccount, bindAccount } from '../plugin/src/store.mjs'
import { fixture, initialBook, thread } from './support.mjs'

const comment = '/repos/org/example/issues/comments/501'
const response = (data, status = 200) => ({ status, data, headers: {} })
const issue = (updated, overrides = {}) => thread(updated, {
  subject: {
    type: 'Issue', title: 'Example',
    url: 'https://api.github.com/repos/org/example/issues/7',
    latest_comment_url: 'https://api.github.com' + comment
  },
  ...overrides
})
const jobs = ctx => ctx.db.prepare('SELECT updated_at FROM jobs ORDER BY updated_at').all().map(row => row.updated_at)
const echoes = ctx => ctx.db.prepare("SELECT count(*) AS n FROM events WHERE type='kendi_yorumu'").get().n

function fake(t, ctx, routes) {
  const calls = []
  const unexpected = []
  // The code under test treats any failed lookup as doubt, so a wrong path must be reported outside of it.
  t.after(() => assert.deepEqual(unexpected, []))
  ctx.api.account = async () => '11'
  ctx.api.request = async (method, path) => {
    calls.push(path)
    assert.equal(method, 'GET')
    const queue = routes.get(path.startsWith('/notifications') ? 'list' : path)
    if (!queue?.length) {
      unexpected.push(path)
      throw new Error('unexpected request')
    }
    const result = queue.shift()
    if (result instanceof Error) throw result
    return result
  }
  return calls
}

test('self_echo: the account’s own latest comment creates no job and is checked once', async t => {
  const ctx = fixture(t)
  bindAccount(ctx.db, '11', ctx.now())
  ctx.clock.advance(120_000)
  const own = { user: { id: 11 }, created_at: '2026-01-01T10:01:40Z', updated_at: '2026-01-01T10:01:40Z' }
  const calls = fake(t, ctx, new Map([
    ['list', [response([issue('2026-01-01T10:02:00Z')]), response([issue('2026-01-01T10:02:00Z')])]],
    [comment, [response(own)]]
  ]))
  assert.equal((await poll(ctx)).added, 0)
  assert.deepEqual(jobs(ctx), [])
  assert.equal(echoes(ctx), 1)
  ctx.clock.advance(60_000)
  assert.equal((await poll(ctx)).added, 0)
  assert.equal(calls.filter(path => path === comment).length, 1)
  assert.equal(echoes(ctx), 1)
})

test('self_echo: another author, an older own comment or a failed lookup still creates the job', async t => {
  for (const [name, reply] of [
    ['other author', response({ user: { id: 12 }, created_at: '2026-01-01T10:01:40Z' })],
    ['old own comment', response({ user: { id: 11 }, created_at: '2026-01-01T09:50:00Z', updated_at: '2026-01-01T09:50:00Z' })],
    ['edited old own comment', response({ user: { id: 11 }, created_at: '2026-01-01T09:50:00Z', updated_at: '2026-01-01T10:01:50Z' })],
    ['own comment after the update', response({ user: { id: 11 }, created_at: '2026-01-01T10:03:00Z' })],
    ['own comment too early', response({ user: { id: 11 }, created_at: '2026-01-01T10:00:50Z' })],
    ['missing comment', response(null, 404)],
    ['lookup failure', Object.assign(new Error('timeout'), { code: 'timeout' })]
  ]) {
    await t.test(name, async t => {
      const ctx = fixture(t)
      bindAccount(ctx.db, '11', ctx.now())
      ctx.clock.advance(120_000)
      fake(t, ctx, new Map([['list', [response([issue('2026-01-01T10:02:00Z')])]], [comment, [reply]]]))
      assert.equal((await poll(ctx)).added, 1)
      assert.equal(echoes(ctx), 0)
    })
  }
})

test('self_echo: unsafe or foreign comment links and unchanged threads are never fetched', async t => {
  const ctx = fixture(t)
  bindAccount(ctx.db, '11', ctx.now())
  ctx.clock.advance(120_000)
  const foreign = issue('2026-01-01T10:02:00Z', { id: '22' })
  foreign.subject.latest_comment_url = 'https://api.github.com/repos/other/repo/issues/comments/9'
  const odd = issue('2026-01-01T10:02:00Z', { id: '23' })
  odd.subject.latest_comment_url = 'https://example.com/repos/org/example/issues/comments/9'
  const calls = fake(t, ctx, new Map([
    ['list', [response([foreign, odd]), response([foreign, odd])]]
  ]))
  assert.equal((await poll(ctx)).added, 2)
  ctx.clock.advance(60_000)
  assert.equal((await poll(ctx)).added, 0)
  assert.deepEqual(calls.filter(path => !path.startsWith('/notifications')), [])
})

test('self_echo: a rate-limited lookup records the wait, caches nothing and keeps the job', async t => {
  const ctx = fixture(t)
  bindAccount(ctx.db, '11', ctx.now())
  ctx.clock.advance(120_000)
  const second = issue('2026-01-01T10:02:00Z', { id: '22' })
  const calls = fake(t, ctx, new Map([
    ['list', [response([issue('2026-01-01T10:02:00Z'), second])]],
    [comment, [{ status: 429, data: null, headers: { 'retry-after': '300' } }]]
  ]))
  assert.equal((await poll(ctx)).added, 2)
  assert.equal(calls.filter(path => path === comment).length, 1)
  assert.ok(activeAccount(ctx.db).github_retry_at >= ctx.now() + 300_000)
  assert.equal(echoes(ctx), 0)
})

test('self_echo: threads from before installation or from hidden repositories are not fetched', async t => {
  const ctx = fixture(t)
  bindAccount(ctx.db, '11', ctx.now())
  ctx.db.prepare("INSERT INTO hidden_repos(account_id, repo_id, repo, hidden_at) VALUES ('11', '31', 'org/example', ?)")
    .run(new Date(ctx.now()).toISOString())
  ctx.clock.advance(120_000)
  const calls = fake(t, ctx, new Map([['list', [response([issue('2026-01-01T10:02:00Z'), issue('2026-01-01T09:00:00Z', { id: '22', repository: { id: 32, full_name: 'org/example' } })])]]]))
  assert.equal((await poll(ctx)).added, 0)
  assert.deepEqual(calls.filter(path => !path.startsWith('/notifications')), [])
})

test('self_echo: only single comment and timeline reads are added to the allowed GitHub paths', async () => {
  const seen = []
  const api = github({ run: async (name, args) => { seen.push(args[1]); return { exit: 0, stdout: 'HTTP/2 200\n\n{}' } } })
  await api.request('GET', '/repos/org/example/issues/comments/5')
  await api.request('GET', '/repos/org/example/pulls/comments/6')
  await api.request('GET', '/repos/org/example/issues/7/timeline?per_page=100')
  for (const path of ['/repos/org/example/issues/comments', '/repos/org/example/issues/comments/0',
    '/repos/org/example/comments/5', '/repos/org/example/pulls/7/timeline', '/repos/org/example/issues/7/timeline/1', '/repos/org/../issues/comments/5']) {
    await assert.rejects(api.request('GET', path), { code: 'invalid_request' })
  }
  await assert.rejects(api.request('PATCH', '/repos/org/example/issues/comments/5'), { code: 'invalid_request' })
  assert.deepEqual(seen, ['/repos/org/example/issues/comments/5', '/repos/org/example/pulls/comments/6',
    '/repos/org/example/issues/7/timeline?per_page=100'])
})

const timeline = '/repos/org/example/issues/7/timeline?per_page=100'
const lines = '/repos/org/example/pulls/7/comments?sort=updated&direction=desc&per_page=100'
const act = (event, actor, time, extra = {}) => ({ event, actor: { id: actor, type: 'User' }, created_at: '2026-01-01T' + time + 'Z', ...extra })
const said = (user, time) => act('commented', user, time, { user: { id: user } })
const closed = act('closed', 11, '10:01:50')
const updated = '2026-01-01T10:02:00Z'
const subjectOnly = (at, type = 'Issue') => thread(at, { subject: { type, title: 'Example',
  url: 'https://api.github.com/repos/org/example/' + (type === 'Issue' ? 'issues' : 'pulls') + '/7',
  latest_comment_url: 'https://api.github.com/repos/org/example/' + (type === 'Issue' ? 'issues' : 'pulls') + '/7' } })

function known(t) {
  const ctx = fixture(t)
  bindAccount(ctx.db, '11', ctx.now())
  ingest(ctx, [subjectOnly('2026-01-01T10:00:30Z')])
  ctx.db.exec("UPDATE jobs SET state='tamam', result='completed'")
  ctx.clock.advance(120_000)
  return ctx
}

test('self_echo: only the account’s own activity since the last job creates no job', async t => {
  const bot = act('project_v2_item_status_changed', 90, '10:01:55', { actor: { id: 90, type: 'Bot' } })
  for (const [name, events, type] of [
    ['own close', [closed]],
    ['own comment and close', [said(12, '10:00:20'), said(11, '10:01:48'), closed, act('mentioned', 12, '10:01:50'), act('subscribed', 12, '10:01:50'), bot]],
    ['own assignment on a pull request', [{ event: 'committed', committer: { date: '2026-01-01T09:00:00Z' } }, act('assigned', 11, '10:01:50')], 'PullRequest'],
    ['own review', [{ event: 'reviewed', user: { id: 11 }, submitted_at: '2026-01-01T10:01:50Z' }], 'PullRequest'],
    ['own draft review', [{ event: 'reviewed', user: { id: 11 }, state: 'pending' }, closed], 'PullRequest'],
    ['own line comment', [{ event: 'line-commented', comments: [{ user: { id: 11 }, created_at: '2026-01-01T10:01:50Z' }] }], 'PullRequest']
  ]) {
    await t.test(name, async t => {
      const ctx = known(t)
      const list = response([subjectOnly(updated, type)])
      const calls = fake(t, ctx, new Map([['list', [list, list]], [timeline, [response(events)]],
        ...(type ? [[lines, [response([{ user: { id: 12 }, created_at: '2026-01-01T10:00:20Z' }])]]] : [])]))
      assert.equal((await poll(ctx)).added, 0)
      ctx.clock.advance(60_000)
      assert.equal((await poll(ctx)).added, 0)
      assert.equal(calls.filter(path => path === timeline).length, 1)
      assert.equal(echoes(ctx), 1)
    })
  }
})

test('self_echo: anything foreign, unknown or unreadable since the last job still creates one', async t => {
  for (const [name, reply] of [
    ['someone commented before the own comment', response([said(12, '10:01:20'), said(11, '10:01:50')])],
    ['someone assigned', response([closed, act('assigned', 12, '10:01:50')])],
    ['someone moved the board', response([closed, act('project_v2_item_status_changed', 12, '10:01:50')])],
    ['a bot commented', response([closed, act('commented', 90, '10:01:50', { actor: { id: 90, type: 'Bot' }, user: { id: 90 } })])],
    ['the account was mentioned', response([closed, act('mentioned', 11, '10:01:50')])],
    ['new commit', response([closed, { event: 'committed', committer: { date: '2026-01-01T10:01:00Z' } }])],
    ['someone’s line comment', response([closed, { event: 'line-commented', comments: [{ user: { id: 12 }, created_at: '2026-01-01T10:01:00Z' }] }])],
    ['foreign review', response([closed, { event: 'reviewed', user: { id: 12 }, submitted_at: '2026-01-01T10:01:00Z' }])],
    ['an unknown kind of event', response([act('odd', 11, '10:01:50')])],
    ['an unknown project event by a bot', response([closed, act('project_v2_odd', 90, '10:01:50', { actor: { id: 90, type: 'Bot' } })])],
    ['two different people on one event', response([closed, act('commented', 12, '10:01:50', { user: { id: 11 } })])],
    ['someone edited an old comment', response([{ ...said(12, '10:00:10'), updated_at: '2026-01-01T10:01:00Z' }, closed])],
    ['event without a time', response([closed, { event: 'odd', actor: { id: 11 } }])],
    ['event without an actor', response([closed, { event: 'closed', actor: null, created_at: '2026-01-01T10:01:50Z' }])],
    ['nothing new', response([said(11, '10:00:10')])],
    ['own activity too early', response([act('closed', 11, '10:00:40')])],
    ['only neutral activity', response([act('subscribed', 11, '10:01:50')])],
    ['not a list', response({})],
    ['missing', response(null, 404)],
    ['lookup failure', Object.assign(new Error('timeout'), { code: 'timeout' })]
  ]) {
    await t.test(name, async t => {
      const ctx = known(t)
      fake(t, ctx, new Map([['list', [response([subjectOnly(updated)])]], [timeline, [reply]]]))
      assert.equal((await poll(ctx)).added, 1)
      assert.equal(echoes(ctx), 0)
    })
  }
})

test('self_echo: long timelines are read from the end until the last job is covered', async t => {
  const link = { link: '<https://api.github.com/repositories/31/issues/7/timeline?per_page=100&page=2>; rel="next", <https://api.github.com/repositories/31/issues/7/timeline?per_page=100&page=9>; rel="last"' }
  const first = { ...response([said(12, '09:00:00')]), headers: link }
  const page = n => timeline + '&page=' + n
  for (const [name, routes, added] of [
    ['covered', [[page(9), [closed]], [page(8), [said(12, '10:00:20'), said(11, '10:01:40')]]], 0],
    ['an old thread with a new reply does not end the search', [
      [page(9), [{ event: 'line-commented', comments: [{ user: { id: 11 }, created_at: '2026-01-01T09:00:00Z' }, { user: { id: 11 }, created_at: '2026-01-01T10:01:50Z' }] }]],
      [page(8), [said(12, '10:00:20'), said(12, '10:01:40')]]], 1],
    ['foreign on an earlier page', [[page(9), [closed]], [page(8), [said(12, '10:00:20'), said(12, '10:01:40')]]], 1],
    ['covered on the last allowed page', [[page(9), [closed]], [page(8), [closed]], [page(7), [said(12, '10:00:20'), closed]]], 0],
    ['an old commit date does not end the search', [[page(9), [{ event: 'committed', committer: { date: '2026-01-01T09:00:00Z' } }, closed]],
      [page(8), [said(12, '10:00:20'), said(12, '10:01:40')]]], 1],
    ['not covered within the limit', [9, 8, 7].map(n => [page(n), [closed]]), 1]
  ]) {
    await t.test(name, async t => {
      const ctx = known(t)
      const queues = new Map([['list', [response([subjectOnly(updated)])]], [timeline, [first]],
        ...routes.map(([path, events]) => [path, [response(events)]])])
      fake(t, ctx, queues)
      assert.equal((await poll(ctx)).added, added)
      assert.ok([...queues.values()].every(queue => !queue.length))
    })
  }
})

test('self_echo: closing a thread does not turn the account’s own close into new work', async t => {
  const ctx = known(t)
  Object.assign(ctx.settings, { mode: 'active', close: 'done' })
  ctx.db.exec("UPDATE jobs SET state='tamam', result='completed'")
  const { job_id } = ctx.db.prepare('SELECT job_id FROM jobs').get()
  ctx.api.account = async () => '11'
  ctx.api.request = async (method, path) => {
    if (path === timeline) return response([closed])
    return method === 'DELETE' ? response(null, 204) : response(subjectOnly(updated))
  }
  assert.equal(await closeThread(ctx, job_id), 'confirmed')
  assert.equal(jobs(ctx).length, 1)
})

test('self_echo: a four page timeline is read whole, and one that grows while being read keeps the job', async t => {
  const link = (next, last) => ({ headers: { link: `<https://api.github.com/x?per_page=100&page=${next}>; rel="next"` +
    (last ? `, <https://api.github.com/x?per_page=100&page=${last}>; rel="last"` : '') } })
  for (const [grown, added] of [[{}, 0], [link(5), 1]]) {
    const ctx = known(t)
    fake(t, ctx, new Map([['list', [response([subjectOnly(updated)])]],
      [timeline, [{ ...response([said(11, '10:00:40')]), ...link(2, 4) }]],
      ...[2, 3, 4].map(n => [timeline + '&page=' + n, [{ ...response([closed]), ...(n === 4 && grown) }]])]))
    assert.equal((await poll(ctx)).added, added)
  }
})

test('self_echo: a line comment the timeline does not show still creates a job', async t => {
  const line = (user, time) => ({ user: { id: user }, created_at: '2026-01-01T' + time + 'Z' })
  for (const [rows, added] of [
    [[line(11, '10:01:40'), line(12, '10:01:00')], 1], [[{ user: null, created_at: '2026-01-01T10:01:00Z' }], 1],
    [[{ user: { id: 11 } }], 1], [[{ ...line(12, '10:00:10'), updated_at: '2026-01-01T10:01:00Z' }], 1], [Array(100).fill(line(11, '10:01:00')), 1], [{}, 1], [[line(11, '10:01:40')], 0]
  ]) {
    const ctx = known(t)
    fake(t, ctx, new Map([['list', [response([subjectOnly(updated, 'PullRequest')])]], [timeline, [response([closed])]], [lines, [response(rows)]]]))
    assert.equal((await poll(ctx)).added, added)
  }
})

test('self_echo: a different latest comment in the same second is checked again', async t => {
  const ctx = known(t)
  const [mine, theirs] = [501, 502].map(id => issue(updated, { subject: { ...issue(updated).subject,
    latest_comment_url: 'https://api.github.com/repos/org/example/issues/comments/' + id } }))
  fake(t, ctx, new Map([['list', [response([mine]), response([theirs])]],
    [timeline, [response([said(11, '10:01:59')]), response([said(11, '10:01:59'), said(12, '10:01:59')])]]]))
  assert.equal((await poll(ctx)).added, 0)
  ctx.clock.advance(60_000)
  assert.equal((await poll(ctx)).added, 1)
})

test('self_echo: own activity on a thread whose work was not claimed yet joins that work', async t => {
  for (const [state, added] of [['bekliyor', 1], ['teslim_edildi', 1], ['isleniyor', 0], ['soru_bekliyor', 0], ['inceleme', 0]]) {
    await t.test(state, async t => {
      const ctx = known(t)
      ctx.db.prepare('UPDATE jobs SET state=?, result=NULL').run(state)
      const calls = fake(t, ctx, new Map([['list', [response([subjectOnly(updated)])]], [timeline, [response([closed])]]]))
      assert.equal((await poll(ctx)).added, added)
      assert.equal(calls.includes(timeline), !added)
    })
  }
})

test('self_echo: an answer and close by the account while work waits reach the agent in one job', async t => {
  const ctx = known(t)
  ctx.settings.mode = 'active'
  ctx.api.repo = async full_name => ({ id: '31', full_name })
  await subscribe(ctx, 'agent', 'org/example', initialBook(ctx, 'agent'))
  ingest(ctx, [subjectOnly('2026-01-01T10:01:00Z')])
  const origin = 'https://api.github.com'
  const path = '/repos/org/example/issues/7'
  const reply = (id, time) => ({ id, issue_url: origin + path, created_at: '2026-01-01T' + time + 'Z', body: 'Example' })
  fake(t, ctx, new Map([['list', [response([subjectOnly(updated)])]],
    [path, [response({ number: 7, url: origin + path, created_at: '2026-01-01T09:00:00Z', state: 'closed' })]],
    [path + '/comments?per_page=100', [response([reply(1, '10:01:00'), reply(2, '10:01:48')])]]]))
  await poll(ctx)
  const taken = take(ctx, { target_id: 'agent' }).jobs
  assert.equal(taken.length, 1)
  const result = await detail(ctx, { target_id: 'agent', job_id: taken[0].job_id, lease_id: taken[0].lease_id })
  assert.deepEqual(result.events.map(event => event.id), ['issue_comment:1', 'issue_comment:2'])
  assert.equal(result.summary.state, 'closed')
  assert.deepEqual(take(ctx, { target_id: 'agent' }).jobs, [])
})
