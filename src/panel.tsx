import {
  atom, Badge, Box, Button, Callout, CodeView, Collapsible, EmptyState, Heading, IconButton,
  Card, Grid, host, KeyValue, List, ListItem, plugin, read, RelativeTime, Row, Select, set, Stack,
  Switch, Text, Textarea, Toolbar, type PanelContext, type Tone
} from 'orca'
import { panelText, problemMessages } from './i18n.mjs'

const wakeLimits = ['5', '10', '20', '30', 'none']
const feedbackModes = ['ask', 'open', 'off'] as const

type Labels = ReturnType<typeof panelText>
const migrationFields = ['subscriptions', 'playbook_versions', 'jobs', 'events'] as const
type HistoryEvent = {
  id: number; type: keyof Labels['eventTypes']; at_ms: number; repo: string | null;
  detail: Partial<Record<typeof migrationFields[number], number>> & {
    local_seconds?: number | null; github_seconds?: number | null; code?: string; state?: string;
    receipt?: string; version?: number; changed_by?: 'panel' | 'agent'
  }
  provider?: string | null
}
type Settings = { mode: 'observe' | 'active'; close: 'read' | 'done'; locale: 'en' | 'tr'
  wake_limit: string; feedback: (typeof feedbackModes)[number] }
type Target = { target_id: string; provider: string; state: string; needs_review: boolean; wake_count: number; title?: string | null }
type Job = { reason?: string; job_id: string; title: string; supported: boolean; subject_type: string; web_url: string | null;
  state: string; updated_at: string; expires_at: number | null; lease_target_id?: string | null; close_state: string }
type Choice = { terminal_id: string; title: string | null; provider: string; state: string }
type Book = { text: string; version: number; changed_at: number; changed_by: 'panel' | { target_id: string; provider: string } }
type Repository = { repo_id: string; repo: string; jobs: Job[]; playbook: Book | null;
  subscription: { target_id: string; reasons: string[]; subject_types: string[] } | null }
type Conflict = { version: number; text: string | null }
type Editor = { repoId: string; mode: 'edit' | 'history'; baseVersion: number; draft: string;
  history: Book[] | null; conflict: Conflict | null; failed: boolean }
type Section = 'subscriptions' | 'pending' | 'events' | 'settings'
type Preview = { previewId?: number; section: Section; repoId?: string; eventId?: number; jobId?: string; draft?: string;
  detailsOpen?: boolean; questionsOpen?: boolean }
type View = {
  settings: Settings; now: number; focused_repos?: { repo_id: string | null; repo: string; path: string }[] | null;
  hidden_repos?: { repo_id: string; repo: string }[]; connection: string; delivery_error: string | null;
  scan: { account_id?: string | null; last_success: string | null; next_at: number; error: string | null; frozen: boolean };
  targets: Target[];
  choices: Choice[];
  preview?: Preview;
  questions: { asked_by?: string; question_id: string; question: string; repo: string; notification: string }[];
  repositories: Repository[];
}
const view = atom<View | null>(null)
const events = atom<HistoryEvent[] | null>(null)
const recentError = atom(false)
const showAll = atom(false)
const section = atom<Section>('subscriptions')
const selectedRepo = atom<string | null>(null)
const expanded = atom<Record<string, boolean>>({})
const selectedEvent = atom<number | null>(null)
const showScans = atom(false)
const errorsOnly = atom(false)
const eventsFailed = atom(false)
const busy = atom(false)
const failed = atom(false)
const questionsOpen = atom(false)
const questionDestinations = atom<Record<string, string>>({})
const editor = atom<Editor | null>(null)
let sequence = 0
let eventsSequence = 0
let editorSequence = 0

async function reload(signal?: AbortSignal) {
  const turn = ++sequence
  try {
    const answer = await plugin.request('summary') as View
    if (turn === sequence && !signal?.aborted) {
      const prior = read(view)
      const previous = JSON.stringify(scopeRepo())
      if (JSON.stringify(prior?.focused_repos) !== JSON.stringify(answer.focused_repos)) set(showAll, false)
      if (prior?.scan.account_id !== answer.scan.account_id ||
          (read(selectedRepo) && !answer.repositories.some(repo => repo.repo_id === read(selectedRepo)))) leaveRepository()
      set(view, answer)
      if (previous !== JSON.stringify(scopeRepo())) {
        leaveRepository()
        set(selectedEvent, null)
        set(events, null)
      }
      set(failed, false)
      if (answer.preview && (!prior || answer.preview.previewId !== prior.preview?.previewId)) openPreview(answer, answer.preview)
      void reloadEvents(signal)
    }
  } catch {
    if (turn === sequence && !signal?.aborted) set(failed, true)
  }
}

