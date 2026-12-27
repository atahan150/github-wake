import { assert, mount, mockHost, mountWorker, test } from 'orca/testing'
import * as worker from './src/worker.mjs'
import { start } from './src/worker.mjs'
import { ask, notify } from './src/questions.mjs'
import { bindAccount, openStore } from './src/store.mjs'
import { current, identify } from './src/targets.mjs'
import { sender } from './src/sender.mjs'

import * as postPanel from './src/panel.tsx'
import { attachPanel, defaultSettings } from './src/view.mjs'
test('offline_gate: health is offline without terminal calls', async () => {
  const host = mockHost()
  const mounted = await mountWorker(worker, { host })
  try {
    assert.deepEqual(await mounted.request('health'), { profile: 'offline' })
  } finally {
    await mounted.deactivate()
  }
  assert.equal(host.calls.filter(call => call.method.startsWith('terminal.')).length, 0)
  assert.equal(host.refusals.length, 0)
})

test('session_replaced: Orca host identity uses workspace, terminal and the active session', async () => {
  const db = openStore(':memory:')
  const host = mockHost({ capabilities: ['workspace:read', 'agent:read'], results: {
    'workspace.list': { workspaces: [
      { id: 'workspace', hostId: 'local', kind: 'folder', name: 'Example', path: '/sample', branch: null }
    ], truncated: false },
    'terminal.list': { terminals: [{ id: 'term_a' }], truncated: false },
    'agents.list': { agents: [
      { terminalId: 'term_a', agent: 'codex', sessionId: 'original', state: 'done', stateStartedAt: 0, title: null }
    ] }
  } })
  const mounted = await mountWorker({
    default(orca) {
      const ctx = { db, host: orca.host, id: () => 'target' }
      orca.panels.handle('identify', input => identify(ctx, input))
      orca.panels.handle('current', ({ target_id }) => current(ctx, target_id))
    }
  }, { host })
  try {
    const identified = await mounted.request('identify', { terminal_handle: 'term_a' })
    assert.equal(identified.session_id, 'original')
    assert.equal(host.callsOf('workspace.list').length, 1)
    assert.equal(host.callsOf('terminal.list').length, 1)
    assert.equal(host.callsOf('agents.list').length, 1)
    assert.equal(host.refusals.length, 0)
    host.respond('agents.list', { agents: [
      { terminalId: 'term_a', agent: 'codex', sessionId: 'replacement', state: 'done', stateStartedAt: 0, title: null }
    ] })
    await assert.rejects(mounted.request('current', { target_id: identified.target_id }), /offline/)
  } finally {
    await mounted.deactivate()
    db.close()
  }
})

test('question_notice: Orca shows one fixed notice and the open question survives a panel reopen', async () => {
  const db = openStore(':memory:')
  const host = mockHost({ results: { 'notifications.show': { delivered: true },
    'workspace.list': { workspaces: [], truncated: false } } })
  const ctx = { db, settings: { ...defaultSettings, mode: 'active', locale: 'tr' },
    now: () => Date.parse('2026-01-01T10:00:00Z'), id: () => 'question' }
  bindAccount(db, '11', ctx.now())
  db.prepare(`INSERT INTO jobs(job_id, account_id, thread_id, updated_at, repo_id, repo, reason,
    subject_type, title, state, lease_id, lease_target_id, expires_at)
    VALUES ('job', '11', '21', '2026-01-01T10:01:00Z', '31', 'org/example', 'mention', 'Issue',
      'Example', 'isleniyor', 'lease', 'target', ?)`).run(ctx.now() + 600_000)
  let controls
  const mounted = await mountWorker({
    default(orca) {
      controls = attachPanel(orca, ctx)
      orca.panels.handle('ask', async () => {
        const id = ask(ctx, { job_id: 'job', target_id: 'target', lease_id: 'lease',
          request_id: 'request', question: 'Private question' })
        const delivered = await notify({ ...ctx, host: orca.host }, id)
        controls.publish()
        return delivered
      })
    },
    async deactivate() { await controls.dispose() }
  }, { host })
  const panelHost = mockHost({ requests: { summary: () => mounted.request('summary'), events: { rows: [], has_error: false } } })
  try {
    const first = await mount(postPanel, { host: panelHost, locale: 'tr' })
    try {
      assert.equal(first.find({ text: 'Private question' }), null)
      assert.equal(await mounted.request('ask'), true)
      assert.equal((await mounted.request('summary')).questions.length, 1)
    } finally {
      await first.unmount()
    }
    const reopened = await mount(postPanel, { host: panelHost, locale: 'tr' })
    try {
      await reopened.settled()
      await reopened.toggle({ type: 'Collapsible', label: 'Yanıt bekleyen · 1' })
      assert.ok(reopened.find({ text: 'Private question' }))
      assert.ok(reopened.find({ text: 'Bildirim iletildi' }))
      assert.equal(reopened.refusals.length, 0)
    } finally {
      await reopened.unmount()
    }
    assert.deepEqual(host.callsOf('notifications.show'), [{ title: 'GitHub işi için yanıt gerekiyor' }])
    assert.equal(host.refusals.length, 0)
  } finally {
    await mounted.deactivate()
    db.close()
  }
})

test('plugin_sender: Orca sends as the local plugin without changing any terminal', async () => {
  const db = openStore(':memory:')
  const sent: string[][] = []
  const host = mockHost({ results: {
    'workspace.list': { workspaces: [
      { id: 'w', hostId: 'local', kind: 'folder', name: 'Example', path: '/sample', branch: null }
    ], truncated: false },
    'terminal.list': { terminals: [{ id: 'term_a', title: 'Example' }], truncated: false },
    'agents.list': { agents: [
      { terminalId: 'term_a', agent: 'codex', sessionId: 'session', state: 'done', stateStartedAt: 0, title: null }
    ] }
  } })
  const mounted = await mountWorker({
    default(orca) {
      const ctx = { db, host: orca.host, now: Date.now, id: () => 'target', settings: { mode: 'active', locale: 'en' },
        manifest: { id: 'orca-test' }, platform: { async run(_tool: string, args: string[]) {
          sent.push(args)
          return { exit: 0, stdout: JSON.stringify({ ok: true, result: { messageId: 'msg_example' } }) }
        } } }
      const outbound = sender(ctx)
      orca.panels.handle('send', async input => outbound.send(await identify(ctx, input)))
      orca.panels.handle('stop', () => outbound.stop())
    }
  }, { host })
  try {
    assert.equal(await mounted.request('send', { terminal_handle: 'term_a' }), 'accepted')
    assert.equal(sent.length, 1)
    assert.deepEqual(sent[0].slice(0, 6), ['orchestration', 'send', '--from', 'plugin:local.orca-test', '--to', 'term_a'])
    assert.equal(host.callsOf('terminal.create').length, 0)
    assert.equal(host.callsOf('terminal.sendText').length, 0)
    assert.equal(host.callsOf('agent.launch').length, 0)
    await mounted.request('stop')
    assert.equal(host.callsOf('terminal.close').length, 0)
    assert.equal(host.refusals.length, 0)
  } finally {
    await mounted.deactivate()
    db.close()
  }
})

