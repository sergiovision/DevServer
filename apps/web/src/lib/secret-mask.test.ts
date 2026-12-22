// Feature: F-SEC-03
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { maskRepoSecrets, SECRET_MASK } from './secret-mask';

it('masks set repo tokens and leaves the rest alone', () => {
  const row = { id: 1, name: 'web', gitea_token: 'ghp_secret', confluence_token: '' };
  assert.deepEqual(maskRepoSecrets(row), { ...row, gitea_token: SECRET_MASK });
  assert.equal(row.gitea_token, 'ghp_secret');
});

it('uses the same mask as the worker', () => {
  const py = readFileSync(
    new URL('../../../worker/src/routes/env_config.py', import.meta.url), 'utf8');
  const m = /^SECRET_MASK = "\\u([0-9a-f]{4})" \* (\d+)$/m.exec(py);
  assert.ok(m, 'SECRET_MASK not found in env_config.py');
  assert.equal(String.fromCharCode(parseInt(m[1], 16)).repeat(Number(m[2])), SECRET_MASK);
});
