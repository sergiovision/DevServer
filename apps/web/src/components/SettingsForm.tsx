'use client';

/**
 * The application settings stored in the `settings` table, plus the
 * Confluence connection kept in .env. The Settings page shows one section at
 * a time (`section`); the others stay mounted but hidden, so an unsaved edit
 * survives switching areas and Save still writes every section's values.
 */
import { useCallback, useEffect, useState } from 'react';
import {
  CCard,
  CCardBody,
  CCardHeader,
  CForm,
  CFormLabel,
  CFormInput,
  CFormSwitch,
  CFormSelect,
  CButton,
  CAlert,
  CRow,
  CCol,
} from '@coreui/react-pro';
import type { AgentVendor, ClaudeMode } from '@/lib/types';
import {
  defaultModelFor,
  modelAfterVendorChange,
  vendorOptions,
} from '@/lib/agent-vendors';
import { useAgentRegistry } from '@/lib/use-agent-registry';
import { secretInputProps } from '@/lib/secret-mask';
import { api, isApiError } from '@/lib/api-client';
import type { SettingsSection } from '@/lib/settings-areas';
import { ModelCombobox } from './ModelCombobox';

interface SettingsFormProps {
  settings: Record<string, unknown>;
  /** The section on show; null hides the whole form (another area is open). */
  section: SettingsSection | null;
}

const SECTION_TITLES: Record<Exclude<SettingsSection, 'confluence'>, string> = {
  general: 'General',
  llm: 'System LLM',
  memory: 'Memory & Reality Gate',
};

/** Settings values arrive as JSON — strip the wrapping quotes if any. */
function unquote(val: unknown): string {
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
      return trimmed.slice(1, -1);
    }
    return trimmed;
  }
  return String(val ?? '');
}

/** Build a clean draft object from the raw settings record. */
function buildDraft(raw: Record<string, unknown>) {
  return {
    max_concurrency: Number(raw.max_concurrency || 2),
    queue_paused: Boolean(raw.queue_paused),
    auto_enqueue: Boolean(raw.auto_enqueue),
    notifications_enabled: raw.notifications_enabled !== false,
    // Blank until the registry loads; then the vendor's default fills it in.
    system_llm_vendor: (unquote(raw.system_llm_vendor) || 'glm') as AgentVendor,
    system_llm_model: unquote(raw.system_llm_model),
    // Billing mode for system LLM calls (Fill Task, DevPlan, decompose, …):
    // 'max' = subscription via vendor CLI, 'api' = direct API key. Default max.
    system_llm_mode: (unquote(raw.system_llm_mode) || 'max') as ClaudeMode,
    // Memory quality + reality abstain gate. 0 / false = off.
    reality_abstain_threshold: Number(raw.reality_abstain_threshold || 0),
    memory_decay_half_life_days: Number(raw.memory_decay_half_life_days || 0),
    memory_archive_days: Number(raw.memory_archive_days || 0),
    memory_iterative_recall: Boolean(raw.memory_iterative_recall),
    // Auto-refresh the code/doc corpus on task success. Defaults on.
    corpus_auto_index: raw.corpus_auto_index !== false,
    // 0 = the worker's built-in budget.
    repo_map_max_chars: Number(raw.repo_map_max_chars || 0),
    // 0 = keep worktrees forever, so an unset value must show the default.
    worktree_retention_days: Number(raw.worktree_retention_days ?? 14),
  };
}

