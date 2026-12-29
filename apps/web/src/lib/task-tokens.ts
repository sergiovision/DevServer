/**
 * task-tokens — what a task's `token_usage` events add up to, per run and in
 * total, for the Run History table.
 *
 * One event is one agent call. The total is summed from the events rather
 * than read from `token_usage_total`, because that event covers a single
 * execution of the task and the table lists every execution.
 */
import type { TaskEvent } from './types';

export interface TaskTokens {
  /** Tokens by `task_runs.id`; a run whose CLI reported none is absent. */
  byRun: Record<number, number>;
  total: number;
}

export function sumTaskTokens(events: Pick<TaskEvent, 'run_id' | 'payload'>[]): TaskTokens {
  const byRun: Record<number, number> = {};
  let total = 0;
  for (const { run_id, payload } of events) {
    const tokens = Number(payload?.attempt_total);
    if (!Number.isFinite(tokens) || tokens <= 0) continue;
    total += tokens;
    if (run_id !== null) byRun[run_id] = (byRun[run_id] ?? 0) + tokens;
  }
  return { byRun, total };
}

/** "950", "12.3k", "4.1M"; a dash when nothing was reported. */
export function formatTokenCount(tokens: number | undefined): string {
  if (!tokens) return '-';
  if (tokens < 1000) return String(tokens);
  if (tokens < 999_950) return `${(tokens / 1000).toFixed(1)}k`;
  return `${(tokens / 1_000_000).toFixed(1)}M`;
}