function openPreview(data: View, preview: Preview) {
  leaveRepository()
  set(selectedEvent, null)
  set(showAll, false)
  set(section, preview.section)
  set(questionsOpen, preview.questionsOpen === true)
  if (preview.eventId != null) set(selectedEvent, preview.eventId)
  const repo = data.repositories.find(repo => repo.repo_id === preview.repoId)
  if (!repo) return
  if (data.focused_repos && !data.focused_repos.some(row => row.repo_id === repo.repo_id)) set(showAll, true)
  if (preview.jobId) set(expanded, { [preview.jobId]: true })
  set(selectedRepo, repo.repo_id)
  if (preview.draft != null) {
    openBook(repo, 'edit')
    const state = read(editor)
    if (state) set(editor, { ...state, draft: preview.draft })
  }
}

function scopeRepo() {
  return read(showAll) ? null : read(view)?.focused_repos ?? null
}

async function reloadEvents(signal?: AbortSignal) {
  const turn = ++eventsSequence
  const repos = scopeRepo()?.map(row => row.repo)
  try {
    const input = { ...(repos ? { repos } : {}), ...(read(showScans) ? { show_scans: true } : {}),
      ...(read(errorsOnly) ? { errors_only: true } : {}) }
    const answer = await plugin.request('events', Object.keys(input).length ? input : undefined) as
      { rows: HistoryEvent[]; has_error: boolean }
    if (turn === eventsSequence && !signal?.aborted) {
      set(events, answer.rows)
      set(recentError, answer.has_error)
      set(eventsFailed, false)
    }
  } catch {
    if (turn === eventsSequence && !signal?.aborted) set(eventsFailed, true)
  }
}

function resetEvents() {
  set(selectedEvent, null)
  set(events, null)
  set(eventsFailed, false)
  void reloadEvents()
}

export function setup(ctx: PanelContext) {
  ctx.subscriptions.push(plugin.on('changed', () => { void reload(ctx.signal) }))
  ctx.subscriptions.push(plugin.on('eventsChanged', () => { void reloadEvents(ctx.signal) }))
  void reload(ctx.signal)
  return () => { sequence++; eventsSequence++; editorSequence++ }
}

async function act(work: () => Promise<unknown>, refresh = true) {
  if (read(busy)) return
  set(busy, true)
  set(failed, false)
  try {
    await work()
    if (refresh) await reload()
  } catch {
    set(failed, true)
  } finally {
    set(busy, false)
  }
}

const configure = (input: Partial<Settings>) => act(() => plugin.request('configure', input))
const displayTime = (value: string | number, locale: string, timeStyle: 'short' | 'medium' = 'short') =>
  new Intl.DateTimeFormat(locale, { dateStyle: 'short', timeStyle }).format(new Date(value))

const problemEvent = ({ type }: HistoryEvent) => type === 'hata' || type === 'uyandirma_basarisiz'
const statusLabel = (labels: Labels, value?: string | null) =>
  value && Object.hasOwn(labels.statuses, value) ? labels.statuses[value as keyof Labels['statuses']] : null

function RecentEvents({ data, labels }: { data: View; labels: Labels }) {
  const rows = read(events)
  const failed = read(eventsFailed)
  const selected = rows?.find(row => row.id === read(selectedEvent))
  if (selected) return <EventDetail row={selected} labels={labels} locale={data.settings.locale} />
  return <Stack gap="sm">
    <Scope data={data} labels={labels} />
    <Row wrap gap="sm" align="center">
      <Switch label={labels.showScans} checked={read(showScans)} onChange={checked => {
        set(showScans, checked)
        resetEvents()
      }} />
      <Switch label={labels.onlyErrors} checked={read(errorsOnly)} onChange={checked => {
        set(errorsOnly, checked)
        resetEvents()
      }} />
    </Row>
    {failed ? <Callout tone="danger">{labels.eventLoadError}</Callout> : null}
    {!rows && !failed ? <Text muted size="sm">{labels.loadingEvents}</Text> : null}
    {rows?.length === 0 && !failed ? <EmptyState title={labels.noEvents} /> : null}
    {rows?.length ? <Box maxHeight={420} scroll="y"><List label={labels.recentEvents}>
      {rows.map(row => <ListItem key={row.id} onPress={() => set(selectedEvent, row.id)}>
        <Stack gap="none">
          <Text size="sm" weight="medium" tone={problemEvent(row) ? 'danger' : undefined}>{eventLabel(labels, row)}</Text>
          <Text size="xs" muted>
            {row.repo ? row.repo.slice(row.repo.indexOf('/') + 1) + ' · ' : null}
            <RelativeTime at={row.at_ms} format="short" muted />
          </Text>
        </Stack>
      </ListItem>)}
    </List></Box> : null}
  </Stack>
}

