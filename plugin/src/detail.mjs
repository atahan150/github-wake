import { recordEvent } from './events.mjs'
import { requireLease } from './leases.mjs'
import { mergeOlder } from './ownership.mjs'
import { githubApiOrigin, subjectLocation, timestamp } from './queue.mjs'
import { transaction } from './store.mjs'

const eventLimit = 20
const safeId = value => Number.isSafeInteger(value) && value > 0 ? String(value)
  : typeof value === 'string' && /^[1-9]\d*$/.test(value) ? value : null

function belongsTo(url, paths) {
  if (typeof url !== 'string' || !url.startsWith(githubApiOrigin + '/')) return false
  const path = url.slice(githubApiOrigin.length).toLowerCase()
  return paths.some(candidate => candidate.toLowerCase() === path)
}

function nextEndpoint(link, path, alias) {
  if (!link) return null
  let next = null
  for (const entry of link.split(/,\s*(?=<)/)) {
    const match = /^\s*<([^<>]+)>\s*;\s*rel=(?:"([\w -]+)"|([\w-]+))\s*$/.exec(entry)
    if (!match) throw new Error('invalid_next')
    if (!(match[2] ?? match[3]).split(/ +/).includes('next')) continue
    const [url, query, extra] = match[1].split('?')
    if (next || extra !== undefined || !belongsTo(url, [path, alias]) ||
        !/^(?:page|per_page)=[1-9]\d*(?:&(?:page|per_page)=[1-9]\d*)?$/.test(query ?? '')) {
      throw new Error('invalid_next')
    }
    next = path + '?' + query
  }
  return next
}

export async function detail(ctx, input) {
  const { db, api, signal } = ctx
  const job = requireLease(ctx, input, { current: true })
  const lower = db.prepare(`
    SELECT coalesce(max(j.updated_at), s.installed_at) AS at FROM scan s LEFT JOIN jobs j
      ON j.account_id=s.account_id AND j.thread_id=? AND j.state='tamam'
        AND j.result IS NOT 'merged' AND j.updated_at<?
    WHERE s.account_id=?
  `).get(job.thread_id, job.updated_at, job.account_id).at
  const location = subjectLocation(job.repo, job.subject_type, job.subject_url)
  const summary = {
    repo: job.repo, subject_type: job.subject_type, reason: job.reason, updated_at: job.updated_at,
    title: job.title, subject_url: location ? githubApiOrigin + location.path : null
  }
  const pull = job.subject_type === 'PullRequest'
  const supported = pull || job.subject_type === 'Issue'
  let incomplete = supported && !location
  const events = new Map()

  async function read(fn) {
    let result
    try {
      result = await fn()
    } catch {
      incomplete = true
    }
    requireLease(ctx, input, { current: true })
    return result
  }

  if (supported && location) {
    const repository = await read(() => api.repo(job.repo, signal))
    const root = '/repos/' + repository?.full_name
    const alias = '/repositories/' + job.repo_id
    const issue = '/issues/' + location.number
    const pr = '/pulls/' + location.number
    const topicPath = pull ? pr : issue
    if (repository?.id !== job.repo_id) {
      summary.subject_url = null
      incomplete = true
    } else {
      summary.repo = repository.full_name
      summary.subject_url = githubApiOrigin + root + topicPath
      // gh may follow server redirects internally. Check returned resource identities before using their content.
      const get = path => read(() => api.request('GET', path, {}, signal))
      const topic = await get(root + topicPath)
      if (topic?.status !== 200 || safeId(topic.data?.number) !== location.number ||
          !belongsTo(topic.data?.url, [root + topicPath, alias + topicPath])) {
        incomplete = true
      } else {
        // Read now, so a thread closed after this version was recorded does not look open.
        const state = topic.data.merged === true ? 'merged' : topic.data.state
        if (['open', 'closed', 'merged'].includes(state)) summary.state = state
        const sources = [[issue + '/comments', issue, 'issue_url', 'issue_comment']]
        if (pull) sources.push(
          [pr + '/comments', pr, 'pull_request_url', 'review_comment'],
          [pr + '/reviews', pr, 'pull_request_url', 'review']
        )
        for (const [path, parent, urlField, type] of sources) {
          const visited = new Set()
          let endpoint = root + path + '?per_page=100'
          while (endpoint && !visited.has(endpoint)) {
            visited.add(endpoint)
            const page = await get(endpoint)
            if (page?.status !== 200 || !Array.isArray(page.data)) {
              incomplete = true
              break
            }
            for (const row of page.data) {
              if (type === 'review' && row?.state === 'PENDING' && !row.submitted_at) continue
              const id = safeId(row?.id)
              const at = timestamp(type === 'review' ? row?.submitted_at : row?.created_at)
              if (!id || !at || !belongsTo(row?.[urlField], [root + parent, alias + parent])) {
                incomplete = true
              } else if (at > lower && at <= job.updated_at) {
                const key = type + ':' + id
                events.set(key, { id: key, at, body: typeof row.body === 'string' ? row.body : '' })
              }
            }
            try {
              endpoint = nextEndpoint(page.headers?.link, root + path, alias + path)
            } catch {
              incomplete = true
              break
            }
          }
          if (visited.has(endpoint)) incomplete = true
        }
        const createdAt = timestamp(topic.data.created_at)
        if (!events.size || createdAt > lower) {
          if (createdAt && createdAt <= job.updated_at) {
            summary.opening = { at: createdAt, body: typeof topic.data.body === 'string' ? topic.data.body : '' }
          } else if (!events.size) {
            incomplete = true
          }
        }
      }
    }
  }

  const ordered = [...events.values()].sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id))
  let start = 0
  if (input.cursor != null) {
    const index = ordered.findIndex(event => event.id === input.cursor)
    if (index < 0) throw new Error('invalid_cursor')
    start = index + 1
  }
  const page = ordered.slice(start, start + eventLimit)
  const isLast = start + page.length === ordered.length
  transaction(db, () => {
    requireLease(ctx, input, { current: true })
    db.prepare('UPDATE jobs SET detail_opened=1 WHERE job_id=?').run(job.job_id)
    if (!incomplete && isLast) mergeOlder(ctx, job, lower, input.target_id)
    if (incomplete) recordEvent(ctx, 'hata', {
      job, targetId: input.target_id, detail: { source: 'gh', code: 'detail_incomplete' }
    })
  })
  return { summary, supported, events: page, incomplete,
    next_cursor: isLast ? null : page.at(-1).id }
}
