export function ghResponse(status, { headers = {}, body, eol = '\n', exit = Number(status >= 300) } = {}) {
  const fields = Object.entries(headers).map(([name, value]) => name + ': ' + value)
  return {
    exit,
    stdout: ['HTTP/2.0 ' + status, ...fields, '', body ?? ''].join(eol),
    stderr: exit ? 'private diagnostic' : ''
  }
}

export function apiResponse(data, status = 200, headers = {}) {
  return { status, headers, data }
}
import assert from 'node:assert/strict'
import { closeLocal } from '../../plugin/src/platform.mjs'
import { loopbackRequest } from '../support.mjs'


const repoPath = '/repos/org/example'
const issuePath = repoPath + '/issues/7'
export const flowThreadPath = '/notifications/threads/21'
const issueUrl = 'https://api.github.com' + issuePath

export async function flowGithub(t, local) {
  let latest = null
  let duringWrite = null
  let unrelated = null
  const events = []
  const calls = []
  const unexpected = []
  function update(at, { unread = false, body = 'Synthetic comment' } = {}) {
    events.push({ id: events.length + 1, issue_url: issueUrl, created_at: at, body })
    latest = { id: '21', updated_at: at, unread, reason: 'mention',
      repository: { id: 31, full_name: 'org/example' },
      subject: { type: 'Issue', title: 'Flow issue', url: issueUrl } }
    unrelated ??= { ...latest, id: '99', repository: { id: 32, full_name: 'org/unowned' },
      subject: { type: 'Release', title: 'Unsubscribed work', url: null } }
  }
  const server = await local.listenLocal(0, (req, res) => {
    const method = req.method
    const endpoint = new URL(req.url, 'http://127.0.0.1')
    const path = endpoint.pathname
    const at = latest?.updated_at ?? null
    calls.push({ method, path, version: at })
    const answer = data => res.writeHead(200, {
      'content-type': 'application/json', 'x-poll-interval': '60'
    }).end(JSON.stringify(data))
    if (method === 'GET') {
      if (path === '/user') return answer({ id: 11 })
      if (path === '/notifications' && endpoint.searchParams.get('all') === 'true' && endpoint.searchParams.has('since')) {
        return answer([latest, unrelated].filter(Boolean))
      }
      if (path === repoPath) return answer({ id: 31, full_name: 'org/example' })
      if (path === issuePath) return answer({ number: 7, url: issueUrl, created_at: events[0]?.created_at, body: 'Opening' })
      if (path === issuePath + '/comments' && endpoint.searchParams.get('per_page') === '100') return answer(events)
      if (path === issuePath + '/timeline') {
        return answer(events.map(row => ({ ...row, event: 'commented', user: { id: 12 }, actor: { id: 12, type: 'User' } })))
      }
      if (path === flowThreadPath) return latest ? answer(latest) : res.writeHead(404).end()
    }
    if ((method === 'PATCH' || method === 'DELETE') && path === flowThreadPath && latest) {
      if (duringWrite) {
        update(duringWrite)
        duringWrite = null
      } else if (method === 'DELETE') {
        latest = null
      } else {
        latest = { ...latest, unread: false }
      }
      return res.writeHead(method === 'PATCH' ? 205 : 204).end()
    }
    unexpected.push(method + ' ' + req.url)
    return res.writeHead(404).end()
  })
  t.after(() => closeLocal(server))
  const port = server.address().port
  return {
    update, race: at => { duringWrite = at }, calls, unexpected,
    writes: () => calls.filter(call => call.method !== 'GET'),
    async run(args, signal) {
      const [command, endpoint, hostOption, host, methodOption, method, include, ...rest] = args
      assert.deepEqual([command, hostOption, host, methodOption, include], ['api', '--hostname', 'github.com', '--method', '--include'])
      assert.match(endpoint, /^\/(?!\/)/)
      assert.equal(rest.length % 2, 0)
      const headers = {}
      for (let i = 0; i < rest.length; i += 2) {
        assert.equal(rest[i], '-H')
        const split = rest[i + 1].indexOf(': ')
        assert.ok(split > 0)
        headers[rest[i + 1].slice(0, split)] = rest[i + 1].slice(split + 2)
      }
      const response = await loopbackRequest(port, { path: endpoint, method, headers, signal })
      return ghResponse(response.status, { headers: response.headers, body: response.text })
    }
  }
}
