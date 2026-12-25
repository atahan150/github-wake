import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { eventStatus } from '../plugin/src/events.mjs'
import { take } from '../plugin/src/leases.mjs'
import { subscribe } from '../plugin/src/ownership.mjs'
import { ingest } from '../plugin/src/queue.mjs'
import { sender } from '../plugin/src/sender.mjs'
import { bindAccount } from '../plugin/src/store.mjs'
import { identify } from '../plugin/src/targets.mjs'
import { wake } from '../plugin/src/wake.mjs'
import { fixture, initialBook, thread } from './support.mjs'

function receipt(result, exit = 0) {
  return { exit, stdout: JSON.stringify(result), stderr: '' }
}

const liveReceipt = {
  exit: 0,
  stdout: '{"ok":true,"result":{"messageId":"msg_d8ef786b6de9","warnings":["term_… is a live terminal-only mailbox. Delivery is not durable after that terminal closes; prefer run:<id> or dispatch:<id>."]}}',
  stderr: ''
}

async function setup(t, manifest = { publisher: 'example-team', id: 'queue-test' }) {
  const ctx = fixture(t)
  ctx.settings.mode = 'active'
  ctx.manifest = manifest
  const agents = ['a', 'b'].map(id => ({
    terminalId: 'term_' + id, title: 'Unsafe example title', agent: 'codex', sessionId: id, state: 'done'
  }))
  const terminals = agents.map(row => ({ id: row.terminalId }))
  terminals.push({ id: 'term_previous', title: 'GitHub Wake sender' })
  const calls = []
  ctx.host.call = async method => {
    calls.push(method)
    if (method === 'workspace.list') return { workspaces: [{ hostId: 'local', id: 'w' }], truncated: false }
    if (method === 'terminal.list') return { terminals, truncated: false }
    if (method === 'agents.list') return { agents }
    assert.fail('unexpected host call: ' + method)
  }
  const a = await identify(ctx, { terminal_handle: 'term_a' })
  const b = await identify(ctx, { terminal_handle: 'term_b' })
  return { ctx, a, b, agents, calls, outbound: sender(ctx) }
}

test('two consecutive wakes send as the manifest plugin without opening or closing a terminal', async t => {
  const { ctx, a, b, outbound, calls } = await setup(t)
  ctx.settings.locale = 'tr'
  bindAccount(ctx.db, '11', ctx.now())
  ctx.api.repo = async full_name => ({ id: full_name === 'org/example' ? '31' : '32', full_name })
  await subscribe(ctx, a.target_id, 'org/example', initialBook(ctx, a.target_id))
  await subscribe(ctx, b.target_id, 'org/other', initialBook(ctx, b.target_id))
  ingest(ctx, [
    thread('2026-01-01T10:01:00Z'),
    thread('2026-01-01T10:01:00Z', { id: '22', repository: { id: 32, full_name: 'org/other' } })
  ])

  const args = []
  ctx.platform.run = async (tool, argv) => {
    args.push([tool, argv])
    return liveReceipt
  }
  const runner = wake(ctx, outbound, ctx.clock)
  await runner.evaluate(a.target_id)
  await ctx.clock.advanceAsync(5_000)
  await runner.evaluate(b.target_id)
  await ctx.clock.advanceAsync(5_000)
  runner.cancel()
  await outbound.stop()

  assert.deepEqual(calls.filter(method => [
    'terminal.create', 'terminal.close', 'terminal.sendText', 'agent.launch'
  ].includes(method)), [])
  assert.equal(args.length, 2)
  for (const [index, [tool, argv]] of args.entries()) {
    assert.equal(tool, 'orca')
    assert.deepEqual(argv.slice(0, 12), [
      'orchestration', 'send', '--from', 'plugin:example-team.queue-test',
      '--to', [a, b][index].terminal_id, '--type', 'handoff', '--delivery', 'queue', '--environment', 'local'
    ])
    assert.ok(argv.includes('--json'))
    assert.ok(argv.includes('Bekleyen GitHub işleri var. github_wake.take ile işleri al ve çalışma talimatını uygula.'))
    assert.ok(!argv.includes('--interrupt') && !argv.includes('Unsafe example title'))
  }
})

