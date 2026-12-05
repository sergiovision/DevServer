/**
 * Tests for transcript-theme.ts: dark by default, only a stored "light"
 * switches it, the toggle alternates, and the storage key is namespaced.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  TRANSCRIPT_PALETTES,
  TRANSCRIPT_THEME_KEY,
  nextTranscriptTheme,
  parseTranscriptTheme,
} from './transcript-theme';

describe('transcript-theme', () => {
  // Feature: F-SESS-04
  it('defaults to dark and only a stored "light" switches it', () => {
    assert.equal(parseTranscriptTheme(null), 'dark');
    assert.equal(parseTranscriptTheme(undefined), 'dark');
    assert.equal(parseTranscriptTheme('dark'), 'dark');
    assert.equal(parseTranscriptTheme('garbage'), 'dark');
    assert.equal(parseTranscriptTheme('light'), 'light');
  });

  // Feature: F-SESS-04
  it('toggles between light and dark and remembers under a devserver. key', () => {
    assert.equal(nextTranscriptTheme('dark'), 'light');
    assert.equal(nextTranscriptTheme('light'), 'dark');
    assert.ok(TRANSCRIPT_THEME_KEY.startsWith('devserver.'));
  });

  // Feature: F-SESS-05
  it('defines the same variables in both palettes', () => {
    assert.deepEqual(
      Object.keys(TRANSCRIPT_PALETTES.light).sort(),
      Object.keys(TRANSCRIPT_PALETTES.dark).sort(),
    );
    assert.equal(TRANSCRIPT_PALETTES.light['--st-bg'], '#ffffff');
    assert.notEqual(TRANSCRIPT_PALETTES.light['--st-fg'], TRANSCRIPT_PALETTES.dark['--st-fg']);
  });
});
