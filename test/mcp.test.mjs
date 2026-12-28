import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { request } from 'node:http'
import { connect } from 'node:net'
import { once } from 'node:events'
import { test } from 'node:test'
import { instructions } from '../plugin/src/instructions.mjs'
import { serve } from '../plugin/src/mcp.mjs'
import { platform } from '../plugin/src/platform.mjs'
import { bindAccount } from '../plugin/src/store.mjs'
import { tools } from '../plugin/src/tools.mjs'
import { fixture } from './support.mjs'
import { choosePort, manifest } from '../scripts/manifest.mjs'

const base = JSON.parse(readFileSync(new URL('../plugin/orca-plugin.json', import.meta.url), 'utf8'))
const local = platform({ env: {} })
const rpc = (method, params, id = 1) => ({ jsonrpc: '2.0', id, method, params })
const tool = { name: 'status', inputSchema: { type: 'object' } }

function send(url, body, { method = 'POST', headers = {} } = {}) {
  const content = typeof body === 'string' ? body : JSON.stringify(body)
  return new Promise((resolve, reject) => {
    const req = request(url, { method, headers: { 'content-type': 'application/json',
      'content-length': Buffer.byteLength(content), accept: 'application/json, text/event-stream', ...headers } }, res => {
      let raw = ''
      res.setEncoding('utf8')
      res.on('data', chunk => { raw += chunk })
      res.on('end', () => resolve({ status: res.statusCode, body: raw ? JSON.parse(raw) : null }))
      res.on('error', reject)
    })
    req.on('error', reject)
    req.end(content)
  })
}

async function mount(t, name) {
  const port = await choosePort(local, 0)
  const calls = []
  const server = await serve(manifest(base, port), {
    list: () => [tool],
    instructions: () => instructions('en'),
    async call(method, input) {
      calls.push([method, input])
      if (input.code) throw Object.assign(new Error(), { code: input.code })
      if (input.fail) throw new Error('private failure detail')
      return { name, ...input }
    }
  }, local)
  t.after(() => server.stop())
  return { ...server, port, calls }
}

test('local_only: two manifests discover and call only the tools listening on their ports', async t => {
  const first = await mount(t, 'first')
  const second = await mount(t, 'second')
  assert.notEqual(first.port, second.port)
  assert.equal(base.contributes.mcpServers[0].name, 'github_wake')
  for (const [listener, name] of [[first, 'first'], [second, 'second']]) {
    const init = await send(listener.url, rpc('initialize', { protocolVersion: '2025-03-26' }))
    assert.equal(init.body.result.protocolVersion, '2025-03-26')
    assert.equal(init.body.result.serverInfo.name, 'github_wake')
    assert.deepEqual(init.body.result.capabilities, { tools: {} })
    const initialized = await send(listener.url, { jsonrpc: '2.0', method: 'notifications/initialized' })
    assert.deepEqual(initialized, { status: 202, body: null })
    assert.deepEqual((await send(listener.url, rpc('tools/list'))).body.result.tools, [tool])
    const called = await send(listener.url, rpc('tools/call', { name: 'status', arguments: { job_id: 'example' } }, 'call'))
    assert.equal(called.body.id, 'call')
    assert.deepEqual(JSON.parse(called.body.result.content[0].text), { name, job_id: 'example' })
    assert.deepEqual(listener.calls, [['status', { job_id: 'example' }]])
  }
})

test('initialize_instructions: sends the agent instructions in the current settings language', async t => {
  const ctx = fixture(t)
  const port = await choosePort(local, 0)
  const server = await serve(manifest(base, port), tools(ctx), local)
  t.after(() => server.stop())
  for (const locale of ['en', 'tr']) {
    ctx.settings.locale = locale
    const response = await send(server.url, rpc('initialize', { protocolVersion: '2025-03-26' }))
    assert.equal(response.body.result.instructions, instructions(locale))
  }
})

test('local_only: rejects foreign origins and hosts, malformed RPC and oversized bodies', async t => {
  const server = await mount(t, 'first')
  const list = rpc('tools/list')
  assert.equal((await send(server.url, list, { headers: { origin: 'https://outside.example' } })).status, 403)
  assert.equal((await send(server.url, list, { headers: { host: 'outside.example' } })).status, 403)
  assert.equal((await send(server.url, list, { method: 'GET' })).status, 405)
  assert.equal((await send(server.url + '/other', list)).status, 404)
  assert.equal((await send(server.url, '{')).body.error.code, -32700)
  assert.equal((await send(server.url, [list])).body.error.code, -32600)
  assert.equal((await send(server.url, list, { headers: { 'mcp-protocol-version': 'unknown' } })).status, 400)
  assert.equal((await send(server.url, 'x'.repeat(128_000))).status, 413)
  assert.equal((await send(server.url, rpc('unknown'))).body.error.code, -32601)
  assert.equal((await send(server.url, rpc('tools/call', { name: 'unknown' }))).body.error.code, -32602)
  const result = await send(server.url, rpc('tools/call', { name: 'status', arguments: { fail: true } }))
  assert.equal(result.body.result.isError, true)
  assert.doesNotMatch(JSON.stringify(result.body), /private failure detail/)
})

