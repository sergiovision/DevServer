'use client';

/**
 * Create / edit form for a task. Pre-fills from templates, ideas and the
 * Fill Task system-LLM call; field visibility follows `lib/task-types.ts`.
 * The post-completion action is edited as a draft and validated on submit
 * (`lib/post-completion-action.ts`), so a half-filled picker never saves.
 * Run settings a typical task leaves alone live in a collapsible Advanced
 * section whose header summarises whatever is not default
 * (`lib/task-form-advanced.ts`); the request body is built by
 * `lib/task-form-body.ts`.
 */

import React, { useState, useEffect, useRef } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import {
  CForm,
  CFormLabel,
  CFormInput,
  CFormTextarea,
  CFormSelect,
  CFormCheck,
  CButton,
  CCard,
  CCardBody,
  CCardHeader,
  CRow,
  CCol,
  CAlert,
} from '@coreui/react-pro';
import CIcon from '@coreui/icons-react';
import { cilChevronBottom, cilChevronRight } from '@coreui/icons';
import type { Repo, Task, TaskTemplate, GitFlow, AgentVendor, TaskType } from '@/lib/types';
import {
  defaultModelFor,
  modelAfterVendorChange,
  vendorLabel,
  vendorOptions,
} from '@/lib/agent-vendors';
import { useAgentRegistry } from '@/lib/use-agent-registry';
import { api, errorMessage } from '@/lib/api-client';
import { TASK_TYPES, DEFAULT_TASK_TYPE, taskTypeEntry } from '@/lib/task-types';
import { MaxTurnsInput } from '@/components/MaxTurnsInput';
import { ModelCombobox } from '@/components/ModelCombobox';
import { VendorModelPicker } from '@/components/VendorModelPicker';
import { PostCompletionActionSelect } from '@/components/PostCompletionActionSelect';
import {
  actionToDraft,
  draftToAction,
  type PostCompletionDraft,
} from '@/lib/post-completion-action';
import {
  ADVANCED_OPEN_KEY,
  advancedDiffKey,
  advancedDiffs,
  advancedSummary,
  shouldAutoOpen,
} from '@/lib/task-form-advanced';
import { buildTaskRequestBody, type TaskFormState } from '@/lib/task-form-body';

interface TaskFormProps {
  repos: Repo[];
  task?: Task;
  templates?: TaskTemplate[];
}

// What the Fill Task call (`POST /api/tasks/generate`) may suggest; any field
// it omits keeps the value already in the form.
type GeneratedTaskFields = Partial<
  Pick<
    Task,
    | 'task_key'
    | 'title'
    | 'description'
    | 'acceptance'
    | 'git_flow'
    | 'claude_mode'
    | 'agent_vendor'
    | 'claude_model'
    | 'max_turns'
    | 'skip_verify'
  >
>;

// Remembers the repository used in the previously created task so the create
// form can default to it (read/written only on the client).
const LAST_REPO_KEY = 'devserver:lastRepoId';

// Local repos never push: only 'patch' and 'untracked' are valid there.
// 'untracked' is otherwise reserved for the non-coding task types (test,
// script, skill, research) — they just run and report, with no changes worth
// pushing — and is coerced away for coding tasks on remote repos.
function normalizeGitFlow(
  flow: GitFlow,
  local: boolean,
  allowUntracked: boolean,
): GitFlow {
  if (local && flow !== 'patch' && flow !== 'untracked') return 'patch';
  if (!local && !allowUntracked && flow === 'untracked') return 'branch';
  return flow;
}