test('panel_questions: starts closed and shows a localized question count on every mount', async () => {
  for (const locale of ['en', 'tr']) {
    const data = {
      settings: { mode: 'observe', close: 'read', locale },
      now: 0, scan: { last_success: null, next_at: 60_000, error: 'timeout', frozen: false },
      connection: 'ready', delivery_error: null,
      targets: [{ target_id: 'old', provider: 'codex', state: 'offline', needs_review: false, wake_count: 0 }], choices: [],
      questions: [{ question_id: 'q', question: 'Owner decision?', notification: 'failed', repo: 'org/example' }],
      repositories: [{ repo_id: '31', repo: 'org/example', subscription: { target_id: 'old', reasons: [], subject_types: [] },
        jobs: [{ job_id: 'job', title: 'Example release', subject_type: 'Release', supported: false,
          state: 'bekliyor', expires_at: null, close_state: 'deferred', updated_at: '2026-01-01T10:01:00Z',
          web_url: 'https://github.com/org/example' }] }]
    }
    const host = mockHost({ requests: { summary: data, events: { rows: [], has_error: false } } })
    for (let open = 0; open < 2; open++) {
      const panel = await mount(postPanel, { host, locale })
      try {
        await panel.settled()
        const questions = { type: 'Collapsible', label: locale === 'tr' ? 'Yanıt bekleyen · 1' : 'Awaiting reply · 1' }
        assert.equal(panel.find(questions)?.props.open, false)
        assert.equal(panel.find({ text: 'Owner decision?' }), null)
        await panel.toggle(questions)
        assert.equal(panel.find(questions)?.props.open, true)
        assert.ok(panel.find({ text: 'Owner decision?' }))
        assert.ok(panel.find({ text: locale === 'tr' ? 'Bildirim iletilemedi' : 'Notification failed' }))
        assert.ok(panel.find({ text: 'org/example' }))
        assert.ok(panel.find({ text: locale === 'tr' ? 'codex · Çevrimdışı' : 'codex · Offline' }))
        assert.equal(panel.errors.length, 0)
        assert.equal(panel.refusals.length, 0)
      } finally {
        await panel.unmount()
      }
    }
  }
})

test('panel_questions: a successful reload clears its old error', async () => {
  let fail = true
  const host = mockHost({ requests: { events: { rows: [], has_error: false }, summary: () => {
    if (fail) throw new Error('temporary failure')
    return {
      settings: { ...defaultSettings }, now: 0, scan: { last_success: null, next_at: 0, error: null, frozen: false },
      connection: 'ready', delivery_error: null, targets: [], choices: [], repositories: [], questions: []
    }
  } } })
  const panel = await mount(postPanel, { host })
  try {
    await panel.settled()
    assert.ok(panel.find({ text: 'The action did not complete.' }))
    fail = false
    await panel.post('changed', null)
    await panel.settled()
    assert.ok(panel.find({ text: 'Paused' }))
    assert.equal(panel.find({ text: 'The action did not complete.' }), null)
  } finally {
    await panel.unmount()
  }
})

test('panel_events: filters single rows and keeps the last-hour warning on its tab in both languages', async () => {
  for (const locale of ['en', 'tr'] as const) {
    const data = bookData(locale)
    const tr = locale === 'tr'
    const scan = { id: 3, type: 'tarama_tamamlandi', at_ms: 7_005, repo: null, detail: {} }
    const wake = { id: 2, type: 'uyandirma_gonderildi', at_ms: 7_000, repo: 'org/first',
      detail: { local_seconds: 5.25, github_seconds: 7 } }
    const failure = { id: 1, type: 'hata', at_ms: 6_000, repo: 'org/first',
      detail: { code: 'sender_not_visible' } }
    let hasError = true
    const requests: unknown[] = []
    const host = mockHost({ requests: { summary: data, events: input => {
      requests.push(input)
      return { rows: input?.errors_only ? [failure] : input?.show_scans ? [scan, wake, failure] : [wake, failure],
        has_error: hasError }
    } } })
    const panel = await mount(postPanel, { host, locale })
    try {
      const tab = { type: 'Button', text: tr ? 'Olaylar' : 'Events' }
      const scans = { type: 'Switch', label: tr ? 'Taramaları göster' : 'Show scans' }
      const errors = { type: 'Switch', label: tr ? 'Yalnız hatalar' : 'Only errors' }
      const scanRow = { type: 'ListItem', text: tr ? /Tarama tamamlandı/ : /Scan completed/ }
      const wakeRow = { type: 'ListItem', text: tr ? /Uyandırma gönderildi/ : /Wake-up sent/ }
      assert.equal(panel.find(tab)?.props.icon, 'warning')
      await panel.press({ type: 'Button', text: tr ? 'Olaylar' : 'Events' })
      assert.equal(panel.find(scanRow), null)
      assert.ok(panel.find(wakeRow))
      assert.equal(panel.findAll({ type: 'Text', text: /org\/first/ }).length, 0)
      assert.ok(panel.find({ type: 'Text', text: /first ·/ }))
      assert.equal(panel.findAll({ type: 'RelativeTime' }).length, 2)
      await panel.press(wakeRow)
      assert.equal(panel.find({ type: 'Button', text: tr ? '‹ Geri' : '‹ Back' })?.props.variant, 'outline')
      assert.ok(panel.find({ type: 'Text', text: tr ? /5,25 sn yerel kayıttan/ : /5.25 s from local record/ }))
      await panel.press({ type: 'Button', text: tr ? '‹ Geri' : '‹ Back' })
      await panel.toggle(scans)
      assert.ok(panel.find(scanRow))
      assert.deepEqual(requests.at(-1), { show_scans: true })
      await panel.toggle(errors)
      assert.equal(panel.find(scanRow), null)
      assert.equal(panel.find(wakeRow), null)
      assert.equal(panel.findAll({ type: 'ListItem' }).length, 1)
      const error = { type: 'ListItem', text: tr ? /Hata/ : /Error/ }
      await panel.press(error)
      assert.ok(panel.find({ type: 'Text', text: tr
        ? 'Gönderici terminali listede görünmüyor' : 'Sender terminal is missing from the list' }))
      assert.deepEqual(requests.at(-1), { show_scans: true, errors_only: true })
      await panel.press({ type: 'Button', text: tr ? '‹ Geri' : '‹ Back' })
      await panel.toggle(errors)
      assert.ok(panel.find(scanRow))
      hasError = false
      await panel.post('eventsChanged', null)
      await panel.settled()
      assert.equal(panel.find(tab)?.props.icon, undefined)
      assert.equal(panel.errors.length, 0)
      assert.equal(panel.warnings.length, 0)
    } finally {
      await panel.unmount()
    }
  }
})

test('panel_events: shows all migration counts in both languages', async () => {
  for (const locale of ['en', 'tr'] as const) {
    const tr = locale === 'tr'
    const data = bookData(locale)
    const host = mockHost({ requests: { summary: data, events: { has_error: false, rows: [
      { id: 1, type: 'veri_tasindi', at_ms: 7_000, repo: null,
        detail: { subscriptions: 7, playbook_versions: 0, jobs: 1234, events: 51 } }
    ] } } })
    const panel = await mount(postPanel, { host, locale })
    try {
      await panel.press({ type: 'Button', text: tr ? 'Olaylar' : 'Events' })
      await panel.press({ type: 'ListItem', text: tr ? /Önceki veriler kopyalandı/ : /Previous data copied/ })
      assert.deepEqual(panel.find({ type: 'KeyValue' })?.props.items, tr ? [
        { label: 'Abonelikler', value: '7' }, { label: 'Talimat sürümleri', value: '0' },
        { label: 'İşler', value: '1.234' }, { label: 'Olaylar', value: '51' }
      ] : [
        { label: 'Subscriptions', value: '7' }, { label: 'Playbook versions', value: '0' },
        { label: 'Jobs', value: '1,234' }, { label: 'Events', value: '51' }
      ])
      assert.equal(panel.errors.length, 0)
      assert.equal(panel.warnings.length, 0)
    } finally {
      await panel.unmount()
    }
  }
})

