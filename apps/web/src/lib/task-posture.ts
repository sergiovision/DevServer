/**
 * The posture line on the task page: where a run works and what it does with
 * git, read off data the page already holds, so an operator sees the blast
 * radius before pressing Enqueue.
 *
 * Wording follows CLAUDE.md (*Git host providers*, *Task types*); the worker
 * stays the behavioural authority — in particular it runs a local repo's
 * `commit` / `branch` flow as `patch` (runner/context.py), mirrored here.
 */

import type { GitFlow } from './types';
import { taskTypeEntry } from './task-types';

export type PostureTone = 'neutral' | 'info' | 'warning';

export interface PostureSegment {
  key: 'workspace' | 'git';
  label: string;
  /** One sentence, shown as the segment's tooltip and read by screen readers. */
  tooltip: string;
  tone: PostureTone;
}

export interface PostureInput {
  task_type: string;
  git_flow?: GitFlow | string | null;
  repo_id?: number | null;
  repo_provider?: string | null;
}

export const GIT_FLOW_LABELS: Record<GitFlow, string> = {
  untracked: 'Untracked',
  commit: 'Direct commit',
  patch: 'Patch',
  branch: 'Branch + PR',
};

const REMOTE_GIT_FLOW_HINTS: Record<GitFlow, string> = {
  untracked: 'The agent edits files only — nothing is committed, pushed or opened as a pull request.',
  commit: 'The work is squash-merged straight onto the default branch — no pull request.',
  patch: 'The work is exported as a combined.mbox patch file — nothing is pushed and no pull request is opened.',
  branch: 'The work is pushed to agent/<task-key> and a pull request is opened.',
};

/** A local repo only knows these two flows; anything else runs as `patch`. */
type LocalGitFlow = 'untracked' | 'patch';

const LOCAL_GIT_FLOW_HINTS: Record<LocalGitFlow, string> = {
  untracked: 'The agent edits files directly in the Local Root Folder — no branch, no commit, and it never pushes.',
  patch: 'The agent commits on a local agent/<task-key> branch, patches are generated in place and it never pushes.',
};

const FLOW_TONE: Record<GitFlow, PostureTone> = {
  untracked: 'neutral',
  patch: 'neutral',
  branch: 'info',
  commit: 'warning',
};

const NEVER_PUSHES = 'never pushes';

function isGitFlow(v: unknown): v is GitFlow {
  return typeof v === 'string' && Object.prototype.hasOwnProperty.call(GIT_FLOW_LABELS, v);
}

function localFlow(flow: GitFlow): LocalGitFlow {
  return flow === 'untracked' ? 'untracked' : 'patch';
}

function workspaceSegment(hasRepo: boolean, local: boolean, light: boolean): PostureSegment {
  if (!hasRepo) {
    return {
      key: 'workspace',
      label: 'No repository',
      tooltip: 'The run is not tied to any repository and touches no checkout.',
      tone: 'neutral',
    };
  }
  if (local) {
    return {
      key: 'workspace',
      label: 'Local folder',
      tooltip: 'The agent works in place in the repository’s Local Root Folder — there is no worktree copy.',
      tone: 'neutral',
    };
  }
  return {
    key: 'workspace',
    label: 'Worktree',
    tooltip: light
      ? 'The run works inside a clean git worktree of the repository, under its repository lock.'
      : 'The agent works in its own git worktree of the repository, isolated from other tasks.',
    tone: 'neutral',
  };
}

function lightGitSegment(local: boolean): PostureSegment {
  return {
    key: 'git',
    label: local ? `No git, ${NEVER_PUSHES}` : 'No git',
    tooltip: local
      ? `The run commits nothing, opens no pull request and ${NEVER_PUSHES}; its result goes to the Task Log.`
      : 'The run commits nothing, pushes nothing and opens no pull request; its result goes to the Task Log.',
    tone: 'neutral',
  };
}

function deliveryGitSegment(flow: GitFlow, local: boolean): PostureSegment {
  if (local) {
    const effective = localFlow(flow);
    return {
      key: 'git',
      label: `${GIT_FLOW_LABELS[effective]}, ${NEVER_PUSHES}`,
      tooltip: LOCAL_GIT_FLOW_HINTS[effective],
      tone: 'neutral',
    };
  }
  return {
    key: 'git',
    label: GIT_FLOW_LABELS[flow],
    tooltip: REMOTE_GIT_FLOW_HINTS[flow],
    tone: FLOW_TONE[flow],
  };
}

/** Always two segments: the workspace, then the git delivery. */
export function taskPosture(input: PostureInput): PostureSegment[] {
  const hasRepo = input.repo_id != null;
  const local = hasRepo && input.repo_provider === 'local';
  // Types without a git-flow control (skill, research) never commit or push.
  const light = !taskTypeEntry(input.task_type).showGitFlow;
  const flow = isGitFlow(input.git_flow) ? input.git_flow : 'untracked';
  return [
    workspaceSegment(hasRepo, local, light),
    light ? lightGitSegment(local) : deliveryGitSegment(flow, local),
  ];
}
