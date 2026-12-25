import { recordEvent } from './events.mjs'
import { clearLease } from './leases.mjs'
import { resetDeliveries } from './ownership.mjs'
import { activeAccount, transaction } from './store.mjs'

export function hiddenRepos(db, account) {
  return db.prepare(`SELECT repo_id, repo, hidden_at FROM hidden_repos
    WHERE account_id=? AND unhidden_at IS NULL ORDER BY repo COLLATE NOCASE`).all(account)
}

export function isHidden(db, account, repoId) {
  return Boolean(db.prepare('SELECT 1 FROM hidden_repos WHERE account_id=? AND repo_id=? AND unhidden_at IS NULL')
    .get(account, repoId))
}

export function hideRepo(ctx, repoId) {
  const { db } = ctx
  return transaction(db, () => {
    const { account_id: account } = activeAccount(db)
    const sub = db.prepare('SELECT repo,target_id FROM subscriptions WHERE account_id=? AND repo_id=?').get(account, repoId)
    const row = sub ?? db.prepare(`SELECT repo FROM jobs WHERE account_id=? AND repo_id=?
      AND state<>'gizlendi' ORDER BY updated_at DESC LIMIT 1`).get(account, repoId)
    if (!row || isHidden(db, account, repoId)) throw new Error('repo_unavailable')
    const at = ctx.now()
    db.prepare(`INSERT INTO hidden_repos VALUES (?,?,?,?,NULL)
      ON CONFLICT(account_id,repo_id) DO UPDATE SET repo=excluded.repo,hidden_at=excluded.hidden_at,unhidden_at=NULL`)
      .run(account, repoId, row.repo, new Date(at).toISOString())
    resetDeliveries(db, account, repoId, sub?.target_id)
    db.prepare(`UPDATE jobs SET state='gizlendi', ${clearLease}
      WHERE account_id=? AND repo_id=? AND state<>'tamam'`).run(account, repoId)
    db.prepare('UPDATE subscriptions SET target_id=NULL,generation=generation+1 WHERE account_id=? AND repo_id=?')
      .run(account, repoId)
    recordEvent(ctx, 'depo_gizlendi', { at, job: row })
    return { repo_id: repoId }
  })
}

export function unhideRepo(ctx, repoId) {
  const { db } = ctx
  return transaction(db, () => {
    const { account_id: account } = activeAccount(db)
    const at = ctx.now()
    const row = db.prepare(`UPDATE hidden_repos SET unhidden_at=? WHERE account_id=? AND repo_id=?
      AND unhidden_at IS NULL RETURNING repo`).get(new Date(at).toISOString(), account, repoId)
    if (!row) throw new Error('repo_unavailable')
    recordEvent(ctx, 'depo_acildi', { at, job: row })
    return { repo_id: repoId }
  })
}