const eventLabel = (labels: Labels, row: HistoryEvent) => labels.eventTypes[row.type] ?? row.type

function DetailHeader({ title, labels, back }: { title: string; labels: Labels; back: () => void }) {
  return <Row gap="sm" align="center">
    <Box shrink={false}><Button size="sm" variant="outline" onPress={back}>{'‹ ' + labels.back}</Button></Box>
    <Box grow minWidth={0}><Text size="md" weight="semibold">{title}</Text></Box>
  </Row>
}

function EventDetail({ row, labels, locale }: { row: HistoryEvent; labels: Labels; locale: string }) {
  const number = new Intl.NumberFormat(locale, { maximumFractionDigits: 3 })
  const { local_seconds, github_seconds, code, state, receipt, version, changed_by } = row.detail
  const reason = statusLabel(labels, row.type === 'uyandirma_basarisiz' ? receipt : code)
  const migration = row.type === 'veri_tasindi' ? migrationFields.flatMap(key => {
    const count = row.detail[key]
    return typeof count === 'number' ? [{ label: labels.migrationCounts[key], value: number.format(count) }] : []
  }) : []
  const info = [
    displayTime(row.at_ms, locale, 'medium'), row.repo,
    local_seconds == null ? null : number.format(local_seconds) + ' ' + labels.localSeconds,
    github_seconds == null ? null : number.format(github_seconds) + ' ' + labels.githubSeconds,
    statusLabel(labels, state),
    version == null ? null : versionLabel(labels, version),
    changed_by === 'panel' ? labels.panelAuthor : changed_by === 'agent' ? row.provider || labels.agentAuthor : null
  ].filter(Boolean).join(' · ')
  return <Stack gap="xs">
    <DetailHeader title={eventLabel(labels, row)} labels={labels} back={() => set(selectedEvent, null)} />
    {reason ? <Text size="sm" tone="danger">{reason}</Text> : null}
    <Text muted size="sm">{info}</Text>
    {migration.length ? <KeyValue items={migration} /> : null}
  </Stack>
}


const versionLabel = (labels: Labels, version: number) => labels.version.replace('{n}', String(version))
const optionFor = (labels: Labels, choice: Choice) => ({
  value: choice.terminal_id,
  label: (choice.title || labels.untitledTab) + ' / ' + choice.provider + ' / ' + (statusLabel(labels, choice.state) ?? labels.offline)
})

async function loadBookHistory(repoId: string, turn: number) {
  try {
    const rows = await plugin.request('playbookHistory', { repo_id: repoId }) as Book[]
    const state = read(editor)
    if (turn === editorSequence && state?.repoId === repoId) set(editor, { ...state, history: rows })
  } catch {
    const state = read(editor)
    if (turn === editorSequence && state?.repoId === repoId) set(editor, { ...state, failed: true })
  }
}

function openBook(repository: Repository, mode: Editor['mode']) {
  const turn = ++editorSequence
  const repoId = repository.repo_id
  set(editor, { repoId, mode, baseVersion: repository.playbook?.version ?? 0, draft: repository.playbook?.text ?? '',
    history: null, conflict: null, failed: false })
  if (mode === 'history') return loadBookHistory(repoId, turn)
}

function closeBook() {
  editorSequence++
  set(editor, null)
}

function leaveRepository() {
  set(selectedRepo, null)
  set(expanded, {})
  closeBook()
}

function saveBook(state: Editor, version?: number) {
  const turn = editorSequence
  const input = { repo_id: state.repoId, base_version: state.baseVersion }
  return act(async () => {
    try {
      const reply = (version == null
        ? await plugin.request('savePlaybook', { ...input, text: state.draft })
        : await plugin.request('restorePlaybook', { ...input, version })) as
        { version: number } | { error: 'playbook_conflict'; current: Conflict }
      const selected = read(editor)
      if (turn !== editorSequence || selected?.repoId !== state.repoId) return
      if (!('error' in reply)) return closeBook()
      set(editor, { ...selected, baseVersion: reply.current.version, conflict: reply.current, failed: false })
      if (selected.mode === 'history') await loadBookHistory(selected.repoId, turn)
    } catch {
      const selected = read(editor)
      if (turn === editorSequence && selected?.repoId === state.repoId) set(editor, { ...selected, failed: true })
    }
  })
}

