/**
 * Tests for session-groups.ts: task rows gather every CLI's sessions, task-less
 * sessions group under their folder name, and both levels order live first,
 * then newest.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  folderName,
  groupSessionsByTask,
  mergeProviderSessions,
  orphanTitle,
  type GroupableSession,
} from './session-groups';

function row(over: Partial<GroupableSession> & { session_id: string }): GroupableSession {
  return { live: false, last_activity: 0, idle_seconds: 600, task_key: null, ...over };
}

describe('session-groups', () => {
  // Feature: F-SESS-01
  it('groups task-less sessions under one row per working-folder name, across CLIs', () => {
    const rows = mergeProviderSessions([
      {
        provider: 'claude',
        rows: [
          row({ session_id: 'f1', cwd: '/Users/me/Projects/FinCore', label: 'fix the feed', last_activity: 100 }),
          row({ session_id: 'd1', cwd: '/Users/me/DevServer/', label: 'deploy', last_activity: 400 }),
          row({ session_id: 'f2', cwd: 'C:\\work\\FinCore', label: 'add tests', last_activity: 300, live: true }),
          row({ session_id: 'x1', cwd: '', label: '' }),
        ],
      },
      {
        provider: 'codex',
        rows: [
          row({ session_id: 'f3', cwd: '/tmp/fincore', label: 'fincore', last_activity: 50 }),
          row({ session_id: 'i1', cwd: '', label: 'it', last_activity: 10 }),
          row({ session_id: 'i2', cwd: null, label: 'it', last_activity: 20 }),
        ],
      },
    ]);
    const groups = groupSessionsByTask(rows);
    assert.deepEqual(
      groups.map((g) => g.key),
      ['title:fincore', 'title:devserver', 'title:it', 'session:claude:x1'],
    );
    const [fincore, devserver, it2] = groups;
    assert.deepEqual(fincore.sessions.map((s) => s.session_id), ['f2', 'f1', 'f3']);
    assert.equal(fincore.current.session_id, 'f2');
    assert.equal(fincore.taskKey, null);
    assert.equal(devserver.sessions.length, 1);
    assert.deepEqual(it2.sessions.map((s) => s.session_id), ['i2', 'i1']);
  });

  // Feature: F-SESS-02
  it('gives each task one row holding every CLI session, live first then newest', () => {
    const rows = mergeProviderSessions([
      {
        provider: 'claude',
        rows: [
          row({ session_id: 'c1', task_key: 'T-1', last_activity: 100 }),
          row({ session_id: 'c2', cwd: '/a/solo', last_activity: 300 }),
        ],
      },
      {
        provider: 'codex',
        rows: [
          row({ session_id: 'g1', task_key: 'T-1', live: true, last_activity: 200, idle_seconds: 3 }),
          row({ session_id: 'p1', task_key: 'T-2', last_activity: 50 }),
        ],
      },
    ]);
    const groups = groupSessionsByTask(rows);
    assert.deepEqual(groups.map((g) => g.key), ['task:T-1', 'title:solo', 'task:T-2']);
    const [t1] = groups;
    assert.deepEqual(
      t1.sessions.map((s) => `${s.provider}:${s.session_id}`),
      ['codex:g1', 'claude:c1'],
    );
    assert.equal(t1.current.session_id, 'g1');
    assert.equal(t1.taskKey, 'T-1');
    assert.equal(t1.live, true);
    assert.equal(t1.lastActivity, 200);
    assert.equal(t1.idleSeconds, 3);
  });

  // Feature: F-SESS-03
  it('titles a task-less session by its folder name, else its label', () => {
    assert.equal(folderName('/a/b/FinCore/'), 'FinCore');
    assert.equal(folderName('D:\\repos\\it'), 'it');
    assert.equal(folderName(null), '');
    assert.equal(orphanTitle({ cwd: '/a/b/FinCore/', label: 'x' }), 'FinCore');
    assert.equal(orphanTitle({ cwd: '', label: ' DevServer ' }), 'DevServer');
    assert.equal(orphanTitle({ cwd: null, label: null }), '');
  });
});
