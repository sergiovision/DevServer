import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  SIDEBAR_COLLAPSED_KEY,
  effectiveRailCollapsed,
  isDenseRoute,
  parseCollapsed,
  readCollapsed,
  serializeCollapsed,
  sidebarToggleLabels,
  sidebarWidthVar,
  toggleSidebar,
  writeCollapsed,
  type SidebarStorage,
} from './sidebar-state';

function memoryStorage(initial: Record<string, string> = {}): SidebarStorage & { data: Record<string, string> } {
  const data = { ...initial };
  return {
    data,
    getItem: (key: string) => data[key] ?? null,
    setItem: (key: string, value: string) => {
      data[key] = value;
    },
  };
}

const throwingStorage: SidebarStorage = {
  getItem: () => {
    throw new Error('blocked');
  },
  setItem: () => {
    throw new Error('blocked');
  },
};

describe('sidebar preference storage', () => {
  // Feature: F-UI-02
  it('persists under the devserver key and round-trips both states', () => {
    assert.equal(SIDEBAR_COLLAPSED_KEY, 'devserver.sidebar.collapsed');
    const storage = memoryStorage();
    writeCollapsed(storage, true);
    assert.equal(storage.data[SIDEBAR_COLLAPSED_KEY], '1');
    assert.equal(readCollapsed(storage), true);
    writeCollapsed(storage, false);
    assert.equal(storage.data[SIDEBAR_COLLAPSED_KEY], '0');
    assert.equal(readCollapsed(storage), false);
  });

  // Feature: F-UI-03
  it('treats anything but exactly "1" as expanded', () => {
    assert.equal(parseCollapsed('1'), true);
    for (const value of ['0', 'true', '', ' 1', null, undefined]) {
      assert.equal(parseCollapsed(value), false, String(value));
    }
    assert.equal(serializeCollapsed(true), '1');
    assert.equal(serializeCollapsed(false), '0');
  });

  // Feature: F-UI-04
  it('falls back to expanded when storage is missing or throws', () => {
    assert.equal(readCollapsed(undefined), false);
    assert.equal(readCollapsed(null), false);
    assert.equal(readCollapsed(throwingStorage), false);
    assert.doesNotThrow(() => writeCollapsed(throwingStorage, true));
    assert.doesNotThrow(() => writeCollapsed(undefined, true));
  });
});

describe('rail vs drawer', () => {
  // Feature: F-UI-05
  it('collapses the rail only on desktop', () => {
    assert.equal(effectiveRailCollapsed(true, true), true);
    assert.equal(effectiveRailCollapsed(true, false), false);
    assert.equal(effectiveRailCollapsed(false, true), false);
  });

  // Feature: F-UI-06
  it('publishes the gutter width: 0 on mobile, rail width on desktop', () => {
    assert.equal(sidebarWidthVar(false, false), '0px');
    assert.equal(sidebarWidthVar(false, true), '0px');
    assert.equal(sidebarWidthVar(true, false), 'var(--app-sidebar-width-expanded)');
    assert.equal(sidebarWidthVar(true, true), 'var(--app-sidebar-width-collapsed)');
  });

  // Feature: F-UI-07
  it('toggles and persists the rail on desktop, toggles the drawer unpersisted on mobile', () => {
    assert.deepEqual(toggleSidebar({ isDesktop: true, collapsed: false, drawerOpen: false }), {
      isDesktop: true,
      collapsed: true,
      drawerOpen: false,
      persist: true,
    });
    assert.deepEqual(toggleSidebar({ isDesktop: false, collapsed: true, drawerOpen: false }), {
      isDesktop: false,
      collapsed: true,
      drawerOpen: true,
      persist: false,
    });
  });

  // Feature: F-UI-08
  it('labels the button for what it does on each viewport', () => {
    assert.deepEqual(sidebarToggleLabels({ isDesktop: true, collapsed: false, drawerOpen: false }), {
      title: 'Collapse sidebar',
      ariaLabel: 'Collapse navigation',
      ariaExpanded: true,
    });
    assert.deepEqual(sidebarToggleLabels({ isDesktop: true, collapsed: true, drawerOpen: true }), {
      title: 'Expand sidebar',
      ariaLabel: 'Expand navigation',
      ariaExpanded: false,
    });
    assert.deepEqual(sidebarToggleLabels({ isDesktop: false, collapsed: true, drawerOpen: false }), {
      title: 'Open menu',
      ariaLabel: 'Open navigation',
      ariaExpanded: false,
    });
    assert.equal(sidebarToggleLabels({ isDesktop: false, collapsed: false, drawerOpen: true }).title, 'Close menu');
  });
});

describe('isDenseRoute', () => {
  // Feature: F-UI-09
  it('matches the full-viewport routes and their subpaths only', () => {
    assert.equal(isDenseRoute('/sessions'), true);
    assert.equal(isDenseRoute('/sessions/abc'), true);
    assert.equal(isDenseRoute('/ideas'), true);
    assert.equal(isDenseRoute('/logs'), true);
    assert.equal(isDenseRoute('/sessionsx'), false);
    assert.equal(isDenseRoute('/tasks'), false);
    assert.equal(isDenseRoute('/'), false);
    assert.equal(isDenseRoute(null), false);
  });
});