test('panel_controls: panel and direct worker requests apply the same delivery setting', async () => {
  const db = openStore(':memory:')
  let refreshes = 0
  const context = { db, now: () => 0, settings: { ...defaultSettings }, connection: 'ready', refresh: () => ++refreshes }
  let controls
  const host = mockHost({ results: {
    'workspace.list': { workspaces: [], truncated: false }
  } })
  const worker = await mountWorker({
    default(orca) { controls = attachPanel(orca, context) },
    async deactivate() { await controls.dispose() }
  }, { host })
  const panelHost = mockHost({ requests: {
    summary: () => worker.request('summary'),
    events: () => worker.request('events'),
    configure: input => worker.request('configure', input),
    refresh: () => worker.request('refresh')
  } })
  const panel = await mount(postPanel, { host: panelHost })
  try {
    await panel.settled()
    await panel.press({ type: 'IconButton', label: 'Refresh' })
    assert.equal(refreshes, 1)
    await panel.press({ type: 'IconButton', label: 'Resume delivery' })
    assert.equal(context.settings.mode, 'active')
    await panel.press({ type: 'IconButton', label: 'Pause delivery' })
    assert.equal(context.settings.mode, 'observe')
    await worker.request('configure', { mode: 'active' })
    await assert.rejects(worker.request('configure', { mode: 'observe', close: 'unknown' }), /invalid_settings/)
    assert.equal(context.settings.mode, 'active')
    const result = await worker.request('configure', { mode: 'observe' })
    assert.equal(result.mode, 'observe')
    await panel.post('changed', null)
    await panel.settled()
    assert.ok(panel.find({ type: 'IconButton', label: 'Resume delivery' }))
    assert.equal(panel.refusals.length, 0)
    assert.equal(host.refusals.length, 0)
  } finally {
    await panel.unmount()
    await worker.deactivate()
    db.close()
  }
})

test('observe_then_activate: worker events honor observation and share the pending refresh', async () => {
  const db = openStore(':memory:')
  const time = Date.parse('2026-01-01T10:00:00Z')
  let reads = 0
  let running
  const terminalFor = ({ workspaceId }) => workspaceId === 'workspace-a' ? 'term_target' : 'term_other'
  const host = mockHost({ results: {
    'workspace.list': { workspaces: [
      { id: 'workspace-a', name: 'org/example', hostId: 'local', kind: 'folder', path: '/sample/first', branch: null },
      { id: 'workspace-b', name: 'Other', hostId: 'local', kind: 'folder', path: '/sample/second', branch: null }
    ], truncated: false },
    'terminal.list': input => ({ terminals: [{ id: terminalFor(input) }], truncated: false }),
    'agents.list': input => ({ agents: [
      { terminalId: terminalFor(input), agent: 'codex', state: 'done', sessionId: 'session', stateStartedAt: time, title: null }
    ] }),
  } })
  const mounted = await mountWorker({
    async default(orca) {
      running = await start(orca, { db, profile: 'offline', manifest: {},
        now: () => time, clock: { after: () => () => {} }, id: () => 'job',
        api: { account: async () => '11', async request() {
          reads++
          return { status: 200, headers: {}, data: [{
            id: '21', updated_at: '2026-01-01T10:01:00Z', unread: false, reason: 'mention',
            repository: { id: 31, full_name: 'org/example' }, subject: { type: 'Issue', title: 'Example' }
          }] }
        } }
      })
    },
    async deactivate() { await running.stop() }
  }, { host, events: ['agent.status.changed', 'workspace.changed'] })
  try {
    assert.equal((await mounted.request('configure', { mode: 'active' })).mode, 'active')
    await Promise.all([mounted.request('refresh'), mounted.request('refresh')])
    const unfocused = await mounted.request('summary')
    assert.deepEqual(unfocused.choices.map(choice => choice.terminal_id).sort(), ['term_other', 'term_target'])
    await mounted.emit('workspace.changed', { context: { workspaceId: 'workspace-a', branch: '',
      displayName: 'Example', terminals: [] } })
    await mounted.emit('agent.status.changed', {
      workspaceId: 'workspace-a', terminalId: 'term_target', paneKey: 'pane', state: 'done', receivedAt: time
    })
    const focused = await mounted.request('summary')
    assert.equal(focused.repositories[0].jobs.length, 1)
    assert.deepEqual(focused.choices.map(choice => choice.terminal_id), ['term_target'])
    assert.equal(reads, 1)
    assert.equal(host.callsOf('terminal.create').length, 0)
    assert.equal(host.refusals.length, 0)
  } finally {
    await mounted.deactivate()
    assert.equal(db.isOpen, false)
  }
})

test('settings_details: shows connection and delivery errors without pairing controls', async () => {
  for (const locale of ['en', 'tr'] as const) {
    const tr = locale === 'tr'
    const data = { ...bookData(locale), connection: 'port_in_use', delivery_error: 'refused',
      repositories: [], questions: [] }
    const host = mockHost({ requests: {
      summary: data, events: { rows: [], has_error: false }
    } })
    const panel = await mount(postPanel, { host, locale })
    try {
      await panel.press({ type: 'Button', text: tr ? 'Ayarlar' : 'Settings' })
      const details = { type: 'Collapsible', label: tr ? 'Ayrıntılar' : 'Details' }
      const search = { type: 'Input', label: tr ? 'Oturum ara' : 'Search sessions' }
      await panel.toggle(details)
      assert.equal(panel.find({ text: /eşleştir|pair an agent|pairing code/i }), null)
      assert.equal(panel.find(search), null)
      const fields = panel.find({ type: 'KeyValue' })?.props.items
      assert.ok(fields)
      assert.doesNotMatch(JSON.stringify(fields), /Gönderici kabuğu|Sender shell/)
      assert.equal(panel.find({ type: 'Select', label: tr ? 'Orca oturumu' : 'Orca session' }), null)
      assert.ok(panel.find({ type: 'Callout', text: tr ? 'Yerel port kullanımda.' : 'Local port is in use.' }))
      assert.ok(panel.find({ type: 'Callout', text: tr
        ? 'Gönderim reddedildi.' : 'Delivery was refused.' }))
      assert.equal(panel.errors.length, 0)
      assert.equal(panel.warnings.length, 0)
    } finally {
      await panel.unmount()
    }
  }
})

