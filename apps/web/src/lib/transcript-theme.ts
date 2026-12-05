/**
 * The session transcript pane's own colour scheme, independent of the app
 * theme: the Sessions page toggles it so a transcript can be read
 * dark-on-light without flipping the whole dashboard. The choice is
 * remembered per browser; dark is the default because that is the
 * transcript's long-standing look.
 *
 * Each palette is a set of `--st-*` custom properties set on the transcript
 * container; every row and the `.session-md` markdown rules read them.
 */

export type TranscriptTheme = 'dark' | 'light';

export const TRANSCRIPT_THEME_KEY = 'devserver.sessions.transcriptTheme';

export const TRANSCRIPT_PALETTES: Record<TranscriptTheme, Record<`--st-${string}`, string>> = {
  dark: {
    '--st-bg': 'var(--cui-dark, #1a1d23)',
    '--st-fg': '#d4d4d4',
    '--st-notice': '#dcdcaa',
    '--st-link': '#9cdcfe',
    '--st-tool-fg': '#c8c8c8',
    '--st-tool-name': '#569cd6',
    '--st-muted': '#a0a0a0',
    '--st-ok': '#6a9955',
    '--st-error': 'var(--app-terminal-error, #f48771)',
    '--st-pre-bg': 'rgba(255,255,255,0.04)',
    '--st-pre-fg': '#b5b5b5',
    '--st-dim': '#7a7a7a',
    '--st-thinking': '#8a8a8a',
    '--st-label-user': '#6ea8fe',
    '--st-label-assistant': '#adb5bd',
    '--st-md-pre-bg': 'rgba(255,255,255,0.05)',
    '--st-md-code': '#ce9178',
  },
  light: {
    '--st-bg': '#ffffff',
    '--st-fg': '#1f2328',
    '--st-notice': '#795e26',
    '--st-link': '#0451a5',
    '--st-tool-fg': '#24292f',
    '--st-tool-name': '#0b5cad',
    '--st-muted': '#57606a',
    '--st-ok': '#2e7d32',
    '--st-error': '#cf222e',
    '--st-pre-bg': 'rgba(0,0,0,0.04)',
    '--st-pre-fg': '#24292f',
    '--st-dim': '#6e7781',
    '--st-thinking': '#57606a',
    '--st-label-user': '#0b5ed7',
    '--st-label-assistant': '#57606a',
    '--st-md-pre-bg': 'rgba(0,0,0,0.05)',
    '--st-md-code': '#a31515',
  },
};

/** A stored value, or dark when nothing (or anything unknown) was stored. */
export function parseTranscriptTheme(raw: string | null | undefined): TranscriptTheme {
  return raw === 'light' ? 'light' : 'dark';
}

/** The theme a toggle switches to. */
export function nextTranscriptTheme(current: TranscriptTheme): TranscriptTheme {
  return current === 'light' ? 'dark' : 'light';
}
