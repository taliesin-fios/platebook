// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { useState, useEffect, useCallback } from 'react';
import Modal from '../components/Modal';
import { useParams, useNavigate } from 'react-router';
import { format, addDays } from 'date-fns';
import { fmtSessionDate, fmtSessionTime, fmtUtcTimestamp, localTodayStr } from '../utils/dateUtils';
import PageHeader from '../components/PageHeader';
import EmailFailedBanner from '../components/EmailFailedBanner';
import ConfirmModal from '../components/ConfirmModal';
import { useToast } from '../components/Toast';
import { apiCall, errorMessage } from '../hooks/useApi';
import { emailSentMessage, errorCode, isRecordedEmailFailure } from '../utils/emailResult';
import { useSingleFlight } from '../hooks/useSingleFlight';
import { STATUS_COLORS, calcFeasibility, FEASIBILITY_COLORS, marginColor, REPEAT_OPTIONS } from '../constants';
import { downloadServerPdf, pdfFilename } from '../utils/serverPdf';
import CookDaySheetButton from '../components/CookDaySheetButton';
import { parseNum, type NumInput } from '../utils/numbers';
import { regenerateWarning } from '../utils/groceryList';
import { fmtMiles, milesError, optionalNumber } from '../utils/mileage';
import { editCostsHomeFields, isPreparedAtHome, limitWarnings, mealsCounted, mealsServedError, mealsTowardLimits } from '../utils/homeKitchen';
import { useHomeKitchenSummary } from '../hooks/useHomeKitchenSummary';
import { HomeKitchenWarning, MadeAtHomeCheckbox } from '../components/HomeKitchenCard';
import { useAppSettings, useAuth } from '../App';
import { groupByStoreSection, sinkTicked } from '../utils/groceryOrder';
import { generateTimeline } from '../utils/sessionTimeline';
import type {
  CompletedSession, EmailSentResponse, Flag, GroceryItem, GroceryListResponse, InvoiceListItem, SessionDetail as SessionDetailData,
} from '../types';
import { toggleable } from '../utils/keyboardActivate';
import { isGroceryFor, snapshots, type SessionSnapshot } from '../offline/snapshotStore';
import { isNetworkError, isUnreachableStatus, useRecheckWhileUnreachable } from '../offline/network';
import { OfflineHome, OfflineSessionView, type OfflineTab } from './OfflineSession';

/** uncheckAll passes a boolean is_checked; toggling only reads its truthiness. */
type GroceryToggle = Omit<GroceryItem, 'is_checked'> & { is_checked?: Flag | boolean };

