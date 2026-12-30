import assert from 'node:assert/strict'
import { test } from 'node:test'
import { attachPanel, readSettings, summary } from '../plugin/src/view.mjs'
import { subscribe, unsubscribe } from '../plugin/src/ownership.mjs'
import { ingest } from '../plugin/src/queue.mjs'
import { latest, writeVersion } from '../plugin/src/playbooks.mjs'
import { bindAccount, transaction } from '../plugin/src/store.mjs'
import { fixture, initialBook, samplePlaybook, thread } from './support.mjs'

test('panel_questions: summarizes an offline subscription, an unsupported job, errors and open questions', async t => {
  const ctx = fixture(t)
  bindAccount(ctx.db, '11', ctx.now())
  ctx.db.exec("UPDATE scan SET error='timeout'")
  ctx.connection = 'port_in_use'
  ctx.api.repo = async full_name => ({ id: '31', full_name })
  ctx.db.exec("INSERT INTO targets VALUES ('old', 'workspace', 'term_old', 'codex', 'session')")
  await subscribe(ctx, 'old', 'org/example', { ...initialBook(ctx, 'old'), reasons: ['mention'] })
  const [job] = ingest(ctx, [
    thread('2026-01-01T10:01:00Z', { subject: { type: 'Release', title: 'Example release' } }),
    thread('2026-01-01T10:02:00Z', { id: '22', repository: { id: 32, full_name: 'org/unowned' } })
  ])
  ctx.db.prepare("UPDATE jobs SET state='soru_bekliyor' WHERE job_id=?").run(job.job_id)
  ctx.db.prepare(`
    INSERT INTO questions(question_id, account_id, job_id, target_id, question, asked_by, ask_request_id, asked_lease_id, notified_at)
    VALUES ('q', '11', ?, 'old', 'Owner decision?', 'old', 'ask', 'lease', ?)
  `).run(job.job_id, ctx.now())
  ctx.db.prepare("INSERT INTO wake_groups VALUES ('warn', 'old', 'uncertain', ?)").run(ctx.now())
  const view = summary(ctx)
  assert.equal(view.connection, 'port_in_use')
  assert.equal(view.scan.account_id, '11')
  assert.equal(view.scan.error, 'timeout')
  assert.equal(view.targets[0].state, 'offline')
  assert.equal(view.targets[0].needs_review, true)
  assert.deepEqual(view.repositories[0].subscription.reasons, ['mention'])
  assert.equal(view.repositories[0].jobs[0].supported, false)
  assert.equal(view.repositories[1].subscription, null)
  assert.equal(view.questions.length, 1)
  assert.equal(view.questions[0].notification, 'failed')
  assert.equal(Object.hasOwn(view, 'pair_choices'), false)
})

