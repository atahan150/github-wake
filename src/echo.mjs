import { recordEvent } from './events.mjs'
import { isGithubRepo, isRateLimited, rememberGithubWait } from './github.mjs'
import { unclaimed } from './ownership.mjs'
import { subjectLocation, timestamp } from './queue.mjs'
import { activeAccount, transaction } from './store.mjs'

// GitHub moves a thread's updated_at when the account itself acts on it. Such an update is an echo of our own
// activity, not new work. Any doubt (lookup failure, someone else's activity, an unknown event) keeps the job.
const window = 60_000
const skew = 5_000
const limit = 2000
const tailPages = 3
const checked = new WeakMap()

function commentPath(thread) {
  const repo = thread?.repository?.full_name
  const url = thread?.subject?.latest_comment_url
  if (typeof repo !== 'string' || typeof url !== 'string') return null
  const match = /^https:\/\/api\.github\.com(\/repos\/([A-Za-z0-9-]+\/[A-Za-z0-9_.-]+)\/(?:issues|pulls)\/comments\/[1-9]\d*)$/.exec(url)
  return match && isGithubRepo(match[2]) && match[2].toLowerCase() === repo.toLowerCase() ? match[1] : null
}

function timelinePath(thread) {
  const repo = thread?.repository?.full_name
  const location = subjectLocation(repo, thread?.subject?.type, thread?.subject?.url)
  const supported = thread?.subject?.type === 'Issue' || thread?.subject?.type === 'PullRequest'
  return location && supported && isGithubRepo(repo)
    ? '/repos/' + repo + '/issues/' + location.number + '/timeline?per_page=100' : null
}

// Returns null when there is nothing to check, otherwise the time its latest known job covers.
function newSince(db, account, thread) {
  const updated = timestamp(thread?.updated_at)
  const id = thread?.id
  if (!updated || !(Number.isSafeInteger(id) && id > 0 || typeof id === 'string' && /^[1-9]\d*$/.test(id))) return null
  if (updated <= activeAccount(db).installed_at) return null
  const hidden = db.prepare('SELECT unhidden_at FROM hidden_repos WHERE account_id=? AND repo_id=?')
    .get(account, String(thread.repository?.id))
  if (hidden && (!hidden.unhidden_at || updated <= hidden.unhidden_at)) return null
  const prev = db.prepare(`
    SELECT updated_at FROM jobs WHERE account_id=? AND thread_id=? ORDER BY updated_at DESC LIMIT 1
  `).get(account, String(id))
  if (prev && prev.updated_at >= updated) return null
  // Work the agent has not claimed yet must also show what the account did in the meantime, so nothing is skipped.
  const waiting = db.prepare(`SELECT 1 FROM jobs j WHERE account_id=? AND thread_id=? AND ${unclaimed} LIMIT 1`)
    .get(account, String(id))
  return waiting ? null : { job: prev?.updated_at ?? null }
}

// Only the creation time counts: an edit of an older own comment is not an echo of a new reply.
function ownRecent(data, account, updated) {
  if (String(data?.user?.id ?? '') !== account) return false
  const written = Date.parse(timestamp(data.created_at) ?? '')
  const gap = Date.parse(updated) - written
  return Number.isFinite(gap) && gap >= -skew && gap <= window
}

// Kinds whose actor is known to be the person who acted. Any other kind counts as doubt.
const actions = new Set([
  'assigned', 'unassigned', 'labeled', 'unlabeled', 'milestoned', 'demilestoned', 'renamed', 'locked', 'unlocked',
  'closed', 'reopened', 'merged', 'ready_for_review', 'convert_to_draft', 'review_requested', 'review_request_removed',
  'review_dismissed', 'head_ref_deleted', 'head_ref_restored', 'head_ref_force_pushed', 'base_ref_changed',
  'referenced', 'cross-referenced', 'pinned', 'unpinned', 'commented', 'reviewed', 'line-commented', 'commit-commented',
  'added_to_project_v2', 'removed_from_project_v2', 'project_v2_item_status_changed'
])
const boardMoves = new Set(['added_to_project_v2', 'removed_from_project_v2', 'project_v2_item_status_changed'])
const comments = new Set(['commented', 'line-commented', 'commit-commented'])

// One timeline entry can carry several line comments, and each kind names its author and time differently.
function activity(event) {
  const rows = event?.event === 'line-commented' || event?.event === 'commit-commented' ? event.comments : [event]
  if (!Array.isArray(rows) || !rows.length) return [{}]
  return rows.map(row => {
    const at = timestamp(row?.created_at ?? row?.submitted_at ?? row?.committer?.date)
    const edited = comments.has(event?.event) ? timestamp(row?.updated_at) : null
    return { kind: event?.event, type: row?.actor?.type, at, changed: edited > at ? edited : at,
      actors: [row?.user?.id, row?.actor?.id].filter(id => id != null).map(String) }
  })
}

