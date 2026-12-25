import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { github } from './github.mjs'
import { openDataStore } from './migration.mjs'
import { platform } from './platform.mjs'
import { openStore } from './store.mjs'

export const profile = 'installed'

export function dependencies(log) {
  const now = Date.now
  const clock = { after(ms, fn) {
    const timer = setTimeout(() => {
      void Promise.resolve().then(fn).catch(() => log('scheduled_task_failed'))
    }, Math.min(ms, 2_147_483_647))
    return () => clearTimeout(timer)
  } }
  const common = { profile, now, clock, id: randomUUID }
  if (profile === 'offline') {
    return { ...common, db: openStore(':memory:'), api: {
      account: async () => '11',
      request: async () => ({ status: 200, headers: {}, data: [] })
    } }
  }
  const machine = platform()
  const manifest = JSON.parse(readFileSync(new URL('../orca-plugin.json', import.meta.url), 'utf8'))
  return { ...common, manifest, db: openDataStore(machine, now), platform: machine, api: github(machine) }
}