test('panel_controls: strictly validates settings, shares refresh limits and stops only its own handlers', async t => {
  const ctx = fixture(t)
  const handlers = new Map()
  const posts = []
  const written = []
  const saved = { ...ctx.settings, trash_gmail: true }
  ctx.settings = readSettings(saved)
  const orca = {
    panels: {
      handle(name, handler) {
        handlers.set(name, handler)
        return { dispose: () => handlers.delete(name) }
      },
      post: (...event) => posts.push(event)
    },
    host: { call: async () => ({ ok: true }) },
    settings: {
      set: async (key, value) => {
        written.push([key, value, ctx.settings.mode])
        saved[key] = value
      },
      get: async () => ({ ...saved })
    }
  }
  bindAccount(ctx.db, '11', ctx.now())
  ctx.db.prepare('UPDATE scan SET next_at=?').run(ctx.now() + 60_000)
  let remote = 0
  ctx.api.account = async () => '11'
  ctx.api.request = async () => { remote++; return { status: 200, headers: {}, data: [] } }
  const panel = attachPanel(orca, ctx)
  assert.deepEqual([...handlers.keys()], ['hideRepo', 'unhideRepo', 'preview', 'summary', 'events', 'configure', 'refresh', 'transferQuestion',
    'playbookHistory', 'savePlaybook', 'restorePlaybook'])
  assert.deepEqual(summary(ctx).settings, { mode: 'observe', close: 'read', locale: 'en', wake_limit: '10', feedback: 'ask' })
  await assert.rejects(() => handlers.get('configure')({ wake_limit: '7' }), /invalid_settings/)
  await assert.rejects(() => handlers.get('configure')({ wake_limit: 10 }), /invalid_settings/)
  await assert.rejects(() => handlers.get('configure')({ feedback: 'always' }), /invalid_settings/)
  assert.equal(readSettings({ mode: 'active' }).feedback, 'ask')
  await assert.rejects(() => handlers.get('configure')({ trash_gmail: false }), /invalid_settings/)
  await assert.rejects(() => handlers.get('configure')({ mode: 'active', close: 'incorrect' }), /invalid_settings/)
  assert.equal(written.length, 0)
  const enabled = await handlers.get('configure')({ close: 'done', mode: 'active' })
  assert.deepEqual(written, [['close', 'done', 'observe'], ['mode', 'active', 'observe']])
  assert.equal(enabled.mode, 'active')
  assert.deepEqual(enabled, { mode: 'active', close: 'done', locale: 'en', wake_limit: '10', feedback: 'ask' })
  const paused = await handlers.get('configure')({ mode: 'observe' })
  assert.deepEqual(written.at(-1), ['mode', 'observe', 'observe'])
  assert.equal(paused.mode, 'observe')
  assert.equal((await handlers.get('refresh')()).next_at, ctx.now() + 60_000)
  assert.equal(remote, 0)
  ctx.clock.advance(60_000)
  await Promise.all([handlers.get('refresh')(), handlers.get('refresh')()])
  assert.equal(remote, 1)
  assert.ok(posts.every(([name]) => name === 'changed'))
  await panel.dispose()
  assert.equal(handlers.size, 0)
  assert.equal(ctx.db.isOpen, true)
})

test('panel: exposes browser links for issues, pull requests and repositories', t => {
  const ctx = fixture(t)
  bindAccount(ctx.db, '11', ctx.now())
  ingest(ctx, [
    thread('2026-01-01T10:01:00Z', { subject: {
      type: 'Issue', url: 'https://api.github.com/repos/org/example/issues/3'
    } }),
    thread('2026-01-01T10:02:00Z'),
    thread('2026-01-01T10:03:00Z', { subject: {
      type: 'Release', url: 'https://api.github.com/repos/org/example/releases/4'
    } }),
    thread('2026-01-01T10:04:00Z', { subject: {
      type: 'Issue', url: 'https://api.github.com/repos/org/other/issues/5'
    } }),
    thread('2026-01-01T10:05:00Z', { repository: { id: 32, full_name: 'org/..' } })
  ])
  const jobs = summary(ctx).repositories.find(repo => repo.repo_id === '31').jobs
  assert.deepEqual(jobs.map(job => job.web_url), [
    'https://github.com/org/example/issues/3', 'https://github.com/org/example/pull/7',
    'https://github.com/org/example', 'https://github.com/org/example'
  ])
  assert.ok(jobs.every(job => !Object.hasOwn(job, 'subject_url')))
  assert.equal(summary(ctx).repositories.find(repo => repo.repo_id === '32').jobs[0].web_url, null)
})

