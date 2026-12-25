const identities = ['workspace_id', 'provider', 'session_id']
const states = new Set(['done', 'working', 'blocked', 'waiting'])

function failure(code) {
  return Object.assign(new Error(code), { code })
}

function identifier(value) {
  return typeof value === 'string' && value.length > 0
}

export function sameSession(a, b) {
  return identities.every(key => a[key] === b[key])
}

export async function snapshot(host) {
  const terminalsSeen = new Set()
  const ambiguous = new Set()
  const candidates = []
  try {
    const spaces = await host.call('workspace.list', {})
    if (spaces?.truncated !== false || !Array.isArray(spaces.workspaces)) return []
    for (const workspace of spaces.workspaces) {
      if (workspace.hostId !== 'local') continue
      if (!identifier(workspace.id)) return []
      const params = { workspaceId: workspace.id }
      const terms = await host.call('terminal.list', params)
      if (terms?.truncated !== false || !Array.isArray(terms.terminals)) return []
      for (const terminal of terms.terminals) {
        if (!identifier(terminal.id)) return []
        if (terminalsSeen.has(terminal.id)) ambiguous.add(terminal.id)
        terminalsSeen.add(terminal.id)
      }

      const agents = await host.call('agents.list', params)
      if (!Array.isArray(agents?.agents) || agents.truncated) return []
      const byTerminal = new Map()
      for (const agent of agents.agents) {
        if (!identifier(agent.terminalId)) continue
        if (byTerminal.has(agent.terminalId)) ambiguous.add(agent.terminalId)
        byTerminal.set(agent.terminalId, agent)
      }
      for (const { id, title } of terms.terminals) {
        const agent = byTerminal.get(id)
        if (!identifier(agent?.agent) || !identifier(agent.sessionId) || !states.has(agent.state)) continue
        candidates.push({
          workspace_id: workspace.id, terminal_id: id, provider: agent.agent,
          session_id: agent.sessionId, state: agent.state, title: typeof title === 'string' && title.trim() ? title : null,
          state_started_at: Number.isFinite(agent.stateStartedAt) ? agent.stateStartedAt : null
        })
      }
    }
  } catch {
    return []
  }
  return candidates.filter(candidate => !ambiguous.has(candidate.terminal_id))
}

export async function identify(ctx, { terminal_handle: handle }) {
  if (!identifier(handle)) throw failure('invalid_identity')
  const { db, host } = ctx
  const targets = await snapshot(host)
  const target = targets.find(row => row.terminal_id === handle)
  if (!target) throw failure('offline')
  if (targets.some(row => row !== target && sameSession(row, target))) throw failure('ambiguous_session')
  const { workspace_id, terminal_id, provider, session_id } = target
  const find = db.prepare(`
    SELECT target_id, terminal_id FROM targets WHERE workspace_id=? AND provider=? AND session_id=?
  `)
  let row = find.get(workspace_id, provider, session_id)
  if (!row) {
    row = db.prepare(`
      INSERT INTO targets(target_id, workspace_id, terminal_id, provider, session_id) VALUES (?, ?, ?, ?, ?)
      RETURNING target_id
    `).get(ctx.id(), workspace_id, terminal_id, provider, session_id)
  } else remember(db, row, target)
  return { ...row, ...target }
}

function remember(db, row, live) {
  if (row.terminal_id !== live.terminal_id) {
    db.prepare('UPDATE targets SET terminal_id=? WHERE target_id=?').run(live.terminal_id, row.target_id)
  }
}

export async function current({ db, host }, targetId) {
  if (!identifier(targetId)) throw failure('offline')
  const bound = db.prepare('SELECT * FROM targets WHERE target_id=?').get(targetId)
  if (!bound) throw failure('offline')
  const targets = await snapshot(host)
  const [live, other] = targets.filter(target => sameSession(bound, target))
  if (!live) throw failure('offline')
  if (other) throw failure('ambiguous_session')
  remember(db, bound, live)
  return { target_id: targetId, ...live }
}
