/**
 * The Settings page's areas, stated once: `SettingsShell` draws its area list
 * from here and resolves the `?area=` query parameter with these helpers, so
 * a link to an area keeps working and an unknown one lands somewhere sensible.
 *
 * Application areas are fixed. Environment areas are the worker's env schema
 * groups, known only once `/api/env` has answered, and are addressed as
 * `env:<group>`.
 */

/** The sections `SettingsForm` draws, one per area. */
export type SettingsSection = 'general' | 'llm' | 'memory' | 'confluence';

export interface SettingsAreaDef {
  id: string;
  label: string;
}

export const APP_AREAS = [
  { id: 'general', label: 'General' },
  { id: 'llm', label: 'System LLM' },
  { id: 'memory', label: 'Memory & Reality Gate' },
  { id: 'confluence', label: 'Confluence Import' },
  { id: 'database', label: 'Database' },
] as const satisfies readonly SettingsAreaDef[];

export const DEFAULT_AREA_ID: string = APP_AREAS[0].id;

export const ENV_AREA_PREFIX = 'env:';

/** Shown while the env schema loads, or when it could not be loaded. */
const ENV_FALLBACK_LABEL = 'Environment';

const SETTINGS_SECTIONS: readonly string[] = ['general', 'llm', 'memory', 'confluence'];

/** The `?area=` id of an environment group. */
export function envAreaId(group: string): string {
  return `${ENV_AREA_PREFIX}${group}`;
}

/**
 * The environment areas for the loaded group names. With none (still loading,
 * or the load failed) a single fallback area keeps the form reachable, so its
 * spinner or error message has somewhere to show.
 */
export function envAreas(groups: readonly string[] | null): SettingsAreaDef[] {
  if (!groups || groups.length === 0) {
    return [{ id: envAreaId(''), label: ENV_FALLBACK_LABEL }];
  }
  return groups.map((g) => ({ id: envAreaId(g), label: g }));
}

/**
 * The area a `?area=` value addresses, or the first area when it addresses
 * none. While the env groups are still loading (`null`) any `env:` value is
 * taken on trust, so a link to an environment group survives the first render.
 */
export function resolveSettingsArea(
  param: string | null | undefined,
  envGroups: readonly string[] | null,
): string {
  if (!param) return DEFAULT_AREA_ID;
  if (APP_AREAS.some((a) => a.id === param)) return param;
  if (param.startsWith(ENV_AREA_PREFIX)) {
    if (envGroups === null) return param;
    if (envAreas(envGroups).some((a) => a.id === param)) return param;
  }
  return DEFAULT_AREA_ID;
}

/** The `SettingsForm` section an area id shows, or null for any other area. */
export function sectionOfArea(id: string): SettingsSection | null {
  return SETTINGS_SECTIONS.includes(id) ? (id as SettingsSection) : null;
}

/** The environment group an area id shows, or null for an application area. */
export function envGroupOfArea(id: string): string | null {
  return id.startsWith(ENV_AREA_PREFIX) ? id.slice(ENV_AREA_PREFIX.length) : null;
}
