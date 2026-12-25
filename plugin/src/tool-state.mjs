import { eventStatus } from './events.mjs'
import { requireLease } from './leases.mjs'
import { activeAccount } from './store.mjs'

export function listScope(ctx, name, input) {
  const { account_id: account } = activeAccount(ctx.db)
  const repo = input.repo?.toLowerCase() ?? null
  const owners = ctx.db.prepare(`
    SELECT repo_id, generation FROM subscriptions
    WHERE account_id=? AND target_id=? AND (? IS NULL OR repo=?) ORDER BY repo_id
  `).all(account, input.target_id, repo, repo)
  return JSON.stringify([name, input.target_id, repo, owners.map(row => [row.repo_id, row.generation])])
}

export function unwrapCursor(db, cursor, scope) {
  if (cursor == null) return null
  const cursorRow = db.prepare('SELECT anchor FROM tool_cursors WHERE cursor_id=? AND scope=?').get(cursor, scope)
  if (!cursorRow) throw new Error('invalid_cursor')
  return cursorRow.anchor
}

export function wrapCursor(ctx, page, scope) {
  if (page.next_cursor == null) return page
  const cursor = ctx.id()
  ctx.db.prepare('INSERT INTO tool_cursors(cursor_id, scope, anchor) VALUES (?, ?, ?)')
    .run(cursor, scope, page.next_cursor)
  return { ...page, next_cursor: cursor }
}

export function jobStatus(ctx, { target_id: targetId, job_id: id, include_events }) {
  const { db } = ctx
  const { account_id: account } = activeAccount(db)
  const job = db.prepare('SELECT * FROM jobs WHERE account_id=? AND job_id=?').get(account, id)
  if (!job) throw new Error('job_owner')
  if (job.state === 'gizlendi' && db.prepare('SELECT 1 FROM targets WHERE target_id=?').get(targetId)) {
    return { job_id: id, state: job.state, question: null }
  }
  const question = db.prepare(`
    SELECT q.question_id, q.target_id, q.delivered FROM questions q JOIN jobs j USING(job_id)
    WHERE job_id=? AND q.resumed_by IS NULL AND j.state='soru_bekliyor'
  `).get(id)
  let allowed
  if (question) {
    allowed = question.target_id === targetId
  } else if (job.state === 'isleniyor') {
    try {
      requireLease(ctx, { target_id: targetId, job_id: id, lease_id: job.lease_id }, { current: false })
      allowed = true
    } catch (error) {
      if (error.message !== 'invalid_lease' && error.message !== 'stale_subscription') throw error
    }
  } else {
    allowed = job.finished_by === targetId || db.prepare(`
      SELECT 1 FROM subscriptions WHERE account_id=? AND repo_id=? AND target_id=?
        AND (reasons='[]' OR ? IN (SELECT value FROM json_each(reasons)))
        AND (subject_types='[]' OR ? IN (SELECT value FROM json_each(subject_types)))
    `).get(account, job.repo_id, targetId, job.reason, job.subject_type)
  }
  if (!allowed) throw new Error('job_owner')
  return {
    job_id: id, state: job.state, result: job.result, github_close: job.close_state,
    expires_at: job.expires_at,
    question: question ? { question_id: question.question_id, notified: Boolean(question.delivered) } : null,
    ...(include_events && { events: eventStatus(db, id) })
  }
}

export function replay(db, name, input, fingerprint) {
  const row = db.prepare('SELECT * FROM tool_requests WHERE target_id=? AND request_id=?')
    .get(input.target_id, input.request_id)
  if (!row) return null
  if (row.fingerprint !== fingerprint) throw new Error('request_conflict')
  const response = JSON.parse(row.response)
  if (name !== 'finish') return response
  // Older stored finish responses may include retired settings.
  const { job_id, result, github_close } = response
  return { job_id, result, github_close }
}
