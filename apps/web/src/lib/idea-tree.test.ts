/**
 * Tests for idea-tree.ts: the tree index orders by sort_order then id, a drop
 * becomes the minimal set of {parent_id, sort_order} writes, and a drop into
 * a node's own subtree is refused.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  ROOT_ID,
  appendSortOrder,
  applyMoves,
  buildTreeIndex,
  canMoveUnder,
  planMove,
  type TreeRow,
} from './idea-tree';

// Folder 1 holds 3, 4, 5 (legacy rows, all sort_order 0); folder 2 holds 6;
// 7 is top level; 4 holds 8.
const ROWS: TreeRow[] = [
  { id: 1, parent_id: null, sort_order: 0 },
  { id: 2, parent_id: null, sort_order: 0 },
  { id: 3, parent_id: 1, sort_order: 0 },
  { id: 4, parent_id: 1, sort_order: 0 },
  { id: 5, parent_id: 1, sort_order: 0 },
  { id: 6, parent_id: 2, sort_order: 0 },
  { id: 7, parent_id: null, sort_order: 0 },
  { id: 8, parent_id: 4, sort_order: 0 },
];

describe('idea-tree', () => {
  // Feature: F-IDEA-01
  it('indexes children by sort_order then id, and lifts rows with a missing parent to the top', () => {
    const { childrenOf } = buildTreeIndex([
      { id: 1, parent_id: null, sort_order: 2 },
      { id: 2, parent_id: null, sort_order: 0 },
      { id: 3, parent_id: null, sort_order: 0 },
      { id: 4, parent_id: 99, sort_order: 1 },
      { id: 5, parent_id: 1, sort_order: 0 },
    ]);
    assert.deepEqual(childrenOf.get(ROOT_ID), ['2', '3', '4', '1']);
    assert.deepEqual(childrenOf.get('1'), ['5']);
  });

  // Feature: F-IDEA-02
  it('reorders within a folder by renumbering only the rows whose position changed', () => {
    // Move 5 to the front of folder 1; it already holds sort_order 0, so
    // only the two rows it overtakes are written.
    const moves = planMove(ROWS, [5], 1, 0);
    assert.deepEqual(moves, [
      { id: 3, parent_id: 1, sort_order: 1 },
      { id: 4, parent_id: 1, sort_order: 2 },
    ]);
    const after = buildTreeIndex(applyMoves(ROWS, moves)).childrenOf.get('1');
    assert.deepEqual(after, ['5', '3', '4']);
  });

  // Feature: F-IDEA-03
  it('re-parents into another folder at the drop index and renumbers the old folder', () => {
    const moves = planMove(ROWS, [3], 2, 1);
    assert.deepEqual(moves, [
      { id: 3, parent_id: 2, sort_order: 1 },
      { id: 5, parent_id: 1, sort_order: 1 },
    ]);
    const { childrenOf } = buildTreeIndex(applyMoves(ROWS, moves));
    assert.deepEqual(childrenOf.get('2'), ['6', '3']);
    assert.deepEqual(childrenOf.get('1'), ['4', '5']);
  });

  // Feature: F-IDEA-03
  it('moves to the top level with a null parent and clamps an out-of-range index', () => {
    const moves = planMove(ROWS, [6], null, 99);
    assert.deepEqual(moves.find((m) => m.id === 6), { id: 6, parent_id: null, sort_order: 3 });
  });

  // Feature: F-IDEA-04
  it('refuses a drop onto itself or into its own subtree, but allows a same-parent reorder', () => {
    assert.equal(canMoveUnder(ROWS, 1, 1), false);
    assert.equal(canMoveUnder(ROWS, 1, 4), false);
    assert.equal(canMoveUnder(ROWS, 1, 8), false);
    assert.equal(canMoveUnder(ROWS, 404, null), false);
    assert.equal(canMoveUnder(ROWS, 3, 1), true);
    assert.equal(canMoveUnder(ROWS, 8, null), true);
    assert.deepEqual(planMove(ROWS, [1], 8, 0), []);
  });

  // Feature: F-IDEA-05
  it('appends a new row after its siblings, legacy all-zero ones included', () => {
    assert.equal(appendSortOrder(ROWS, 1), 1);
    assert.equal(appendSortOrder(ROWS, 6), 0);
    assert.equal(appendSortOrder([{ id: 1, parent_id: null, sort_order: 4 }], null), 5);
  });
});
