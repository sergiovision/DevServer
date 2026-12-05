/**
 * Command palette ranking — pure, no DOM, no network.
 *
 * Why it exists: the palette must feel predictable. Typing `DS-12` should put
 * that task first, `set` should find Settings before a task that merely
 * mentions "reset", and the same query must always give the same order. Keeping
 * the ranking out of the component makes those promises testable.
 *
 * Invariants:
 * - Match strength: exact > prefix > word-prefix > substring > every typed
 *   term somewhere in the row > no match. A task scores the best of its key
 *   and its title; the term match also reads its repo, status and labels, so
 *   `fix login` finds "Fix the login redirect".
 * - Ties keep input order (pages in sidebar order, then tasks, repos and
 *   templates in the order the caller supplied them) — `Array.prototype.sort`
 *   is stable, and the index is also an explicit tie-break so nothing depends
 *   on engine behaviour.
 * - Empty query → every page, then every action, no tasks / repos / templates.
 * - Actions are never ranked or capped: they follow the ranked rows whenever
 *   every typed term is in their label or keywords.
 * - The list always ends with exactly one Ask Agent row — "Ask Agent: <query>"
 *   or, with nothing typed, "Ask Agent…" — so the palette never dead-ends.
 */

import { parseSearchTerms } from './task-search';

export const MATCH_EXACT = 5;
export const MATCH_PREFIX = 4;
export const MATCH_WORD_PREFIX = 3;
export const MATCH_SUBSTRING = 2;
export const MATCH_ALL_TERMS = 1;
export const NO_MATCH = 0;

/** Ranked rows (pages, tasks, repos, templates) shown above the actions. */
export const DEFAULT_RESULT_LIMIT = 12;

export interface PalettePage {
  name: string;
  href: string;
}

export interface PaletteTask {
  id: number;
  task_key: string;
  title: string;
  status?: string;
  repo_name?: string | null;
  labels?: readonly string[] | null;
}

/** A repo or a template: found by name. */
export interface PaletteNamed {
  id: number;
  name: string;
}

/** A shell action the component performs; the palette only filters it. */
export interface PaletteAction {
  id: string;
  label: string;
  /** Extra words the filter matches on (`queue`, `theme`…). */
  keywords: string;
}

export type PaletteEntry =
  | { kind: 'page'; id: string; label: string; href: string }
  | {
      kind: 'task';
      id: string;
      label: string;
      href: string;
      taskKey: string;
      status?: string;
    }
  | { kind: 'repo'; id: string; label: string; href: string }
  | { kind: 'template'; id: string; label: string; href: string }
  | { kind: 'action'; id: string; label: string; actionId: string }
  | { kind: 'ask-agent'; id: string; label: string; query: string };

function normalise(text: string): string {
  return text.trim().toLowerCase();
}

/**
 * How well `query` matches `candidate` (both compared case-insensitively).
 * Word boundaries are any non-alphanumeric character, so `plan` word-prefixes
 * "Fix plan-gate timeout" and `12` word-prefixes "DS-12".
 */
export function scoreMatch(query: string, candidate: string): number {
  const needle = normalise(query);
  const haystack = normalise(candidate);
  if (!needle || !haystack) return NO_MATCH;
  if (haystack === needle) return MATCH_EXACT;
  if (haystack.startsWith(needle)) return MATCH_PREFIX;
  const words = haystack.split(/[^a-z0-9]+/).filter(Boolean);
  if (words.some((word) => word.startsWith(needle))) return MATCH_WORD_PREFIX;
  if (haystack.includes(needle)) return MATCH_SUBSTRING;
  return NO_MATCH;
}

/**
 * True when every whitespace-separated term of `query` occurs in at least one
 * of `parts` — the `/tasks` search rule. An empty query matches everything.
 */
export function matchesAllTerms(parts: readonly (string | null | undefined)[], query: string): boolean {
  const terms = parseSearchTerms(query);
  if (terms.length === 0) return true;
  const haystack = parts.filter((p): p is string => typeof p === 'string').join('\n').toLowerCase();
  return terms.every((term) => haystack.includes(term));
}

