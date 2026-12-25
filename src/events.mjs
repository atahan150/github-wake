import { isGithubRepo } from './github.mjs'
import { onCommit } from './store.mjs'

const days30 = 30 * 86_400_000
const maxEvents = 20_000
const opaque = value => typeof value === 'string' && /^[a-z0-9_-]{1,128}$/i.test(value) ? value : null
const publicEvent = row => ({ ...row, detail: JSON.parse(row.detail) })
export const eventTime = at => new Date(at).toISOString()

// Details are assembled from fixed codes and numbers at each call site.
export function recordEvent(ctx, type, {
  at = ctx.now(), job, targetId, wakeId, questionId, detail = {}
} = {}) {
  const { db } = ctx
  if (!db.isTransaction) throw new Error('transaction_required')
  const target = targetId ? db.prepare('SELECT provider FROM targets WHERE target_id=?').get(targetId) : null
  const repo = isGithubRepo(job?.repo) && job.repo.length <= 180 ? job.repo : null
  const row = db.prepare(`
    INSERT INTO events (at_ms, type, job_id, thread_id, repo, target_id, provider, wake_id, question_id, detail)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *
  `).get(at, type, opaque(job?.job_id), opaque(job?.thread_id), repo, opaque(targetId),
    opaque(target?.provider), opaque(wakeId), opaque(questionId), JSON.stringify(detail))
  if (ctx.logEvent) {
    const line = JSON.stringify({ ...publicEvent(row), time: eventTime(at) })
    onCommit(db, () => {
      try { ctx.logEvent(line) } catch {
        // An unavailable console cannot undo a committed SQLite transaction.
      }
    })
  }
}

export function durations(job, at) {
  const elapsed = since => Number.isFinite(since) ? Math.max(0, at - since) / 1_000 : null
  return { github_seconds: elapsed(Date.parse(job.updated_at)), local_seconds: elapsed(job.recorded_at) }
}

export function pruneEvents(db, now) {
  db.prepare('DELETE FROM events WHERE at_ms<?').run(now - days30)
  const boundary = db.prepare('SELECT at_ms, id FROM events ORDER BY at_ms DESC, id DESC LIMIT 1 OFFSET ?')
    .get(maxEvents - 1)
  if (boundary) db.prepare('DELETE FROM events WHERE (at_ms, id)<(?, ?)').run(boundary.at_ms, boundary.id)
}

export function hasRecentError(db, now) {
  const { found } = db.prepare(`
    SELECT EXISTS (SELECT 1 FROM events WHERE type='hata' AND at_ms>? AND at_ms<=?) AS found
  `).get(now - 3_600_000, now)
  return Boolean(found)
}

export function recentEvents(db, { repos, showScans = true, errorsOnly = false } = {}) {
  const scope = repos == null ? null : JSON.stringify(repos)
  return db.prepare(`
    SELECT * FROM events e WHERE (? IS NULL OR e.repo COLLATE NOCASE IN (SELECT value FROM json_each(?)))
      AND NOT EXISTS (SELECT 1 FROM hidden_repos h JOIN scan USING(account_id)
        WHERE h.repo=e.repo AND h.unhidden_at IS NULL)
      AND (? OR type<>'tarama_tamamlandi')
      AND (NOT ? OR type IN ('hata', 'uyandirma_basarisiz'))
    ORDER BY at_ms DESC, id DESC LIMIT 50
  `).all(scope, scope, Number(showScans), Number(errorsOnly)).map(publicEvent)
}

export function eventStatus(db, jobId) {
  const scan = db.prepare('SELECT last_success FROM scan').get()
  const wake = db.prepare(`
    SELECT at_ms FROM events WHERE job_id=? AND type='uyandirma_gonderildi'
    ORDER BY at_ms DESC, id DESC LIMIT 1
  `).get(jobId)
  const global = db.prepare(`
    SELECT id, at_ms, detail FROM events WHERE job_id IS NULL AND type='hata' AND target_id IS NULL
    ORDER BY at_ms DESC, id DESC LIMIT 1
  `).get()
  const jobError = db.prepare(`
    SELECT id, at_ms, detail FROM events WHERE job_id=? AND type='hata' ORDER BY at_ms DESC, id DESC LIMIT 1
  `).get(jobId)
  const latest = [jobError, global].filter(Boolean).sort((a, b) => b.at_ms - a.at_ms || b.id - a.id)[0]
  return {
    last_scan: scan?.last_success ?? null, last_wake: wake ? eventTime(wake.at_ms) : null,
    last_error: latest ? { time: eventTime(latest.at_ms), ...JSON.parse(latest.detail) } : null
  }
}
