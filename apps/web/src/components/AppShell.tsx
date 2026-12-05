'use client';

/**
 * The dashboard chrome: sidebar (desktop rail or mobile drawer), sticky
 * header, connectivity strip, page body and footer, plus the page-wide
 * overlays (Ask Agent, command palette, modal window controls).
 *
 * Rail/drawer decisions live in `lib/sidebar-state.ts`; this component only
 * binds them to React state, `matchMedia` and localStorage.
 */

import React, { useCallback, useEffect, useState } from 'react';
import { usePathname } from 'next/navigation';
import {
  CContainer,
  CHeader,
  CHeaderBrand,
  CHeaderNav,
  CNavItem,
  CFooter,
} from '@coreui/react-pro';
import CIcon from '@coreui/icons-react';
import { cilSun, cilMoon, cilMenu } from '@coreui/icons';
import { Sidebar } from './Sidebar';
import { AskAgentLauncher } from './AskAgentLauncher';
import { CommandPalette } from './CommandPalette';
import { ConnectivityBanner } from './ConnectivityBanner';
import { MacModalEnhancer } from './MacModalEnhancer';
import { UpdateNotice } from './UpdateNotice';
import { useTheme } from './ThemeProvider';
import {
  SIDEBAR_DESKTOP_QUERY,
  effectiveRailCollapsed,
  isDenseRoute,
  readCollapsed,
  sidebarToggleLabels,
  sidebarWidthVar,
  toggleSidebar,
  writeCollapsed,
} from '@/lib/sidebar-state';

const HOST_NAME = process.env.NEXT_PUBLIC_HOSTNAME;
const HOST_USER = process.env.NEXT_PUBLIC_USER;

/** localStorage, or null where it is unavailable (privacy modes throw on access). */
function browserStorage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/**
 * Tracks the rail/drawer breakpoint so the markup agrees with the CSS.
 * Starts false so the server render and the first client render match, then
 * corrects after hydration.
 */
function useIsDesktop(): boolean {
  const [isDesktop, setIsDesktop] = useState(false);

  useEffect(() => {
    const mq = window.matchMedia(SIDEBAR_DESKTOP_QUERY);
    const apply = () => setIsDesktop(mq.matches);
    apply();
    mq.addEventListener('change', apply);
    return () => mq.removeEventListener('change', apply);
  }, []);

  return isDesktop;
}

