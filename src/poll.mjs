import { selfEchoes } from './echo.mjs'
import { pruneEvents, recordEvent } from './events.mjs'
import { githubRetryAt, isRateLimited, rememberGithubWait, seconds } from './github.mjs'
import { ingest } from './queue.mjs'
import { bindAccount, transaction } from './store.mjs'

const minInterval = 60_000
const scans = new WeakMap()
const knownErrors = new Set([
  'account_frozen', 'account_unavailable', 'gh_missing', 'gh_failed',
  'invalid_json', 'invalid_next', 'invalid_not_modified', 'invalid_response', 'invalid_thread',
  'notification_access', 'notification_failed', 'output_limit', 'rate_limited', 'timeout'
])

function nextPage(link) {
  if (!link) return null
  let next = null
  for (const entry of link.split(/,\s*(?=<)/)) {
    const match = /^\s*<([^<>]+)>\s*;\s*rel=(?:"([\w -]+)"|([\w-]+))\s*$/.exec(entry)
    if (!match) throw new Error('invalid_next')
    if (!(match[2] ?? match[3]).split(/ +/).includes('next')) continue
    const endpoint = /^https:\/\/api\.github\.com(\/notifications\?[^\s\p{Cc}#{}\\]+)$/u.exec(match[1])?.[1]
    if (!endpoint || next) throw new Error('invalid_next')
    next = endpoint
  }
  return next
}

function getScan(db) {
  return db.prepare('SELECT * FROM scan').get()
}

async function runPoll(ctx, signal, fallback) {
  const { db, api } = ctx
  const started = ctx.now()
  let scan = getScan(db)
  const timing = scan ?? fallback
  const retryAt = githubRetryAt(db)
  if (started < retryAt) return { added: 0, next_at: Math.max(retryAt, timing.next_at), error: 'rate_limited' }
  if (started < timing.next_at) {
    return { added: 0, next_at: timing.next_at, ...(timing.error && { error: timing.error }) }
  }

  let added = 0
  let interval = minInterval
  let nextAt = timing.next_at
  let source = 'gh'
  try {
    signal?.throwIfAborted()
    const account = await api.account(signal)
    source = 'scan'
    signal?.throwIfAborted()
    const { frozen } = bindAccount(db, account, started)
    scan = getScan(db)
    if (frozen) throw new Error('account_frozen')

    const since = new Date(Date.parse(scan.last_success ?? scan.installed_at) - 120_000).toISOString()
    let endpoint = '/notifications?' + new URLSearchParams({ all: 'true', since })
    db.exec('UPDATE scan SET incomplete=1')
    const visited = new Set()
    const validator = db.prepare('SELECT * FROM validators WHERE account_id=? AND url=?')
    const remember = db.prepare(`
      INSERT INTO validators(account_id, url, etag, last_modified, next_url) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(account_id, url) DO UPDATE SET
        etag=excluded.etag, last_modified=excluded.last_modified, next_url=excluded.next_url
    `)
    const saveNext = db.prepare('UPDATE scan SET next_at=?')

    while (endpoint) {
      signal?.throwIfAborted()
      if (githubRetryAt(db) > ctx.now()) throw new Error('rate_limited')
      if (visited.has(endpoint)) throw new Error('invalid_next')
      visited.add(endpoint)
      const cached = scan.incomplete ? null : validator.get(account, endpoint)
      const conditional = cached?.etag ? { 'If-None-Match': cached.etag }
        : cached?.last_modified ? { 'If-Modified-Since': cached.last_modified } : {}

      source = 'gh'
      const { status, headers, data } = await api.request('GET', endpoint, conditional, signal)
      source = 'scan'
      const received = ctx.now()
      const rateLimited = isRateLimited(status, headers)
      interval = Math.max(interval, seconds(headers['x-poll-interval']))
      const serverDelay = rememberGithubWait(db, received, headers, rateLimited)
      nextAt = Math.max(nextAt, received + Math.max(interval, serverDelay))
      saveNext.run(nextAt)
      signal?.throwIfAborted()

      if (status === 304) {
        if (!cached?.etag && !cached?.last_modified) throw new Error('invalid_not_modified')
        endpoint = cached.next_url
        continue
      }
      if (rateLimited) throw new Error('rate_limited')
      if (status === 401 || status === 403) throw new Error('notification_access')
      if (status !== 200) throw new Error('notification_failed')
      if (!Array.isArray(data)) throw new Error('invalid_response')
      const next = nextPage(headers.link)
      const skip = await selfEchoes(ctx, data, account, signal)
      added += ingest(ctx, data, skip).length
      remember.run(account, endpoint, headers.etag || null, headers['last-modified'] || null, next)
      endpoint = next
    }

    transaction(db, () => {
      db.prepare(`
        DELETE FROM validators WHERE account_id=? AND url NOT IN (SELECT value FROM json_each(?))
      `).run(account, JSON.stringify([...visited]))
      db.prepare('UPDATE scan SET last_success=?, incomplete=0, error=NULL, failures=0')
        .run(new Date(started).toISOString())
      const at = ctx.now()
      recordEvent(ctx, 'tarama_tamamlandi', { at, detail: { added } })
      pruneEvents(db, at)
    })
    return { added, next_at: nextAt }
  } catch (cause) {
    const code = cause?.code ?? cause?.message
    const now = ctx.now()
    const serverDelay = code === 'rate_limited' ? rememberGithubWait(db, now, cause.headers ?? {}, true) : 0
    if (signal?.aborted || code === 'cancelled') {
      if (serverDelay > 0) {
        nextAt = Math.max(nextAt, now + serverDelay)
        if (scan) db.prepare('UPDATE scan SET next_at=?').run(nextAt)
        else fallback.next_at = nextAt
      }
      return { added, next_at: nextAt, error: 'cancelled' }
    }
    const error = knownErrors.has(code) ? code : 'poll_failed'
    const failures = (scan?.failures ?? fallback.failures) + 1
    const delay = Math.min(900_000, minInterval * 2 ** (failures - 1))
    nextAt = Math.max(nextAt, githubRetryAt(db), now + Math.max(interval, delay, serverDelay))
    transaction(db, () => {
      if (scan && error === 'rate_limited') {
        db.prepare('UPDATE scan SET github_retry_at=max(github_retry_at, ?)').run(nextAt)
      }
      if (scan) db.prepare('UPDATE scan SET next_at=?, error=?, failures=?').run(nextAt, error, failures)
      recordEvent(ctx, 'hata', { at: now, detail: { source, code: error } })
      pruneEvents(db, now)
    })
    if (!scan) Object.assign(fallback, { next_at: nextAt, error, failures })
    return { added, next_at: nextAt, error }
  }
}

export function poll(ctx, signal) {
  const { db } = ctx
  let scan = scans.get(db)
  if (!scan) {
    scan = { next_at: 0, failures: 0 }
    scans.set(db, scan)
  }
  scan.pending ??= Promise.resolve().then(() => runPoll(ctx, signal, scan)).finally(() => {
    delete scan.pending
  })
  return scan.pending
}
