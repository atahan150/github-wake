import { readFileSync, readdirSync } from 'node:fs'

const rules = [
  ['home', /(?:\/(?:home|Users)\/|[a-z]:[\\/]+Users[\\/]+)[\w.-]+/i],
  ['email', /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/],
  ['key', /(?:gh[pousr]_|github_pat_|sk-)[\w-]{16,}|Bearer\s+[\w.-]{12,}|-----BEGIN (?:\w+ )?PRIVATE KEY-----/i]
]

export function scan(files, account = process.env.USER || process.env.USERNAME) {
  const checks = [...rules]
  if (account) checks.push(['account', new RegExp('\\b' + RegExp.escape(account) + '\\b', 'i')])
  const findings = []
  for (const { path, text } of files) {
    for (const [index, line] of text.split('\n').entries()) {
      for (const [rule, pattern] of checks) {
        if (pattern.test(line)) findings.push({ path, line: index + 1, rule })
      }
    }
  }
  return findings
}

export function assertPrivate(files) {
  const findings = scan(files)
  if (findings.length) throw Object.assign(new Error('privacy_findings'), { findings })
}

const protectedName = /^(?:\.env(?:\..*)?|\.secrets|id_rsa|id_ed25519|.*\.(?:p12|pem))$/i

export function sources(entries = readdirSync, read = readFileSync) {
  const files = []
  function visit(dir) {
    for (const entry of entries(dir || '.', { withFileTypes: true })) {
      const { name } = entry
      const path = dir ? dir + '/' + name : name
      if (protectedName.test(name)) throw new Error('protected: ' + path)
      if (!dir && !['plugin', 'scripts', 'skill', 'test', 'package.json', 'orca-catalog.json', 'README.md', 'README.tr.md'].includes(name)) continue
      if (['.orca', 'dist', 'node_modules'].includes(name)) continue
      if (entry.isDirectory()) visit(path)
      else if (entry.isFile() && /\.(?:[cm]?js|tsx?|json|md)$/i.test(name)) {
        files.push({ path, text: read(path, 'utf8') })
      }
    }
  }
  visit('')
  return files
}

if (import.meta.main) {
  const files = sources()
  const findings = scan(files)
  for (const { path, line, rule } of findings) console.error(path, line, rule)
  console.log('files', files.length, 'findings', findings.length)
  if (findings.length) process.exitCode = 1
}
