import assert from 'node:assert/strict'
import { test } from 'node:test'
import { current, identify, snapshot } from '../plugin/src/targets.mjs'
import { fixture } from './support.mjs'

function setup(t) {
  const ctx = fixture(t)
  const workspaces = {
    workspaces: [{ id: 'local-space', hostId: 'local' }, { id: 'remote-space', hostId: 'ssh:example' }],
    truncated: false
  }
  const terminals = { terminals: [{ id: 'term_a' }, { id: 'term_b' }], truncated: false }
  const agents = { agents: [
    { terminalId: 'term_a', title: 'Same name', agent: 'codex', sessionId: 'session-a', state: 'done' },
    { terminalId: 'term_b', title: 'Same name', agent: 'codex', sessionId: 'session-b', state: 'working' },
    { terminalId: 'term_remote', agent: 'claude', sessionId: 'session-remote', state: 'done' }
  ] }
  ctx.host.call = async (method, args) => {
    if (method === 'workspace.list') return workspaces
    assert.deepEqual(args, { workspaceId: 'local-space' })
    if (method === 'terminal.list') return terminals
    if (method === 'agents.list') return agents
    assert.fail('unexpected host call')
  }
  return { ctx, workspaces, terminals, agents }
}

test('session_replaced: a different session on the same terminal gets its own identity', async t => {
  const { ctx, agents } = setup(t)
  const first = await identify(ctx, { terminal_handle: 'term_a' })
  const second = await identify(ctx, { terminal_handle: 'term_b' })
  assert.notEqual(first.target_id, second.target_id)
  assert.equal(second.state, 'working')
  await assert.rejects(identify(ctx, { terminal_handle: 'Same name' }), { code: 'offline' })
  await assert.rejects(identify(ctx, { terminal_handle: 'term_remote' }), { code: 'offline' })
  ctx.reopen()
  assert.deepEqual(await current(ctx, first.target_id), first)
  assert.deepEqual(await identify(ctx, { terminal_handle: 'term_a' }), first)

  agents.agents[0].sessionId = 'replacement'
  await assert.rejects(current(ctx, first.target_id), { code: 'offline' })
  assert.notEqual((await identify(ctx, { terminal_handle: 'term_a' })).target_id, first.target_id)
})

test('snapshot: fails closed on missing or truncated lists and duplicate agent rows', async t => {
  const { ctx, workspaces, terminals, agents } = setup(t)
  const original = await identify(ctx, { terminal_handle: 'term_a' })
  terminals.truncated = true
  await assert.rejects(current(ctx, original.target_id), { code: 'offline' })
  terminals.truncated = false
  workspaces.truncated = true
  assert.deepEqual(await snapshot(ctx.host), [])
  workspaces.truncated = false
  agents.agents.push({ ...agents.agents[0], sessionId: null })
  await assert.rejects(current(ctx, original.target_id), { code: 'offline' })
  delete terminals.terminals
  assert.deepEqual(await snapshot(ctx.host), [])
})

test('terminal_titles: terminal titles do not change session identity', async t => {
  const { ctx, terminals, agents } = setup(t)
  terminals.terminals[0].title = 'Same tab'
  terminals.terminals[1].title = 'Same tab'
  terminals.terminals.push({ id: 'term_c', title: ' ' })
  agents.agents.push({ terminalId: 'term_c', agent: 'claude', sessionId: 'session-c', state: 'done' })
  const first = await identify(ctx, { terminal_handle: 'term_a' })
  assert.deepEqual((await snapshot(ctx.host)).map(row => row.title), ['Same tab', 'Same tab', null])
  terminals.terminals[0].title = 'Renamed tab'
  assert.equal((await current(ctx, first.target_id)).title, 'Renamed tab')
})

test('restart_same_target', async t => {
  const { ctx, agents, terminals } = setup(t)
  const { target_id } = await identify(ctx, { terminal_handle: 'term_a' })
  terminals.terminals[0].id = agents.agents[0].terminalId = 'term_c'
  assert.equal((await current(ctx, target_id)).terminal_id, 'term_c')
  assert.equal((await identify(ctx, { terminal_handle: 'term_c' })).target_id, target_id)
  assert.deepEqual(ctx.db.prepare('SELECT terminal_id FROM targets').all().map(r => r.terminal_id), ['term_c'])
})

test('ambiguous_two_tabs', async t => {
  const { ctx, agents } = setup(t)
  const target = await identify(ctx, { terminal_handle: 'term_a' })
  agents.agents[1].sessionId = 'session-a'
  await assert.rejects(current(ctx, target.target_id), { code: 'ambiguous_session' })
  await assert.rejects(identify(ctx, { terminal_handle: 'term_b' }), { code: 'ambiguous_session' })
  assert.equal(ctx.db.prepare('SELECT terminal_id FROM targets').get().terminal_id, 'term_a')
})

test('identify_rejects_empty_handle', async t => {
  const { ctx } = setup(t)
  for (const terminal_handle of ['', undefined, 42]) {
    await assert.rejects(identify(ctx, { terminal_handle }), { message: 'invalid_identity' })
  }
})
