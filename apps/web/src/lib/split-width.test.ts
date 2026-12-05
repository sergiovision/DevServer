/**
 * Tests for split-width.ts: sizes are clamped to their bounds, stored values
 * are read back defensively, and arrow keys map to the orientation's axis.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { clampSize, parseStoredSize, resizeKeyAction } from './split-width';

const BOUNDS = { min: 180, max: 640 };

describe('split-width', () => {
  // Feature: F-UI-10
  it('rounds and clamps a dragged size into the pane bounds', () => {
    assert.equal(clampSize(300.6, BOUNDS), 301);
    assert.equal(clampSize(10, BOUNDS), 180);
    assert.equal(clampSize(5000, BOUNDS), 640);
  });

  // Feature: F-UI-11
  it('reads a remembered size back clamped, and ignores missing or garbage values', () => {
    assert.equal(parseStoredSize('320', BOUNDS), 320);
    assert.equal(parseStoredSize('9999', BOUNDS), 640);
    assert.equal(parseStoredSize('50', BOUNDS), 180);
    assert.equal(parseStoredSize(null, BOUNDS), null);
    assert.equal(parseStoredSize('', BOUNDS), null);
    assert.equal(parseStoredSize('wide', BOUNDS), null);
    assert.equal(parseStoredSize('0', BOUNDS), null);
    assert.equal(parseStoredSize('-40', BOUNDS), null);
  });

  // Feature: F-UI-12
  it('maps arrow keys to the divider axis and Home/End to the bounds', () => {
    assert.equal(resizeKeyAction('ArrowLeft', 'vertical'), 'shrink');
    assert.equal(resizeKeyAction('ArrowRight', 'vertical'), 'grow');
    assert.equal(resizeKeyAction('ArrowUp', 'vertical'), null);
    assert.equal(resizeKeyAction('ArrowUp', 'horizontal'), 'shrink');
    assert.equal(resizeKeyAction('ArrowDown', 'horizontal'), 'grow');
    assert.equal(resizeKeyAction('Home', 'horizontal'), 'min');
    assert.equal(resizeKeyAction('End', 'vertical'), 'max');
    assert.equal(resizeKeyAction('Enter', 'vertical'), null);
  });
});