export function AppShell({ children }: { children: React.ReactNode }) {
  const { theme, toggleTheme } = useTheme();
  const [sidebarVisible, setSidebarVisible] = useState(false);
  // Starts false so SSR and the first client render agree; the stored
  // preference is applied in an effect right after hydration.
  const [collapsed, setCollapsed] = useState(false);
  const pathname = usePathname();
  const isDesktop = useIsDesktop();

  useEffect(() => {
    setCollapsed(readCollapsed(browserStorage()));
  }, []);

  const setCollapsedPersisted = useCallback((next: boolean) => {
    setCollapsed(next);
    writeCollapsed(browserStorage(), next);
  }, []);

  const toggleLabels = sidebarToggleLabels({ isDesktop, collapsed, drawerOpen: sidebarVisible });

  const handleToggle = useCallback(() => {
    const next = toggleSidebar({ isDesktop, collapsed, drawerOpen: sidebarVisible });
    if (next.persist) setCollapsedPersisted(next.collapsed);
    else setSidebarVisible(next.drawerOpen);
  }, [isDesktop, collapsed, sidebarVisible, setCollapsedPersisted]);

  // Setup wizard gets a clean full-screen layout — no sidebar, header, or footer.
  if (pathname === '/setup') {
    return (
      <>
        <MacModalEnhancer />
        {children}
      </>
    );
  }

  const railCollapsed = effectiveRailCollapsed(collapsed, isDesktop);
  const dense = isDenseRoute(pathname);

  return (
    <div
      className="app-shell d-flex"
      // The left gutter for anything positioned `fixed` (the Ask Agent button).
      style={{ '--app-sidebar-width': sidebarWidthVar(isDesktop, railCollapsed) } as React.CSSProperties}
    >
      <Sidebar
        visible={sidebarVisible}
        onVisibleChange={setSidebarVisible}
        collapsed={railCollapsed}
        onCollapsedChange={setCollapsedPersisted}
        isDesktop={isDesktop}
        hostName={HOST_NAME}
      />
      <div className="wrapper d-flex flex-column min-vh-100 flex-grow-1">
        <CHeader position="sticky" className="mb-0 p-0">
          <CContainer fluid className="px-2 px-sm-3 d-flex align-items-center">
            <button
              type="button"
              className="btn btn-link nav-link px-2 app-sidebar-toggler d-flex align-items-center justify-content-center"
              style={{ minWidth: 40, minHeight: 40 }}
              onClick={handleToggle}
              aria-label={toggleLabels.ariaLabel}
              title={toggleLabels.title}
              aria-expanded={toggleLabels.ariaExpanded}
            >
              <CIcon icon={cilMenu} size="lg" />
            </button>
            <CHeaderBrand
              className="me-auto d-flex align-items-center gap-2"
              style={{ minWidth: 0, overflow: 'hidden' }}
            >
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src="/icon.png" alt="" height={22} width={22} className="brand-mark flex-shrink-0" />
              <span className="fs-6 fw-bold text-truncate">DevServer</span>
              {/* Decorative — always says the same thing. Dropped on the
                  narrowest screens so the host below keeps its room. */}
              <span
                className="badge bg-primary bg-opacity-10 text-primary fw-normal d-none d-sm-inline"
                style={{ fontSize: '0.7rem' }}
              >
                Dashboard
              </span>
              {/* Which machine you are looking at. Up here it stays visible on
                  mobile; truncates rather than widening the header. */}
              {HOST_NAME && (
                <span
                  className="text-body-secondary fw-normal text-truncate"
                  style={{ fontSize: '0.78rem', minWidth: 0, maxWidth: 180 }}
                  title={`Host this dashboard runs on: ${HOST_NAME}`}
                >
                  {HOST_NAME}
                  {HOST_USER && <span className="text-body-tertiary">({HOST_USER})</span>}
                </span>
              )}
            </CHeaderBrand>
            <CHeaderNav>
              <CNavItem>
                <button
                  type="button"
                  className="btn btn-link nav-link px-2 d-flex align-items-center justify-content-center"
                  style={{ minWidth: 40, minHeight: 40 }}
                  onClick={toggleTheme}
                  title={theme === 'light' ? 'Switch to dark mode' : 'Switch to light mode'}
                  aria-label="Toggle theme"
                >
                  <CIcon icon={theme === 'light' ? cilMoon : cilSun} size="lg" />
                </button>
              </CNavItem>
            </CHeaderNav>
          </CContainer>
        </CHeader>
        {/* Lost network, dashboard server, database or worker: one strip that
            says which, sticky under the header. */}
        <ConnectivityBanner />
        <div className="body flex-grow-1">
          <CContainer
            fluid
            className={dense ? 'py-1 px-1.5' : 'py-1.5 px-2 px-md-3 app-body-container'}
          >
            {children}
          </CContainer>
        </div>
        {!dense && (
          <CFooter className="px-3 py-1 d-flex flex-column flex-sm-row gap-2 align-items-start align-items-sm-center">
            <div className="text-body-secondary small">v{process.env.NEXT_PUBLIC_VERSION}</div>
            <UpdateNotice />
            <div className="ms-sm-auto text-body-secondary small">
              DevServer &copy; {new Date().getFullYear()}
            </div>
          </CFooter>
        )}
      </div>
      {/* Present on every dashboard page. The `/setup` early return above keeps
          it off the wizard without a second condition. */}
      <AskAgentLauncher />
      {/* ⌘K palette, `?` shortcut list; needs AssistantProvider (layout.tsx). */}
      <CommandPalette />
      <MacModalEnhancer />
    </div>
  );
}
