import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const src = join(dirname(fileURLToPath(import.meta.url)), '..', 'plugin', 'src')

function imports(file) {
  const text = readFileSync(join(src, file), 'utf8')
  return [...text.matchAll(/(?:^|\n)\s*(?:import|export)[^'"]*?from\s+['"]([^'"]+)['"]/g)].map(m => m[1])
}

test('panel import graph stays free of Node-only modules (plugin frames cannot load them)', () => {
  const seen = new Set()
  const queue = ['panel.tsx']
  while (queue.length) {
    const file = queue.shift()
    if (seen.has(file)) continue
    seen.add(file)
    for (const spec of imports(file)) {
      assert.ok(!spec.startsWith('node:'), `${file} imports ${spec}`)
      if (spec.startsWith('./')) queue.push(spec.slice(2))
    }
  }
  assert.ok(seen.has('i18n.mjs'))
})
