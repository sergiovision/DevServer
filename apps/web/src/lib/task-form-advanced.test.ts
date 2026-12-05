/**
 * The task form's Advanced section: what counts as non-default, how the
 * collapsed header summarises it, and when the section opens by itself.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  advancedDiffKey,
  advancedDiffs,
  advancedSummary,
  shouldAutoOpen,
  type AdvancedInput,
} from './task-form-advanced';
import { EMPTY_POST_COMPLETION_DRAFT } from './post-completion-action';

function fresh(over: Partial<AdvancedInput> = {}): AdvancedInput {
  return {
    agentVendor: 'anthropic',
    claudeModel: 'claude-opus-latest',
    defaultModel: 'claude-opus-latest',
    claudeMode: 'max',
    backupVendor: 'anthropic',
    backupModel: 'claude-opus-latest',
    defaultBackupModel: 'claude-opus-latest',
    postCompletion: EMPTY_POST_COMPLETION_DRAFT,
    ...over,
  };
}

describe('advancedDiffs / advancedSummary', () => {
  // Feature: F-TASK-13
  it('a fresh create form has nothing non-default and reads "defaults"', () => {
    assert.deepEqual(advancedDiffs(fresh()), []);
    assert.equal(advancedSummary(advancedDiffs(fresh())), 'defaults');
  });

  // Feature: F-TASK-14
  it('detects and summarises every advanced field in display order', () => {
    const diffs = advancedDiffs(
      fresh({
        agentVendor: 'openai',
        claudeModel: 'gpt-latest',
        claudeMode: 'api',
        backupModel: 'claude-haiku-latest',
        postCompletion: { kind: 'skill', taskId: '', skillName: 'review', trigger: 'always' },
      }),
    );
    assert.deepEqual(diffs.map((d) => d.field), ['agent', 'billing', 'backup', 'post_completion']);
    assert.equal(
      advancedSummary(diffs),
      'Agent: openai/gpt-latest · API billing · Backup: anthropic/claude-haiku-latest · ' +
        'Then: Always → run skill review',
    );
  });

  // Feature: F-TASK-14
  it('names blank models and an incomplete follow-up', () => {
    const labels = advancedDiffs(
      fresh({
        claudeModel: '',
        backupModel: ' ',
        postCompletion: { kind: 'task', taskId: '', skillName: '', trigger: 'on_success' },
      }),
    ).map((d) => d.label);
    assert.deepEqual(labels, [
      'Agent: anthropic/repo default',
      'Backup: anthropic/primary model',
      'Then: task (incomplete)',
    ]);
  });

  // Feature: F-TASK-15
  it('ignores model differences until the registry has supplied the defaults', () => {
    const loading = fresh({ claudeModel: '', backupModel: '', defaultModel: null, defaultBackupModel: null });
    assert.deepEqual(advancedDiffs(loading), []);
    assert.deepEqual(advancedDiffs({ ...loading, backupVendor: 'google' }).map((d) => d.field), ['backup']);
  });

  // Feature: F-TASK-15
  it('clips long values so the summary stays one line', () => {
    const [d] = advancedDiffs(
      fresh({
        postCompletion: {
          kind: 'skill',
          taskId: '',
          skillName: 'a-very-long-skill-name-that-keeps-going',
          trigger: 'on_success',
        },
      }),
    );
    assert.equal(d.label.length, 40);
    assert.ok(d.label.endsWith('…'));
  });
});

describe('shouldAutoOpen', () => {
  // Feature: F-TASK-16
  it('opens when a template, prefill or edited task makes a new set of fields non-default', () => {
    const key = advancedDiffKey(advancedDiffs(fresh({ backupModel: 'claude-haiku-latest' })));
    assert.equal(key, 'backup');
    assert.equal(shouldAutoOpen('', key), true);
    assert.equal(shouldAutoOpen('backup', 'backup,post_completion'), true);
  });

  // Feature: F-TASK-16
  it('stays as the operator left it when nothing new differs', () => {
    assert.equal(shouldAutoOpen('', ''), false);
    assert.equal(shouldAutoOpen('backup', 'backup'), false);
    assert.equal(shouldAutoOpen('backup,billing', ''), false);
  });
});
