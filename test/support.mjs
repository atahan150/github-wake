import { mkdtempSync, rmSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore } from '../plugin/src/store.mjs'

function clock() {
  let time = Date.parse('2026-01-01T10:00:00Z')
  const timers = new Set()
  function due(end) {
    const next = [...timers].sort((a, b) => a.at - b.at)[0]
    if (!next || next.at > end) return null
    timers.delete(next)
    time = next.at
    return next
  }
  return {
    now: () => time,
    after(ms, fn) {
      const timer = { at: time + ms, fn }
      timers.add(timer)
      return () => timers.delete(timer)
    },
    advance(ms) {
      const end = time + ms
      for (let next; (next = due(end));) next.fn()
      time = end
    },
    async advanceAsync(ms) {
      const end = time + ms
      for (let next; (next = due(end));) await next.fn()
      time = end
    }
  }
}

function strictFake(name) {
  return new Proxy({}, {
    get(target, key) {
      if (Object.hasOwn(target, key)) return target[key]
      throw new Error('unexpected ' + name + '.' + String(key))
    }
  })
}

export function fixture(t) {
  let id = 0
  const dir = mkdtempSync(join(tmpdir(), 'github-wake-'))
  const previous = process.env.GITHUB_WAKE_DATA_DIR
  process.env.GITHUB_WAKE_DATA_DIR = dir
  t.after(() => {
    if (previous === undefined) delete process.env.GITHUB_WAKE_DATA_DIR
    else process.env.GITHUB_WAKE_DATA_DIR = previous
  })
  const timer = clock()
  const ctx = {
    path: join(dir, 'test.sqlite'), now: timer.now, clock: timer, id: () => String(++id),
    api: strictFake('api'), host: strictFake('host'), platform: strictFake('platform'),
    settings: { mode: 'observe', close: 'read', locale: 'en' },
    reopen() {
      if (ctx.db?.isOpen) ctx.db.close()
      ctx.db = openStore(ctx.path)
    }
  }
  t.after(() => {
    if (ctx.db?.isOpen) ctx.db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  ctx.reopen()
  return ctx
}

export function thread(updated_at, overrides = {}) {
  return {
    id: '21', updated_at, unread: true, last_read_at: null, reason: 'mention',
    repository: { id: 31, full_name: 'org/example' },
    subject: {
      type: 'PullRequest', title: 'Example',
      url: 'https://api.github.com/repos/org/example/pulls/7'
    },
    ...overrides
  }
}

export function loopbackRequest(port, { path, method, headers, signal }, body) {
  return new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port, path, method, headers, signal, agent: false }, res => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', chunk => { text += chunk })
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }))
      res.on('error', reject)
    })
    req.on('error', reject)
    req.end(body)
  })
}

export const samplePlaybook = 'Triage new notifications using the owner’s instructions.'

export function initialBook(ctx, targetId) {
  ctx.db.prepare(`
    INSERT OR IGNORE INTO targets VALUES (?, 'workspace', ?, 'codex', ?)
  `).run(targetId, 'term_' + targetId, 'session-' + targetId)
  return { playbook: samplePlaybook }
}
