'use client';

/**
 * Adds Aqua traffic-light controls (close, minimise, zoom) to every CoreUI
 * modal on the page.
 *
 * Why a DOM enhancer instead of a wrapper component: modals are rendered by
 * dozens of components through CoreUI's portal, and threading a custom header
 * through each one would touch them all. A single MutationObserver mounted in
 * AppShell decorates each `.modal-header` as it appears; snowleopard.css
 * styles the result and hides the original `.btn-close`.
 *
 * - Red closes through the modal's own close path (its `.btn-close`, else a
 *   `data-coreui-dismiss` control, else Escape) so the owning component's
 *   `onClose` state update still runs.
 * - Yellow docks the modal as a title bar at the bottom of the screen and
 *   unblocks the page; clicking the bar restores it.
 * - Green (or double-clicking the title bar) toggles a near-full-viewport size.
 */

import { useEffect } from 'react';

const MINIMISED_DOCK_LEFT_PX = 20;
const MINIMISED_DOCK_STEP_PX = 310;

function dialogOf(modal: HTMLElement): HTMLElement | null {
  return modal.querySelector<HTMLElement>('.modal-dialog');
}

/** Lays docked modals out left to right and unblocks the page when only docked ones remain. */
function updateMinimisedPositions(): void {
  const minimised = Array.from(document.querySelectorAll<HTMLElement>('.modal.is-minimized'));
  minimised.forEach((modal, index) => {
    const dialog = dialogOf(modal);
    if (dialog) dialog.style.left = `${MINIMISED_DOCK_LEFT_PX + index * MINIMISED_DOCK_STEP_PX}px`;
  });
  const openNormal = document.querySelectorAll('.modal.show:not(.is-minimized)');
  document.body.classList.toggle('has-minimized-modal', minimised.length > 0 && openNormal.length === 0);
}

function resetWindowState(modal: HTMLElement): void {
  modal.classList.remove('is-minimized', 'is-maximized');
  const dialog = dialogOf(modal);
  if (dialog) dialog.style.left = '';
}

function makeControl(className: string, label: string, title: string): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = `mac-control ${className}`;
  button.title = title;
  button.setAttribute('aria-label', label);
  return button;
}

/** Closes via the modal's own controls so React state stays the source of truth. */
function closeModal(modal: HTMLElement, header: HTMLElement): void {
  const nativeClose = header.querySelector<HTMLElement>('.btn-close');
  if (nativeClose) {
    nativeClose.click();
    return;
  }
  const dismiss = modal.querySelector<HTMLElement>('[data-coreui-dismiss="modal"]');
  if (dismiss) {
    dismiss.click();
    return;
  }
  modal.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
}

function enhanceModal(modal: HTMLElement): void {
  const header = modal.querySelector<HTMLElement>('.modal-header');
  if (!header || header.querySelector('.mac-window-controls')) return;

  header.classList.add('has-mac-controls');

  const controls = document.createElement('div');
  controls.className = 'mac-window-controls';
  controls.setAttribute('role', 'toolbar');
  controls.setAttribute('aria-label', 'Window controls');

  const closeBtn = makeControl('mac-close', 'Close', 'Close (Esc)');
  const minBtn = makeControl('mac-minimize', 'Minimize', 'Minimize');
  const zoomBtn = makeControl('mac-zoom', 'Zoom / Maximize', 'Zoom / Maximize');

  closeBtn.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    resetWindowState(modal);
    updateMinimisedPositions();
    closeModal(modal, header);
  });

  minBtn.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    const minimised = modal.classList.toggle('is-minimized');
    if (minimised) {
      modal.classList.remove('is-maximized');
      minBtn.title = 'Restore window';
      zoomBtn.title = 'Zoom / Maximize';
    } else {
      resetWindowState(modal);
      minBtn.title = 'Minimize';
    }
    updateMinimisedPositions();
  });

  zoomBtn.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    const maximised = modal.classList.toggle('is-maximized');
    if (maximised) {
      if (modal.classList.contains('is-minimized')) {
        modal.classList.remove('is-minimized');
        const dialog = dialogOf(modal);
        if (dialog) dialog.style.left = '';
      }
      zoomBtn.title = 'Restore window';
      minBtn.title = 'Minimize';
    } else {
      zoomBtn.title = 'Zoom / Maximize';
    }
    updateMinimisedPositions();
  });

  controls.append(closeBtn, minBtn, zoomBtn);
  header.insertBefore(controls, header.firstChild);

  // A docked modal is just its title bar: clicking it brings the window back.
  header.addEventListener('click', (event) => {
    if (!modal.classList.contains('is-minimized')) return;
    const target = event.target as HTMLElement;
    if (target.closest('.mac-close')) return;
    resetWindowState(modal);
    minBtn.title = 'Minimize';
    updateMinimisedPositions();
  });

  header.addEventListener('dblclick', (event) => {
    const target = event.target as HTMLElement;
    if (!target.closest('.mac-window-controls') && !target.closest('.btn-close')) {
      zoomBtn.click();
    }
  });
}

/** Decorates new modals and clears window state from ones that have closed. */
function scanAndEnhance(): void {
  document.querySelectorAll<HTMLElement>('.modal').forEach((modal) => {
    const closed = !modal.classList.contains('show') && modal.style.display === 'none';
    if (closed && (modal.classList.contains('is-minimized') || modal.classList.contains('is-maximized'))) {
      resetWindowState(modal);
      updateMinimisedPositions();
    }
    enhanceModal(modal);
  });
}

export function MacModalEnhancer() {
  useEffect(() => {
    scanAndEnhance();

    // CoreUI portals modals into <body>, so watch the whole subtree.
    const observer = new MutationObserver((mutations) => {
      let needsScan = false;
      let needsPositionUpdate = false;
      for (const mutation of mutations) {
        if (mutation.type === 'childList') {
          if (mutation.addedNodes.length > 0) needsScan = true;
          if (mutation.removedNodes.length > 0) needsPositionUpdate = true;
        } else if (mutation.type === 'attributes' && mutation.attributeName === 'class') {
          needsScan = true;
        }
      }
      if (needsScan) scanAndEnhance();
      if (needsPositionUpdate) updateMinimisedPositions();
    });

    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class', 'style'],
    });

    return () => {
      observer.disconnect();
      document.body.classList.remove('has-minimized-modal');
    };
  }, []);

  return null;
}