function bookData(locale: 'en' | 'tr') {
  const subscriber = { target_id: 'owner', reasons: [], subject_types: [] }
  return {
    settings: { ...defaultSettings, locale, mode: 'active' }, now: 5,
    scan: { account_id: '11', last_success: '2026-01-01T10:00:00Z', next_at: 60000, error: null, frozen: false },
    connection: 'ready', delivery_error: null,
    targets: [{ target_id: 'owner', provider: 'codex', state: 'done', title: 'Owner tab', needs_review: false, wake_count: 2 }],
    choices: [{ terminal_id: 'term_next', title: 'Next tab', provider: 'claude', state: 'done' }],
    questions: [{ question_id: 'q', question: 'A question for the owner', notification: 'delivered', repo: 'org/unowned' }],
    repositories: [
      { repo_id: '31', repo: 'org/first', subscription: subscriber, jobs: [],
        playbook: { text: 'First line of the playbook.\nSecond line.', version: 2, changed_at: 1, changed_by: 'panel' } },
      { repo_id: '32', repo: 'org/unowned', subscription: null, jobs: [],
        playbook: { text: 'An unsubscribed playbook with no jobs.', version: 1, changed_at: 0, changed_by: 'panel' } }
    ]
  }
}

test('panel_layout: switches tabs and opens a single repository detail while preserving question transfer', async () => {
  for (const locale of ['en', 'tr'] as const) {
    const tr = locale === 'tr'
    const base = bookData(locale)
    const job = {
      job_id: 'job', title: 'Waiting issue', subject_type: 'Issue', supported: true, state: 'bekliyor',
      expires_at: null, close_state: 'deferred', updated_at: '2026-01-01T10:01:00Z', web_url: 'https://github.com/org/unowned/issues/17'
    }
    const data = { ...base, repositories: [base.repositories[0],
      { ...base.repositories[1], jobs: [job, { ...job, job_id: 'job-2', title: 'Waiting change', subject_type: 'PullRequest' }] },
      { ...base.repositories[1], repo_id: '33', repo: 'org/saved' },
      { ...base.repositories[1], repo_id: '34', repo: 'org/empty', playbook: null }
    ], targets: [...base.targets,
      { target_id: 'visitor', provider: 'gemini', state: 'done', needs_review: false, wake_count: 4 }] }
    const transfers: unknown[] = []
    const host = mockHost({ requests: { summary: data, events: { rows: [], has_error: true },
      transferQuestion: input => { transfers.push(input); return { target_id: 'next' } }
    } })
    const panel = await mount(postPanel, { host, locale })
    try {
      const edit = { text: tr ? 'Düzenle' : 'Edit' }
      const rows = () => panel.findAll({ type: 'ListItem' })
      const tabLabels = tr ? ['Abonelikler · 1', 'Bekleyen', 'Olaylar', 'Ayarlar']
        : ['Subscriptions · 1', 'Pending', 'Events', 'Settings']
      const pendingTab = { type: 'Button', text: tabLabels[1] + ' · 2' }
      for (const text of [tabLabels[0], tabLabels[2], tabLabels[3]]) assert.ok(panel.find({ type: 'Button', text }))
      assert.ok(panel.find(pendingTab))
      assert.equal(panel.find({ type: 'Button', text: tabLabels[0] })?.props.variant, 'solid')
      assert.equal(panel.find(pendingTab)?.props.tooltip, pendingTab.text)
      assert.equal(rows().length, 1)
      assert.match(rows()[0].text, /org\/first/)
      assert.equal(panel.find(edit), null)
      assert.equal(panel.find({ text: /First line of the playbook/ }), null)
      await panel.press({ type: 'ListItem', text: /org\/first/ })
      assert.ok(panel.find({ text: /First line of the playbook/ }))
      assert.ok(panel.find(edit))
      assert.equal(panel.find({ text: tr ? /^Nedenler/ : /^Reasons/ }), null)
      await panel.press({ type: 'Button', text: tr ? '‹ Geri' : '‹ Back' })
      assert.equal(rows().length, 1)
      assert.equal(panel.find(edit), null)
      await panel.press(pendingTab)
      assert.equal(rows().length, 2)
      assert.match(rows()[0].text, /org\/unowned/)
      assert.match(rows()[0].text, /\b2\b/)
      assert.equal(rows()[1].text, tr ? 'org/saved abone yok boşta' : 'org/saved no subscriber unassigned')
      assert.ok(panel.find({ type: 'Text', text: tr ? 'Talimatı var, bildirim yok' : 'Playbook saved, no notifications' }))
      assert.equal(panel.find(pendingTab)?.props.tooltip, pendingTab.text)
      assert.equal(panel.find(edit), null)
      await panel.press({ type: 'ListItem', text: /org\/saved/ })
      assert.ok(panel.find(edit))
      await panel.press({ type: 'Button', text: tr ? '‹ Geri' : '‹ Back' })
      await panel.press({ type: 'ListItem', text: /org\/unowned/ })
      assert.ok(panel.find({ text: /An unsubscribed playbook with no jobs/ }))
      assert.ok(panel.find({ type: 'Text', text: tr ? /^Kayıt ·/ : /^Issue ·/ }))
      assert.ok(panel.find({ type: 'Text', text: tr ? 'GitHub kapanışı bekliyor.' : 'GitHub closure is pending.' }))
      assert.equal(panel.findAll({ type: 'Button', text: tr ? 'GitHub’da aç' : 'Open on GitHub' }).length, 2)
      assert.ok(panel.find({ type: 'Text', text: tr ? /^Çekme isteği ·/ : /^Pull request ·/ }))
      await panel.press({ type: 'Button', text: tabLabels[3] })
      assert.equal(panel.find(edit), null)
      assert.ok(panel.find({ type: 'Select', label: tr ? 'Dil' : 'Language' }))
      assert.ok(panel.find({ type: 'Select', label: tr ? 'GitHub kapanışı' : 'GitHub closure' }))
      assert.equal(panel.find({ type: 'KeyValue' }), null)
      await panel.toggle({ type: 'Collapsible', label: tr ? 'Ayrıntılar' : 'Details' })
      const details = panel.find({ type: 'KeyValue' })?.props.items as { label: string; value: string }[]
      const limit = panel.find({ type: 'Select', label: tr ? 'Ajan başına saatlik otomatik uyandırma' : 'Automatic wakes per agent (hourly)' })
      assert.equal(limit?.props.value, '10')
      assert.deepEqual(limit?.props.options.map((option: { value: string }) => option.value), ['5', '10', '20', '30', 'none'])
      assert.equal(details.some(item => /limit|sınır/i.test(item.label)), false)
      assert.equal(details.length, 3)
      await panel.toggle({ type: 'Collapsible', label: tr ? 'Yanıt bekleyen · 1' : 'Awaiting reply · 1' })
      await panel.select({ type: 'Select', label: tr ? 'Orca oturumu' : 'Orca session' }, 'term_next')
      await panel.press({ text: tr ? 'Soruyu devret' : 'Transfer question' })
      assert.deepEqual(transfers, [{ terminal_id: 'term_next', question_id: 'q' }])
      assert.equal(panel.errors.length, 0)
      assert.equal(panel.refusals.length, 0)
      assert.equal(panel.warnings.length, 0)
    } finally {
      await panel.unmount()
    }
  }
})