function BookEditor({ state, labels, locale, waiting }: {
  state: Editor; labels: Labels; locale: string; waiting: boolean
}) {
  const version = (number: number) => versionLabel(labels, number)
  const length = [...state.draft].length
  return <Stack gap="xs">
    {state.failed ? <Callout tone="danger">{labels.actionError}</Callout> : null}
    {state.conflict ? <Stack gap="xs">
      <Callout tone="warning">{labels.bookConflict.replace('{n}', String(state.conflict.version))}</Callout>
      {state.conflict.text != null ? <CodeView code={state.conflict.text} wrap /> : null}
    </Stack> : null}
    {state.mode === 'edit' ? <>
      <Textarea label={labels.book} value={state.draft} rows={5} disabled={waiting}
        onChange={draft => {
          const selected = read(editor)
          if (selected?.repoId === state.repoId && selected.mode === 'edit') set(editor, { ...selected, draft })
        }} />
    </> : <>
      {!state.history ? (state.failed ? null : <Text muted>{labels.loadingHistory}</Text>) : null}
      {state.history?.length === 0 ? <Text muted>{labels.noHistory}</Text> : null}
      {state.history?.map(row => <Stack key={row.version} gap="xs">
        <Text weight="semibold">{version(row.version) + ' · ' + displayTime(row.changed_at, locale) + ' · ' +
          (row.changed_by === 'panel' ? labels.panelAuthor : row.changed_by.provider)}</Text>
        <CodeView code={row.text} wrap />
        <Button variant="outline" size="sm" disabled={waiting || row.version === state.baseVersion}
          onPress={() => saveBook(state, row.version)}>{labels.restoreVersion.replace('{n}', String(row.version))}</Button>
      </Stack>)}
    </>}
    <Row wrap gap="xs">
      {state.mode === 'edit' ? <Button variant="solid" tone="accent" size="sm" disabled={waiting || length < 20 || length > 8000}
        onPress={() => saveBook(state)}>{labels.save}</Button> : null}
      <Button size="sm" variant="outline" onPress={closeBook}>{labels.closeBook}</Button>
    </Row>
  </Stack>
}

const pendingJobs = (repository: Repository) =>
  repository.jobs.filter(job => job.state === 'bekliyor' || job.state === 'teslim_edildi').length

function subscriberLabel(repository: Repository, data: View, labels: Labels) {
  const owner = data.targets.find(target => target.target_id === repository.subscription?.target_id)
  return owner ? owner.provider + ' · ' + (statusLabel(labels, owner.state) ?? labels.offline) : labels.offline
}

const subjectLabel = (labels: Labels, type: string) =>
  Object.hasOwn(labels.subjects, type) ? labels.subjects[type as keyof Labels['subjects']] : type

const closureLabel = (labels: Labels, state: string) =>
  Object.hasOwn(labels.closures, state) ? labels.closures[state as keyof Labels['closures']] : labels.closureUnknown

