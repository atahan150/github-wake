import assert from 'node:assert/strict'
import { test } from 'node:test'
import { github } from '../plugin/src/github.mjs'
import { ghResponse } from './fixtures/github.mjs'

function setup(t, ...responses) {
  const calls = []
  const api = github({
    async run(...args) {
      calls.push(args)
      assert.ok(responses.length, 'unexpected gh invocation')
      return responses.shift()
    }
  })
  t.after(() => assert.equal(responses.length, 0))
  return { api, calls }
}

test('gh_304: reads a conditional response even when gh exits with 1', async t => {
  const { api, calls } = setup(t, ghResponse(304, {
    headers: { ETag: '"v1"', 'X-Poll-Interval': '90' }, eol: '\r\n'
  }))
  const { signal } = new AbortController()
  const result = await api.request('GET', '/notifications?all=true', { 'If-None-Match': '"v1"' }, signal)
  assert.equal(result.status, 304)
  assert.equal(result.headers.etag, '"v1"')
  assert.equal(result.headers['x-poll-interval'], '90')
  assert.equal(result.data, null)
  assert.deepEqual(calls[0], ['gh', [
    'api', '/notifications?all=true', '--hostname', 'github.com', '--method', 'GET',
    '--include', '-H', 'If-None-Match: "v1"'
  ], signal])
})

test('request: separates HTTP errors from process failures and malformed successful bodies', async t => {
  const statuses = [401, 403, 429, 500]
  const { api } = setup(t,
    ghResponse(200, { body: '[{"id":"7"}]' }),
    ...statuses.map(status => ghResponse(status, { body: 'private body', headers: { 'Retry-After': '60' } })),
    ghResponse(200, { body: '{' }),
    ghResponse(200),
    ghResponse(200, { body: '[]', exit: 1 }),
    { exit: 1, stdout: 'unexpected output', stderr: 'private diagnostic' })
  assert.deepEqual((await api.request('GET', '/notifications')).data, [{ id: '7' }])
  for (const status of statuses) {
    const result = await api.request('GET', '/notifications')
    assert.equal(result.status, status)
    assert.equal(result.headers['retry-after'], '60')
    assert.equal(result.data, null)
  }
  for (const code of ['invalid_json', 'invalid_json', 'gh_failed', 'gh_failed']) {
    await assert.rejects(api.request('GET', '/notifications'), { code, message: code })
  }
})

test('request: restricts host, headers, methods and writes before calling gh', async t => {
  const { api, calls } = setup(t, ghResponse(205), ghResponse(204))
  for (const args of [
    ['GET', 'https://outside.example/notifications'],
    ['GET', '//api.github.com/notifications'],
    ['GET', '/notifications --hostname outside.example'],
    ['GET', '/repos/org/%2e%2e'],
    ['GET', '/repos/org/..'],
    ['GET', '/notifications?owner={owner}'],
    ['GET', '/notifications', { Host: 'outside.example' }],
    ['GET', '/notifications', { 'If-None-Match': 'v1\r\nHost: outside.example' }],
    ['GET', '/notifications', ['--hostname', 'outside.example']],
    ['POST', '/notifications/threads/7'],
    ['PATCH', '/notifications'],
    ['DELETE', '/notifications/threads/7?all=true']
  ]) {
    await assert.rejects(api.request(...args), { code: 'invalid_request' })
  }
  assert.equal(calls.length, 0)
  assert.equal((await api.request('PATCH', '/notifications/threads/7')).status, 205)
  assert.equal((await api.request('DELETE', '/notifications/threads/7')).status, 204)
})

test('account and repo: normalize GitHub IDs and report unavailable accounts separately', async t => {
  const { api, calls } = setup(t,
    ghResponse(200, { body: '{"id":11}' }),
    ghResponse(200, { body: '{"id":31,"full_name":"Org/Example"}' }),
    ghResponse(401),
    ghResponse(200, { body: '{"id":9007199254740992}' }),
    ghResponse(404))
  assert.equal(await api.account(), '11')
  assert.deepEqual(await api.repo('org/example'), { id: '31', full_name: 'Org/Example' })
  await assert.rejects(api.account(), { code: 'account_unavailable' })
  await assert.rejects(api.account(), { code: 'invalid_response' })
  await assert.rejects(api.repo('org/example'), { code: 'repo_unavailable' })
  assert.deepEqual(calls.map(([, args]) => args[1]), [
    '/user', '/repos/org/example', '/user', '/user', '/repos/org/example'
  ])
})

test('account: preserves only rate limit timing headers when verification is throttled', async t => {
  const { api } = setup(t,
    ghResponse(429, { headers: { 'Retry-After': '180', 'X-Private': 'ignored' } }),
    ghResponse(403, { headers: { 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': '1767261900' } }),
    ghResponse(403))
  await assert.rejects(api.account(), { code: 'rate_limited', headers: { 'retry-after': '180' } })
  await assert.rejects(api.account(), { code: 'rate_limited', headers: { 'x-ratelimit-reset': '1767261900' } })
  await assert.rejects(api.account(), { code: 'account_unavailable' })
})