test('panel_edit: opening a first playbook leaves only the editor actions on screen', async () => {
  const data = bookData('tr')
  const first = { ...data.repositories[0], playbook: null }
  const host = mockHost({ requests: { summary: { ...data, repositories: [first] }, events: { rows: [], has_error: false } } })
  const panel = await mount(postPanel, { host })
  try {
    const info = { type: 'Text', text: 'Henüz talimat yok.' }
    const edit = { type: 'Button', text: 'Talimat yaz' }
    const close = { type: 'Button', text: 'Kapat' }
    await panel.press({ type: 'ListItem', text: /org\/first/ })
    assert.ok(panel.find(info))
    await panel.press(edit)
    assert.equal(panel.find(info), null)
    assert.equal(panel.find(edit), null)
    assert.ok(panel.find({ type: 'Textarea', label: 'Depo talimatı' }))
    assert.equal(panel.find({ type: 'Button', text: 'Kaydet' })?.props.variant, 'solid')
    assert.equal(panel.find(close)?.props.variant, 'outline')
    await panel.press(close)
    assert.ok(panel.find(info))
    assert.ok(panel.find(edit))
    assert.equal(panel.errors.length, 0)
  } finally {
    await panel.unmount()
  }
})

test('panel_edit: preserves multiline drafts and shows the current revision after conflicting writes', async () => {
  for (const locale of ['en', 'tr'] as const) {
    const data = bookData(locale)
    const saves: unknown[] = []
    const restores: unknown[] = []
    const current = { version: 3, text: 'Latest revision from another editor.' }
    const conflict = { error: 'playbook_conflict', current }
    const host = mockHost({ requests: { summary: data, events: { rows: [], has_error: false },
      playbookHistory: () => [data.repositories[0].playbook, { version: 1, text: 'Earlier multiline text.\nSecond line.',
        changed_at: 0, changed_by: { target_id: 'owner', provider: 'codex' } }],
      savePlaybook: input => { saves.push(input); return conflict },
      restorePlaybook: input => { restores.push(input); return conflict }
    } })
    const panel = await mount(postPanel, { host, locale })
    try {
      const tr = locale === 'tr'
      const field = { type: 'Textarea', label: tr ? 'Depo talimatı' : 'Repository playbook' }
      const draft = 'A new draft of the playbook.\nKeep line breaks.'
      await panel.press({ type: 'ListItem', text: /org\/first/ })
      await panel.press({ text: tr ? 'Düzenle' : 'Edit' })
      assert.equal(panel.valueOf(field), data.repositories[0].playbook.text)
      await panel.type(field, draft, { replace: true })
      await panel.press({ text: tr ? 'Kaydet' : 'Save' })
      assert.equal(panel.valueOf(field), draft)
      assert.deepEqual(saves, [{ repo_id: '31', base_version: 2, text: draft }])
      assert.equal(panel.findAll({ type: 'CodeView' }).at(-1)?.props.code, current.text)
      await panel.press({ text: tr ? 'Geçmiş' : 'History' })
      assert.ok(panel.find({ text: /codex/ }))
      await panel.press({ text: tr ? '1. sürümü geri yükle' : 'Restore version 1' })
      assert.deepEqual(restores, [{ repo_id: '31', base_version: 2, version: 1 }])
      assert.equal(panel.findAll({ type: 'CodeView' }).some(node => node.props.code === current.text), true)
      assert.equal(panel.errors.length, 0)
      assert.equal(panel.refusals.length, 0)
    } finally {
      await panel.unmount()
    }
  }
})

test('panel_edit: an explicit retry after a conflict saves the same draft against the new version', async () => {
  const data = bookData('en')
  const saves: unknown[] = []
  const current = { version: 3, text: 'A newer playbook saved in another session.' }
  const draft = 'The owner’s draft.\nPreserve this line.'
  const host = mockHost({ requests: {
    summary: data, events: { rows: [], has_error: false },
    savePlaybook: input => {
      saves.push(input)
      return saves.length === 1 ? { error: 'playbook_conflict', current } : { version: 4 }
    }
  } })
  const panel = await mount(postPanel, { host })
  try {
    const field = { type: 'Textarea', label: 'Repository playbook' }
    await panel.press({ type: 'ListItem', text: /org\/first/ })
    await panel.press({ text: 'Edit' })
    await panel.type(field, draft, { replace: true })
    await panel.press({ text: 'Save' })
    assert.equal(panel.valueOf(field), draft)
    assert.equal(panel.find({ type: 'CodeView' })?.props.code, current.text)
    assert.deepEqual(saves, [{ repo_id: '31', base_version: 2, text: draft }])
    await panel.press({ text: 'Save' })
    assert.deepEqual(saves, [
      { repo_id: '31', base_version: 2, text: draft },
      { repo_id: '31', base_version: 3, text: draft }
    ])
    assert.equal(panel.find(field), null)
    assert.equal(panel.errors.length, 0)
    assert.equal(panel.refusals.length, 0)
  } finally {
    await panel.unmount()
  }
})

test('panel_edit: a restore conflict refreshes history and uses the new base for a manual retry', async () => {
  const data = bookData('en')
  const present = data.repositories[0].playbook
  const earliest = { ...present, version: 1, text: 'The earlier revision to restore.' }
  const latest = { ...present, version: 3, text: 'A newer playbook saved in another session.' }
  const restores: unknown[] = []
  const histories: unknown[] = []
  const host = mockHost({ requests: {
    summary: data, events: { rows: [], has_error: false },
    playbookHistory: input => {
      histories.push(input)
      return histories.length === 1 ? [present, earliest] : [latest, present, earliest]
    },
    restorePlaybook: input => {
      restores.push(input)
      return restores.length === 1 ?
        { error: 'playbook_conflict', current: { version: latest.version, text: latest.text } } : { version: 4 }
    }
  } })
  const panel = await mount(postPanel, { host })
  try {
    await panel.press({ type: 'ListItem', text: /org\/first/ })
    await panel.press({ text: 'History' })
    assert.equal(panel.find({ text: 'Restore version 3' }), null)
    await panel.press({ text: 'Restore version 1' })
    assert.deepEqual(restores, [{ repo_id: '31', base_version: 2, version: 1 }])
    assert.deepEqual(histories, [{ repo_id: '31' }, { repo_id: '31' }])
    assert.equal(panel.find({ text: 'Restore version 3' })?.disabled, true)
    assert.equal(panel.find({ text: 'Restore version 2' })?.disabled, false)
    await panel.press({ text: 'Restore version 1' })
    assert.deepEqual(restores, [
      { repo_id: '31', base_version: 2, version: 1 },
      { repo_id: '31', base_version: 3, version: 1 }
    ])
    assert.equal(panel.errors.length, 0)
    assert.equal(panel.refusals.length, 0)
  } finally {
    await panel.unmount()
  }
})

test('panel_edit: a late history response cannot overwrite another repository draft', async () => {
  const data = bookData('en')
  const [first, second] = data.repositories
  second.subscription = first.subscription
  let arrived: () => void
  const waiting = new Promise<void>(resolve => { arrived = resolve })
  let release: (rows: unknown[]) => void
  const late = new Promise<unknown[]>(resolve => { release = resolve })
  const host = mockHost({ requests: {
    summary: () => data, events: { rows: [], has_error: false },
    playbookHistory: () => { arrived(); return late }
  } })
  const panel = await mount(postPanel, { host })
  try {
    await panel.press({ type: 'ListItem', text: /org\/first/ })
    const pressed = panel.press({ text: 'History' })
    await waiting
    const editing = (async () => {
      await panel.press({ type: 'Button', text: '‹ Back' })
      await panel.press({ type: 'ListItem', text: /org\/unowned/ })
      await panel.press({ text: 'Edit' })
    })()
    release([first.playbook])
    await Promise.all([pressed, editing])
    const field = { type: 'Textarea', label: 'Repository playbook' }
    assert.equal(panel.valueOf(field), second.playbook.text)
    assert.equal(panel.findAll({ type: 'CodeView' }).length, 0)
    assert.equal(panel.errors.length, 0)
  } finally {
    release([])
    await panel.unmount()
  }
})

