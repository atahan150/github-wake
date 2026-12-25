import { recordEvent } from './events.mjs'
import { text } from './i18n.mjs'
import { activeAccount, commitMutation } from './store.mjs'

const entry = row => ({ ...row, changed_by: JSON.parse(row.changed_by) })

export function validBookText(text) {
  if (typeof text !== 'string' || !text.isWellFormed()) return false
  const length = [...text].length
  return length >= 20 && length <= 8000
}

export function latest(db, { account_id, repo_id }) {
  const row = db.prepare(`
    SELECT text, version, changed_at, changed_by FROM playbook_versions
    WHERE account_id=? AND repo_id=? ORDER BY version DESC LIMIT 1
  `).get(account_id, repo_id)
  return row ? entry(row) : null
}

export function history(db, { account_id, repo_id }) {
  return db.prepare(`
    SELECT text, version, changed_at, changed_by FROM playbook_versions
    WHERE account_id=? AND repo_id=? ORDER BY version DESC
  `).all(account_id, repo_id).map(entry)
}

export function writeVersion(ctx, repo, text, baseVersion, changedBy) {
  const { db } = ctx
  if (!db.isTransaction) throw new Error('transaction_required')
  if (!validBookText(text) || !Number.isSafeInteger(baseVersion) || baseVersion < 0) throw new Error('invalid_input')
  const { version: current, text: previous } = latest(db, repo) ?? { version: 0, text: null }
  if (baseVersion !== current) {
    throw Object.assign(new Error('playbook_conflict'), { current: { version: current, text: previous } })
  }
  const version = current + 1
  const at = ctx.now()
  db.prepare(`
    INSERT INTO playbook_versions (account_id, repo_id, version, text, changed_at, changed_by)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(repo.account_id, repo.repo_id, version, text, at, JSON.stringify(changedBy))
  db.prepare('DELETE FROM playbook_versions WHERE account_id=? AND repo_id=? AND version<=?')
    .run(repo.account_id, repo.repo_id, version - 20)
  recordEvent(ctx, 'talimat_degisti', {
    at, job: { repo: repo.repo }, targetId: changedBy === 'panel' ? null : changedBy.target_id,
    detail: { version, changed_by: changedBy === 'panel' ? 'panel' : 'agent' }
  })
  return { version }
}

export function author(db, targetId) {
  const target = db.prepare('SELECT provider FROM targets WHERE target_id=?').get(targetId)
  if (!target) throw new Error('offline')
  return { target_id: targetId, provider: target.provider }
}

export function resolveRepo(db, accountId, name) {
  const matches = db.prepare(`
    SELECT repo_id FROM subscriptions WHERE account_id=? AND repo=? COLLATE NOCASE
    UNION
    SELECT repo_id FROM jobs WHERE account_id=? AND repo=? COLLATE NOCASE
    LIMIT 2
  `).all(accountId, name, accountId, name)
  if (!matches.length) throw new Error('repo_unavailable')
  if (matches.length > 1) throw new Error('ambiguous_repo')
  const { repo_id: repoId } = matches[0]
  const row = db.prepare(`
    SELECT repo FROM subscriptions WHERE account_id=? AND repo_id=?
  `).get(accountId, repoId) ?? db.prepare(`
    SELECT repo FROM jobs WHERE account_id=? AND repo_id=? AND repo=? COLLATE NOCASE
    ORDER BY updated_at DESC, job_id DESC LIMIT 1
  `).get(accountId, repoId, name)
  return { account_id: accountId, repo_id: repoId, repo: row.repo }
}

export function setBook(ctx, input) {
  const { db } = ctx
  return commitMutation(ctx, () => {
    const { account_id: account } = activeAccount(db)
    const repo = resolveRepo(db, account, input.repo)
    const subscriber = db.prepare('SELECT target_id FROM subscriptions WHERE account_id=? AND repo_id=?')
      .get(account, repo.repo_id)
    if (subscriber?.target_id !== input.target_id) throw new Error('stale_subscription')
    const lease = db.prepare(`
      SELECT 1 FROM jobs WHERE account_id=? AND state='isleniyor' AND lease_target_id=? AND expires_at>? LIMIT 1
    `).get(account, input.target_id, ctx.now())
    if (lease) throw new Error('playbook_locked_during_job')
    return writeVersion(ctx, repo, input.text, input.base_version, author(db, input.target_id))
  })
}

export function jobBook(ctx, repo) {
  const current = latest(ctx.db, repo)
  return current ? { playbook: { text: current.text, version: current.version } } :
    { playbook: null, hint: text(ctx.settings.locale, 'playbook_missing_hint') }
}