export function TaskForm({ repos, task, templates = [] }: TaskFormProps) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const isEdit = !!task;
  const ideaId = !isEdit ? searchParams.get('ideaId') : null;
  const prefillDescription = !isEdit ? searchParams.get('description') : null;
  const agentRegistry = useAgentRegistry();

  const [formData, setFormData] = useState<TaskFormState>({
    repo_id: task?.repo_id?.toString() || '',
    task_key: task?.task_key || '',
    title: task?.title || '',
    // Task type is chosen at creation and cannot change afterwards.
    task_type: (task?.task_type || DEFAULT_TASK_TYPE) as TaskType,
    description: task?.description || prefillDescription || '',
    acceptance: task?.acceptance || '',
    git_flow: normalizeGitFlow(
      (task?.git_flow ||
        taskTypeEntry(task?.task_type || DEFAULT_TASK_TYPE).defaultGitFlow) as GitFlow,
      repos.find((r) => r.id === task?.repo_id)?.provider === 'local',
      taskTypeEntry(task?.task_type || DEFAULT_TASK_TYPE).defaultGitFlow === 'untracked',
    ),
    claude_mode: task?.claude_mode || 'max',
    agent_vendor: (task?.agent_vendor || 'anthropic') as AgentVendor,
    // A new task's models are filled with the vendor defaults once the
    // agent registry has loaded (see the effect below).
    claude_model: task?.claude_model || '',
    backup_vendor: (task?.backup_vendor || 'anthropic') as AgentVendor,
    backup_model: task?.backup_model || '',
    max_turns: (task?.max_turns ?? 50) as number | null,
    skip_verify: task?.skip_verify ?? true,
  });
  // Kept apart from formData: a half-filled picker is not a valid action, so
  // it is converted (and validated) only on submit.
  const [postCompletion, setPostCompletion] = useState<PostCompletionDraft>(() =>
    actionToDraft(task?.post_completion_action ?? null),
  );
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [filling, setFilling] = useState(false);
  const [fillError, setFillError] = useState('');
  // System LLM vendor that powers Fill Task — shown in the button caption
  // ("Filling with Claude…"). Defaults to the settings default until fetched.
  const [systemVendor, setSystemVendor] = useState<AgentVendor>('glm');
  const [refreshing, setRefreshing] = useState(false);
  const [refreshMsg, setRefreshMsg] = useState<{ type: 'success' | 'danger'; text: string } | null>(null);
  // Collapsed by default; the operator's choice is remembered, and the
  // section opens by itself when a field inside it becomes non-default.
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const advancedKeyRef = useRef('');

  // On the create form, default the repository to the one used in the
  // previously created task (read from localStorage after mount to avoid a
  // hydration mismatch). Only applied when nothing has been chosen yet.
  useEffect(() => {
    if (isEdit) return;
    if (formData.repo_id) return;
    const lastRepoId = window.localStorage.getItem(LAST_REPO_KEY);
    if (!lastRepoId) return;
    const repo = repos.find((r) => r.id === parseInt(lastRepoId));
    if (!repo) return;
    setFormData((prev) =>
      prev.repo_id
        ? prev
        : {
            ...prev,
            repo_id: lastRepoId,
            git_flow: normalizeGitFlow(
              prev.git_flow,
              repo.provider === 'local',
              taskTypeEntry(prev.task_type).defaultGitFlow === 'untracked',
            ),
          },
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // New tasks start on the vendors' default models. The registry arrives
  // asynchronously, so fill the defaults in once — and only into fields the
  // user has not typed into yet.
  useEffect(() => {
    if (isEdit || !agentRegistry) return;
    setFormData((prev) => ({
      ...prev,
      claude_model: prev.claude_model || defaultModelFor(agentRegistry, prev.agent_vendor),
      backup_model: prev.backup_model || defaultModelFor(agentRegistry, prev.backup_vendor),
    }));
  }, [isEdit, agentRegistry]);

  // Fetch the configured System LLM vendor so the Fill Task button can show
  // "Filling with Claude…" / "Filling with Google…" etc. Settings values are
  // JSON-encoded, so strip any wrapping quotes.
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

  const handleApplyTemplate = (templateId: string) => {
    if (!templateId) return;
    const t = templates.find((tpl) => tpl.id === parseInt(templateId));
    if (!t) return;
    if (t.post_completion_action) setPostCompletion(actionToDraft(t.post_completion_action));
    setFormData((prev) => {
      const repo = repos.find((r) => r.id === parseInt(prev.repo_id));
      const nextType = (t.task_type ?? prev.task_type) as TaskType;
      const nextEntry = taskTypeEntry(nextType);
      return {
      ...prev,
      // A template belongs to one task type — adopt it (create form only).
      task_type: nextType,
      description: t.description ?? prev.description,
      acceptance: t.acceptance ?? prev.acceptance,
      git_flow: normalizeGitFlow(
        (t.git_flow ?? nextEntry.defaultGitFlow) as GitFlow,
        repo?.provider === 'local',
        nextEntry.defaultGitFlow === 'untracked',
      ),
      claude_mode: t.claude_mode ?? prev.claude_mode,
      agent_vendor: (t.agent_vendor ?? prev.agent_vendor) as AgentVendor,
      claude_model: t.claude_model ?? prev.claude_model,
      backup_vendor: (t.backup_vendor ?? t.agent_vendor ?? prev.backup_vendor) as AgentVendor,
      backup_model: t.backup_model ?? prev.backup_model,
      max_turns: t.max_turns ?? prev.max_turns,
      skip_verify: t.skip_verify ?? prev.skip_verify,
      };
    });
  };

  const selectedRepo = repos.find((r) => r.id === parseInt(formData.repo_id));
  const isLocalRepo = selectedRepo?.provider === 'local';
  const typeEntry = taskTypeEntry(formData.task_type);

  const advanced = advancedDiffs({
    agentVendor: formData.agent_vendor,
    claudeModel: formData.claude_model,
    defaultModel: agentRegistry ? defaultModelFor(agentRegistry, formData.agent_vendor) : null,
    claudeMode: formData.claude_mode,
    backupVendor: formData.backup_vendor,
    backupModel: formData.backup_model,
    defaultBackupModel: agentRegistry ? defaultModelFor(agentRegistry, 'anthropic') : null,
    postCompletion,
  });
  const advancedKey = advancedDiffKey(advanced);
  const advancedText = advancedSummary(advanced);

  // The remembered choice is read after mount so the server render and the
  // first client render agree.
  useEffect(() => {
    try {
      if (window.localStorage.getItem(ADVANCED_OPEN_KEY) === '1') setAdvancedOpen(true);
    } catch {
      /* storage disabled: the section starts closed */
    }
  }, []);

  // A setting in effect is never folded away unseen: a template, prefill,
  // Fill Task or an edited task that makes a new field non-default opens it.
  useEffect(() => {
    if (shouldAutoOpen(advancedKeyRef.current, advancedKey)) setAdvancedOpen(true);
    advancedKeyRef.current = advancedKey;
  }, [advancedKey]);

  const toggleAdvanced = () => {
    const next = !advancedOpen;
    setAdvancedOpen(next);
    try {
      window.localStorage.setItem(ADVANCED_OPEN_KEY, next ? '1' : '0');
    } catch {
      /* storage disabled: the choice lasts for this page only */
    }
  };

  const handleChange = (
    e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>,
  ) => {
    const { name, value } = e.target;
    setFormData((prev) => {
      const next = { ...prev, [name]: value };
      // Switching task type adopts that type's default git flow (non-coding
      // types default to 'untracked' — run-and-report, no branch/commit/PR).
      if (name === 'task_type') {
        next.git_flow = taskTypeEntry(value).defaultGitFlow;
      }
      if (name === 'repo_id' || name === 'task_type') {
        const repoId = name === 'repo_id' ? value : next.repo_id;
        const repo = repos.find((r) => r.id === parseInt(repoId));
        next.git_flow = normalizeGitFlow(
          next.git_flow,
          repo?.provider === 'local',
          taskTypeEntry(next.task_type).defaultGitFlow === 'untracked',
        );
      }
      return next;
    });
  };

  const handleCheck = (e: React.ChangeEvent<HTMLInputElement>) => {
    setFormData((prev) => ({ ...prev, [e.target.name]: e.target.checked }));
  };

  // Swapping the vendor combobox auto-resets the model to the vendor's
  // default unless the current model string already belongs to the new
  // vendor's suggested list (i.e. the user typed something valid for both).
  const handleVendorChange = (next: AgentVendor) => {
    setFormData((prev) => ({
      ...prev,
      agent_vendor: next,
      claude_model: modelAfterVendorChange(agentRegistry, next, prev.claude_model),
    }));
  };

  const handleFillTask = async () => {
    if (!formData.description.trim()) return;
    setFilling(true);
    setFillError('');
    try {
      const task = await api.post<GeneratedTaskFields>('/api/tasks/generate', {
        description: formData.description,
      });
      setFormData((prev) => ({
        ...prev,
        task_key: task.task_key ?? prev.task_key,
        title: task.title ?? prev.title,
        description: task.description ?? prev.description,
        acceptance: task.acceptance ?? prev.acceptance,
        git_flow: normalizeGitFlow(
          (task.git_flow ?? prev.git_flow) as GitFlow,
          isLocalRepo,
          taskTypeEntry(prev.task_type).defaultGitFlow === 'untracked',
        ),
        claude_mode: task.claude_mode ?? prev.claude_mode,
        agent_vendor: task.agent_vendor ?? prev.agent_vendor,
        claude_model: task.claude_model ?? prev.claude_model,
        max_turns: task.max_turns ?? prev.max_turns,
        skip_verify: task.skip_verify ?? prev.skip_verify,
      }));
    } catch (err) {
      setFillError(errorMessage(err, 'devtask skill failed'));
    } finally {
      setFilling(false);
    }
  };

  const handleRefreshGit = async () => {
    if (!formData.repo_id) return;
    setRefreshing(true);
    setRefreshMsg(null);
    try {
      const data = await api.post<{ message: string }>(`/api/repos/${formData.repo_id}/refresh-git`);
      setRefreshMsg({ type: 'success', text: data.message });
    } catch (err) {
      setRefreshMsg({ type: 'danger', text: errorMessage(err, 'Refresh failed') });
    } finally {
      setRefreshing(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const postCompletionAction = draftToAction(postCompletion);
    if (!postCompletionAction.ok) {
      setError(postCompletionAction.error);
      return;
    }
    setSaving(true);
    setError('');

    try {
      const body = buildTaskRequestBody(formData, postCompletionAction.value);

      const data = isEdit
        ? await api.patch<{ id: number }>(`/api/tasks/${task!.id}`, body)
        : await api.post<{ id: number }>('/api/tasks', body);

      // Remember the chosen repo so the next create form defaults to it.
      if (!isEdit) {
        if (formData.repo_id) {
          window.localStorage.setItem(LAST_REPO_KEY, formData.repo_id);
        } else {
          window.localStorage.removeItem(LAST_REPO_KEY);
        }
      }

      if (!isEdit && ideaId) {
        await api
          .patch(`/api/ideas/${ideaId}`, { tasked: true, task_id: data.id })
          .catch((e) => console.error('Failed to mark idea tasked:', e));
      }

      router.push(`/tasks/${data.id}`);
    } catch (err: unknown) {
      setError(errorMessage(err, 'An error occurred'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <CCard className="task-studio">
      <CCardHeader>
        <strong>{isEdit ? 'Edit Task' : 'Create Task'}</strong>
      </CCardHeader>
      <CCardBody>
        {error && <CAlert color="danger">{error}</CAlert>}
        <CForm onSubmit={handleSubmit}>
          {/* Submit and Cancel lead the form so they are reachable without
              scrolling a long form, on small screens too. */}
          <div className="task-studio-actions d-flex align-items-center gap-2 mb-2">
            <CButton type="submit" color="primary" disabled={saving}>
              {saving ? 'Saving...' : isEdit ? 'Update Task' : 'Create Task'}
            </CButton>
            <CButton
              type="button"
              color="secondary"
              variant="outline"
              onClick={() => router.back()}
            >
              Cancel
            </CButton>
            <span
              className="small text-body-secondary ms-auto text-truncate"
              style={{ minWidth: 0 }}
              data-testid="task-key-label"
              title={isEdit ? undefined : 'Typed below or suggested by Fill Task'}
            >
              Task Key:{' '}
              {formData.task_key ? <code>{formData.task_key}</code> : <em>not set</em>}
            </span>
          </div>
          <div className="task-studio-grid">
          <section aria-label="Task definition">
          {!isEdit && templates.length > 0 && (
            <div className="mb-3">
              <CFormLabel>Load from Template</CFormLabel>
              <CFormSelect
                onChange={(e) => handleApplyTemplate(e.target.value)}
                defaultValue=""
              >
                <option value="">-- Select a template --</option>
                {templates.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
              </CFormSelect>
              <small className="text-body-secondary">Pre-fills description, acceptance, and agent settings from a saved template.</small>
            </div>
          )}

          <CRow className="mb-3">
            <CCol md={6}>
              <div className="d-flex align-items-center gap-2 mb-1">
                <CFormLabel className="mb-0">
                  Repository{!typeEntry.requiresRepo && ' (optional)'}
                </CFormLabel>
                <CButton
                  type="button"
                  color="info"
                  variant="outline"
                  size="sm"
                  disabled={refreshing || !formData.repo_id}
                  onClick={handleRefreshGit}
                >
                  {refreshing ? 'Refreshing...' : 'Refresh Git'}
                </CButton>
                {refreshMsg && (
                  <span className={`small text-${refreshMsg.type}`}>{refreshMsg.text}</span>
                )}
              </div>
              <CFormSelect
                name="repo_id"
                value={formData.repo_id}
                onChange={handleChange}
                required={typeEntry.requiresRepo}
              >
                <option value="">
                  {typeEntry.requiresRepo ? 'Select a repository...' : 'No repository'}
                </option>
                {repos.map((repo) => (
                  <option key={repo.id} value={repo.id}>
                    {repo.name}
                  </option>
                ))}
              </CFormSelect>
            </CCol>
            <CCol md={6}>
              <CFormLabel>Task Key</CFormLabel>
              <CFormInput
                name="task_key"
                value={formData.task_key}
                onChange={handleChange}
                placeholder="e.g. FIX-auth-login (no spaces)"
                required
              />
            </CCol>
          </CRow>

          <div className="mb-3">
            <CFormLabel>Task Type</CFormLabel>
            <CFormSelect
              name="task_type"
              value={formData.task_type}
              onChange={handleChange}
              disabled={isEdit}
            >
              {TASK_TYPES.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.label}
                </option>
              ))}
            </CFormSelect>
            <small className="text-body-secondary">
              {typeEntry.description}
              {isEdit && ' — task type cannot be changed after creation.'}
            </small>
          </div>

          <div className="mb-3">
            <CFormLabel>Title</CFormLabel>
            <CFormInput
              name="title"
              value={formData.title}
              onChange={handleChange}
              placeholder="Brief task description"
              required
            />
          </div>

          <div className="mb-3">
            <div className="d-flex align-items-center gap-2 mb-1">
              <CFormLabel className="mb-0">Description</CFormLabel>
              <CButton
                type="button"
                color="info"
                variant="outline"
                size="sm"
                disabled={filling || !formData.description.trim()}
                onClick={handleFillTask}
              >
                {filling ? `Filling with ${vendorLabel(agentRegistry, systemVendor)}...` : 'Fill Task'}
              </CButton>
              {fillError && (
                <span className="text-danger small">{fillError}</span>
              )}
            </div>
            <CFormTextarea
              name="description"
              value={formData.description}
              onChange={handleChange}
              rows={4}
              placeholder="Detailed task description..."
            />
          </div>

          {typeEntry.showAcceptance && (
            <div className="mb-3">
              <CFormLabel>{typeEntry.acceptanceLabel}</CFormLabel>
              <CFormTextarea
                name="acceptance"
                value={formData.acceptance}
                onChange={handleChange}
                rows={3}
                placeholder={typeEntry.acceptancePlaceholder}
              />
            </div>
          )}
          </section>

          <section className="task-studio-controls" aria-label="Agent execution controls">
          {typeEntry.showGitFlow && (
          <div className="mb-3">
            <CFormLabel>Git flow</CFormLabel>
            <div className="btn-group w-100" role="group">
              {(
                // Same ordered option set for every repo type:
                // Untracked → Direct Commit → Patch → Branch + PR.
                // Untracked is the default (and the only safe flow for local
                // repos, which the worker coerces commit/branch away from).
                [
                  { value: 'untracked', label: 'Untracked',     title: isLocalRepo
                    ? 'Edit files directly in the Local Root Folder — no branch, no commit, no push (default)'
                    : 'Run in an isolated worktree and report — no branch, no commit, no push, no PR (default)' },
                  { value: 'commit',    label: 'Direct Commit', title: 'Squash-merge directly onto the default branch — no PR' },
                  { value: 'patch',     label: 'Patch',         title: isLocalRepo
                    ? 'Commit on a local agent/… branch and generate a combined.mbox patch file — no push'
                    : 'Generate a combined.mbox patch file — no push, no PR' },
                  { value: 'branch',    label: 'Branch + PR',   title: 'Create agent/… branch and open a pull request' },
                ] as { value: GitFlow; label: string; title: string }[]
              ).map(({ value, label, title }) => (
                <React.Fragment key={value}>
                  <input
                    type="radio"
                    className="btn-check"
                    name="git_flow"
                    id={`git_flow_${value}`}
                    value={value}
                    checked={formData.git_flow === value}
                    onChange={handleChange}
                    autoComplete="off"
                  />
                  <label
                    className={`btn btn-outline-secondary`}
                    htmlFor={`git_flow_${value}`}
                    title={title}
                  >
                    {label}
                  </label>
                </React.Fragment>
              ))}
            </div>
          </div>
          )}

          <div className="mb-3">
            <CFormLabel>Max Turns</CFormLabel>
            <MaxTurnsInput
              value={formData.max_turns}
              onChange={(v) => setFormData((prev) => ({ ...prev, max_turns: v }))}
            />
            <small className="text-body-secondary">Blank or empty = unlimited</small>
          </div>

          {typeEntry.showSkipVerify && (
            <div className="mb-3">
              <CFormCheck
                name="skip_verify"
                id="skip_verify"
                label="Skip verification (no build/test/lint)"
                checked={formData.skip_verify}
                onChange={handleCheck}
              />
            </div>
          )}
          </section>
          </div>

          {/* Advanced: run settings a typical task leaves at their defaults.
              The fields stay mounted while folded so their state survives a
              toggle; the header names whatever is not default. */}
          <div className="border rounded mt-2">
            <button
              type="button"
              id="task-advanced-toggle"
              className="task-advanced-toggle btn btn-sm w-100 d-flex align-items-center gap-2 text-start border-0"
              aria-expanded={advancedOpen}
              aria-controls="task-advanced-fields"
              onClick={toggleAdvanced}
            >
              <CIcon
                icon={advancedOpen ? cilChevronBottom : cilChevronRight}
                size="sm"
                className="flex-shrink-0"
                aria-hidden="true"
              />
              <span className="fw-semibold flex-shrink-0">Advanced</span>
              {!advancedOpen && (
                <span
                  className="small text-body-secondary text-truncate"
                  style={{ minWidth: 0 }}
                  title={advancedText}
                >
                  {advancedText}
                </span>
              )}
            </button>
            <div
              id="task-advanced-fields"
              role="region"
              aria-labelledby="task-advanced-toggle"
              hidden={!advancedOpen}
              className="px-2 pt-1"
            >
              <CRow className="mb-3">
                <CCol md={3}>
                  <CFormLabel>Vendor</CFormLabel>
                  <CFormSelect
                    name="agent_vendor"
                    value={formData.agent_vendor}
                    onChange={(e) => handleVendorChange(e.target.value as AgentVendor)}
                  >
                    {vendorOptions(agentRegistry, formData.agent_vendor).map((v) => (
                      <option key={v.id} value={v.id}>
                        {v.label}
                      </option>
                    ))}
                  </CFormSelect>
                </CCol>
                <CCol md={6}>
                  <CFormLabel>
                    Model{' '}
                    <small className="text-body-secondary">
                      (blank = repo default
                      {formData.repo_id
                        ? `: ${repos.find((r) => r.id === parseInt(formData.repo_id))?.claude_model ?? '—'}`
                        : ''}
                      )
                    </small>
                  </CFormLabel>
                  <ModelCombobox
                    name="claude_model"
                    vendor={formData.agent_vendor}
                    value={formData.claude_model}
                    onChange={(model) => setFormData((prev) => ({ ...prev, claude_model: model }))}
                    placeholder="Leave blank to use repo default"
                  />
                </CCol>
                <CCol md={3}>
                  <CFormLabel>Billing</CFormLabel>
                  <CFormSelect
                    name="claude_mode"
                    value={formData.claude_mode}
                    onChange={handleChange}
                  >
                    <option value="api">API Platform</option>
                    <option value="max">Max (subscription)</option>
                  </CFormSelect>
                </CCol>
              </CRow>

              <div className="mb-3">
                <CFormLabel>Backup Model</CFormLabel>
                <VendorModelPicker
                  vendor={formData.backup_vendor}
                  model={formData.backup_model}
                  // The picker itself moves the model to the new vendor's default.
                  onVendorChange={(v) => setFormData((prev) => ({ ...prev, backup_vendor: v }))}
                  onModelChange={(m) => setFormData((prev) => ({ ...prev, backup_model: m }))}
                  modelLabel="Backup Model"
                  modelPlaceholder="Blank = retry with the primary model"
                  vendorName="backup_vendor"
                  modelName="backup_model"
                />
                <small className="text-body-secondary">Auto-failover: if the primary vendor/model fails after all retries, switches to this backup. Different vendor = cross-vendor failover.</small>
              </div>

              <div className="mb-3">
                <CFormLabel>When this task finishes</CFormLabel>
                <PostCompletionActionSelect
                  value={postCompletion}
                  onChange={setPostCompletion}
                  currentTaskId={task?.id}
                />
                <small className="text-body-secondary">
                  Optional follow-up: re-run another task or start a skill in the same repo. Cancelled
                  tasks never trigger it; automatic chains stop after 3 hops.
                </small>
              </div>
            </div>
          </div>
        </CForm>
      </CCardBody>
    </CCard>
  );
}
