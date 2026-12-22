/**
 * Stored secrets are never sent to the browser. A set one is shown as this
 * mask; sending the mask back unchanged means "keep what is stored".
 *
 * Mirrors `SECRET_MASK` in `apps/worker/src/routes/env_config.py`.
 */
export const SECRET_MASK = '\u2022'.repeat(8);

const REPO_SECRETS = ['gitea_token', 'confluence_token'] as const;

/** A `repos` row that is safe to send to the browser. */
export function maskRepoSecrets<T extends object>(repo: T): T {
  const masked = { ...repo } as Record<string, unknown>;
  for (const key of REPO_SECRETS) if (masked[key]) masked[key] = SECRET_MASK;
  return masked as T;
}

/** Input props for a secret field: the first keystroke replaces the mask. */
export const secretInputProps = {
  autoComplete: 'off',
  onFocus: (e: { target: { value: string; select: () => void } }) => {
    if (e.target.value === SECRET_MASK) e.target.select();
  },
};
