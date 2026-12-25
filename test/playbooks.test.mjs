import assert from 'node:assert/strict'
import { test } from 'node:test'
import { bindAccount, transaction } from '../plugin/src/store.mjs'
import { fixture } from './support.mjs'

const repo = { account_id: '11', repo_id: '31', repo: 'org/example' }

test('history_20: retains the latest 20 versions per repository', async t => {
  const { history, latest, writeVersion } = await import('../plugin/src/playbooks.mjs')
  const ctx = fixture(t)
  bindAccount(ctx.db, '11', ctx.now())
  const other = { ...repo, repo_id: '32', repo: 'org/second' }
  assert.equal(latest(ctx.db, repo), null)
  for (let i = 0; i < 21; i++) transaction(ctx.db, () =>
    writeVersion(ctx, repo, 'Instructions for the owner\nRevision ' + i, i, 'panel'))
  transaction(ctx.db, () => writeVersion(ctx, other, 'Instructions for the second repository', 0, 'panel'))
  assert.deepEqual(history(ctx.db, repo).map(row => row.version), Array.from({ length: 20 }, (_, i) => 21 - i))
  assert.equal(latest(ctx.db, other).version, 1)
})

test('version_event: committed writes log metadata, and rolled-back writes log nothing', async t => {
  const { latest, writeVersion } = await import('../plugin/src/playbooks.mjs')
  const ctx = fixture(t)
  const lines = []
  ctx.logEvent = line => lines.push(JSON.parse(line))
  bindAccount(ctx.db, '11', ctx.now())
  ctx.db.exec("INSERT INTO targets VALUES ('agent', 'workspace', 'term_a', 'codex', 'session')")
  const author = { target_id: 'agent', provider: 'codex' }
  const text = 'Unique synthetic playbook body for the privacy assertion.'
  transaction(ctx.db, () => writeVersion(ctx, repo, text, 0, author))
  ctx.clock.advance(2000)
  transaction(ctx.db, () => writeVersion(ctx, repo, text, 1, 'panel'))
  assert.throws(() => transaction(ctx.db, () => {
    writeVersion(ctx, repo, text, 2, author)
    throw new Error('rollback')
  }), /rollback/)
  assert.deepEqual(latest(ctx.db, repo), { text, version: 2, changed_at: ctx.now(), changed_by: 'panel' })
  assert.deepEqual(lines.map(({ type, repo, target_id, provider, detail }) => ({ type, repo, target_id, provider, detail })), [
    { type: 'talimat_degisti', repo: 'org/example', target_id: 'agent', provider: 'codex',
      detail: { version: 1, changed_by: 'agent' } },
    { type: 'talimat_degisti', repo: 'org/example', target_id: null, provider: null,
      detail: { version: 2, changed_by: 'panel' } }
  ])
  assert.equal(ctx.db.prepare('SELECT count(*) AS n FROM events').get().n, 2)
  assert.ok(!JSON.stringify([lines, ctx.db.prepare('SELECT * FROM events').all()]).includes(text))
})
