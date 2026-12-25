import { reconcileClosures } from './close.mjs'
import { recordEvent } from './events.mjs'
import { focusedRepos } from './focus.mjs'
import { githubRetryAt, rememberGithubWait } from './github.mjs'
import { recover } from './leases.mjs'
import { serve } from './mcp.mjs'
import { poll } from './poll.mjs'
import { dependencies } from './profile.mjs'
import { sender } from './sender.mjs'
import { bindAccount, transaction } from './store.mjs'
import { tools } from './tools.mjs'
import { attachPanel, readSettings } from './view.mjs'
import { wake } from './wake.mjs'

const startupAccountErrors = new Set(['gh_missing', 'rate_limited', 'timeout', 'account_unavailable'])

export async function start(orca, deps) {
  const { db, api, clock } = deps
  const installed = deps.profile === 'installed'
  const controller = new AbortController()
  let server
  let panel
  let outbound
  let runner
  let verified = false
  let startupAuthError = null
  let polling
  let timer
  let shutdown
  let stopping = false
  let lastMode
  let eventRefresh = false
  let contextSequence = 0
  let focusSequence = 0
  const listeners = []
  const operations = new Set()
  const ctx = {
    ...deps, host: orca.host, settings: readSettings(null), signal: controller.signal,
    connection: 'offline', nextAt: 0, scanError: null, focusedRepos: null,
    logEvent(line) {
      if (!eventRefresh) {
        eventRefresh = true
        queueMicrotask(() => {
          eventRefresh = false
          if (!stopping) {
            try { panel?.publishEvents() } catch {
              // The panel may close before the queued update arrives.
            }
          }
        })
      }
      orca.log?.(line)
    },
    api: { ...api, async account(signal) {
      startupAuthError = null
      try {
        const id = await api.account(signal)
        const existing = db.prepare('SELECT account_id FROM scan').get()
        verified = !existing || existing.account_id === id
        return id
      } catch (error) {
        verified = false
        throw error
      }
    } }
  }

  function track(fn) {
    if (stopping) return Promise.resolve()
    const running = Promise.resolve().then(fn).finally(() => operations.delete(running))
    operations.add(running)
    return running
  }

  async function resolveFocus() {
    if (ctx.focusContext === undefined || stopping) return
    const turn = ++focusSequence
    const repo = await focusedRepos(ctx, ctx.focusContext)
    if (!stopping && turn === focusSequence && JSON.stringify(repo) !== JSON.stringify(ctx.focusedRepos)) {
      ctx.focusedRepos = repo
      panel.publish()
    }
  }

  function setFocus(context) {
    contextSequence++
    ctx.focusContext = context ?? null
    return resolveFocus()
  }

  async function initialFocus(turn) {
    let context = null
    try { context = await orca.host.call('workspace.readContext', {}) } catch {}
    if (!stopping && turn === contextSequence) await setFocus(context)
  }

  const accountReady = () => db.prepare('SELECT 1 FROM scan WHERE frozen=0').get() !== undefined
  ctx.canDeliver = () => !stopping && ctx.settings.mode === 'active' &&
    ctx.connection === 'ready' && verified && accountReady()
  ctx.deliveryError = () => outbound?.deliveryError() ?? null
  ctx.deliveryChanged = () => { void track(() => panel.publish()).catch(() => {}) }

  async function evaluate(event) {
    if (!runner && ctx.canDeliver()) runner = wake(ctx, outbound, clock)
    if (!runner) return
    const targets = db.prepare(`SELECT DISTINCT s.target_id, t.terminal_id
      FROM subscriptions s JOIN targets t USING (target_id)`).all()
    for (const { target_id, terminal_id } of targets) {
      if (stopping || !runner) break
      await runner.evaluate(target_id, event?.terminalId === terminal_id ? event.state : undefined)
    }
  }

  async function changed(event) {
    if (stopping) return
    await evaluate(event)
    if (!stopping) panel.publish()
  }

  function schedule() {
    timer?.()
    if (installed && !stopping) {
      timer = clock.after(Math.max(0, ctx.nextAt - ctx.now()), refresh)
    }
  }

  async function reconcile() {
    await reconcileClosures(ctx).catch(() => orca.log?.('closure_reconciliation_failed'))
    const retryAt = githubRetryAt(db)
    if (retryAt > ctx.now()) {
      ctx.nextAt = Math.max(ctx.nextAt, retryAt)
      ctx.scanError = 'rate_limited'
    }
  }

  function refresh() {
    if (stopping) return Promise.resolve({ added: 0, next_at: ctx.nextAt, error: 'cancelled' })
    const due = ctx.now() >= ctx.nextAt
    polling ??= poll(ctx, ctx.signal).then(async result => {
      if (stopping) return result
      ctx.nextAt = result.next_at
      ctx.scanError = startupAuthError ?? result.error ?? null
      if (result.error === 'notification_access') verified = false
      if (accountReady()) recover(ctx)
      if (due && !result.error) await reconcile()
      if (due && ctx.focusContext) void track(resolveFocus).catch(() => {})
      schedule()
      await changed()
      return { ...result, next_at: ctx.nextAt, ...(ctx.scanError && { error: ctx.scanError }) }
    }).finally(() => { polling = null })
    return polling
  }
  ctx.refresh = refresh
  ctx.settingsChanged = async () => {
    const activated = lastMode !== 'active' && ctx.settings.mode === 'active'
    lastMode = ctx.settings.mode
    if (activated) {
      await polling
      const previous = ctx.nextAt
      await reconcile()
      if (ctx.nextAt !== previous) schedule()
    }
    await changed()
  }

  function stop() {
    stopping = true
    shutdown ??= (async () => {
      controller.abort()
      timer?.()
      runner?.cancel()
      for (const listener of listeners) listener?.dispose()
      const panelClosed = panel?.dispose()
      await Promise.allSettled([polling, panelClosed, server?.stop(), outbound?.stop(), ...operations])
      if (db.isOpen) db.close()
    })()
    return shutdown
  }

  try {
    ctx.settings = readSettings(await orca.settings.get())
    lastMode = ctx.settings.mode
    panel = attachPanel(orca, ctx)
    listeners.push(orca.panels.handle('health', () => ({ profile: deps.profile })))
    if (installed) {
      outbound = sender(ctx)
      const service = tools(ctx)
      try {
        server = await serve(deps.manifest, {
          ...service,
          async call(name, input) {
            try {
              return await service.call(name, input)
            } finally {
              if (!stopping) {
                if (name === 'subscribe' || name === 'unsubscribe') void track(resolveFocus).catch(() => {})
                await changed()
              }
            }
          }
        }, deps.platform)
        ctx.connection = 'ready'
      } catch (error) {
        ctx.connection = error.code === 'port_in_use' ? 'port_in_use' : 'unavailable'
      }
    }

    const initialTurn = contextSequence
    listeners.push(
      orca.events.on('agent.status.changed', event => track(() => changed(event))
        .catch(() => orca.log?.('agent_status_event_failed'))),
      orca.events.on('workspace.changed', event => track(async () => {
        await Promise.all([setFocus(event?.context), installed && ctx.now() >= ctx.nextAt ? refresh() : changed()])
      }).catch(() => orca.log?.('workspace_event_failed')))
    )
    if (orca.settings.onDidChange) listeners.push(orca.settings.onDidChange(change => {
      if (change?.key) void track(() => panel.syncSettings()).catch(() => {})
    }))
    const initial = track(() => initialFocus(initialTurn)).catch(() => {})
    if (installed) {
      const existing = db.prepare('SELECT next_at, error FROM scan').get()
      if (existing && existing.next_at > ctx.now() && existing.error !== 'rate_limited' &&
          githubRetryAt(db) <= ctx.now()) {
        const account = await ctx.api.account(ctx.signal).catch(error => {
          const code = error?.code ?? error?.message
          startupAuthError = startupAccountErrors.has(code) ? code : 'account_unavailable'
          if (!ctx.signal.aborted) transaction(db, () => recordEvent(ctx, 'hata', {
            detail: { source: 'gh', code: startupAuthError }
          }))
          if (code === 'rate_limited') rememberGithubWait(db, ctx.now(), error.headers ?? {}, true)
          return null
        })
        if (account) bindAccount(db, account, ctx.now())
      }
      await refresh()
    } else await changed()
    await initial
    return { stop }
  } catch (error) {
    await stop()
    throw error
  }
}

let running
export default async function activate(orca) {
  running = start(orca, dependencies(message => orca.log(message)))
  await running
}

export async function deactivate() {
  const starting = running
  running = null
  if (starting) await starting.then(instance => instance.stop(), () => {})
}
