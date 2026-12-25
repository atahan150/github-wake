import { fixture } from './support.mjs'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { scan, sources } from '../scripts/privacy.mjs'

test('offline_gate: reports locations only, and leaves clean sources alone', () => {
  const path = 'plugin/src/example.mjs'
  const syntheticHome = ['', 'home', 'sample', 'file'].join('/')
  assert.deepEqual(scan([{ path, text: 'plain\n' + syntheticHome }]), [
    { path, line: 2, rule: 'home' }
  ])
  assert.deepEqual(scan([{ path, text: 'http://127.0.0.1/health' }]), [])
})

test('offline_gate: catches platform paths, local accounts, mail and keys', () => {
  const text = [
    ['', 'Users', 'sample'].join('/'),
    ['C:', 'Users', 'sample'].join('\\'),
    'sample-login',
    ['sample', 'invalid.test'].join('@'),
    ['ghp', 'x'.repeat(36)].join('_'),
    ['Bearer', 'x'.repeat(25)].join(' ')
  ].join('\n')
  const findings = scan([{ path: 'a', text }], 'sample-login')
  assert.deepEqual(findings.map(f => f.rule), ['home', 'home', 'account', 'email', 'key', 'key'])
})

test('offline_gate: refuses protected files before reading them', () => {
  for (const name of ['.env.local', '.env', '.secrets', 'id_rsa', 'id_ed25519', 'a.pem', 'a.p12']) {
    const entries = () => [{ name, isDirectory: () => false, isFile: () => true }]
    assert.throws(() => sources(entries, () => assert.fail('unexpected read')), /protected/)
  }
})

test('skill_privacy', t => {
  fixture(t)
  const entries = dir => {
    const name = { '.': 'skill', skill: 'github-wake', 'skill/github-wake': 'SKILL.md' }[dir]
    return [{ name, isDirectory: () => name !== 'SKILL.md', isFile: () => name === 'SKILL.md' }]
  }
  const files = sources(entries, () => ['sample', 'invalid.test'].join('@'))
  assert.deepEqual(scan(files), [{ path: 'skill/github-wake/SKILL.md', line: 1, rule: 'email' }])
})
