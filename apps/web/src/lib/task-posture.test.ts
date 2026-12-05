import { test } from 'node:test';
import assert from 'node:assert/strict';
import { taskPosture, type PostureInput } from './task-posture';

const base: PostureInput = { task_type: 'coding', git_flow: 'branch', repo_id: 5, repo_provider: 'gitea' };
const labels = (i: PostureInput) => taskPosture(i).map((s) => s.label);

// Feature: F-TASK-10
test('the posture is always a workspace segment followed by a git segment', () => {
  const inputs: PostureInput[] = [
    base,
    { ...base, repo_provider: 'local' },
    { task_type: 'research', repo_id: null },
    { ...base, task_type: 'skill' },
  ];
  for (const input of inputs) {
    assert.deepEqual(taskPosture(input).map((s) => s.key), ['workspace', 'git']);
  }
});

// Feature: F-TASK-10
test('a remote repo works in a worktree, a local repo in its own folder', () => {
  assert.equal(taskPosture(base)[0].label, 'Worktree');
  assert.equal(taskPosture({ ...base, repo_provider: 'github' })[0].label, 'Worktree');
  const [ws] = taskPosture({ ...base, repo_provider: 'local' });
  assert.equal(ws.label, 'Local folder');
  assert.match(ws.tooltip, /Local Root Folder/);
});

// Feature: F-TASK-11
test('a remote heavy task shows its git flow', () => {
  assert.deepEqual(labels(base), ['Worktree', 'Branch + PR']);
  assert.deepEqual(labels({ ...base, git_flow: 'untracked' }), ['Worktree', 'Untracked']);
  assert.deepEqual(labels({ ...base, git_flow: 'commit' }), ['Worktree', 'Direct commit']);
  assert.deepEqual(labels({ ...base, git_flow: 'patch' }), ['Worktree', 'Patch']);
  assert.deepEqual(labels({ ...base, task_type: 'script', git_flow: null }), ['Worktree', 'Untracked']);
  assert.match(taskPosture(base)[1].tooltip, /pull request is opened/);
});

// Feature: F-TASK-12
test('a local repo reads "never pushes" and runs commit/branch as a patch', () => {
  for (const git_flow of ['untracked', 'patch', 'commit', 'branch'] as const) {
    const git = taskPosture({ ...base, repo_provider: 'local', git_flow })[1];
    assert.match(git.label, /never pushes/, git_flow);
    assert.match(git.tooltip, /never pushes/, git_flow);
  }
  assert.equal(taskPosture({ ...base, repo_provider: 'local', git_flow: 'branch' })[1].label, 'Patch, never pushes');
  assert.equal(taskPosture({ ...base, repo_provider: 'local', git_flow: 'untracked' })[1].label, 'Untracked, never pushes');
});

// Feature: F-TASK-12
test('light tasks never touch git, with or without a repository', () => {
  assert.deepEqual(labels({ task_type: 'research', git_flow: 'branch', repo_id: null }), ['No repository', 'No git']);
  assert.deepEqual(labels({ ...base, task_type: 'skill' }), ['Worktree', 'No git']);
  assert.deepEqual(labels({ ...base, task_type: 'skill', repo_provider: 'local' }), ['Local folder', 'No git, never pushes']);
});

// Feature: F-TASK-12
test('every segment has a one-sentence tooltip', () => {
  const inputs: PostureInput[] = [
    base,
    { ...base, git_flow: 'commit' },
    { ...base, repo_provider: 'local', git_flow: 'patch' },
    { task_type: 'research', repo_id: null },
    { ...base, task_type: 'skill', repo_provider: 'local' },
  ];
  for (const input of inputs) {
    for (const s of taskPosture(input)) {
      assert.match(s.tooltip, /\.$/, s.label);
      assert.doesNotMatch(s.tooltip, /\.\s+[A-Z]/, s.label);
    }
  }
});
