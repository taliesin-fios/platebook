// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

/**
 * What a chef sees with no connection: the saved copy of a session they
 * opened recently, or of today's or tomorrow's saved ahead from the
 * Dashboard (details, grocery list, timeline), read-only, or a
 * "You're offline" page that lists the sessions saved on this device.
 */
import { useEffect, useState } from 'react';
import { Link, useLocation } from 'react-router';
import PageHeader from '../components/PageHeader';
import OfflineBanner, { TryAgainButton, lastSawLabel } from '../components/OfflineBanner';
import { APP_NAME, STATUS_COLORS, calcFeasibility } from '../constants';
import { fmtSessionDate, fmtSessionTime } from '../utils/dateUtils';
import { groupByStoreSection, sinkTicked } from '../utils/groceryOrder';
import { generateTimeline } from '../utils/sessionTimeline';
import { snapshots, type SessionSnapshot } from '../offline/snapshotStore';

export type OfflineTab = 'overview' | 'grocery' | 'timeline';
const TABS: OfflineTab[] = ['overview', 'grocery', 'timeline'];

/** The session id in a `/sessions/:id` path, else null. */
export function sessionIdFromPath(pathname: string): number | null {
  const m = /^\/sessions\/(\d+)\/?$/.exec(pathname);
  return m ? Number(m[1]) : null;
}

interface OfflineSessionViewProps {
  snapshot: SessionSnapshot;
  initialTab?: OfflineTab;
  now?: number;
  /** Check the connection again now (the "Try again" button). */
  onRetry?: () => void;
}

