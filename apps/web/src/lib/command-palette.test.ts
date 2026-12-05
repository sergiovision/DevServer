import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  MATCH_ALL_TERMS,
  MATCH_EXACT,
  MATCH_PREFIX,
  MATCH_SUBSTRING,
  MATCH_WORD_PREFIX,
  NO_MATCH,
  askAgentEntry,
  buildPaletteResults,
  filterActions,
  matchesAllTerms,
  moveSelection,
  scoreMatch,
  type PaletteAction,
  type PalettePage,
  type PaletteTask,
} from './command-palette';

const PAGES: PalettePage[] = [
  { name: 'Dashboard', href: '/' },
  { name: 'Tasks', href: '/tasks' },
  { name: 'Settings', href: '/settings' },
  { name: 'Agent Peers', href: '/a2a' },
];

const TASKS: PaletteTask[] = [
  { id: 1, task_key: 'DS-120', title: 'Reset the plan gate', status: 'running' },
  { id: 2, task_key: 'DS-12', title: 'Fix settings form', status: 'blocked' },
  { id: 3, task_key: 'OPS-7', title: 'Rotate DS-12 secrets' },
];

describe('scoreMatch', () => {
  // Feature: F-NAV-01
  it('orders exact over prefix over word-prefix over substring', () => {
    assert.equal(scoreMatch('ds-12', 'DS-12'), MATCH_EXACT);
    assert.equal(scoreMatch('ds-1', 'DS-12'), MATCH_PREFIX);
    assert.equal(scoreMatch('plan', 'Reset the plan gate'), MATCH_WORD_PREFIX);
    assert.equal(scoreMatch('lan', 'Reset the plan gate'), MATCH_SUBSTRING);
    assert.equal(scoreMatch('zzz', 'Reset the plan gate'), NO_MATCH);
  });

  // Feature: F-NAV-01
  it('treats an empty query as no match', () => {
    assert.equal(scoreMatch('   ', 'Tasks'), NO_MATCH);
  });
});

describe('buildPaletteResults', () => {
  // Feature: F-NAV-01
  it('puts the exact task key first, then prefix, then word-prefix matches', () => {
    const results = buildPaletteResults({ query: 'DS-12', pages: PAGES, tasks: TASKS });
    assert.deepEqual(
      results.map((entry) => entry.id),
      ['task:2', 'task:1', 'task:3', 'ask-agent'],
    );
  });

  // Feature: F-NAV-01
  it('keeps input order for equal scores (pages before tasks)', () => {
    const results = buildPaletteResults({ query: 'set', pages: PAGES, tasks: TASKS });
    // "Settings" (page, prefix) beats "Fix settings form" (word-prefix) and
    // "Reset the plan gate" (substring).
    assert.deepEqual(
      results.map((entry) => entry.id),
      ['page:/settings', 'task:2', 'task:1', 'ask-agent'],
    );
    const again = buildPaletteResults({ query: 'set', pages: PAGES, tasks: TASKS });
    assert.deepEqual(again, results);
  });

  // Feature: F-NAV-01
  it('returns every page, no tasks, and the bare Ask Agent row for an empty query', () => {
    const results = buildPaletteResults({ query: '  ', pages: PAGES, tasks: TASKS });
    assert.deepEqual(
      results.map((entry) => entry.kind),
      ['page', 'page', 'page', 'page', 'ask-agent'],
    );
  });

  // Feature: F-NAV-01
  it('caps ranked rows at the limit but still appends Ask Agent', () => {
    const results = buildPaletteResults({ query: 'ds', pages: PAGES, tasks: TASKS, limit: 1 });
    assert.equal(results.length, 2);
    assert.equal(results[1].kind, 'ask-agent');
  });

  // Feature: F-NAV-05
  it('always ends with exactly one Ask Agent row carrying the trimmed query', () => {
    for (const query of ['tasks', 'nothing matches this', 'DS-12']) {
      const results = buildPaletteResults({ query: `  ${query} `, pages: PAGES, tasks: TASKS });
      const last = results[results.length - 1];
      assert.equal(last.kind, 'ask-agent');
      assert.equal(results.filter((entry) => entry.kind === 'ask-agent').length, 1);
      if (last.kind === 'ask-agent') {
        assert.equal(last.query, query);
        assert.equal(last.label, `Ask Agent: ${query}`);
      }
    }
  });

  // Feature: F-NAV-05
  it('offers only the Ask Agent row when nothing matches', () => {
    const results = buildPaletteResults({ query: 'why is my build red', pages: PAGES, tasks: TASKS });
    assert.deepEqual(results.map((entry) => entry.kind), ['ask-agent']);
  });

  // Feature: F-NAV-01
  it('links tasks to their detail page', () => {
    const [first] = buildPaletteResults({ query: 'OPS-7', pages: PAGES, tasks: TASKS });
    assert.equal(first.kind, 'task');
    if (first.kind === 'task') assert.equal(first.href, '/tasks/3');
  });
});

describe('moveSelection', () => {
  // Feature: F-NAV-01
  it('wraps at both ends and survives an empty list', () => {
    assert.equal(moveSelection(2, 1, 3), 0);
    assert.equal(moveSelection(0, -1, 3), 2);
    assert.equal(moveSelection(0, 1, 0), 0);
  });
});

const ACTIONS: PaletteAction[] = [
  { id: 'new-task', label: 'New Task', keywords: 'create' },
  { id: 'queue', label: 'Pause queue', keywords: 'queue worker' },
  { id: 'theme', label: 'Switch to dark mode', keywords: 'theme toggle appearance' },
];

