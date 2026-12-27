import { echoKey, selfEchoes } from './echo.mjs'
import { recordEvent } from './events.mjs'
import { githubRetryAt, isRateLimited, rememberGithubWait } from './github.mjs'
import { isHidden } from './hidden.mjs'
import { ingest, timestamp } from './queue.mjs'
import { transaction } from './store.mjs'

const pending = new WeakMap()
const nextReconciliation = new WeakMap()

function eligibleJob(db, job) {
  if (!job || job.state !== 'tamam') return null
  const binding = db.prepare('SELECT 1 FROM scan WHERE account_id=? AND frozen=0').get(job.account_id)
  if (!binding || isHidden(db, job.account_id, job.repo_id)) return null
  const blocked = db.prepare(`
    SELECT 1 FROM jobs WHERE account_id=? AND thread_id=? AND (state NOT IN ('tamam','gizlendi') OR repo_id<>?) LIMIT 1
  `).get(job.account_id, job.thread_id, job.repo_id)
  if (blocked) return null
  const newest = db.prepare(`
    SELECT * FROM jobs WHERE account_id=? AND thread_id=? ORDER BY updated_at DESC LIMIT 1
  `).get(job.account_id, job.thread_id)
  return newest?.state === 'tamam' ? newest : null
}

function matchesId(value, id) {
  return (typeof value === 'string' || Number.isSafeInteger(value)) && String(value) === id
}

async function inspect(ctx, job, response) {
  if (response?.status === 404) return 'missing'
  const row = response?.data
  if (response?.status !== 200 || !matchesId(row?.id, job.thread_id) ||
      !matchesId(row?.repository?.id, job.repo_id)) return 'unknown'
  const at = timestamp(row.updated_at)
  if (!at || at < job.updated_at) return 'unknown'
  // Our own reply moves the thread too; like a scan, closing must not turn that echo into new work.
  let echo = false
  if (at > job.updated_at) {
    try {
      echo = (await selfEchoes(ctx, [row], job.account_id, ctx.signal)).has(echoKey(row))
    } catch {
      return 'unknown'
    }
  }
  if (at > job.updated_at && !echo) {
    try {
      ingest(ctx, [row])
      return 'advanced'
    } catch (error) {
      if (error.message === 'invalid_thread' || error.message === 'account_frozen') return 'unknown'
      throw error
    }
  }
  if (row.unread === false) return 'read'
  if (row.unread === true) return 'unread'
  return 'present'
}

async function runClose(ctx, job, mode) {
  const { db, api, settings, signal } = ctx
  const endpoint = '/notifications/threads/' + job.thread_id
  const saveClose = db.prepare('UPDATE jobs SET close_state=?, close_mode=?, close_ack=? WHERE job_id=?')
  function save(state, intent = job.close_mode, ack = job.close_ack) {
    if (state === 'confirmed') {
      db.prepare(`
        UPDATE jobs SET close_state='confirmed', close_mode=?,
          close_ack=CASE WHEN job_id=? THEN ? ELSE close_ack END
        WHERE account_id=? AND thread_id=? AND state='tamam'
          AND (job_id=? OR (updated_at<? AND close_state<>'confirmed'))
      `).run(intent, job.job_id, ack, job.account_id, job.thread_id, job.job_id, job.updated_at)
    } else {
      saveClose.run(state, intent, ack, job.job_id)
    }
  }

  function outcome(state, intent, ack, code) {
    return transaction(db, () => {
      save(state, intent, ack)
      const identity = { at: ctx.now(), job, targetId: job.finished_by }
      recordEvent(ctx, 'github_kapandi', { ...identity, detail: { mode: intent ?? mode, state } })
      if (code) recordEvent(ctx, 'hata', { ...identity, detail: { source: 'close', code } })
      return state
    })
  }

  async function session() {
    if (githubRetryAt(db) > ctx.now() || signal?.aborted) return 'unknown'
    let account
    try {
      account = await api.account(signal)
    } catch (error) {
      if ((error?.code ?? error?.message) === 'rate_limited') {
        rememberGithubWait(db, ctx.now(), error.headers ?? {}, true)
      }
      return 'unknown'
    }
    if (account !== job.account_id) return 'changed'
    return db.prepare('SELECT 1 FROM scan WHERE account_id=? AND frozen=0').get(account) ? 'match' : 'changed'
  }

  async function request(method) {
    if (githubRetryAt(db) > ctx.now() || signal?.aborted) return null
    let response
    try {
      response = await api.request(method, endpoint, {}, signal)
    } catch {
      return null
    }
    const headers = response?.headers ?? {}
    rememberGithubWait(db, ctx.now(), headers, isRateLimited(response?.status, headers))
    return response
  }

  const initial = await session()
  if (initial === 'changed') return job.close_state === 'uncertain' ? 'uncertain' : 'deferred'
  if (initial !== 'match') return outcome('uncertain', job.close_mode, job.close_ack, 'account_unverified')
  const before = await request('GET')
  const verified = await session()
  if (verified === 'changed') return job.close_state === 'uncertain' ? 'uncertain' : 'deferred'
  if (verified !== 'match') return outcome('uncertain', job.close_mode, job.close_ack, 'account_unverified')

  const observed = await inspect(ctx, job, before)
  if (observed === 'advanced') return outcome('deferred', null, 0)
  if (eligibleJob(db, job)?.job_id !== job.job_id) return 'deferred'
  if (job.close_state === 'uncertain' && job.close_mode === 'done') {
    // A GET does not reliably report the done flag. Reconcile an acknowledged DELETE only.
    return job.close_ack && observed !== 'unknown' ? outcome('confirmed', 'done', 1)
      : outcome('uncertain', 'done', job.close_ack, 'done_unconfirmed')
  }
  if (observed === 'missing' || observed === 'unknown' || (mode === 'read' && observed === 'present')) {
    // Preserve a null write intent so a failed preflight can still retry safely.
    return outcome('uncertain', job.close_mode, job.close_ack, 'thread_unverified')
  }
  if (mode === 'read' && observed === 'read') return outcome('confirmed', 'read', job.close_ack)
  if (settings.mode !== 'active' || settings.close !== mode || ctx.canDeliver?.() === false || signal?.aborted) {
    return 'deferred'
  }

  const recorded = transaction(db, () => {
    if (eligibleJob(db, job)?.job_id !== job.job_id) return false
    save('uncertain', mode, 0)
    recordEvent(ctx, 'github_kapanis_basladi', { job, targetId: job.finished_by, detail: { mode } })
    return true
  })
  if (!recorded) return 'deferred'
  const writing = await request(mode === 'read' ? 'PATCH' : 'DELETE')
  const ack = Number(writing?.status === (mode === 'read' ? 205 : 204))
  if (ack) save('uncertain', mode, ack)

  const after = await request('GET')
  if (await session() !== 'match') return outcome('uncertain', mode, ack, 'account_unverified')
  const result = await inspect(ctx, job, after)
  if (result === 'advanced') return outcome('deferred', null, 0)
  if (eligibleJob(db, job)?.job_id !== job.job_id) return outcome('deferred', null, 0)
  if (mode === 'read' && result === 'read') return outcome('confirmed', mode, ack)
  if (mode === 'done' && ack && result !== 'unknown') return outcome('confirmed', mode, ack)
  return outcome('uncertain', mode, ack, ack ? 'verification_failed' : 'write_unconfirmed')
}

