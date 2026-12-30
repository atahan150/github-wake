import { hasRecentError, recentEvents } from './events.mjs'
import { hiddenRepos, hideRepo, unhideRepo } from './hidden.mjs'
import { isGithubRepo } from './github.mjs'
import { history, latest, writeVersion } from './playbooks.mjs'
import { poll } from './poll.mjs'
import { transferQuestion } from './questions.mjs'
import { subjectLocation } from './queue.mjs'
import { activeAccount, transaction } from './store.mjs'
import { identify, sameSession, snapshot } from './targets.mjs'

export const defaultSettings = { mode: 'observe', close: 'read', locale: 'en', wake_limit: '10', feedback: 'ask' }
export const wakeLimits = ['5', '10', '20', '30', 'none']
export const feedbackModes = ['ask', 'open', 'off']
const settingsRules = {
  mode: value => value === 'observe' || value === 'active',
  close: value => value === 'read' || value === 'done',
  locale: value => value === 'en' || value === 'tr',
  wake_limit: value => wakeLimits.includes(value),
  feedback: value => feedbackModes.includes(value)
}

export function readSettings(values, fallback = defaultSettings) {
  return Object.fromEntries(Object.entries(settingsRules).map(([key, valid]) =>
    [key, valid(values?.[key]) ? values[key] : fallback[key]]))
}

function invalidSettings() {
  return Object.assign(new Error('invalid_settings'), { code: 'invalid_params' })
}

function webUrl(repo, type, apiUrl) {
  if (!isGithubRepo(repo)) return null
  const base = 'https://github.com/' + repo
  if (type !== 'Issue' && type !== 'PullRequest') return base
  const location = subjectLocation(repo, type, apiUrl)
  if (!location) return base
  return base + (type === 'Issue' ? '/issues/' : '/pull/') + location.number
}

function focusedSessions(live, focus) {
  if (!focus || (focus.workspaceId == null && !focus.terminals?.length)) return live
  if (focus.workspaceId != null) return live.filter(target => target.workspace_id === focus.workspaceId)
  const terminals = new Set(focus.terminals?.map(terminal => terminal.id))
  return live.filter(target => terminals.has(target.terminal_id))
}