test('local_only: refuses an occupied port and closes incomplete connections on stop', async t => {
  const server = await mount(t, 'example')
  const occupied = manifest(base, server.port)
  const fakeTools = { list: () => [] }
  await assert.rejects(choosePort(local, server.port), { code: 'port_in_use' })
  await assert.rejects(serve(occupied, fakeTools, local), { code: 'port_in_use' })
  assert.throws(() => manifest(base, 0), /invalid_port/)
  const socket = connect(server.port, '127.0.0.1')
  t.after(() => socket.destroy())
  await once(socket, 'connect')
  socket.write('POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:' + server.port +
    '\r\nContent-Type: application/json\r\nContent-Length: 40\r\n\r\n{')
  socket.on('error', error => assert.equal(error.code, 'ECONNRESET'))
  const closed = new Promise(resolve => socket.once('close', resolve))
  await server.stop()
  await closed
  assert.equal(await choosePort(local, server.port), server.port)
})

test('book_wire: carries conflict details and allows 8000 JSON-escaped Unicode characters', async t => {
  const ctx = fixture(t)
  bindAccount(ctx.db, '11', ctx.now())
  ctx.settings.mode = 'active'
  ctx.host.call = async method => ({
    'workspace.list': { workspaces: [{ id: 'w', hostId: 'local' }], truncated: false },
    'terminal.list': { terminals: [{ id: 'term_a' }], truncated: false },
    'agents.list': { agents: [{ terminalId: 'term_a', agent: 'codex', sessionId: 'session', state: 'done' }] }
  })[method]
  ctx.api.repo = async full_name => ({ id: '31', full_name })
  const service = tools(ctx)
  const { target_id } = await service.call('whoami', { terminal_handle: 'term_a' })
  ctx.db.prepare("INSERT INTO subscriptions VALUES ('11', '31', 'org/example', ?, 1, '[]', '[]')").run(target_id)
  const port = await choosePort(local, 0)
  const server = await serve(manifest(base, port), service, local)
  t.after(() => server.stop())
  const args = { target_id, repo: 'org/example', request_id: 'write', base_version: 1, text: 'An example owner playbook.' }
  const tool = (name, input) => rpc('tools/call', { name, arguments: input })
  const checkConflict = async current => {
    const result = (await send(server.url, tool('playbook_set', args))).body.result
    assert.equal(result?.isError, true)
    assert.equal(result.content[0].text, 'playbook_conflict')
    assert.deepEqual(JSON.parse(result.content[1].text), current)
  }
  await checkConflict({ version: 0, text: null })
  const encoded = JSON.stringify(tool('playbook_set', { ...args, base_version: 0, text: '🌿'.repeat(8000) }))
    .replaceAll('🌿', '\\ud83c\\udf3f')
  const saved = (await send(server.url, encoded)).body.result
  assert.deepEqual(JSON.parse(saved.content[0].text), { version: 1 })
  assert.deepEqual(await service.call('playbook_set', { ...args, request_id: 'second' }), { version: 2 })
  args.request_id = 'conflict'
  await checkConflict({ version: 2, text: args.text })
  const duplicate = (await send(server.url, tool('subscribe', { target_id, repo: args.repo,
    request_id: 'subscribe', playbook: args.text }))).body.result
  assert.equal(duplicate.content[0].text, 'playbook_exists')
  assert.match(duplicate.content[1].text, /playbook_set/)
  assert.equal((await send(server.url, 'x'.repeat(128_000))).status, 413)
})

test('reported_session_and_repo_errors', async t => {
  fixture(t)
  const server = await mount(t, 'errors')
  for (const code of ['ambiguous_session', 'repo_hidden', 'delivery_paused', 'feedback_off', 'thread_busy', 'newer_activity']) {
    const { body } = await send(server.url, rpc('tools/call', { name: 'status', arguments: { code } }))
    assert.equal(body.result.isError, true)
    assert.ok(body.result.content[0].text.includes(code))
  }
})