function isNeutral({ kind, type, actors }, account) {
  // These name the person mentioned or subscribed, not the one who acted. Being mentioned ourselves is news.
  if (kind === 'subscribed') return true
  if (kind === 'mentioned') return actors.length > 0 && !actors.includes(account)
  return boardMoves.has(kind) && type === 'Bot'
}

function onlyOwn(events, account, since, updated) {
  let own = false
  for (const event of events) {
    // Only its author sees a review that has not been submitted.
    if (event?.event === 'reviewed' && event.state === 'pending' && !event.submitted_at) continue
    for (const entry of activity(event)) {
      if (!entry.at) return false
      if (entry.changed <= since || isNeutral(entry, account)) continue
      if (!actions.has(entry.kind) || !entry.actors.length || entry.actors.some(id => id !== account)) return false
      const gap = Date.parse(updated) - Date.parse(entry.at)
      own ||= gap >= -skew && gap <= window
    }
  }
  return own
}

// The timeline starts with the oldest event, so a long one is read from its last page back to the latest job.
async function readTimeline(get, path, since) {
  const { data: first, headers } = await get(path)
  const hasNext = fields => Boolean(fields?.link?.includes('rel="next"'))
  const last = Number(/<[^<>]*[?&]page=([1-9]\d*)[^<>]*>;\s*rel="last"/.exec(headers?.link ?? '')?.[1] ?? 1)
  if (last === 1) return hasNext(headers) ? null : first
  const events = []
  for (let page = last; page > 1 && page > last - tailPages; page--) {
    const { data, headers: fields } = await get(path + '&page=' + page)
    if (!Array.isArray(data) || (page === last && hasNext(fields))) return null
    events.unshift(...data)
    // Commits carry their own date, and an old line comment thread can hold a new reply. Neither ends the search.
    if (data.some(event => event?.event !== 'committed' && activity(event).every(({ at }) => at && at <= since))) return events
  }
  return last <= tailPages + 1 && Array.isArray(first) ? [...first, ...events] : null
}

// Replies to line comments may be missing from the timeline, so a pull request's newest ones are read as well.
async function onlyOwnLines(get, thread, account, since) {
  if (thread.subject.type !== 'PullRequest') return true
  const { number } = subjectLocation(thread.repository.full_name, 'PullRequest', thread.subject.url)
  const { data } = await get('/repos/' + thread.repository.full_name + '/pulls/' + number +
    '/comments?sort=updated&direction=desc&per_page=100')
  if (!Array.isArray(data)) return false
  const changed = row => timestamp(row?.updated_at ?? row?.created_at)
  const recent = data.filter(row => !changed(row) || changed(row) > since)
  return recent.length < 100 && recent.every(row => changed(row) && String(row.user?.id ?? '') === account)
}

export async function selfEchoes(ctx, threads, account, signal) {
  const { db, api } = ctx
  let cache = checked.get(db)
  if (!cache) checked.set(db, cache = new Map())
  const skip = new Set()
  let limited = false

  async function get(path) {
    signal?.throwIfAborted()
    const response = await api.request('GET', path, {}, signal)
    if (isRateLimited(response.status, response.headers ?? {})) {
      rememberGithubWait(db, ctx.now(), response.headers ?? {}, true)
      limited = true
    }
    if (response.status !== 200) throw new Error('echo_unverified')
    return response
  }

  for (const thread of threads) {
    const known = newSince(db, account, thread)
    if (!known) continue
    // The timeline does not say who opened a thread, so without an earlier job only the latest comment counts.
    const path = known.job ? timelinePath(thread) : commentPath(thread)
    if (!path) continue
    const key = echoKey(thread)
    // Times have one second precision, so another latest comment within it asks for a new check.
    const version = key + ' ' + (thread.subject?.latest_comment_url ?? '')
    const updated = timestamp(thread.updated_at)
    let echo = cache.get(version)
    if (echo === undefined) {
      try {
        if (known.job) {
          const events = await readTimeline(get, path, known.job)
          echo = Array.isArray(events) && onlyOwn(events, account, known.job, updated) &&
            await onlyOwnLines(get, thread, account, known.job)
        } else {
          echo = ownRecent((await get(path)).data, account, updated)
        }
      } catch (cause) {
        if (signal?.aborted) throw cause
        if (limited) break
        continue
      }
      // A scan and a closure can check the same echo at once; only the first records it.
      const recorded = cache.get(version) === true
      if (cache.size >= limit) cache.delete(cache.keys().next().value)
      cache.set(version, echo)
      if (echo && !recorded) {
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
