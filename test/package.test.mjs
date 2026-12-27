import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { closeLocal, platform } from '../plugin/src/platform.mjs'
import { profile } from '../plugin/src/profile.mjs'
import { build } from '../scripts/package.mjs'

function target(t, { migrate = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'github-wake-package-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const env = { PATH: process.env.PATH, ORCA_CLI_COMMAND: process.env.ORCA_CLI_COMMAND, XDG_DATA_HOME: dir }
  if (!migrate) env.GITHUB_WAKE_DATA_DIR = join(dir, 'data')
  const machine = platform({ env })
  return { out: join(dir, 'package'), record: join(machine.dataDir, 'mcp-port'), env, machine }
}

test('package_allowlist: validates only the selected sources at the chosen port and starts in observation', async t => {
  const { out, machine } = target(t)
  const result = await build({ out, port: 0 }, { machine })
  assert.equal(result.dir, out)
  assert.match(result.url, /^http:\/\/127\.0\.0\.1:[1-9]\d*\/mcp$/)
  assert.deepEqual(readdirSync(out).sort(), ['README.md', 'orca-plugin.json', 'src'])
  const content = readdirSync(join(out, 'src')).sort()
  const source = readdirSync(new URL('../plugin/src', import.meta.url)).sort()
  assert.deepEqual(content, source.filter(path => !path.endsWith('.check.ts')))
  assert.ok(content.every(path => !path.includes('spike') && !path.includes('.test.')))
  const manifest = JSON.parse(readFileSync(join(out, 'orca-plugin.json'), 'utf8'))
  assert.equal(manifest.name, 'GitHub Wake')
  assert.equal(manifest.id, 'github-wake')
  assert.equal(Object.hasOwn(manifest.contributes, 'statusBarItems'), false)
  assert.ok(!manifest.capabilities.some(({ kind }) => kind === 'terminal:send'))
  assert.deepEqual(manifest.contributes.mcpServers, [{ name: 'github_wake', url: result.url }])
  assert.equal(manifest.contributes.settings.find(({ key }) => key === 'mode').default, 'observe')
  assert.deepEqual(manifest.contributes.settings.map(({ key }) => key), ['mode', 'close', 'locale', 'wake_limit', 'feedback'])
  assert.equal(manifest.contributes.settings.find(({ key }) => key === 'feedback').default, 'ask')
  assert.equal((await import(pathToFileURL(join(out, 'src', 'profile.mjs')).href)).profile, 'installed')
  assert.equal(profile, 'offline')
})

test('package: refuses an existing directory, its contents and a port already in use', async t => {
  const { out, machine } = target(t)
  mkdirSync(out)
  const sentinel = join(out, 'original.txt')
  writeFileSync(sentinel, 'preserve')
  await assert.rejects(build({ out }, { machine }), /output_exists/)
  assert.equal(readFileSync(sentinel, 'utf8'), 'preserve')
  const local = platform({ env: {} })
  const server = await local.listenLocal(0)
  t.after(() => new Promise(resolve => server.close(resolve)))
  const next = out + '-new'
  await assert.rejects(build({ out: next, port: server.address().port }, { machine }), { code: 'port_in_use' })
  assert.equal(existsSync(next), false)
})

test('package: reports a privacy finding by location without leaving a partial package', async t => {
  const { out, machine } = target(t)
  const personalPath = ['/', 'ho', 'me', '/sample-owner/tmp'].join('')
  await assert.rejects(build({ out, port: 0 }, {
    machine,
    read(file, encoding) {
      const result = readFileSync(file, encoding)
      return basename(file) === 'README.md' ? result + '\n' + personalPath : result
    }
  }), error => {
    assert.equal(error.message, 'privacy_findings')
    assert.deepEqual(error.findings.map(finding => [finding.path, finding.rule]), [['README.md', 'home']])
    assert.doesNotMatch(JSON.stringify(error), /sample-owner/)
    return true
  })
  assert.equal(existsSync(out), false)
})

test('saved_port: packages reuse a running listener without searching for a port', async t => {
  const { out, record, machine } = target(t)
  const first = await build({ out }, { machine })
  const port = Number(new URL(first.url).port)
  assert.equal(readFileSync(record, 'utf8'), port + '\n')
  const server = await machine.listenLocal(port)
  t.after(() => closeLocal(server))
  const reuse = { ...machine, listenLocal: () => assert.fail('unexpected bind'), freePort: () => assert.fail('unexpected search') }
  const second = await build({ out: out + '-2' }, { machine: reuse })
  const third = await build({ out: out + '-3', port }, { machine: reuse })
  assert.equal(second.url, first.url)
  assert.equal(third.url, first.url)
})

test('port_migration: preserves the previous port and skips it once the new record exists', async t => {
  const { out, record, machine } = target(t, { migrate: true })
  const oldRecord = join(machine.legacyDataDir, 'mcp-port')
  mkdirSync(machine.legacyDataDir, { recursive: true })
  writeFileSync(oldRecord, '35663\n')
  const reuse = { ...machine, listenLocal: () => assert.fail('unexpected bind'), freePort: () => assert.fail('unexpected search') }

  const first = await build({ out }, { machine: reuse })
  assert.equal(new URL(first.url).port, '35663')
  assert.equal(readFileSync(record, 'utf8'), '35663\n')
  assert.equal(readFileSync(oldRecord, 'utf8'), '35663\n')

  writeFileSync(oldRecord, 'invalid')
  const second = await build({ out: out + '-2' }, { machine: reuse })
  assert.equal(second.url, first.url)
  assert.equal(readFileSync(record, 'utf8'), '35663\n')
  assert.equal(readFileSync(oldRecord, 'utf8'), 'invalid')
})

test('port_migration: a custom data directory ignores the default previous port', async t => {
  const { out, record, env, machine } = target(t)
  const { legacyDataDir } = platform({ env: { XDG_DATA_HOME: env.XDG_DATA_HOME } })
  const oldRecord = join(legacyDataDir, 'mcp-port')
  mkdirSync(legacyDataDir, { recursive: true })
  writeFileSync(oldRecord, '35663\n')

  const result = await build({ out }, { machine: { ...machine, freePort: async () => 45678,
    run: async () => ({ exit: 0, stdout: '{"result":{"valid":true}}' }) } })
  assert.equal(new URL(result.url).port, '45678')
  assert.equal(readFileSync(record, 'utf8'), '45678\n')
  assert.equal(readFileSync(oldRecord, 'utf8'), '35663\n')
})

test('port_migration: a failed privacy scan or validation leaves the new port record absent', async t => {
  const { out, record, machine } = target(t, { migrate: true })
  const oldRecord = join(machine.legacyDataDir, 'mcp-port')
  mkdirSync(machine.legacyDataDir, { recursive: true })
  writeFileSync(oldRecord, '35663\n')

  await assert.rejects(build({ out }, {
    machine,
    read(path, encoding) {
      const source = readFileSync(path, encoding)
      return basename(path) === 'README.md' ? source + '\n' + ['/', 'ho', 'me', '/sample-owner'].join('') : source
    }
  }), /privacy_findings/)
  assert.equal(existsSync(record), false)
  assert.equal(existsSync(out), false)

  let validated = false
  await assert.rejects(build({ out }, { machine: { ...machine, async run() {
    validated = true
    assert.equal(existsSync(record), false)
    return { exit: 1 }
  } } }), /invalid_package/)
  assert.equal(validated, true)
  assert.equal(existsSync(record), false)
  assert.equal(existsSync(out), false)
  assert.equal(readFileSync(oldRecord, 'utf8'), '35663\n')
})

test('port_migration: preserves a different port recorded during validation', async t => {
  const { out, record, machine } = target(t, { migrate: true })
  mkdirSync(machine.legacyDataDir, { recursive: true })
  writeFileSync(join(machine.legacyDataDir, 'mcp-port'), '35663\n')

  await assert.rejects(build({ out }, { machine: { ...machine, async run() {
    mkdirSync(dirname(record), { recursive: true })
    writeFileSync(record, '45678\n', { flag: 'wx' })
    return { exit: 0, stdout: '{"result":{"valid":true}}' }
  } } }), /port_record_unwritable/)
  assert.equal(existsSync(out), false)
  assert.equal(readFileSync(record, 'utf8'), '45678\n')
  assert.deepEqual(readdirSync(dirname(record)), ['mcp-port'])
})

test('port_options: explicit new selections require a different, free port', async t => {
  const { out, record, env, machine } = target(t)
  const first = await machine.freePort()
  await build({ out, port: first }, { machine })
  assert.equal(readFileSync(record, 'utf8'), first + '\n')
  const used = await machine.listenLocal(0)
  t.after(() => closeLocal(used))
  await assert.rejects(build({ out: out + '-used', port: used.address().port }, { machine }), /port_in_use/)
  for (const options of [{ newPort: true }, { port: 0 }]) {
    const old = Number(readFileSync(record, 'utf8'))
    let calls = 0
    const choice = { ...machine, freePort: async () => ++calls === 1 ? old : machine.freePort() }
    const next = await build({ out: out + '-' + old, ...options }, { machine: choice })
    assert.notEqual(Number(new URL(next.url).port), old)
    assert.ok(calls >= 2)
  }
  function cli(...args) {
    return spawnSync(process.execPath, ['scripts/package.mjs', '--out', out + '-cli', ...args], { env, encoding: 'utf8' })
  }
  for (const args of [['--port', '0', '--new-port'], ['--port=-1'], ['--port', '1.5'], ['--port', '65536']]) {
    const result = cli(...args)
    assert.equal(result.status, 1)
    assert.match(result.stderr, /invalid_port/)
  }
  const old = Number(readFileSync(record, 'utf8'))
  const result = cli('--new-port')
  assert.equal(result.status, 0, result.stderr)
  assert.notEqual(Number(new URL(JSON.parse(result.stdout).url).port), old)
})

test('port_atomic: validates the complete record and can repair it with an explicit port', async t => {
  const { out, record, machine } = target(t)
  mkdirSync(dirname(record))
  for (const value of ['', '1 2', '0', '65536', 'abc', '17\n\n']) {
    writeFileSync(record, value)
    await assert.rejects(build({ out }, { machine }), /invalid_port_record/)
    assert.equal(readFileSync(record, 'utf8'), value)
    assert.equal(existsSync(out), false)
  }
  renameSync(record, record + '.old')
  mkdirSync(record)
  await assert.rejects(build({ out }, { machine }), /port_record_unreadable/)
  rmSync(record, { recursive: true })
  for (const value of ['1', '65535\n']) {
    writeFileSync(record, value)
    const result = await build({ out: out + '-' + Number(value) }, { machine })
    assert.equal(Number(new URL(result.url).port), Number(value))
    assert.equal(readFileSync(record, 'utf8'), value)
  }
  writeFileSync(record, 'broken')
  const result = await build({ out, port: 0 }, { machine })
  assert.equal(Number(readFileSync(record, 'utf8')), Number(new URL(result.url).port))
})

test('port_atomic: validation and record write failures preserve previous data and remove incomplete outputs', async t => {
  const { out, record, machine } = target(t)
  mkdirSync(dirname(record))
  const before = '49152\n'
  writeFileSync(record, before)
  await assert.rejects(build({ out, newPort: true }, {
    machine: { ...machine, run: async () => ({ exit: 1 }) }
  }), /invalid_package/)
  assert.equal(readFileSync(record, 'utf8'), before)
  assert.equal(existsSync(out), false)
  assert.deepEqual(readdirSync(dirname(record)), ['mcp-port'])

  const backup = record + '.old'
  await assert.rejects(build({ out, newPort: true }, {
    machine: { ...machine, async run() {
      renameSync(record, backup)
      mkdirSync(record)
      return { exit: 0, stdout: '{"result":{"valid":true}}' }
    } }
  }), /port_record_unwritable/)
  assert.equal(readFileSync(backup, 'utf8'), before)
  assert.equal(existsSync(out), false)
  assert.deepEqual(readdirSync(dirname(record)).sort(), ['mcp-port', 'mcp-port.old'])
})

test('packaged_guide: ships the current install, permission and port instructions', async t => {
  const { out, machine } = target(t)
  await build({ out }, { machine })
  const guide = readFileSync(join(out, 'README.md'), 'utf8')
  assert.equal(guide, readFileSync(new URL('../README.md', import.meta.url), 'utf8'))
  for (const term of [/--new-port/, /GITHUB_WAKE_DATA_DIR/, /Resume delivery/, /What it does and does not do/, /orca plugin install /]) {
    assert.match(guide, term)
  }
  assert.match(guide, /^npm run paket\b/m)
  assert.doesNotMatch(guide, /^npm run paket.*--port 0/m)
})

test('package: refuses a default that lets agents post without asking', async t => {
  const { out, machine } = target(t)
  const read = (path, encoding) => {
    const source = readFileSync(path, encoding)
    if (basename(path) !== 'orca-plugin.json') return source
    const definition = JSON.parse(source)
    definition.contributes.settings.find(({ key }) => key === 'feedback').default = 'open'
    return JSON.stringify(definition)
  }
  await assert.rejects(build({ out }, { machine, read }), /unsafe_package_defaults/)
  assert.equal(existsSync(out), false)
})
