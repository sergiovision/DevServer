'use client';

/**
 * The Ideas outline, on `@headless-tree`.
 *
 * The library is headless: it owns the tree's behaviour (the flat visible
 * list, roving focus, hotkeys, selection, drag-and-drop semantics, inline
 * rename) and hands back prop getters; every pixel is still Bootstrap markup
 * with CoreUI icons and the goal-graph status colours. What the operator gets:
 *
 * - **Ordered drops.** Dropping between two siblings positions the item;
 *   dropping onto a folder appends into it. The drop is turned into
 *   `{parent_id, sort_order}` writes by lib/idea-tree.ts.
 * - **Keyboard navigation** with the arrow keys, keyboard drag-and-drop with a
 *   live assistive description, and **F2 / double-click rename** in place
 *   (Enter saves, Escape cancels).
 * - A filter box that dims what does not match, and expand/collapse-all.
 * - **Expansion is remembered** per browser instead of every folder springing
 *   open again on each visit.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import {
  dragAndDropFeature,
  expandAllFeature,
  hotkeysCoreFeature,
  isOrderedDragTarget,
  keyboardDragAndDropFeature,
  propMemoizationFeature,
  renamingFeature,
  searchFeature,
  selectionFeature,
  syncDataLoaderFeature,
  type DragTarget,
  type ItemInstance,
} from '@headless-tree/core';
import { AssistiveTreeDescription, useTree } from '@headless-tree/react';
import CIcon from '@coreui/icons-react';
import { CButton, CFormInput } from '@coreui/react-pro';
import { cilFolder, cilFolderOpen, cilLightbulb, cilCaretRight, cilCaretBottom, cilCheckAlt } from '@coreui/icons';
import type { Idea } from './IdeasView';
import { ROOT_ID, buildTreeIndex } from '@/lib/idea-tree';

/**
 * Width of one level of nesting. It has to clear the caret + icon a parent
 * row draws for a child to read as inside its parent; the same number is
 * handed to the drag-and-drop feature, which reads the pointer's horizontal
 * position to decide which level a drop between two rows lands in — if the
 * two disagree, the drop lands one level away from where the line was drawn.
 */
const INDENT = 24;
/** Left gutter before the first level, so a rail is never flush to the border. */
const GUTTER = 6;
/** Width of the caret column; a rail hangs from the middle of its parent's. */
const CARET = 12;
const EXPANDED_KEY = 'devserver.ideas.expanded';

export interface IdeaTreeProps {
  /** The flat idea list, exactly as `/api/ideas` returns it. */
  items: Idea[];
  selectedId: number | null;
  onSelect: (id: number) => void;
  /**
   * Move `draggedIds` under `parentId` (null = top level) so that they sit at
   * `index` among that parent's children, counted with the dragged nodes
   * already removed.
   */
  onMove: (draggedIds: number[], parentId: number | null, index: number) => void;
  /** Whether a given move is legal (blocks self / descendant drops). */
  canMove: (draggedId: number, parentId: number | null) => boolean;
  onRename: (id: number, title: string) => void;
}

/** Dot colour for a goal-graph node's status (Bootstrap text-* classes). */
const STATUS_DOT: Record<string, string> = {
  draft: 'text-body-secondary',
  expanding: 'text-info',
  ready: 'text-primary',
  blocked: 'text-warning',
  running: 'text-info',
  done: 'text-success',
  failed: 'text-danger',
  abandoned: 'text-body-secondary',
};

function readExpanded(): string[] | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(EXPANDED_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : null;
  } catch {
    return null;
  }
}

function writeExpanded(ids: string[]): void {
  try {
    window.localStorage.setItem(EXPANDED_KEY, JSON.stringify(ids));
  } catch {
    // storage disabled — the tree just forgets between visits
  }
}

/** The stand-in the data loader answers with for the virtual root. */
const PLACEHOLDER: Idea = {
  id: 0,
  parent_id: null,
  kind: 'folder',
  title: '',
  content: '',
  tasked: false,
  task_id: null,
  sort_order: 0,
  node_type: null,
  node_status: 'draft',
  depth: 0,
  evaluator_score: null,
  expand_reason: null,
  stop_reason: null,
  rollup_summary: null,
  created_at: '',
  updated_at: '',
};

function parentIdOf(item: ItemInstance<Idea>): number | null {
  return item.getId() === ROOT_ID ? null : Number(item.getId());
}

