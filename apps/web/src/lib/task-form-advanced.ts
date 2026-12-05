/**
 * The task form's collapsible Advanced section: which run settings differ
 * from a fresh create form, the one-line summary the collapsed header shows,
 * and when the section must open by itself. Pure, so "no setting in effect is
 * ever folded away unseen" is testable without a DOM.
 */
import {
  describePostCompletionAction,
  draftToAction,
  type PostCompletionDraft,
} from './post-completion-action';

/** localStorage key for the operator's open/closed choice. */
export const ADVANCED_OPEN_KEY = 'devserver:taskForm.advancedOpen';

/** What a fresh create form starts with (models come from the agent registry). */
export const ADVANCED_DEFAULTS = {
  agentVendor: 'anthropic',
  claudeMode: 'max',
  backupVendor: 'anthropic',
} as const;

export interface AdvancedInput {
  agentVendor: string;
  claudeModel: string;
  /** The primary vendor's default model; null while the registry is loading. */
  defaultModel: string | null;
  claudeMode: string;
  backupVendor: string;
  backupModel: string;
  /** The default backup vendor's default model; null while the registry is loading. */
  defaultBackupModel: string | null;
  postCompletion: PostCompletionDraft;
}

export type AdvancedField = 'agent' | 'billing' | 'backup' | 'post_completion';

export interface AdvancedDiff {
  field: AdvancedField;
  /** Its piece of the collapsed header's summary. */
  label: string;
}

/** Longest summary piece for free text, so the header stays one line. */
const MAX_PIECE_LENGTH = 40;

function clip(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

// A model only counts once its default is known; otherwise the registry
// arriving after mount would flash every fresh form open.
function modelDiffers(model: string, defaultModel: string | null): boolean {
  return defaultModel !== null && model.trim() !== defaultModel;
}

function postCompletionLabel(draft: PostCompletionDraft): string {
  const parsed = draftToAction(draft);
  if (!parsed.ok || parsed.value === null) return `Then: ${draft.kind} (incomplete)`;
  return clip(`Then: ${describePostCompletionAction(parsed.value)}`, MAX_PIECE_LENGTH);
}

/** Every Advanced field holding a non-default value, in display order. */
export function advancedDiffs(v: AdvancedInput): AdvancedDiff[] {
  const out: AdvancedDiff[] = [];
  const add = (field: AdvancedField, label: string) => out.push({ field, label });

  if (v.agentVendor !== ADVANCED_DEFAULTS.agentVendor || modelDiffers(v.claudeModel, v.defaultModel)) {
    const model = v.claudeModel.trim() || 'repo default';
    add('agent', clip(`Agent: ${v.agentVendor}/${model}`, MAX_PIECE_LENGTH));
  }
  if (v.claudeMode !== ADVANCED_DEFAULTS.claudeMode) {
    add('billing', v.claudeMode === 'api' ? 'API billing' : `Billing: ${v.claudeMode}`);
  }
  if (v.backupVendor !== ADVANCED_DEFAULTS.backupVendor || modelDiffers(v.backupModel, v.defaultBackupModel)) {
    const model = v.backupModel.trim() || 'primary model';
    add('backup', clip(`Backup: ${v.backupVendor}/${model}`, MAX_PIECE_LENGTH));
  }
  if (v.postCompletion.kind !== 'none') add('post_completion', postCompletionLabel(v.postCompletion));
  return out;
}

/** The collapsed header's one line, e.g. "API billing · Backup: openai/gpt-latest". */
export function advancedSummary(diffs: AdvancedDiff[]): string {
  return diffs.length === 0 ? 'defaults' : diffs.map((d) => d.label).join(' · ');
}

/** Identity of the set of non-default fields (not their values). */
export function advancedDiffKey(diffs: AdvancedDiff[]): string {
  return diffs.map((d) => d.field).join(',');
}

/**
 * Whether the section must open itself: a template, prefill, Fill Task or an
 * edited task made a new set of fields non-default. Keyed on WHICH fields
 * differ, so collapsing it again sticks until another field changes.
 */
export function shouldAutoOpen(previousKey: string, key: string): boolean {
  return key !== '' && key !== previousKey;
}
