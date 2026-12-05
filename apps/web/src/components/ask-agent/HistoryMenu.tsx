'use client';

/**
 * The Ask Agent toolbar's saved-conversations menu: open, rename or delete a
 * recent conversation, start a new one, and export the one on screen as
 * Markdown.
 *
 * A thin view over `lib/ask-agent-history.ts`: it renders what it is given and
 * reports back to the panel, which owns the store. Nothing here touches
 * storage or the network, so it keeps working when Postgres (or the worker)
 * is down — history is browser-local by design.
 *
 * Open state is controlled by the panel so `/history` can open it too.
 */

import React, { useState } from 'react';
import { CButton, CDropdown, CDropdownMenu, CDropdownToggle, CFormInput } from '@coreui/react-pro';
import CIcon from '@coreui/icons-react';
import { cilCloudDownload, cilHistory, cilPencil, cilPlus, cilTrash } from '@coreui/icons';
import type { StoredConversation } from '@/lib/ask-agent-history';
import { useEscapeToClose } from '@/lib/use-escape';

function relativeTime(timestamp: number, now: number): string {
  const minutes = Math.round((now - timestamp) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return new Date(timestamp).toLocaleDateString();
}

export function HistoryMenu({
  conversations,
  currentId,
  canExport,
  open,
  onOpenChange,
  onOpen,
  onRename,
  onDelete,
  onNewChat,
  onExport,
}: {
  conversations: readonly StoredConversation[];
  currentId: string;
  canExport: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onOpen: (id: string) => void;
  onRename: (id: string, title: string) => void;
  onDelete: (id: string) => void;
  onNewChat: () => void;
  onExport: () => void;
}) {
  const [renaming, setRenaming] = useState<{ id: string; title: string } | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const now = Date.now();

  const close = () => {
    onOpenChange(false);
    setRenaming(null);
    setConfirmDeleteId(null);
  };
  // One Escape backs out of a rename or a delete confirmation first, then
  // closes this menu — never the whole drawer behind it.
  useEscapeToClose(open, () => {
    if (renaming) setRenaming(null);
    else if (confirmDeleteId) setConfirmDeleteId(null);
    else close();
  });

  const commitRename = () => {
    if (renaming) onRename(renaming.id, renaming.title);
    setRenaming(null);
  };

  return (
    <CDropdown autoClose="outside" visible={open} onShow={() => onOpenChange(true)} onHide={close} alignment="end">
      <CDropdownToggle
        color="secondary"
        variant="ghost"
        size="sm"
        caret={false}
        title="Saved conversations (/history)"
        aria-label="Saved conversations"
      >
        <CIcon icon={cilHistory} />
      </CDropdownToggle>
      <CDropdownMenu style={{ minWidth: 300, maxWidth: 380, maxHeight: 420, overflowY: 'auto' }}>
        <div className="d-flex gap-1 px-2 pb-2 border-bottom">
          <CButton
            size="sm"
            color="secondary"
            variant="ghost"
            onClick={() => {
              close();
              onNewChat();
            }}
          >
            <CIcon icon={cilPlus} className="me-1" />
            New chat
          </CButton>
          <CButton
            size="sm"
            color="secondary"
            variant="ghost"
            className="ms-auto"
            disabled={!canExport}
            onClick={() => {
              close();
              onExport();
            }}
            title="Download this conversation as Markdown (/export)"
          >
            <CIcon icon={cilCloudDownload} className="me-1" />
            Export → Markdown
          </CButton>
        </div>
        {conversations.length === 0 ? (
          <div className="px-3 py-2 small text-body-tertiary">
            No saved conversations yet. Each answered turn is kept here, in this browser only.
          </div>
        ) : (
          <ul className="list-unstyled mb-0">
            {conversations.map((c) => (
              <li
                key={c.id}
                className={`d-flex align-items-center gap-1 px-2 py-1 ${c.id === currentId ? 'bg-body-tertiary' : ''}`}
              >
                {renaming?.id === c.id ? (
                  <form
                    className="flex-grow-1"
                    onSubmit={(e) => {
                      e.preventDefault();
                      commitRename();
                    }}
                  >
                    <CFormInput
                      size="sm"
                      autoFocus
                      value={renaming.title}
                      aria-label="Conversation title"
                      onChange={(e) => setRenaming({ id: c.id, title: e.target.value })}
                      onBlur={commitRename}
                    />
                  </form>
                ) : (
                  <button
                    type="button"
                    className="btn btn-sm btn-link text-start text-decoration-none text-body flex-grow-1 p-0 text-truncate"
                    style={{ minWidth: 0 }}
                    title={c.title}
                    onClick={() => {
                      close();
                      onOpen(c.id);
                    }}
                  >
                    <div className="text-truncate small">{c.title}</div>
                    <div className="text-body-tertiary" style={{ fontSize: '0.72rem' }}>
                      {relativeTime(c.updatedAt, now)} · {c.messages.length} messages
                    </div>
                  </button>
                )}
                {confirmDeleteId === c.id ? (
                  <>
                    <CButton
                      size="sm"
                      color="danger"
                      variant="ghost"
                      onClick={() => {
                        setConfirmDeleteId(null);
                        onDelete(c.id);
                      }}
                    >
                      Delete
                    </CButton>
                    <CButton size="sm" color="secondary" variant="ghost" onClick={() => setConfirmDeleteId(null)}>
                      Keep
                    </CButton>
                  </>
                ) : (
                  renaming?.id !== c.id && (
                    <>
                      <CButton
                        size="sm"
                        color="secondary"
                        variant="ghost"
                        title="Rename"
                        aria-label={`Rename ${c.title}`}
                        // Keep focus off the button so an open rename field does not blur first.
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => setRenaming({ id: c.id, title: c.title })}
                      >
                        <CIcon icon={cilPencil} size="sm" />
                      </CButton>
                      <CButton
                        size="sm"
                        color="danger"
                        variant="ghost"
                        title="Delete"
                        aria-label={`Delete ${c.title}`}
                        onClick={() => setConfirmDeleteId(c.id)}
                      >
                        <CIcon icon={cilTrash} size="sm" />
                      </CButton>
                    </>
                  )
                )}
              </li>
            ))}
          </ul>
        )}
      </CDropdownMenu>
    </CDropdown>
  );
}
