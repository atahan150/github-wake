import assert from 'node:assert/strict'
import { dirname, join } from 'node:path'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { test } from 'node:test'
import { platform } from '../plugin/src/platform.mjs'

function fake(files, env = {}, os = 'linux', execute = () => assert.fail('unexpected execution'), resources) {
  return platform({
    os, env, home: '/sample', execute, resources,
    executable: path => files.includes(path)
  })
}

test('platform_paths: Linux honors XDG and explicit CLI, ignores the screen reader', () => {
  const files = ['/bin/orca', '/bin/orca-ide', '/alt bin/orca-ide', '/bin/gh']
  const env = { PATH: '/bin', XDG_DATA_HOME: '/data', ORCA_CLI_COMMAND: '/alt bin/orca-ide' }
  const p = fake(files, env)
  assert.equal(p.dataDir, '/data/github-wake')
  assert.equal(p.resolve('orca'), '/alt bin/orca-ide')
  assert.equal(p.resolve('gh'), '/bin/gh')
  assert.equal(fake(files, { ...env, ORCA_CLI_COMMAND: '/bin/orca' }).resolve('orca'), '/bin/orca-ide')
  assert.equal(fake(['/sample/.local/bin/orca-ide']).resolve('orca'), '/sample/.local/bin/orca-ide')
  assert.equal(fake([], { XDG_DATA_HOME: 'relative' }).dataDir, '/sample/.local/share/github-wake')
})

test('platform_paths: no unexpected programs, relative PATH or missing tools', async () => {
  const p = fake(['/bin/orca', './gh'], { PATH: '.:/bin' })
  await assert.rejects(p.run('gh', []), { code: 'gh_missing' })
  await assert.rejects(p.run('orca', []), { code: 'orca_missing' })
  await assert.rejects(p.run('other', []), { code: 'invalid_tool' })
})

test('platform_paths: Windows accepts native executables only, macOS supports Finder paths', () => {
  const env = { PATH: 'C:\\cli', LOCALAPPDATA: 'C:\\data', ORCA_CLI_COMMAND: 'C:\\cli\\orca.cmd' }
  const files = [env.ORCA_CLI_COMMAND, 'C:\\cli\\gh.exe']
  const win = fake(files, env, 'win32')
  assert.equal(win.dataDir, 'C:\\data\\github-wake')
  assert.equal(fake(files, { ...env, LOCALAPPDATA: 'relative' }, 'win32').dataDir,
    '\\sample\\AppData\\Local\\github-wake')
  assert.throws(() => win.resolve('orca'), { code: 'orca_missing' })
  assert.equal(win.resolve('gh'), 'C:\\cli\\gh.exe')
  const native = 'C:\\cli\\orca.exe'
  assert.equal(fake([...files, native], env, 'win32').resolve('orca'), native)
  const mac = fake(['/opt/homebrew/bin/gh', '/usr/local/bin/orca'], {}, 'darwin')
  assert.equal(mac.dataDir, '/sample/Library/Application Support/github-wake')
  assert.equal(mac.resolve('gh'), '/opt/homebrew/bin/gh')
  assert.equal(mac.resolve('orca'), '/usr/local/bin/orca')
})

function runner(execute) {
  return fake(['/tool dir/gh'], { PATH: '/tool dir' }, 'linux', execute)
}

test('run: preserves argument boundaries, limits resources and keeps HTTP responses', async () => {
  let spawned
  const p = runner(async (file, args, options) => {
    spawned = { file, args, options }
    return { stdout: 'ok', stderr: '' }
  })
  const { signal } = new AbortController()
  assert.deepEqual(await p.run('gh', ['a b', 'çalışma'], signal), { exit: 0, stdout: 'ok', stderr: '' })
  assert.equal(spawned.file, '/tool dir/gh')
  assert.deepEqual(spawned.args, ['a b', 'çalışma'])
  assert.equal(spawned.options.shell, false)
  assert.equal(spawned.options.timeout, 15000)
  assert.ok(spawned.options.maxBuffer > 0 && Number.isFinite(spawned.options.maxBuffer))
  assert.equal(spawned.options.signal, signal)
  const failed = runner(async () => { throw { code: 1, stdout: 'HTTP/2 304', stderr: '' } })
  assert.deepEqual(await failed.run('gh', []), { exit: 1, stdout: 'HTTP/2 304', stderr: '' })
})

test('run: cancellation, timeout and process failures never expose output', async () => {
  await assert.rejects(runner(() => assert.fail()).run('gh', [], AbortSignal.abort()), { code: 'cancelled' })
  for (const [failure, code] of [
    [{ killed: true }, 'timeout'], [{ code: 'ABORT_ERR' }, 'cancelled'],
    [{ code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }, 'output_limit'], [{ code: 'EACCES' }, 'gh_failed']
  ]) {
    const p = runner(async () => { throw { ...failure, stderr: 'private', message: 'private' } })
    await assert.rejects(p.run('gh', []), { code, message: code })
  }
})

test('freePort releases the port, listenLocal binds exclusively to loopback', async t => {
  const p = fake([])
  const port = await p.freePort()
  assert.ok(Number.isInteger(port) && port > 0)
  const server = await p.listenLocal(port, () => {})
  t.after(() => new Promise(resolve => server.close(resolve)))
  assert.equal(server.address().address, '127.0.0.1')
  assert.equal(server.address().port, port)
  await assert.rejects(p.listenLocal(port, () => {}), { code: 'port_in_use' })
  await assert.rejects(p.listenLocal('file', () => {}), { code: 'invalid_port' })
})