test('panel_controls: transferring a question reevaluates delivery for the previous owner', async t => {
  const ctx = fixture(t)
  bindAccount(ctx.db, '11', ctx.now())
  ctx.db.exec("INSERT INTO targets VALUES ('next', 'workspace', 'term_next', 'codex', 'session')")
  const [job] = ingest(ctx, [thread('2026-01-01T10:01:00Z')])
  ctx.db.prepare("UPDATE jobs SET state='soru_bekliyor' WHERE job_id=?").run(job.job_id)
  ctx.db.prepare(`INSERT INTO questions(question_id, account_id, job_id, target_id, question, asked_by, ask_request_id, asked_lease_id)
    VALUES ('q', '11', ?, 'old', 'Question', 'old', 'ask', 'lease')`).run(job.job_id)
  const handlers = new Map()
  let reevaluated
  ctx.settingsChanged = () => { [reevaluated] = summary(ctx).questions }
  const panel = attachPanel({
    panels: { handle(name, fn) {
      handlers.set(name, fn)
      return { dispose: () => handlers.delete(name) }
    }, post() {} },
    host: { async call(method) {
      if (method === 'workspace.list') return { workspaces: [{ id: 'workspace', hostId: 'local' }], truncated: false }
      if (method === 'terminal.list') return { terminals: [{ id: 'term_next' }], truncated: false }
      if (method === 'agents.list') return { agents: [{ terminalId: 'term_next', agent: 'codex', sessionId: 'session', state: 'done' }] }
      assert.fail('unexpected host call: ' + method)
    } }
  }, ctx)
  t.after(() => panel.dispose())
  assert.deepEqual(await handlers.get('transferQuestion')({ question_id: 'q', target_id: 'next' }), { target_id: 'next' })
  assert.equal(reevaluated?.target_id, 'next')
})

async function bookPanel(t) {
  const ctx = fixture(t)
  bindAccount(ctx.db, '11', ctx.now())
  ctx.api.repo = async full_name => ({ id: '31', full_name })
  await subscribe(ctx, 'agent', 'org/example', initialBook(ctx, 'agent'))
  const handlers = new Map()
  const posts = []
  const panel = attachPanel({
    panels: { handle(name, handler) {
      handlers.set(name, handler)
      return { dispose: () => handlers.delete(name) }
    }, post: name => posts.push(name) },
    host: { call: async method => method === 'workspace.list' ? { workspaces: [], truncated: false } : {} }
  }, ctx)
  t.after(() => panel.dispose())
  return { ctx, posts, call: (name, input) => handlers.get(name)?.(input) }
}

test('panel_books: an unsubscribed repository retains editable history with no waiting jobs', async t => {
  const { ctx, posts, call } = await bookPanel(t)
  unsubscribe(ctx, 'agent', 'org/example', 1)
  const repo = { repo_id: '31' }
  const [repository] = (await call('summary')).repositories
  assert.equal(repository?.subscription, null)
  assert.deepEqual(repository.jobs, [])
  assert.equal(repository.playbook.text, samplePlaybook)
  assert.deepEqual((await call('playbookHistory', repo)).map(row => row.version), [1])
  assert.deepEqual(await call('savePlaybook', { ...repo, base_version: 1,
    text: 'Updated local repository playbook.\nKeep the next line.' }), { version: 2 })
  assert.deepEqual(await call('restorePlaybook', { ...repo, base_version: 2, version: 1 }), { version: 3 })
  const history = await call('playbookHistory', repo)
  assert.deepEqual(history.map(row => row.version), [3, 2, 1])
  assert.equal(history[0].text, samplePlaybook)
  assert.equal(history[0].changed_by, 'panel')
  await assert.rejects(call('restorePlaybook', { ...repo, base_version: 3, version: 4 }), /version_unavailable/)
  await assert.rejects(call('savePlaybook', { repo_id: '32', base_version: 0, text: samplePlaybook }), /repo_unavailable/)
  assert.ok(posts.includes('changed') && posts.includes('eventsChanged'))
})

test('panel_conflict: stale edits and restores return the current repository version', async t => {
  const { ctx, call } = await bookPanel(t)
  const repo = { account_id: '11', repo_id: '31', repo: 'org/example' }
  const agentText = 'The agent received a new revision from the owner.'
  transaction(ctx.db, () => writeVersion(ctx, repo, agentText, 1, { target_id: 'agent', provider: 'codex' }))
  const conflict = { error: 'playbook_conflict', current: { text: agentText, version: 2 } }
  assert.deepEqual(await call('savePlaybook', { repo_id: '31', base_version: 1, text: samplePlaybook }), conflict)
  assert.deepEqual(await call('restorePlaybook', { repo_id: '31', base_version: 1, version: 1 }), conflict)
  assert.equal(latest(ctx.db, repo).version, 2)
  assert.equal(latest(ctx.db, repo).text, agentText)
})

