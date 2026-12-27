import { randomUUID } from 'node:crypto'
import { closeSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { platform } from '../plugin/src/platform.mjs'
import { choosePort, manifest } from './manifest.mjs'
import { assertPrivate } from './privacy.mjs'

const root = realpathSync(fileURLToPath(new URL('../', import.meta.url)))
const sourceNames = [
  'close.mjs', 'detail.mjs', 'echo.mjs', 'events.mjs', 'feedback.mjs', 'focus.mjs', 'github.mjs', 'i18n.mjs', 'instructions.mjs', 'leases.mjs', 'mcp.mjs',
  'migration.mjs', 'ownership.mjs', 'panel.tsx', 'platform.mjs', 'playbooks.mjs', 'poll.mjs', 'profile.mjs', 'questions.mjs', 'queue.mjs',
  'sender.mjs', 'hidden.mjs', 'merge-targets.mjs', 'store.mjs', 'targets.mjs', 'tool-specs.mjs', 'tool-state.mjs', 'tools.mjs', 'view.mjs',
  'wake.mjs', 'worker.mjs'
]
const offlineProfile = "export const profile = 'offline'"
const installedProfile = "export const profile = 'installed'"

function fileText(path, read) {
  const from = join(root, path)
  if (!lstatSync(from).isFile() || realpathSync(from) !== from) throw new Error('invalid_package_source')
  return read(from, 'utf8')
}

function readPort(dir) {
  if (dir === null) return null
  let value
  try {
    value = readFileSync(join(dir, 'mcp-port'), 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw new Error('port_record_unreadable')
  }
  const port = Number(value)
  if (!/^[0-9]+\r?\n?$/.test(value) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('invalid_port_record')
  }
  return port
}

function savePort(dir, port, { replace = true } = {}) {
  const temporary = join(dir, '.mcp-port-' + randomUUID() + '.tmp')
  const path = join(dir, 'mcp-port')
  let created = false
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const file = openSync(temporary, 'wx', 0o600)
    created = true
    try {
      writeFileSync(file, port + '\n')
    } finally {
      closeSync(file)
    }
    if (replace) renameSync(temporary, path)
    else linkSync(temporary, path)
  } catch (error) {
    if (!created || replace || error.code !== 'EEXIST' || readPort(dir) !== port) throw new Error('port_record_unwritable')
  } finally {
    if (created) rmSync(temporary, { force: true })
  }
}

function savedPort(machine) {
  const current = readPort(machine.dataDir)
  return { current, preferred: current ?? readPort(machine.legacyDataDir) }
}

export async function build({ out = 'dist/github-wake', port, newPort = false } = {}, { machine = platform(), read = readFileSync } = {}) {
  if (typeof out !== 'string' || !out.trim()) throw new Error('invalid_output')
  const dir = resolve(root, out)
  if (lstatSync(dir, { throwIfNoEntry: false })) throw new Error('output_exists')
  let saved = { current: null, preferred: null }
  try {
    saved = savedPort(machine)
  } catch (error) {
    if (port === undefined && !newPort) throw error
  }
  const portNumber = await choosePort(machine, port, saved.preferred, newPort)
  const definition = manifest(JSON.parse(fileText('plugin/orca-plugin.json', read)), portNumber)
  const initial = name => definition.contributes.settings.find(({ key }) => key === name)?.default
  if (initial('mode') !== 'observe' || initial('feedback') !== 'ask') throw new Error('unsafe_package_defaults')

  const files = [
    { path: 'README.md', text: fileText('README.md', read) },
    { path: 'orca-plugin.json', text: JSON.stringify(definition, null, 2) + '\n' },
    ...sourceNames.map(name => ({ path: 'src/' + name, text: fileText('plugin/src/' + name, read) }))
  ]
  const profile = files.find(file => file.path === 'src/profile.mjs')
  if (profile.text.split(offlineProfile).length !== 2) throw new Error('invalid_source_profile')
  profile.text = profile.text.replace(offlineProfile, installedProfile)
  assertPrivate(files)

  mkdirSync(dirname(dir), { recursive: true })
  try {
    mkdirSync(dir)
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error('output_exists')
    throw error
  }
  try {
    mkdirSync(join(dir, 'src'))
    for (const { path, text } of files) writeFileSync(join(dir, path), text, { flag: 'wx' })
    const result = await machine.run('orca', ['plugin', 'validate', dir, '--json'])
    if (result.exit !== 0 || JSON.parse(result.stdout)?.result?.valid !== true) throw new Error('invalid_package')
    if (portNumber !== saved.current) {
      // An inherited port must not replace a record created while validation ran.
      savePort(machine.dataDir, portNumber, { replace: portNumber !== saved.preferred })
    }
  } catch (error) {
    rmSync(dir, { recursive: true, force: true })
    throw error
  }
  return { dir, url: 'http://127.0.0.1:' + portNumber + '/mcp' }
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({ options: {
      port: { type: 'string' }, 'new-port': { type: 'boolean' }, out: { type: 'string' }
    } })
    const port = values.port === undefined || /^\d+$/.test(values.port)
      ? (values.port === undefined ? undefined : Number(values.port)) : NaN
    console.log(JSON.stringify(await build({ out: values.out, port, newPort: values['new-port'] })))
  } catch (error) {
    if (Array.isArray(error.findings)) {
      for (const { path, line, rule } of error.findings) console.error(path, line, rule)
    } else {
      const code = error.code ?? error.message
      console.error(/^[a-z][a-z_]*$/.test(code) ? code : 'package_failed')
    }
    process.exitCode = 1
  }
}
