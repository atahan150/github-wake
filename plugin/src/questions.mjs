import { recordEvent } from './events.mjs'
import { text } from './i18n.mjs'
import { clearLease, grantLease, recoverExpired, requireLease } from './leases.mjs'
import { eligible } from './ownership.mjs'
import { activeAccount, commitMutation, transaction } from './store.mjs'
import { current } from './targets.mjs'

function validText(value, limit) {
  return typeof value === 'string' && value.length <= limit && value.trim().length > 0
}

export function ask(ctx, input) {
  const { db } = ctx
  const { target_id: target, job_id: jobId, lease_id: leaseId, request_id: request, question } = input
  if (!validText(question, 512) || !validText(request, 128)) throw new Error('invalid_question')
  return commitMutation(ctx, () => {
    const { account_id: account } = activeAccount(db)
    const replay = db.prepare(`
      SELECT * FROM questions WHERE account_id=? AND asked_by=? AND ask_request_id=?
    `).get(account, target, request)
    if (replay) {
      if (replay.job_id !== jobId || replay.asked_lease_id !== leaseId || replay.question !== question) {
        throw new Error('request_conflict')
      }
      return replay.question_id
    }

    const job = requireLease(ctx, input)
    const id = ctx.id()
    db.prepare(`
      INSERT INTO questions(question_id, account_id, job_id, target_id, question, asked_by, ask_request_id, asked_lease_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, account, jobId, target, question, target, request, leaseId)
    db.prepare(`UPDATE jobs SET state='soru_bekliyor', ${clearLease} WHERE job_id=?`).run(jobId)
    recordEvent(ctx, 'soru_soruldu', { job, targetId: target, questionId: id })
    return id
  })
}

function openQuestion(db, account, id) {
  const row = db.prepare(`
    SELECT q.*, j.repo_id, j.thread_id FROM questions q JOIN jobs j USING (job_id)
    WHERE q.account_id=? AND q.question_id=? AND q.resumed_by IS NULL AND j.state='soru_bekliyor'
  `).get(account, id)
  if (!row) throw new Error('question_closed')
  return row
}

// Work the holder cannot take (filtered, another subscriber's, behind a review) must not block the answer.
function requireFreeThread(ctx, account, target, threadId) {
  const { db, settings } = ctx
  const refuse = code => { throw Object.assign(new Error(code), { hint: text(settings.locale, code + '_hint') }) }
  recoverExpired(db, account, ctx.now())
  if (db.prepare("SELECT 1 FROM jobs WHERE account_id=? AND thread_id=? AND state='isleniyor'")
    .get(account, threadId)) refuse('thread_busy')
  if (eligible(ctx, target).some(job => job.thread_id === threadId)) refuse('newer_activity')
}

export async function resume(ctx, input) {
  const { db } = ctx
  const { target_id: target, question_id: id, request_id: request, answer_ref: answer } = input
  if (!validText(id, 128) || !validText(answer, 512) || !validText(request, 128)) throw new Error('invalid_answer')
  await current(ctx, target)
  return commitMutation(ctx, () => {
    const { account_id: account } = activeAccount(db)
    const replay = db.prepare(`
      SELECT * FROM questions WHERE account_id=? AND resumed_by=? AND resume_request_id=?
    `).get(account, target, request)
    if (replay) {
      if (replay.question_id !== id || replay.answer_ref !== answer) throw new Error('request_conflict')
      return { job_id: replay.job_id, lease_id: replay.resume_lease_id, expires_at: replay.resume_expires_at }
    }
    if (ctx.settings.mode !== 'active') throw new Error('inactive_mode')
    const question = openQuestion(db, account, id)
    if (question.target_id !== target) throw new Error('question_owner')
    requireFreeThread(ctx, account, target, question.thread_id)
    const subscription = db.prepare('SELECT generation FROM subscriptions WHERE account_id=? AND repo_id=?')
      .get(account, question.repo_id)
    const job = grantLease(ctx, question.job_id, target, subscription?.generation ?? null, id)
    const { job_id, lease_id, expires_at } = job
    db.prepare(`
      UPDATE questions SET resumed_by=?, resume_request_id=?, answer_ref=?, resume_lease_id=?, resume_expires_at=?
      WHERE question_id=?
    `).run(target, request, answer, lease_id, expires_at, id)
    recordEvent(ctx, 'cevaplandi', { job, targetId: target, questionId: id })
    return { job_id, lease_id, expires_at }
  })
}

export async function transferQuestion(ctx, id, target) {
  await current(ctx, target)
  return transaction(ctx.db, () => {
    const { db } = ctx
    const { account_id: account } = activeAccount(db)
    openQuestion(db, account, id)
    db.prepare('UPDATE questions SET target_id=? WHERE question_id=?').run(target, id)
    return target
  })
}

export async function notify(ctx, id) {
  const { db } = ctx
  const attempt = db.prepare(`
    UPDATE questions SET notified_at=? WHERE question_id=? AND notified_at IS NULL AND resumed_by IS NULL
  `).run(ctx.now(), id)
  if (!attempt.changes) {
    return Boolean(db.prepare('SELECT delivered FROM questions WHERE question_id=?').get(id)?.delivered)
  }
  try {
    const notice = await ctx.host.call('notifications.show', { title: text(ctx.settings.locale, 'question_notice') })
    if (notice?.delivered !== true) return false
  } catch {
    return false
  }
  db.prepare('UPDATE questions SET delivered=1 WHERE question_id=?').run(id)
  return true
}
