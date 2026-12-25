import { chmodSync, linkSync, lstatSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { recordEvent } from './events.mjs'
import { openStore, transaction } from './store.mjs'

export function openDataStore(machine, now) {
  const destination = machine.dataFile()
  const sourcePath = machine.legacyDataFile
  if (sourcePath === null || lstatSync(destination, { throwIfNoEntry: false })) return openStore(destination, now ? { now } : undefined)
  const source = statSync(sourcePath, { throwIfNoEntry: false })
  if (!source) return openStore(destination, now ? { now } : undefined)
  if (!source.isFile() || source.size === 0) throw new Error('invalid_legacy_database')

  const work = mkdtempSync(join(machine.dataDir, '.migration-'))
  const snapshot = join(work, 'snapshot.sqlite')
  try {
    // SQLite takes a consistent snapshot including committed WAL frames while the old worker can still write.
    const legacy = new DatabaseSync(sourcePath, { readOnly: true, timeout: 5_000 })
    try {
      legacy.prepare('VACUUM INTO ?').run(snapshot)
    } finally {
      legacy.close()
    }
    chmodSync(snapshot, 0o600)

    const db = openStore(snapshot, now ? { now } : undefined)
    try {
      transaction(db, () => {
        const detail = db.prepare(`SELECT
          (SELECT count(*) FROM subscriptions) AS subscriptions,
          (SELECT count(*) FROM playbook_versions) AS playbook_versions,
          (SELECT count(*) FROM jobs) AS jobs,
          (SELECT count(*) FROM events) AS events`).get()
        recordEvent({ db, now }, 'veri_tasindi', { detail })
      })
    } finally {
      db.close()
    }

    // Publish only the complete copy with its event, without overwriting a concurrent startup's database.
    try {
      linkSync(snapshot, destination)
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
    }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
  return openStore(destination, now ? { now } : undefined)
}
