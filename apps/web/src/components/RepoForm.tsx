'use client';

import React, { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import {
  CForm,
  CFormLabel,
  CFormInput,
  CFormSelect,
  CFormSwitch,
  CButton,
  CCard,
  CCardBody,
  CCardHeader,
  CRow,
  CCol,
  CAlert,
} from '@coreui/react-pro';
import type { Repo } from '@/lib/types';
import { ModelCombobox } from '@/components/ModelCombobox';
import { defaultModelFor } from '@/lib/agent-vendors';
import { useAgentRegistry } from '@/lib/use-agent-registry';
import { secretInputProps } from '@/lib/secret-mask';
import { api, errorMessage } from '@/lib/api-client';

interface RepoFormProps {
  repo?: Repo;
}

export function RepoForm({ repo }: RepoFormProps) {
  const router = useRouter();
  const isEdit = !!repo;
  const agentRegistry = useAgentRegistry();

  const [formData, setFormData] = useState({
    name: repo?.name || '',
    provider: repo?.provider || 'local',
    gitea_url: repo?.gitea_url || '',
    gitea_owner: repo?.gitea_owner || '',
    gitea_repo: repo?.gitea_repo || '',
    clone_url: repo?.clone_url || '',
    default_branch: repo?.default_branch || 'main',
    build_cmd: repo?.build_cmd || '',
    test_cmd: repo?.test_cmd || '',
    lint_cmd: repo?.lint_cmd || '',
    pre_cmd: repo?.pre_cmd || '',
    // New repos get the registry's default model once it has loaded.
    claude_model: repo?.claude_model || '',
    claude_allowed_tools: repo?.claude_allowed_tools || '',
    gitea_token: repo?.gitea_token || '',
    max_retries: repo?.max_retries?.toString() || '3',
    timeout_minutes: repo?.timeout_minutes?.toString() || '30',
    active: repo?.active ?? true,
    inherit_mcp: repo?.inherit_mcp ?? false,
  });
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (isEdit || !agentRegistry) return;
    setFormData((prev) =>
      prev.claude_model ? prev : { ...prev, claude_model: defaultModelFor(agentRegistry, 'anthropic') },
    );
  }, [isEdit, agentRegistry]);
  const [reindexing, setReindexing] = useState(false);
  const [notice, setNotice] = useState('');

  const handleReindex = async () => {
    if (!repo) return;
    setReindexing(true);
    setError('');
    setNotice('');
    try {
      await api.post(`/api/repos/${repo.id}/reindex`);
      setNotice('Reindexing started — the repository memory is rebuilding in the background.');
    } catch (err: unknown) {
      setError(errorMessage(err, 'Failed to reindex'));
    } finally {
      setReindexing(false);
    }
  };

  const isLocal = formData.provider === 'local';

  const handleChange = (
    e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>,
  ) => {
    const target = e.target as HTMLInputElement;
    const value = target.type === 'checkbox' ? target.checked : target.value;
    setFormData((prev) => {
      const next = { ...prev, [target.name]: value };
      // Auto-detect the provider from the clone URL host as the user types
      // it. They can still override via the Provider select afterwards.
      // An explicitly chosen Local Git provider is never overridden.
      if (
        target.name === 'clone_url' &&
        typeof value === 'string' &&
        prev.provider !== 'local'
      ) {
        next.provider = /^https?:\/\/([^/@]+@)?github\.com\//i.test(value)
          ? 'github'
          : 'gitea';
      }
      return next;
    });
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError('');

    try {
      const body = {
        ...formData,
        max_retries: parseInt(formData.max_retries),
        timeout_minutes: parseInt(formData.timeout_minutes),
        // Local Git repos are defined only by their Local Root Folder
        // (gitea_url) — clear remote-only fields so stale values from a
        // previous provider choice are never persisted.
        ...(isLocal
          ? { clone_url: '', gitea_token: '', gitea_owner: '', gitea_repo: '' }
          : {}),
      };

      if (isLocal && !formData.gitea_url.trim()) {
        throw new Error('Local Root Folder is required for a Local Git repository');
      }

      const url = isEdit ? `/api/repos/${repo!.id}` : '/api/repos';
      if (isEdit) await api.patch(url, body);
      else await api.post(url, body);

      router.push('/repos');
      router.refresh();
    } catch (err: unknown) {
      setError(errorMessage(err, 'An error occurred'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <CCard>
      <CCardHeader>
        <strong>{isEdit ? 'Edit Repository' : 'Add Repository'}</strong>
      </CCardHeader>
      <CCardBody>
        {error && <CAlert color="danger">{error}</CAlert>}
        {notice && <CAlert color="success">{notice}</CAlert>}
        <CForm onSubmit={handleSubmit}>
          <CRow className="mb-3">
            <CCol md={4}>
              <CFormLabel>Name</CFormLabel>
              <CFormInput name="name" value={formData.name} onChange={handleChange} required />
            </CCol>
            <CCol md={2}>
              <CFormLabel>Provider</CFormLabel>
              <CFormSelect name="provider" value={formData.provider} onChange={handleChange}>
                <option value="gitea">Gitea</option>
                <option value="github">GitHub</option>
                <option value="local">Local Git</option>
              </CFormSelect>
            </CCol>
            <CCol md={6}>
              <CFormLabel>Clone URL{isLocal ? ' (not needed)' : ''}</CFormLabel>
              <CFormInput
                name="clone_url"
                value={isLocal ? '' : formData.clone_url}
                onChange={handleChange}
                placeholder={isLocal ? '' : 'https://github.com/owner/repo.git'}
                required={!isLocal}
                disabled={isLocal}
              />
            </CCol>
          </CRow>

          <CRow className="mb-3">
            <CCol md={isLocal ? 6 : 3}>
              <CFormLabel>
                {isLocal
                  ? 'Local Root Folder'
                  : formData.provider === 'github'
                    ? 'Host URL (optional)'
                    : 'Gitea URL'}
              </CFormLabel>
              <CFormInput
                name="gitea_url"
                value={formData.gitea_url}
                onChange={handleChange}
                placeholder={
                  isLocal
                    ? '/path/to/local/git/repo'
                    : formData.provider === 'github'
                      ? 'https://github.com'
                      : 'https://gitea.example.com'
                }
                required={isLocal}
              />
            </CCol>
            <CCol md={isLocal ? 2 : 3}>
              <CFormLabel>Owner{isLocal ? ' (not needed)' : ''}</CFormLabel>
              <CFormInput
                name="gitea_owner"
                value={isLocal ? '' : formData.gitea_owner}
                onChange={handleChange}
                placeholder={isLocal ? '' : 'org or user'}
                disabled={isLocal}
              />
            </CCol>
            <CCol md={isLocal ? 2 : 3}>
              <CFormLabel>Repo{isLocal ? ' (not needed)' : ''}</CFormLabel>
              <CFormInput
                name="gitea_repo"
                value={isLocal ? '' : formData.gitea_repo}
                onChange={handleChange}
                placeholder={isLocal ? '' : 'repository name'}
                disabled={isLocal}
              />
            </CCol>
            <CCol md={isLocal ? 2 : 3}>
              <CFormLabel>
                {isLocal
                  ? 'Token (not needed)'
                  : formData.provider === 'github'
                    ? 'GitHub Token'
                    : 'Gitea Token'}
              </CFormLabel>
              <CFormInput
                name="gitea_token"
                type="password"
                {...secretInputProps}
                value={isLocal ? '' : formData.gitea_token}
                onChange={handleChange}
                placeholder={isLocal ? '' : formData.provider === 'github' ? 'ghp_… (repo scope)' : 'API token'}
                disabled={isLocal}
              />
            </CCol>
          </CRow>

          <CRow className="mb-3">
            <CCol md={3}>
              <CFormLabel>Default Branch</CFormLabel>
              <CFormInput name="default_branch" value={formData.default_branch} onChange={handleChange} />
            </CCol>
            <CCol md={3}>
              <CFormLabel>Default Claude Model</CFormLabel>
              <ModelCombobox
                name="claude_model"
                value={formData.claude_model}
                onChange={(v) => setFormData((prev) => ({ ...prev, claude_model: v }))}
              />
            </CCol>
            <CCol md={3}>
              <CFormLabel>Max Retries</CFormLabel>
              <CFormInput type="number" name="max_retries" value={formData.max_retries} onChange={handleChange} />
            </CCol>
            <CCol md={3}>
              <CFormLabel>Timeout (min)</CFormLabel>
              <CFormInput type="number" name="timeout_minutes" value={formData.timeout_minutes} onChange={handleChange} />
            </CCol>
          </CRow>

          <CRow className="mb-3">
            <CCol md={6}>
              <CFormLabel>Build Command</CFormLabel>
              <CFormInput name="build_cmd" value={formData.build_cmd} onChange={handleChange} />
            </CCol>
            <CCol md={6}>
              <CFormLabel>Test Command</CFormLabel>
              <CFormInput name="test_cmd" value={formData.test_cmd} onChange={handleChange} />
            </CCol>
          </CRow>

          <CRow className="mb-3">
            <CCol md={6}>
              <CFormLabel>Lint Command</CFormLabel>
              <CFormInput name="lint_cmd" value={formData.lint_cmd} onChange={handleChange} />
            </CCol>
            <CCol md={6}>
              <CFormLabel>Pre Command</CFormLabel>
              <CFormInput name="pre_cmd" value={formData.pre_cmd} onChange={handleChange} />
            </CCol>
          </CRow>

          <div className="mb-3">
            <CFormLabel>Allowed Tools</CFormLabel>
            <CFormInput
              name="claude_allowed_tools"
              value={formData.claude_allowed_tools}
              onChange={handleChange}
              placeholder="Comma separated tool names"
            />
          </div>

          <div className="mb-3">
            <CFormSwitch
              name="inherit_mcp"
              label="Load the host's MCP servers"
              checked={formData.inherit_mcp}
              onChange={handleChange}
            />
            <small className="text-body-secondary">
              Off by default: every server&apos;s tool list is sent with each request and costs tokens.
            </small>
          </div>

          <div className="mb-3">
            <CFormSwitch
              name="active"
              label="Active"
              checked={formData.active}
              onChange={handleChange}
            />
          </div>

          {isEdit && (
            <CRow className="mb-3">
              <CCol>
                <CFormLabel className="fw-semibold">Index Info</CFormLabel>
                <div className="d-flex gap-4">
                  <div>
                    <span className="text-body-secondary small me-1">Code</span>
                    {repo!.corpus_code_chunks ? (
                      <span
                        className="font-monospace small"
                        title={`${repo!.corpus_code_chunks} chunks across ${repo!.corpus_code_files} files`}
                      >
                        {repo!.corpus_code_chunks.toLocaleString()} / {(repo!.corpus_code_files ?? 0).toLocaleString()}
                      </span>
                    ) : (
                      <span className="text-body-secondary">—</span>
                    )}
                  </div>
                  <div>
                    <span className="text-body-secondary small me-1">Doc</span>
                    {repo!.corpus_doc_chunks ? (
                      <span
                        className="font-monospace small"
                        title={`${repo!.corpus_doc_chunks} chunks across ${repo!.corpus_doc_files} files`}
                      >
                        {repo!.corpus_doc_chunks.toLocaleString()} / {(repo!.corpus_doc_files ?? 0).toLocaleString()}
                      </span>
                    ) : (
                      <span className="text-body-secondary">—</span>
                    )}
                  </div>
                </div>
              </CCol>
            </CRow>
          )}

          <div className="d-flex gap-2">
            <CButton type="submit" color="primary" disabled={saving}>
              {saving ? 'Saving...' : isEdit ? 'Update' : 'Create'}
            </CButton>
            <CButton type="button" color="secondary" variant="outline" onClick={() => router.back()}>
              Cancel
            </CButton>
            {isEdit && (
              <CButton
                type="button"
                color="info"
                variant="outline"
                disabled={reindexing}
                onClick={handleReindex}
              >
                {reindexing ? 'Reindexing...' : 'Reindex'}
              </CButton>
            )}
            {isEdit && (
              <CButton
                type="button"
                color="danger"
                variant="outline"
                className="ms-auto"
                onClick={async () => {
                  if (confirm('Delete this repository?')) {
                    await api.delete(`/api/repos/${repo!.id}`).catch(() => undefined);
                    router.push('/repos');
                  }
                }}
              >
                Delete
              </CButton>
            )}
          </div>
        </CForm>
      </CCardBody>
    </CCard>
  );
}
