import { durations, recordEvent } from './events.mjs'
import { eligible } from './ownership.mjs'
import { transaction } from './store.mjs'
import { current } from './targets.mjs'

const idleInterval = 2_000
const mergeWindow = 5_000
const hour = 3_600_000
const reviewDelay = 600_000
const isRefused = receipt => receipt === 'refused' || receipt === 'orca_missing'

function ready(ctx, targetId) {
  const { db, settings } = ctx
  if (settings.mode !== 'active' || ctx.canDeliver?.() === false ||
      !db.prepare('SELECT 1 FROM scan WHERE frozen=0').get()) return []
  if (db.prepare('SELECT 1 FROM wake_groups WHERE target_id=?').get(targetId)) return []
  if (db.prepare(`SELECT 1 FROM questions q JOIN jobs j USING(job_id)
    WHERE q.target_id=? AND q.resumed_by IS NULL AND j.state='soru_bekliyor'`).get(targetId)) return []
  const { n } = db.prepare('SELECT count(*) AS n FROM wake_attempts WHERE target_id=? AND sent_at>?')
    .get(targetId, ctx.now() - hour)
  const limit = settings.wake_limit === 'none' ? Infinity : Number(settings.wake_limit ?? 10)
  return n < limit ? eligible(ctx, targetId) : []
}

function reserve(ctx, targetId) {
  const { db } = ctx
  return transaction(db, () => {
    const jobs = ready(ctx, targetId)
    if (!jobs.length) return null
    const id = ctx.id()
    const now = ctx.now()
    // If the worker stops after handing the message off, the next worker must not send again.
    db.prepare("INSERT INTO wake_groups VALUES (?, ?, 'uncertain', ?)").run(id, targetId, now + reviewDelay)
    db.prepare('DELETE FROM wake_attempts WHERE target_id=? AND sent_at<=?').run(targetId, now - hour)
    db.prepare('INSERT INTO wake_attempts VALUES (?, ?, ?)').run(id, targetId, now)
    const attach = db.prepare('INSERT INTO wake_jobs VALUES (?, ?, ?)')
    for (const job of jobs) attach.run(id, job.job_id, job.generation)
    return id
  })
}

function wakeJobs(db, id) {
  return db.prepare(`
    SELECT j.* FROM jobs j JOIN wake_jobs w USING (job_id) WHERE w.wake_id=? ORDER BY j.updated_at, j.job_id
  `).all(id)
}

function markSent(ctx, id, targetId) {
  const { db } = ctx
  return transaction(db, () => {
    const jobs = wakeJobs(db, id)
    if (!jobs.length) return jobs
    const at = ctx.now()
    db.prepare('UPDATE wake_attempts SET sent_at=? WHERE wake_id=?').run(at, id)
    for (const job of jobs) {
      recordEvent(ctx, 'uyandirma_gonderildi', { at, job, targetId, wakeId: id, detail: durations(job, at) })
    }
    return jobs
  })
}

function record(ctx, id, targetId, jobs, receipt) {
  const { db } = ctx
  const accepted = receipt === 'accepted' || receipt === 'held'
  const rejected = isRefused(receipt)
  const deliveryUnknown = receipt === 'delivery_unknown'
  const type = deliveryUnknown ? 'uyandirma_belirsiz' : accepted ? 'uyandirma_kabul' : 'uyandirma_basarisiz'
  return transaction(db, () => {
    const at = ctx.now()
    for (const job of jobs) {
      const identity = { at, job, targetId, wakeId: id }
      recordEvent(ctx, type, { ...identity, detail: { receipt } })
      if (!accepted && !deliveryUnknown) {
        recordEvent(ctx, 'hata', { ...identity, detail: { source: 'send', code: receipt } })
      }
    }
    if (rejected) db.prepare('DELETE FROM wake_attempts WHERE wake_id=?').run(id)
    if (!db.prepare('SELECT 1 FROM wake_groups WHERE wake_id=? AND target_id=?').get(id, targetId)) return false
    if (rejected) {
      db.prepare('DELETE FROM wake_groups WHERE wake_id=?').run(id)
    } else if (accepted) {
      db.prepare('UPDATE wake_groups SET state=?, review_at=NULL WHERE wake_id=?').run(receipt, id)
      db.prepare(`
        UPDATE jobs SET state='teslim_edildi' WHERE state='bekliyor' AND EXISTS (
          SELECT 1 FROM wake_jobs w JOIN subscriptions s
            ON s.account_id=jobs.account_id AND s.repo_id=jobs.repo_id AND s.generation=w.generation
          WHERE w.wake_id=? AND w.job_id=jobs.job_id AND s.target_id=?
        )
      `).run(id, targetId)
    }
    return true
  })
}

