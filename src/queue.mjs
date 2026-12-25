import { recordEvent } from './events.mjs'
import { recordRouting } from './ownership.mjs'
import { activeAccount, transaction } from './store.mjs'

function identifier(value) {
  if (Number.isSafeInteger(value) && value > 0) return String(value)
  if (typeof value === 'string' && /^[1-9]\d*$/.test(value)) return value
  throw new Error('invalid_thread')
}

// Fixed-width UTC timestamps sort identically in JavaScript and SQLite.
export function timestamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value)) {
    return null
  }
  const time = Date.parse(value)
  if (!Number.isFinite(time)) return null
  const iso = new Date(time).toISOString()
  return iso.slice(0, 19) === value.slice(0, 19) ? iso : null
}

export const githubApiOrigin = 'https://api.github.com'
const subjectPaths = new Map([['Issue', 'issues'], ['PullRequest', 'pulls'], ['Release', 'releases']])

export function subjectLocation(repo, type, url) {
  const section = subjectPaths.get(type)
  if (!section || typeof repo !== 'string' || typeof url !== 'string') return null
  const match = /^https:\/\/api\.github\.com\/repos\/([A-Za-z0-9-]+)\/([A-Za-z0-9_.-]+)\/([a-z]+)\/([1-9]\d*)$/.exec(url)
  if (!match || ['.', '..'].includes(match[2]) || match[3] !== section ||
      (match[1] + '/' + match[2]).toLowerCase() !== repo.toLowerCase()) return null
  return { number: match[4], path: '/repos/' + repo + '/' + section + '/' + match[4] }
}

export function safeSubjectUrl(repo, type, url) {
  const location = subjectLocation(repo, type, url)
  return location ? githubApiOrigin + location.path : null
}

export function ingest(ctx, threads, skip = new Set()) {
  const { db } = ctx
  return transaction(db, () => {
    const { account_id, installed_at } = activeAccount(db)
    const latest = db.prepare(`
      SELECT job_id, updated_at, unread, last_read_at FROM jobs
      WHERE account_id=? AND thread_id=? ORDER BY updated_at DESC LIMIT 1
    `)
    const observe = db.prepare('UPDATE jobs SET unread=?, last_read_at=? WHERE job_id=?')
    const insert = db.prepare(`
      INSERT INTO jobs(job_id, account_id, thread_id, updated_at, repo_id, repo, reason,
                       subject_type, subject_url, title, unread, last_read_at, recorded_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *
    `)
    const hidden = db.prepare('SELECT unhidden_at FROM hidden_repos WHERE account_id=? AND repo_id=?')
    const created = []
    for (const thread of threads) {
      const updated = timestamp(thread?.updated_at)
      if (!updated) throw new Error('invalid_thread')
      if (updated <= installed_at) continue
      const threadId = identifier(thread.id)
      const visibility = hidden.get(account_id, String(thread.repository?.id))
      if (visibility && (!visibility.unhidden_at || updated <= visibility.unhidden_at)) continue
      const prev = latest.get(account_id, threadId)
      if (prev && prev.updated_at > updated) continue
      if (skip.has(threadId + '@' + updated)) continue

      const unread = typeof thread.unread === 'boolean' ? Number(thread.unread) : null
      const readAt = timestamp(thread.last_read_at)
      if (prev?.updated_at === updated) {
        if (prev.unread !== unread || prev.last_read_at !== readAt) {
          observe.run(unread, readAt, prev.job_id)
        }
        continue
      }

      const { repository, subject, reason } = thread
      const repoId = identifier(repository?.id)
      if (![repository.full_name, subject?.type, reason].every(v => typeof v === 'string' && v)) {
        throw new Error('invalid_thread')
      }
      const title = typeof subject.title === 'string' ? subject.title.slice(0, 256) : ''
      const url = safeSubjectUrl(repository.full_name, subject.type, subject.url)
      const at = ctx.now()
      const job = { ...insert.get(ctx.id(), account_id, threadId, updated, repoId,
        repository.full_name, reason, subject.type, url, title, unread, readAt, at) }
      recordEvent(ctx, 'bildirim_geldi', { at, job })
      recordRouting(ctx, job, at)
      created.push(job)
    }
    return created
  })
}