/** The best of `scoreMatch` over `candidates`, falling back to a term match over `extra`. */
function scoreRow(query: string, candidates: readonly string[], extra: readonly (string | null | undefined)[]): number {
  const best = Math.max(NO_MATCH, ...candidates.map((c) => scoreMatch(query, c)));
  if (best > NO_MATCH) return best;
  return matchesAllTerms([...candidates, ...extra], query) ? MATCH_ALL_TERMS : NO_MATCH;
}

function scoreTask(query: string, task: PaletteTask): number {
  return scoreRow(query, [task.task_key, task.title], [task.repo_name, task.status, ...(task.labels ?? [])]);
}

function pageEntry(page: PalettePage): PaletteEntry {
  return { kind: 'page', id: `page:${page.href}`, label: page.name, href: page.href };
}

function taskEntry(task: PaletteTask): PaletteEntry {
  return {
    kind: 'task',
    id: `task:${task.id}`,
    label: `${task.task_key} — ${task.title}`,
    href: `/tasks/${task.id}`,
    taskKey: task.task_key,
    ...(task.status ? { status: task.status } : {}),
  };
}

function repoEntry(repo: PaletteNamed): PaletteEntry {
  return { kind: 'repo', id: `repo:${repo.id}`, label: repo.name, href: `/repos/${repo.id}` };
}

/** Templates have no page of their own: the row opens the list. */
function templateEntry(template: PaletteNamed): PaletteEntry {
  return { kind: 'template', id: `template:${template.id}`, label: template.name, href: '/templates' };
}

function actionEntry(action: PaletteAction): PaletteEntry {
  return { kind: 'action', id: `action:${action.id}`, label: action.label, actionId: action.id };
}

/**
 * The palette's last row. It hands the text to Ask Agent as a prefilled
 * question — never sent — so with nothing typed it just opens the panel.
 */
export function askAgentEntry(query: string): PaletteEntry {
  const trimmed = query.trim();
  return {
    kind: 'ask-agent',
    id: 'ask-agent',
    label: trimmed ? `Ask Agent: ${trimmed}` : 'Ask Agent…',
    query: trimmed,
  };
}

/** Actions whose label or keywords hold every typed term (all of them for an empty query). */
export function filterActions(actions: readonly PaletteAction[], query: string): PaletteAction[] {
  return actions.filter((action) => matchesAllTerms([action.label, action.keywords, 'action'], query));
}

export interface BuildPaletteInput {
  query: string;
  pages: readonly PalettePage[];
  tasks: readonly PaletteTask[];
  repos?: readonly PaletteNamed[];
  templates?: readonly PaletteNamed[];
  actions?: readonly PaletteAction[];
  limit?: number;
}

/** The palette's rows for `query`: ranked rows best first, then actions, Ask Agent last. */
export function buildPaletteResults({
  query,
  pages,
  tasks,
  repos = [],
  templates = [],
  actions = [],
  limit = DEFAULT_RESULT_LIMIT,
}: BuildPaletteInput): PaletteEntry[] {
  const shownActions = filterActions(actions, query).map(actionEntry);
  if (!query.trim()) return [...pages.map(pageEntry), ...shownActions, askAgentEntry(query)];

  const scored: { entry: PaletteEntry; score: number; index: number }[] = [];
  let index = 0;
  const consider = (entry: PaletteEntry, score: number) => {
    if (score > NO_MATCH) scored.push({ entry, score, index });
    index += 1;
  };
  for (const page of pages) consider(pageEntry(page), scoreRow(query, [page.name], []));
  for (const task of tasks) consider(taskEntry(task), scoreTask(query, task));
  for (const repo of repos) consider(repoEntry(repo), scoreRow(query, [repo.name], []));
  for (const template of templates) consider(templateEntry(template), scoreRow(query, [template.name], []));
  scored.sort((a, b) => b.score - a.score || a.index - b.index);

  const ranked = scored.slice(0, Math.max(0, limit)).map((item) => item.entry);
  return [...ranked, ...shownActions, askAgentEntry(query)];
}

/** Move the highlighted row by `delta`, wrapping at both ends. */
export function moveSelection(current: number, delta: number, count: number): number {
  if (count <= 0) return 0;
  return (((current + delta) % count) + count) % count;
}
