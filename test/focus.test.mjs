import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import * as focus from '../plugin/src/focus.mjs'
import { platform } from '../plugin/src/platform.mjs'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { bindAccount } from '../plugin/src/store.mjs'
import { fixture } from './support.mjs'

test('focus_identity: resolves only a unique, verified local workspace and repository', async t => {
  const { focusedRepos } = await import('../plugin/src/focus.mjs')
  const ctx = fixture(t)
  bindAccount(ctx.db, '11', ctx.now())
  ctx.db.exec(`
    INSERT INTO subscriptions VALUES ('11', '31', 'org/first', NULL, 1, '[]', '[]');
    INSERT INTO subscriptions VALUES ('11', '32', 'org/second', NULL, 1, '[]', '[]');
  `)
  const local = { id: 'first', hostId: 'local', name: 'local name', projectId: 'project', path: dirname(ctx.path) }
  const other = { id: 'second', hostId: 'local', name: 'org/second', path: join(dirname(ctx.path), 'absent') }
  const remote = { id: 'remote', hostId: 'ssh:sample', name: 'org/first' }
  const spaces = { workspaces: [local, other, remote], truncated: false }
  const projects = { projects: [{ id: 'project', hostId: 'local', name: 'ORG/first' }], truncated: false }
  const terminals = { first: { terminals: [{ id: 'term_first' }], truncated: false },
    second: { terminals: [{ id: 'term_second' }], truncated: false } }
  repo(local.path, '', 'second')
  let reads = 0
  ctx.platform.gitRepo = path => { reads++; return path === local.path ? 'org/second' : null }
  ctx.host.call = async (method, input) => {
    if (method === 'workspace.list') return spaces
    if (method === 'project.list') return projects
    if (method === 'terminal.list') return terminals[input.workspaceId]
    assert.fail('unexpected host call')
  }
  const expected = [{ repo: 'org/second', path: '' }]
  assert.deepEqual(await focusedRepos(ctx, { workspaceId: 'first' }), expected)
  assert.deepEqual(await focusedRepos(ctx, { terminals: [{ id: 'term_first' }] }), expected)
  assert.equal(reads, 1)
  assert.equal(await focusedRepos(ctx, { workspaceId: 'second' }), null)
  for (const input of [null, { workspaceId: 'remote' }, { displayName: 'org/first' },
    { branch: 'org/first' }, { workspaceId: 'unknown', terminals: [{ id: 'term_first' }] }]) {
    assert.equal(await focusedRepos(ctx, input), null)
  }
  spaces.truncated = true
  assert.equal(await focusedRepos(ctx, { workspaceId: 'first' }), null)
  spaces.truncated = false
  spaces.workspaces.push({ ...local })
  assert.equal(await focusedRepos(ctx, { workspaceId: 'first' }), null)
  spaces.workspaces.pop()
  terminals.second.truncated = true
  const context = { terminals: [{ id: 'term_first' }] }
  assert.equal(await focusedRepos(ctx, context), null)
  terminals.second.truncated = false
  terminals.second.terminals.push({ id: 'term_first' })
  assert.equal(await focusedRepos(ctx, context), null)
})

function repo(root, path, name) {
  const git = join(root, path, '.git')
  mkdirSync(git, { recursive: true })
  writeFileSync(join(git, 'config'), '[remote "origin"]\n url = https://github.com/org/' + name + '.git\n')
}

test('nested_repos', async t => {
  const ctx = fixture(t)
  const root = dirname(ctx.path)
  ctx.platform = platform()
  ctx.host.call = async () => ({ truncated: false, workspaces: [{ id: 'w', hostId: 'local', path: root }] })
  for (const path of ['', 'apps/b', 'apps/a']) repo(root, path, path.slice(5) || 'root')
  const read = () => focus.focusedRepos(ctx, { workspaceId: 'w' })
  assert.deepEqual(await read(), [{ path: '', repo: 'org/root' }, { path: 'apps/a', repo: 'org/a' }, { path: 'apps/b', repo: 'org/b' }])
  repo(root, 'new', 'new')
  assert.equal((await read()).length, 3)
  ctx.clock.advance(60000)
  assert.equal((await read()).length, 4)
})

test('non_repo_root', async t => {
  const root = dirname(fixture(t).path)
  for (const path of ['a','b']) repo(root, path, path)
  assert.deepEqual((await focus.findRepos(root, platform())).map(x => x.path), ['a','b'])
})

test('scan_skips_and_caps', async t => {
  const root = dirname(fixture(t).path)
  for (const path of ['.worktrees/x','node_modules/y','.secrets/z','a/b/c/d']) {
    mkdirSync(join(root, path, '.git'), { recursive: true })
  }
  symlinkSync(join(root, 'a/b/c/d'), join(root, 'link'))
  let reads = 0
  const machine = { gitRepo() { reads++; return 'org/test' } }
  assert.deepEqual(await focus.findRepos(root, machine), [])
  for (let i = 0; i < 2010; i++) mkdirSync(join(root, 'repo' + i, '.git'), { recursive: true })
  await focus.findRepos(root, machine)
  assert.ok(reads >= 1996 && reads <= 1999)
})

test('no_repos_empty: a known folder without repositories scopes the panel to nothing', async t => {
  const ctx = fixture(t)
  ctx.platform = platform()
  ctx.host.call = async () => ({ truncated: false, workspaces: [{ id: 'w', hostId: 'local', path: dirname(ctx.path) }] })
  assert.deepEqual(await focus.focusedRepos(ctx, { workspaceId: 'w' }), [])
})
