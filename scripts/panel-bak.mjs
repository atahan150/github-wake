import { execFileSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { setTimeout as wait } from 'node:timers/promises'

const key = process.argv[2] || 'local.github-wake'
function plugin(...args) {
  const raw = execFileSync('orca-ide', ['plugin', ...args, '--json'], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 45000, maxBuffer: 16 * 1024 * 1024
  })
  const reply = JSON.parse(raw)
  if (!reply.ok) {
    const code = reply.error?.code || 'plugin_failed'
    throw Object.assign(new Error(code), { code })
  }
  return reply.result
}

try {
  const { result: summary } = plugin('dev', 'request', key, 'summary')
  const screens = [
    ['abonelikler', { section: 'subscriptions' }], ['bekleyen', { section: 'pending' }],
    ['olaylar', { section: 'events' }], ['ayarlar', { section: 'settings' }]
  ]
  const first = summary.repositories[0]
  if (first) screens.push(['depo', { section: first.subscription ? 'subscriptions' : 'pending', repoId: first.repo_id }])
  mkdirSync('.orca/shots', { recursive: true })
  for (const [name, preview] of screens) {
    plugin('dev', 'request', key, 'preview', '--data', JSON.stringify(preview))
    await wait(1500)
    const path = '.orca/shots/panel-' + name + '.png'
    plugin('shot', key, '--width', '380', '--out', path)
    console.log(path)
  }
} catch (error) {
  let code = error.code && typeof error.code === 'string' && !error.stdout ? error.code : undefined
  try { code ??= JSON.parse(error.stdout).error?.code } catch {}
  if (!code || code === 'runtime_unavailable') {
    console.error('orca_unavailable — Orca bağlantısını ve geliştirme eklentisini kontrol et.')
    process.exitCode = 2
  } else {
    console.error(code)
    process.exitCode = 1
  }
}