test('focus_panel: scopes repository sections, events and open questions', async () => {
  for (const locale of ['en', 'tr'] as const) {
    const base = bookData(locale)
    const data = { ...base, focused_repos: scoped.slice(0, 1) as typeof scoped | null, questions: [
      ...base.questions, { ...base.questions[0], question_id: 'inside', repo: 'ORG/FIRST', question: 'In scope?' }
    ] }
    let asked: unknown
    const host = mockHost({ requests: {
      summary: () => data,
      events: input => {
        asked = input
        return { rows: [{ id: 1, type: 'bildirim_geldi', at_ms: 0, repo: input?.repos?.[0] ?? 'org/second', detail: {} }],
          has_error: true }
      }
    } })
    const panel = await mount(postPanel, { host, locale })
    try {
      const tr = locale === 'tr'
      const choice = { type: 'Toolbar', label: tr ? 'Depo kapsamı' : 'Repository scope' }
      const all = { type: 'Button', text: tr ? 'Tüm depoları göster' : 'Show all repositories' }
      const focused = { type: 'Button', text: tr ? 'Bu proje' : 'This project' }
      const questions = (count: number) => ({ type: 'Collapsible', label: (tr ? 'Yanıt bekleyen' : 'Awaiting reply') + ' · ' + count })
      const outsideQuestion = { type: 'Callout', text: /A question for the owner/ }
      assert.ok(panel.find(choice))
      assert.equal(panel.find(focused)?.props.variant, 'solid')
      assert.equal(panel.find(all)?.props.variant, 'outline')
      assert.deepEqual(asked, { repos: ['org/first'] })
      await panel.toggle(questions(1))
      assert.ok(panel.find({ type: 'Callout', text: /In scope\?/ }))
      assert.equal(panel.find(outsideQuestion), null)
      await panel.press({ type: 'Button', text: tr ? /^Bekleyen/ : /^Pending/ })
      assert.equal(panel.find({ type: 'ListItem', text: /org\/unowned/ }), null)
      await panel.press(all)
      assert.ok(panel.find({ type: 'ListItem', text: /org\/unowned/ }))
      assert.equal(panel.find(questions(2))?.props.open, true)
      assert.ok(panel.find(outsideQuestion))
      await panel.press({ type: 'Button', text: tr ? 'Olaylar' : 'Events' })
      assert.equal(panel.find(all)?.props.variant, 'solid')
      assert.ok(panel.find(outsideQuestion))
      await panel.post('changed', null)
      assert.equal(panel.find(all)?.props.variant, 'solid')
      assert.equal(asked?.repos, undefined)
      data.focused_repos = [{ repo_id: '32', repo: 'org/unowned', path: '' }]
      await panel.post('changed', null)
      assert.equal(panel.find(focused)?.props.variant, 'solid')
      assert.deepEqual(asked, { repos: ['org/unowned'] })
      assert.ok(panel.find({ type: 'ListItem', text: /unowned/ }))
      assert.ok(panel.find(outsideQuestion))
      data.focused_repos = [scoped[1]]
      await panel.post('changed', null)
      assert.equal(panel.find({ type: 'Collapsible' }), null)
      data.focused_repos = []
      await panel.post('changed', null)
      assert.equal(panel.find({ type: 'Collapsible' }), null)
      assert.deepEqual(asked, { repos: [] })
      const noRepos = { type: 'EmptyState', label: tr ? 'Bu klasörde gösterilecek GitHub deposu yok' : 'No GitHub repositories to show in this folder' }
      for (const tab of [tr ? /^Abonelikler/ : /^Subscriptions/, tr ? /^Bekleyen/ : /^Pending/]) {
        await panel.press({ type: 'Button', text: tab })
        assert.ok(panel.find(noRepos))
        assert.equal(panel.find({ type: 'ListItem' }), null)
        await panel.press(all)
        assert.equal(panel.find(noRepos), null)
        assert.ok(panel.find({ type: 'ListItem' }))
        await panel.press(focused)
      }
      data.focused_repos = null
      await panel.post('changed', null)
      assert.equal(panel.find(choice), null)
      assert.equal(panel.find(all), null)
      await panel.press({ type: 'Button', text: tr ? 'Abonelikler · 1' : 'Subscriptions · 1' })
      assert.ok(panel.find({ type: 'ListItem', text: /org\/first/ }))
      assert.equal(panel.find(questions(2))?.props.open, true)
      assert.equal(asked?.repos, undefined)
      assert.equal(panel.errors.length, 0)
      assert.equal(panel.refusals.length, 0)
    } finally {
      await panel.unmount()
    }
  }
})

test('focus_panel: a delayed scoped event response cannot replace the events for all repositories', async () => {
  const data = { ...bookData('en'), focused_repos: scoped.slice(0, 1) }
  const rows = (repo: string) => ({
    rows: [{ id: 1, type: 'bildirim_geldi', at_ms: 0, repo, detail: {} }], has_error: true
  })
  let delay = false
  let arrived: () => void
  const waiting = new Promise<void>(resolve => { arrived = resolve })
  let release: (value: ReturnType<typeof rows>) => void
  const late = new Promise<ReturnType<typeof rows>>(resolve => { release = resolve })
  const host = mockHost({ requests: {
    summary: data,
    events: input => {
      if (input?.repos?.[0] && delay) { arrived(); return late }
      return rows(input?.repos?.[0] ?? 'org/second')
    }
  } })
  const panel = await mount(postPanel, { host })
  try {
    assert.ok(panel.find({ type: 'Toolbar', label: 'Repository scope' }))
    await panel.press({ type: 'Button', text: 'Events' })
    delay = true
    const refreshing = panel.post('eventsChanged', null)
    await waiting
    const selecting = panel.press({ type: 'Button', text: 'Show all repositories' })
    release(rows('org/stale'))
    await Promise.all([refreshing, selecting])
    assert.ok(panel.find({ type: 'Text', text: /second/ }))
    assert.equal(panel.find({ type: 'Text', text: /stale/ }), null)
    assert.equal(panel.errors.length, 0)
  } finally {
    release(rows('org/stale'))
    await panel.unmount()
  }
})

const scoped = [{ repo_id: '31', repo: 'org/first', path: '' }, { repo_id: null, repo: 'org/new', path: 'apps/new' }]
const sampleJob = { job_id: 'j', title: 'Test job', reason: 'mention', state: 'bekliyor', subject_type: 'Issue',
  supported: true, updated_at: '2026-01-01T10:01:00Z', close_state: 'deferred', web_url: 'https://github.com/org/unowned/issues/1' }
const emptyEvents = { rows: [], has_error: false }

test('panel_grid', async () => {
  const panel = await mount(postPanel, { host: mockHost({ requests: { summary: bookData('tr'), events: emptyEvents } }) })
  try {
    const grid = panel.find({ type: 'Grid' })
    assert.equal(grid?.props.columns, 2)
    for (const text of ['Abonelikler · 1', 'Bekleyen · 0', 'Olaylar', 'Ayarlar']) {
      assert.ok(grid?.text.includes(text))
      assert.equal(panel.find({ type: 'Button', text })?.props.variant, text === 'Abonelikler · 1' ? 'solid' : 'outline')
    }
  } finally { await panel.unmount() }
})

