import { recordEvent } from './events.mjs'
import { text } from './i18n.mjs'
import { transaction } from './store.mjs'

// The draft never leaves this machine from here: the agent searches and posts with its own gh.
// The agent decides what is private and writes in general terms; its text is not filtered here.
const feedbackRepo = 'atahan150/github-wake'
const day = 86_400_000
const maxCodes = 10
const codePattern = /^[a-z][a-z_]{1,40}$/

function errorCodes(ctx, given) {
  const found = new Map(given.map(code => [code, 'agent']))
  const rows = ctx.db.prepare("SELECT detail FROM events WHERE type='hata' AND at_ms>? ORDER BY at_ms DESC, id DESC")
    .all(ctx.now() - day)
  for (const row of rows) {
    const { source, code } = JSON.parse(row.detail)
    if (!codePattern.test(code ?? '') || (found.has(code) ? found.get(code) !== 'agent' : found.size >= maxCodes)) continue
    found.set(code, codePattern.test(source ?? '') ? source : 'unknown')
  }
  return [...found].map(([code, source]) => '- ' + code + ' (' + source + ')')
}

async function orcaVersion({ platform, signal }) {
  try {
    const { exit, stdout } = await platform.run('orca', ['--version'], signal)
    return exit === 0 && /^\s*v?(\d+\.\d+\.\d+[\w.-]*)\s*$/.exec(stdout)?.[1] || 'unknown'
  } catch {
    return 'unknown'
  }
}

export async function feedbackDraft(ctx, input, provider) {
  const { db, settings } = ctx
  if (settings.feedback === 'off') throw new Error('feedback_off')
  const mode = settings.feedback === 'open' ? 'open' : 'ask'
  const codes = [...new Set(input.codes ?? [])]
  // The agent puts the title on a command line, so only shell-neutral characters survive.
  const summary = input.summary.replace(/[^\p{L}\p{N} .,:;()/_<>-]/gu, ' ').replace(/ +/g, ' ').trim()
  if (!summary) throw new Error('invalid_input')
  const title = '[' + input.kind + '] ' + summary
  const errors = errorCodes(ctx, codes)
  const body = [
    '### Details', '', input.details, '', '### Environment', '',
    '- GitHub Wake: ' + (ctx.manifest?.version ?? 'unknown'), '- OS: ' + process.platform,
    '- Orca: ' + await orcaVersion(ctx), '- Delivery mode: ' + settings.mode,
    '- Language: ' + settings.locale, '- Agent: ' + provider, '',
    '### Error codes (last 24 hours)', '', ...(errors.length ? errors : ['None']), ''
  ].join('\n')
  const { search, existing, ask, send, access } = text(settings.locale, 'feedback_steps')
  transaction(db, () => recordEvent(ctx, 'oneri_hazirlandi', { targetId: input.target_id, detail: { kind: input.kind } }))
  return { repo: feedbackRepo, mode, title, body,
    steps: [search, existing, ...(mode === 'ask' ? [ask] : []), send, access] }
}