export function IdeaTree({ items, selectedId, onSelect, onMove, canMove, onRename }: IdeaTreeProps) {
  const { byId, childrenOf } = useMemo(() => buildTreeIndex(items), [items]);

  const [expandedItems, setExpandedItems] = useState<string[]>(() => readExpanded() ?? []);
  // First visit: open every folder, as the outline always did. After that the
  // operator's own expansion is what persists.
  const seeded = useRef(readExpanded() !== null);

  useEffect(() => {
    if (seeded.current || items.length === 0) return;
    seeded.current = true;
    setExpandedItems(items.filter((i) => i.kind === 'folder').map((i) => String(i.id)));
  }, [items]);

  useEffect(() => {
    if (seeded.current) writeExpanded(expandedItems);
  }, [expandedItems]);

  const selectedItems = useMemo(() => (selectedId === null ? [] : [String(selectedId)]), [selectedId]);

  /** Where a drop lands among the target parent's children. */
  const dropIndex = (target: DragTarget<Idea>): number =>
    isOrderedDragTarget(target) ? target.insertionIndex : (childrenOf.get(target.item.getId())?.length ?? 0);

  const tree = useTree<Idea>({
    rootItemId: ROOT_ID,
    // Controlled halves: expansion (persisted here) and selection (owned by
    // the page, which shows the selected node in the editor beside the tree).
    // The page edits one node at a time, so the last selected item wins.
    state: { expandedItems, selectedItems },
    setExpandedItems,
    setSelectedItems: (updater) => {
      const next = typeof updater === 'function' ? updater(selectedItems) : updater;
      const last = next[next.length - 1];
      if (last !== undefined) onSelect(Number(last));
    },
    indent: INDENT,
    // `ignoreHotkeysOnInputs` is deliberately not set: it would also swallow
    // the rename input's own Enter/Escape. Each hotkey already declares
    // whether it may fire from an input, so typing in the filter moves nothing.
    dataLoader: {
      getItem: (itemId) => byId.get(itemId) ?? PLACEHOLDER,
      getChildren: (itemId) => childrenOf.get(itemId) ?? [],
    },
    getItemName: (item) => item.getItemData()?.title ?? '',
    isItemFolder: (item) => item.getId() === ROOT_ID || item.getItemData()?.kind === 'folder',
    onPrimaryAction: (item) => onSelect(Number(item.getId())),
    canDrop: (dragged, target) => {
      const parentId = parentIdOf(target.item);
      return dragged.every((item) => canMove(Number(item.getId()), parentId));
    },
    onDrop: (dragged, target) => {
      if (dragged.length === 0) return;
      onMove(
        dragged.map((item) => Number(item.getId())),
        parentIdOf(target.item),
        dropIndex(target),
      );
    },
    onRename: (item, value) => {
      const title = value.trim();
      if (title && title !== item.getItemData()?.title) onRename(Number(item.getId()), title);
    },
    isSearchMatchingItem: (search, item) =>
      (item.getItemData()?.title ?? '').toLowerCase().includes(search.toLowerCase()),
    features: [
      syncDataLoaderFeature,
      selectionFeature,
      hotkeysCoreFeature,
      dragAndDropFeature,
      keyboardDragAndDropFeature,
      renamingFeature,
      searchFeature,
      expandAllFeature,
      propMemoizationFeature,
    ],
  });

  // The data loader closes over `byId`/`childrenOf`; a reload, an optimistic
  // move or a rename has to be re-read rather than served from the cache.
  useEffect(() => {
    tree.rebuildTree();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [byId, childrenOf]);

  // The filter box reads and writes the tree's own search state, so
  // type-to-search (a letter pressed while the tree has focus) and the box
  // always agree.
  const search = tree.getSearchValue();
  const filtering = search.trim().length > 0;

  return (
    <div className="idea-tree">
      <div className="d-flex align-items-center gap-1 mb-2">
        <CFormInput
          size="sm"
          value={search}
          placeholder="Filter…"
          aria-label="Filter ideas"
          onChange={(e) => tree.setSearch(e.target.value || null)}
        />
        <CButton size="sm" color="secondary" variant="ghost" title="Expand every folder" onClick={() => void tree.expandAll()}>
          <CIcon icon={cilCaretBottom} size="sm" />
        </CButton>
        <CButton size="sm" color="secondary" variant="ghost" title="Collapse every folder" onClick={() => tree.collapseAll()}>
          <CIcon icon={cilCaretRight} size="sm" />
        </CButton>
      </div>

      <div {...tree.getContainerProps('Ideas')} style={{ position: 'relative' }}>
        {/* Announces what a keyboard drag is doing, for screen readers. */}
        <AssistiveTreeDescription tree={tree} />

        {tree.getItems().map((item) => {
          const idea = item.getItemData();
          const id = item.getId();
          const isFolder = item.isFolder();
          const expanded = item.isExpanded();
          const level = item.getItemMeta().level;
          const childCount = childrenOf.get(id)?.length ?? 0;
          const isGoalNode = idea.node_type != null;
          // Dropping onto a folder highlights the row; dropping between
          // siblings draws the line instead.
          const isDropTarget = item.isDragTarget() && item.isUnorderedDragTarget();
          const dimmed = filtering && !item.isMatchingSearch();

          return (
            <div
              key={item.getKey()}
              {...item.getProps()}
              // A row click selects without toggling the folder open/closed;
              // the caret does that. Selecting is what tells the page.
              onClick={() => {
                item.setFocused();
                tree.setSelectedItems([id]);
              }}
              className={`d-flex align-items-center gap-1 py-1 pe-1 rounded position-relative user-select-none${
                item.isSelected() ? ' bg-primary-subtle' : ''
              }${isDropTarget ? ' bg-info-subtle border border-info' : ''}`}
              style={{ cursor: 'pointer', paddingLeft: GUTTER + level * INDENT, opacity: dimmed ? 0.4 : 1 }}
            >
              {/* One rail per ancestor level makes a subtree read as a column. */}
              {Array.from({ length: level }, (_, depth) => (
                <span
                  key={depth}
                  aria-hidden="true"
                  style={{
                    position: 'absolute',
                    left: GUTTER + depth * INDENT + CARET / 2,
                    top: 0,
                    bottom: 0,
                    width: 0,
                    borderLeft: '1px dotted var(--cui-border-color, rgba(0,0,0,.18))',
                    pointerEvents: 'none',
                  }}
                />
              ))}
              {isFolder && childCount > 0 ? (
                <span
                  className="d-inline-flex align-items-center justify-content-center"
                  role="presentation"
                  style={{ width: CARET + 12, height: 22, cursor: 'pointer', marginLeft: -6, marginRight: -6 }}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (expanded) item.collapse();
                    else item.expand();
                  }}
                >
                  <CIcon icon={expanded ? cilCaretBottom : cilCaretRight} size="sm" />
                </span>
              ) : (
                <span style={{ display: 'inline-block', width: CARET }} />
              )}
              <CIcon
                icon={isFolder ? (expanded && childCount > 0 ? cilFolderOpen : cilFolder) : cilLightbulb}
                className={
                  isFolder ? 'text-warning' : isGoalNode ? (STATUS_DOT[idea.node_status] ?? 'text-info') : 'text-info'
                }
              />
              {item.isRenaming() ? (
                <input
                  {...item.getRenameInputProps()}
                  className="form-control form-control-sm py-0"
                  onClick={(e) => e.stopPropagation()}
                  style={{ height: 24 }}
                />
              ) : (
                <span
                  className={`flex-grow-1 text-truncate${filtering && item.isMatchingSearch() ? ' fw-semibold' : ''}`}
                  title={idea.title}
                  onDoubleClick={(e) => {
                    e.stopPropagation();
                    item.startRenaming();
                  }}
                >
                  {idea.title}
                  {isGoalNode && <small className="text-body-secondary ms-1">· {idea.node_type}</small>}
                </span>
              )}
              {idea.tasked && (
                <span title="Bound to a task" className="text-success">
                  <CIcon icon={cilCheckAlt} size="sm" />
                </span>
              )}
              {isFolder && childCount > 0 && (
                <span
                  className="badge rounded-pill bg-body-secondary text-body-secondary fw-normal"
                  title={`${childCount} item${childCount === 1 ? '' : 's'} inside`}
                >
                  {childCount}
                </span>
              )}
            </div>
          );
        })}

        {/* Where an ordered drop would land. */}
        <div style={{ ...tree.getDragLineStyle(), height: 2, background: 'var(--cui-primary, #5856d6)' }} />
      </div>
    </div>
  );
}
