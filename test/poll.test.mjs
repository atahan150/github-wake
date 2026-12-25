import assert from 'node:assert/strict'
import { test } from 'node:test'
import { poll } from '../plugin/src/poll.mjs'
import { activeAccount, bindAccount } from '../plugin/src/store.mjs'
import { fixture, thread } from './support.mjs'

const first = '/notifications?all=true&since=2026-01-01T09%3A58%3A00.000Z'
const second = first + '&page=2'
const third = first + '&page=3'
const next = path => '<https://api.github.com' + path + '>; rel="next"'
const response = (data, headers = {}, status = 200) => ({ status, data, headers })
const item = (id, minute) => thread('2026-01-01T10:0' + minute + ':00Z', { id })
const jobs = ctx => ctx.db.prepare('SELECT thread_id FROM jobs ORDER BY thread_id').all().map(row => row.thread_id)

function fake(t, ctx, pages) {
  const calls = []
  ctx.api.account = async () => '11'
  ctx.api.request = async (...args) => {
    calls.push(args)
    assert.ok(pages.length, 'unexpected page request')
    const [path, headers, result] = pages.shift()
    assert.deepEqual(args.slice(0, 3), ['GET', path, headers])
    if (result instanceof Error) throw result
    return result
  }
  t.after(() => assert.equal(pages.length, 0))
  return calls
}

test('page_restart: partial pages survive restart, retry unconditionally and keep the old boundary', async t => {
  const ctx = fixture(t)
  bindAccount(ctx.db, '11', ctx.now())
  ctx.clock.advance(210_000)
  const calls = fake(t, ctx, [
    [first, {}, response([item('21', 1)], { link: next(second), etag: '"a"', 'x-poll-interval': '90' })],
    [second, {}, new Error('network unavailable')],
    [first, {}, response([item('21', 1)], { link: next(second) })],
    [second, {}, response([item('22', 2)], { link: next(third) })],
    [third, {}, response([item('23', 3)])],
    ['/notifications?all=true&since=2026-01-01T10%3A03%3A00.000Z', {}, response([])]
  ])
  const before = activeAccount(ctx.db)
  const failed = await poll(ctx)
  assert.ok(failed.error)
  assert.equal(failed.added, 1)
  assert.equal(activeAccount(ctx.db).last_success, before.last_success)
  assert.equal(activeAccount(ctx.db).incomplete, 1)
  assert.deepEqual(jobs(ctx), ['21'])

  ctx.reopen()
  ctx.clock.advance(89_999)
  assert.equal((await poll(ctx)).next_at, failed.next_at)
  assert.equal(calls.length, 2)
  ctx.clock.advance(1)
  assert.equal((await poll(ctx)).added, 2)
  assert.equal(activeAccount(ctx.db).last_success, '2026-01-01T10:05:00.000Z')
  assert.equal(activeAccount(ctx.db).incomplete, 0)
  assert.deepEqual(jobs(ctx), ['21', '22', '23'])
  ctx.clock.advance(60_000)
  assert.equal((await poll(ctx)).added, 0)
})

test('poll: a matching 304 uses the saved next page and changed queries send no validators', async t => {
  const ctx = fixture(t)
  const calls = fake(t, ctx, [
    [first, {}, response([item('21', 1)], { link: next(second), etag: '"v1"', 'x-poll-interval': '90' })],
    [second, {}, response([], { 'last-modified': 'Thu, 01 Jan 2026 10:00:00 GMT' })],
    [first, { 'If-None-Match': '"v1"' }, response(null, {}, 304)],
    [second, { 'If-Modified-Since': 'Thu, 01 Jan 2026 10:00:00 GMT' }, response([item('22', 2)])],
    ['/notifications?all=true&since=2026-01-01T09%3A59%3A30.000Z', {}, response([])]
  ])
  const { signal } = new AbortController()
  const [a, b] = await Promise.all([poll(ctx, signal), poll(ctx, signal)])
  assert.deepEqual(a, b)
  assert.equal(a.added, 1)
  assert.equal(calls.length, 2)
  assert.ok(calls.every(call => call[3] === signal))
  ctx.clock.advance(90_000)
  assert.equal((await poll(ctx)).added, 1)
  assert.deepEqual(jobs(ctx), ['21', '22'])
  ctx.clock.advance(60_000)
  assert.equal((await poll(ctx)).added, 0)
})

