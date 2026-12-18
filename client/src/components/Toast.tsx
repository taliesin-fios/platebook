// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { createContext, useContext, useState, useCallback, useRef, type ReactNode } from 'react';

export type ToastType = 'success' | 'error' | 'info' | 'warning';

interface ToastItem {
  id: number;
  message: ReactNode;
  type: ToastType;
  undoFn: (() => void) | null;
}

interface ToastContextValue {
  show: (message: ReactNode, type?: ToastType, duration?: number, undoFn?: (() => void) | null) => number;
  dismiss: (id: number) => void;
}

const ToastContext = createContext<ToastContextValue | null>(null);

export const useToast = (): ToastContextValue => {
  const ctx = useContext(ToastContext);
  if (!ctx) throw new Error('useToast must be used inside <ToastProvider>');
  return ctx;
};

let toastId = 0;

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  // C7: track timer IDs so we can clear them on early dismiss
  const timers = useRef<Record<number, ReturnType<typeof setTimeout>>>({});
  // When each running timer ends, and how long is left on a paused one, so a
  // toast can wait while the pointer or keyboard focus is on it (WCAG 2.2.1).
  const endsAt = useRef<Record<number, number>>({});
  const remaining = useRef<Record<number, number>>({});
  // Whether the pointer or focus is on each toast. Kept from the events
  // themselves, not from :hover, which can stay on after a tap on touch screens.
  const hovered = useRef<Record<number, boolean>>({});
  const focused = useRef<Record<number, boolean>>({});

  const dismiss = useCallback((id: number) => {
    clearTimeout(timers.current[id]);
    delete timers.current[id];
    delete endsAt.current[id];
    delete remaining.current[id];
    delete hovered.current[id];
    delete focused.current[id];
    setToasts(prev => prev.filter(t => t.id !== id));
  }, []);

  const startTimer = useCallback((id: number, ms: number) => {
    clearTimeout(timers.current[id]);
    endsAt.current[id] = Date.now() + ms;
    delete remaining.current[id];
    timers.current[id] = setTimeout(() => dismiss(id), ms);
  }, [dismiss]);

  const pause = useCallback((id: number) => {
    if (remaining.current[id] !== undefined || endsAt.current[id] === undefined) return;
    clearTimeout(timers.current[id]);
    delete timers.current[id];
    remaining.current[id] = Math.max(endsAt.current[id] - Date.now(), 0);
  }, []);

  const resume = useCallback((id: number) => {
    const left = remaining.current[id];
    if (left === undefined) return;
    // Give a little time back so the toast doesn't vanish the moment the
    // pointer or focus leaves it.
    startTimer(id, Math.max(left, 1500));
  }, [startTimer]);

  const show = useCallback((message: ReactNode, type: ToastType = 'success', duration = 3000, undoFn: (() => void) | null = null) => {
    const id = ++toastId;
    setToasts(prev => [...prev, { id, message, type, undoFn }]);
    startTimer(id, duration + 300);
    return id;
  }, [startTimer]);

  const typeStyles: Record<ToastType, string> = {
    success: 'bg-green-dark text-white',
    error: 'bg-danger text-white',
    info: 'bg-navy text-white',
    warning: 'bg-amber-500 text-white',
  };

  return (
    <ToastContext.Provider value={{ show, dismiss }}>
      {children}
      {/* The container is always in the page and is a live region, so screen
          readers announce each toast (and its Undo) as it appears. */}
      <div
        aria-live="polite"
        aria-relevant="additions text"
        className="fixed bottom-20 left-4 right-4 z-100 flex flex-col gap-2 pointer-events-none md:left-[220px]"
      >
        {toasts.map(t => (
          <div
            key={t.id}
            data-testid="toast"
            onMouseEnter={() => { hovered.current[t.id] = true; pause(t.id); }}
            onMouseLeave={() => { hovered.current[t.id] = false; if (!focused.current[t.id]) resume(t.id); }}
            onFocus={() => { focused.current[t.id] = true; pause(t.id); }}
            onBlur={e => {
              if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
              focused.current[t.id] = false;
              if (!hovered.current[t.id]) resume(t.id);
            }}
            className={`toast-enter pointer-events-auto flex items-center justify-between gap-3 px-4 py-3 rounded-xl shadow-lg ${typeStyles[t.type] || typeStyles.success}`}
          >
            <span className="text-sm font-medium">{t.message}</span>
            <div className="flex items-center gap-2">
              {t.undoFn && (
                <button
                  onClick={() => { t.undoFn?.(); dismiss(t.id); }}
                  className="text-sm font-bold underline opacity-90 hover:opacity-100"
                  style={{ minHeight: 'auto' }}
                >
                  Undo
                </button>
              )}
              <button aria-label="Dismiss"
                onClick={() => dismiss(t.id)}
                className="opacity-70 hover:opacity-100 font-bold"
                style={{ minHeight: 'auto' }}
              >
                ×
              </button>
            </div>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}
