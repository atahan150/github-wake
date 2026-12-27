import { recordEvent } from './events.mjs'
import { isGithubRepo, isRateLimited, rememberGithubWait } from './github.mjs'
import { timestamp } from './queue.mjs'
import { activeAccount, transaction } from './store.mjs'

// GitHub moves a thread's updated_at when the account itself comments. Such an update is an echo of
// our own reply, not new work. Any doubt (lookup failure, other author, older comment) keeps the job.
const window = 60_000
const skew = 5_000
const limit = 2000
const checked = new WeakMap()

function commentPath(thread) {
  const repo = thread?.repository?.full_name
  const url = thread?.subject?.latest_comment_url
  if (typeof repo !== 'string' || typeof url !== 'string') return null
  const match = /^https:\/\/api\.github\.com(\/repos\/([A-Za-z0-9-]+\/[A-Za-z0-9_.-]+)\/(?:issues|pulls)\/comments\/[1-9]\d*)$/.exec(url)
  return match && isGithubRepo(match[2]) && match[2].toLowerCase() === repo.toLowerCase() ? match[1] : null
}

function isNew(db, account, thread) {
  const updated = timestamp(thread?.updated_at)
  const id = thread?.id
  if (!updated || !(Number.isSafeInteger(id) && id > 0 || typeof id === 'string' && /^[1-9]\d*$/.test(id))) return false
  if (updated <= activeAccount(db).installed_at) return false
  const hidden = db.prepare('SELECT unhidden_at FROM hidden_repos WHERE account_id=? AND repo_id=?')
    .get(account, String(thread.repository?.id))
  if (hidden && (!hidden.unhidden_at || updated <= hidden.unhidden_at)) return false
  const prev = db.prepare(`
    SELECT updated_at FROM jobs WHERE account_id=? AND thread_id=? ORDER BY updated_at DESC LIMIT 1
  `).get(account, String(id))
  return !prev || prev.updated_at < updated
}

// Only the creation time counts: an edit of an older own comment is not an echo of a new reply.
function ownRecent(data, account, updated) {
  if (String(data?.user?.id ?? '') !== account) return false
  const written = Date.parse(timestamp(data.created_at) ?? '')
  const gap = Date.parse(updated) - written
  return Number.isFinite(gap) && gap >= -skew && gap <= window
}

export async function selfEchoes(ctx, threads, account, signal) {
  const { db, api } = ctx
  let cache = checked.get(db)
  if (!cache) checked.set(db, cache = new Map())
  const skip = new Set()
  for (const thread of threads) {
    const path = commentPath(thread)
    if (!path || !isNew(db, account, thread)) continue
    const key = echoKey(thread)
    let echo = cache.get(key)
    if (echo === undefined) {
      signal?.throwIfAborted()
      try {
        const { status, headers, data } = await api.request('GET', path, {}, signal)
        if (isRateLimited(status, headers ?? {})) {
          rememberGithubWait(db, ctx.now(), headers ?? {}, true)
          break
        }
        echo = status === 200 && ownRecent(data, account, timestamp(thread.updated_at))
      } catch (cause) {
        if (signal?.aborted) throw cause
        continue
      }
      // A scan and a closure can check the same echo at once; only the first records it.
      const known = cache.get(key) === true
      if (cache.size >= limit) cache.delete(cache.keys().next().value)
      cache.set(key, echo)
      if (echo && !known) {
        const job = { thread_id: String(thread.id), repo: thread.repository.full_name }
        transaction(db, () => recordEvent(ctx, 'kendi_yorumu', { at: ctx.now(), job }))
      }
    }
    if (echo) skip.add(key)
  }
  return skip
}

export function echoKey(thread) {
  return String(thread?.id) + '@' + timestamp(thread?.updated_at)
}
