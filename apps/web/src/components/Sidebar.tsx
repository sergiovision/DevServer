'use client';

/**
 * Main navigation: the page list (shared with the command palette via
 * `lib/nav-items.ts`), the Needs You pill on Tasks, and the footer button that
 * widens/narrows the desktop rail (184px ↔ 48px). On mobile the same aside is
 * an off-canvas drawer and the rail controls do not render.
 *
 * The pill reads the tab-wide shared poll (`lib/needs-you.ts`) instead of
 * running its own interval, so it costs one request per tick no matter how
 * many surfaces show the count.
 */

import React, { useEffect } from 'react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import CIcon from '@coreui/icons-react';
import { cilChevronLeft, cilChevronRight } from '@coreui/icons';
import { CBadge } from '@coreui/react-pro';
import { NAV_ITEMS, isNavItemActive } from '@/lib/nav-items';
import { needsYouHref, totalNeedsYou, useNeedsYou } from '@/lib/needs-you';

interface SidebarProps {
  visible: boolean;
  onVisibleChange: (visible: boolean) => void;
  /**
   * Icons-only rail. Desktop only — on mobile the sidebar is an off-canvas
   * drawer where a 48px rail would be useless, so the CSS ignores it there.
   * AppShell already ANDs this with the breakpoint.
   */
  collapsed?: boolean;
  /** Widen/narrow the rail. Absent → the footer toggle is not rendered. */
  onCollapsedChange?: (collapsed: boolean) => void;
  /** At or above the rail breakpoint (lib/sidebar-state.ts). */
  isDesktop?: boolean;
  /** Which machine this dashboard runs on, shown under the logo. */
  hostName?: string;
}

export function Sidebar({
  visible,
  onVisibleChange,
  collapsed = false,
  onCollapsedChange,
  isDesktop = true,
  hostName,
}: SidebarProps) {
  const pathname = usePathname();
  const router = useRouter();
  const needsYouCounts = useNeedsYou();
  const needsYou = totalNeedsYou(needsYouCounts);
  const needsYouTitle = needsYouCounts
    ? `${needsYouCounts.blocked} blocked, ${needsYouCounts.plans_awaiting_decision} plan(s) awaiting your decision`
    : '';

  // Close drawer on Escape when open on mobile
  useEffect(() => {
    if (!visible) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onVisibleChange(false);
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [visible, onVisibleChange]);

  // A followed link should not leave the mobile drawer covering the page.
  const handleLinkClick = () => {
    if (!isDesktop) onVisibleChange(false);
  };
  const collapseLabel = collapsed ? 'Expand sidebar' : 'Collapse sidebar';

  return (
    <>
      <div
        className={`app-sidebar-backdrop${visible ? ' show' : ''}`}
        onClick={() => onVisibleChange(false)}
        aria-hidden="true"
      />
      <aside
        className={`app-sidebar border-end${visible ? ' show' : ''}${
          collapsed ? ' collapsed' : ''
        }`}
        aria-label="Main navigation"
      >
        <Link
          href="/"
          className="app-sidebar-header border-bottom d-flex flex-column align-items-center justify-content-center px-2.5 py-1.5 text-decoration-none"
          onClick={handleLinkClick}
          aria-label="DevServer home"
          title={collapsed && hostName ? `Host: ${hostName}` : undefined}
        >
          {/* The wordmark does not survive a 48px rail — swap in the square
              icon so the header keeps an anchor back to the dashboard. */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={collapsed ? '/icon.png' : '/devserver-logo.png'}
            alt="DevServer"
            width={collapsed ? 22 : 100}
            className="brand-mark sidebar-brand-logo"
            style={{ height: 'auto' }}
          />
          {/* No room on the rail — the tooltip carries it there. */}
          {hostName && !collapsed && (
            <span className="sidebar-host-name text-body-secondary" title={`Host: ${hostName}`}>
              {hostName}
            </span>
          )}
        </Link>
        <nav className="app-sidebar-nav">
          <div className="app-sidebar-nav-group" role="group" aria-labelledby="sidebar-group-main">
            {/* On the rail the title shrinks to a divider (globals.css) but stays
                the group's accessible name. */}
            <div id="sidebar-group-main" className="app-sidebar-nav-title">Navigation</div>
            <ul className="app-sidebar-nav-list">
              {NAV_ITEMS.map((item) => {
                const isActive = isNavItemActive(item.href, pathname);
                return (
                  <li key={item.href} className="app-sidebar-nav-item">
                    <Link
                      href={item.href}
                      className={`app-sidebar-nav-link${isActive ? ' active' : ''}`}
                      onClick={handleLinkClick}
                      aria-current={isActive ? 'page' : undefined}
                      // The only affordance left once the label is hidden.
                      title={collapsed ? item.name : undefined}
                    >
                      <CIcon customClassName="app-sidebar-nav-icon" icon={item.icon} />
                      <span className="app-sidebar-nav-label">{item.name}</span>
                      {item.href === '/tasks' && needsYou > 0 && (
                        // A badge inside the Tasks link, not a nested <a>:
                        // clicking it goes to the filtered list instead.
                        <CBadge
                          color="warning"
                          shape="rounded-pill"
                          textColor="dark"
                          className="ms-auto app-sidebar-nav-badge"
                          title={`${needsYouTitle} — show them`}
                          aria-label={`${needsYou} task(s) need you: ${needsYouTitle}`}
                          onClick={(event: React.MouseEvent) => {
                            event.preventDefault();
                            event.stopPropagation();
                            handleLinkClick();
                            router.push(needsYouHref(needsYouCounts));
                          }}
                        >
                          {needsYou}
                        </CBadge>
                      )}
                    </Link>
                  </li>
                );
              })}
            </ul>
          </div>
        </nav>
        <div className="app-sidebar-footer border-top">
          {onCollapsedChange && isDesktop && (
            <button
              type="button"
              className="app-sidebar-collapse-btn"
              onClick={() => onCollapsedChange(!collapsed)}
              aria-label={collapseLabel}
              aria-expanded={!collapsed}
              title={collapseLabel}
            >
              <CIcon
                customClassName="app-sidebar-nav-icon"
                icon={collapsed ? cilChevronRight : cilChevronLeft}
              />
              <span className="app-sidebar-nav-label">Collapse</span>
            </button>
          )}
        </div>
      </aside>
    </>
  );
}
