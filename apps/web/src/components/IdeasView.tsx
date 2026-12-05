'use client';

/**
 * The Ideas page: a drag-and-drop outline of folders and ideas (IdeaTree) on
 * the left, the selected node's editor on the right, and a draggable divider
 * between them whose position is remembered per browser.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { CButton, CSpinner } from '@coreui/react-pro';
import { IdeaTree } from './IdeaTree';
import { IdeaEditor } from './IdeaEditor';
import { ImportModal } from './ImportModal';
import { SplitHandle, usePaneWidth } from './SplitHandle';
import { EmptyState } from '@/components/EmptyState';
import { api, errorMessage, isApiError, type ApiError } from '@/lib/api-client';
import { appendSortOrder, applyMoves, canMoveUnder, planMove } from '@/lib/idea-tree';

// The goal/plan actions word "the route said no" ("… failed: <reason>")
// differently from "the request never completed" ("… error: <reason>").
function isHttpFailure(err: unknown): err is ApiError {
  return isApiError(err) && !err.isNetworkError;
}

export type NodeType = 'goal' | 'subtask' | 'leaf' | null;
export type NodeStatus =
  | 'draft'
  | 'expanding'
  | 'ready'
  | 'blocked'
  | 'running'
  | 'done'
  | 'failed'
  | 'abandoned';

export interface Idea {
  id: number;
  parent_id: number | null;
  kind: 'folder' | 'idea';
  title: string;
  content: string;
  tasked: boolean;
  task_id: number | null;
  sort_order: number;
  // Goal Graph (decomposition) fields — null/default on legacy ideas.
  node_type: NodeType;
  node_status: NodeStatus;
  depth: number;
  evaluator_score: number | null;
  expand_reason: string | null;
  stop_reason: string | null;
  rollup_summary: string | null;
  created_at: string;
  updated_at: string;
}

// The tree pane's size, dragged on the divider and remembered per browser:
// its width when the panes sit side by side, its height when they stack.
const TREE_WIDTH_KEY = 'devserver.ideas.treeWidth';
const TREE_WIDTH_DEFAULT = 340;
const TREE_WIDTH_MIN = 200;
const TREE_WIDTH_MAX = 720;
const TREE_HEIGHT_KEY = 'devserver.ideas.treeHeight';
const TREE_HEIGHT_DEFAULT = 320;
const TREE_HEIGHT_MIN = 160;
const TREE_HEIGHT_MAX = 600;

export function IdeasView() {
  const router = useRouter();
  const [ideas, setIdeas] = useState<Idea[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [convertingPlan, setConvertingPlan] = useState(false);
  const [busy, setBusy] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  // A failed move or rename — separate from the load error, because the tree
  // is still on screen and still usable.
  const [actionError, setActionError] = useState<string | null>(null);
  const [treeWidth, setTreeWidth] = usePaneWidth(TREE_WIDTH_KEY, TREE_WIDTH_DEFAULT, TREE_WIDTH_MIN, TREE_WIDTH_MAX);
  const [treeHeight, setTreeHeight] = usePaneWidth(
    TREE_HEIGHT_KEY,
    TREE_HEIGHT_DEFAULT,
    TREE_HEIGHT_MIN,
    TREE_HEIGHT_MAX,
  );

  const load = useCallback(async () => {
    try {
      setIdeas(await api.get<Idea[]>('/api/ideas', { cache: 'no-store' }));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const selected = useMemo(
    () => ideas?.find((i) => i.id === selectedId) ?? null,
    [ideas, selectedId],
  );

  const canMove = useCallback(
    (draggedId: number, parentId: number | null) => canMoveUnder(ideas ?? [], draggedId, parentId),
    [ideas],
  );

  /**
   * Apply a drop: the affected sibling lists are renumbered (lib/idea-tree.ts)
   * and shown at once, then each changed row is written with its own
   * `PATCH /api/ideas/{id}` — the API has no batch move. A failed write
   * reloads the server's truth rather than guessing which rows landed.
   */
  const moveNodes = useCallback(
    async (draggedIds: number[], parentId: number | null, index: number) => {
      if (!ideas) return;
      const moves = planMove(ideas, draggedIds, parentId, index);
      if (moves.length === 0) return;
      setIdeas((cur) => (cur ? applyMoves(cur, moves) : cur));
      const results = await Promise.allSettled(
        moves.map((m) => api.patch(`/api/ideas/${m.id}`, { parent_id: m.parent_id, sort_order: m.sort_order })),
      );
      const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
      if (failed) {
        setActionError(`Move failed: ${errorMessage(failed.reason)}`);
        await load();
      }
    },
    [ideas, load],
  );

  const renameNode = useCallback(
    async (id: number, title: string) => {
      setIdeas((cur) => (cur ? cur.map((i) => (i.id === id ? { ...i, title } : i)) : cur));
      try {
        await api.patch(`/api/ideas/${id}`, { title });
      } catch (e) {
        setActionError(`Rename failed: ${errorMessage(e)}`);
        await load();
      }
    },
    [load],
  );

  const createNode = useCallback(
    async (kind: 'folder' | 'idea') => {
      // Parent is the selected folder, OR the parent of the selected idea, OR root
      let parentId: number | null = null;
      if (selected) {
        parentId = selected.kind === 'folder' ? selected.id : selected.parent_id;
      }
      const defaultTitle = kind === 'folder' ? 'New Folder' : 'New Idea';
      const title = window.prompt(`${kind === 'folder' ? 'Folder' : 'Idea'} name:`, defaultTitle);
      if (!title) return;
      // A failed create is silently dropped, as before: the tree simply
      // doesn't change.
      const created = await api
        .post<Idea>('/api/ideas', { parent_id: parentId, kind, title })
        .catch(() => null);
      if (created) {
        // The create route leaves `sort_order` at its default; once a folder
        // has been reordered that would put the new row first, so place it
        // after its siblings. Best-effort: a failure only affects the order.
        const sortOrder = appendSortOrder(ideas ?? [], parentId);
        if (sortOrder > 0) {
          await api.patch(`/api/ideas/${created.id}`, { sort_order: sortOrder }).catch(() => null);
        }
        await load();
        setSelectedId(created.id);
      }
    },
    [selected, ideas, load],
  );

  const saveSelected = useCallback(
    async (patch: Partial<Pick<Idea, 'title' | 'content'>>) => {
      if (!selected) return;
      const saved = await api.patch(`/api/ideas/${selected.id}`, patch).then(
        () => true,
        () => false,
      );
      if (saved) await load();
    },
    [selected, load],
  );

  const deleteSelected = useCallback(async () => {
    if (!selected) return;
    const label = selected.kind === 'folder' ? 'folder and all contents' : 'idea';
    if (!window.confirm(`Delete this ${label}?`)) return;
    const deleted = await api.delete(`/api/ideas/${selected.id}`).then(
      () => true,
      () => false,
    );
    if (deleted) {
      setSelectedId(null);
      await load();
    }
  }, [selected, load]);

  const convertToTask = useCallback(() => {
    if (!selected || selected.kind !== 'idea') return;
    const desc = [selected.title, selected.content].filter(Boolean).join('\n\n');
    const qs = new URLSearchParams({
      ideaId: String(selected.id),
      description: desc,
    });
    router.push(`/tasks/new?${qs.toString()}`);
  }, [selected, router]);

  const convertToPlan = useCallback(async () => {
    if (!selected || selected.kind !== 'idea' || !ideas) return;
    // Derive project name from parent folder title
    const parentFolder = selected.parent_id
      ? ideas.find((i) => i.id === selected.parent_id)
      : null;
    const projectName = parentFolder?.title || 'project';
    const desc = [selected.title, selected.content].filter(Boolean).join('\n\n');

    setConvertingPlan(true);
    try {
      const plan = await api.post<{ plan_key: string }>('/api/ideas/generate-plan', {
        project_name: projectName,
        description: desc,
      });
      alert(`Plan saved: ${plan.plan_key}`);
    } catch (e) {
      alert(
        isHttpFailure(e)
          ? `Plan generation failed: ${e.message}`
          : `Plan generation error: ${errorMessage(e, String(e))}`,
      );
    } finally {
      setConvertingPlan(false);
    }
  }, [selected, ideas]);

  // ── Goal Graph: expand one node a level / roll up its children ──
  const expandNode = useCallback(async () => {
    if (!selected || busy) return;
    setBusy(true);
    try {
      const data = await api.post<{ outcome?: string; task_id?: number | null } | null>(
        `/api/goals/${selected.id}/expand`,
        {},
      );
      await load();
      if (data?.outcome === 'leaf') {
        alert(
          data.task_id
            ? `Marked as leaf — task #${data.task_id} created (pending).`
            : `Marked as leaf — no task created (non-coding domain or no repo bound).`,
        );
      }
    } catch (e) {
      alert(
        isHttpFailure(e)
          ? `Expand failed: ${e.message}`
          : `Expand error: ${errorMessage(e, String(e))}`,
      );
    } finally {
      setBusy(false);
    }
  }, [selected, busy, load]);

  const rollupNode = useCallback(async () => {
    if (!selected || busy) return;
    setBusy(true);
    try {
      const data = await api.post<{ status: string; score: number }>(`/api/goals/${selected.id}/rollup`);
      await load();
      alert(`Rolled up: ${data.status} (score ${data.score}).`);
    } catch (e) {
      alert(
        isHttpFailure(e)
          ? `Rollup not ready: ${e.message}`
          : `Rollup error: ${errorMessage(e, String(e))}`,
      );
    } finally {
      setBusy(false);
    }
  }, [selected, busy, load]);

  return (
    <>
      <div className="d-flex justify-content-between align-items-center mb-4">
        <div className="d-flex align-items-center gap-2">
          <CButton color="primary" onClick={() => createNode('folder')}>
            + New Folder
          </CButton>
          <CButton color="primary" onClick={() => createNode('idea')}>
            + New Idea
          </CButton>
          <CButton
            color="outline-danger"
            disabled={!selected}
            onClick={deleteSelected}
          >
            Delete
          </CButton>
          <CButton color="secondary" variant="outline" onClick={() => setImportOpen(true)}>
            Import
          </CButton>
        </div>
        <h2 className="mb-0">Ideas</h2>
      </div>

      <ImportModal
        visible={importOpen}
        onClose={() => setImportOpen(false)}
        defaultTarget="idea"
        onImported={load}
      />

      {error && (
        <div className="alert alert-danger" role="alert">
          Failed to load ideas: {error}
        </div>
      )}
      {actionError && (
        <div className="alert alert-danger py-2 d-flex align-items-start gap-2" role="alert">
          <span className="flex-grow-1">{actionError}</span>
          <button
            type="button"
            className="btn-close btn-sm"
            aria-label="Dismiss"
            onClick={() => setActionError(null)}
          />
        </div>
      )}

      {ideas === null && !error ? (
        <div className="text-center py-5">
          <CSpinner />
        </div>
      ) : (
        // Two panes on one divider: the tree keeps the size the operator
        // dragged it to and the editor takes the rest. `minWidth: 0` stops the
        // editor's own content from widening it past its share.
        <div
          className="ideas-workbench d-flex flex-column flex-md-row align-items-stretch gap-2 gap-md-0"
          style={
            {
              '--idea-tree-width': `${treeWidth}px`,
              '--idea-tree-height': `${treeHeight}px`,
            } as React.CSSProperties
          }
        >
          <div className="idea-split-tree">
            <div className="border rounded p-2 h-100" style={{ minHeight: 160, overflowY: 'auto' }}>
              {/* No list at all means the load failed; the alert above says so. */}
              {!ideas ? null : ideas.length === 0 ? (
                <EmptyState
                  compact
                  title="No ideas yet"
                  hint={<>Click &ldquo;+ New Folder&rdquo; or &ldquo;+ New Idea&rdquo; to start.</>}
                />
              ) : (
                <IdeaTree
                  items={ideas}
                  selectedId={selectedId}
                  onSelect={setSelectedId}
                  onMove={moveNodes}
                  canMove={canMove}
                  onRename={renameNode}
                />
              )}
            </div>
          </div>
          {/* Stacked panes (narrow screens) resize the tree's height. */}
          <SplitHandle
            width={treeHeight}
            onResize={setTreeHeight}
            min={TREE_HEIGHT_MIN}
            max={TREE_HEIGHT_MAX}
            orientation="horizontal"
            label="Resize the idea tree height"
            className="d-block d-md-none my-1"
          />
          <SplitHandle
            width={treeWidth}
            onResize={setTreeWidth}
            min={TREE_WIDTH_MIN}
            max={TREE_WIDTH_MAX}
            label="Resize the idea tree"
            className="d-none d-md-block"
          />
          <div className="flex-grow-1" style={{ minWidth: 0 }}>
            <IdeaEditor
              idea={selected}
              onSave={saveSelected}
              onConvertToTask={convertToTask}
              onConvertToPlan={convertToPlan}
              convertingPlan={convertingPlan}
              onExpand={expandNode}
              onRollup={rollupNode}
              busy={busy}
            />
          </div>
        </div>
      )}
    </>
  );
}
