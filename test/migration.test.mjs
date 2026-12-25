import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { test } from 'node:test'
import { recentEvents, recordEvent } from '../plugin/src/events.mjs'
import { openDataStore } from '../plugin/src/migration.mjs'
import { subscribe } from '../plugin/src/ownership.mjs'
import { platform } from '../plugin/src/platform.mjs'
import { ingest } from '../plugin/src/queue.mjs'
import { bindAccount, openStore } from '../plugin/src/store.mjs'
import { summary } from '../plugin/src/view.mjs'
import { initialBook, samplePlaybook, thread } from './support.mjs'

const now = () => Date.parse('2026-01-01T10:02:00Z')

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'github-wake-migration-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function setup(t) {
  return platform({ env: { XDG_DATA_HOME: tempDir(t) } })
}

function openLegacy(machine) {
  mkdirSync(machine.legacyDataDir, { recursive: true })
  return openStore(machine.legacyDataFile)
}

async function useStore(db, fn) {
  try {
    return await fn(db)
  } finally {
    db.close()
  }
}

async function seed(db) {
  let id = 0
  const ctx = { db, now, id: () => 'seed-' + ++id, api: {
    repo: async full_name => ({ id: '31', full_name })
  } }
  bindAccount(db, '11', now() - 120_000)
  await subscribe(ctx, 'agent', 'org/example', initialBook(ctx, 'agent'))
  const [job] = ingest(ctx, [thread('2026-01-01T10:01:00Z')])
  return { job, events: recentEvents(db) }
}

test('data_migration: copies subscriptions, playbooks, queue and history exactly once', async t => {
  const machine = setup(t)
  const { job, events } = await useStore(openLegacy(machine), seed)
  const original = readFileSync(machine.legacyDataFile)
  assert.equal(existsSync(machine.dataFile()), false)

  for (let startup = 0; startup < 2; startup++) {
    await useStore(openDataStore(machine, now), db => {
      const [repo] = summary({ db, now, settings: {} }).repositories
      assert.ok(repo)
      assert.equal(repo.subscription.target_id, 'agent')
      assert.equal(repo.playbook.text, samplePlaybook)
      assert.deepEqual(repo.jobs.map(row => row.job_id), [job.job_id])
      const rows = recentEvents(db)
      const migrated = rows.filter(row => row.type === 'veri_tasindi')
      assert.equal(migrated.length, 1)
      assert.deepEqual(migrated[0].detail, { subscriptions: 1, playbook_versions: 1, jobs: 1, events: events.length })
      assert.deepEqual(rows.filter(row => row.type !== 'veri_tasindi'), events)
    })
    assert.deepEqual(readFileSync(machine.legacyDataFile), original)
    assert.deepEqual(readdirSync(machine.dataDir), [basename(machine.dataFile())])
  }
})

test('data_migration: skips both files when the destination database already exists', async t => {
  const machine = setup(t)
  await useStore(openLegacy(machine), seed)
  await useStore(openStore(machine.dataFile()), db => bindAccount(db, '22', now()))
  const original = readFileSync(machine.legacyDataFile)
  const existing = readFileSync(machine.dataFile())

  await useStore(openDataStore(machine, now), db => {
    assert.equal(summary({ db, now, settings: {} }).scan.account_id, '22')
    assert.deepEqual(recentEvents(db), [])
  })
  assert.deepEqual(readFileSync(machine.legacyDataFile), original)
  assert.deepEqual(readFileSync(machine.dataFile()), existing)
})

test('data_migration: starts empty without an old database and does not create one', async t => {
  const machine = setup(t)
  await useStore(openDataStore(machine, now), db => {
    const view = summary({ db, now, settings: {} })
    assert.equal(view.scan.account_id, null)
    assert.deepEqual(view.repositories, [])
    assert.deepEqual(recentEvents(db), [])
  })
  assert.equal(existsSync(machine.legacyDataDir), false)
  assert.equal(existsSync(machine.dataFile()), true)
})

test('data_migration: a custom data directory ignores the home database by default', async t => {
  const home = tempDir(t)
  const old = platform({ home, env: {} })
  await useStore(openLegacy(old), seed)
  const original = readFileSync(old.legacyDataFile)
  const machine = platform({ home, env: { GITHUB_WAKE_DATA_DIR: join(home, 'isolated') } })

  await useStore(openDataStore(machine, now), db => {
    const view = summary({ db, now, settings: {} })
    assert.equal(view.scan.account_id, null)
    assert.deepEqual(view.repositories, [])
    assert.deepEqual(recentEvents(db), [])
  })
  assert.equal(machine.legacyDataDir, null)
  assert.equal(machine.legacyDataFile, null)
  assert.deepEqual(readFileSync(old.legacyDataFile), original)
})

for (const [kind, content, reason] of [
  ['empty', '', /invalid_legacy_database/],
  ['corrupt', 'This file is not a SQLite database.', /not a database/]
]) {
  test(`data_migration: preserves the ${kind} source and leaves no destination or staging files`, t => {
    const machine = setup(t)
    mkdirSync(machine.legacyDataDir, { recursive: true })
    writeFileSync(machine.legacyDataFile, content)

    assert.throws(() => openDataStore(machine, now).close(), reason)
    assert.deepEqual(readdirSync(machine.dataDir), [])
    assert.equal(readFileSync(machine.legacyDataFile, 'utf8'), content)
    assert.deepEqual(readdirSync(machine.legacyDataDir), [basename(machine.legacyDataFile)])
  })
}

test('data_migration: copies committed WAL writes while an old writer holds an open transaction', async t => {
  const machine = setup(t)
  await useStore(openLegacy(machine), async writer => {
    writer.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0')
    const { events } = await seed(writer)
    assert.ok(statSync(machine.legacyDataFile + '-wal').size > 0)
    writer.exec('BEGIN IMMEDIATE')
    try {
      recordEvent({ db: writer, now }, 'bildirim_geldi', { detail: { sequence: 999 } })
      await useStore(openDataStore(machine, now), db => {
        const [repo] = summary({ db, now, settings: {} }).repositories
        assert.ok(repo)
        assert.equal(repo.playbook.text, samplePlaybook)
        assert.deepEqual(recentEvents(db).filter(row => row.type !== 'veri_tasindi'), events)
      })
      assert.equal(writer.isTransaction, true)
    } finally {
      writer.exec('ROLLBACK')
    }
    assert.deepEqual(recentEvents(writer), events)
  })
})
