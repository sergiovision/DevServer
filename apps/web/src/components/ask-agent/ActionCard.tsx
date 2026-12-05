'use client';

/**
 * A proposal the Ask Agent engine made: nothing has happened yet. Run
 * approves it as proposed, Reject tells the agent no; both go through
 * `POST /api/assistant/actions/[id]/decide` and the outcome streams back into
 * the transcript. The argument preview is masked and capped
 * (`lib/ask-agent-actions.ts`), so a credential in a proposal is not shown.
 */

import React, { useMemo } from 'react';
import { CBadge, CButton } from '@coreui/react-pro';
import CIcon from '@coreui/icons-react';
import { cilBan, cilCheckAlt } from '@coreui/icons';
import { RISK_COLOR, actionCardState, actionLabel, actionPreview } from '@/lib/ask-agent-actions';
import type { ConversationAction } from '@/lib/ask-agent-history';

export type DecideHandler = (action: ConversationAction, decision: 'approve' | 'reject') => void;

const STATE_NOTE: Record<ReturnType<typeof actionCardState>, string> = {
  open: 'needs your approval',
  approved: '',
  rejected: '',
  stale: 'from a saved conversation',
};

export function ActionCard({
  action,
  busy,
  onDecide,
}: {
  action: ConversationAction;
  /** A turn is streaming: deciding now would start a second one. */
  busy: boolean;
  onDecide: DecideHandler;
}) {
  const preview = useMemo(() => actionPreview(action.params), [action.params]);
  const state = actionCardState(action);

  return (
    <div
      className="mt-2 rounded p-2"
      style={{ border: '1px solid var(--cui-border-color)', background: 'var(--cui-body-bg)' }}
    >
      <div className="d-flex align-items-center gap-2 mb-1 flex-wrap">
        <span className="fw-semibold small">{actionLabel(action.kind)}</span>
        <CBadge color={RISK_COLOR[action.risk] ?? 'secondary'} shape="rounded-pill" className="fw-normal">
          {action.risk} risk
        </CBadge>
        {STATE_NOTE[state] && <small className="text-body-secondary">{STATE_NOTE[state]}</small>}
      </div>
      <div className="small mb-2">{action.summary}</div>
      {preview && (
        <pre
          className="small mb-2 p-1 rounded"
          style={{ background: 'var(--cui-tertiary-bg)', fontSize: '0.75rem', overflowX: 'auto', maxHeight: 220 }}
        >
          {preview}
        </pre>
      )}
      {state === 'approved' && <small className="text-body-secondary">Approved — running…</small>}
      {state === 'rejected' && <small className="text-body-secondary">Rejected.</small>}
      {state === 'stale' && (
        // Pending actions live in the worker's memory; after a reload this one
        // can no longer be approved — ask again to get a fresh proposal.
        <small className="text-body-tertiary">This proposal is no longer open. Ask again to get a fresh one.</small>
      )}
      {state === 'open' && (
        <div className="d-flex gap-2">
          <CButton size="sm" color="success" disabled={busy} onClick={() => onDecide(action, 'approve')}>
            <CIcon icon={cilCheckAlt} className="me-1" />
            Run
          </CButton>
          <CButton size="sm" color="danger" variant="outline" disabled={busy} onClick={() => onDecide(action, 'reject')}>
            <CIcon icon={cilBan} className="me-1" />
            Reject
          </CButton>
        </div>
      )}
    </div>
  );
}