test('panel_job_card', async () => {
  const data = bookData('tr')
  const summary = { ...data, repositories: [{ ...data.repositories[1], jobs: [sampleJob] }],
    preview: { section: 'pending', repoId: '32' } }
  const host = mockHost({ requests: { summary, events: emptyEvents }, results: { 'shell.openExternal': { opened: true } } })
  const panel = await mount(postPanel, { host })
  try {
    assert.ok(panel.find({ type: 'Card', text: /Test job/ }))
    assert.ok(panel.find({ type: 'Badge', text: 'Bekliyor' }))
    assert.equal(panel.find({ type: 'Link' }), null)
    await panel.press({ type: 'Button', text: 'GitHub’da aç' })
    assert.deepEqual(host.callsOf('shell.openExternal'), [{ url: sampleJob.web_url }])
    const detail = { type: 'Button', text: 'Ayrıntı' }
    await panel.press(detail)
    assert.ok(panel.find({ type: 'Text', text: /mention/ }))
    await panel.press(detail)
    assert.equal(panel.find({ type: 'Text', text: /mention/ }), null)
  } finally { await panel.unmount() }
})

test('panel_hide_restore', async () => {
  const changes: unknown[] = []
  const summary = { ...bookData('tr'), hidden_repos: [{ repo_id: '33', repo: 'org/hidden' }] }
  const host = mockHost({ requests: { summary, events: emptyEvents,
    hideRepo: input => { changes.push(input); return {} }, unhideRepo: input => { changes.push(input); return {} } } })
  const panel = await mount(postPanel, { host })
  try {
    await panel.press({ type: 'ListItem', text: /org\/first/ })
    const hide = { type: 'Button', text: 'Depoyu gizle' }
    assert.equal(panel.find(hide)?.props.tone, 'danger')
    await panel.press(hide)
    await panel.press({ text: 'Ayarlar' })
    assert.ok(panel.find({ text: 'Gizlenen depolar · 1' }))
    await panel.press({ type: 'Button', text: 'Geri aç' })
    assert.deepEqual(changes, [{ repo_id: '31' }, { repo_id: '33' }])
  } finally { await panel.unmount() }
})

test('panel_nested', async () => {
  const summary = { ...bookData('tr'), focused_repos: scoped }
  const panel = await mount(postPanel, { host: mockHost({ requests: { summary, events: emptyEvents } }) })
  try {
    const rows = panel.findAll({ type: 'ListItem' })
    assert.equal(rows.length, 2)
    assert.match(rows[0].text, /org\/first.*Owner tab.*abone/)
    assert.match(rows[1].text, /org\/new.*apps\/new.*boşta/)
    assert.equal(rows[1].props.disabled, true)
  } finally { await panel.unmount() }
})

test('panel_repository_rows: all repositories and pending use a muted subtitle and a badge', async () => {
  const data = bookData('tr')
  const summary = { ...data, focused_repos: scoped,
    repositories: [data.repositories[0], { ...data.repositories[1], jobs: [sampleJob] },
      { ...data.repositories[1], repo_id: '33', repo: 'org/saved' }] }
  const panel = await mount(postPanel, { host: mockHost({ requests: { summary, events: emptyEvents } }) })
  try {
    const checkRow = (name: string, note: string, badge: string) => {
      const row = panel.find({ type: 'ListItem', text: [name, note, badge].join(' ') })
      assert.ok(row)
      const title = panel.find({ type: 'Text', text: name })
      const subtitle = panel.find({ type: 'Text', text: note })
      const tag = panel.find({ type: 'Badge', text: badge })
      assert.equal(title?.props.weight ?? 'regular', 'regular')
      assert.equal(subtitle?.props.muted, true)
      assert.ok(tag)
    }
    await panel.press({ type: 'Button', text: 'Tüm depoları göster' })
    checkRow('org/first', 'Owner tab · Boşta', 'abone')
    await panel.press({ type: 'Button', text: 'Bekleyen · 1' })
    checkRow('org/unowned', 'abone yok', '1')
    checkRow('org/saved', 'abone yok', 'boşta')
  } finally { await panel.unmount() }
})

test('panel_tab_counts: counts subscribed repositories and pending notifications in each scope', async () => {
  for (const locale of ['tr', 'en'] as const) {
    const data = bookData(locale)
    const [subscribed, unowned] = data.repositories
    const focused = [scoped[0], { repo: unowned.repo, repo_id: unowned.repo_id, path: 'apps/unowned' }]
    const summary = { ...data, focused_repos: focused, repositories: [
      { ...subscribed, jobs: [{ ...sampleJob, job_id: 'subscribed' }] },
      { ...subscribed, repo: 'org/other', repo_id: '33' },
      { ...unowned, jobs: [sampleJob, { ...sampleJob, job_id: 'delivered', state: 'teslim_edildi' },
        { ...sampleJob, job_id: 'finished', state: 'tamam' }] },
      { ...unowned, repo: 'org/outside', repo_id: '34', jobs: [{ ...sampleJob, job_id: 'outside' }] }
    ] }
    const panel = await mount(postPanel, { host: mockHost({ requests: { summary: () => summary, events: emptyEvents } }) })
    try {
      const tr = locale === 'tr'
      const button = (text: string) => ({ type: 'Button', text })
      const subscriptions = (count: number) => button((tr ? 'Abonelikler' : 'Subscriptions') + ' · ' + count)
      const pending = (count: number) => button((tr ? 'Bekleyen' : 'Pending') + ' · ' + count)
      assert.ok(panel.find(subscriptions(1)))
      assert.ok(panel.find(pending(2)))
      assert.ok(panel.find({ type: 'ListItem', text: /org\/first.* 1$/ }))
      assert.ok(panel.find({ type: 'ListItem', text: /org\/unowned.* 2$/ }))
      await panel.press(button(tr ? 'Tüm depoları göster' : 'Show all repositories'))
      assert.ok(panel.find(subscriptions(2)))
      await panel.press(pending(3))
      const badges = panel.findAll({ type: 'Badge', text: /^\d+$/ })
      assert.deepEqual(badges.map(badge => badge.text), ['2', '1'])
      summary.focused_repos = [scoped[0]]
      await panel.post('changed', null)
      assert.ok(panel.find(pending(0)))
      assert.ok(panel.find({ type: 'EmptyState', label: tr ? 'Bekleyen bildirim yok' : 'No pending notifications' }))
    } finally { await panel.unmount() }
  }
})