test('scope_before_limit: panel filters event rows but retains the unscoped error flag', async t => {
  const { ctx, call } = await bookPanel(t)
  const insert = ctx.db.prepare("INSERT INTO events (at_ms, type, repo, detail) VALUES (?, ?, ?, '{}')")
  for (let i = 0; i < 51; i++) insert.run(ctx.now(), 'hata', 'org/second')
  ctx.focusedRepos = [{ repo: 'org/example', path: '' }]
  const result = await call('events', { repos: ['ORG/EXAMPLE'] })
  assert.deepEqual(result.rows.map(row => row.repo), ['org/example'])
  assert.equal(result.has_error, true)
  assert.equal((await call('summary')).focused_repos[0].repo, 'org/example')
  assert.equal((await call('events')).rows.length, 50)
})

test('targets_three_keys', t => {
  const ctx = fixture(t)
  ctx.db.exec("INSERT INTO targets VALUES ('old','w','a','codex','s')")
  const live = { workspace_id: 'w', terminal_id: 'b', provider: 'codex', session_id: 's', state: 'done' }
  assert.equal(summary(ctx, [live]).targets[0].state, 'done')
  assert.equal(summary(ctx, [live, { ...live, terminal_id: 'c' }]).targets[0].state, 'ambiguous')
})

test('hidden_filtered', async t => {
  const { ctx, call } = await bookPanel(t)
  ctx.focusedRepos = [{ repo: 'ORG/EXAMPLE', path: '' }]
  await call('hideRepo', { repo_id: '31' })
  assert.deepEqual(summary(ctx).focused_repos, [])
  assert.deepEqual((await call('events')).rows, [])
  await call('unhideRepo', { repo_id: '31' })
  ctx.focusedRepos.push({ repo: 'org/new', path: 'new' })
  assert.deepEqual(summary(ctx).focused_repos.map(r => r.repo_id), ['31', null])
})

test('choices_focused', t => {
  const ctx = fixture(t)
  const live = ['a','b'].map(workspace_id => ({ workspace_id, terminal_id: workspace_id }))
  assert.equal(summary(ctx, live).choices.length, 2)
  ctx.focusContext = { workspaceId: 'a' }
  assert.deepEqual(summary(ctx, live).choices.map(x => x.terminal_id), ['a'])
})

test('preview_expires', async t => {
  const ctx = fixture(t)
  const posts = []
  const handlers = {}
  attachPanel({ panels: { handle(name, fn) { handlers[name] = fn }, post: name => posts.push(name) } }, ctx)
  const first = await handlers.preview({ section: 'settings' })
  const input = { section: 'pending', repoId: '31', jobId: 'x' }
  const { previewId } = await handlers.preview(input)
  assert.ok(previewId > first.previewId)
  assert.deepEqual(posts, ['changed','changed'])
  for (const ms of [0,59999]) {
    ctx.clock.advance(ms)
    assert.deepEqual(summary(ctx).preview, { ...input, previewId })
  }
  ctx.clock.advance(1)
  assert.equal(Object.hasOwn(summary(ctx), 'preview'), false)
})

test('hide_reevaluates_wakes', async t => {
  const { ctx, call } = await bookPanel(t)
  let calls = 0
  ctx.settingsChanged = async () => { calls++ }
  await call('hideRepo', { repo_id: '31' })
  await call('unhideRepo', { repo_id: '31' })
  assert.equal(calls, 2)
})

test('panel: a job merged into a newer one no longer has its own card', t => {
  const ctx = fixture(t)
  bindAccount(ctx.db, '11', ctx.now())
  const [older, newer] = ingest(ctx, [thread('2026-01-01T10:01:00Z'), thread('2026-01-01T10:02:00Z')])
  ctx.db.prepare("UPDATE jobs SET state='tamam', result='merged' WHERE job_id=?").run(older.job_id)
  assert.deepEqual(summary(ctx).repositories[0].jobs.map(row => row.job_id), [newer.job_id])
})