async function idle(ctx, targetId) {
  try {
    const target = await current(ctx, targetId)
    return target.state === 'done' ? target : null
  } catch (error) {
    if (error.code === 'ambiguous_session') {
      transaction(ctx.db, () => {
        const recent = ctx.db.prepare(`
          SELECT 1 FROM events WHERE type='hata' AND target_id=? AND at_ms>?
            AND json_extract(detail,'$.code')='ambiguous_session'
        `).get(targetId, ctx.now() - reviewDelay)
        if (!recent) recordEvent(ctx, 'hata', { targetId, detail: { code: error.code } })
      })
      return null
    }
    if (error.code === 'offline') return null
    throw error
  }
}

export function wake(ctx, sender, clock) {
  const windows = new Map()
  const refused = new Map()
  let cancelled = false

  function remove(targetId) {
    windows.get(targetId)?.cancelTimer()
    windows.delete(targetId)
  }

  async function send(targetId, window) {
    const target = await idle(ctx, targetId)
    if (cancelled || windows.get(targetId) !== window) return
    remove(targetId)
    if (!target) return
    if (!window.sampled || target.state_started_at !== window.sampled.state_started_at) return evaluate(targetId)

    const id = reserve(ctx, targetId)
    if (!id) return
    let submitted = []
    let receipt
    try {
      receipt = await sender.send(target, () => {
        if (cancelled) return false
        submitted = markSent(ctx, id, targetId)
        return submitted.length > 0
      })
    } catch {
      receipt = 'uncertain'
    }
    if (cancelled) return
    if (!submitted.length) receipt = 'refused'
    else if (!['accepted', 'held', 'refused', 'orca_missing', 'delivery_unknown'].includes(receipt)) receipt = 'uncertain'
    if (!record(ctx, id, targetId, submitted, receipt)) return
    if (!isRefused(receipt)) return
    refused.set(targetId, target.state_started_at)
    const after = await idle(ctx, targetId)
    if (!after || after.state_started_at !== target.state_started_at) refused.delete(targetId)
  }

  async function sample(targetId, window) {
    const target = await idle(ctx, targetId)
    if (cancelled || windows.get(targetId) !== window) return
    if (!target) return remove(targetId)
    window.sampled = target
    window.cancelTimer = clock.after(idleInterval, () => send(targetId, window))
  }

  async function evaluate(targetId, reportedState) {
    const becameBusy = reportedState && reportedState !== 'done'
    if (becameBusy) refused.delete(targetId)
    if (cancelled || !ready(ctx, targetId).length) return remove(targetId)
    const existing = windows.get(targetId)
    if (existing) {
      if (existing.sampled && (becameBusy || !await idle(ctx, targetId))) existing.sampled = null
      return
    }
    if (refused.has(targetId)) {
      const after = await idle(ctx, targetId)
      if (after && after.state_started_at === refused.get(targetId)) return
      refused.delete(targetId)
    }
    if (cancelled || windows.has(targetId)) return
    const window = { sampled: null }
    window.cancelTimer = clock.after(mergeWindow - idleInterval, () => sample(targetId, window))
    windows.set(targetId, window)
  }

  function cancel() {
    cancelled = true
    for (const targetId of windows.keys()) remove(targetId)
  }

  return { evaluate, cancel }
}
