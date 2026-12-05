'use client';

/**
 * ⌘/Ctrl+K command palette: jump to any page, find a task, repo or template,
 * run a shell action (new task, theme, pause/resume the queue, shortcut list),
 * or hand the query to Ask Agent (always the last row). Also owns the other
 * global shortcuts that are not Ask Agent's — `?` (shortcut list) and `N`
 * (new task) — so every binding in `lib/shortcuts.ts` has exactly one handler.
 *
 * Built on CoreUI `CModal` rather than a palette library (cmdk is not
 * installed): no extra dependency, it inherits the existing CoreUI theme and
 * dark mode, and it brings a focus trap and Escape-to-close for free. Ranking
 * is the pure `lib/command-palette.ts`; this component only renders and routes.
 *
 * Mount once, inside AssistantProvider (AppShell does both).
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { CBadge, CModal, CModalBody } from '@coreui/react-pro';
import CIcon from '@coreui/icons-react';
import {
  cilCommentSquare,
  cilCopy,
  cilKeyboard,
  cilMediaPause,
  cilMediaPlay,
  cilMoon,
  cilPlus,
  cilSearch,
  cilStorage,
  cilSun,
  cilTask,
} from '@coreui/icons';
import { api } from '@/lib/api-client';
import { useAsyncAction, useResource } from '@/lib/use-async';
import { useShortcuts } from '@/lib/use-shortcuts';
import { NAV_ITEMS, type NavIcon } from '@/lib/nav-items';
import {
  buildPaletteResults,
  moveSelection,
  type PaletteAction,
  type PaletteEntry,
  type PaletteNamed,
  type PaletteTask,
} from '@/lib/command-palette';
import { useAssistantContext } from './AssistantProvider';
import { useNotification } from './NotificationProvider';
import { useTheme } from './ThemeProvider';
import { ShortcutHelp } from './ShortcutHelp';

/**
 * `/api/tasks` defaults to 100 rows ordered by priority then recency; ask for
 * more so older tasks are still findable by key. Filtering is client-side.
 */
const TASK_SEARCH_URL = '/api/tasks?limit=500';

/**
 * The modal's focus trap restores focus to its previously focused element as
 * its close transition starts (CoreUI default 150ms). Opening Ask Agent or the
 * shortcut list after that keeps their focus instead of losing it to the
 * dying modal.
 */
const HANDOFF_MS = 200;

const STATUS_COLOR: Record<string, string> = {
  running: 'primary',
  verifying: 'info',
  blocked: 'warning',
  failed: 'danger',
  test: 'success',
  done: 'success',
};

const KIND_HINT: Partial<Record<PaletteEntry['kind'], string>> = {
  page: 'Page',
  repo: 'Repo',
  template: 'Template',
  action: 'Action',
};

interface PaletteLists {
  tasks: PaletteTask[];
  repos: PaletteNamed[];
  templates: PaletteNamed[];
  /** null when the queue state could not be read: no pause/resume row. */
  paused: boolean | null;
}

/** A settled request's value, or `fallback` when it failed. */
function settled<T>(result: PromiseSettledResult<T>, fallback: T): T {
  return result.status === 'fulfilled' && result.value != null ? result.value : fallback;
}

function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

