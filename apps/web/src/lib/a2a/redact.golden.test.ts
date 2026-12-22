// Feature: F-EVAL-01
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { redactSecrets } from './redact';

interface GoldenCase { id: string; input: string[]; expect: string; found: string[] }

// The Python suite (tests/unit/test_golden.py) runs the same file.
const { cases } = JSON.parse(
  readFileSync(
    new URL('../../../../worker/tests/fixtures/golden/secret_redaction.json', import.meta.url), 'utf8'),
) as { cases: GoldenCase[] };

for (const c of cases) {
  it(`redacts like the worker: ${c.id}`, () => {
    const { text, found } = redactSecrets(c.input.join(''));
    assert.equal(text, c.expect);
    assert.deepEqual([...found].sort(), c.found);
  });
}
