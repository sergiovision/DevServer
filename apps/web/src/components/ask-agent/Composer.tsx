'use client';

/**
 * The Ask Agent composer: the input box, its `/` command menu and `@` mention
 * picker, prompt recall, and the Send / Stop / Edit-and-resend buttons.
 *
 * Enter sends and Shift+Enter is a newline (a touch device keeps Enter as a
 * newline; ⌘/Ctrl+Enter always sends). The operator may type the next
 * question while an answer streams — Enter then does nothing until it ends.
 * ↑ recalls sent prompts from a browser-local ring that survives reloads.
 * Every decision lives in `lib/ask-agent-composer.ts`; this file only wires
 * them to the DOM.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CBadge, CButton, CFormTextarea, CSpinner } from '@coreui/react-pro';
import CIcon from '@coreui/icons-react';
import { cilActionUndo } from '@coreui/icons';
import { api } from '@/lib/api-client';
import { useResource } from '@/lib/use-async';
import { moveSelection } from '@/lib/command-palette';
import { browserStorage } from '@/lib/ask-agent-history';
import {
  IDLE_RECALL,
  MENTION_SOURCES,
  applyPick,
  decideComposerKey,
  filterSlashCommands,
  loadPromptHistory,
  mentionCandidates,
  mentionPickerItems,
  mentionQuery,
  pushPrompt,
  recallList,
  recallNext,
  recallPrevious,
  savePromptHistory,
  slashQuery,
  type MentionLists,
  type PickerItem,
  type PromptRecallState,
  type SlashCommandName,
} from '@/lib/ask-agent-composer';

const MAX_TEXTAREA_PX = 160;

const EMPTY_LISTS: MentionLists = { tasks: [], repos: [], ideas: [] };

function settledArray<T>(result: PromiseSettledResult<unknown>): T[] {
  return result.status === 'fulfilled' && Array.isArray(result.value) ? (result.value as T[]) : [];
}

/** True on a touch-primary device, kept current if the pointer changes. */
function useCoarsePointer(): boolean {
  const [coarse, setCoarse] = useState(false);
  useEffect(() => {
    const query = window.matchMedia?.('(pointer: coarse)');
    if (!query) return;
    setCoarse(query.matches);
    const onChange = (e: MediaQueryListEvent) => setCoarse(e.matches);
    query.addEventListener?.('change', onChange);
    return () => query.removeEventListener?.('change', onChange);
  }, []);
  return coarse;
}