test('sender rechecks the live target and respects beforeSend and stop', async t => {
  const { ctx, a, agents, outbound } = await setup(t)
  let prompts = 0
  let sends = 0
  const beforeSend = () => { prompts++; return false }
  ctx.platform.run = async () => { sends++; return liveReceipt }

  agents[0].state = 'working'
  assert.equal(await outbound.send(a, beforeSend), 'refused')
  agents[0].state = 'done'
  agents[0].sessionId = 'replacement'
  assert.equal(await outbound.send(a, beforeSend), 'refused')
  assert.equal(prompts, 0)

  agents[0].sessionId = 'a'
  assert.equal(await outbound.send(a, beforeSend), 'refused')
  assert.equal(prompts, 1)
  await outbound.stop()
  assert.equal(await outbound.send(a, beforeSend), 'refused')
  assert.equal(prompts, 1)
  assert.equal(sends, 0)
})

test('sender uses the GitHub Wake manifest id and defaults empty publishers to local', async t => {
  const manifest = JSON.parse(readFileSync(new URL('../plugin/orca-plugin.json', import.meta.url), 'utf8'))
  for (const publisher of [undefined, null, '']) {
    const { ctx, a, outbound } = await setup(t, { ...manifest, publisher })
    const from = []
    ctx.platform.run = async (_tool, argv) => { from.push(argv[3]); return liveReceipt }
    assert.equal(await outbound.send(a), 'accepted')
    assert.deepEqual(from, ['plugin:local.github-wake'])
  }
})

test('sender rejects a missing or blank plugin id', () => {
  for (const manifest of [undefined, {}, { id: '' }, { id: ' ' }]) {
    assert.throws(() => sender({ manifest }), { message: 'invalid_plugin_id' })
  }
})

test('sender returns uncertain without a delivery warning when the command times out', async t => {
  const { ctx, a, outbound } = await setup(t)
  ctx.platform.run = async () => { throw Object.assign(new Error('timeout'), { code: 'timeout' }) }
  assert.equal(await outbound.send(a), 'uncertain')
  assert.equal(outbound.deliveryError(), null)
})

test('sender returns uncertain without a delivery warning for invalid JSON despite exit zero', async t => {
  const { ctx, a, outbound } = await setup(t)
  ctx.platform.run = async () => ({ exit: 0, stdout: 'not JSON', stderr: '' })
  assert.equal(await outbound.send(a), 'uncertain')
  assert.equal(outbound.deliveryError(), null)
})

test('sender returns refused with a delivery warning for rejected lifecycle despite exit zero', async t => {
  const { ctx, a, outbound } = await setup(t)
  ctx.platform.run = async () => receipt({ ok: true, result: {
    messageId: 'msg_example', lifecycle: { action: 'rejected' }
  } })
  assert.equal(await outbound.send(a), 'refused')
  assert.equal(outbound.deliveryError(), 'refused')
})

test('sender recognizes exact warning codes and Orca warning messages in either receipt format', async t => {
  const { ctx, a, outbound } = await setup(t)
  const cases = [
    { id: { message: { id: 'msg_legacy' } }, warnings: [], expect: 'accepted' },
    { id: { messageId: '', message: { id: 'msg_legacy' } }, warnings: [], expect: 'accepted' },
    { id: { messageId: '   ' }, warnings: [], expect: 'uncertain' },
    { warnings: ['Queued. New delivery settings are available.'], expect: 'accepted' },
    { warnings: ['Read about recipient_delivery_held and recipient_delivery_unknown.'], expect: 'accepted' },
    { warnings: ['recipient_delivery_held'], expect: 'held' },
    { warnings: ['recipient_delivery_unknown'], expect: 'delivery_unknown' },
    { warnings: ["Queued. term_a's terminal has typed text that is not sent yet; delivery is held until it is sent or cleared."], expect: 'accepted' },
    { warnings: ['Accepted for relay to the server running term_a; its delivery state is unknown here.'],
      expect: 'delivery_unknown' },
    { warnings: [{ code: 'recipient_delivery_held' }, 'recipient_delivery_unknown'], expect: 'delivery_unknown' }
  ]
  for (const { id = { messageId: 'msg_example' }, warnings, expect } of cases) {
    ctx.platform.run = async () => receipt({ ok: true, result: { ...id, warnings } })
    assert.equal(await outbound.send(a), expect, JSON.stringify({ id, warnings }))
  }
  await outbound.stop()
})