describe('term matching', () => {
  // Feature: F-NAV-06
  it('finds a task when every typed word appears somewhere in its row', () => {
    const tasks: PaletteTask[] = [
      { id: 9, task_key: 'WEB-3', title: 'Fix the login redirect', repo_name: 'dashboard', labels: ['auth'] },
      { id: 10, task_key: 'WEB-4', title: 'Login page copy' },
    ];
    const results = buildPaletteResults({ query: 'fix login', pages: PAGES, tasks });
    assert.deepEqual(results.map((entry) => entry.id), ['task:9', 'ask-agent']);
    const byRepo = buildPaletteResults({ query: 'dashboard auth', pages: [], tasks });
    assert.deepEqual(byRepo.map((entry) => entry.id), ['task:9', 'ask-agent']);
  });

  // Feature: F-NAV-06
  it('ranks a term match below any direct key or title match', () => {
    const tasks: PaletteTask[] = [
      { id: 1, task_key: 'A-1', title: 'queue stuck', repo_name: 'web' },
      { id: 2, task_key: 'A-2', title: 'Web queue', repo_name: null },
    ];
    const results = buildPaletteResults({ query: 'web queue', pages: [], tasks });
    assert.deepEqual(results.map((entry) => entry.id), ['task:2', 'task:1', 'ask-agent']);
    assert.ok(MATCH_ALL_TERMS < MATCH_SUBSTRING && MATCH_ALL_TERMS > NO_MATCH);
  });

  // Feature: F-NAV-06
  it('matches every part case-insensitively and treats an empty query as a match', () => {
    assert.equal(matchesAllTerms(['Pause queue', 'worker'], 'QUEUE work'), true);
    assert.equal(matchesAllTerms(['Pause queue', null], 'queue theme'), false);
    assert.equal(matchesAllTerms(['anything'], '   '), true);
  });
});

describe('repos and templates', () => {
  // Feature: F-NAV-07
  it('lists matching repos and templates after pages and tasks of equal strength', () => {
    const results = buildPaletteResults({
      query: 'web',
      pages: PAGES,
      tasks: [{ id: 4, task_key: 'WEB-1', title: 'x' }],
      repos: [{ id: 7, name: 'web' }, { id: 8, name: 'api' }],
      templates: [{ id: 3, name: 'Web bugfix' }],
    });
    assert.deepEqual(results.map((entry) => entry.id), ['repo:7', 'task:4', 'template:3', 'ask-agent']);
  });

  // Feature: F-NAV-07
  it('links a repo to its page and a template to the templates list', () => {
    const results = buildPaletteResults({
      query: 'billing',
      pages: [],
      tasks: [],
      repos: [{ id: 5, name: 'billing' }],
      templates: [{ id: 6, name: 'billing hotfix' }],
    });
    const repo = results.find((entry) => entry.kind === 'repo');
    const template = results.find((entry) => entry.kind === 'template');
    assert.ok(repo && repo.kind === 'repo' && repo.href === '/repos/5');
    assert.ok(template && template.kind === 'template' && template.href === '/templates');
  });

  // Feature: F-NAV-07
  it('shows no repos or templates for an empty query', () => {
    const results = buildPaletteResults({
      query: '',
      pages: [],
      tasks: [],
      repos: [{ id: 5, name: 'billing' }],
      templates: [{ id: 6, name: 'billing hotfix' }],
    });
    assert.deepEqual(results.map((entry) => entry.kind), ['ask-agent']);
  });
});

describe('actions', () => {
  // Feature: F-NAV-08
  it('offers every action for an empty query, after the pages', () => {
    const results = buildPaletteResults({ query: '', pages: PAGES, tasks: TASKS, actions: ACTIONS });
    assert.deepEqual(
      results.map((entry) => entry.kind),
      ['page', 'page', 'page', 'page', 'action', 'action', 'action', 'ask-agent'],
    );
  });

  // Feature: F-NAV-08
  it('filters actions by label and keywords, and the word "action" lists them all', () => {
    assert.deepEqual(filterActions(ACTIONS, 'queue').map((a) => a.id), ['queue']);
    assert.deepEqual(filterActions(ACTIONS, 'appearance').map((a) => a.id), ['theme']);
    assert.deepEqual(filterActions(ACTIONS, 'action').map((a) => a.id), ['new-task', 'queue', 'theme']);
    assert.deepEqual(filterActions(ACTIONS, 'nothing here'), []);
  });

  // Feature: F-NAV-08
  it('keeps actions out of the ranked limit and before the Ask Agent row', () => {
    const results = buildPaletteResults({ query: 'task', pages: PAGES, tasks: TASKS, actions: ACTIONS, limit: 1 });
    assert.deepEqual(results.map((entry) => entry.id), ['page:/tasks', 'action:new-task', 'ask-agent']);
    const action = results[1];
    assert.ok(action.kind === 'action' && action.actionId === 'new-task');
  });
});

describe('Ask Agent row', () => {
  // Feature: F-NAV-09
  it('says "Ask Agent…" and carries no text when nothing was typed', () => {
    assert.deepEqual(askAgentEntry('   '), { kind: 'ask-agent', id: 'ask-agent', label: 'Ask Agent…', query: '' });
    assert.deepEqual(askAgentEntry('  why is DS-12 stuck? '), {
      kind: 'ask-agent',
      id: 'ask-agent',
      label: 'Ask Agent: why is DS-12 stuck?',
      query: 'why is DS-12 stuck?',
    });
  });
});
