/**
 * The task form's state and the request body it sends to `POST /api/tasks`
 * and `PATCH /api/tasks/[id]`. Kept pure and apart from the component so the
 * body's exact shape — which the API routes depend on — is pinned by a test.
 */
import type { AgentVendor, GitFlow, TaskType } from './types';
import type { PostCompletionAction } from './post-completion-action';

/** Everything the form edits except the post-completion draft. */
export interface TaskFormState {
  repo_id: string;
  task_key: string;
  title: string;
  task_type: TaskType;
  description: string;
  acceptance: string;
  git_flow: GitFlow;
  claude_mode: string;
  agent_vendor: AgentVendor;
  claude_model: string;
  backup_vendor: AgentVendor;
  backup_model: string;
  max_turns: number | null;
  skip_verify: boolean;
}

/** The create/update body; the key order is part of the contract. */
export function buildTaskRequestBody(
  formData: TaskFormState,
  postCompletionAction: PostCompletionAction | null,
) {
  return {
    post_completion_action: postCompletionAction,
    ...formData,
    // Repo-optional types (skill/research) may have no repository.
    repo_id: formData.repo_id ? parseInt(formData.repo_id) : null,
    priority: 3,
    labels: [],
    mode: 'autonomous',
    claude_model: formData.claude_model.trim() || null,
    backup_vendor: formData.backup_vendor !== formData.agent_vendor ? formData.backup_vendor : null,
    backup_model: formData.backup_model.trim() || null,
    max_turns: formData.max_turns,
  };
}