export function summary(ctx, live = []) {
  const { db } = ctx
  const now = ctx.now()
  const scan = db.prepare('SELECT account_id, last_success, next_at, error, frozen FROM scan').get()
  const targets = db.prepare(`
    SELECT t.*, w.state AS warning, w.review_at, (
      SELECT count(*) FROM wake_attempts a WHERE a.target_id=t.target_id AND a.sent_at>?
    ) AS wake_count FROM targets t LEFT JOIN wake_groups w USING (target_id) ORDER BY t.target_id
  `).all(now - 3_600_000).map(row => {
    const [current, other] = live.filter(target => sameSession(row, target))
    return {
      target_id: row.target_id, terminal_id: current?.terminal_id ?? row.terminal_id, provider: row.provider, state: other ? 'ambiguous' : current?.state ?? 'offline',
      title: current?.title ?? null,
      warning: row.warning, needs_review: row.review_at != null && row.review_at <= now, wake_count: row.wake_count
    }
  })
  const repositories = new Map()
  const account = scan?.account_id ?? null
  const hidden_repos = hiddenRepos(db, account)
  const hidden = new Set(hidden_repos.map(row => row.repo_id))
  const forRepo = (repo_id, repo) => {
    if (!repositories.has(repo_id)) repositories.set(repo_id, {
      repo_id, repo, subscription: null, jobs: [], playbook: latest(db, { account_id: account, repo_id })
    })
    return repositories.get(repo_id)
  }
  for (const row of db.prepare(`
    SELECT s.repo_id, s.repo, s.target_id, s.reasons, s.subject_types FROM subscriptions s WHERE s.account_id=?
      AND (s.target_id IS NOT NULL OR EXISTS (
        SELECT 1 FROM playbook_versions b WHERE b.account_id=s.account_id AND b.repo_id=s.repo_id
      ))
  `).all(account)) {
    if (hidden.has(row.repo_id)) continue
    const repository = forRepo(row.repo_id, row.repo)
    if (row.target_id) repository.subscription = {
      target_id: row.target_id, reasons: JSON.parse(row.reasons), subject_types: JSON.parse(row.subject_types)
    }
  }
  for (const { subject_url, ...row } of db.prepare(`
    SELECT job_id, repo_id, repo, title, subject_url, subject_type, reason, state, updated_at, expires_at, lease_target_id, close_state
    FROM jobs WHERE account_id=? AND state<>'gizlendi' AND (state<>'tamam' OR close_state<>'confirmed')
      AND result IS NOT 'merged' ORDER BY updated_at, job_id
  `).all(account)) {
    if (hidden.has(row.repo_id)) continue
    forRepo(row.repo_id, row.repo).jobs.push({
      ...row, supported: row.subject_type === 'Issue' || row.subject_type === 'PullRequest',
      web_url: webUrl(row.repo, row.subject_type, subject_url)
    })
  }
  const questions = db.prepare(`
    SELECT q.question_id, q.question, q.asked_by, q.target_id, q.delivered, q.notified_at, j.repo
    FROM questions q JOIN jobs j USING (job_id)
    WHERE q.account_id=? AND q.resumed_by IS NULL AND j.state='soru_bekliyor'
      AND NOT EXISTS (SELECT 1 FROM hidden_repos h WHERE h.account_id=j.account_id AND h.repo_id=j.repo_id AND h.unhidden_at IS NULL)
    ORDER BY q.question_id
  `).all(account).map(({ delivered, notified_at, ...row }) => ({
    ...row, notification: delivered ? 'delivered' : notified_at != null ? 'failed' : 'pending'
  }))
  const hiddenNames = new Set(hidden_repos.map(row => row.repo.toLowerCase()))
  const ids = new Map([...repositories.values()].map(row => [row.repo.toLowerCase(), row.repo_id]))
  const focused_repos = ctx.focusedRepos?.filter(row => !hiddenNames.has(row.repo.toLowerCase()))
    .map(row => ({ ...row, repo_id: ids.get(row.repo.toLowerCase()) ?? null })) ?? null
  const choiceFor = ({ terminal_id, provider, state, title }) => ({ terminal_id, provider, state, title: title ?? null })
  return {
    ...(ctx.previewUntil > now && { preview: ctx.preview }),
    settings: { ...ctx.settings }, now, focused_repos,
    scan: { account_id: scan?.account_id ?? null, last_success: scan?.last_success ?? null,
      next_at: Math.max(scan?.next_at ?? 0, ctx.nextAt ?? 0),
      error: ctx.scanError ?? scan?.error ?? null, frozen: Boolean(scan?.frozen) },
    connection: ctx.connection ?? 'offline', delivery_error: ctx.deliveryError?.() ?? null,
    hidden_repos, targets, choices: focusedSessions(live, ctx.focusContext).map(choiceFor),
    repositories: [...repositories.values()].sort((a, b) => a.repo.localeCompare(b.repo)), questions
  }
}