export async function closeThread(ctx, jobId) {
  const { db, settings } = ctx
  const mode = settings.close
  if (settings.mode !== 'active' || ctx.canDeliver?.() === false ||
      (mode !== 'read' && mode !== 'done') || typeof jobId !== 'string') {
    return 'deferred'
  }
  const requested = db.prepare('SELECT * FROM jobs WHERE job_id=?').get(jobId)
  const job = eligibleJob(db, requested)
  if (!job || !/^[1-9]\d*$/.test(job.thread_id)) return 'deferred'
  if (job.close_state === 'confirmed' && (job.close_mode === mode || job.close_mode === 'done')) return 'confirmed'
  if (githubRetryAt(db) > ctx.now()) return job.close_state

  let threads = pending.get(db)
  if (!threads) {
    threads = new Map()
    pending.set(db, threads)
  }
  const operation = threads.get(job.thread_id)
  if (operation) {
    if (operation.jobId === job.job_id && operation.mode === mode) return operation.promise
    await operation.promise
    return closeThread(ctx, jobId)
  }
  const promise = Promise.resolve().then(() => runClose(ctx, job, mode)).finally(() => threads.delete(job.thread_id))
  threads.set(job.thread_id, { jobId: job.job_id, mode, promise })
  return promise
}

export async function reconcileClosures(ctx) {
  const { db } = ctx
  const now = ctx.now()
  if (!ctx.canDeliver() || pending.get(db)?.size || now < (nextReconciliation.get(db) ?? 0) ||
      now < githubRetryAt(db)) return
  const job = db.prepare(`
    SELECT j.job_id FROM jobs j JOIN scan s USING (account_id)
    WHERE s.frozen=0 AND j.state='tamam' AND j.close_state IN ('deferred', 'uncertain')
      AND NOT EXISTS (SELECT 1 FROM hidden_repos h WHERE h.account_id=j.account_id
        AND h.repo_id=j.repo_id AND h.unhidden_at IS NULL)
      AND NOT EXISTS (
        SELECT 1 FROM jobs o WHERE o.account_id=j.account_id AND o.thread_id=j.thread_id
          AND (o.state NOT IN ('tamam','gizlendi') OR o.repo_id<>j.repo_id OR o.updated_at>j.updated_at)
      )
    ORDER BY j.close_checked_at, j.updated_at, j.job_id LIMIT 1
  `).get()
  if (!job) return
  // One background attempt per minute. Rotate even when a result stays uncertain.
  nextReconciliation.set(db, now + 60_000)
  db.prepare('UPDATE jobs SET close_checked_at=? WHERE job_id=?').run(now, job.job_id)
  await closeThread(ctx, job.job_id)
}
