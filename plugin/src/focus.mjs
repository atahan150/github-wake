import { isGithubRepo } from './github.mjs'
import { stat, readdir } from "node:fs/promises"
import { isAbsolute, join } from "node:path"

const identifier = value => typeof value === 'string' && value.length > 0

function complete(result, field) {
  if (result?.truncated !== false || !Array.isArray(result[field])) throw new Error('incomplete_list')
  return result[field]
}

async function localWorkspace(host, context) {
  const spaces = complete(await host.call('workspace.list', {}), 'workspaces')
  if (context.workspaceId != null) {
    const matches = spaces.filter(space => space.id === context.workspaceId)
    return identifier(context.workspaceId) && matches.length === 1 && matches[0].hostId === 'local' ? matches[0] : null
  }
  const terminals = context.terminals?.map(row => row.id) ?? []
  if (!terminals.length || !terminals.every(identifier) || new Set(terminals).size !== terminals.length) return null
  const local = spaces.filter(space => space.hostId === 'local')
  if (!local.every(space => identifier(space.id)) || new Set(local.map(space => space.id)).size !== local.length) return null
  const matches = []
  for (const space of local) {
    const rows = complete(await host.call('terminal.list', { workspaceId: space.id }), 'terminals')
    if (!rows.every(row => identifier(row.id))) return null
    const present = rows.filter(row => terminals.includes(row.id))
    if (present.length) matches.push({ space, present })
  }
  if (matches.length !== 1) return null
  const [{ space, present }] = matches
  return present.length === terminals.length && new Set(present.map(row => row.id)).size === terminals.length ? space : null
}

const caches = new WeakMap()

export async function findRepos(root, platform) {
  if (!identifier(root) || !isAbsolute(root) || !(await stat(root).catch(() => null))?.isDirectory()) return []
  const pending = [{ path: '', depth: 0 }]
  const repos = []
  for (const { path, depth } of pending) {
    const dir = join(root, path)
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
    if (entries.some(e => e.name === '.git' && (e.isDirectory() || e.isFile()))) {
      const repo = platform.gitRepo(dir)
      if (isGithubRepo(repo)) repos.push({ repo, path })
    }
    if (depth === 3) continue
    for (const entry of entries) {
      if (pending.length >= 2000) break
      if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'node_modules') continue
      pending.push({ path: join(path, entry.name), depth: depth + 1 })
    }
  }
  return repos.sort((a, b) => a.path.localeCompare(b.path))
}

export async function focusedRepos(ctx, context) {
  if (!context) return null
  try {
    const space = await localWorkspace(ctx.host, context)
    if (!space || !identifier(space.path)) return null
    if (!caches.has(ctx)) caches.set(ctx, new Map())
    const cache = caches.get(ctx)
    const now = ctx.now()
    for (const [path, item] of cache) if (now >= item.until) cache.delete(path)
    if (!cache.has(space.path)) {
      cache.set(space.path, { until: now + 60000, result: findRepos(space.path, ctx.platform) })
    }
    const repos = await cache.get(space.path).result
    return repos.length ? repos : null
  } catch {
    return null
  }
}
