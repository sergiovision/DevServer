/**
 * Sidebar rail / drawer decisions, kept pure so they are tested without a DOM.
 *
 * Why it exists: the sidebar is a 184px ↔ 48px rail on desktop and an
 * off-canvas drawer on mobile, and one header button drives both. The
 * stored preference, the breakpoint contract with globals.css and the toggle
 * labels used to live inline in AppShell, where a markup/CSS disagreement
 * (a "collapsed" drawer on a phone) went unnoticed. AppShell now only wires
 * these functions to React state and localStorage.
 */

/** localStorage key for the operator's rail preference ('1' collapsed, '0' expanded). */
export const SIDEBAR_COLLAPSED_KEY = 'devserver.sidebar.collapsed';

/** The rail-vs-drawer breakpoint. Must match the media queries in globals.css. */
export const SIDEBAR_DESKTOP_QUERY = '(min-width: 768px)';

/**
 * Routes that want the whole viewport: minimal content padding and no footer.
 * The sidebar keeps the operator's expanded/collapsed choice on them.
 */
export const DENSE_ROUTES: readonly string[] = ['/sessions', '/ideas', '/logs'];

/** The subset of `Storage` this module touches, so tests can pass a fake. */
export type SidebarStorage = Pick<Storage, 'getItem' | 'setItem'>;

/** A stored value means "collapsed" only when it is exactly '1'. */
export function parseCollapsed(stored: string | null | undefined): boolean {
  return stored === '1';
}

export function serializeCollapsed(collapsed: boolean): '1' | '0' {
  return collapsed ? '1' : '0';
}

/** Reads the preference; unavailable or throwing storage means expanded. */
export function readCollapsed(storage: SidebarStorage | null | undefined): boolean {
  if (!storage) return false;
  try {
    return parseCollapsed(storage.getItem(SIDEBAR_COLLAPSED_KEY));
  } catch {
    return false;
  }
}

/** Persists the preference; a storage failure only loses it for next visit. */
export function writeCollapsed(storage: SidebarStorage | null | undefined, collapsed: boolean): void {
  if (!storage) return;
  try {
    storage.setItem(SIDEBAR_COLLAPSED_KEY, serializeCollapsed(collapsed));
  } catch {
    /* the toggle still works for this session */
  }
}

/** The rail only exists on desktop; on mobile the drawer always shows labels. */
export function effectiveRailCollapsed(collapsed: boolean, isDesktop: boolean): boolean {
  return collapsed && isDesktop;
}

/**
 * Value for `--app-sidebar-width`, which fixed-position elements (the Ask
 * Agent button) use as their left gutter. The mobile drawer takes no layout
 * width, so the gutter there is 0.
 */
export function sidebarWidthVar(isDesktop: boolean, railCollapsed: boolean): string {
  if (!isDesktop) return '0px';
  return railCollapsed
    ? 'var(--app-sidebar-width-collapsed)'
    : 'var(--app-sidebar-width-expanded)';
}

export interface SidebarToggleState {
  isDesktop: boolean;
  collapsed: boolean;
  drawerOpen: boolean;
}

/**
 * What the header button does: toggles the rail on desktop (and the new
 * value must be persisted), opens/closes the drawer on mobile (never
 * persisted — a drawer left open would be in the way on the next visit).
 */
export function toggleSidebar(state: SidebarToggleState): SidebarToggleState & { persist: boolean } {
  if (state.isDesktop) {
    return { ...state, collapsed: !state.collapsed, persist: true };
  }
  return { ...state, drawerOpen: !state.drawerOpen, persist: false };
}

export interface SidebarToggleLabels {
  /** Tooltip text. */
  title: string;
  /** Accessible name. */
  ariaLabel: string;
  ariaExpanded: boolean;
}

/**
 * Labels for the header button. Below the breakpoint it opens a drawer —
 * calling it "Collapse sidebar" there would describe a control that does not
 * exist on mobile.
 */
export function sidebarToggleLabels(state: SidebarToggleState): SidebarToggleLabels {
  if (state.isDesktop) {
    return {
      title: state.collapsed ? 'Expand sidebar' : 'Collapse sidebar',
      ariaLabel: state.collapsed ? 'Expand navigation' : 'Collapse navigation',
      ariaExpanded: !state.collapsed,
    };
  }
  return {
    title: state.drawerOpen ? 'Close menu' : 'Open menu',
    ariaLabel: state.drawerOpen ? 'Close navigation' : 'Open navigation',
    ariaExpanded: state.drawerOpen,
  };
}

/** True for routes that get the dense, footer-less layout. */
export function isDenseRoute(pathname: string | null | undefined): boolean {
  if (!pathname) return false;
  return DENSE_ROUTES.some((route) => pathname === route || pathname.startsWith(`${route}/`));
}