export function attachPanel(orca, ctx) {
  let settingsTail = Promise.resolve()
  let disposed = false
  const requests = new Set()
  const publish = () => { if (!disposed) orca.panels.post('changed') }
  const publishEvents = () => { if (!disposed) orca.panels.post('eventsChanged') }

  async function configure(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input) ||
        !Object.entries(input).every(([key, value]) => Object.hasOwn(settingsRules, key) && settingsRules[key](value))) {
      throw invalidSettings()
    }
    const operation = settingsTail.then(async () => {
      const prior = { ...ctx.settings }
      if (input.mode === 'observe') ctx.settings.mode = 'observe'
      const entries = Object.entries(input).filter(([key, value]) => key !== 'mode' && prior[key] !== value)
      if (input.mode && input.mode !== prior.mode) entries.push(['mode', input.mode])
      try {
        for (const [key, value] of entries) await orca.settings.set(key, value)
        Object.assign(ctx.settings, readSettings(await orca.settings.get(), { ...prior, ...input }))
      } catch (error) {
        const actual = await orca.settings.get().catch(() => null)
        Object.assign(ctx.settings, readSettings(actual, ctx.settings))
        await ctx.settingsChanged?.()
        publish()
        throw error
      }
      await ctx.settingsChanged?.()
      publish()
      return { ...ctx.settings }
    })
    settingsTail = operation.catch(() => {})
    return operation
  }

  function syncSettings() {
    const operation = settingsTail.then(async () => {
      if (disposed) return
      const settings = readSettings(await orca.settings.get(), ctx.settings)
      if (Object.keys(settings).every(key => settings[key] === ctx.settings[key])) return
      Object.assign(ctx.settings, settings)
      await ctx.settingsChanged?.()
      publish()
    })
    settingsTail = operation.catch(() => {})
    return operation
  }

  function handle(name, fn) {
    return orca.panels.handle(name, input => {
      if (disposed) throw new Error('panel_unavailable')
      const request = Promise.resolve().then(() => fn(input)).finally(() => requests.delete(request))
      requests.add(request)
      return request
    })
  }

  function panelRepo(repoId) {
    if (typeof repoId !== 'string' || !repoId) throw invalidSettings()
    const { account_id: account } = activeAccount(ctx.db)
    const row = ctx.db.prepare('SELECT repo FROM subscriptions WHERE account_id=? AND repo_id=?').get(account, repoId) ??
      ctx.db.prepare(`
        SELECT repo FROM jobs WHERE account_id=? AND repo_id=? ORDER BY updated_at DESC, job_id DESC LIMIT 1
      `).get(account, repoId)
    if (!row) throw new Error('repo_unavailable')
    return { account_id: account, repo_id: repoId, repo: row.repo }
  }

  async function savePlaybook(input, restore = false) {
    let reply
    try {
      reply = transaction(ctx.db, () => {
        const repo = panelRepo(input?.repo_id)
        let value = input.text
        if (restore) {
          value = history(ctx.db, repo).find(row => row.version === input.version)?.text
          if (value == null) throw new Error('version_unavailable')
        }
        return writeVersion(ctx, repo, value, input.base_version, 'panel')
      })
    } catch (error) {
      if (error.message !== 'playbook_conflict') throw error
      return { error: 'playbook_conflict', current: error.current }
    }
    publish()
    publishEvents()
    return reply
  }

  const handlers = [
    ...Object.entries({ hideRepo, unhideRepo }).map(([name, action]) => handle(name, async input => {
      if (typeof input?.repo_id !== 'string') throw invalidSettings()
      const result = action(ctx, input.repo_id)
      publish()
      publishEvents()
      await ctx.settingsChanged?.()
      return result
    })),
    handle('preview', input => {
      if (!['subscriptions', 'pending', 'events', 'settings'].includes(input?.section) ||
          (input.eventId != null && !Number.isSafeInteger(input.eventId)) ||
          [input.repoId, input.jobId].some(id => id != null && typeof id !== 'string')) throw invalidSettings()
      const previewId = (ctx.preview?.previewId ?? 0) + 1
      ctx.preview = { section: input.section, previewId }
      for (const key of ['repoId', 'jobId', 'eventId']) if (input[key] != null) ctx.preview[key] = input[key]
      ctx.previewUntil = ctx.now() + 60000
      publish()
      return { previewId }
    }),
    handle('summary', async () => summary(ctx, await snapshot(orca.host))),
    handle('events', input => {
      const repos = input?.repos
      if (repos !== undefined && (!Array.isArray(repos) || !repos.every(isGithubRepo))) throw invalidSettings()
      const rows = recentEvents(ctx.db, { repos, showScans: input?.show_scans === true, errorsOnly: input?.errors_only === true })
      return { rows, has_error: hasRecentError(ctx.db, ctx.now()) }
    }),
    handle('configure', configure),
    handle('refresh', async () => {
      const result = await (ctx.refresh ? ctx.refresh() : poll(ctx, ctx.signal))
      publish()
      return result
    }),
    handle('transferQuestion', async input => {
      if (typeof input?.question_id !== 'string' ||
          (typeof input.target_id === 'string') === (typeof input.terminal_id === 'string')) throw invalidSettings()
      const bound = { ...ctx, host: orca.host }
      const targetId = input.target_id ?? (await identify(bound, { terminal_handle: input.terminal_id })).target_id
      const result = await transferQuestion(bound, input.question_id, targetId)
      await ctx.settingsChanged?.()
      publish()
      return { target_id: result }
    }),
    handle('playbookHistory', input => history(ctx.db, panelRepo(input?.repo_id))),
    handle('savePlaybook', input => savePlaybook(input)),
    handle('restorePlaybook', input => savePlaybook(input, true))
  ]
  return {
    publish, publishEvents, syncSettings,
    async dispose() {
      disposed = true
      for (const handler of handlers) handler?.dispose()
      await Promise.allSettled([settingsTail, ...requests])
    }
  }
}
