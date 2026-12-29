'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import {
  CCard,
  CCardBody,
  CCardHeader,
  CAlert,
  CBadge,
  CButton,
  CTable,
  CTableHead,
  CTableRow,
  CTableHeaderCell,
  CTableBody,
  CTableDataCell,
  CFormLabel,
  CFormTextarea,
  CFormCheck,
  CFormSelect,
  CRow,
  CCol,
  CDropdown,
  CDropdownToggle,
  CDropdownMenu,
  CDropdownItem,
  CDropdownDivider,
  CTooltip,
} from '@coreui/react-pro';
import { AgentLog } from './AgentLog';
import { TaskLog } from './TaskLog';
import { MaxTurnsInput } from './MaxTurnsInput';
import { VendorModelPicker } from './VendorModelPicker';
import { PatchesPanel } from './PatchesPanel';
import { PlanCard } from './PlanCard';
import { Linkified, LinkList } from './Linkified';
import { TaskNotesPanel } from './TaskNotesPanel';
import { MessagesPanel } from './MessagesPanel';
import { PredictionCard } from './PredictionCard';
import { PostCompletionActionCard } from './PostCompletionActionSelect';
import { useAssistantPageContext } from './AssistantProvider';
import type { Task, TaskRun, TaskEvent, TaskStatus, GhostJobInfo, GitFlow, AgentVendor, ClaudeMode } from '@/lib/types';
import { STATUS_COLORS } from '@/lib/types';
import { resolveVendorModel, vendorLabel } from '@/lib/agent-vendors';
import { useAgentRegistry } from '@/lib/use-agent-registry';
import { api, errorMessage, isApiError } from '@/lib/api-client';
import { taskTypeEntry, taskTypeLabel, TASK_TYPE_BADGE } from '@/lib/task-types';
import {
  DESTRUCTIVE_TASK_ACTIONS,
  arrangeTaskActions,
  availableTaskActions,
  type TaskActionId,
} from '@/lib/task-actions';
import { formatTokenCount, type TaskTokens } from '@/lib/task-tokens';
import { taskPosture, type PostureTone } from '@/lib/task-posture';

// What the Fill Task call (`POST /api/tasks/generate`) may suggest.
type GeneratedTaskFields = Partial<
  Pick<Task, 'description' | 'acceptance' | 'claude_model' | 'max_turns' | 'claude_mode' | 'skip_verify'>
>;

const POSTURE_TONE_CLASS: Record<PostureTone, string> = {
  neutral: 'text-body-secondary',
  info: 'text-info-emphasis',
  warning: 'rounded-pill px-2 border border-warning-subtle bg-warning-subtle text-warning-emphasis',
};

/** How one action-bar entry looks and what it does; a link when `href` is set. */
interface ActionSpec {
  label: string;
  onClick?: () => void;
  href?: string;
  disabled?: boolean;
  title?: string;
}

interface TaskDetailProps {
  task: Task;
  runs: TaskRun[];
  events: TaskEvent[];
  tokens: TaskTokens;
  ghost?: GhostJobInfo | null;
}