export default function SessionDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { show } = useToast();
  const [session, setSession] = useState<SessionDetailData | null>(null);
  const [invoice, setInvoice] = useState<InvoiceListItem | null>(null);   // session's invoice, if any
  const [groceryItems, setGroceryItems] = useState<GroceryItem[]>([]);
  const [groceryLoading, setGroceryLoading] = useState(false);
  const [collapsedSections, setCollapsedSections] = useState<Record<string, boolean>>({});
  const [tab, setTab] = useState('overview');
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [regenerateOpen, setRegenerateOpen] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [emailing, setEmailing] = useState(false);
  const [repeatOpen, setRepeatOpen] = useState(false);
  const [cloning, setCloning] = useState(false);
  const [showEmailPrompt, setShowEmailPrompt] = useState(false);
  const [editingNotes, setEditingNotes] = useState(false);
  const [notesDraft, setNotesDraft] = useState('');
  const [savingNotes, setSavingNotes] = useState(false);
  const [editingCosts, setEditingCosts] = useState(false);
  const [costDraft, setCostDraft] = useState<{ service_fee: NumInput; ingredient_cost: NumInput; miles_driven: string; meals_served: string; prepared_at_home: boolean }>({ service_fee: '', ingredient_cost: '', miles_driven: '', meals_served: '', prepared_at_home: false });
  const [savingCosts, setSavingCosts] = useState(false);
  const [notFound, setNotFound] = useState(false);
  // No connection: this device's saved copy (read-only); with none for this
  // session, offlineList is what is saved.
  const [offline, setOffline] = useState<{ snapshot: SessionSnapshot; tab: OfflineTab } | null>(null);
  const [offlineList, setOfflineList] = useState<SessionSnapshot[] | null>(null);
  // Checks in a row that couldn't reach the server (sets the retry backoff).
  const [unreachableChecks, setUnreachableChecks] = useState(0);
  // The session the grocery items on screen were loaded for. The page stays
  // mounted when it moves to another session (Clone, "the previous session"),
  // so a list is only ever saved as its own session's.
  const [groceryFor, setGroceryFor] = useState<number | null>(null);
  const { chef } = useAuth();
  // Home kitchen limits: while editing, the other sessions' meals on this
  // date and week, to warn (not block) when the new meal count goes over.
  const limitsOn = !!useAppSettings().home_kitchen?.enabled;
  const homeKitchen = useHomeKitchenSummary({
    enabled: limitsOn && editingCosts && !!session?.session_date && session.status !== 'Cancelled',
    date: session?.session_date ?? undefined,
    excludeSession: session?.id,
  });
  const limitProblems = editingCosts && session && homeKitchen?.date === session.session_date
    ? limitWarnings(homeKitchen, mealsTowardLimits(costDraft.prepared_at_home, costDraft.meals_served, session.serving_size))
    : [];

  // Offline: show the copy saved the last time this session was open here.
  // Returns false when there's none (and, with `orList`, shows what is saved).
  const showSavedCopy = useCallback(async (tab: OfflineTab, orList: boolean): Promise<boolean> => {
    const sessionId = Number(id);
    const snapshot = chef ? await snapshots.get(chef.id, sessionId) : await snapshots.getForOffline(sessionId);
    if (snapshot) setOffline({ snapshot, tab });
    else if (orList) setOfflineList(await snapshots.listForOffline());
    return !!snapshot;
  }, [id, chef]);

  const load = useCallback(() => {
    fetch(`/api/sessions/${id}`)
      .then(r => r.ok ? r.json()
        : Promise.reject(isUnreachableStatus(r.status) ? new TypeError('unreachable') : new Error(`Request failed: ${r.status}`)))
      .then(d => { setSession(d); setNotFound(false); setOffline(null); setOfflineList(null); setUnreachableChecks(0); })
      .catch((err: unknown) => {
        if (!isNetworkError(err)) {
          // The server answered (gone, an error, signed out): stop showing a
          // saved copy as if it were only offline, and stop re-checking.
          setNotFound(true);
          setOffline(null);
          setOfflineList(null);
          setUnreachableChecks(0);
          return;
        }
        setUnreachableChecks(n => n + 1);
        void showSavedCopy('overview', true);
      });
    // Load the most recent non-void invoice for this session
    fetch(`/api/invoices?session_id=${id}`)
      .then(r => r.ok ? r.json() : Promise.resolve([]))
      .then(data => {
        const list = Array.isArray(data) ? (data as InvoiceListItem[]).filter(i => i.status !== 'void') : [];
        setInvoice(list[0] || null);
      })
      .catch(() => {});
  }, [id, showSavedCopy]);

  useEffect(() => { load(); }, [load]);

  // Showing the saved copy: load the live page again when the browser is back
  // online, or later on a backoff while it thinks it is, or on "Try again".
  const showingSaved = !!offline || !!offlineList;
  useRecheckWhileUnreachable(showingSaved, unreachableChecks, load);

  // Keep this device's offline copy current: the details whenever they load
  // or change, the grocery list once its tab has loaded.
  const demoResetAt = chef?.demo?.next_reset_at;
  useEffect(() => {
    if (session && chef) void snapshots.saveSession(chef.id, session, { demoResetAt });
  }, [session, chef, demoResetAt]);
  const sessionId = session?.id;
  useEffect(() => {
    if (sessionId !== undefined && chef && isGroceryFor(groceryFor, sessionId)) {
      void snapshots.saveGrocery(chef.id, sessionId, groceryItems, { demoResetAt });
    }
  }, [groceryItems, groceryFor, sessionId, chef, demoResetAt]);

  useEffect(() => {
    if (tab === 'grocery' && session) loadGrocery();
  }, [tab, session?.id]);

  const loadGrocery = async () => {
    const forId = Number(id);
    setGroceryLoading(true);
    try {
      const data = await apiCall<GroceryListResponse>(`/api/sessions/${id}/grocery`);
      setGroceryItems(data.items || []);
      setGroceryFor(forId);
    } catch (err) {
      if (isNetworkError(err)) {
        if (!(await showSavedCopy('grocery', false))) show('You’re offline: the grocery list needs a connection', 'error');
        return;
      }
      // Generate fresh
      try {
        const data = await apiCall<GroceryListResponse>(`/api/sessions/${id}/grocery/generate`, 'POST');
        setGroceryItems(data.items || []);
        setGroceryFor(forId);
      } catch {
        show('Could not load grocery list', 'error');
      }
    } finally {
      setGroceryLoading(false);
    }
  };

  const toggleGroceryItem = async (item: GroceryToggle) => {
    try {
      const updated = await apiCall<GroceryItem>(`/api/grocery/${item.id}`, 'PUT', { is_checked: item.is_checked ? 0 : 1 });
      setGroceryItems(prev => prev.map(i => i.id === item.id ? { ...i, is_checked: updated.is_checked } : i));
    } catch (err) {
      show(isNetworkError(err) ? 'You’re offline: ticking items off needs a connection' : 'Could not update item', 'error');
    }
  };

  const uncheckAll = async () => {
    const checkedItems = groceryItems.filter(i => i.id && i.is_checked);
    for (const item of checkedItems) {
      await toggleGroceryItem({ ...item, is_checked: true });
    }
  };

  const handleMarkComplete = async () => {
    try {
      const updated = await apiCall<CompletedSession>(`/api/sessions/${id}/complete`, 'POST');
      setSession(updated);
      if (updated.next_session_id) {
        show(`Next session booked for ${fmtSessionDate(updated.next_session_date, 'EEE, MMM d')}`, 'success', 5000);
      }
      if (updated.client_email) {
        setShowEmailPrompt(true);
      } else if (!updated.next_session_id) {
        show('Session marked complete', 'success');
      }
    } catch {
      show('Could not update session', 'error');
    }
  };

  const handleRepeatChange = async (value: string) => {
    try {
      const updated = await apiCall<SessionDetailData>(`/api/sessions/${id}`, 'PUT', {
        repeat_every_weeks: value ? Number(value) : null,
      });
      setSession(updated);
      show(value ? 'Recurring — the next session is booked when this one is completed' : 'No longer recurring', 'success');
    } catch {
      show('Could not update the recurring setting', 'error');
    }
  };

  const handleDelete = async () => {
    try {
      await apiCall(`/api/sessions/${id}`, 'DELETE');
      show('Session deleted', 'info');
      navigate('/sessions');
    } catch (err) {
      if (errorMessage(err)?.includes('INVOICE_ATTACHED') || errorMessage(err)?.includes('invoice')) {
        show('Void the invoice before deleting this session', 'error', 5000);
      } else {
        show('Could not delete session', 'error');
      }
    }
  };

  const handleGeneratePDF = async () => {
    if (!session) return;
    setGenerating(true);
    try {
      await downloadServerPdf(`/api/sessions/${id}/pdf`, pdfFilename.mealPlan(session));
      show('PDF ready — tap to open', 'success');
    } catch {
      show('PDF could not be generated — try again', 'error');
    } finally {
      setGenerating(false);
    }
  };

  const sendOnce = useSingleFlight();
  const handleEmailPDF = () => sendOnce(emailMealPlan);
  const emailMealPlan = async () => {
    if (!session) return;
    const clientEmail = session.client_email;
    if (!clientEmail) {
      show('No email on file for this client — add one in the client profile first', 'error', 5000);
      return;
    }
    setEmailing(true);
    try {
      // The server renders and attaches the meal plan itself.
      const result = await apiCall<EmailSentResponse>(`/api/sessions/${id}/email-pdf`, 'POST');
      // Mirror what the server recorded (sent, failure cleared)
      setSession(prev => prev && ({ ...prev, pdf_emailed_at: new Date().toISOString(), pdf_email_failed_at: null }));
      show(emailSentMessage('Meal plan', result), 'success', 5000);
    } catch (err) {
      if (errorCode(err) === 'NO_EMAIL') {
        show('No email on file for this client', 'error', 4000);
      } else {
        // The server recorded the failed attempt; mirror it so the banner shows.
        if (isRecordedEmailFailure(errorCode(err))) {
          setSession(prev => prev && ({ ...prev, pdf_email_failed_at: new Date().toISOString() }));
        }
        show(errorMessage(err) || 'The meal plan was not sent', 'error', 8000);
      }
    } finally {
      setEmailing(false);
    }
  };

  const handleGroceryPDF = async () => {
    if (!session) return;
    try {
      await downloadServerPdf(`/api/sessions/${id}/grocery/pdf`, pdfFilename.grocery(session));
      show('PDF ready', 'success');
    } catch {
      show('PDF could not be generated', 'error');
    }
  };

  const handleClone = async (daysOffset: number) => {
    setCloning(true);
    try {
      const result = await apiCall<SessionDetailData>(`/api/sessions/${id}/clone`, 'POST', { days_offset: daysOffset });
      show(`Session cloned for ${fmtSessionDate(result.session_date, 'EEE, MMM d')}`, 'success');
      navigate(`/sessions/${result.id}`);
    } catch {
      show('Could not clone session', 'error');
    } finally {
      setCloning(false);
      setRepeatOpen(false);
    }
  };

  const handleCopyGroceryList = () => {
    if (!session) return;
    if (groceryItems.length === 0) { show('Generate a grocery list first', 'error'); return; }
    const STORE_ORDER = ['Produce', 'Meat & Seafood', 'Dairy & Eggs', 'Pantry & Dry Goods', 'Canned & Jarred', 'Herbs & Spices', 'Other'];
    const lines = [`🛒 Grocery list for ${session.client_name || 'session'}`, ''];
    const grouped: Record<string, GroceryItem[]> = {};
    for (const item of groceryItems) {
      const sec = item.store_section || 'Other';
      if (!grouped[sec]) grouped[sec] = [];
      grouped[sec].push(item);
    }
    const order = [...STORE_ORDER, ...Object.keys(grouped).filter(k => !STORE_ORDER.includes(k))];
    for (const sec of order) {
      if (!grouped[sec]) continue;
      lines.push(`📍 ${sec}`);
      for (const item of grouped[sec]) {
        lines.push(`  • ${item.ingredient_name} — ${item.total_quantity}`);
      }
      lines.push('');
    }
    const text = lines.join('\n');
    const copy = () => navigator.clipboard.writeText(text)
      .then(() => show('Grocery list copied to clipboard', 'success'))
      .catch(() => show('Could not copy to clipboard', 'error'));
    // Phones get the share sheet (Messages, Notes, …); desktops copy.
    if (typeof navigator.share === 'function' && window.matchMedia?.('(pointer: coarse)').matches) {
      navigator.share({ title: 'Grocery list', text }).catch((e: unknown) => {
        if (!(e instanceof DOMException && e.name === 'AbortError')) copy();
      });
    } else {
      copy();
    }
  };

  const handleSaveCosts = async () => {
    const milesProblem = milesError(costDraft.miles_driven);
    if (milesProblem) { show(milesProblem, 'error'); return; }
    const mealsProblem = limitsOn && costDraft.prepared_at_home ? mealsServedError(costDraft.meals_served) : null;
    if (mealsProblem) { show(mealsProblem, 'error'); return; }
    setSavingCosts(true);
    try {
      const fee  = parseNum(costDraft.service_fee)    || 0;
      const cost = parseNum(costDraft.ingredient_cost) || 0;
      // Only the changed fields: sending the whole session (client_id included)
      // re-ran the allergen check and refused sessions with an acknowledged conflict.
      const saved = await apiCall<SessionDetailData>(`/api/sessions/${id}`, 'PUT', {
        service_fee: fee,
        ingredient_cost: cost,
        miles_driven: optionalNumber(costDraft.miles_driven),
        ...editCostsHomeFields(limitsOn, session?.prepared_at_home, costDraft),
      });
      setSession(prev => ({
        ...prev!,
        service_fee: fee,
        ingredient_cost: cost,
        gross_margin: fee - cost,
        margin_pct: fee > 0 ? parseFloat(((fee - cost) / fee * 100).toFixed(1)) : 0,
        miles_driven: saved.miles_driven,
        meals_served: saved.meals_served,
        prepared_at_home: saved.prepared_at_home,
      }));
      setEditingCosts(false);
      show('Costs updated', 'success');
    } catch {
      show('Could not save costs', 'error');
    } finally {
      setSavingCosts(false);
    }
  };

  const handleSaveNotes = async () => {
    setSavingNotes(true);
    try {
      await apiCall(`/api/sessions/${id}`, 'PUT', { chef_notes: notesDraft });
      setSession(prev => ({ ...prev!, chef_notes: notesDraft }));
      setEditingNotes(false);
      show('Notes saved', 'success');
    } catch {
      show('Could not save notes', 'error');
    } finally {
      setSavingNotes(false);
    }
  };

  const regenerateGrocery = async () => {
    const forId = Number(id);
    setRegenerateOpen(false);
    setGroceryLoading(true);
    try {
      const data = await apiCall<GroceryListResponse>(`/api/sessions/${id}/grocery/generate`, 'POST');
      setGroceryItems(data.items || []);
      setGroceryFor(forId);
      show('Grocery list regenerated', 'success');
    } catch {
      show('Could not regenerate', 'error');
    } finally {
      setGroceryLoading(false);
    }
  };


  if (offline) {
    return <OfflineSessionView key={offline.snapshot.key} snapshot={offline.snapshot} initialTab={offline.tab} onRetry={load} />;
  }

  if (!session && offlineList) {
    return <OfflineHome saved={offlineList} missing onRetry={load} />;
  }

  if (!session && notFound) {
    return (
      <div className="page">
        <PageHeader title="Session" back="/sessions" />
        <div className="px-4 pt-8 text-center text-gray-500">Session not found</div>
      </div>
    );
  }

  if (!session) {
    return (
      <div className="page">
        <PageHeader title="Session" back="/sessions" />
        <div className="px-4 pt-4 space-y-3">
          <div className="skeleton h-6 w-2/3" /><div className="skeleton h-4 w-full" /><div className="skeleton h-4 w-1/2" />
        </div>
      </div>
    );
  }

  const feasibility = calcFeasibility(session.dishes || []);

  const grouped = groupByStoreSection(groceryItems);

  const { steps: timelineSteps, ovenConflicts } = generateTimeline(session.dishes || []);

  return (
    <div className="page">
      <PageHeader
        title={session.client_name || 'Session'}
        back="/sessions"
        subtitle={session.session_date ? fmtSessionDate(session.session_date, 'EEEE, MMMM d') : ''}
        action={
          <span className={`text-xs px-2 py-1 rounded-full font-medium ${STATUS_COLORS[session.status] || 'bg-gray-100'}`}>
            {session.status}
          </span>
        }
      />

      <EmailFailedBanner what="meal plan" failedAt={session.pdf_email_failed_at}
        onRetry={handleEmailPDF} retrying={emailing} onDownload={handleGeneratePDF} />

      {/* Stat row */}
      <div className="grid grid-cols-4 gap-0 bg-white border-b border-gray-100">
        {[
          ['Serves', session.serving_size],
          ['Dishes', (session.dishes || []).length],
          ['~Time', `${Math.round(feasibility.estimated_min)}m`],
          ['Margin', `${(session.margin_pct || 0).toFixed(0)}%`],
        ].map(([label, val], i) => (
          <div key={i} className="text-center py-3 border-r border-gray-100 last:border-0">
            <div className="text-[10px] text-gray-500">{label}</div>
            <div className="text-sm font-semibold text-navy">{val}</div>
          </div>
        ))}
      </div>

      {/* Feasibility badge */}
      <div className="flex items-center justify-center py-2 border-b border-gray-100">
        <span className={`text-xs px-3 py-1 rounded-full font-semibold ${FEASIBILITY_COLORS[feasibility.level]}`}>
          {feasibility.level} — {(feasibility.estimated_min || 0) > 60 ? `~${((feasibility.estimated_min || 0) / 60).toFixed(1)}h` : `${feasibility.estimated_min || 0}min`}
        </span>
      </div>

      {/* Tabs */}
      <div className="flex border-b border-gray-200 bg-white sticky top-[130px] z-10">
        {['overview', 'grocery', 'timeline'].map(t => (
          <button key={t} onClick={() => setTab(t)}
            className={`flex-1 py-3 text-xs font-medium capitalize ${tab === t ? 'text-green-dark border-b-2 border-green-dark' : 'text-gray-500'}`}
            style={{ minHeight: '44px' }}
          >
            {t.charAt(0).toUpperCase() + t.slice(1)}
          </button>
        ))}
      </div>

      <div className="px-4 pt-4 pb-36">
        {/* OVERVIEW TAB */}
        {tab === 'overview' && (
          <div className="space-y-4">
            {session.status !== 'Completed' && session.status !== 'Cancelled' && (() => {
              // Once the session's day has come, completing it is the next step.
              const due = !session.session_date || session.session_date <= localTodayStr();
              return (
                <button
                  onClick={handleMarkComplete}
                  className={`w-full py-3 rounded-xl font-semibold text-sm ${due
                    ? 'bg-green-dark text-white'
                    : 'border-2 border-green-mid text-green-dark'}`}
                >
                  ✓ Mark as Completed
                </button>
              );
            })()}

            <CookDaySheetButton session={session} onResult={r => show(r.message, r.ok ? 'success' : 'error', r.ok ? 3000 : 6000)} />

            <div className="card">
              <div className="flex items-center justify-between mb-2">
                <div className="section-header mb-0">Session Info</div>
                {!editingCosts && (
                  <button
                    onClick={() => { setCostDraft({ service_fee: session.service_fee || '', ingredient_cost: session.ingredient_cost || '', miles_driven: session.miles_driven === null ? '' : String(session.miles_driven), meals_served: session.meals_served === null ? '' : String(session.meals_served), prepared_at_home: isPreparedAtHome(session.prepared_at_home) }); setEditingCosts(true); }}
                    className="text-xs text-gray-400 hover:text-navy flex items-center gap-1"
                    style={{ minHeight: 'auto' }}
                  >
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                      <path d="M11 4H4a2 2 0 00-2 2v14a2 2 0 002 2h14a2 2 0 002-2v-7"/>
                      <path d="M18.5 2.5a2.121 2.121 0 013 3L12 15l-4 1 1-4 9.5-9.5z"/>
                    </svg>
                    Edit costs
                  </button>
                )}
              </div>
              <div className="space-y-2">
                <div className="flex justify-between text-sm"><span className="text-gray-500">Date</span><span>{session.session_date ? fmtSessionDate(session.session_date, 'EEE, MMM d, yyyy') : '—'}</span></div>
                <div className="flex justify-between text-sm"><span className="text-gray-500">Time</span><span>{fmtSessionTime(session.session_time)}</span></div>
                <div className="flex justify-between text-sm"><span className="text-gray-500">Window</span><span>{session.session_window_hours}h</span></div>
                <div className="flex justify-between items-center text-sm">
                  <label htmlFor="repeat" className="text-gray-500">Recurring</label>
                  <select id="repeat" value={session.repeat_every_weeks ?? ''} onChange={e => handleRepeatChange(e.target.value)}
                    className="w-auto py-1 pl-2 pr-7 text-sm text-right border-gray-200 rounded-lg" style={{ minHeight: 'auto' }}>
                    {REPEAT_OPTIONS.map(([w, label]) => <option key={label} value={w ?? ''}>{label}</option>)}
                  </select>
                </div>
                {(session.client_reminder_sent_at || session.chef_reminder_sent_at) && (
                  <div className="text-xs text-gray-400">
                    ⏰ Reminder {session.client_reminder_sent_at ? `emailed to client ${fmtUtcTimestamp(session.client_reminder_sent_at, 'MMM d, h:mm a')}` : `prep sheet sent ${fmtUtcTimestamp(session.chef_reminder_sent_at, 'MMM d, h:mm a')}`}
                  </div>
                )}
                {session.repeat_of && (
                  <div className="text-xs text-gray-400">
                    Booked automatically from <button className="underline" style={{ minHeight: 'auto' }} onClick={() => navigate(`/sessions/${session.repeat_of}`)}>the previous session</button>
                  </div>
                )}

                {editingCosts ? (
                  <>
                    <div className="flex items-center justify-between text-sm gap-2">
                      <span className="text-gray-500 shrink-0">Service Fee</span>
                      <div className="relative w-28">
                        <span className="absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-400 text-xs">$</span>
                        <input
                          type="number" min="0" step="10"
                          aria-label="Service fee"
                          value={costDraft.service_fee}
                          onChange={e => setCostDraft(p => ({ ...p, service_fee: e.target.value }))}
                          className="pl-5 pr-2 py-1.5 w-full text-sm text-right rounded-lg border border-gray-200 focus:outline-hidden focus:ring-2 focus:ring-green-mid"
                        />
                      </div>
                    </div>
                    <div className="flex items-center justify-between text-sm gap-2">
                      <span className="text-gray-500 shrink-0">Ingredient Cost</span>
                      <div className="relative w-28">
                        <span className="absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-400 text-xs">$</span>
                        <input
                          type="number" min="0" step="5"
                          aria-label="Ingredient cost"
                          value={costDraft.ingredient_cost}
                          onChange={e => setCostDraft(p => ({ ...p, ingredient_cost: e.target.value }))}
                          className="pl-5 pr-2 py-1.5 w-full text-sm text-right rounded-lg border border-gray-200 focus:outline-hidden focus:ring-2 focus:ring-green-mid"
                        />
                      </div>
                    </div>
                    <div className="flex items-center justify-between text-sm gap-2">
                      <label htmlFor="session-miles-driven" className="text-gray-500 shrink-0">Miles Driven <span className="text-xs">(round trip)</span></label>
                      <div className="w-28">
                        <input id="session-miles-driven"
                          type="text" inputMode="decimal" autoComplete="off"
                          placeholder="—"
                          value={costDraft.miles_driven}
                          onChange={e => setCostDraft(p => ({ ...p, miles_driven: e.target.value }))}
                          className="px-2 py-1.5 w-full text-sm text-right rounded-lg border border-gray-200 focus:outline-hidden focus:ring-2 focus:ring-green-mid"
                        />
                      </div>
                    </div>
                    <MadeAtHomeCheckbox limitsOn={limitsOn} id="session-prepared-at-home"
                      checked={costDraft.prepared_at_home}
                      onChange={checked => setCostDraft(p => ({ ...p, prepared_at_home: checked }))} />
                    {limitsOn && costDraft.prepared_at_home && (
                      <div className="flex items-center justify-between text-sm gap-2">
                        <label htmlFor="session-meals-served" className="text-gray-500 shrink-0">Meals Served</label>
                        <div className="w-28">
                          <input id="session-meals-served"
                            type="text" inputMode="numeric" autoComplete="off"
                            placeholder={String(session.serving_size || 0)}
                            aria-describedby="session-meals-help"
                            value={costDraft.meals_served}
                            onChange={e => setCostDraft(p => ({ ...p, meals_served: e.target.value }))}
                            className="px-2 py-1.5 w-full text-sm text-right rounded-lg border border-gray-200 focus:outline-hidden focus:ring-2 focus:ring-green-mid"
                          />
                        </div>
                      </div>
                    )}
                    {limitsOn && costDraft.prepared_at_home && (
                      <p id="session-meals-help" className="text-xs text-gray-500">For your home kitchen limits. Blank counts the servings.</p>
                    )}
                    <HomeKitchenWarning warnings={limitProblems} />
                    <div className="flex gap-2 pt-1">
                      <button
                        onClick={handleSaveCosts}
                        disabled={savingCosts}
                        className="flex-1 py-2 bg-navy text-white rounded-xl text-sm font-semibold disabled:opacity-60"
                        style={{ minHeight: '40px' }}
                      >
                        {savingCosts ? 'Saving…' : 'Save'}
                      </button>
                      <button
                        onClick={() => setEditingCosts(false)}
                        className="px-4 py-2 border border-gray-200 text-gray-600 rounded-xl text-sm"
                        style={{ minHeight: '40px' }}
                      >
                        Cancel
                      </button>
                    </div>
                  </>
                ) : (
                  <>
                    <div className="flex justify-between text-sm"><span className="text-gray-500">Service Fee</span><span className="font-semibold">${(session.service_fee || 0).toFixed(2)}</span></div>
                    <div className="flex justify-between text-sm"><span className="text-gray-500">Ingredient Cost</span><span>${(session.ingredient_cost || 0).toFixed(2)}</span></div>
                    {session.miles_driven !== null && (
                      <div className="flex justify-between text-sm gap-2">
                        <span className="text-gray-500">Miles Driven</span>
                        <span className="text-right">{fmtMiles(session.miles_driven)}</span>
                      </div>
                    )}
                    {limitsOn && (
                      <div className="flex justify-between text-sm gap-2">
                        <span className="text-gray-500">Made in my home kitchen</span>
                        <span className="text-right" data-testid="session-prepared-at-home">
                          {session.prepared_at_home === null ? 'Not marked (not counted)' : session.prepared_at_home ? 'Yes' : 'No'}
                        </span>
                      </div>
                    )}
                    {limitsOn && isPreparedAtHome(session.prepared_at_home) && (
                      <div className="flex justify-between text-sm gap-2">
                        <span className="text-gray-500">Meals Served</span>
                        <span className="text-right">
                          {mealsCounted(session.meals_served, session.serving_size)}
                          {session.meals_served === null && <span className="text-xs text-gray-400"> (servings)</span>}
                        </span>
                      </div>
                    )}
                    <div className="flex justify-between text-sm">
                      <span className="text-gray-500">Gross Margin</span>
                      <span className={`font-bold ${marginColor(session.margin_pct)}`}>
                        ${(session.gross_margin || 0).toFixed(2)} ({(session.margin_pct || 0).toFixed(1)}%)
                      </span>
                    </div>
                  </>
                )}
              </div>
            </div>

            {/* Invoice status card */}
            {(() => {
              const INV_CFG: Record<string, { label: string; bg: string; text: string }> = {
                draft: { label: 'Draft',  bg: 'bg-gray-100',   text: 'text-gray-600'  },
                sent:  { label: 'Sent',   bg: 'bg-blue-100',   text: 'text-blue-700'  },
                paid:  { label: 'Paid',   bg: 'bg-green-100',  text: 'text-green-700' },
                void:  { label: 'Void',   bg: 'bg-red-100',    text: 'text-red-600'   },
              };
              const today = localTodayStr();
              // Only a sent invoice can be overdue: not a draft (not sent yet) or a void one.
              const overdue = invoice && invoice.status === 'sent' && invoice.due_date && invoice.due_date < today;
              const cfg = INV_CFG[invoice?.status ?? ''] || INV_CFG.draft;

              return (
                <div className="card">
                  <div className="flex items-center justify-between">
                    <div className="section-header mb-0">Invoice</div>
                    {invoice ? (
                      <span className={`text-xs px-2 py-0.5 rounded-full font-semibold ${cfg.bg} ${cfg.text}`}>
                        {cfg.label}
                      </span>
                    ) : (
                      <span className="text-xs text-gray-400">None yet</span>
                    )}
                  </div>

                  {invoice ? (
                    <div className="mt-2 space-y-1">
                      <div className="flex justify-between text-sm">
                        <span className="text-gray-500">{invoice.invoice_number}</span>
                        <span className="font-semibold text-navy">${(invoice.total || 0).toFixed(2)}</span>
                      </div>
                      {invoice.status === 'paid' && invoice.paid_at && (
                        <div className="text-xs text-green-600 font-medium">
                          ✓ Paid {fmtUtcTimestamp(invoice.paid_at, 'MMM d, yyyy')}
                        </div>
                      )}
                      {overdue && (
                        <div className="text-xs text-danger font-medium">⚠ Overdue since {invoice.due_date}</div>
                      )}
                      {!overdue && invoice.due_date && invoice.status !== 'paid' && (
                        <div className="text-xs text-gray-400">Due {invoice.due_date}</div>
                      )}
                      <button
                        onClick={() => navigate(`/invoices/${invoice.id}`)}
                        className="w-full mt-2 py-2 text-xs font-semibold text-navy border border-gray-200 rounded-xl hover:bg-blue-light transition-colors"
                        style={{ minHeight: 'auto' }}
                      >
                        View / Edit Invoice →
                      </button>
                    </div>
                  ) : (
                    <div className="mt-1">
                      <p className="text-xs text-gray-400">No invoice created for this session yet.</p>
                      <button
                        onClick={() => navigate(`/invoices/new?session_id=${id}`)}
                        className="w-full mt-2 py-2 text-xs font-semibold text-navy border border-gray-200 rounded-xl hover:bg-blue-light transition-colors"
                        style={{ minHeight: 'auto' }}
                      >
                        Create Invoice →
                      </button>
                    </div>
                  )}
                </div>
              );
            })()}

            <div className="card">
              <div className="section-header">Menu</div>
              {(session.dishes || []).length === 0 ? (
                <p className="text-sm text-gray-400">No dishes added</p>
              ) : (
                <div className="space-y-2">
                  {session.dishes.map(d => (
                    <div key={d.id} className="flex items-center justify-between py-2 border-b border-gray-100 last:border-0">
                      <div>
                        <button type="button" className="text-sm font-medium text-navy text-left underline-offset-2 hover:underline"
                          style={{ minHeight: 'auto' }}
                          onClick={() => navigate(`/recipes/${d.id}?servings=${session.serving_size || 4}`)}>
                          {d.name}
                        </button>
                        <div className="text-xs text-gray-500">{d.category} · {(d.prep_time_min || 0) + (d.cook_time_min || 0)} min · amounts for {session.serving_size || 4}</div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Chef Notes — always visible, inline-editable */}
            <div className="card">
              <div className="flex items-center justify-between mb-2">
                <div className="section-header mb-0">Chef Notes</div>
                {!editingNotes && (
                  <button
                    onClick={() => { setNotesDraft(session.chef_notes || ''); setEditingNotes(true); }}
                    className="text-xs text-gray-400 hover:text-navy flex items-center gap-1"
                    style={{ minHeight: 'auto' }}
                  >
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                      <path d="M11 4H4a2 2 0 00-2 2v14a2 2 0 002 2h14a2 2 0 002-2v-7"/>
                      <path d="M18.5 2.5a2.121 2.121 0 013 3L12 15l-4 1 1-4 9.5-9.5z"/>
                    </svg>
                    {session.chef_notes ? 'Edit' : 'Add'}
                  </button>
                )}
              </div>

              {editingNotes ? (
                <div>
                  <textarea
                    rows={4}
                    autoFocus
                    aria-label="Session notes"
                    value={notesDraft}
                    onChange={e => setNotesDraft(e.target.value)}
                    placeholder="Session-specific reminders, client preferences, access notes…"
                    className="w-full text-sm border border-gray-200 rounded-xl px-3 py-2.5 focus:outline-hidden focus:ring-2 focus:ring-green-mid resize-none"
                  />
                  <div className="flex gap-2 mt-2">
                    <button
                      onClick={handleSaveNotes}
                      disabled={savingNotes}
                      className="flex-1 py-2 bg-navy text-white rounded-xl text-sm font-semibold disabled:opacity-60"
                      style={{ minHeight: '40px' }}
                    >
                      {savingNotes ? 'Saving…' : 'Save'}
                    </button>
                    <button
                      onClick={() => setEditingNotes(false)}
                      className="px-4 py-2 border border-gray-200 text-gray-600 rounded-xl text-sm"
                      style={{ minHeight: '40px' }}
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              ) : session.chef_notes ? (
                <p className="text-sm text-gray-700 whitespace-pre-wrap">{session.chef_notes}</p>
              ) : (
                <p className="text-sm text-gray-400 italic">No notes for this session</p>
              )}
            </div>

            {/* Kept apart from the everyday actions above, at the very end. */}
            <div className="pt-6">
              <button onClick={() => setDeleteOpen(true)} className="w-full py-3 border border-danger text-danger rounded-xl font-medium text-sm">
                Delete Session
              </button>
            </div>
          </div>
        )}

        {/* GROCERY TAB */}
        {tab === 'grocery' && (
          <div>
            <div className="flex gap-2 mb-4">
              <button onClick={() => (regenerateWarning(groceryItems) ? setRegenerateOpen(true) : regenerateGrocery())} className="flex-1 py-2.5 border border-gray-200 text-gray-600 rounded-xl text-xs font-medium">
                ↺ Regenerate
              </button>
              <button onClick={uncheckAll} className="flex-1 py-2.5 border border-gray-200 text-gray-600 rounded-xl text-xs font-medium">
                Uncheck All
              </button>
              <button onClick={handleCopyGroceryList} className="flex-1 py-2.5 border border-gray-200 text-gray-600 rounded-xl text-xs font-medium">
                📋 Copy / Share
              </button>
              <button onClick={handleGroceryPDF} className="flex-1 py-2.5 bg-navy text-white rounded-xl text-xs font-medium">
                PDF
              </button>
            </div>

            {groceryLoading ? (
              <div className="space-y-2">{[1,2,3,4].map(i => <div key={i} className="skeleton h-12 rounded-xl" />)}</div>
            ) : Object.keys(grouped).length === 0 ? (
              <div className="card text-center py-8">
                <div className="text-gray-400 text-sm">No grocery items — tap Regenerate</div>
              </div>
            ) : Object.entries(grouped).map(([section, items]) => {
              const collapsed = collapsedSections[section];
              const checkedCount = items.filter(i => i.is_checked).length;
              return (
                <div key={section} className="mb-4">
                  <div className="flex items-center justify-between mb-2">
                    <button
                      onClick={() => setCollapsedSections(prev => ({ ...prev, [section]: !prev[section] }))}
                      className="flex items-center gap-2 font-display font-semibold text-green-dark text-sm"
                      style={{ minHeight: 'auto' }}
                    >
                      <span>{collapsed ? '▶' : '▼'}</span>
                      {section} <span className="text-xs font-sans font-normal text-gray-400">({checkedCount}/{items.length})</span>
                    </button>
                    <button
                      onClick={() => { const allChecked = items.every(i => i.is_checked); items.forEach(i => { if (i.id && i.is_checked === (allChecked ? 1 : 0)) toggleGroceryItem(i); }); }}
                      className="text-xs text-navy-mid font-medium"
                      style={{ minHeight: 'auto' }}
                    >
                      Mark All
                    </button>
                  </div>
                  {!collapsed && sinkTicked(items).map((item, idx) => {
                    const sourceList = Array.isArray(item.source_dishes) ? item.source_dishes : (() => { try { return JSON.parse(item.source_dishes || '[]'); } catch { return []; } })();
                    return (
                      <div
                        key={item.id || idx}
                        {...toggleable(item.is_checked)}
                        className={`flex items-start gap-3 py-2.5 px-3 mb-1.5 rounded-xl cursor-pointer transition-colors ${item.is_checked ? 'bg-gray-50' : 'bg-white border border-gray-100'}`}
                        onClick={() => item.id && toggleGroceryItem(item)}
                      >
                        <div className={`w-5 h-5 rounded border-2 shrink-0 mt-0.5 flex items-center justify-center ${item.is_checked ? 'bg-green-mid border-green-mid' : 'border-gray-300'}`}>
                          {item.is_checked ? <span className="text-white text-xs">✓</span> : null}
                        </div>
                        <div className="flex-1">
                          <div className={`text-sm font-medium ${item.is_checked ? 'line-through text-gray-400' : 'text-navy'}`}>
                            {item.ingredient_name} — <span className="font-semibold">{item.total_quantity}</span>
                          </div>
                          {sourceList.length > 0 && (
                            <div className="text-xs text-gray-400 mt-0.5">{sourceList.join(' · ')}</div>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              );
            })}
          </div>
        )}

        {/* TIMELINE TAB */}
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
              <div className="space-y-1">
                {timelineSteps.map((step, i) => (
                  <div
                    key={i}
                    className={`flex items-start gap-3 py-2.5 px-3 rounded-xl cursor-pointer transition-colors ${
                      step.type === 'setup' || step.type === 'cleanup' || step.type === 'label'
                        ? 'bg-gray-50'
                        : step.type === 'prep' ? 'bg-blue-light'
                        : 'bg-warm-white'
                    }`}
                  >
                    <div className={`w-2 h-2 rounded-full shrink-0 mt-2 ${
                      step.type === 'prep' ? 'bg-navy' :
                      step.type === 'cook' ? 'bg-green-mid' :
                      'bg-gray-400'
                    }`} />
                    <p className="text-sm text-gray-700">{step.label}</p>
                  </div>
                ))}
              </div>
            </div>

            <div className="section-header">Estimated Total: ~{Math.round(feasibility.estimated_min)} min</div>
          </div>
        )}
      </div>

      {/* Fixed bottom actions. On a phone the Grocery tab gives this space to the
          list: it has its own PDF button, and the rest are a tab away. */}
      <div className={`fixed fixed-action-bar left-0 right-0 bg-white border-t border-gray-100 px-4 py-3 z-20 md:left-[220px] ${tab === 'grocery' ? 'hidden md:block' : ''}`}>
        <div className="max-w-3xl mx-auto flex gap-2">
          <button
            onClick={handleGeneratePDF}
            disabled={generating || emailing}
            className="flex-1 py-3.5 bg-navy text-white rounded-xl font-semibold text-sm disabled:opacity-60"
          >
            {generating ? 'Generating...' : '📄 PDF'}
          </button>
          <button
            onClick={handleEmailPDF}
            disabled={emailing || generating || !session?.client_email}
            className="flex-1 py-3.5 bg-green-dark text-white rounded-xl font-semibold text-sm disabled:opacity-60"
            title={session?.client_email ? `Send to ${session.client_email}` : 'Add email to client profile first'}
          >
            {emailing ? (
              <span className="flex items-center justify-center gap-1.5">
                <span className="animate-spin inline-block">⟳</span>
              </span>
            ) : '✉️ Email'}
          </button>
          <button
            onClick={() => setRepeatOpen(true)}
            disabled={cloning}
            className="flex-1 py-3.5 bg-warm-white border border-gray-200 text-navy rounded-xl font-semibold text-sm hover:bg-blue-light transition-colors disabled:opacity-60"
            title="Clone this session to a future date"
          >
            🔁 Repeat
          </button>
          <button aria-label={invoice ? `View invoice ${invoice.invoice_number}` : 'Create invoice for this session'}
            onClick={() => invoice
              ? navigate(`/invoices/${invoice.id}`)
              : navigate(`/invoices/new?session_id=${id}`)
            }
            className={`px-4 py-3.5 rounded-xl font-semibold text-sm transition-colors ${
              invoice
                ? 'bg-green-light text-green-dark border border-green-mid hover:bg-green-mid hover:text-white'
                : 'bg-warm-white border border-gray-200 text-navy hover:bg-blue-light'
            }`}
            title={invoice ? `View invoice ${invoice.invoice_number}` : 'Create invoice for this session'}
          >
            🧾
          </button>
        </div>
        {session?.pdf_emailed_at && (
          <div className="text-center text-xs text-gray-400 mt-1.5">
            Last sent {fmtUtcTimestamp(session.pdf_emailed_at, "MMM d 'at' h:mm a")}
          </div>
        )}
      </div>

      <ConfirmModal
        open={deleteOpen}
        title="Delete Session"
        message="This will permanently delete this session and all associated data."
        onConfirm={handleDelete}
        onCancel={() => setDeleteOpen(false)}
      />

      <ConfirmModal
        open={regenerateOpen}
        title="Rebuild the grocery list?"
        message={`${regenerateWarning(groceryItems) ?? ''} Rebuild only if the menu has changed.`}
        confirmLabel="Rebuild list"
        confirmClass="bg-navy"
        onConfirm={regenerateGrocery}
        onCancel={() => setRegenerateOpen(false)}
      />

      {/* Email prompt — shown after marking complete when client has an email */}
      {showEmailPrompt && (
        <Modal onClose={() => { setShowEmailPrompt(false); show('Session marked complete', 'success'); }} labelledBy="session-complete-title">
            <div className="text-2xl mb-2 text-center" aria-hidden="true">✅</div>
            <h2 id="session-complete-title" className="font-display font-semibold text-navy text-lg mb-1 text-center">Session Complete!</h2>
            <p className="text-sm text-gray-500 mb-5 text-center">
              Send the meal plan PDF to{' '}
              <span className="font-medium text-navy">{session.client_name}</span>?
            </p>
            <button
              onClick={async () => {
                setShowEmailPrompt(false);
                await handleEmailPDF();
              }}
              disabled={emailing}
              className="w-full py-3.5 bg-green-dark text-white rounded-xl font-semibold text-sm mb-2 disabled:opacity-60"
            >
              {emailing ? 'Sending…' : `✉️ Send to ${session.client_email}`}
            </button>
            <button
              onClick={() => { setShowEmailPrompt(false); show('Session marked complete', 'success'); }}
              className="w-full py-3 text-sm text-gray-500 font-medium"
              style={{ minHeight: 'auto' }}
            >
              Skip for now
            </button>
        </Modal>
      )}

      {/* Repeat Session modal */}
      {repeatOpen && (
        <Modal onClose={() => setRepeatOpen(false)} labelledBy="repeat-session-title" locked={cloning}>
            <h2 id="repeat-session-title" className="font-display font-semibold text-navy text-lg mb-1"><span aria-hidden="true">🔁 </span>Repeat Session</h2>
            <p className="text-sm text-gray-500 mb-5">
              Clone this session with the same client, menu, and costs — shifted forward by:
            </p>
            <div className="space-y-2">
              {[
                { label: '+1 week', days: 7,  sub: session.session_date ? (() => { try { const d = new Date(session.session_date + 'T12:00:00'); d.setDate(d.getDate() + 7); return format(d, 'EEEE, MMM d'); } catch { return ''; } })() : '' },
                { label: '+2 weeks', days: 14, sub: session.session_date ? (() => { try { const d = new Date(session.session_date + 'T12:00:00'); d.setDate(d.getDate() + 14); return format(d, 'EEEE, MMM d'); } catch { return ''; } })() : '' },
                { label: '+4 weeks', days: 28, sub: session.session_date ? (() => { try { const d = new Date(session.session_date + 'T12:00:00'); d.setDate(d.getDate() + 28); return format(d, 'EEEE, MMM d'); } catch { return ''; } })() : '' },
              ].map(opt => (
                <button
                  key={opt.days}
                  onClick={() => handleClone(opt.days)}
                  disabled={cloning}
                  className="w-full flex items-center justify-between px-4 py-3.5 bg-warm-white border border-gray-200 rounded-xl hover:border-navy hover:bg-blue-light transition-colors disabled:opacity-50"
                >
                  <span className="font-semibold text-navy text-sm">{opt.label}</span>
                  {opt.sub && <span className="text-xs text-gray-500">{opt.sub}</span>}
                </button>
              ))}
            </div>
            <button
              onClick={() => setRepeatOpen(false)}
              className="w-full mt-3 py-3 text-sm text-gray-500 font-medium"
              style={{ minHeight: 'auto' }}
            >
              Cancel
            </button>
        </Modal>
      )}
    </div>
  );
}