export function CommandPalette() {
  const router = useRouter();
  const pathname = usePathname();
  const { openAskAgent } = useAssistantContext();
  const { theme, toggleTheme } = useTheme();
  const { notify } = useNotification();
  const [open, setOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLUListElement | null>(null);

  // Everything the palette searches, read each time it opens. Each list fails
  // on its own: a database hiccup on templates costs that section only.
  const lists = useResource<PaletteLists>(
    async (signal) => {
      const [tasks, repos, templates, queue] = await Promise.allSettled([
        api.get<unknown>(TASK_SEARCH_URL, { signal }),
        api.get<unknown>('/api/repos', { signal }),
        api.get<unknown>('/api/templates', { signal }),
        api.get<{ paused?: number } | null>('/api/queue', { signal }),
      ]);
      const queueState = settled(queue, null);
      return {
        tasks: asArray<PaletteTask>(settled(tasks, [])),
        repos: asArray<PaletteNamed>(settled(repos, [])),
        templates: asArray<PaletteNamed>(settled(templates, [])),
        paused: queueState ? Boolean(queueState.paused) : null,
      };
    },
    [open],
    { enabled: open, reloadOnRestore: false },
  );

  const queueAction = useAsyncAction(async (pause: boolean) => {
    await api.post('/api/queue/pause', { action: pause ? 'pause' : 'resume' });
    // The palette that asked is already closed, so success is said here.
    notify(pause ? 'Queue paused — running tasks finish, nothing new starts.' : 'Queue resumed.', 'info');
  });

  const paused = lists.data?.paused ?? null;
  const actions = useMemo<PaletteAction[]>(
    () => [
      { id: 'new-task', label: 'New Task', keywords: 'create' },
      {
        id: 'theme',
        label: theme === 'light' ? 'Switch to dark mode' : 'Switch to light mode',
        keywords: 'theme toggle appearance',
      },
      ...(paused === null
        ? []
        : [{ id: 'queue', label: paused ? 'Resume queue' : 'Pause queue', keywords: 'queue worker' }]),
      { id: 'shortcuts', label: 'Keyboard shortcuts', keywords: 'help keys' },
    ],
    [theme, paused],
  );

  const results = useMemo(
    () =>
      buildPaletteResults({
        query,
        pages: NAV_ITEMS,
        tasks: lists.data?.tasks ?? [],
        repos: lists.data?.repos ?? [],
        templates: lists.data?.templates ?? [],
        actions,
      }),
    [query, lists.data, actions],
  );

  const disabled = pathname === '/setup';

  useShortcuts(
    disabled
      ? {}
      : {
          'open-command-palette': () => {
            setHelpOpen(false);
            setOpen((value) => !value);
          },
          'show-shortcuts': () => setHelpOpen((value) => !value),
          'new-task': () => router.push('/tasks/new'),
        },
  );

  // A fresh palette every time: stale text from the last search is noise.
  useEffect(() => {
    if (!open) return;
    setQuery('');
    setSelected(0);
  }, [open]);

  useEffect(() => {
    setSelected(0);
  }, [query]);

  // Keep the highlighted row in view while arrowing through a long list.
  useEffect(() => {
    listRef.current
      ?.querySelector<HTMLElement>(`[data-index="${selected}"]`)
      ?.scrollIntoView({ block: 'nearest' });
  }, [selected]);

  const close = useCallback(() => setOpen(false), []);

  /** Close the palette, then act once its focus trap has let go. */
  const afterClose = useCallback((action: () => void) => {
    setOpen(false);
    window.setTimeout(action, HANDOFF_MS);
  }, []);

  const confirmQueueToggle = useCallback(() => {
    if (paused === null) return;
    const ok = window.confirm(
      paused
        ? 'Resume the queue? Queued tasks start running again.'
        : 'Pause the queue? Running tasks finish; nothing new starts until you resume.',
    );
    if (ok) void queueAction.run(!paused);
  }, [paused, queueAction]);

  const runAction = useCallback(
    (actionId: string) => {
      switch (actionId) {
        case 'new-task':
          setOpen(false);
          router.push('/tasks/new');
          return;
        case 'theme':
          setOpen(false);
          toggleTheme();
          return;
        case 'queue':
          afterClose(confirmQueueToggle);
          return;
        case 'shortcuts':
          afterClose(() => setHelpOpen(true));
          return;
      }
    },
    [router, toggleTheme, afterClose, confirmQueueToggle],
  );

  const activate = useCallback(
    (entry: PaletteEntry | undefined) => {
      if (!entry) return;
      if (entry.kind === 'ask-agent') {
        afterClose(() => openAskAgent(entry.query || undefined));
        return;
      }
      if (entry.kind === 'action') {
        runAction(entry.actionId);
        return;
      }
      setOpen(false);
      router.push(entry.href);
    },
    [afterClose, openAskAgent, runAction, router],
  );

  const onInputKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      setSelected((current) =>
        moveSelection(current, event.key === 'ArrowDown' ? 1 : -1, results.length),
      );
    } else if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
      event.preventDefault();
      activate(results[selected]);
    } else if (event.key === '?' && query === '') {
      // `?` on an empty search is the shortcut list, as the footer says; once
      // something is typed it is just a character.
      event.preventDefault();
      afterClose(() => setHelpOpen(true));
    }
  };

  if (disabled) return null;

  return (
    <>
      <CModal
        visible={open}
        onClose={close}
        onShow={() => inputRef.current?.focus()}
        alignment="top"
        size="lg"
        aria-label="Command palette"
        className="command-palette"
      >
        <CModalBody className="p-0">
          <div className="d-flex align-items-center gap-2 px-3 py-2 border-bottom">
            <CIcon icon={cilSearch} className="text-body-secondary" />
            <input
              ref={inputRef}
              autoFocus
              type="text"
              className="form-control border-0 shadow-none px-0"
              placeholder="Go to a page, find a task, repo or template, or ask the agent…"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={onInputKeyDown}
              role="combobox"
              aria-expanded="true"
              aria-controls="command-palette-results"
              aria-activedescendant={results[selected] ? `command-palette-${selected}` : undefined}
              aria-autocomplete="list"
            />
            <kbd className="small text-nowrap">Esc</kbd>
          </div>
          <ul
            ref={listRef}
            id="command-palette-results"
            role="listbox"
            className="list-unstyled mb-0 py-1 overflow-auto"
            style={{ maxHeight: '60vh' }}
          >
            {results.map((entry, index) => (
              <li
                key={entry.id}
                id={`command-palette-${index}`}
                data-index={index}
                role="option"
                aria-selected={index === selected}
                className={`d-flex align-items-center gap-2 px-3 py-2 ${
                  index === selected ? 'bg-body-secondary' : ''
                }`}
                style={{ cursor: 'pointer' }}
                onMouseMove={() => setSelected(index)}
                // mousedown, not click: keeps focus in the input until we act.
                onMouseDown={(event) => {
                  event.preventDefault();
                  activate(entry);
                }}
              >
                <CIcon icon={entryIcon(entry, theme, paused)} className="text-body-secondary flex-shrink-0" />
                <span className="text-truncate flex-grow-1">{entry.label}</span>
                {entry.kind === 'task' && entry.status && (
                  <CBadge color={STATUS_COLOR[entry.status] ?? 'secondary'}>{entry.status}</CBadge>
                )}
                {KIND_HINT[entry.kind] && <small className="text-body-secondary">{KIND_HINT[entry.kind]}</small>}
              </li>
            ))}
          </ul>
          <div className="px-3 py-2 border-top small text-body-secondary d-flex gap-3">
            <span>
              <kbd>↑</kbd> <kbd>↓</kbd> to move
            </span>
            <span>
              <kbd>Enter</kbd> to open
            </span>
            <span>
              <kbd>?</kbd> all shortcuts
            </span>
            {lists.loading && <span className="ms-auto">Loading…</span>}
          </div>
        </CModalBody>
      </CModal>
      <ShortcutHelp visible={helpOpen} onClose={() => setHelpOpen(false)} />
    </>
  );
}

const ACTION_ICONS: Record<string, NavIcon> = {
  'new-task': cilPlus,
  shortcuts: cilKeyboard,
};

function entryIcon(entry: PaletteEntry, theme: 'light' | 'dark', paused: boolean | null): NavIcon {
  switch (entry.kind) {
    case 'ask-agent':
      return cilCommentSquare;
    case 'task':
      return cilTask;
    case 'repo':
      return cilStorage;
    case 'template':
      return cilCopy;
    case 'action':
      if (entry.actionId === 'theme') return theme === 'light' ? cilMoon : cilSun;
      if (entry.actionId === 'queue') return paused ? cilMediaPlay : cilMediaPause;
      return ACTION_ICONS[entry.actionId] ?? cilSearch;
    case 'page':
      return NAV_ITEMS.find((item) => item.href === entry.href)?.icon ?? cilSearch;
  }
}
