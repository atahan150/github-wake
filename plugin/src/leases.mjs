import { durations, recordEvent } from './events.mjs'
import { eligible } from './ownership.mjs'
import { safeSubjectUrl } from './queue.mjs'
import { activeAccount, commitMutation, transaction } from './store.mjs'

const leaseTime = 600_000
const results = new Set(['completed', 'queued', 'no_op'])
export const clearLease = 'lease_id=NULL, lease_target_id=NULL, lease_generation=NULL, expires_at=NULL, lease_question_id=NULL'

export function grantLease(ctx, jobId, targetId, generation, questionId = null) {
  return { ...ctx.db.prepare(`
    UPDATE jobs SET state='isleniyor', lease_id=?, lease_target_id=?, lease_generation=?,
      expires_at=?, lease_question_id=?, release_reason=NULL WHERE job_id=? RETURNING *
  `).get(ctx.id(), targetId, generation, ctx.now() + leaseTime, questionId, jobId) }
}

export function recoverExpired(db, account, now) {
  const rows = db.prepare(`
    UPDATE jobs SET state=CASE detail_opened WHEN 1 THEN 'inceleme' ELSE 'bekliyor' END,
      release_reason=CASE detail_opened WHEN 1 THEN 'lease_expired' ELSE NULL END, ${clearLease}
    WHERE account_id=? AND state='isleniyor' AND expires_at<=? RETURNING state
  `).all(account, now)
  const review = rows.filter(row => row.state === 'inceleme').length
  return { requeued: rows.length - review, review }
}

export function recover(ctx) {
  const { db } = ctx
  return transaction(db, () => recoverExpired(db, activeAccount(db).account_id, ctx.now()))
}

function cursorJob(db, account, targetId, repo, cursor) {
  if (cursor == null) return null
  if (typeof cursor !== 'string' || !cursor) throw new Error('invalid_cursor')
  const row = db.prepare(`
    SELECT j.updated_at, j.job_id FROM jobs j JOIN subscriptions s USING (account_id, repo_id)
    WHERE j.account_id=? AND j.job_id=? AND s.target_id=? AND (? IS NULL OR s.repo=?)
  `).get(account, cursor, targetId, repo, repo)
  if (!row) throw new Error('invalid_cursor')
  return row
}

// Older waiting versions of a claimed thread end here. detail() skips them when it sets its window,
// so the claimed job still shows everything they announced.
function mergeOlder(ctx, older, targetId, at) {
  const close = ctx.db.prepare("UPDATE jobs SET state='tamam', result='merged', finished_by=? WHERE job_id=?")
  for (const job of older) {
    close.run(targetId, job.job_id)
    recordEvent(ctx, 'is_birlesti', { at, job, targetId })
  }
}

export function take(ctx, { target_id: targetId, repo = null, limit = 10, cursor = null }) {
  if (ctx.settings.mode !== 'active') throw new Error('inactive_mode')
  if (typeof targetId !== 'string' || !targetId) throw new Error('invalid_target')
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new Error('invalid_limit')
  const { db } = ctx
  return commitMutation(ctx, () => {
    const { account_id: account } = activeAccount(db)
    const now = ctx.now()
    const after = cursorJob(db, account, targetId, repo, cursor)
    recoverExpired(db, account, now)
    const waiting = eligible(ctx, targetId, repo)
    const threads = Map.groupBy(waiting, job => job.thread_id)
    const jobs = []
    let nextCursor = null
    for (const job of waiting) {
      const versions = threads.get(job.thread_id)
      if (job !== versions.at(-1)) continue
      if (after && (job.updated_at < after.updated_at ||
          (job.updated_at === after.updated_at && job.job_id <= after.job_id))) continue
      if (jobs.length === limit) {
        nextCursor = jobs.at(-1).job_id
        break
      }
      mergeOlder(ctx, versions.slice(0, -1), targetId, now)
      const acquired = grantLease(ctx, job.job_id, targetId, job.generation)
      recordEvent(ctx, 'is_alindi', { at: now, job: acquired, targetId, detail: durations(acquired, now) })
      acquired.subject_url = safeSubjectUrl(acquired.repo, acquired.subject_type, acquired.subject_url)
      acquired.reasons = [...new Set(versions.map(version => version.reason))]
      jobs.push(acquired)
    }
    // A warning also ends when its work was held before the claim. Left open, it would silence the agent.
    if (jobs.length || !eligible(ctx, targetId).length) {
      db.prepare(`
        UPDATE jobs SET state='bekliyor' WHERE state='teslim_edildi' AND job_id IN (
          SELECT job_id FROM wake_jobs JOIN wake_groups USING (wake_id) WHERE target_id=?
        )
      `).run(targetId)
      db.prepare('DELETE FROM wake_groups WHERE target_id=?').run(targetId)
    }
    return { jobs, next_cursor: nextCursor }
  })
}

export function requireLease(ctx, input, { current = false } = {}) {
  const { db } = ctx
  const { target_id: targetId, job_id: jobId, lease_id: leaseId } = input
  if (![targetId, jobId, leaseId].every(value => typeof value === 'string' && value)) {
    throw new Error('invalid_lease')
  }
  const { account_id: account } = activeAccount(db)
  const row = db.prepare(`
    SELECT * FROM jobs WHERE account_id=? AND job_id=? AND state='isleniyor'
      AND lease_id=? AND lease_target_id=? AND expires_at>?
  `).get(account, jobId, leaseId, targetId, ctx.now())
  if (!row) throw new Error('invalid_lease')
  if (current) {
    const sub = db.prepare('SELECT target_id, generation FROM subscriptions WHERE account_id=? AND repo_id=?')
      .get(account, row.repo_id)
    if (!sub || sub.generation !== row.lease_generation || (!row.lease_question_id && sub.target_id !== targetId)) {
      throw new Error('stale_subscription')
    }
  }
  return row
}

export function renew(ctx, input) {
  const { db } = ctx
  return commitMutation(ctx, () => {
    const job = requireLease(ctx, input, { current: true })
    const expiresAt = ctx.now() + leaseTime
    db.prepare('UPDATE jobs SET expires_at=? WHERE job_id=?').run(expiresAt, job.job_id)
    return expiresAt
  })
}

export function release(ctx, input) {
  const { db } = ctx
  const { reason } = input
  if (typeof reason !== 'string' || !reason.trim() || reason.length > 1024) throw new Error('invalid_reason')
  return commitMutation(ctx, () => {
    const job = requireLease(ctx, input, { current: true })
    const state = job.detail_opened ? 'inceleme' : 'bekliyor'
    db.prepare(`UPDATE jobs SET state=?, release_reason=?, ${clearLease} WHERE job_id=?`)
      .run(state, reason, job.job_id)
    return state
  })
}

export function finishLocal(ctx, input) {
  const { db } = ctx
  const { result, note = null } = input
  if (!results.has(result)) throw new Error('invalid_result')
  if (note !== null && (typeof note !== 'string' || note.length > 1024)) throw new Error('invalid_note')
  return commitMutation(ctx, () => {
    const job = requireLease(ctx, input)
    const finished = db.prepare(`
      UPDATE jobs SET state='tamam', result=?, note=?, finished_by=?, ${clearLease} WHERE job_id=? RETURNING *
    `).get(result, note, input.target_id, job.job_id)
    const at = ctx.now()
    recordEvent(ctx, 'is_bitti', { at, job, targetId: input.target_id, detail: { result, ...durations(job, at) } })
    return { ...finished }
  })
}