test('shared_data_dir: only a native absolute override replaces the data directory', t => {
  const dir = mkdtempSync(join(tmpdir(), 'github-wake-data-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const machine = fake([], { GITHUB_WAKE_DATA_DIR: dir })
  assert.equal(machine.dataDir, dir)
  assert.equal(dirname(machine.dataFile()), dir)
  assert.equal(fake([], { GITHUB_WAKE_DATA_DIR: 'relative', XDG_DATA_HOME: '/data' }).dataDir, '/data/github-wake')
  assert.equal(fake([], { GITHUB_WAKE_DATA_DIR: 'C:\\shared' }, 'win32').dataDir, 'C:\\shared')
})

test('git_origin: local Git metadata prefers a valid origin and otherwise requires a single GitHub repository', t => {
  const dir = mkdtempSync(join(tmpdir(), 'github-wake-git-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const git = join(dir, '.git')
  const config = join(git, 'config')
  mkdirSync(git)
  const gitRepo = platform().gitRepo
  const addresses = [
    'https://github.com/org/example.git', 'ssh://git' + '@' + 'github.com/org/example',
    'git' + '@' + 'github.com:org/example.git', 'https://example-user:synthetic-value' + '@' + 'github.com/org/example.git'
  ]
  for (const url of addresses) {
    writeFileSync(config, '[remote "upstream"]\n url = https://github.com/org/elsewhere\n[remote "origin"]\n url = "' + url + '" # source\n')
    assert.equal(gitRepo?.(dir), 'org/example')
  }
  writeFileSync(config, '[remote "origin"]\n url = https://github.com.invalid/org/example\n' +
    '[remote "backup"]\n url = https://github.com/org/second.git\n' +
    '[remote "same"]\n url = https://github.com/ORG/SECOND\n')
  assert.equal(gitRepo(dir), 'org/second')
  writeFileSync(config, '[remote "one"]\n url = https://github.com/org/first\n' +
    '[remote "two"]\n url = https://github.com/org/second\n')
  assert.equal(gitRepo(dir), null)
  writeFileSync(config, '[remote "origin"]\n url = https://github.com.invalid/org/example\n')
  assert.equal(gitRepo(dir), null)

  rmSync(config)
  mkdirSync(config)
  assert.equal(gitRepo(dir), null)
  assert.equal(gitRepo('relative'), null)
})

test('git_origin: linked worktrees resolve relative and absolute gitdir and commondir', t => {
  const dir = mkdtempSync(join(tmpdir(), 'github-wake-worktree-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const work = join(dir, 'work')
  const root = join(dir, 'shared')
  const own = join(root, 'worktrees', 'example')
  mkdirSync(work)
  mkdirSync(own, { recursive: true })
  const pointer = join(work, '.git')
  const commondir = join(own, 'commondir')
  const gitRepo = platform().gitRepo
  writeFileSync(join(own, 'config'), '[remote "origin"]\n url = https://github.com/org/standalone.git\n')
  writeFileSync(join(root, 'config'), '[remote "origin"]\n url = https://github.com/org/shared.git\n')
  for (const path of ['../shared/worktrees/example', own]) {
    writeFileSync(pointer, 'gitdir: ' + path + '\n')
    assert.equal(gitRepo(work), 'org/standalone')
  }
  writeFileSync(commondir, '../..\n')
  assert.equal(gitRepo(work), 'org/shared')
  writeFileSync(commondir, root + '\n')
  assert.equal(gitRepo(work), 'org/shared')
  writeFileSync(commondir, 'invalid\n')
  assert.equal(gitRepo(work), null)
  writeFileSync(pointer, 'malformed\n')
  assert.equal(gitRepo(work), null)
  rmSync(pointer)
  symlinkSync(root, pointer, 'dir')
  assert.equal(gitRepo(work), null)
})

test('platform_paths: the running Orca’s bundled CLI is found without PATH or ORCA_CLI_COMMAND', () => {
  const winRes = 'D:\\Apps\\orca\\resources'
  const winCli = winRes + '\\bin\\orca.exe'
  const env = { PATH: 'C:\\cli', LOCALAPPDATA: 'C:\\data' }
  assert.equal(fake([winCli], env, 'win32', undefined, winRes).resolve('orca'), winCli)
  assert.equal(fake([winCli, 'C:\\cli\\orca.exe'], env, 'win32', undefined, winRes).resolve('orca'), winCli)
  assert.throws(() => fake([winRes + '\\bin\\orca.cmd'], env, 'win32', undefined, winRes).resolve('orca'), { code: 'orca_missing' })
  const macRes = '/Applications/Orca.app/Contents/Resources'
  assert.equal(fake([macRes + '/bin/orca'], {}, 'darwin', undefined, macRes).resolve('orca'), macRes + '/bin/orca')
  const linuxRes = '/tmp/.mount_orca/resources'
  assert.equal(fake([linuxRes + '/bin/orca-ide', linuxRes + '/bin/orca'], {}, 'linux', undefined, linuxRes).resolve('orca'),
    linuxRes + '/bin/orca-ide')
  assert.equal(fake(['/alt/orca-ide', linuxRes + '/bin/orca-ide'], { ORCA_CLI_COMMAND: '/alt/orca-ide' }, 'linux', undefined, linuxRes)
    .resolve('orca'), '/alt/orca-ide')
  assert.equal(fake(['/bin/orca-ide'], { PATH: '/bin' }, 'linux', undefined, 'relative/resources').resolve('orca'), '/bin/orca-ide')
  assert.throws(() => fake([], {}, 'linux', undefined, linuxRes).resolve('gh'), { code: 'gh_missing' })
})
