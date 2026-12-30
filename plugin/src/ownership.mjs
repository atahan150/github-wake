import { recordEvent } from './events.mjs'
import { text } from './i18n.mjs'
import { author, latest, writeVersion } from './playbooks.mjs'
import { activeAccount, commitMutation, transaction } from './store.mjs'

const pageSize = 50
export const unclaimed = "j.state IN ('bekliyor', 'teslim_edildi')"
const matchesFilters = `
  (s.reasons='[]' OR j.reason IN (SELECT value FROM json_each(s.reasons)))
  AND (s.subject_types='[]' OR j.subject_type IN (SELECT value FROM json_each(s.subject_types)))
`

export function recordRouting(ctx, job, at = ctx.now()) {
  const sub = ctx.db.prepare(`
    SELECT s.target_id, ${matchesFilters} AS matches
    FROM subscriptions s JOIN jobs j USING (account_id, repo_id) WHERE j.job_id=?
  `).get(job.job_id)
  const targetId = sub?.target_id
  if (targetId && sub.matches) {
    recordEvent(ctx, 'siraya_girdi', { job, at, targetId })
  } else {
    recordEvent(ctx, 'beklemede', { job, at, targetId,
      detail: { reason: targetId ? 'filtered' : 'no_subscription' } })
  }
}

function recordBacklog(ctx, account, repoId) {
  const jobs = ctx.db.prepare(`SELECT j.* FROM jobs j WHERE account_id=? AND repo_id=? AND ${unclaimed}`)
    .iterate(account, repoId)
  for (const job of jobs) recordRouting(ctx, job)
}

function normalize(values = []) {
  if (!Array.isArray(values) || !values.every(value => typeof value === 'string' && value.trim())) {
    throw new Error('invalid_filter')
  }
  return JSON.stringify([...new Set(values)].sort())
}

export function resetDeliveries(db, account, repoId, targetId) {
  db.prepare(`
    UPDATE jobs SET state='bekliyor' WHERE account_id=? AND repo_id=? AND state='teslim_edildi'
  `).run(account, repoId)
  if (!targetId) return
  db.prepare(`
    DELETE FROM wake_jobs WHERE wake_id=(SELECT wake_id FROM wake_groups WHERE target_id=?)
      AND job_id IN (SELECT job_id FROM jobs WHERE account_id=? AND repo_id=?)
  `).run(targetId, account, repoId)
  db.prepare(`
    DELETE FROM wake_groups WHERE target_id=? AND NOT EXISTS (SELECT 1 FROM wake_jobs
      WHERE wake_jobs.wake_id=wake_groups.wake_id)
  `).run(targetId)
}

export async function subscribe(ctx, targetId, repo, filter = {}) {
  const { db, api } = ctx
  if (typeof targetId !== 'string' || !targetId.trim()) throw new Error('invalid_target')
  if (!filter || typeof filter !== 'object' || Array.isArray(filter)) throw new Error('invalid_filter')
  const { account_id: account } = activeAccount(db)
  const reasons = normalize(filter.reasons)
  const types = normalize(filter.subject_types)
  const { id: repoId, full_name: name } = await api.repo(repo, ctx.signal).catch(error => {
    if (!ctx.signal?.aborted) transaction(db, () => recordEvent(ctx, 'hata', {
      targetId, detail: { source: 'gh', code: 'repository_lookup_failed' }
    }))
    throw error
  })
  await ctx.verifyTarget?.(targetId)
  return commitMutation(ctx, () => {
    activeAccount(db)
    if (db.prepare('SELECT 1 FROM hidden_repos WHERE account_id=? AND repo_id=? AND unhidden_at IS NULL')
      .get(account, repoId)) throw new Error('repo_hidden')
    const prior = db.prepare('SELECT * FROM subscriptions WHERE account_id=? AND repo_id=?').get(account, repoId)
    const changed = !prior || prior.target_id !== targetId || prior.reasons !== reasons || prior.subject_types !== types
    const repository = { account_id: account, repo_id: repoId, repo: name }
    let version = latest(db, repository)
    if (Object.hasOwn(filter, 'playbook')) {
      if (version) throw Object.assign(new Error('playbook_exists'), { hint: text(ctx.settings.locale, 'playbook_update_hint') })
      version = { ...writeVersion(ctx, repository, filter.playbook, 0, author(db, targetId)), text: filter.playbook }
    } else if (!version && changed) {
      throw new Error('playbook_required')
    }
    const generation = (prior?.generation ?? 0) + Number(changed)
    if (changed || prior.repo !== name) {
      db.prepare(`
        INSERT INTO subscriptions(account_id, repo_id, repo, target_id, generation, reasons, subject_types)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(account_id, repo_id) DO UPDATE SET repo=excluded.repo, target_id=excluded.target_id,
          generation=excluded.generation, reasons=excluded.reasons, subject_types=excluded.subject_types
      `).run(account, repoId, name, targetId, generation, reasons, types)
      if (changed && prior) resetDeliveries(db, account, repoId, prior.target_id)
      if (changed) recordBacklog(ctx, account, repoId)
    }
    const { waiting, held } = db.prepare(`
      SELECT count(*) FILTER (WHERE ${unclaimed} AND ${matchesFilters}) AS waiting,
             count(*) FILTER (WHERE j.state IN ('isleniyor', 'soru_bekliyor', 'inceleme')) AS held
      FROM subscriptions s JOIN jobs j USING (account_id, repo_id)
      WHERE s.account_id=? AND s.repo_id=?
    `).get(account, repoId)
    return { generation, waiting, held, playbook: version ? { text: version.text, version: version.version } : null }
  })
}