export function SettingsForm({ settings: initial, section }: SettingsFormProps) {
  const agentRegistry = useAgentRegistry();
  const [draft, setDraft] = useState(() => buildDraft(initial));
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState('');

  // ── Local-only state changes (no API call) ─────────────────────────
  const set = useCallback(
    <K extends keyof typeof draft>(key: K, value: (typeof draft)[K]) => {
      setSaved(false);
      setDraft((prev) => ({ ...prev, [key]: value }));
    },
    [],
  );

  // No model stored yet: show the vendor's default once the registry is in,
  // so what is saved always names a model of the selected vendor.
  useEffect(() => {
    if (!agentRegistry) return;
    setDraft((prev) =>
      prev.system_llm_model
        ? prev
        : { ...prev, system_llm_model: defaultModelFor(agentRegistry, prev.system_llm_vendor) },
    );
  }, [agentRegistry]);

  // Vendor change auto-resets model if the current model doesn't belong
  // to the new vendor's suggested list.
  const handleVendorChange = useCallback(
    (next: AgentVendor) => {
      setDraft((prev) => ({
        ...prev,
        system_llm_vendor: next,
        system_llm_model: modelAfterVendorChange(agentRegistry, next, prev.system_llm_model),
      }));
      setSaved(false);
    },
    [agentRegistry],
  );

  // ── Save all settings at once ──────────────────────────────────────
  const handleSave = useCallback(async () => {
    setSaving(true);
    setSaved(false);
    setError('');
    try {
      const pairs: [string, unknown][] = [
        ['max_concurrency', draft.max_concurrency],
        ['queue_paused', draft.queue_paused],
        ['auto_enqueue', draft.auto_enqueue],
        ['notifications_enabled', draft.notifications_enabled],
        ['system_llm_vendor', draft.system_llm_vendor],
        ['system_llm_model', draft.system_llm_model],
        ['system_llm_mode', draft.system_llm_mode],
        ['reality_abstain_threshold', draft.reality_abstain_threshold],
        ['memory_decay_half_life_days', draft.memory_decay_half_life_days],
        ['memory_archive_days', draft.memory_archive_days],
        ['memory_iterative_recall', draft.memory_iterative_recall],
        ['corpus_auto_index', draft.corpus_auto_index],
        ['repo_map_max_chars', draft.repo_map_max_chars],
        ['worktree_retention_days', draft.worktree_retention_days],
      ];
      await Promise.all(
        pairs.map(([key, value]) => api.put('/api/settings', { key, value })),
      );
      setSaved(true);
      setTimeout(() => setSaved(false), 3000);
    } catch {
      setError('Failed to save settings');
    } finally {
      setSaving(false);
    }
  }, [draft]);

  const formSection = section === 'confluence' ? null : section;

  return (
    <>
      <div hidden={formSection === null}>
        <CCard className="mb-4">
          <CCardHeader><strong>{formSection ? SECTION_TITLES[formSection] : ''}</strong></CCardHeader>
          <CCardBody>
            {error && <CAlert color="danger" className="py-2">{error}</CAlert>}
            {saved && <CAlert color="success" className="py-2">Settings saved.</CAlert>}
            <CForm onSubmit={(e) => { e.preventDefault(); handleSave(); }}>
              <div hidden={formSection !== 'general'}>
                <CRow className="mb-3">
                  <CCol md={4}>
                    <CFormLabel>Max Concurrency</CFormLabel>
                    <CFormInput
                      type="number"
                      min="1"
                      max="10"
                      value={String(draft.max_concurrency)}
                      onChange={(e) => set('max_concurrency', parseInt(e.target.value) || 1)}
                    />
                  </CCol>
                  <CCol md={4}>
                    <CFormLabel>Keep worktrees (days)</CFormLabel>
                    <CFormInput
                      type="number"
                      min="0"
                      value={String(draft.worktree_retention_days)}
                      onChange={(e) => set('worktree_retention_days', parseInt(e.target.value) || 0)}
                    />
                    <small className="text-body-secondary">
                      Finished tasks&apos; worktrees are removed after this. 0 = keep forever.
                    </small>
                  </CCol>
                </CRow>

                <CRow className="mb-3">
                  <CCol md={4}>
                    <CFormSwitch
                      label="Queue Paused"
                      checked={draft.queue_paused}
                      onChange={(e) => set('queue_paused', e.target.checked)}
                    />
                  </CCol>
                  <CCol md={4}>
                    <CFormSwitch
                      label="Auto-enqueue on create"
                      checked={draft.auto_enqueue}
                      onChange={(e) => set('auto_enqueue', e.target.checked)}
                    />
                  </CCol>
                  <CCol md={4}>
                    <CFormSwitch
                      label="Notifications enabled"
                      checked={draft.notifications_enabled}
                      onChange={(e) => set('notifications_enabled', e.target.checked)}
                    />
                  </CCol>
                </CRow>
              </div>

              <div hidden={formSection !== 'llm'}>
                <p className="small text-body-secondary">
                  Used by Fill Task and other non-agent features.
                </p>
                <CRow className="mb-3">
                  <CCol md={3}>
                    <CFormLabel className="mb-1">Vendor</CFormLabel>
                    <CFormSelect
                      value={draft.system_llm_vendor}
                      onChange={(e) => handleVendorChange(e.target.value as AgentVendor)}
                    >
                      {vendorOptions(agentRegistry, draft.system_llm_vendor).map((v) => (
                        <option key={v.id} value={v.id}>
                          {v.label}
                        </option>
                      ))}
                    </CFormSelect>
                  </CCol>
                  <CCol md={6}>
                    <CFormLabel className="mb-1">Model</CFormLabel>
                    <ModelCombobox
                      vendor={draft.system_llm_vendor}
                      value={draft.system_llm_model}
                      onChange={(model) => set('system_llm_model', model)}
                    />
                  </CCol>
                  <CCol md={3}>
                    <CFormLabel className="mb-1">Billing</CFormLabel>
                    <CFormSelect
                      value={draft.system_llm_mode}
                      onChange={(e) => set('system_llm_mode', e.target.value as ClaudeMode)}
                    >
                      <option value="max">Max (subscription)</option>
                      <option value="api">API Platform</option>
                    </CFormSelect>
                  </CCol>
                </CRow>
              </div>

              <div hidden={formSection !== 'memory'}>
                <p className="small text-body-secondary">
                  0 / off keeps prior behaviour.
                </p>
                <CRow className="mb-3">
                  <CCol md={3}>
                    <CFormLabel className="mb-1">Abstain threshold</CFormLabel>
                    <CFormInput
                      type="number"
                      min="0"
                      max="100"
                      value={String(draft.reality_abstain_threshold)}
                      onChange={(e) => set('reality_abstain_threshold', parseInt(e.target.value) || 0)}
                    />
                    <small className="text-body-secondary">Block tasks scoring below this (0–100). 0 = off.</small>
                  </CCol>
                  <CCol md={3}>
                    <CFormLabel className="mb-1">Decay half-life (days)</CFormLabel>
                    <CFormInput
                      type="number"
                      min="0"
                      value={String(draft.memory_decay_half_life_days)}
                      onChange={(e) => set('memory_decay_half_life_days', parseInt(e.target.value) || 0)}
                    />
                    <small className="text-body-secondary">Recency weighting in recall. 0 = off (try 90).</small>
                  </CCol>
                  <CCol md={3}>
                    <CFormLabel className="mb-1">Archive after (days)</CFormLabel>
                    <CFormInput
                      type="number"
                      min="0"
                      value={String(draft.memory_archive_days)}
                      onChange={(e) => set('memory_archive_days', parseInt(e.target.value) || 0)}
                    />
                    <small className="text-body-secondary">Archive never-recalled memories. 0 = off (try 180).</small>
                  </CCol>
                  <CCol md={3} className="d-flex align-items-end">
                    <CFormSwitch
                      label="Iterative recall"
                      checked={draft.memory_iterative_recall}
                      onChange={(e) => set('memory_iterative_recall', e.target.checked)}
                    />
                  </CCol>
                  <CCol md={3} className="d-flex flex-column justify-content-end">
                    <CFormSwitch
                      label="Auto-index corpus on success"
                      checked={draft.corpus_auto_index}
                      onChange={(e) => set('corpus_auto_index', e.target.checked)}
                    />
                    <small className="text-body-secondary">Refresh code/doc search index after each task. On by default.</small>
                  </CCol>
                  <CCol md={3}>
                    <CFormLabel className="mb-1">Repo map size (characters)</CFormLabel>
                    <CFormInput
                      type="number"
                      min="0"
                      value={String(draft.repo_map_max_chars)}
                      onChange={(e) => set('repo_map_max_chars', parseInt(e.target.value) || 0)}
                    />
                    <small className="text-body-secondary">Cap on the repo map in each prompt. 0 = built-in default.</small>
                  </CCol>
                </CRow>
              </div>

              <CButton
                type="submit"
                color="primary"
                disabled={saving}
              >
                {saving ? 'Saving…' : 'Save Settings'}
              </CButton>
            </CForm>
          </CCardBody>
        </CCard>
      </div>

      <div hidden={section !== 'confluence'}>
        <ConfluenceSettingsCard />
      </div>
    </>
  );
}

