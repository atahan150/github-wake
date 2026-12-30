import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { platform } from '../plugin/src/platform.mjs'
import { subscribe } from '../plugin/src/ownership.mjs'
import { ingest } from '../plugin/src/queue.mjs'
import { identify } from '../plugin/src/targets.mjs'
import activate, { deactivate, start } from '../plugin/src/worker.mjs'
import { bindAccount } from '../plugin/src/store.mjs'
import { manifest } from '../scripts/manifest.mjs'
import { fixture, initialBook, thread } from './support.mjs'

const local = platform({ env: {} })

async function setup(t, { occupied = false, mode = 'observe', focus = async () => null } = {}) {
  const ctx = fixture(t)
  const machine = platform({ env: { GITHUB_WAKE_DATA_DIR: dirname(ctx.path) } })
  const agents = [{ terminalId: 'term_target', agent: 'codex', sessionId: 'session', state: 'done' }]
  const terminals = [{ id: 'term_target' }]
  const terminalWrites = []
  const sends = []
  const requests = []
  const handlers = new Map()
  const events = new Map()
  const state = { ...ctx.settings, mode }
  const http = occupied ? await local.listenLocal(0) : null
  if (http) t.after(() => new Promise(resolve => http.close(resolve)))
  const port = http?.address().port ?? await local.freePort()
  const reply = { status: 200, headers: { 'x-poll-interval': '90' }, data: [
    thread('2026-01-01T10:03:00Z', { unread: false })
  ] }
  const orca = {
    panels: { post() {}, handle(name, fn) { handlers.set(name, fn); return { dispose: () => handlers.delete(name) } } },
    settings: {
      get: async () => ({ ...state }),
      set: async (name, value) => { state[name] = value },
      onDidChange(fn) { events.set('settings.changed', fn); return { dispose: () => events.delete('settings.changed') } }
    },
    events: { on(name, fn) { events.set(name, fn); return { dispose: () => events.delete(name) } } },
    host: { async call(method) {
      if (method === 'workspace.readContext') return focus()
      if (method === 'workspace.list') return { workspaces: [{ id: 'w', hostId: 'local' }], truncated: false }
      if (method === 'terminal.list') return { terminals, truncated: false }
      if (method === 'agents.list') return { agents }
      if (method.startsWith('terminal.')) terminalWrites.push(method)
      assert.fail('unexpected host call')
    } }
  }
  const deps = {
    ...ctx, profile: 'installed', manifest: manifest({ id: 'worker-test', version: '0.1.0' }, port),
    platform: { ...machine, async run(_, args) {
      sends.push(args)
      return { exit: 0, stdout: JSON.stringify({ ok: true, result: { messageId: 'msg_example' } }) }
    } },
    api: {
      account: async () => '11', repo: async full_name => ({ id: '31', full_name }),
      async request(method, path) { requests.push([method, path]); return reply }
    }
  }
  const { target_id } = await identify({ ...ctx, host: orca.host }, { terminal_handle: 'term_target' })
  const call = (name, input) => handlers.get(name)(input)
  return { ctx, deps, orca, port, sends, terminalWrites, requests, handlers, events, reply, target_id, call }
}

test('observe_then_activate: scans in observation, delivers once after activation and shuts down cleanly', async t => {
  const { ctx, deps, orca, sends, terminalWrites, requests, handlers, events, target_id, call, port } = await setup(t)
  const instance = await start(orca, deps)
  t.after(() => instance.stop())
  assert.equal((await call('health')).profile, 'installed')
  assert.equal((await call('summary')).repositories[0].jobs.length, 1)
  await subscribe({ ...ctx, api: deps.api }, target_id, 'org/example', initialBook(ctx, target_id))
  await events.get('workspace.changed')({})
  await ctx.clock.advanceAsync(10_000)
  assert.equal(sends.length, 0)
  assert.equal((await call('refresh')).next_at, Date.parse('2026-01-01T10:01:30Z'))
  assert.equal(requests.length, 1)
  await call('configure', { mode: 'active' })
  await events.get('agent.status.changed')({ terminalId: 'term_target', state: 'done' })
  await ctx.clock.advanceAsync(5_000)
  assert.equal(sends.length, 1)
  assert.equal(sends[0][3], 'plugin:local.worker-test')
  assert.equal((await call('summary')).repositories[0].jobs[0].state, 'teslim_edildi')
  await call('configure', { mode: 'observe' })
  await ctx.clock.advanceAsync(70_000)
  assert.equal(sends.length, 1)
  assert.ok(requests.every(([method]) => method === 'GET'))
  await instance.stop()
  assert.deepEqual(terminalWrites, [])
  assert.equal(ctx.db.isOpen, false)
  assert.equal(events.size + handlers.size, 0)
  await ctx.clock.advanceAsync(120_000)
  assert.equal(requests.length, 1)
  await new Promise(resolve => local.listenLocal(port).then(server => server.close(resolve)))
})

