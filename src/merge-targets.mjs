function moveRequests(db, from, to, actor, request) {
  const rows = db.prepare(`SELECT question_id, account_id, ${request} AS id FROM questions WHERE ${actor}=?`).all(from)
  const taken = db.prepare(`SELECT 1 FROM questions WHERE account_id=? AND ${actor}=? AND ${request}=?`)
  const move = db.prepare(`UPDATE questions SET ${actor}=?, ${request}=? WHERE question_id=?`)
  for (const row of rows) {
    let id = row.id
    const base = id + '~merged-' + from.slice(0, 8)
    for (let n = 0; taken.get(row.account_id, to, id); n++) id = n ? base + '-' + n : base
    move.run(to, id, row.question_id)
  }
}

function redirect(db, from, to) {
  for (const [table, column] of [
    ['subscriptions','target_id'], ['jobs','lease_target_id'], ['jobs','finished_by'],
    ['questions','target_id'], ['events','target_id'], ['wake_attempts','target_id']
  ]) db.prepare(`UPDATE ${table} SET ${column}=? WHERE ${column}=?`).run(to, from)
  moveRequests(db, from, to, 'asked_by', 'ask_request_id')
  moveRequests(db, from, to, 'resumed_by', 'resume_request_id')
  db.prepare('UPDATE OR IGNORE tool_requests SET target_id=? WHERE target_id=?').run(to, from)
  db.prepare('DELETE FROM tool_requests WHERE target_id=?').run(from)
  db.prepare(`UPDATE playbook_versions SET changed_by=json_set(changed_by,'$.target_id',?)
    WHERE json_extract(changed_by,'$.target_id')=?`).run(to, from)
  db.prepare('DELETE FROM tool_cursors WHERE EXISTS (SELECT 1 FROM json_tree(scope) WHERE atom=?)').run(from)
  db.prepare('DELETE FROM targets WHERE target_id=?').run(from)
}

export function mergeTargets(db, now) {
  const groups = new Map()
  const rows = db.prepare(`
    WITH traces AS (
      SELECT target_id, at_ms AS at FROM events UNION ALL SELECT target_id, sent_at FROM wake_attempts
    )
    SELECT t.*, max(at) AS last FROM targets t LEFT JOIN traces USING(target_id)
    GROUP BY t.rowid ORDER BY last DESC, t.rowid DESC
  `).all()
  for (const row of rows) {
    const key = JSON.stringify([row.workspace_id, row.provider, row.session_id])
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(row.target_id)
  }
  for (const ids of groups.values()) {
    if (ids.length < 2) continue
    const [to, ...others] = ids
    const [keep, ...drop] = db.prepare(`
      SELECT wake_id FROM wake_groups WHERE target_id IN (SELECT value FROM json_each(?))
      ORDER BY target_id=? DESC, rowid DESC
    `).all(JSON.stringify(ids), to)
    for (const row of drop) db.prepare('DELETE FROM wake_groups WHERE wake_id=?').run(row.wake_id)
    if (keep) db.prepare('UPDATE wake_groups SET target_id=? WHERE wake_id=?').run(to, keep.wake_id)
    for (const from of others) redirect(db, from, to)
  }
  db.exec(`
    CREATE TABLE merged_targets (
      target_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, terminal_id TEXT NOT NULL,
      provider TEXT NOT NULL, session_id TEXT NOT NULL, UNIQUE(workspace_id, provider, session_id)
    ) STRICT;
    INSERT INTO merged_targets SELECT * FROM targets;
    DROP TABLE targets;
    ALTER TABLE merged_targets RENAME TO targets;
  `)
  const merged = rows.length - groups.size
  if (merged) db.prepare("INSERT INTO events(at_ms,type,detail) VALUES (?,'hedefler_birlesti',?)")
    .run(now(), JSON.stringify({ merged }))
  return merged
}