test('poll: refuses foreign and cyclic next links, and an uncached 304', async t => {
  for (const [headers, status, error] of [
    [{ link: '<https://outside.example/notifications?page=2>; rel="next"' }, 200, 'invalid_next'],
    [{ link: next(first) }, 200, 'invalid_next'],
    [{}, 304, 'invalid_not_modified']
  ]) {
    const ctx = fixture(t)
    const calls = fake(t, ctx, [[first, {}, response([], headers, status)]])
    assert.equal((await poll(ctx)).error, error)
    assert.equal(calls.length, 1)
    assert.equal(activeAccount(ctx.db).last_success, null)
    assert.equal(activeAccount(ctx.db).incomplete, 1)
  }
})

test('poll: honors rate limits and server wait, backs off repeatedly and freezes a changed account', async t => {
  const ctx = fixture(t)
  const calls = fake(t, ctx, [
    [first, {}, response(null, { 'retry-after': '180' }, 429)],
    [first, {}, response(null, {}, 500)],
    [first, {}, response(null, {}, 403)]
  ])
  const rate = await poll(ctx)
  assert.equal(rate.error, 'rate_limited')
  assert.equal(rate.next_at, ctx.now() + 180_000)
  ctx.clock.advance(180_000)
  const unavailable = await poll(ctx)
  assert.equal(unavailable.next_at, ctx.now() + 120_000)
  ctx.clock.advance(120_000)
  const denied = await poll(ctx)
  assert.equal(denied.error, 'notification_access')
  ctx.clock.advance(240_000)
  ctx.api.account = async () => '22'
  assert.equal((await poll(ctx)).error, 'account_frozen')
  assert.throws(() => activeAccount(ctx.db), /account_frozen/)
  assert.equal(calls.length, 3)
})

test('poll: keeps the response interval after the last page, even when a later page is slow', async t => {
  const ctx = fixture(t)
  ctx.api.account = async () => '11'
  ctx.api.request = async (_method, path) => {
    if (path === first) return response([], { link: next(second), 'x-poll-interval': '90' })
    assert.equal(path, second)
    ctx.clock.advance(30_000)
    return response([])
  }
  assert.equal((await poll(ctx)).next_at, ctx.now() + 90_000)
})

test('poll: cancellation preserves timing and errors even after saving a page', async t => {
  const ctx = fixture(t)
  bindAccount(ctx.db, '11', ctx.now())
  ctx.db.exec("UPDATE scan SET next_at=1, failures=2, error='timeout'")
  const before = activeAccount(ctx.db)
  const controller = new AbortController()
  ctx.api.account = async () => '11'
  ctx.api.request = async (_method, path) => {
    if (path === first) return response([item('21', 1)], { link: next(second), 'x-poll-interval': '90' })
    assert.equal(path, second)
    controller.abort()
    return response(null, { 'retry-after': '180' }, 429)
  }
  const result = await poll(ctx, controller.signal)
  const next_at = ctx.now() + 180_000
  assert.deepEqual(result, { added: 1, error: 'cancelled', next_at })
  assert.deepEqual({ ...activeAccount(ctx.db) }, { ...before, next_at, incomplete: 1, github_retry_at: next_at })
  assert.deepEqual(jobs(ctx), ['21'])
})

test('poll: account verification waits for the rate limit even before binding', async t => {
  const ctx = fixture(t)
  let calls = 0
  ctx.api.account = async () => {
    calls++
    throw Object.assign(new Error('rate_limited'), {
      code: 'rate_limited', headers: { 'x-ratelimit-reset': String(ctx.now() / 1000 + 240) }
    })
  }
  const result = await poll(ctx)
  assert.equal(result.error, 'rate_limited')
  assert.equal(result.next_at, ctx.now() + 240_000)
  ctx.clock.advance(239_999)
  assert.deepEqual(await poll(ctx), result)
  assert.equal(calls, 1)
})