test('worker: an occupied port leaves polling and recovery running without delivery', async t => {
  const { ctx, deps, orca, sends, requests, reply, target_id, call } = await setup(t, { occupied: true, mode: 'active' })
  const instance = await start(orca, deps)
  t.after(() => instance.stop())
  await subscribe({ ...ctx, api: deps.api }, target_id, 'org/example', initialBook(ctx, target_id))
  const view = await call('summary')
  assert.equal(view.connection, 'port_in_use')
  assert.equal(view.repositories[0].jobs[0].state, 'bekliyor')
  Object.assign(reply, { status: 429, headers: { 'retry-after': '180' }, data: null })
  await ctx.clock.advanceAsync(90_000)
  assert.equal(sends.length, 0)
  assert.equal(requests.length, 2)
  assert.equal((await call('summary')).scan.error, 'rate_limited')
  await ctx.clock.advanceAsync(179_999)
  assert.equal(requests.length, 2)
  await instance.stop()
  ctx.reopen()
  let verificationRequests = 0
  deps.api.account = async () => { verificationRequests++; return '11' }
  const restarted = await start(orca, { ...deps, db: ctx.db })
  t.after(() => restarted.stop())
  assert.equal(requests.length, 2)
  assert.equal(verificationRequests, 0)
  Object.assign(reply, { status: 200, headers: {}, data: [] })
  await ctx.clock.advanceAsync(1)
  assert.equal(requests.length, 3)
  assert.equal(verificationRequests, 1)
  assert.equal(sends.length, 0)
})

test('worker: verifies a persisted account during restart without using the pending notification poll', async t => {
  const { ctx, deps, orca, sends, requests, target_id, call } = await setup(t, { mode: 'active' })
  const first = await start(orca, deps)
  await subscribe({ ...ctx, api: deps.api }, target_id, 'org/example', initialBook(ctx, target_id))
  const before = (await call('summary')).scan
  await first.stop()
  ctx.reopen()
  let verifications = 0
  let identity = '11'
  deps.api.account = async () => { verifications++; return identity }
  const second = await start(orca, { ...deps, db: ctx.db })
  t.after(() => second.stop())
  assert.equal(verifications, 1)
  assert.equal(requests.length, 1)
  await ctx.clock.advanceAsync(5_000)
  assert.equal(sends.length, 1)
  assert.deepEqual((await call('summary')).scan, before)
  await second.stop()

  identity = '22'
  ctx.reopen()
  const wrong = await start(orca, { ...deps, db: ctx.db })
  t.after(() => wrong.stop())
  assert.equal(verifications, 2)
  assert.equal(requests.length, 1)
  const scan = (await call('summary')).scan
  assert.equal(scan.account_id, '11')
  assert.equal(scan.frozen, true)
  assert.equal(scan.next_at, before.next_at)
})

test('worker: deactivation is safe after startup fails', async () => {
  await assert.rejects(activate({ settings: { get: async () => { throw new Error('settings unavailable') } } }),
    /settings unavailable/)
  await assert.doesNotReject(deactivate())
})

test('worker: startup verification reports known account errors without using the notification poll', async t => {
  const { ctx, deps, orca, requests, call } = await setup(t)
  bindAccount(ctx.db, '11', ctx.now())
  ctx.db.prepare("UPDATE scan SET next_at=?, error='notification_failed'").run(ctx.now() + 60_000)
  for (const code of ['gh_missing', 'timeout', 'account_unavailable', 'rate_limited']) {
    deps.api.account = async () => { throw Object.assign(new Error('private diagnostic'), { code }) }
    const instance = await start(orca, { ...deps, db: ctx.db })
    try {
      assert.equal((await call('summary')).scan.error, code)
      assert.equal(requests.length, 0)
    } finally {
      await instance.stop()
    }
    ctx.reopen()
    ctx.db.prepare("UPDATE scan SET next_at=?, error='notification_failed'").run(ctx.now() + 60_000)
  }
})

