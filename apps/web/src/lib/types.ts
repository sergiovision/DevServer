/**
 * Row shapes shared by the API routes and the dashboard components — the
 * TypeScript view of the PostgreSQL schema in database/migrations/.
 */
import type { PostCompletionAction } from './post-completion-action';

export interface Repo {
  id: number;
  name: string;
  gitea_url: string;
  gitea_owner: string;
  gitea_repo: string;
  clone_url: string;
  default_branch: string;
  build_cmd: string | null;
  test_cmd: string | null;
  lint_cmd: string | null;
  pre_cmd: string | null;
  claude_model: string | null;
  claude_allowed_tools: string | null;
  /** Agents also load the MCP servers configured on the worker host. */
  inherit_mcp: boolean;
  max_retries: number;
  timeout_minutes: number;
  gitea_token: string; // masked (lib/secret-mask.ts) in everything sent to the browser
  // 'local' = a folder on the worker host (path stored in gitea_url, the
  // "Local Root Folder"): no clone URL, no token, no push, no PR.
  provider: 'gitea' | 'github' | 'local';
  active: boolean;
  created_at: string;
  updated_at: string;
  // Corpus (semantic-search index) stats, aggregated from corpus_chunks.
  // Populated by the repos list query; absent elsewhere.
  corpus_code_chunks?: number;
  corpus_code_files?: number;
  corpus_doc_chunks?: number;
  corpus_doc_files?: number;
}

export type TaskPriority = 1 | 2 | 3 | 4;
export type TaskStatus =
  | 'pending'
  | 'queued'
  | 'running'
  | 'verifying'
  | 'test'
  | 'failed'
  | 'blocked'
  | 'cancelled'
  | 'retired';
export type TaskMode = 'autonomous' | 'interactive';
// What kind of work a task performs. Chosen at creation, immutable afterwards.
// See lib/task-types.ts for per-type field visibility + behaviour.
export type TaskType = 'coding' | 'test' | 'skill' | 'script' | 'research';
export type ClaudeMode = 'api' | 'max';
// 'untracked' is only valid for local repos — the agent edits files in the
// Local Root Folder without creating branches, commits, or pushes.
export type GitFlow = 'branch' | 'commit' | 'patch' | 'untracked';
export type AgentVendor = 'anthropic' | 'google' | 'openai' | 'glm';

export interface Task {
  id: number;
  repo_id: number | null;
  task_key: string;
  title: string;
  description: string | null;
  acceptance: string | null;
  priority: TaskPriority;
  labels: string[];
  mode: TaskMode;
  task_type: TaskType;
  claude_mode: ClaudeMode;
  agent_vendor: AgentVendor;
  claude_model: string | null;
  max_turns: number | null;
  status: TaskStatus;
  depends_on: number[];
  queue_job_id: string | null;
  skip_verify: boolean;
  git_flow: GitFlow;
  backup_vendor: AgentVendor | null;
  backup_model: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  // Strict abstain gate: reality_score is the last reality-gate score
  // (0–100); abstain_reason is set when the gate blocked the task before
  // running an agent.
  reality_score?: number | null;
  abstain_reason?: string | null;
  // Interactive-mode plan gate: at most one of these is set once the
  // operator has decided on the plan the agent proposed.
  plan_approved_at?: string | null;
  plan_rejected_at?: string | null;
  // Follow-up fired when the task finishes (migration 004; validated by
  // lib/post-completion-action.ts, executed by the worker's post_completion).
  post_completion_action?: PostCompletionAction | null;
  // Loop guard: the task whose completion started this one.
  triggered_by_task_id?: number | null;
  // Joined fields
  repo_name?: string;
  repo_clone_url?: string;
  repo_provider?: 'gitea' | 'github' | 'local';
}

export interface TaskTemplate {
  id: number;
  name: string;
  description: string | null;
  acceptance: string | null;
  task_type: TaskType;
  git_flow: GitFlow;
  claude_mode: ClaudeMode;
  agent_vendor: AgentVendor;
  claude_model: string | null;
  backup_vendor: AgentVendor | null;
  backup_model: string | null;
  max_turns: number | null;
  skip_verify: boolean;
  post_completion_action?: PostCompletionAction | null;
  created_at: string;
  updated_at: string;
}

export type RunStatus = 'running' | 'passed' | 'failed' | 'cancelled';

export interface TaskRun {
  id: number;
  task_id: number;
  attempt: number;
  /** The side pass this run was ("plan", "verification", …); null = a main attempt. */
  phase: string | null;
  session_id: string | null;
  branch: string | null;
  pr_url: string | null;
  status: RunStatus;
  cost_usd: number | null;
  duration_ms: number | null;
  turns: number | null;
  error_log: string | null;
  claude_output: string | null;
  /** The plan an interactive task proposed (stored on its `attempt = 0` run). */
  plan_json: TaskPlan | null;
  created_at: string;
  updated_at: string;
}

/** A plan proposed by an interactive task, awaiting the operator's decision. */
export interface TaskPlan {
  summary: string;
  steps: string[];
  files_to_touch: string[];
  risks: string[];
}

export interface TaskEvent {
  id: number;
  task_id: number;
  run_id: number | null;
  event_type: string;
  payload: Record<string, unknown>;
  created_at: string;
}

export interface GhostJobInfo {
  detected: boolean;
  queue_active: boolean;
  worker_knows: boolean;
  lock_held: boolean;
}

export interface Settings {
  key: string;
  value: unknown;
}

export interface DailyStats {
  date: string;
  completed: number;
  failed: number;
  cost_usd: number;
  total_duration_ms: number;
  total_turns: number;
}

export interface QueueStatsResponse {
  waiting: number;
  active: number;
  completed: number;
  failed: number;
  delayed: number;
  paused: number;
}

export const PRIORITY_LABELS: Record<TaskPriority, string> = {
  1: 'Critical',
  2: 'High',
  3: 'Medium',
  4: 'Low',
};

export const PRIORITY_COLORS: Record<TaskPriority, string> = {
  1: 'danger',
  2: 'warning',
  3: 'info',
  4: 'secondary',
};

export const STATUS_COLORS: Record<TaskStatus, string> = {
  running: 'success',
  pending: 'secondary',
  queued: 'info',
  verifying: 'warning',
  test: 'info',
  failed: 'danger',
  blocked: 'dark',
  cancelled: 'secondary',
  retired: 'dark',
};
