import { validBookText } from './playbooks.mjs'

const token = { type: 'string', minLength: 1, maxLength: 128, pattern: '\\S' }
const repo = { ...token, maxLength: 180 }
const cursor = { ...token, type: ['string', 'null'] }
const filter = { type: 'array', maxItems: 50, items: token }
const playbookText = { type: 'string', minLength: 20, maxLength: 8000 }
const positive = { type: 'integer', minimum: 1 }
const target = { target_id: token }
const errorCode = { type: 'string', pattern: '^[a-z][a-z_]{1,40}$' }
const mutation = { ...target, request_id: token }
const lease = { job_id: token, lease_id: token }

function object(required, optional = {}) {
  return {
    type: 'object', additionalProperties: false, required: Object.keys(required),
    properties: { ...required, ...optional }
  }
}

export const specs = {
  whoami: ['Identify this Orca session.', 'Bu Orca oturumunu tanıt.', object({ terminal_handle: token })],
  subscribe: ['Subscribe to a repository.', 'Bir depoya abone ol.', object(
    { ...mutation, repo }, { reasons: filter, subject_types: filter, playbook: playbookText })],
  playbook_get: ['Read the current repository playbook.', 'Güncel depo talimatını oku.', object({ ...target, repo })],
  playbook_set: ['Update the repository playbook at the owner’s request while holding no active lease.',
    'Etkin iş kirası yokken sahibin isteğiyle depo talimatını güncelle.',
    object({ ...mutation, repo, text: playbookText, base_version: { type: 'integer', minimum: 0 } })],
  subscriptions: ['List your repository subscriptions.', 'Depo aboneliklerini listele.', object(target, { repo, cursor })],
  unsubscribe: ['Release a repository subscription.', 'Depo aboneliğini bırak.', object({ ...mutation, repo, generation: positive })],
  take: ['Claim waiting work.', 'Bekleyen işleri al.', object(
    mutation, { repo, limit: { ...positive, maximum: 50 }, cursor })],
  detail: ['Read the claimed work and its events.', 'Aldığın işin ayrıntılarını ve olaylarını oku.', object(
    { ...target, ...lease }, { cursor })],
  renew: ['Extend an active lease.', 'Etkin kirayı uzat.', object({ ...mutation, ...lease })],
  ask: ['Record a question for the owner.', 'Sahibe sorulacak soruyu kaydet.', object(
    { ...mutation, ...lease, question: { ...token, maxLength: 512 } })],
  resume: ['Resume work after an answer.', 'Yanıt geldikten sonra işe devam et.', object(
    { ...mutation, question_id: token, answer_ref: { ...token, maxLength: 512 } })],
  finish: ['Record the local result and check GitHub closure.', 'Yerel sonucu kaydet ve GitHub kapanışını denetle.', object(
    { ...mutation, ...lease, result: { type: 'string', enum: ['completed', 'queued', 'no_op'] } },
    { note: { type: 'string', maxLength: 1024 } })],
  release: ['Release your lease.', 'İşin kirasını bırak.', object(
    { ...mutation, ...lease, reason: { ...token, maxLength: 1024 } })],
  status: ['Read job, question and closure status. Set include_events for recent activity.',
    'İşin, sorunun ve kapanışın durumunu gör. Son hareketler için include_events kullan.', object(
    { ...target, job_id: token }, { include_events: { type: 'boolean' } })],
  feedback_draft: ['Draft a report about GitHub Wake itself, a problem or an idea. Write in general terms: a reader must not be able to tell whose project it happened in. Posts nothing; follow the returned steps.',
    'GitHub Wake’in kendisiyle ilgili bir sorun ya da fikir için bildirim taslağı hazırla. Genel yaz: okuyan kişi sorunun kimin hangi projesinde yaşandığını anlayamamalı. Bir şey göndermez; dönen adımları izle.',
    object({ ...target, kind: { type: 'string', enum: ['bug', 'improvement'] }, summary: { ...token, maxLength: 120 },
      details: { ...token, maxLength: 4000 } }, { codes: { type: 'array', maxItems: 10, items: errorCode } })]
}

function validValue(schema, value) {
  if (schema === playbookText) return validBookText(value)
  if (value === null) return Array.isArray(schema.type) && schema.type.includes('null')
  if (schema.type === 'integer') {
    return Number.isSafeInteger(value) && value >= schema.minimum && (schema.maximum == null || value <= schema.maximum)
  }
  if (schema.type === 'boolean') return typeof value === 'boolean'
  if (schema.type === 'array') {
    return Array.isArray(value) && value.length <= schema.maxItems &&
      Array.from(value).every(item => validValue(schema.items, item))
  }
  return typeof value === 'string' && (schema.minLength == null || value.length >= schema.minLength) &&
    (schema.maxLength == null || value.length <= schema.maxLength) &&
    (!schema.pattern || new RegExp(schema.pattern, 'u').test(value)) && (!schema.enum || schema.enum.includes(value))
}

export function checkInput(schema, input) {
  if (!input || (Object.getPrototypeOf(input) !== Object.prototype && Object.getPrototypeOf(input) !== null)) {
    throw new Error('invalid_input')
  }
  if (!schema.required.every(key => Object.hasOwn(input, key)) ||
      !Object.entries(input).every(([key, value]) =>
        Object.hasOwn(schema.properties, key) && validValue(schema.properties[key], value))) {
    throw new Error('invalid_input')
  }
}
