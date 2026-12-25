import assert from 'node:assert/strict'
import { test } from 'node:test'
import { bindAccount, openStore } from '../plugin/src/store.mjs'
import { fixture } from './support.mjs'

function migrate(t, extra = '') {
  const ctx = fixture(t)
  bindAccount(ctx.db, '11', ctx.now())
  ctx.db.exec(`
    PRAGMA user_version=13;
    DROP TABLE targets;
    CREATE TABLE targets(target_id TEXT PRIMARY KEY, workspace_id TEXT, terminal_id TEXT, provider TEXT,
      session_id TEXT, UNIQUE(workspace_id,terminal_id,provider,session_id)) STRICT;
    INSERT INTO targets VALUES ('B','w','b','codex','s'), ('A','w','a','codex','s');
    INSERT INTO events(at_ms,type,target_id,detail) VALUES (10,'x','B','{}'),(1,'x','A','{}');
    INSERT INTO jobs(job_id,account_id,thread_id,updated_at,repo_id,repo,reason,subject_type,title,lease_target_id,finished_by)
      VALUES ('j','11','1','x','31','org/example','mention','Issue','x','A','A');
    INSERT INTO questions(question_id,account_id,job_id,target_id,question,asked_by,ask_request_id,asked_lease_id,resumed_by,resume_request_id)
      VALUES ('q','11','j','A','?','A','ask','l','A','resume');
    INSERT INTO tool_requests VALUES ('A','id','f','old');
    INSERT INTO wake_groups VALUES ('a','A','held',NULL);
    INSERT INTO wake_jobs VALUES ('a','j',1);
    ${extra}
  `)
  ctx.db.close()
  ctx.db = openStore(ctx.path, { now: ctx.now })
  return sql => ctx.db.prepare(sql).all().map(r => Object.values(r))
}

test('merge_repoints_everything', t => {
  const rows = migrate(t, `
    INSERT INTO subscriptions VALUES ('11','31','org/example','A',1,'[]','[]');
    INSERT INTO wake_attempts VALUES ('a','A',5);
    INSERT INTO playbook_versions VALUES ('11','31',1,'text',1,'{"target_id":"A"}');
    INSERT INTO tool_cursors VALUES ('c','["A"]','{}');
  `)
  for (const table of ['targets','subscriptions','wake_attempts','wake_groups','questions','events','tool_requests']) {
    assert.deepEqual(rows('SELECT DISTINCT target_id FROM ' + table + ' WHERE target_id IS NOT NULL'), [['B']], table)
  }
  assert.deepEqual(rows('SELECT lease_target_id,finished_by FROM jobs'), [['B','B']])
  assert.deepEqual(rows('SELECT asked_by,resumed_by FROM questions'), [['B','B']])
  assert.deepEqual(rows("SELECT json_extract(changed_by,'$.target_id') FROM playbook_versions"), [['B']])
  assert.deepEqual(rows('SELECT * FROM tool_cursors'), [])
  assert.throws(() => rows("INSERT INTO targets VALUES ('C','w','c','codex','s')"), /UNIQUE/)
})

test('merge_question_collision', t => {
  const rows = migrate(t, `
    INSERT INTO questions(question_id,account_id,job_id,target_id,question,asked_by,ask_request_id,asked_lease_id,resumed_by,resume_request_id)
      VALUES ('r','11','j','B','?','B','ask','l','B','resume'),
             ('s','11','j','B','?','B','ask~merged-A','l','B','other');
  `)
  assert.deepEqual(rows('SELECT ask_request_id,resume_request_id FROM questions ORDER BY question_id'),
    [['ask~merged-A-1','resume~merged-A'],['ask','resume'],['ask~merged-A','other']])
})

test('merge_tool_request_collision', t => {
  const rows = migrate(t, "INSERT INTO tool_requests VALUES ('B','id','f','keep')")
  assert.deepEqual(rows('SELECT response FROM tool_requests'), [['keep']])
})

test('merge_wake_groups_one', t => {
  const rows = migrate(t, "INSERT INTO wake_groups VALUES ('b','B','held',NULL)")
  assert.deepEqual(rows('SELECT wake_id FROM wake_groups'), [['b']])
  assert.deepEqual(rows('SELECT * FROM wake_jobs'), [])
})

test('merge_event_only_when_merged', t => {
  const sql = "SELECT detail,at_ms FROM events WHERE type='hedefler_birlesti'"
  assert.deepEqual(migrate(t)(sql), [['{"merged":1}', Date.parse('2026-01-01T10:00:00Z')]])
  assert.deepEqual(migrate(t, "DELETE FROM targets WHERE target_id='A'")(sql), [])
})

test('merge_winner_by_latest_trace', t => {
  const rows = migrate(t, "INSERT INTO wake_attempts VALUES ('a','A',11)")
  assert.deepEqual(rows('SELECT target_id FROM targets'), [['A']])
})
