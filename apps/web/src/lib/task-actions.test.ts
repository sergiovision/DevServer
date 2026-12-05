import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DESTRUCTIVE_TASK_ACTIONS,
  MAX_SECONDARY_ACTIONS,
  arrangeTaskActions,
  availableTaskActions,
  type TaskActionInput,
} from './task-actions';

// Every TaskStatus, plus `done`, which older rows may still carry.
const STATUSES = ['pending', 'queued', 'running', 'verifying', 'test', 'done', 'failed', 'blocked', 'cancelled', 'retired'];
const WITH_REPO = { repo_id: 3, repo_clone_url: 'https://git.example/o/r.git' };
const NO_REPO = { repo_id: null, repo_clone_url: null };
const task = (status: string, extra: Partial<TaskActionInput> = WITH_REPO): TaskActionInput => ({ status, ...extra });
const layout = (t: TaskActionInput) => arrangeTaskActions(t.status, availableTaskActions(t));

// Feature: F-TASK-06
test('primary action follows the status', () => {
  assert.equal(layout(task('pending')).primary, 'enqueue');
  assert.equal(layout(task('queued')).primary, 'cancel');
  assert.equal(layout(task('running')).primary, 'cancel');
  assert.equal(layout(task('failed')).primary, 'continue');
  assert.equal(layout(task('blocked')).primary, 'continue');
  assert.equal(layout(task('cancelled')).primary, 'continue');
  assert.equal(layout(task('test')).primary, 'reopen');
});

// Feature: F-TASK-06
test('a status with nothing to act on falls back to Back to Tasks', () => {
  for (const status of ['verifying', 'done', 'retired']) {
    assert.equal(layout(task(status)).primary, 'back', status);
    assert.equal(layout(task(status, NO_REPO)).primary, 'back', status);
  }
});

// Feature: F-TASK-07
test('every status has exactly one primary and at most three secondary actions', () => {
  for (const status of STATUSES) {
    for (const extra of [WITH_REPO, NO_REPO]) {
      const { primary, secondary } = layout(task(status, extra));
      assert.equal(typeof primary, 'string', status);
      assert.ok(!secondary.includes(primary), status);
      assert.ok(secondary.length <= MAX_SECONDARY_ACTIONS, status);
    }
  }
});

// Feature: F-TASK-08
test('Delete is always offered and only ever in the overflow menu', () => {
  for (const status of STATUSES) {
    for (const extra of [WITH_REPO, NO_REPO]) {
      const { primary, secondary, menu } = layout(task(status, extra));
      assert.ok(menu.includes('delete'), status);
      assert.notEqual(primary, 'delete', status);
      assert.ok(!secondary.includes('delete'), status);
    }
  }
});

// Feature: F-TASK-08
test('destructive actions are never on the bar and sit last in the menu', () => {
  for (const status of STATUSES) {
    const { primary, secondary, menu } = layout(task(status));
    assert.ok(!DESTRUCTIVE_TASK_ACTIONS.has(primary), status);
    assert.ok(secondary.every((id) => !DESTRUCTIVE_TASK_ACTIONS.has(id)), status);
    const destructive = menu.filter((id) => DESTRUCTIVE_TASK_ACTIONS.has(id));
    assert.deepEqual(menu.slice(menu.length - destructive.length), destructive, `${status}: destructive last`);
  }
});

// Feature: F-TASK-09
test('every available action is placed exactly once', () => {
  for (const status of STATUSES) {
    for (const extra of [WITH_REPO, NO_REPO]) {
      const t = task(status, extra);
      const available = availableTaskActions(t);
      const { primary, secondary, menu } = arrangeTaskActions(status, available);
      const placed = [primary, ...secondary, ...menu];
      assert.deepEqual([...placed].sort(), [...available].sort(), status);
      assert.equal(new Set(placed).size, placed.length, status);
    }
  }
});

// Feature: F-TASK-09
test('visibility conditions match the former action bar', () => {
  assert.deepEqual(availableTaskActions(task('running')).sort(),
    ['back', 'cancel', 'compact', 'continue', 'delete', 'forceReopen', 'refreshGit', 'repoLink']);
  assert.deepEqual(availableTaskActions(task('verifying', NO_REPO)).sort(), ['back', 'delete', 'forceReopen']);
  assert.deepEqual(availableTaskActions(task('test', NO_REPO)).sort(),
    ['back', 'continue', 'delete', 'reopen', 'retire']);
  assert.deepEqual(availableTaskActions(task('retired', NO_REPO)).sort(), ['back', 'delete']);
  assert.deepEqual(availableTaskActions(task('pending', { repo_id: 3, repo_clone_url: '' })).sort(),
    ['back', 'delete', 'enqueue', 'refreshGit']);
});
