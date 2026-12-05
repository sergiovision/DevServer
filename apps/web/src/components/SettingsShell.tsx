'use client';

/**
 * The Settings page: a list of areas on the left, the selected area's card on
 * the right — one card at a time, so nothing needs a long page scroll.
 *
 * Every form stays mounted while its area is hidden, so an unsaved edit is not
 * lost by clicking another area. The selection lives in `?area=` so an area
 * can be linked; environment groups come from the worker's env schema and are
 * listed once it has loaded.
 */
import { useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { CListGroup, CListGroupItem } from '@coreui/react-pro';
import { SettingsForm } from '@/components/SettingsForm';
import { EnvSettingsForm } from '@/components/EnvSettingsForm';
import { DatabaseSettingsCard } from '@/components/DatabaseConfigFields';
import {
  APP_AREAS,
  envAreas,
  envGroupOfArea,
  resolveSettingsArea,
  sectionOfArea,
  type SettingsAreaDef,
} from '@/lib/settings-areas';

/**
 * Writes `?area=` with `history.replaceState`, not the router: Next syncs it
 * into `useSearchParams`, and a router navigation would re-run this
 * server-rendered page (and its settings query) on every click.
 */
function writeAreaParam(id: string) {
  const url = new URL(window.location.href);
  url.searchParams.set('area', id);
  window.history.replaceState(window.history.state, '', url);
}

export function SettingsShell({
  settings,
  deployMode,
}: {
  settings: Record<string, unknown>;
  deployMode: string;
}) {
  // null until the env schema has loaded; see resolveSettingsArea.
  const [envGroups, setEnvGroups] = useState<string[] | null>(null);
  const active = resolveSettingsArea(useSearchParams().get('area'), envGroups);

  const item = (area: SettingsAreaDef) => (
    <CListGroupItem
      key={area.id}
      as="button"
      type="button"
      active={area.id === active}
      onClick={() => writeAreaParam(area.id)}
    >
      {area.label}
    </CListGroupItem>
  );

  return (
    <div className="settings-layout">
      <nav className="settings-nav" aria-label="Settings areas">
        <div className="settings-nav-heading">Application</div>
        <CListGroup className="mb-2">{APP_AREAS.map(item)}</CListGroup>
        <div className="settings-nav-heading">Environment</div>
        <CListGroup>{envAreas(envGroups).map(item)}</CListGroup>
      </nav>
      <div className="settings-pane">
        <SettingsForm settings={settings} section={sectionOfArea(active)} />
        <div hidden={active !== 'database'}>
          <DatabaseSettingsCard deployMode={deployMode} />
        </div>
        <EnvSettingsForm activeGroup={envGroupOfArea(active)} onGroups={setEnvGroups} />
      </div>
    </div>
  );
}
