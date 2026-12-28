import { closeLocal } from './platform.mjs'

const versions = ['2025-11-25', '2025-06-18', '2025-03-26']
const maxBody = 112 * 1024
const reportedErrors = new Set([
  'ambiguous_session', 'repo_hidden', 'offline', 'invalid_identity', 'inactive_mode', 'delivery_paused', 'feedback_off', 'account_missing', 'account_frozen',
  'invalid_input', 'invalid_cursor', 'invalid_lease', 'stale_subscription', 'ambiguous_repo',
  'request_conflict', 'repo_unavailable', 'invalid_request', 'question_closed', 'question_owner', 'job_owner',
  'thread_busy', 'newer_activity',
  'playbook_required', 'playbook_exists', 'playbook_conflict', 'playbook_locked_during_job'
])
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)

function json(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(value))
}

function error(res, status, id, code, message) {
  json(res, status, { jsonrpc: '2.0', id, error: { code, message } })
}

function tooLarge(req, res) {
  res.writeHead(413, { connection: 'close' }).end()
  req.resume()
}

async function handle(req, res, address, info, tools) {
  if (req.headers.host !== address || req.headers.origin !== undefined) return res.writeHead(403).end()
  if (req.url !== '/mcp') return res.writeHead(404).end()
  if (req.method !== 'POST') return res.writeHead(405, { allow: 'POST' }).end()
  if (req.headers['mcp-protocol-version'] && !versions.includes(req.headers['mcp-protocol-version'])) {
    return res.writeHead(400).end()
  }
  if (req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
    return res.writeHead(415).end()
  }
  if (Number(req.headers['content-length']) > maxBody) return tooLarge(req, res)
  let size = 0
  const chunks = []
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > maxBody) return tooLarge(req, res)
    chunks.push(chunk)
  }
  let input
  try {
    input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size)))
  } catch {
    return error(res, 400, null, -32700, 'Parse error')
  }
  if (!object(input) || input.jsonrpc !== '2.0' || typeof input.method !== 'string' || !input.method ||
      (Object.hasOwn(input, 'params') && !object(input.params)) ||
      (Object.hasOwn(input, 'id') && typeof input.id !== 'string' && !Number.isSafeInteger(input.id))) {
    return error(res, 400, null, -32600, 'Invalid request')
  }
  const { method, id, params } = input
  if (id === undefined) return res.writeHead(202).end()
  let result
  if (method === 'initialize') {
    if (typeof params?.protocolVersion !== 'string') return error(res, 200, id, -32602, 'Invalid params')
    const protocolVersion = versions.includes(params.protocolVersion) ? params.protocolVersion : versions[0]
    result = { protocolVersion, serverInfo: info, capabilities: { tools: {} }, instructions: tools.instructions() }
  } else if (method === 'ping') {
    result = {}
  } else if (method === 'tools/list') {
    result = { tools: tools.list() }
  } else if (method === 'tools/call') {
    if (typeof params?.name !== 'string' || (params.arguments !== undefined && !object(params.arguments)) ||
        !tools.list().some(tool => tool.name === params.name)) {
      return error(res, 200, id, -32602, 'Invalid params')
    }
    try {
      const value = await tools.call(params.name, params.arguments ?? {})
      result = { content: [{ type: 'text', text: JSON.stringify(value) }] }
    } catch (cause) {
      const code = cause?.code ?? cause?.message
      if (code === 'invalid_input') return error(res, 200, id, -32602, 'Invalid params')
      const content = [{ type: 'text', text: reportedErrors.has(code) ? code : 'tool_failed' }]
      if (code === 'playbook_conflict' && cause.current) content.push({ type: 'text', text: JSON.stringify(cause.current) })
      if (reportedErrors.has(code) && cause.hint) content.push({ type: 'text', text: cause.hint })
      result = { isError: true, content }
    }
  } else {
    return error(res, 200, id, -32601, 'Method not found')
  }
  json(res, 200, { jsonrpc: '2.0', id, result })
}

export async function serve(manifest, tools, platform) {
  const entries = manifest.contributes?.mcpServers?.filter(server => server.name === 'github_wake')
  const url = entries?.[0]?.url
  const port = Number(typeof url === 'string' && /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/mcp$/.exec(url)?.[1])
  if (entries?.length !== 1 || !port || port > 65535) throw new Error('invalid_mcp_url')
  const address = port === 80 ? '127.0.0.1' : '127.0.0.1:' + port
  const info = { name: 'github_wake', version: manifest.version ?? '0.1.0' }
  const running = new Set()
  let stopping
  const server = await platform.listenLocal(port, (req, res) => {
    if (stopping) return res.writeHead(503).end()
    const task = handle(req, res, address, info, tools).catch(() => {
      if (!res.headersSent && !res.destroyed) error(res, 500, null, -32603, 'Internal error')
      else if (!res.writableEnded) res.destroy()
    }).finally(() => running.delete(task))
    running.add(task)
  })
  server.requestTimeout = 15_000
  server.headersTimeout = 15_000
  return {
    url,
    stop() {
      stopping ??= closeLocal(server).then(async () => { await Promise.allSettled(running) })
      return stopping
    }
  }
}