export function Composer({
  value,
  onChange,
  busy,
  onSend,
  onCommand,
  onStop,
  onEditAndResend,
  transcriptPrompts,
  textareaRef,
  footerLabel,
  footerTitle,
}: {
  value: string;
  onChange: (value: string) => void;
  busy: boolean;
  /** Route the text: a typed slash command or a question. */
  onSend: (text: string) => void;
  /** A command picked from the `/` menu. */
  onCommand: (command: SlashCommandName) => void;
  onStop: () => void;
  /** Present only while the last turn is a stopped answer. */
  onEditAndResend?: () => void;
  /** This conversation's prompts, oldest first, for ↑ recall. */
  transcriptPrompts: readonly string[];
  textareaRef: React.RefObject<HTMLTextAreaElement | null>;
  footerLabel: string;
  footerTitle?: string;
}) {
  const coarsePointer = useCoarsePointer();
  const [caret, setCaret] = useState(0);
  const [menuIndex, setMenuIndex] = useState(0);
  const [slashDismissed, setSlashDismissed] = useState(false);
  // The mention the operator closed with Esc (or just picked); it stays shut
  // until the typed text changes.
  const [mentionDismissed, setMentionDismissed] = useState<string | null>(null);
  const [ring, setRing] = useState<string[]>([]);
  const recallRef = useRef<PromptRecallState>(IDLE_RECALL);

  useEffect(() => {
    setRing(loadPromptHistory(browserStorage()));
  }, []);

  // Grow with the text up to a cap, including programmatic changes (recall,
  // a prefilled question, the box clearing after a send).
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(MAX_TEXTAREA_PX, el.scrollHeight)}px`;
  }, [value, textareaRef]);

  // ── menus ────────────────────────────────────────────────────────────────
  const slash = slashQuery(value);
  const slashItems = slash === null || slashDismissed ? [] : filterSlashCommands(slash);
  const mention = slash === null ? mentionQuery(value, caret) : null;
  const mentionKey = mention ? `${mention.start}|${mention.kind ?? ''}|${mention.query}` : null;
  const wantMentions = mention !== null;

  // Each list fails on its own: with the database down the picker offers
  // whatever answered, and a typed mention still goes out unresolved.
  const lists = useResource<MentionLists>(
    async (signal) => {
      const [tasks, repos, ideas] = await Promise.allSettled([
        api.get<unknown>(MENTION_SOURCES.task, { signal }),
        api.get<unknown>(MENTION_SOURCES.repo, { signal }),
        api.get<unknown>(MENTION_SOURCES.idea, { signal }),
      ]);
      return {
        tasks: settledArray<MentionLists['tasks'][number]>(tasks),
        repos: settledArray<MentionLists['repos'][number]>(repos),
        ideas: settledArray<MentionLists['ideas'][number]>(ideas),
      };
    },
    [wantMentions],
    { enabled: wantMentions, reloadOnRestore: false },
  );
  const candidates = useMemo(() => mentionCandidates(lists.data ?? EMPTY_LISTS), [lists.data]);
  const mentionItems: PickerItem[] =
    mention && mentionKey !== mentionDismissed ? mentionPickerItems(candidates, mention) : [];

  const menu = slashItems.length > 0 ? 'slash' : mentionItems.length > 0 ? 'mention' : null;
  const menuLength = menu === 'slash' ? slashItems.length : mentionItems.length;
  const activeIndex = menu ? Math.min(menuIndex, menuLength - 1) : 0;

  const placeCaret = useCallback(
    (position: number) => {
      requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (!el) return;
        el.focus();
        el.setSelectionRange(position, position);
        setCaret(position);
      });
    },
    [textareaRef],
  );

  const pickMention = (item: PickerItem) => {
    if (!mention) return;
    const next = applyPick(value, { start: mention.start, end: mention.end }, item.insert);
    onChange(next.text);
    setMentionDismissed(mentionKey);
    placeCaret(next.caret);
  };

  const pickCommand = (command: SlashCommandName) => {
    setSlashDismissed(false);
    onCommand(command);
  };

  // ── send and recall ──────────────────────────────────────────────────────
  const send = () => {
    if (busy || !value.trim()) return;
    const next = pushPrompt(ring, value);
    setRing(next);
    savePromptHistory(browserStorage(), next);
    recallRef.current = IDLE_RECALL;
    onSend(value);
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    const el = event.currentTarget;
    const action = decideComposerKey({
      key: event.key,
      shiftKey: event.shiftKey,
      metaKey: event.metaKey,
      ctrlKey: event.ctrlKey,
      altKey: event.altKey,
      isComposing: event.nativeEvent.isComposing,
      value: el.value,
      selectionStart: el.selectionStart,
      selectionEnd: el.selectionEnd,
      slashMenuOpen: menu !== null,
      recalling: recallRef.current.index !== null,
      busy,
      coarsePointer,
    });
    switch (action) {
      case 'send':
        event.preventDefault();
        send();
        return;
      case 'ignore':
        event.preventDefault();
        return;
      case 'recall-previous':
      case 'recall-next': {
        event.preventDefault();
        const step = action === 'recall-previous' ? recallPrevious : recallNext;
        const result = step(recallList(ring, transcriptPrompts), recallRef.current, value);
        recallRef.current = result.state;
        onChange(result.value);
        placeCaret(result.value.length);
        return;
      }
      case 'menu-up':
      case 'menu-down':
        event.preventDefault();
        setMenuIndex(moveSelection(activeIndex, action === 'menu-up' ? -1 : 1, menuLength));
        return;
      case 'menu-select':
        event.preventDefault();
        if (menu === 'slash') pickCommand(slashItems[activeIndex].name);
        else if (mentionItems[activeIndex]) pickMention(mentionItems[activeIndex]);
        return;
      case 'menu-close':
        // Close the menu only; the drawer's window-level Esc must not fire.
        event.preventDefault();
        event.stopPropagation();
        if (menu === 'slash') setSlashDismissed(true);
        else setMentionDismissed(mentionKey);
        return;
      default:
        return;
    }
  };

  return (
    <footer className="border-top p-2 position-relative">
      {menu && (
        <div
          className="list-group position-absolute shadow-sm"
          style={{ bottom: '100%', left: 8, right: 8, zIndex: 10, maxHeight: 280, overflowY: 'auto' }}
          role="listbox"
          aria-label={menu === 'slash' ? 'Commands' : 'Mentions'}
        >
          {menu === 'slash'
            ? slashItems.map((command, index) => (
                <button
                  key={command.name}
                  type="button"
                  role="option"
                  aria-selected={index === activeIndex}
                  className={`list-group-item list-group-item-action py-1 small${index === activeIndex ? ' active' : ''}`}
                  // mousedown, not click: keep focus in the textarea.
                  onMouseDown={(e) => {
                    e.preventDefault();
                    pickCommand(command.name);
                  }}
                >
                  <code className={index === activeIndex ? 'text-reset' : ''}>/{command.name}</code>
                  <span className="ms-2">{command.description}</span>
                </button>
              ))
            : mentionItems.map((item, index) => (
                <button
                  key={item.id}
                  type="button"
                  role="option"
                  aria-selected={index === activeIndex}
                  className={`list-group-item list-group-item-action py-1 small d-flex align-items-baseline gap-2${
                    index === activeIndex ? ' active' : ''
                  }`}
                  onMouseEnter={() => setMenuIndex(index)}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    pickMention(item);
                  }}
                >
                  <code className={`text-nowrap${index === activeIndex ? ' text-reset' : ''}`}>{item.label}</code>
                  <span className="text-truncate flex-grow-1" style={{ minWidth: 0 }}>
                    {item.description}
                  </span>
                  <CBadge color="secondary" shape="rounded-pill" className="fw-normal">
                    {item.kind}
                  </CBadge>
                </button>
              ))}
          {menu === 'mention' && (
            <div className="list-group-item py-1 text-body-tertiary" style={{ fontSize: '0.72rem' }}>
              ↑/↓ move · Tab or Enter insert · Esc close
            </div>
          )}
        </div>
      )}
      <CFormTextarea
        ref={textareaRef}
        rows={2}
        value={value}
        placeholder="Ask about this page…  (Enter sends · Shift+Enter new line · / commands · @ mentions)"
        aria-label="Message"
        aria-autocomplete="list"
        aria-expanded={menu !== null}
        onChange={(e) => {
          recallRef.current = IDLE_RECALL;
          setSlashDismissed(false);
          setMenuIndex(0);
          setCaret(e.target.selectionStart ?? e.target.value.length);
          onChange(e.target.value);
        }}
        onSelect={(e) => setCaret(e.currentTarget.selectionStart ?? 0)}
        onKeyDown={onKeyDown}
      />
      <div className="d-flex align-items-center gap-2 mt-2">
        <small className="text-body-tertiary text-truncate" title={footerTitle}>
          {footerLabel}
        </small>
        <div className="ms-auto d-flex gap-2">
          {!busy && onEditAndResend && (
            <CButton
              size="sm"
              color="secondary"
              variant="ghost"
              onClick={onEditAndResend}
              title="Put the stopped prompt back in the box and drop the stopped answer"
            >
              <CIcon icon={cilActionUndo} className="me-1" />
              Edit and resend
            </CButton>
          )}
          {busy && (
            <CButton size="sm" color="danger" variant="outline" onClick={onStop}>
              Stop
            </CButton>
          )}
          <CButton size="sm" color="primary" disabled={busy || !value.trim()} onClick={send}>
            {busy ? <CSpinner size="sm" /> : 'Send'}
          </CButton>
        </div>
      </div>
    </footer>
  );
}
