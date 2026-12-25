import { text } from './i18n.mjs'
import { current } from './targets.mjs'

// Orca's concise JSON flattens the same warnings to their English messages.
const relayWarning = /^Accepted for relay to the server running .+; its delivery state is unknown here\.$/

function warningCode(warning) {
  if (typeof warning !== 'string') return warning?.code
  if (relayWarning.test(warning)) return 'recipient_delivery_unknown'
  return warning
}

function receipt({ exit, stdout }) {
  const { ok, result } = JSON.parse(stdout) ?? {}
  if (result?.lifecycle?.action === 'rejected') return 'refused'
  const hasMessage = [result?.messageId, result?.message?.id].some(id => typeof id === 'string' && id.trim() !== '')
  if (exit !== 0 || ok !== true || !hasMessage) return 'uncertain'
  const codes = Array.isArray(result.warnings) ? result.warnings.map(warningCode) : []
  if (codes.includes('recipient_delivery_unknown')) return 'delivery_unknown'
  return codes.includes('recipient_delivery_held') ? 'held' : 'accepted'
}

export function sender(ctx) {
  const { id, publisher } = ctx.manifest ?? {}
  if (typeof id !== 'string' || !id.trim()) throw new Error('invalid_plugin_id')
  const from = `plugin:${publisher || 'local'}.${id}`
  let deliveryIssue = null
  let stopping = false
  let tail = Promise.resolve()

  function available() {
    return !stopping && ctx.settings.mode === 'active' && ctx.canDeliver?.() !== false && !ctx.signal?.aborted
  }

  function setDeliveryError(code) {
    if (stopping || deliveryIssue === code) return
    deliveryIssue = code
    ctx.deliveryChanged?.()
  }

  async function attempt(target, beforeSend) {
    if (!available()) return 'refused'
    const live = await current(ctx, target.target_id).catch(() => null)
    if (live?.state !== 'done' || !live.terminal_id.startsWith('term_') || !available()) return 'refused'

    const locale = ctx.settings.locale
    if (beforeSend?.() === false) return 'refused'
    try {
      const result = receipt(await ctx.platform.run('orca', [
        'orchestration', 'send', '--from', from, '--to', live.terminal_id,
        '--type', 'handoff', '--delivery', 'queue', '--environment', 'local',
        '--subject', text(locale, 'wake_subject'), '--body', text(locale, 'wake_body'), '--json'
      ], ctx.signal))
      if (result === 'refused') setDeliveryError('refused')
      if (result === 'accepted' || result === 'held') setDeliveryError(null)
      return result
    } catch (error) {
      if (error?.code !== 'orca_missing') return 'uncertain'
      setDeliveryError('orca_missing')
      return 'orca_missing'
    }
  }

  function send(target, beforeSend) {
    const next = tail.then(() => attempt(target, beforeSend))
    tail = next.catch(() => {})
    return next
  }

  function stop() {
    stopping = true
    return tail
  }

  return { send, stop, deliveryError: () => deliveryIssue }
}