function RepoDetail({ repository, data, labels, waiting }: {
  repository: Repository; data: View; labels: Labels; waiting: boolean
}) {
  const subscription = repository.subscription
  const owner = data.targets.find(target => target.target_id === subscription?.target_id)
  const currentEditor = read(editor)
  const state = currentEditor?.repoId === repository.repo_id ? currentEditor : null
  const editing = state?.mode === 'edit'
  const locale = data.settings.locale
  const book = repository.playbook
  const preview = book?.text.trim().replace(/\s+/gu, ' ') ?? ''
  const folderPath = data.focused_repos?.find(row => row.repo_id === repository.repo_id)?.path
  return <Stack gap="xs">
    <DetailHeader title={repository.repo} labels={labels} back={leaveRepository} />
    {folderPath ? <Text size="sm" muted>{folderPath}</Text> : null}
    {subscription ? <Text muted size="sm">{subscriberLabel(repository, data, labels)}</Text> : null}
    <Text size="sm">{labels.pendingJobs.replace('{n}', String(pendingJobs(repository)))}</Text>
    {owner?.needs_review ? <Callout tone="warning">{labels.review}</Callout> : null}
    {subscription?.reasons.length ? <Text size="sm">{labels.reasons + ': ' + subscription.reasons.join(', ')}</Text> : null}
    {subscription?.subject_types.length ? <Text size="sm">
      {labels.subjectTypes + ': ' + subscription.subject_types.map(type => subjectLabel(labels, type)).join(', ')}
    </Text> : null}
    {repository.jobs.map(job => {
      const holder = data.targets.find(target => target.target_id === job.lease_target_id)
      const url = job.web_url
      const open = read(expanded)[job.job_id]
      return <Card key={job.job_id}>
        <Stack gap="xs">
          <Text weight="semibold">{job.title || subjectLabel(labels, job.subject_type)}</Text>
          <Row wrap align="center" gap="xs">
            <Badge tone={job.state === 'tamam' ? 'success' : 'warning'}>{statusLabel(labels, job.state) ?? labels.unavailable}</Badge>
            <Text muted size="xs">{subjectLabel(labels, job.subject_type) + ' · ' + displayTime(job.updated_at, locale)}</Text>
          </Row>
          {!job.supported ? <Text muted size="xs">{labels.unsupported}</Text> : null}
          <Text muted size="sm">{closureLabel(labels, job.close_state)}</Text>
          <Row wrap gap="xs">
            {url ? <Button size="sm" variant="outline" icon="open-external"
              onPress={() => act(() => host.call('shell.openExternal', { url }), false)}>{labels.openGithub}</Button> : null}
            <Button size="sm" variant="outline" onPress={() => set(expanded, { ...read(expanded), [job.job_id]: !open })}>
              {labels.jobDetail}
            </Button>
          </Row>
          {open ? <Stack gap="xs">
            <Text size="sm">{labels.jobTarget + ' ' + (holder?.title || holder?.provider || '–')}</Text>
            {job.expires_at != null ? <Text size="sm">{labels.lease + ' ' + displayTime(job.expires_at, locale)}</Text> : null}
            {job.reason ? <Text size="sm">{labels.reasons + ' · ' + job.reason}</Text> : null}
          </Stack> : null}
        </Stack>
      </Card>
    })}
    {!editing ? <Stack gap="xs">
      <Heading level={3}>{labels.book}</Heading>
      <Text size="sm" muted truncate>{book ? preview : labels.noBook}</Text>
    </Stack> : null}
    {!editing || book ? <Row wrap gap="xs">
      {!editing ? <Button size="sm" variant="outline" disabled={waiting}
        onPress={() => { void openBook(repository, 'edit') }}>{book ? labels.edit : labels.writeBook}</Button> : null}
      {book && state?.mode !== 'history' ? <Button size="sm" variant="outline" disabled={waiting}
        onPress={() => { void openBook(repository, 'history') }}>{labels.history}</Button> : null}
    </Row> : null}
    {state ? <BookEditor state={state} labels={labels} locale={locale} waiting={waiting} /> : null}
    {!state ? <Row wrap gap="sm" align="center">
      <Box grow minWidth={0}><Text muted size="xs">{labels.hideHint}</Text></Box>
      <Button tone="danger" variant="outline" size="sm" disabled={waiting}
        onPress={() => act(() => plugin.request('hideRepo', { repo_id: repository.repo_id }))}>{labels.hide}</Button>
    </Row> : null}
  </Stack>
}

function Scope({ data, labels }: { data: View; labels: Labels }) {
  if (!data.focused_repos) return null
  return <Segments label={labels.repoScope} selected={read(showAll) ? 'all' : 'focused'} options={[
    { value: 'focused', label: labels.onlyRepo }, { value: 'all', label: labels.showAll }
  ]} onChange={choice => {
    set(showAll, choice === 'all')
    leaveRepository()
    resetEvents()
  }} />
}

function Segments<Value extends string>({ label, selected, options, onChange }: {
  label: string; selected: Value; options: readonly { value: Value; label: string; count?: string; icon?: 'warning' }[];
  onChange: (value: Value) => void
}) {
  return <Toolbar label={label}>
    <Box width="100%" minWidth={0}>
    <Grid columns={2} gap="xs">
      {options.map(option => {
        const text = option.count != null ? option.label + ' · ' + option.count : option.label
        const chosen = selected === option.value
        return <Box key={option.value} grow align="stretch">
          <Button size="sm" tooltip={text} icon={option.icon}
            variant={chosen ? 'solid' : 'outline'} tone={chosen ? 'accent' : undefined} onPress={() => {
              if (!chosen) onChange(option.value)
            }}>{text}</Button>
        </Box>
      })}
    </Grid>
    </Box>
  </Toolbar>
}