test('worker: failed agent and workspace events only log fixed identifiers', async t => {
  const { deps, orca, events } = await setup(t)
  const logs = []
  orca.log = message => logs.push(message)
  const instance = await start(orca, deps)
  t.after(() => instance.stop())
  assert.equal(JSON.parse(logs.at(-1)).type, 'tarama_tamamlandi')
  logs.length = 0
  orca.panels.post = () => { throw new Error('private diagnostic') }
  await assert.doesNotReject(() => events.get('agent.status.changed')({}))
  await assert.doesNotReject(() => events.get('workspace.changed')({}))
  assert.deepEqual(logs, ['agent_status_event_failed', 'workspace_event_failed'])
})

test('worker: activates one closure at a time and reconciles the next on refresh', async t => {
  const { ctx, deps, orca, call, requests } = await setup(t)
  const request = deps.api.request
  const first = thread('2026-01-01T10:03:00Z')
  const second = thread('2026-01-01T10:04:00Z', { id: '22' })
  deps.api.request = async (method, path) => {
    if (!path.startsWith('/notifications/threads/')) return request(method, path)
    requests.push([method, path])
    if (path.endsWith('/21')) return { status: 404, headers: {} }
    if (method === 'DELETE') return { status: 204, headers: {} }
    return { status: 200, headers: {}, data: second }
  }
  const instance = await start(orca, deps)
  t.after(() => instance.stop())
  ingest(ctx, [first, second, thread('2026-01-01T10:05:00Z', { id: '23' }),
    thread('2026-01-01T10:06:00Z', { id: '23' })])
  ctx.db.exec(`
    UPDATE jobs SET state='tamam' WHERE updated_at<'2026-01-01T10:06:00.000Z';
    UPDATE jobs SET close_state='uncertain', close_mode='done', close_ack=1 WHERE thread_id='21';
  `)
  await call('configure', { close: 'done', mode: 'active' })
  const closures = () => requests.filter(([, path]) => path.startsWith('/notifications/threads/'))
  assert.deepEqual(closures(), [['GET', '/notifications/threads/21']])
  await call('refresh')
  await call('configure', { mode: 'observe' })
  await call('configure', { mode: 'active' })
  assert.equal(closures().length, 1)
  await ctx.clock.advanceAsync(90_000)
  assert.deepEqual(closures().slice(1), [
    ['GET', '/notifications/threads/22'], ['DELETE', '/notifications/threads/22'], ['GET', '/notifications/threads/22']
  ])
  const jobs = ctx.db.prepare('SELECT thread_id, state, close_state FROM jobs ORDER BY updated_at').all()
  assert.deepEqual(jobs.map(job => [job.thread_id, job.state, job.close_state]), [
    ['21', 'tamam', 'confirmed'], ['22', 'tamam', 'confirmed'], ['23', 'tamam', 'deferred'],
    ['23', 'bekliyor', 'deferred']
  ])
})

test('worker: a closure retry deadline survives restart and stops GitHub requests until due', async t => {
  const { ctx, deps, orca, call, requests } = await setup(t)
  let accountReads = 0
  deps.api.account = async () => { accountReads++; return '11' }
  const request = deps.api.request
  let limited = true
  deps.api.request = async (method, path) => {
    if (!path.startsWith('/notifications/threads/')) return request(method, path)
    requests.push([method, path])
    return limited ? { status: 429, headers: { 'retry-after': '180' } }
      : { status: 200, headers: {}, data: thread('2026-01-01T10:03:00Z', { unread: false }) }
  }
  const first = await start(orca, deps)
  t.after(() => first.stop())
  ctx.db.exec("UPDATE jobs SET state='tamam'")
  await call('configure', { mode: 'active' })
  assert.equal(requests.at(-1)[1], '/notifications/threads/21')
  assert.equal(accountReads, 2)
  await first.stop()

  ctx.reopen()
  const counts = [requests.length, accountReads]
  const second = await start(orca, { ...deps, db: ctx.db })
  t.after(() => second.stop())
  const result = await call('refresh')
  assert.equal(result.error, 'rate_limited')
  assert.equal(result.next_at, ctx.now() + 180_000)
  await ctx.clock.advanceAsync(179_999)
  assert.deepEqual([requests.length, accountReads], counts)
  limited = false
  await ctx.clock.advanceAsync(1)
  assert.equal(requests.length, counts[0] + 2)
  assert.equal(ctx.db.prepare('SELECT close_state FROM jobs').get().close_state, 'confirmed')
  assert.ok(requests.every(([method]) => method === 'GET'))
})

