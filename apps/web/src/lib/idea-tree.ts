/**
 * Pure tree logic behind the Ideas page's drag-and-drop outline
 * (components/IdeaTree.tsx): the parent → ordered-children index the tree
 * renders from, the cycle check that refuses a drop into a node's own
 * subtree, and the plan of `{parent_id, sort_order}` writes a drop turns
 * into.
 *
 * `sort_order` is the operator's ordering and `id` breaks ties, so rows that
 * predate any drag (all zero) keep their historical order. A move renumbers
 * the affected sibling lists densely (0..n-1) and only rows whose parent or
 * position actually changed are written back.
 */

/** The fields of an idea row the tree logic reads. */
export interface TreeRow {
  id: number;
  parent_id: number | null;
  sort_order: number;
}

/** One row's new place after a drop. */
export interface IdeaMove {
  id: number;
  parent_id: number | null;
  sort_order: number;
}

/** The virtual parent of the top-level nodes, as the tree library addresses it. */
export const ROOT_ID = 'root';

function byOrder(a: TreeRow, b: TreeRow): number {
  return a.sort_order - b.sort_order || a.id - b.id;
}

/**
 * Index rows for the tree's data loader, keyed by string id. A row whose
 * parent is missing from the snapshot is treated as top level rather than
 * dropped, so a stale parent can never hide a subtree.
 */
export function buildTreeIndex<T extends TreeRow>(
  items: readonly T[],
): { byId: Map<string, T>; childrenOf: Map<string, string[]> } {
  const ordered = [...items].sort(byOrder);
  const byId = new Map<string, T>();
  for (const row of ordered) byId.set(String(row.id), row);
  const childrenOf = new Map<string, string[]>();
  for (const row of ordered) {
    const parent = row.parent_id == null ? ROOT_ID : String(row.parent_id);
    const key = parent !== ROOT_ID && !byId.has(parent) ? ROOT_ID : parent;
    const list = childrenOf.get(key);
    if (list) list.push(String(row.id));
    else childrenOf.set(key, [String(row.id)]);
  }
  return { byId, childrenOf };
}

/** Every id below `rootId`, guarded against a (transiently) cyclic snapshot. */
export function descendantIds(items: readonly TreeRow[], rootId: number): Set<number> {
  const childrenBy = new Map<number, number[]>();
  for (const row of items) {
    if (row.parent_id == null) continue;
    const list = childrenBy.get(row.parent_id);
    if (list) list.push(row.id);
    else childrenBy.set(row.parent_id, [row.id]);
  }
  const out = new Set<number>();
  const stack = [rootId];
  while (stack.length > 0) {
    const id = stack.pop() as number;
    for (const child of childrenBy.get(id) ?? []) {
      if (!out.has(child)) {
        out.add(child);
        stack.push(child);
      }
    }
  }
  return out;
}

/**
 * Whether `draggedId` may become a child of `parentId` (null = top level).
 * Dropping into the parent it already has is legal — that is a reorder; only
 * a drop onto itself or into its own subtree (a cycle) is refused.
 */
export function canMoveUnder(items: readonly TreeRow[], draggedId: number, parentId: number | null): boolean {
  if (draggedId === parentId) return false;
  if (!items.some((row) => row.id === draggedId)) return false;
  return parentId === null || !descendantIds(items, draggedId).has(parentId);
}

function siblingIds(items: readonly TreeRow[], parentId: number | null, excluded: ReadonlySet<number>): number[] {
  return items
    .filter((row) => (row.parent_id ?? null) === parentId && !excluded.has(row.id))
    .sort(byOrder)
    .map((row) => row.id);
}

/**
 * The writes that place `draggedIds` under `parentId` at `index`, where
 * `index` counts the target's children with the dragged rows already
 * removed. Dragged rows keep their relative order; the target and every old
 * parent are renumbered; illegal drags (cycles) are left where they are.
 */
export function planMove(
  items: readonly TreeRow[],
  draggedIds: readonly number[],
  parentId: number | null,
  index: number,
): IdeaMove[] {
  const rowById = new Map(items.map((row) => [row.id, row]));
  const legal = draggedIds.filter((id) => canMoveUnder(items, id, parentId));
  if (legal.length === 0) return [];
  const dragged = new Set(legal);
  const position = new Map(items.map((row, i) => [row.id, i]));
  const ordered = [...legal].sort((a, b) => (position.get(a) ?? 0) - (position.get(b) ?? 0));

  const target = siblingIds(items, parentId, dragged);
  target.splice(Math.max(0, Math.min(index, target.length)), 0, ...ordered);

  const moves: IdeaMove[] = [];
  const renumber = (parent: number | null, ids: number[]) => {
    ids.forEach((id, sortOrder) => {
      const row = rowById.get(id);
      if (!row) return;
      if ((row.parent_id ?? null) === parent && row.sort_order === sortOrder) return;
      moves.push({ id, parent_id: parent, sort_order: sortOrder });
    });
  };

  renumber(parentId, target);
  const oldParents = new Set(ordered.map((id) => rowById.get(id)?.parent_id ?? null));
  oldParents.forEach((oldParent) => {
    if (oldParent !== parentId) renumber(oldParent, siblingIds(items, oldParent, dragged));
  });
  return moves;
}

/** `items` with `moves` applied — the optimistic view of a drop. */
export function applyMoves<T extends TreeRow>(items: readonly T[], moves: readonly IdeaMove[]): T[] {
  const byId = new Map(moves.map((m) => [m.id, m]));
  return items.map((row) => {
    const m = byId.get(row.id);
    return m ? { ...row, parent_id: m.parent_id, sort_order: m.sort_order } : row;
  });
}

/** The `sort_order` that appends a new row after `parentId`'s current children. */
export function appendSortOrder(items: readonly TreeRow[], parentId: number | null): number {
  const siblings = items.filter((row) => (row.parent_id ?? null) === parentId);
  return siblings.length === 0 ? 0 : Math.max(...siblings.map((row) => row.sort_order)) + 1;
}