function SummaryRow({ name, note, badge, tone, indented = false, onPress }: {
  name: string; note: string; badge: string; tone?: Tone; indented?: boolean; onPress?: () => void
}) {
  return <ListItem disabled={!onPress} onPress={onPress}>
    <Row align="center" gap="xs">
      {indented ? <Box width={12} shrink={false} /> : null}
      <Box grow minWidth={0}>
        <Text size="sm" truncate>{name}</Text>
        <Text muted size="xs" truncate>{note}</Text>
      </Box>
      <Box shrink={false}>
        <Badge tone={tone}>{badge}</Badge>
      </Box>
    </Row>
  </ListItem>
}

function rowTone(owner: Target | undefined, subscribed: boolean) {
  if (owner?.needs_review || owner?.state === 'ambiguous') return 'warning'
  return subscribed ? 'success' : 'neutral'
}

function RepoList({ rows, title, data, labels }: {
  rows: Repository[]; title: string; data: View; labels: Labels
}) {
  const number = new Intl.NumberFormat(data.settings.locale)
  return <Box maxHeight={420} scroll="y"><List label={title}>
    {rows.map(repository => {
      const owner = data.targets.find(target => target.target_id === repository.subscription?.target_id)
      const subscribed = Boolean(repository.subscription)
      const note = owner ? (owner.title || owner.provider) + ' · ' + (statusLabel(labels, owner.state) ?? labels.offline)
        : subscribed ? labels.offline : labels.noSubscriber
      const count = pendingJobs(repository)
      return <SummaryRow key={repository.repo_id} name={repository.repo} note={note} tone={rowTone(owner, subscribed)}
        badge={count ? number.format(count) : subscribed ? labels.subscribed : labels.free}
        onPress={() => set(selectedRepo, repository.repo_id)} />
    })}
  </List></Box>
}

function viewLabel(labels: Labels, value: string) {
  const label = labels[value as keyof Labels]
  return typeof label === 'string' ? label : labels.unavailable
}

function Header({ data, labels, waiting }: { data: View; labels: Labels; waiting: boolean }) {
  const active = data.settings.mode === 'active'
  const problems = problemMessages(labels, data.scan, null, data.connection, data.delivery_error)
  const time = data.scan.last_success ? new Intl.DateTimeFormat(data.settings.locale, { timeStyle: 'short' })
    .format(new Date(data.scan.last_success)) : null
  const status = [active ? labels.running : labels.paused, time].filter(Boolean).join(' · ')
  return <Stack gap="xs">
    <Row wrap gap="xs" justify="between" align="center">
      <Badge tone={problems.length ? 'danger' : active ? 'success' : 'neutral'}>{status}</Badge>
      <Toolbar label={labels.controls} gap="xs">
        <IconButton icon="refresh" label={labels.refresh} variant="ghost" size="sm" disabled={waiting}
          onPress={() => act(() => plugin.request('refresh'))} />
        <IconButton icon={active ? 'pause' : 'play'} label={active ? labels.pause : labels.resume}
          variant="ghost" size="sm" disabled={waiting}
          onPress={() => configure({ mode: active ? 'observe' : 'active' })} />
      </Toolbar>
    </Row>
    <Questions data={data} labels={labels} waiting={waiting} />
    {problems.map(message => <Callout key={message} tone="danger">{message}</Callout>)}
    {read(failed) ? <Callout tone="danger">{labels.actionError}</Callout> : null}
  </Stack>
}