export function subscriptions({ db }, targetId, cursor, repo = null) {
  cursor ??= ''
  if (typeof cursor !== 'string') throw new Error('invalid_cursor')
  const { account_id: account } = activeAccount(db)
  const rows = db.prepare(`
    SELECT repo_id, repo, target_id, generation, reasons, subject_types FROM subscriptions
    WHERE account_id=? AND target_id=? AND repo_id>? AND (? IS NULL OR repo=?)
    ORDER BY repo_id LIMIT ?
  `).all(account, targetId, cursor, repo, repo, pageSize + 1)
  const items = rows.slice(0, pageSize).map(row => ({
    ...row, reasons: JSON.parse(row.reasons), subject_types: JSON.parse(row.subject_types)
  }))
  return { items, next_cursor: rows.length > pageSize ? items.at(-1).repo_id : null }
}

export function unsubscribe(ctx, targetId, repo, generation) {
  const { db } = ctx
  return commitMutation(ctx, () => {
    const { account_id: account } = activeAccount(db)
    const matches = db.prepare(`
      SELECT repo_id FROM subscriptions WHERE account_id=? AND target_id=? AND repo=? AND generation=? LIMIT 2
    `).all(account, targetId, repo, generation)
    if (!matches.length) throw new Error('stale_subscription')
    if (matches.length > 1) throw new Error('ambiguous_repo')
    const { repo_id: repoId } = matches[0]
    db.prepare('UPDATE subscriptions SET target_id=NULL WHERE account_id=? AND repo_id=?').run(account, repoId)
    resetDeliveries(db, account, repoId, targetId)
    recordBacklog(ctx, account, repoId)
    return { generation }
  })
}

// Reading a job's content covers the older versions waiting in its thread, as far back as the content reached
// (since). Until then they stay in the queue, so an unread lease that ends loses neither them nor their reasons.
export function mergeOlder(ctx, job, since, targetId) {
  const older = ctx.db.prepare(`
    SELECT j.* FROM jobs j JOIN subscriptions s USING (account_id, repo_id)
    WHERE j.account_id=? AND j.repo_id=? AND j.thread_id=? AND j.updated_at>? AND j.updated_at<? AND s.target_id=?
      AND ${unclaimed} AND ${matchesFilters}
  `).all(job.account_id, job.repo_id, job.thread_id, since, job.updated_at, targetId)
  const merge = ctx.db.prepare("UPDATE jobs SET state='tamam', result='merged', finished_by=? WHERE job_id=?")
  for (const row of older) {
    merge.run(targetId, row.job_id)
    recordEvent(ctx, 'is_birlesti', { job: row, targetId })
  }
}

export function eligible({ db }, targetId, repo = null) {
  const { account_id: account } = activeAccount(db)
  return db.prepare(`
    SELECT j.*, s.generation FROM jobs j JOIN subscriptions s USING (account_id, repo_id)
    WHERE j.account_id=? AND s.target_id=? AND (? IS NULL OR s.repo=?)
      AND ${unclaimed} AND ${matchesFilters}
      AND NOT EXISTS (
        SELECT 1 FROM jobs held WHERE held.account_id=j.account_id AND held.thread_id=j.thread_id
          AND held.state IN ('isleniyor', 'inceleme')
      )
    ORDER BY j.updated_at, j.job_id
  `).all(account, targetId, repo, repo).map(row => ({ ...row }))
}