test('focus_read_failure: a failed initial read leaves the queue available and later focus recovers', async t => {
  const { ctx, deps, orca, events, call, requests } = await setup(t, { focus: async () => { throw new Error('private') } })
  mkdirSync(join(dirname(ctx.path), '.git'))
  deps.platform.gitRepo = () => 'org/example'
  const hostCall = orca.host.call
  orca.host.call = (method, input) => method === 'workspace.list'
    ? { workspaces: [{ id: 'w', hostId: 'local', name: 'org/example', path: dirname(ctx.path) }], truncated: false } : hostCall(method, input)
  const instance = await start(orca, deps)
  t.after(() => instance.stop())
  assert.equal((await call('summary')).focused_repos, null)
  await events.get('workspace.changed')({ context: { workspaceId: 'w' } })
  assert.equal((await call('summary')).focused_repos?.[0].repo, 'org/example')
  assert.equal(requests.length, 1)
})

test('focus_race: a late startup context cannot replace newer focus or affect delivery', async t => {
  let release
  const initial = new Promise(resolve => { release = resolve })
  let requested
  const called = new Promise(resolve => { requested = resolve })
  const { ctx, deps, orca, events, call, requests, sends } = await setup(t, {
    focus: async () => { requested(); return initial }
  })
  bindAccount(ctx.db, '11', ctx.now())
  ingest(ctx, [thread('2026-01-01T10:01:00Z', { id: '22', repository: { id: 32, full_name: 'org/second' } })])
  mkdirSync(join(dirname(ctx.path), '.git'))
  deps.platform.gitRepo = () => 'org/second'
  const hostCall = orca.host.call
  orca.host.call = (method, input) => method === 'workspace.list' ? {
    workspaces: [{ id: 'w', hostId: 'local', name: 'org/example' }, { id: 'second', hostId: 'local', name: 'org/second', path: dirname(ctx.path) }],
    truncated: false
  } : hostCall(method, input)
  const started = start(orca, deps)
  t.after(async () => { release(null); await (await started).stop() })
  // Keep failure bounded when an implementation has not requested the initial context.
  await Promise.race([called, started])
  assert.ok(events.has('workspace.changed'))
  await events.get('workspace.changed')({ context: { workspaceId: 'second' } })
  release({ workspaceId: 'w' })
  await started
  assert.equal((await call('summary')).focused_repos?.[0].repo, 'org/second')
  await events.get('workspace.changed')({ context: null })
  assert.equal((await call('summary')).focused_repos, null)
  assert.equal(requests.length, 1)
  assert.equal(sends.length, 0)
})

test('focus: the first scan resolves Git metadata without exposing the remote address', async t => {
  const { ctx, deps, orca, call, requests, sends } = await setup(t, { focus: async () => ({ workspaceId: 'w' }) })
  const path = dirname(ctx.path)
  mkdirSync(join(path, '.git'))
  const secret = 'synthetic-access-value'
  writeFileSync(join(path, '.git', 'config'), '[remote "origin"]\n url = https://sample:' + secret +
    '@' + 'github.com/org/example.git\n')
  const hostCall = orca.host.call
  orca.host.call = async (method, input) => method === 'workspace.list'
    ? { workspaces: [{ id: 'w', hostId: 'local', name: 'example', path }], truncated: false } : hostCall(method, input)
  const logs = []
  orca.log = line => logs.push(line)
  const instance = await start(orca, deps)
  t.after(() => instance.stop())
  const view = await call('summary')
  assert.equal(view.focused_repos?.[0].repo, 'org/example')
  assert.equal(requests.length, 1)
  assert.equal(sends.length, 0)
  assert.ok(!JSON.stringify([view, logs]).includes(secret))
})