function Questions({ data, labels, waiting }: { data: View; labels: Labels; waiting: boolean }) {
  const scope = scopeRepo()
  const names = scope && new Set(scope.map(row => row.repo.toLowerCase()))
  const questions = names ? data.questions.filter(question => names.has(question.repo.toLowerCase())) : data.questions
  if (!questions.length) return null
  const count = new Intl.NumberFormat(data.settings.locale).format(questions.length)
  const options = data.choices.map(choice => optionFor(labels, choice))
  return <Collapsible title={labels.questions + ' · ' + count} open={read(questionsOpen)}
    onChange={open => set(questionsOpen, open)}>
    <Box maxHeight={300} scroll="y" gap="sm">
      {questions.map(question => {
        const choices = read(questionDestinations)
        const next = options.some(option => option.value === choices[question.question_id]) ? choices[question.question_id] : ''
        const asker = data.targets.find(target => target.target_id === question.asked_by)
        return <Callout key={question.question_id} tone="warning"><Stack gap="xs">
          <Badge tone="warning">{labels.statuses.soru_bekliyor}</Badge>
          <Text weight="semibold">{question.repo}</Text>
          <Text>{question.question}</Text>
          {asker ? <Text muted size="sm">{labels.askedBy + ' · ' + (asker.title || asker.provider)}</Text> : null}
          <Text muted size="sm">{viewLabel(labels, question.notification)}</Text>
          {options.length ? <Select label={labels.pickTarget} value={next || undefined} disabled={waiting} options={options}
            onChange={value => set(questionDestinations, { ...read(questionDestinations), [question.question_id]: value })} /> : null}
          <Button size="sm" variant="solid" tone="accent" disabled={!next || waiting}
            onPress={() => act(() => plugin.request('transferQuestion', {
              terminal_id: next, question_id: question.question_id
            }))}>{labels.transfer}</Button>
        </Stack></Callout>
      })}
    </Box>
  </Collapsible>
}

function Subscribers({ data, labels }: { data: View; labels: Labels }) {
  const repoCounts = new Map<string, number>()
  for (const { subscription } of data.repositories) {
    if (!subscription) continue
    const id = subscription.target_id
    repoCounts.set(id, (repoCounts.get(id) ?? 0) + 1)
  }
  const subscribers = data.targets.filter(target => repoCounts.has(target.target_id))
  const number = new Intl.NumberFormat(data.settings.locale)
  return <Stack gap="xs">
    <Heading level={3}>{labels.subscribers + ' · ' + number.format(subscribers.length)}</Heading>
    {subscribers.length ? <Box maxHeight={240} scroll="y"><List label={labels.subscribers}>
      {subscribers.map(target => {
        const count = repoCounts.get(target.target_id) ?? 0
        const repos = (count === 1 ? labels.subscriberRepo : labels.subscriberRepos).replace('{n}', number.format(count))
        const wakes = (target.wake_count === 1 ? labels.subscriberWake : labels.subscriberWakes)
          .replace('{n}', number.format(target.wake_count))
        return <SummaryRow key={target.target_id} name={target.title || target.provider}
          note={[target.provider, repos, wakes].join(' · ')} badge={statusLabel(labels, target.state) ?? labels.offline}
          tone={rowTone(target, false)} />
      })}
    </List></Box> : <Text size="sm" muted>{labels.noSubscribedAgents}</Text>}
  </Stack>
}

function Preferences({ data, labels, waiting }: { data: View; labels: Labels; waiting: boolean }) {
  const settings = data.settings
  return <Stack gap="sm">
    <Select label={labels.locale} value={settings.locale} disabled={waiting}
      options={[{ value: 'en', label: 'English' }, { value: 'tr', label: 'Türkçe' }]}
      onChange={locale => { if (locale === 'en' || locale === 'tr') void configure({ locale }) }} />
    <Select label={labels.close} value={settings.close} disabled={waiting}
      options={[{ value: 'read', label: labels.read }, { value: 'done', label: labels.done }]}
      onChange={close => { if (close === 'read' || close === 'done') void configure({ close }) }} />
    <Select label={labels.wakeLimit} value={settings.wake_limit} disabled={waiting}
      options={wakeLimits.map(value => ({ value, label: value === 'none' ? labels.wakeUnlimited : value }))}
      onChange={wake_limit => { if (wakeLimits.includes(wake_limit)) void configure({ wake_limit }) }} />
    <Text muted size="xs">{labels.wakeLimitHint}</Text>
    <Select label={labels.feedback} value={settings.feedback} disabled={waiting}
      options={feedbackModes.map(value => ({ value, label: labels.feedbackModes[value] }))}
      onChange={value => { const feedback = feedbackModes.find(mode => mode === value); if (feedback) void configure({ feedback }) }} />
    <Text muted size="xs">{labels.feedbackHint}</Text>
    <Subscribers data={data} labels={labels} />
    <Collapsible title={labels.details} defaultOpen={data.preview?.detailsOpen === true}>
      <KeyValue items={[
        { label: labels.account, value: data.scan.account_id ?? '–' },
        { label: labels.nextScan, value: data.scan.next_at > data.now ? displayTime(data.scan.next_at, settings.locale) : '–' },
        { label: labels.connection, value: viewLabel(labels, data.connection) }
      ]} />
    </Collapsible>
    <Heading level={3}>{labels.hidden + ' · ' + (data.hidden_repos?.length ?? 0)}</Heading>
    <Text muted size="xs">{labels.hiddenHint}</Text>
    {data.hidden_repos?.map(row => <Row key={row.repo_id} gap="xs" align="center">
      <Box minWidth={0} grow><Text size="sm">{row.repo}</Text></Box>
      <Button size="sm" variant="outline" disabled={waiting}
        onPress={() => act(() => plugin.request('unhideRepo', { repo_id: row.repo_id }))}>{labels.restoreRepo}</Button>
    </Row>)}
  </Stack>
}