/**
 * Confluence connection (external import source). Values live in .env via
 * the worker's env API — never in the settings table — so the token stays
 * out of the database. Global defaults; repos can carry their own overrides.
 */
function ConfluenceSettingsCard() {
  const [url, setUrl] = useState('');
  const [username, setUsername] = useState('');
  const [token, setToken] = useState('');
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [pinging, setPinging] = useState(false);
  const [ping, setPing] = useState<{ ok: boolean; error?: string } | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const data = await api.get<{ variables?: { key: string; value: string }[] }>('/api/env', {
          cache: 'no-store',
        });
        if (cancelled) return;
        const vars: { key: string; value: string }[] = data.variables || [];
        const val = (k: string) => vars.find((v) => v.key === k)?.value || '';
        setUrl(val('CONFLUENCE_URL'));
        setUsername(val('CONFLUENCE_USERNAME'));
        setToken(val('CONFLUENCE_API_TOKEN'));
      } catch {
        if (!cancelled) setError('Failed to load Confluence configuration');
      } finally {
        if (!cancelled) setLoaded(true);
      }
    })();
    return () => { cancelled = true; };
  }, []);

  const handleSave = useCallback(async () => {
    setSaving(true);
    setSaved(false);
    setError('');
    try {
      await api.put('/api/env', {
        variables: {
          CONFLUENCE_URL: url.trim(),
          CONFLUENCE_USERNAME: username.trim(),
          CONFLUENCE_API_TOKEN: token.trim(),
        },
      });
      // Writing .env is not enough — the running worker holds the settings
      // singleton in memory. Reload it so the new credentials take effect
      // immediately (otherwise ping/import keep seeing "not configured"
      // until the next worker restart).
      await api.post('/api/env/apply').catch(() => {});
      setSaved(true);
      setTimeout(() => setSaved(false), 3000);
    } catch {
      setError('Failed to save Confluence configuration');
    } finally {
      setSaving(false);
    }
  }, [url, username, token]);

  const handlePing = useCallback(async () => {
    setPinging(true);
    setPing(null);
    try {
      setPing(await api.get<{ ok: boolean; error?: string }>('/api/import/confluence/ping', { cache: 'no-store' }));
    } catch (err) {
      // The route relays the probe body verbatim with a non-2xx status, and
      // that body is what the alert shows. ApiError keeps it as `detail`: the
      // whole `{ok: false, error}` object, or just the string when the worker
      // answered FastAPI's `{detail}` (which has no `error`, hence "unknown").
      if (isApiError(err) && !err.isNetworkError) {
        setPing(
          err.detail && typeof err.detail === 'object'
            ? (err.detail as { ok: boolean; error?: string })
            : { ok: false },
        );
      } else {
        setPing({ ok: false, error: 'worker unreachable' });
      }
    } finally {
      setPinging(false);
    }
  }, []);

  return (
    <CCard className="mb-4">
      <CCardHeader>
        <strong>Confluence</strong>{' '}
        <small className="text-body-secondary">
          — external import source. Cloud: email + API token. Data Center: PAT, username blank.
        </small>
      </CCardHeader>
      <CCardBody>
        {error && <CAlert color="danger" className="py-2">{error}</CAlert>}
        {saved && <CAlert color="success" className="py-2">Confluence configuration saved.</CAlert>}
        {ping && (
          <CAlert color={ping.ok ? 'success' : 'danger'} className="py-2">
            {ping.ok ? 'Connection OK.' : `Connection failed: ${ping.error || 'unknown error'}`}
          </CAlert>
        )}
        <CForm onSubmit={(e) => { e.preventDefault(); handleSave(); }}>
          <CRow className="mb-3">
            <CCol md={5}>
              <CFormLabel className="mb-1">Base URL</CFormLabel>
              <CFormInput
                type="url"
                placeholder="https://yourorg.atlassian.net"
                value={url}
                disabled={!loaded}
                onChange={(e) => setUrl(e.target.value)}
              />
            </CCol>
            <CCol md={3}>
              <CFormLabel className="mb-1">Username / Email</CFormLabel>
              <CFormInput
                placeholder="you@company.com"
                value={username}
                disabled={!loaded}
                onChange={(e) => setUsername(e.target.value)}
              />
            </CCol>
            <CCol md={4}>
              <CFormLabel className="mb-1">API Token / PAT</CFormLabel>
              <CFormInput
                type="password"
                {...secretInputProps}
                value={token}
                disabled={!loaded}
                onChange={(e) => setToken(e.target.value)}
              />
            </CCol>
          </CRow>
          <div className="d-flex gap-2">
            <CButton type="submit" color="primary" disabled={saving || !loaded}>
              {saving ? 'Saving…' : 'Save Confluence Settings'}
            </CButton>
            <CButton
              type="button"
              color="secondary"
              variant="outline"
              disabled={pinging}
              onClick={handlePing}
            >
              {pinging ? 'Pinging…' : 'Ping'}
            </CButton>
          </div>
        </CForm>
      </CCardBody>
    </CCard>
  );
}
