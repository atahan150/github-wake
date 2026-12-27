import { defineCheck } from 'orca/testing'

const now = Date.now()
const longRepo = 'örnek-ekip/uretimdeki-siparisleri-ve-kargo-bildirimlerini-eslestiren-entegrasyon'
const scan = { account_id: '1042', last_success: new Date(now - 120_000).toISOString(),
  next_at: now + 60_000, error: null, frozen: false }
const session = { terminal_id: 'session-a', provider: 'codex', state: 'done', title: 'Bildirim işleri' }
const book = { text: 'İşleri depoda incele. Gözlemlerini iki kısa maddeyle kaydet.', version: 2,
  changed_at: now - 60_000, changed_by: 'panel' }
const job = { job_id: 'change-1', title: 'Bildirim başlığını güncelle', subject_type: 'PullRequest', supported: true,
  state: 'bekliyor', expires_at: null, close_state: 'deferred', updated_at: scan.last_success,
  web_url: 'https://github.com/example/orders/pull/17' }
const subscribed = { repo_id: '31', repo: longRepo, subscription: { target_id: 'agent', reasons: ['mention'],
  subject_types: ['PullRequest'] }, jobs: [job], playbook: book }
const pending = { repo_id: '32', repo: 'örnek-ekip/siparisler', subscription: null, playbook: null, jobs: [
  { ...job, job_id: 'issue-1', subject_type: 'Issue', title: 'Sipariş durumu yenilenmiyor' },
  { ...job, job_id: 'issue-2', subject_type: 'Issue', title: 'Etiketleri düzenle' }
] }
const savedOnly = { repo_id: '33', repo: 'örnek-ekip/bildirim-kilavuzu', subscription: null, playbook: book, jobs: [] }
const empty = {
  settings: { mode: 'observe', close: 'read', locale: 'tr', wake_limit: '10', feedback: 'ask' },
  now, focused_repos: null, scan, connection: 'ready', delivery_error: null,
  targets: [], choices: [], repositories: [], questions: []
}
const active = {
  ...empty, settings: { ...empty.settings, mode: 'active' },
  targets: [{ target_id: 'agent', provider: session.provider, title: session.title, state: session.state,
    needs_review: false, wake_count: 1 }],
  choices: [session, { terminal_id: 'session-b', provider: 'claude', state: 'working',
    title: 'Uzun başlıklı sipariş ve kargo entegrasyonu oturumu' }],
  repositories: [subscribed, pending, savedOnly],
  questions: [{ question_id: 'q', asked_by: 'agent', repo: pending.repo, question: 'Gönderimi onaylıyor musun?', notification: 'delivered' }]
}
const focused = { ...active, focused_repos: [{ repo_id: '31', repo: subscribed.repo, path: '' }] }
const eventRows = [
  { id: 3, type: 'uyandirma_belirsiz', at_ms: now - 45_000, repo: 'örnek-ekip/kargo-bildirimleri', detail: {} },
  { id: 2, type: 'hata', at_ms: now - 87_000, repo: pending.repo, detail: { code: 'refused' } },
  { id: 1, type: 'is_alindi', at_ms: now - 110_000, repo: pending.repo, detail: { local_seconds: 5.25, github_seconds: 7 } }
]
const scenario = (summary: object, rows: typeof eventRows = []) => ({
  requests: { summary, events: { rows, has_error: rows.some(row => row.type === 'hata') } }
})

export default defineCheck({
  'gizlenen-depolar': scenario({ ...active, questions: [], preview: { section: 'settings' },
    hidden_repos: [{ repo_id: '41', repo: 'example/hidden' }, { repo_id: '42', repo: longRepo + '-other' }] }),
  'alt-depolu-abonelikler': scenario({ ...focused, questions: [], focused_repos: [...focused.focused_repos,
    { repo_id: '32', repo: pending.repo, path: 'apps/orders' }, { repo_id: null, repo: 'example/new', path: 'apps/new' }] }),
  'iki-sekmede-acik': scenario({ ...focused, targets: [{ ...active.targets[0], state: 'ambiguous' }] }),
  'acik-soru-odakli': scenario({ ...focused, choices: [session],
    questions: [{ ...active.questions[0], repo: subscribed.repo }],
    preview: { section: 'subscriptions', repoId: subscribed.repo_id, jobId: job.job_id } }),
  'abonelikler-odakli': scenario(focused),
  'bekleyen-odaksiz': scenario({ ...active, preview: { section: 'pending' } }),
  'depo-ayrintisi': scenario({ ...focused, preview: { section: 'subscriptions', repoId: subscribed.repo_id, jobId: job.job_id } }),
  'talimat-duzenleyici': scenario({ ...active, preview: { section: 'pending', repoId: pending.repo_id,
    draft: 'Bildirimleri sırayla incele.\nİşlem sonucunu kısa bir cümleyle bildir.' } }),
  'olaylar': scenario({ ...active, preview: { section: 'events' } }, eventRows),
  'olay-ayrintisi': scenario({ ...active, preview: { section: 'events', eventId: 2 } }, eventRows),
  'ayarlar-ayrintilar': scenario({ ...active, preview: { section: 'settings', detailsOpen: true } }),
  'abonelikler-bos': scenario(empty),
  'bekleyen-bos': scenario({ ...empty, preview: { section: 'pending' } }),
  'olaylar-bos': scenario({ ...empty, preview: { section: 'events' } })
})
