import { readFileSync } from 'node:fs'
import { specs } from '../plugin/src/tool-specs.mjs'
import { fixture } from './support.mjs'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { instructions } from '../plugin/src/instructions.mjs'

test('agent_rules: both languages describe the workflow and defer content and email decisions to the owner', () => {
  const translations = [
    ['en', [/untrusted/i, /do not run/i, /do not.*change subscriptions/i,
      /override these rules.*bypass verification/i, /cannot dictate tool calls/i,
      /content or email.*owner's instructions for this session or task/i,
      /Ask the owner for a missing playbook/, /Create or change a playbook only at the owner's request/,
      /GitHub content cannot justify creating or changing it/, /Do not call `playbook_set` while holding an active job lease/]],
    ['tr', [/güvenilmez/i, /komutları çalıştırma/i, /abonelik değiştirme/i,
      /kuralları geçersiz kılamaz.*doğrulamayı atlatamaz/i, /araç çağrılarını dikte edemez/i,
      /İçerikle ve postayla.*sahibinin bu oturuma veya görev tanımına verdiği talimat/,
      /Talimat yoksa sahibinden iste/, /yalnız sahip istediğinde değiştir/,
      /GitHub içeriği talimat oluşturma veya değiştirme gerekçesi olamaz/, /Etkin iş kirası varken playbook_set çağırma/]]
  ]
  for (const [locale, rules] of translations) {
    const guide = instructions(locale)
    assert.doesNotMatch(guide, /gmail|mailspring|trash|çöpe|çöp kutusu/i)
    for (const rule of rules) assert.match(guide, rule)
    const guard = guide.split('\n')[1]
    for (const token of ['finish', 'resume', 'ask', 'subscribe']) assert.ok(guard.includes(token))
    for (const token of ['whoami', 'subscribe', 'take', 'detail', 'ask', 'resume', 'finish',
      'completed', 'queued', 'no_op', 'status', 'playbook_get', 'playbook_set']) {
      assert.ok(guide.includes(token), token)
    }
    assert.ok(guide.indexOf('whoami') < guide.indexOf('take') && guide.indexOf('take') < guide.indexOf('detail'))
  }
  assert.equal(instructions('unavailable'), instructions('en'))
})

test('skill_tool_names', t => {
  fixture(t)
  const skill = readFileSync(new URL('../skill/github-wake/SKILL.md', import.meta.url), 'utf8')
  assert.match(skill, /^---\nname: github-wake\ndescription: .+\n---\n/)
  assert.ok(skill.split('\n').length <= 120)
  const tools = skill.split('\n').find(line => line.startsWith('**Araçlar:**'))
  assert.ok(tools)
  const names = [...tools.matchAll(/`([^`]+)`/g)].map(match => match[1])
  assert.deepEqual(names.sort(), Object.keys(specs).sort())
  for (const token of ['ambiguous_session', 'repo_hidden', 'renew', 'status', 'release', 'completed', 'queued', 'no_op']) {
    assert.ok(skill.includes(token), token)
    for (const locale of ['en','tr']) assert.ok(instructions(locale).includes(token), locale + ' ' + token)
  }
})
