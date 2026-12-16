// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { useEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react';

const FOCUSABLE = [
  'a[href]', 'button:not([disabled])', 'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])', 'textarea:not([disabled])', '[tabindex]:not([tabindex="-1"])',
].join(',');

interface ModalProps {
  /** Escape, a tap outside the card, or the caller's own Close / Cancel button. */
  onClose: () => void;
  /** The id of the dialog's visible title. */
  labelledBy?: string;
  /** The id of the text that explains the dialog, if any. */
  describedBy?: string;
  /** A name for the dialog when it has no visible title. */
  label?: string;
  /** While true, Escape and a tap outside do nothing (e.g. while saving). */
  locked?: boolean;
  /** What gets focus when the dialog opens; else a field with autoFocus, else the card. */
  initialFocus?: RefObject<HTMLElement | null>;
  className?: string;
  style?: CSSProperties;
  children: ReactNode;
}

/**
 * A dialog over the page (a bottom sheet on a phone, centered on desktop).
 * Screen readers hear it as a modal dialog with its title; focus moves into
 * it, Tab stays inside, Escape closes it, and focus goes back to whatever
 * opened it.
 */
export default function Modal({ onClose, labelledBy, describedBy, label, locked = false, initialFocus, className = '', style, children }: ModalProps) {
  const cardRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  const lockedRef = useRef(locked);
  useEffect(() => { closeRef.current = onClose; lockedRef.current = locked; }, [onClose, locked]);
  // Read on the first render, before a field inside can take focus (autoFocus).
  const [before] = useState(() => (typeof document === 'undefined' ? null : document.activeElement as HTMLElement | null));

  useEffect(() => {
    const card = cardRef.current;
    // Idempotent: in StrictMode this effect runs twice, and the second run
    // must not take focus away from a field that has it (autoFocus).
    if (card && !card.contains(document.activeElement)) {
      (initialFocus?.current ?? card).focus();
    }

    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        // Escape that ends an IME composition, or that a field inside already
        // handled, isn't meant for the dialog.
        if (e.isComposing || e.defaultPrevented || lockedRef.current) return;
        closeRef.current();
        return;
      }
      if (e.key !== 'Tab' || !card) return;
      const items = Array.from(card.querySelectorAll<HTMLElement>(FOCUSABLE))
        .filter(el => el.offsetParent !== null || el === document.activeElement);
      if (items.length === 0) { e.preventDefault(); card.focus(); return; }
      const first = items[0];
      const last = items[items.length - 1];
      const active = document.activeElement;
      if (!card.contains(active) || active === card) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      } else if (e.shiftKey && active === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', handler);
    return () => {
      document.removeEventListener('keydown', handler);
      // Still in the page: StrictMode's rehearsal unmount, not a real close.
      if (card?.isConnected) return;
      // After this render settles (closing can also change page), focus goes
      // back to what opened the dialog; if that's gone, to the page's heading
      // rather than nowhere.
      setTimeout(() => {
        // The close action already put focus somewhere on purpose: leave it.
        if (document.activeElement && document.activeElement !== document.body) return;
        if (before?.isConnected) { before.focus(); return; }
        const heading = document.querySelector<HTMLElement>('main h1') ?? document.querySelector<HTMLElement>('main');
        if (!heading) return;
        if (!heading.hasAttribute('tabindex')) heading.setAttribute('tabindex', '-1');
        heading.focus();
      }, 0);
    };
    // Runs once per opening: the dialog is mounted only while open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className="overlay" onClick={() => { if (!lockedRef.current) closeRef.current(); }}>
      <div
        ref={cardRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={labelledBy}
        aria-label={labelledBy ? undefined : label}
        aria-describedby={describedBy}
        tabIndex={-1}
        className={`modal outline-hidden ${className}`}
        style={style}
        onClick={e => e.stopPropagation()}
      >
        {children}
      </div>
    </div>
  );
}
