/**
 * The task form's request body: the API routes read it field by field, so its
 * keys, order and value coercions must not drift when the form layout changes.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildTaskRequestBody, type TaskFormState } from './task-form-body';

function state(over: Partial<TaskFormState> = {}): TaskFormState {
  return {
    repo_id: '7',
    task_key: 'FIX-login',
    title: 'Fix login',
    task_type: 'coding',
    description: 'Users cannot log in',
    acceptance: 'Login works',
    git_flow: 'branch',
    claude_mode: 'max',
    agent_vendor: 'anthropic',
    claude_model: ' claude-opus-latest ',
    backup_vendor: 'openai',
    backup_model: 'gpt-latest',
    max_turns: 50,
    skip_verify: true,
    ...over,
  };
}

describe('buildTaskRequestBody', () => {
  // Feature: F-TASK-18
  it('serialises to exactly the body the form has always sent', () => {
    const body = buildTaskRequestBody(state(), { kind: 'task', task_id: 12, trigger: 'on_success' });
    assert.equal(
      JSON.stringify(body),
      '{"post_completion_action":{"kind":"task","task_id":12,"trigger":"on_success"},' +
        '"repo_id":7,"task_key":"FIX-login","title":"Fix login","task_type":"coding",' +
        '"description":"Users cannot log in","acceptance":"Login works","git_flow":"branch",' +
        '"claude_mode":"max","agent_vendor":"anthropic","claude_model":"claude-opus-latest",' +
        '"backup_vendor":"openai","backup_model":"gpt-latest","max_turns":50,"skip_verify":true,' +
        '"priority":3,"labels":[],"mode":"autonomous"}',
    );
  });

  // Feature: F-TASK-18
  it('nulls an empty repo, blank models, a same-vendor backup and a cleared action', () => {
    const body = buildTaskRequestBody(
      state({ repo_id: '', claude_model: '  ', backup_vendor: 'anthropic', backup_model: '', max_turns: null }),
      null,
    );
    assert.equal(body.post_completion_action, null);
    assert.equal(body.repo_id, null);
    assert.equal(body.claude_model, null);
    assert.equal(body.backup_vendor, null);
    assert.equal(body.backup_model, null);
    assert.equal(body.max_turns, null);
  });
});