test('wake records unconfirmed delivery of a sent message without an error and still reports command failure', async t => {
  for (const { exit, ok } of [{ exit: 0, ok: true }, { exit: 1, ok: true }, { exit: 0, ok: false }]) {
    const { ctx, a, outbound } = await setup(t)
    const targetId = a.target_id
    bindAccount(ctx.db, '11', ctx.now())
    ctx.api.repo = async full_name => ({ id: '31', full_name })
    await subscribe(ctx, targetId, 'org/example', initialBook(ctx, targetId))
    const [job] = ingest(ctx, [thread('2026-01-01T10:01:00Z')])
    ctx.platform.run = async () => receipt({ ok, result: { messageId: 'msg_example',
      warnings: ['Accepted for relay to the server running term_a; its delivery state is unknown here.'] } }, exit)

    const runner = wake(ctx, outbound, ctx.clock)
    await runner.evaluate(targetId)
    await ctx.clock.advanceAsync(5_000)

    const events = ctx.db.prepare('SELECT type FROM events WHERE wake_id IS NOT NULL ORDER BY id')
      .all().map(row => row.type)
    if (exit === 0 && ok) {
      assert.deepEqual(events, ['uyandirma_gonderildi', 'uyandirma_belirsiz'])
      assert.equal(eventStatus(ctx.db, job.job_id).last_error, null)
    } else {
      assert.deepEqual(events, ['uyandirma_gonderildi', 'uyandirma_basarisiz', 'hata'])
      assert.equal(eventStatus(ctx.db, job.job_id).last_error.code, 'uncertain')
    }
    const group = ctx.db.prepare('SELECT state, review_at FROM wake_groups WHERE target_id=?').get(targetId)
    assert.deepEqual({ ...group }, { state: 'uncertain', review_at: ctx.now() + 600_000 })
    assert.equal(take(ctx, { target_id: targetId }).jobs[0].job_id, job.job_id)
    assert.equal(ctx.db.prepare('SELECT 1 FROM wake_groups WHERE target_id=?').get(targetId), undefined)
    await outbound.stop()
  }
})

test('wake records acceptance of the captured terminal-only receipt, and failure on nonzero exit', async t => {
  for (const exit of [0, 1]) {
    const { ctx, a, outbound } = await setup(t)
    bindAccount(ctx.db, '11', ctx.now())
    ctx.api.repo = async full_name => ({ id: '31', full_name })
    await subscribe(ctx, a.target_id, 'org/example', initialBook(ctx, a.target_id))
    const [job] = ingest(ctx, [thread('2026-01-01T10:01:00Z')])
    ctx.platform.run = async () => ({ ...liveReceipt, exit })

    await wake(ctx, outbound, ctx.clock).evaluate(a.target_id)
    await ctx.clock.advanceAsync(5_000)
    const events = ctx.db.prepare('SELECT type FROM events WHERE wake_id IS NOT NULL ORDER BY id')
      .all().map(row => row.type)
    if (exit === 0) {
      assert.deepEqual(events, ['uyandirma_gonderildi', 'uyandirma_kabul'])
      assert.equal(eventStatus(ctx.db, job.job_id).last_error, null)
    } else {
      assert.deepEqual(events, ['uyandirma_gonderildi', 'uyandirma_basarisiz', 'hata'])
      assert.equal(eventStatus(ctx.db, job.job_id).last_error.code, 'uncertain')
    }
    await outbound.stop()
  }
})

test('delivery_only: local refusals and unconfirmed results stay quiet', async t => {
  const { ctx, a, outbound } = await setup(t)
  t.after(() => outbound.stop())
  assert.equal(await outbound.send(a, () => false), 'refused')
  assert.equal(outbound.deliveryError(), null)
  for (const warning of ['recipient_delivery_held', 'recipient_delivery_unknown', null]) {
    ctx.platform.run = async () => warning ? receipt({ ok: true, result: {
      messageId: 'message', warnings: [warning]
    } }) : { exit: 1, stdout: 'invalid JSON' }
    await outbound.send(a)
    assert.equal(outbound.deliveryError(), null)
  }
})

test('delivery_recovery: real send errors remain visible until the next acceptance', async t => {
  const { ctx, a, outbound } = await setup(t)
  t.after(() => outbound.stop())
  for (const accepted of [liveReceipt, receipt({ ok: true, result: {
    messageId: 'message', warnings: ['recipient_delivery_held']
  } })]) {
    ctx.platform.run = async () => receipt({ result: { lifecycle: { action: 'rejected' } } }, 1)
    assert.equal(await outbound.send(a), 'refused')
    assert.equal(outbound.deliveryError(), 'refused')
    assert.equal(await outbound.send(a, () => false), 'refused')
    assert.equal(outbound.deliveryError(), 'refused')
    ctx.platform.run = async () => { throw Object.assign(new Error('private'), { code: 'orca_missing' }) }
    assert.equal(await outbound.send(a), 'orca_missing')
    assert.equal(outbound.deliveryError(), 'orca_missing')
    ctx.platform.run = async () => accepted
    await outbound.send(a)
    assert.equal(outbound.deliveryError(), null)
  }
})