export function TaskDetail({ task, runs, events, tokens, ghost }: TaskDetailProps) {
  const router = useRouter();
  const agentRegistry = useAgentRegistry();
  // A floating alias ("claude-opus-latest") is shown with the model it runs as today.
  const runsAsModel = resolveVendorModel(
    agentRegistry,
    task.agent_vendor ?? 'anthropic',
    task.claude_model ?? '',
  );

  // Tell the Ask Agent panel which task is on screen, so "why is this stuck?"
  // is answered about this one rather than in the abstract. The repo id also
  // scopes the assistant's code/doc search to the right repository.
  useAssistantPageContext(
    {
      kind: 'task',
      id: task.id,
      key: task.task_key,
      status: task.status,
      name: task.title,
    },
    'Task detail',
    task.repo_id ?? null,
  );

  // Description / acceptance editable state
  const [description, setDescription] = useState(task.description ?? '');
  // Clean acceptance criteria from JSON formatting if present
  const cleanAcceptance = (acceptance: string | null): string => {
    if (!acceptance) return '';
    // Remove JSON brackets and quotes if the content is wrapped in {"..."}
    const trimmed = acceptance.trim();
    if (trimmed.startsWith('{"') && trimmed.endsWith('"}')) {
      return trimmed.slice(2, -2);
    }
    return trimmed;
  };
  const [acceptance, setAcceptance] = useState(cleanAcceptance(task.acceptance));
  const [descSaving, setDescSaving] = useState(false);
  const [descError, setDescError] = useState('');
  const [descSaved, setDescSaved] = useState(false);

  const handleSaveDesc = useCallback(async () => {
    setDescSaving(true);
    setDescError('');
    setDescSaved(false);
    try {
      await api.patch(`/api/tasks/${task.id}`, {
        description: description || null,
        acceptance: acceptance || null,
      });
      setDescSaved(true);
      router.refresh();
    } catch (err: unknown) {
      setDescError(errorMessage(err, 'Save failed'));
    } finally {
      setDescSaving(false);
    }
  }, [task.id, description, acceptance, router]);

  // Agent settings local edit state
  const [agentMaxTurns, setAgentMaxTurns] = useState<number | null>(task.max_turns ?? 50);
  const [agentVendor, setAgentVendor] = useState<AgentVendor>((task.agent_vendor ?? 'anthropic') as AgentVendor);
  const [agentModel, setAgentModel] = useState<string>(task.claude_model ?? '');
  const [agentBilling, setAgentBilling] = useState<ClaudeMode>((task.claude_mode ?? 'max') as ClaudeMode);
  // Local repos never push — only 'patch' and 'untracked' git flows apply.
  const isLocalRepo = task.repo_provider === 'local';
  const typeEntry = taskTypeEntry(task.task_type);
  const [agentGitFlow, setAgentGitFlow] = useState<GitFlow>(() => {
    const flow = (task.git_flow ?? 'untracked') as GitFlow;
    if (isLocalRepo && flow !== 'patch' && flow !== 'untracked') return 'patch';
    return flow;
  });
  const [backupVendor, setBackupVendor] = useState<AgentVendor>((task.backup_vendor ?? 'anthropic') as AgentVendor);
  const [backupModel, setBackupModel] = useState<string>(task.backup_model ?? '');
  const [agentSaving, setAgentSaving] = useState(false);
  const [agentError, setAgentError] = useState('');
  const [agentSaved, setAgentSaved] = useState(false);

  const handleSaveAgent = useCallback(async () => {
    setAgentSaving(true);
    setAgentError('');
    setAgentSaved(false);
    try {
      await api.patch(`/api/tasks/${task.id}`, {
        max_turns: agentMaxTurns,
        agent_vendor: agentVendor,
        claude_model: agentModel.trim() || null,
        claude_mode: agentBilling,
        git_flow: agentGitFlow,
        backup_vendor: backupVendor !== agentVendor ? backupVendor : null,
        backup_model: backupModel.trim() || null,
      });
      setAgentSaved(true);
      router.refresh();
    } catch (err: unknown) {
      setAgentError(errorMessage(err, 'Save failed'));
    } finally {
      setAgentSaving(false);
    }
  }, [task.id, agentMaxTurns, agentVendor, agentModel, agentBilling, agentGitFlow, backupVendor, backupModel, router]);

  const handleDelete = useCallback(async () => {
    if (!confirm(`Delete task "${task.task_key}"? This cannot be undone.`)) return;
    // Fire-and-forget: the redirect happens whatever the delete answered.
    await api.delete(`/api/tasks/${task.id}`).catch(() => undefined);
    router.push('/tasks');
  }, [task.id, task.task_key, router]);

  const handleFixGhost = useCallback(async () => {
    await api.post('/api/worker', { action: 'restart' }).catch(() => undefined);
    router.refresh();
  }, [router]);

  const handleForceReopen = useCallback(async () => {
    if (!confirm('This will reset the task to pending, clear all locks, and restart the worker. Continue?')) return;
    // 1. Reset task status and clear job reference
    await api.patch(`/api/tasks/${task.id}`, { status: 'pending', queue_job_id: null }).catch(() => undefined);
    // 2. Clean locks + restart worker
    await api.post('/api/worker', { action: 'restart' }).catch(() => undefined);
    router.refresh();
  }, [task.id, router]);

  const handleEnqueue = useCallback(async () => {
    await api.post(`/api/tasks/${task.id}/enqueue`).catch(() => undefined);
    router.refresh();
  }, [task.id, router]);

  const [cancelMsg, setCancelMsg] = useState<{ type: 'success' | 'danger'; text: string } | null>(null);
  const handleCancel = useCallback(async () => {
    setCancelMsg(null);
    try {
      const data = await api.post<{ agent_stopped?: boolean; worker_reachable?: boolean } | null>(
        `/api/tasks/${task.id}/cancel`,
      );
      if (data?.agent_stopped) {
        setCancelMsg({ type: 'success', text: 'Cancelled — the running agent was stopped.' });
      } else if (data?.worker_reachable === false) {
        setCancelMsg({ type: 'danger', text: 'Cancelled in the database only — the worker is unreachable.' });
      } else {
        setCancelMsg({ type: 'success', text: 'Cancelled.' });
      }
    } catch (err) {
      setCancelMsg({ type: 'danger', text: errorMessage(err, 'Cancel failed') });
    }
    router.refresh();
  }, [task.id, router]);

  const [continuing, setContinuing] = useState(false);
  const handleContinue = useCallback(async () => {
    if (!confirm('Continue this task with the current primary model? The in-flight run will be stopped and a new session will resume from where it left off.')) return;
    setContinuing(true);
    try {
      try {
        await api.post(`/api/tasks/${task.id}/continue`, { model: null, mode: null });
      } catch (err) {
        alert(errorMessage(err, 'Continue failed'));
      }
      router.refresh();
    } finally {
      setContinuing(false);
    }
  }, [task.id, router]);

  const [compacting, setCompacting] = useState(false);
  const handleCompact = useCallback(async () => {
    if (
      !confirm(
        "Summarise this task's prior transcript via the system LLM, replacing the per-retry context with a distilled summary? The next attempt will start with a fresh session.",
      )
    )
      return;
    setCompacting(true);
    try {
      try {
        const data = await api.post<{ chars_in?: number; chars_out?: number } | null>(
          `/api/tasks/${task.id}/compact`,
          { reason: 'manual_ui' },
        );
        alert(
          `Compacted ${data?.chars_in ?? '?'} chars → ${data?.chars_out ?? '?'} chars. Use "Continue" to resume with the summary.`,
        );
      } catch (err) {
        alert(errorMessage(err, 'Compaction failed'));
      }
      router.refresh();
    } finally {
      setCompacting(false);
    }
  }, [task.id, router]);

  const handleRetire = useCallback(async () => {
    await api.patch(`/api/tasks/${task.id}`, { status: 'retired' }).catch(() => undefined);
    router.refresh();
  }, [task.id, router]);

  const handleReopen = useCallback(async () => {
    await api.patch(`/api/tasks/${task.id}`, { status: 'pending' }).catch(() => undefined);
    router.refresh();
  }, [task.id, router]);

  const [refreshing, setRefreshing] = useState(false);
  const [refreshMsg, setRefreshMsg] = useState<{ type: 'success' | 'danger'; text: string } | null>(null);
  const handleRefreshGit = useCallback(async () => {
    if (!task.repo_id) return;
    setRefreshing(true);
    setRefreshMsg(null);
    try {
      const data = await api.post<{ message: string }>(`/api/repos/${task.repo_id}/refresh-git`);
      setRefreshMsg({ type: 'success', text: data.message });
    } catch (err) {
      setRefreshMsg({ type: 'danger', text: errorMessage(err, 'Refresh failed') });
    } finally {
      setRefreshing(false);
    }
  }, [task.repo_id]);

  const [filling, setFilling] = useState(false);
  const [fillError, setFillError] = useState('');
  // System LLM vendor that powers Fill Task — shown in the button caption
  // ("Filling with Claude…"). Defaults to the settings default until fetched.
  const [systemVendor, setSystemVendor] = useState<AgentVendor>('glm');

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const data = await api.get<Record<string, unknown> | null>('/api/settings');
        const raw = data?.system_llm_vendor;
        const vendor =
          typeof raw === 'string' ? raw.replace(/^"|"$/g, '').trim() : '';
        if (!cancelled && vendor) setSystemVendor(vendor as AgentVendor);
      } catch {
        /* keep default caption */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const handleFillTask = useCallback(async () => {
    if (!description.trim()) return;
    setFilling(true);
    setFillError('');
    try {
      const generated = await api.post<GeneratedTaskFields>('/api/tasks/generate', { description });
      if (generated.description) setDescription(generated.description);
      if (generated.acceptance) setAcceptance(generated.acceptance);
      // Patch remaining fields on server (never overwrite title/key on existing tasks)
      // The PATCH answer was never checked; only an unreachable server
      // surfaces as a Fill error, exactly as when this was a bare fetch.
      await api
        .patch(`/api/tasks/${task.id}`, {
          description: generated.description || undefined,
          acceptance: generated.acceptance || undefined,
          claude_model: generated.claude_model,
          max_turns: generated.max_turns,
          claude_mode: generated.claude_mode || undefined,
          skip_verify: generated.skip_verify,
        })
        .catch((err: unknown) => {
          if (isApiError(err) && err.isNetworkError) throw err;
        });
      router.refresh();
    } catch (err) {
      setFillError(errorMessage(err, 'devtask skill failed'));
    } finally {
      setFilling(false);
    }
  }, [description, task.id, router]);

  const posture = useMemo(
    () =>
      taskPosture({
        task_type: task.task_type,
        git_flow: task.git_flow,
        repo_id: task.repo_id,
        repo_provider: task.repo_provider,
      }),
    [task.task_type, task.git_flow, task.repo_id, task.repo_provider],
  );

  // Action bar: visibility and placement live in lib/task-actions.ts; this
  // table only says what each action looks like and does.
  const actions = useMemo(
    () =>
      arrangeTaskActions(
        task.status,
        availableTaskActions({ status: task.status, repo_id: task.repo_id, repo_clone_url: task.repo_clone_url }),
      ),
    [task.status, task.repo_id, task.repo_clone_url],
  );
  const actionSpecs: Record<TaskActionId, ActionSpec> = {
    back: { label: 'Back to Tasks', onClick: () => router.push('/tasks') },
    enqueue: { label: 'Enqueue', onClick: handleEnqueue },
    reopen: { label: 'Reopen', onClick: handleReopen },
    cancel: { label: 'Cancel', onClick: handleCancel },
    continue: {
      label: continuing ? 'Continuing…' : 'Continue',
      onClick: handleContinue,
      disabled: continuing,
      title:
        task.status === 'test'
          ? 'Resume this task with the existing session & branch to act on notes left in the Notes panel'
          : 'Resume this task from where it left off',
    },
    compact: {
      label: compacting ? 'Compacting…' : 'Compact',
      onClick: handleCompact,
      disabled: compacting,
      title: 'Summarise prior attempts via the system LLM — next retry starts fresh with the summary',
    },
    refreshGit: {
      label: refreshing ? 'Refreshing...' : 'Refresh Git',
      onClick: handleRefreshGit,
      disabled: refreshing,
    },
    repoLink: {
      label: 'Repo Link',
      href: task.repo_clone_url?.replace(/\.git$/, ''),
    },
    forceReopen: { label: 'Force Reopen', onClick: handleForceReopen },
    retire: { label: 'Retire', onClick: handleRetire },
    delete: { label: 'Delete', onClick: handleDelete },
  };
  // One filled primary (Cancel keeps its danger colour), quiet outlined
  // secondaries — colour marks the next step, not each action's kind.
  const actionButton = (id: TaskActionId, primary: boolean) => {
    const a = actionSpecs[id];
    const link = a.href ? { as: 'a' as const, href: a.href, target: '_blank', rel: 'noopener noreferrer' } : {};
    return (
      <CButton
        key={id}
        color={primary ? (id === 'cancel' ? 'danger' : 'primary') : 'secondary'}
        variant={primary ? undefined : 'outline'}
        size={primary ? undefined : 'sm'}
        disabled={a.disabled}
        onClick={a.onClick}
        title={a.title}
        {...link}
      >
        {a.label}
      </CButton>
    );
  };
  const firstDestructive = actions.menu.findIndex((id) => DESTRUCTIVE_TASK_ACTIONS.has(id));

  return (
    <>
      {ghost?.detected && (
        <CAlert color="warning" className="mb-4">
          <strong>Ghost job detected.</strong> This task is stuck in the queue but the worker is not processing it
          {ghost.lock_held ? ' (repo lock is held)' : ''}.
          This happens when the worker crashes mid-task.
          <CButton color="warning" size="sm" className="ms-3" onClick={handleFixGhost}>
            Fix: Restart Worker
          </CButton>
        </CAlert>
      )}
      <div className="mb-4">
        <h2 className="mb-1">{task.task_key}: <Linkified text={task.title} /></h2>
        <div className="mb-2">
          <CBadge color={STATUS_COLORS[task.status as TaskStatus]}>
            {task.status}
          </CBadge>
          {typeof task.reality_score === 'number' && (
            <CBadge
              color={task.reality_score >= 60 ? 'success' : task.reality_score >= 40 ? 'warning' : 'danger'}
              className="ms-2"
              title="Reality-gate evidence score (0–100)"
            >
              reality {task.reality_score}
            </CBadge>
          )}
          {task.repo_name && (
            <span className="ms-2 text-body-secondary">{task.repo_name}</span>
          )}
        </div>
        {task.abstain_reason && (
          <CAlert color="warning" className="py-2">
            <strong>Abstained.</strong> {task.abstain_reason}. The agent was not
            run. Provide evidence (or lower <code>reality_abstain_threshold</code>{' '}
            in Settings) and retry.
          </CAlert>
        )}
        {['pending', 'queued', 'failed', 'blocked'].includes(task.status) && (
          <PredictionCard taskId={task.id} />
        )}
        {/* Posture: where the run works and what it does with git (lib/task-posture.ts).
            Each segment is focusable so its tooltip reaches the keyboard. */}
        <ul className="list-unstyled d-flex flex-wrap align-items-center gap-1 small mb-2" aria-label="Run posture">
          {posture.map((seg, i) => (
            <li key={seg.key} className="d-inline-flex align-items-center gap-1">
              {i > 0 && <span className="text-body-tertiary" aria-hidden="true">·</span>}
              <CTooltip content={seg.tooltip} placement="bottom">
                <span tabIndex={0} className={`d-inline-block ${POSTURE_TONE_CLASS[seg.tone]}`}>
                  {seg.label}
                </span>
              </CTooltip>
            </li>
          ))}
        </ul>
        <div className="d-flex flex-wrap align-items-center gap-2">
          {actionButton(actions.primary, true)}
          {actions.secondary.map((id) => actionButton(id, false))}
          {actions.menu.length > 0 && (
            <CDropdown placement="bottom-end">
              <CDropdownToggle
                color="secondary"
                variant="outline"
                size="sm"
                caret={false}
                className="task-actions-more"
                aria-label="More task actions"
                title="More task actions"
              >
                <span aria-hidden="true">⋯</span>
              </CDropdownToggle>
              <CDropdownMenu>
                {actions.menu.map((id, i) => {
                  const a = actionSpecs[id];
                  return [
                    i > 0 && i === firstDestructive && <CDropdownDivider key="divider" />,
                    <CDropdownItem
                      key={id}
                      {...(a.href
                        ? { href: a.href, target: '_blank', rel: 'noopener noreferrer' }
                        : { as: 'button' as const, type: 'button' as const, onClick: a.onClick })}
                      disabled={a.disabled}
                      title={a.title}
                      className={DESTRUCTIVE_TASK_ACTIONS.has(id) ? 'text-danger' : undefined}
                    >
                      {a.label}
                    </CDropdownItem>,
                  ];
                })}
              </CDropdownMenu>
            </CDropdown>
          )}
          {refreshMsg && (
            <span className={`small text-${refreshMsg.type} align-self-center`}>{refreshMsg.text}</span>
          )}
          {cancelMsg && (
            <span className={`small text-${cancelMsg.type} align-self-center`}>{cancelMsg.text}</span>
          )}
        </div>
      </div>

      <CRow>
        <CCol lg={8}>
          {/* Interactive tasks stop after planning until the operator decides. */}
          <PlanCard task={task} runs={runs} />

          {/* Description + Acceptance — editable */}
          <CCard className="mb-4">
            <CCardHeader><strong>Description &amp; Acceptance Criteria</strong></CCardHeader>
            <CCardBody>
              {descError && <CAlert color="danger" className="py-2">{descError}</CAlert>}
              {descSaved && <CAlert color="success" className="py-2">Saved.</CAlert>}
              <div className="mb-3">
                <div className="d-flex align-items-center gap-2 mb-1">
                  <CFormLabel className="mb-0">Description</CFormLabel>
                  {task.status !== 'retired' && (
                    <CButton
                      type="button"
                      color="info"
                      variant="outline"
                      size="sm"
                      disabled={filling || !description.trim()}
                      onClick={handleFillTask}
                    >
                      {filling ? `Filling with ${vendorLabel(agentRegistry, systemVendor)}...` : 'Fill Task'}
                    </CButton>
                  )}
                  {fillError && (
                    <span className="text-danger small">{fillError}</span>
                  )}
                </div>
                <CFormTextarea
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  rows={5}
                  placeholder="Detailed task description…"
                />
                {/* The description is edited in a textarea (no anchors possible), so
                    its URLs are surfaced as a clickable list underneath. */}
                <LinkList text={description} />
              </div>
              {typeEntry.showAcceptance && (
                <div className="mb-3">
                  <CFormLabel className="mb-1">{typeEntry.acceptanceLabel}</CFormLabel>
                  <CFormTextarea
                    value={acceptance}
                    onChange={(e) => setAcceptance(e.target.value)}
                    rows={3}
                    placeholder={typeEntry.acceptancePlaceholder}
                  />
                </div>
              )}
              <CButton color="primary" size="sm" disabled={descSaving} onClick={handleSaveDesc}>
                {descSaving ? 'Saving…' : 'Save'}
              </CButton>
            </CCardBody>
          </CCard>

          {/* Operator notes, folded into the agent's next attempt. Placed above
              the Event Log so steering the task needs no scrolling. */}
          <TaskNotesPanel taskId={task.id} />

          {/* Inter-task messages: what the agent sent (to other tasks or to
              the operator) and the operator's replies to its inbox. */}
          <MessagesPanel taskId={task.id} taskKey={task.task_key} />

          {/* Live Log */}
          <CCard className="mb-4">
            <CCardHeader><strong>Event Log</strong></CCardHeader>
            <CCardBody>
              <AgentLog events={events} maxHeight="400px" />
            </CCardBody>
          </CCard>

          {/* File-based Task Log */}
          <CCard className="mb-4">
            <CCardHeader><strong>Task Log</strong></CCardHeader>
            <CCardBody>
              <TaskLog taskKey={task.task_key} maxHeight="600px" />
            </CCardBody>
          </CCard>
        </CCol>

        <CCol lg={4}>
          {/* Task Info */}
          <CCard className="mb-4">
            <CCardHeader><strong>Details</strong></CCardHeader>
            <CCardBody>
              <dl className="mb-0">
                <dt>Task Type</dt>
                <dd>
                  <CBadge color={TASK_TYPE_BADGE[typeEntry.id] ?? 'secondary'}>
                    {taskTypeLabel(task.task_type)}
                  </CBadge>
                </dd>
                <dt>Billing</dt>
                <dd>{task.claude_mode === 'max' ? 'Max (subscription)' : 'API Platform'}</dd>
                <dt>Queue Job ID</dt>
                <dd className="text-break">{task.queue_job_id || '-'}</dd>
                <dt>Created</dt>
                <dd suppressHydrationWarning>{new Date(task.created_at).toLocaleString()}</dd>
              </dl>
            </CCardBody>
          </CCard>

          {/* Agent Settings */}
          <CCard className="mb-4">
            <CCardHeader><strong>Agent Settings</strong></CCardHeader>
            <CCardBody>
              {agentError && <CAlert color="danger" className="py-2">{agentError}</CAlert>}
              {agentSaved && <CAlert color="success" className="py-2">Saved.</CAlert>}
              <div className="mb-3">
                <CFormLabel className="mb-1">Max Turns</CFormLabel>
                <MaxTurnsInput
                  value={agentMaxTurns}
                  onChange={setAgentMaxTurns}
                />
                <small className="text-body-secondary">
                  Current: {task.max_turns === null ? 'Unlimited' : (task.max_turns ?? 50)}
                </small>
              </div>
              <div className="mb-3">
                <CFormLabel className="mb-1">Billing</CFormLabel>
                <CFormSelect
                  value={agentBilling}
                  onChange={(e) => setAgentBilling(e.target.value as ClaudeMode)}
                >
                  <option value="api">API Platform</option>
                  <option value="max">Max (subscription)</option>
                </CFormSelect>
                <small className="text-body-secondary">
                  {agentBilling === 'max'
                    ? 'Uses vendor OAuth / subscription login (Claude Max, ChatGPT Plus, Google OAuth, Qwen OAuth).'
                    : 'Uses the vendor API-key env var from .env.'}
                </small>
              </div>
              <div className="mb-3">
                <CFormLabel className="mb-1">Agent vendor &amp; model</CFormLabel>
                <VendorModelPicker
                  vendor={agentVendor}
                  model={agentModel}
                  onVendorChange={setAgentVendor}
                  onModelChange={setAgentModel}
                  modelLabel="Model"
                  modelPlaceholder="Leave blank to use repo default"
                />
                {task.claude_model && (
                  <small className="text-body-secondary">
                    Current: {task.agent_vendor ?? 'anthropic'} · {task.claude_model}
                    {runsAsModel !== task.claude_model && ` (→ ${runsAsModel})`}
                  </small>
                )}
              </div>
              <div className="mb-3">
                <CFormLabel className="mb-1">Backup model</CFormLabel>
                <VendorModelPicker
                  vendor={backupVendor}
                  model={backupModel}
                  onVendorChange={setBackupVendor}
                  onModelChange={setBackupModel}
                  modelLabel="Backup Model"
                  modelPlaceholder="Blank = retry with the primary model"
                  vendorName="backup_vendor"
                  modelName="backup_model"
                />
                <small className="text-body-secondary">
                  Auto-failover if primary vendor/model fails after all retries.
                  {task.backup_vendor || task.backup_model
                    ? ` Current: ${task.backup_vendor ? `${task.backup_vendor}/` : ''}${task.backup_model || '(default model)'}`
                    : ''}
                </small>
              </div>
              {typeEntry.showGitFlow && (
              <div className="mb-3">
                <CFormLabel className="mb-1">Git flow</CFormLabel>
                <CFormSelect
                  value={agentGitFlow}
                  onChange={(e) => setAgentGitFlow(e.target.value as GitFlow)}
                >
                  {/* Same ordered option set for every repo type:
                      Untracked → Direct Commit → Patch → Branch + PR. */}
                  <option value="untracked">Untracked</option>
                  <option value="commit">Direct Commit</option>
                  <option value="patch">Patch</option>
                  <option value="branch">Branch + PR</option>
                </CFormSelect>
              </div>
              )}
              {typeEntry.showSkipVerify && (
              <div className="mb-3">
                <CFormLabel className="mb-1">Verification</CFormLabel>
                <CFormCheck
                  id="skip_verify"
                  label="Skip verification"
                  checked={task.skip_verify}
                  onChange={async (e) => {
                    await api
                      .patch(`/api/tasks/${task.id}`, { skip_verify: e.target.checked })
                      .catch(() => undefined);
                    router.refresh();
                  }}
                />
              </div>
              )}
              <CButton
                color="primary"
                size="sm"
                disabled={agentSaving}
                onClick={handleSaveAgent}
              >
                {agentSaving ? 'Saving…' : 'Save'}
              </CButton>
            </CCardBody>
          </CCard>

          {/* Follow-up fired when this task finishes (post_completion_action). */}
          <PostCompletionActionCard task={task} />

          {/* Patch mode never pushes — the exported patches are the deliverable. */}
          {task.git_flow === 'patch' && (
            <PatchesPanel taskId={task.id} taskStatus={task.status} />
          )}

          {/* Run History */}
          <CCard className="mb-4">
            <CCardHeader className="d-flex justify-content-between">
              <strong>Run History ({runs.length})</strong>
              {tokens.total > 0 && (
                <small className="text-body-secondary" title={`${tokens.total.toLocaleString('en-US')} tokens, cache included`}>
                  {formatTokenCount(tokens.total)} tokens
                </small>
              )}
            </CCardHeader>
            <CCardBody className="p-0">
              {runs.length === 0 ? (
                <p className="p-3 mb-0 text-body-secondary">No runs yet.</p>
              ) : (
                <CTable small hover responsive className="mb-0">
                  <CTableHead>
                    <CTableRow>
                      <CTableHeaderCell>Time</CTableHeaderCell>
                      <CTableHeaderCell>Status</CTableHeaderCell>
                      <CTableHeaderCell>Duration</CTableHeaderCell>
                      <CTableHeaderCell>Cost</CTableHeaderCell>
                      <CTableHeaderCell>Tokens</CTableHeaderCell>
                    </CTableRow>
                  </CTableHead>
                  <CTableBody>
                    {[...runs].sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime()).map((run) => (
                      <CTableRow key={run.id}>
                        <CTableDataCell suppressHydrationWarning>
                          {new Date(run.created_at).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}{' '}
                          <small className="text-body-secondary">
                            {new Date(run.created_at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}
                          </small>
                        </CTableDataCell>
                        <CTableDataCell>
                          <CBadge color={
                            run.status === 'passed' ? 'success' :
                            run.status === 'failed' ? 'danger' :
                            run.status === 'running' ? 'info' : 'secondary'
                          }>
                            {run.status}
                          </CBadge>
                          {run.phase && (
                            <small className="d-block text-body-secondary">{run.phase}</small>
                          )}
                        </CTableDataCell>
                        <CTableDataCell>
                          {run.duration_ms ? `${(run.duration_ms / 1000).toFixed(1)}s` : '-'}
                        </CTableDataCell>
                        <CTableDataCell>
                          {run.cost_usd ? `$${Number(run.cost_usd).toFixed(2)}` : '-'}
                        </CTableDataCell>
                        <CTableDataCell>{formatTokenCount(tokens.byRun[run.id])}</CTableDataCell>
                      </CTableRow>
                    ))}
                  </CTableBody>
                </CTable>
              )}
            </CCardBody>
          </CCard>
        </CCol>
      </CRow>

    </>
  );
}