test('panel_subscribed_agents: shows a separate row for each subscribed agent above details', async () => {
  for (const locale of ['tr', 'en'] as const) {
    const data = bookData(locale)
    const [subscribed, unowned] = data.repositories
    const summary = { ...data, preview: { section: 'settings' }, targets: [...data.targets,
      { ...data.targets[0], target_id: 'worker', title: '', provider: 'claude', state: 'ambiguous', wake_count: 0 },
      { ...data.targets[0], target_id: 'visitor', title: 'Visitor' }], repositories: [
      subscribed, { ...subscribed, repo: 'org/second', repo_id: '33' },
      { ...unowned, subscription: { ...subscribed.subscription, target_id: 'worker' } }
    ] }
    const panel = await mount(postPanel, { host: mockHost({ requests: { summary: () => summary, events: emptyEvents } }) })
    try {
      const tr = locale === 'tr'
      const heading = (count: number) => ({ type: 'Heading', text: (tr ? 'ABONE AJANLAR' : 'SUBSCRIBED AGENTS') + ' · ' + count })
      const details = { type: 'Collapsible', label: tr ? 'Ayrıntılar' : 'Details' }
      assert.ok(panel.find(heading(2)))
      assert.equal(panel.find({ type: 'KeyValue' }), null)
      const rows = panel.findAll({ type: 'ListItem' })
      assert.deepEqual(rows.map(row => row.text), tr
        ? ['Owner tab codex · 2 depo · son 1 saatte 2 uyandırma Boşta',
          'claude claude · 1 depo · son 1 saatte 0 uyandırma iki sekmede açık']
        : ['Owner tab codex · 2 repositories · 2 wakes in the last hour Idle',
          'claude claude · 1 repository · 0 wakes in the last hour open in two tabs'])
      assert.ok(panel.find({ type: 'Badge', text: tr ? 'Boşta' : 'Idle' }))
      assert.ok(panel.find({ type: 'Badge', text: tr ? 'iki sekmede açık' : 'open in two tabs' }))
      await panel.toggle(details)
      assert.ok(panel.find({ type: 'KeyValue' }))
      assert.equal(panel.find({ type: 'KeyValue' })?.text.includes('Owner tab'), false)
      summary.repositories = [unowned]
      await panel.post('changed', null)
      assert.ok(panel.find(heading(0)))
      assert.ok(panel.find({ type: 'Text', text: tr ? 'Henüz abone ajan yok' : 'No subscribed agents yet' }))
    } finally { await panel.unmount() }
  }
})

test('panel_repository_names: lists truncate and details show the full repository name and path', async () => {
  const data = bookData('tr')
  const repo = 'org/a-repository-name-that-does-not-fit-in-a-narrow-panel'
  const path = 'apps/a-nested-folder-path-that-does-not-fit-in-a-narrow-panel'
  const summary = { ...data, focused_repos: [{ ...scoped[0], repo, path }],
    repositories: [{ ...data.repositories[0], repo }] }
  const panel = await mount(postPanel, { host: mockHost({ requests: { summary, events: emptyEvents } }) })
  try {
    const name = { type: 'Text', text: repo }
    assert.equal(panel.find(name)?.props.truncate, true)
    assert.equal(panel.find({ type: 'Text', text: path + ' · Owner tab · codex' })?.props.truncate, true)
    await panel.press({ type: 'ListItem', text: new RegExp(repo) })
    assert.ok(panel.find(name))
    assert.notEqual(panel.find(name)?.props.truncate, true)
    assert.ok(panel.find({ type: 'Text', text: path }))
    assert.notEqual(panel.find({ type: 'Text', text: path })?.props.truncate, true)
    await panel.press({ type: 'Button', text: '‹ Geri' })
    await panel.press({ type: 'Button', text: 'Tüm depoları göster' })
    assert.equal(panel.find(name)?.props.truncate, true)
  } finally { await panel.unmount() }
})

test('panel_question_choices', async () => {
  const data = bookData('tr')
  const summary = { ...data, questions: [{ ...data.questions[0], asked_by: 'owner' }] }
  const panel = await mount(postPanel, { host: mockHost({ requests: { summary, events: emptyEvents } }) })
  try {
    await panel.toggle({ type: 'Collapsible', label: 'Yanıt bekleyen · 1' })
    assert.equal(panel.find({ type: 'Callout', text: /Owner tab/ })?.props.tone, 'warning')
    assert.equal(panel.find({ type: 'Button', text: 'Soruyu devret' })?.props.variant, 'solid')
    assert.deepEqual(panel.find({ type: 'Select' })?.props.options.map(o => o.value), ['term_next'])
  } finally { await panel.unmount() }
})

test('panel_live_preview', async () => {
  const data = bookData('tr')
  let preview: object = { previewId: 1, section: 'settings' }
  const host = mockHost({ requests: { summary: () => ({ ...data, focused_repos: scoped, preview,
    repositories: [data.repositories[0], { ...data.repositories[1], jobs: [sampleJob] }] }), events: emptyEvents } })
  const panel = await mount(postPanel, { host })
  try {
    assert.ok(panel.find({ type: 'Select', label: 'Dil' }))
    assert.equal(panel.find({ type: 'Collapsible', label: 'Yanıt bekleyen · 1' }), null)
    preview = { previewId: 2, section: 'pending', repoId: '32', jobId: 'j' }
    await panel.post('changed', null)
    assert.ok(panel.find({ type: 'Text', text: /mention/ }))
    const questions = { type: 'Collapsible', label: 'Yanıt bekleyen · 1' }
    assert.equal(panel.find(questions)?.props.open, false)
    preview = { previewId: 4, section: 'pending', repoId: '32', jobId: 'j', questionsOpen: true }
    await panel.post('changed', null)
    assert.equal(panel.find(questions)?.props.open, true)
    assert.ok(panel.find({ type: 'Callout', text: /A question for the owner/ }))
    await panel.toggle(questions)
    await panel.press({ text: '‹ Geri' })
    await panel.post('changed', null)
    assert.ok(panel.find({ type: 'ListItem', text: /org\/unowned/ }))
    assert.equal(panel.find(questions)?.props.open, false)
    await panel.press({ type: 'ListItem', text: /org\/unowned/ })
    await panel.toggle(questions)
    preview = { previewId: 5, section: 'pending' }
    await panel.post('changed', null)
    assert.equal(panel.find({ type: 'Card' }), null)
    assert.notEqual(panel.find(questions)?.props.open, true)
  } finally { await panel.unmount() }
})

test('panel_row_warning_tone', async () => {
  const data = bookData('tr')
  const owner = data.repositories[0].subscription!.target_id
  const summary = { ...data, focused_repos: null,
    targets: data.targets.map(target => target.target_id === owner ? { ...target, state: 'ambiguous' } : target) }
  const panel = await mount(postPanel, { host: mockHost({ requests: { summary, events: emptyEvents } }) })
  try {
    const row = panel.findAll({ type: 'Badge' }).find(badge => badge.props.tone === 'warning')
    assert.ok(row, 'iki sekmede açık ajanın satırı uyarı tonunda')
  } finally { await panel.unmount() }
})

test('feedback_setting: the owner chooses whether agents ask before posting a suggestion', async () => {
  for (const [locale, label, off] of [['en', 'Suggestions about GitHub Wake', 'Off'], ['tr', 'GitHub Wake için öneriler', 'Kapalı']]) {
    const data = bookData(locale)
    const sent: unknown[] = []
    const host = mockHost({ requests: { summary: () => ({ ...data, settings: { ...defaultSettings, locale },
      preview: { previewId: 1, section: 'settings' } }), events: emptyEvents,
      configure: (input: unknown) => { sent.push(input); return { ...defaultSettings, locale } } } })
    const panel = await mount(postPanel, { host })
    try {
      const select = panel.find({ type: 'Select', label })
      assert.equal(select?.props.value, 'ask')
      assert.deepEqual(select?.props.options.map(o => o.value), ['ask', 'open', 'off'])
      assert.equal(select?.props.options[2].label, off)
      await panel.select({ type: 'Select', label }, 'off')
      assert.deepEqual(sent, [{ feedback: 'off' }])
    } finally { await panel.unmount() }
  }
})