function FolderList({ data, labels }: { data: View; labels: Labels }) {
  const number = new Intl.NumberFormat(data.settings.locale)
  return <Stack gap="xs">
    <Text muted size="sm">{labels.folder}</Text>
    <Box maxHeight={420} scroll="y"><List label={labels.subscriptions}>
      {data.focused_repos?.map(row => {
        const repo = data.repositories.find(item => item.repo_id === row.repo_id)
        const count = repo ? pendingJobs(repo) : 0
        const subscribed = Boolean(repo?.subscription)
        const owner = data.targets.find(item => item.target_id === repo?.subscription?.target_id)
        const note = [row.path, owner?.title, owner?.provider,
          owner?.state === 'ambiguous' ? labels.statuses.ambiguous : null, repo?.subscription ? null : labels.noSubscriber]
          .filter(Boolean).join(' · ')
        return <SummaryRow key={row.path || '/'} name={row.repo} note={note} indented={Boolean(row.path)}
          tone={rowTone(owner, subscribed)} badge={count ? number.format(count) : subscribed ? labels.subscribed : labels.free}
          onPress={repo ? () => set(selectedRepo, repo.repo_id) : undefined} />
      })}
    </List></Box>
  </Stack>
}

export default function Panel() {
  const data = read(view)
  const labels = panelText(data?.settings.locale)
  const waiting = read(busy)
  if (!data) return <Text>{read(failed) ? labels.actionError : labels.loading}</Text>

  const scope = scopeRepo()
  const repositories = scope ? data.repositories.filter(repository => scope.some(row => row.repo_id === repository.repo_id))
    : data.repositories
  const subscribed = repositories.filter(repository => repository.subscription)
  const pending = repositories.filter(repository => !repository.subscription && pendingJobs(repository) > 0)
  const playbooks = repositories.filter(repository => !repository.subscription && repository.playbook && pendingJobs(repository) === 0)
  const number = new Intl.NumberFormat(data.settings.locale)
  const pendingCount = pending.reduce((sum, repository) => sum + pendingJobs(repository), 0)
  const active = read(section)
  const rows = active === 'subscriptions' ? subscribed : pending
  const detail = repositories.find(repo => repo.repo_id === read(selectedRepo))
  const title = active === 'subscriptions' ? labels.subscriptions : labels.unsubscribed
  const empty = scope?.length === 0 ? labels.noFolderRepos : active === 'subscriptions' ? labels.noSubscriptions : labels.noUnsubscribed
  return <Box minWidth={0} gap="sm">
    <Header data={data} labels={labels} waiting={waiting} />
    <Segments<Section> label={labels.panelTabs} selected={active} options={[
      { value: 'subscriptions', label: labels.subscriptions, count: number.format(subscribed.length) },
      { value: 'pending', label: labels.unsubscribed, count: number.format(pendingCount) },
      { value: 'events', label: labels.recentEvents, icon: read(recentError) ? 'warning' : undefined },
      { value: 'settings', label: labels.settings }
    ]} onChange={value => {
      leaveRepository()
      set(selectedEvent, null)
      set(section, value)
    }} />
    {active === 'settings' ? <Preferences data={data} labels={labels} waiting={waiting} />
      : active === 'events' ? <RecentEvents data={data} labels={labels} />
      : detail ? <RepoDetail repository={detail} data={data} labels={labels} waiting={waiting} />
      : <Stack gap="sm">
        <Scope data={data} labels={labels} />
        {active === 'subscriptions' && scope?.length ? <FolderList data={data} labels={labels} />
          : rows.length ? <RepoList rows={rows} title={title} data={data} labels={labels} /> : <EmptyState title={empty} />}
        {active === 'pending' && playbooks.length ? <Stack gap="xs">
          <Text muted size="xs" weight="semibold">{labels.playbookOnly}</Text>
          <RepoList rows={playbooks} title={labels.playbookOnly} data={data} labels={labels} />
        </Stack> : null}
      </Stack>}
  </Box>
}
