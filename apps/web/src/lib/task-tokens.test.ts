import assert from 'node:assert/strict';
import test from 'node:test';
import { formatTokenCount, sumTaskTokens } from './task-tokens';

test('tokens are summed per run and over the task', () => {
  const tokens = sumTaskTokens([
    { run_id: 1, payload: { attempt_total: 1000 } },
    { run_id: 1, payload: { attempt_total: 500 } },
    { run_id: 2, payload: { attempt_total: 40 } },
    { run_id: null, payload: { attempt_total: 7 } },
  ]);
  assert.deepEqual(tokens, { byRun: { 1: 1500, 2: 40 }, total: 1547 });
});

test('a malformed or empty payload counts as nothing', () => {
  const tokens = sumTaskTokens([
    { run_id: 1, payload: {} },
    { run_id: 2, payload: { attempt_total: 'many' } },
    { run_id: 3, payload: { attempt_total: 0 } },
  ]);
  assert.deepEqual(tokens, { byRun: {}, total: 0 });
});

test('counts are shortened without ever reading "1000.0k"', () => {
  assert.equal(formatTokenCount(undefined), '-');
  assert.equal(formatTokenCount(950), '950');
  assert.equal(formatTokenCount(12_345), '12.3k');
  assert.equal(formatTokenCount(999_999), '1.0M');
  assert.equal(formatTokenCount(4_100_000), '4.1M');
});