/** A saved session, read-only, with the offline banner. */
export function OfflineSessionView({ snapshot, initialTab = 'overview', now, onRetry }: OfflineSessionViewProps) {
  const [tab, setTab] = useState<OfflineTab>(initialTab);
  const s = snapshot.session;
  const feasibility = calcFeasibility(s.dishes);
  const { steps, ovenConflicts } = generateTimeline(s.dishes);
  const onGrocery = tab === 'grocery';
  const savedAt = onGrocery && snapshot.grocerySavedAt ? snapshot.grocerySavedAt : snapshot.savedAt;

  return (
    <div className="page">
      <PageHeader
        title={s.client_name || 'Session'}
        back="/sessions"
        subtitle={s.session_date ? fmtSessionDate(s.session_date, 'EEEE, MMMM d') : ''}
        action={
          <span className={`text-xs px-2 py-1 rounded-full font-medium ${STATUS_COLORS[s.status] || 'bg-gray-100'}`}>
            {s.status}
          </span>
        }
      />
      <OfflineBanner
        savedAt={savedAt}
        now={now}
        onRetry={onRetry}
        savedAhead={!!snapshot.prefetched}
        detail={onGrocery
          ? 'Ticking items off needs a connection, so this list is read-only until you’re back online.'
          : 'It’s read-only until you’re back online.'}
      />

      <div className="grid grid-cols-3 gap-0 bg-white border-b border-gray-100">
        {([
          ['Serves', s.serving_size ?? '—'],
          ['Dishes', s.dishes.length],
          ['~Time', `${Math.round(feasibility.estimated_min)}m`],
        ] as const).map(([label, val]) => (
          <div key={label} className="text-center py-3 border-r border-gray-100 last:border-0">
            <div className="text-[10px] text-gray-500">{label}</div>
            <div className="text-sm font-semibold text-navy">{val}</div>
          </div>
        ))}
      </div>

      <div className="flex border-b border-gray-200 bg-white">
        {TABS.map(t => (
          <button key={t} type="button" onClick={() => setTab(t)} aria-pressed={tab === t}
            className={`flex-1 py-3 text-xs font-medium ${tab === t ? 'text-green-dark border-b-2 border-green-dark' : 'text-gray-500'}`}
            style={{ minHeight: '44px' }}>
            {t.charAt(0).toUpperCase() + t.slice(1)}
          </button>
        ))}
      </div>

      <div className="px-4 pt-4 pb-24">
        {tab === 'overview' && (
          <div className="space-y-4">
            <div className="card">
              <div className="section-header">Session Info</div>
              <div className="space-y-2">
                <div className="flex justify-between text-sm"><span className="text-gray-500">Date</span><span>{s.session_date ? fmtSessionDate(s.session_date, 'EEE, MMM d, yyyy') : '—'}</span></div>
                <div className="flex justify-between text-sm"><span className="text-gray-500">Time</span><span>{fmtSessionTime(s.session_time)}</span></div>
                <div className="flex justify-between text-sm"><span className="text-gray-500">Window</span><span>{s.session_window_hours ?? '—'}h</span></div>
              </div>
            </div>
            <div className="card">
              <div className="section-header">Menu</div>
              {s.dishes.length === 0 ? (
                <p className="text-sm text-gray-400">No dishes added</p>
              ) : (
                <ul className="space-y-2">
                  {s.dishes.map(d => (
                    <li key={d.id} className="py-2 border-b border-gray-100 last:border-0">
                      <div className="text-sm font-medium text-navy">{d.name}</div>
                      <div className="text-xs text-gray-500">{d.category} · {(d.prep_time_min || 0) + (d.cook_time_min || 0)} min · amounts for {s.serving_size || 4}</div>
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <div className="card">
              <div className="section-header">Chef Notes</div>
              {s.chef_notes
                ? <p className="text-sm text-gray-700 whitespace-pre-wrap">{s.chef_notes}</p>
                : <p className="text-sm text-gray-400 italic">No notes for this session</p>}
            </div>
          </div>
        )}

        {tab === 'grocery' && <OfflineGroceryList snapshot={snapshot} />}

        {tab === 'timeline' && (
          <div>
            {ovenConflicts.length > 0 && (
              <div className="mb-4 p-3 bg-amber-50 border border-amber-200 rounded-xl">
                <div className="text-xs font-semibold text-amber-800 mb-1">⚠ Oven Conflicts</div>
                {ovenConflicts.map((c, i) => <div key={i} className="text-xs text-amber-700">{c}</div>)}
              </div>
            )}
            <div className="card mb-4">
              <div className="section-header">Session Timeline</div>
              {steps.length === 0
                ? <p className="text-sm text-gray-400">No dishes added</p>
                : (
                  <ol className="space-y-1">
                    {steps.map((step, i) => (
                      <li key={i} className={`py-2.5 px-3 rounded-xl text-sm text-gray-700 ${step.type === 'prep' ? 'bg-blue-light' : step.type === 'cook' ? 'bg-warm-white' : 'bg-gray-50'}`}>
                        {step.label}
                      </li>
                    ))}
                  </ol>
                )}
            </div>
            <div className="section-header">Estimated Total: ~{Math.round(feasibility.estimated_min)} min</div>
          </div>
        )}
      </div>
    </div>
  );
}

function OfflineGroceryList({ snapshot }: { snapshot: SessionSnapshot }) {
  if (!snapshot.grocery) {
    return (
      <div className="card text-center py-8 text-sm text-gray-500">
        This session’s grocery list wasn’t saved on this device while online, so there’s no saved copy.
        Open its Grocery tab once you have a connection, and it will be here next time.
      </div>
    );
  }
  if (snapshot.grocery.length === 0) {
    return <div className="card text-center py-8 text-sm text-gray-400">No grocery items</div>;
  }
  return (
    <div>
      {Object.entries(groupByStoreSection(snapshot.grocery)).map(([section, items]) => (
        <section key={section} className="mb-4" aria-label={section}>
          <h2 className="font-display font-semibold text-green-dark text-sm mb-2">
            {section} <span className="text-xs font-sans font-normal text-gray-400">({items.filter(i => i.is_checked).length}/{items.length})</span>
          </h2>
          <ul>
            {sinkTicked(items).map((item, idx) => (
              <li key={`${item.ingredient_name}-${idx}`}
                className={`flex items-start gap-3 py-2.5 px-3 mb-1.5 rounded-xl ${item.is_checked ? 'bg-gray-50' : 'bg-white border border-gray-100'}`}>
                <span aria-hidden="true" className={`w-5 h-5 rounded border-2 shrink-0 mt-0.5 flex items-center justify-center ${item.is_checked ? 'bg-green-mid border-green-mid' : 'border-gray-300'}`}>
                  {item.is_checked ? <span className="text-white text-xs">✓</span> : null}
                </span>
                <div className="flex-1">
                  <div className={`text-sm font-medium ${item.is_checked ? 'line-through text-gray-400' : 'text-navy'}`}>
                    {item.is_checked ? <span className="sr-only">Ticked off: </span> : null}
                    {item.ingredient_name} — <span className="font-semibold">{item.total_quantity}</span>
                  </div>
                  {item.source_dishes.length > 0 && (
                    <div className="text-xs text-gray-400 mt-0.5">{item.source_dishes.join(' · ')}</div>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

interface OfflineHomeProps {
  saved: SessionSnapshot[];
  /** A session page with no saved copy (rather than a page that's never saved). */
  missing?: boolean;
  now?: number;
  /** Check the connection again now (the "Try again" button). */
  onRetry?: () => void;
}

/** Any page that isn't saved for offline use: say so, and list what is. */
export function OfflineHome({ saved, missing = false, now, onRetry }: OfflineHomeProps) {
  return (
    <div className="page">
      <PageHeader title="You’re offline" back={missing ? '/sessions' : undefined} />
      <div className="px-4 pt-4 pb-24 space-y-4">
        <p className="text-sm text-gray-700">
          {missing
            ? 'This session isn’t saved on this device: only the last few sessions opened here with a connection are, and today’s and tomorrow’s, saved ahead when the Dashboard opens.'
            : 'This page needs a connection.'}{' '}
          {APP_NAME} will pick up where you left off once you’re back online.
        </p>
        {onRetry && <div className="text-sm"><TryAgainButton onRetry={onRetry} /></div>}
        <div className="card">
          <div className="section-header">Saved on this device</div>
          {saved.length === 0 ? (
            <p className="text-sm text-gray-500">
              No sessions are saved yet. When you open a session (and its Grocery tab) with a connection,
              the last few you opened are kept here for when the signal drops. Opening the Dashboard with a
              connection also saves today’s and tomorrow’s sessions ahead.
            </p>
          ) : (
            <ul className="space-y-2">
              {saved.map(s => (
                <li key={s.key} className="py-2 border-b border-gray-100 last:border-0">
                  <Link to={`/sessions/${s.sessionId}`} className="text-sm font-medium text-navy underline-offset-2 hover:underline">
                    {s.session.client_name || 'Session'}
                    {s.session.session_date ? ` · ${fmtSessionDate(s.session.session_date, 'EEE, MMM d')}` : ''}
                  </Link>
                  <div className="text-xs text-gray-500">
                    {s.prefetched ? 'Saved ahead' : 'Saved'} at {lastSawLabel(s.savedAt, now)}{s.grocery ? ' · with its grocery list' : ''}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * The app with no connection at all (it started offline, from the cached
 * shell): a saved session at `/sessions/:id`, else the offline page.
 */
export default function OfflineApp({ onRetry }: { onRetry?: () => void }) {
  const { pathname } = useLocation();
  const [saved, setSaved] = useState<SessionSnapshot[] | null>(null);
  useEffect(() => {
    let live = true;
    snapshots.listForOffline().then(list => { if (live) setSaved(list); });
    return () => { live = false; };
  }, [pathname]);
  if (!saved) return null;
  const id = sessionIdFromPath(pathname);
  const snapshot = id === null ? undefined : saved.find(s => s.sessionId === id);
  return snapshot
    ? <OfflineSessionView key={snapshot.key} snapshot={snapshot} onRetry={onRetry} />
    : <OfflineHome saved={saved} onRetry={onRetry} />;
}
