import { createHash } from 'node:crypto'
import { closeThread } from './close.mjs'
import { detail } from './detail.mjs'
import { feedbackDraft } from './feedback.mjs'
import { instructions } from './instructions.mjs'
import { finishLocal, release, renew, requireLease, take } from './leases.mjs'
import { subscribe, subscriptions, unsubscribe } from './ownership.mjs'
import { jobBook, latest, resolveRepo, setBook } from './playbooks.mjs'
import { ask, notify, resume } from './questions.mjs'
import { activeAccount, transaction } from './store.mjs'
import { current, identify } from './targets.mjs'
import { checkInput, specs } from './tool-specs.mjs'
import { jobStatus, listScope, replay, unwrapCursor, wrapCursor } from './tool-state.mjs'

const inFlight = new WeakMap()

function claimedJob(job) {
  const { job_id, lease_id, expires_at, repo_id, repo, subject_type, reason, reasons, title, updated_at, subject_url } = job
  return { job_id, lease_id, expires_at, repo_id, repo, subject_type, reason, reasons, title, updated_at, subject_url }
}

const actions = {
  subscribe: { run: (ctx, input) => subscribe(ctx, input.target_id, input.repo, input) },
  unsubscribe: { run: (ctx, input) => unsubscribe(ctx, input.target_id, input.repo, input.generation) },
  take: {
    run: take,
    reply(ctx, page, scope) {
      const playbooks = new Map()
      for (const job of page.jobs) {
        if (!playbooks.has(job.repo_id)) playbooks.set(job.repo_id, jobBook(ctx, job))
      }
      return wrapCursor(ctx, { jobs: page.jobs.map(claimedJob), playbooks: Object.fromEntries(playbooks),
        next_cursor: page.next_cursor }, scope)
    }
  },
  renew: { run: renew, reply: (_, expires_at) => ({ expires_at }) },
  ask: {
    run: ask, reply: (_, question_id) => ({ question_id, notified: false }),
    after: async (ctx, reply) => ({ notified: await notify(ctx, reply.question_id) })
  },
  resume: { run: resume },
  finish: {
    run: finishLocal,
    reply: (_, job) => ({
      job_id: job.job_id, result: job.result, github_close: job.close_state
    }),
    after: async (ctx, reply) => ({ github_close: await closeThread(ctx, reply.job_id) })
  },
  playbook_set: { run: setBook },
  release: { run: release, reply: (_, state) => ({ state }) }
}

function requireActive(ctx, name) {
  // Local playbooks stay available when an unreachable GitHub pauses delivery.
  const needsDelivery = name !== 'playbook_get' && name !== 'playbook_set'
  if (ctx.settings.mode !== 'active') throw new Error('inactive_mode')
  activeAccount(ctx.db)
  // Active mode with GitHub or the local connection briefly unavailable is a temporary pause, not observation.
  if (needsDelivery && ctx.canDeliver?.() === false) throw new Error('delivery_paused')
}

async function change(ctx, name, input, fingerprint) {
  const { db } = ctx
  const action = actions[name]
  const scope = name === 'take' ? listScope(ctx, name, input) : null
  const args = scope ? { ...input, cursor: unwrapCursor(db, input.cursor, scope) } : input
  let fresh = false
  const reply = await action.run({
    ...ctx,
    verifyTarget: targetId => current(ctx, targetId),
    commitMutation: fn => transaction(db, () => {
      requireActive(ctx, name)
      activeAccount(db)
      const previous = replay(db, name, input, fingerprint)
      if (previous) return previous
      const result = fn()
      const response = action.reply ? action.reply(ctx, result, scope) : result
      db.prepare('INSERT INTO tool_requests(target_id, request_id, fingerprint, response) VALUES (?, ?, ?, ?)')
        .run(input.target_id, input.request_id, fingerprint, JSON.stringify(response))
      fresh = true
      return response
    })
  }, args)
  if (!fresh || !action.after) return reply

  const final = { ...reply, ...await action.after(ctx, reply) }
  db.prepare('UPDATE tool_requests SET response=? WHERE target_id=? AND request_id=?')
    .run(JSON.stringify(final), input.target_id, input.request_id)
  return final
}

async function changedOnce(ctx, name, input) {
  const { db } = ctx
  requireActive(ctx, name)
  activeAccount(db)
  const props = Object.keys(input).sort().map(key => [key, input[key]])
  const fingerprint = createHash('sha256').update(JSON.stringify([name, props])).digest('hex')
  let requests = inFlight.get(db)
  if (!requests) {
    requests = new Map()
    inFlight.set(db, requests)
  }
  const key = JSON.stringify([input.target_id, input.request_id])
  const pending = requests.get(key)
  if (pending) {
    if (pending.fingerprint !== fingerprint) throw new Error('request_conflict')
    return pending.promise
  }
  const previous = replay(db, name, input, fingerprint)
  if (previous) return previous
  const promise = Promise.resolve().then(() => change(ctx, name, input, fingerprint))
    .finally(() => requests.delete(key))
  requests.set(key, { fingerprint, promise })
  return promise
}

export function tools(ctx) {
  function list() {
    const locale = ctx.settings.locale
    return Object.entries(specs).map(([name, [en, tr, inputSchema]]) => ({
      name,
      description: (locale === 'tr' ? tr : en) + (name === 'whoami' ? '\n\n' + instructions(locale) : ''),
      inputSchema: structuredClone(inputSchema)
    }))
  }

  async function call(name, input = {}) {
    if (!Object.hasOwn(specs, name)) throw new Error('unknown_tool')
    checkInput(specs[name][2], input)
    input = structuredClone(input)
    if (name === 'whoami') {
      const { target_id, provider } = await identify(ctx, input)
      return { target_id, provider, mode: ctx.settings.mode }
    }
    const { target_id: targetId } = input
    const { provider } = await current(ctx, targetId)
    // Problems are reported while things are broken, so a draft needs neither delivery nor an account.
    if (name === 'feedback_draft') return feedbackDraft(ctx, input, provider)
    if (Object.hasOwn(actions, name)) return changedOnce(ctx, name, input)
    if (name === 'playbook_get') {
      requireActive(ctx, name)
      const { account_id: account } = activeAccount(ctx.db)
      return { playbook: latest(ctx.db, resolveRepo(ctx.db, account, input.repo)) }
    }
    if (name === 'status') return jobStatus(ctx, input)
    if (name === 'subscriptions') {
      const scope = listScope(ctx, name, input)
      return wrapCursor(ctx, subscriptions(ctx, targetId, unwrapCursor(ctx.db, input.cursor, scope), input.repo), scope)
    }
    const scope = JSON.stringify([name, targetId, input.job_id, input.lease_id])
    const page = await detail(ctx, { ...input, cursor: unwrapCursor(ctx.db, input.cursor, scope) })
    await current(ctx, targetId)
    const job = requireLease(ctx, input, { current: true })
    return wrapCursor(ctx, { ...page, ...jobBook(ctx, job) }, scope)
  }
  return { list, call, instructions: () => instructions(ctx.settings.locale) }
}
