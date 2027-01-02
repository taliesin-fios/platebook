// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { useState, useEffect, useCallback, useRef } from 'react';
import { useParams, useNavigate, useSearchParams } from 'react-router';
import { format } from 'date-fns';
import { localDateStrOffset, localTodayStr, parseLocalDate, zonedDateStrOffset } from '../utils/dateUtils';
import { useAppSettings } from '../App';
import PageHeader from '../components/PageHeader';
import EmailFailedBanner from '../components/EmailFailedBanner';
import ConfirmModal from '../components/ConfirmModal';
import PaymentModal from '../components/PaymentModal';
import { useCopyReminder } from '../components/CopyReminder';
import { useToast } from '../components/Toast';
import { downloadServerPdf, pdfFilename } from '../utils/serverPdf';
import { parseNum, type NumInput } from '../utils/numbers';
import { fmtCents, invoiceTotals, toCents } from '../utils/money';
import { isBadAmount, readNumber } from '../utils/cakePricing';
import { FINAL_STATUSES, needsFinalConfirm } from '../utils/invoiceStatus';
import { daysOverdue, overdueLabel } from '../utils/invoiceOverdue';
import { emailSentMessage, isRecordedEmailFailure } from '../utils/emailResult';
import { useSingleFlight } from '../hooks/useSingleFlight';
import { apiCall } from '../hooks/useApi';
import { paidSummary, paymentErrorField, savedPaymentForm, type PaymentBody } from '../utils/invoicePayment';
import type { ClientLink, EmailSentResponse, Invoice, Settings } from '../types';

interface LineItemDraft {
  _key: string;
  id?: number;
  invoice_id?: number;
  sort_order: number;
  description: string;
  quantity: NumInput;
  unit_price: NumInput;
  amount: NumInput;
}

interface InvoiceForm {
  status: string;
  issue_date: string;
  due_date: string;
  client_name: string;
  client_email: string;
  client_phone: string;
  client_address: string;
  business_name: string;
  chef_name: string;
  chef_email: string;
  chef_phone: string;
  message: string;
  internal_notes: string;
  materials_cost: NumInput;
  tax_rate: NumInput;
  invoice_number: string;
  line_items: LineItemDraft[];
}

type Preset = { description: string; unit_price: number };

type ApiResult<T> = T & { error?: string; code?: string };
/** The invoice as saved on the server: what PDF and email act on. */
interface SavedRef { id: number; invoice_number: string }

// ── Constants ──────────────────────────────────────────────────────────────────

const LINE_ITEM_PRESETS: Preset[] = [
  { description: 'Meal Prep Session',              unit_price: 0 },
  { description: 'Grocery Shopping',               unit_price: 0 },
  { description: 'Recipe Consultation',            unit_price: 0 },
  { description: 'Custom Menu Planning',           unit_price: 0 },
  { description: 'Travel / Mileage',               unit_price: 0 },
  { description: 'Specialty Ingredients',          unit_price: 0 },
  { description: 'Equipment Fee',                  unit_price: 0 },
  { description: 'Cleaning & Prep',                unit_price: 0 },
  { description: 'Portioning & Labeling',          unit_price: 0 },
  { description: 'Delivery Fee',                   unit_price: 0 },
  { description: 'Gratuity',                       unit_price: 0 },
  { description: 'Discount',                       unit_price: 0 },
];

const STATUS_CONFIG: Record<string, { label: string; bg: string; text: string }> = {
  draft: { label: 'Draft',  bg: 'bg-gray-100',   text: 'text-gray-600' },
  sent:  { label: 'Sent',   bg: 'bg-blue-100',   text: 'text-blue-700' },
  paid:  { label: 'Paid',   bg: 'bg-green-100',  text: 'text-green-700' },
  void:  { label: 'Void',   bg: 'bg-red-100',    text: 'text-red-600' },
};

// Rounded to cents the way the server stores it (utils/money.ts).
const fmt$ = (v: unknown) => fmtCents(toCents(v));
const fmtDate = (str: string) => {
  try { return format(parseLocalDate(str), 'MMMM d, yyyy'); } catch { return str || ''; }
};

// Compares forms for unsaved edits; status only changes through a save.
const formKey = (f: InvoiceForm) => JSON.stringify({ ...f, status: null });

// ── Payment as saved ───────────────────────────────────────────────────────────
interface SavedPayment {
  paid_at: string | null;
  payment_method: string | null;
  payment_note: string | null;
  paid_online: boolean;
}
const NO_PAYMENT: SavedPayment = { paid_at: null, payment_method: null, payment_note: null, paid_online: false };
const paymentOf = (inv: Invoice): SavedPayment => ({
  paid_at: inv.paid_at,
  payment_method: inv.payment_method,
  payment_note: inv.payment_note,
  paid_online: inv.paid_online === 1,
});

// ── Blank line item ────────────────────────────────────────────────────────────
const blankLine = (idx = 0): LineItemDraft => ({
  _key:        Math.random().toString(36).slice(2),
  sort_order:  idx,
  description: '',
  quantity:    1,
  unit_price:  0,
  amount:      0,
});

// ── Main component ─────────────────────────────────────────────────────────────
export default function InvoiceBuilder() {
  const { id }           = useParams();
  const [searchParams]   = useSearchParams();
  const navigate         = useNavigate();
  const { show }         = useToast();
  const isNew            = !id || id === 'new';

  // ── State ────────────────────────────────────────────────────────────────────
  const [loading,     setLoading]     = useState(!isNew);
  const [saving,      setSaving]      = useState(false);
  const [emailing,    setEmailing]    = useState(false);
  const [showPresets, setShowPresets] = useState(false);
  const [logoBase64,  setLogoBase64]  = useState<string | null>(null);
  // Last failed email (server-recorded; not part of the editable form)
  const [emailFailedAt, setEmailFailedAt] = useState<string | null>(null);
  const [savedKey,    setSavedKey]    = useState('');
  const [savedStatus, setSavedStatus] = useState('draft');
  const [savedDue,    setSavedDue]    = useState('');
  // An invoice for a session takes its costs from the session.
  const [hasSession,  setHasSession]  = useState(false);
  // Asking before a save that makes the invoice paid or void (both are final).
  const [confirmFinal, setConfirmFinal] = useState<string | null>(null);
  // When and how a paid invoice was paid, as saved; and its edit dialog.
  const [savedPayment, setSavedPayment] = useState<SavedPayment>(NO_PAYMENT);
  const [editingPayment, setEditingPayment] = useState(false);
  const locked = !isNew && (savedStatus === 'paid' || savedStatus === 'void');
  // Overdue as saved, on the account's clock (the invoice list's rule).
  const { timezone } = useAppSettings();
  const accountToday = zonedDateStrOffset(timezone, 0);
  const late = isNew ? null : daysOverdue(savedDue, savedStatus, accountToday);
  const { copyReminder, busyId: reminderBusyId, dialog: reminderDialog } = useCopyReminder();
  const presetsRef = useRef<HTMLDivElement>(null);
  const createdFromRef = useRef<string | null>(null); // StrictMode runs effects twice: POST once per source

  // Convert a server invoice object → form state
  const invToForm = (inv: Invoice): InvoiceForm => ({
    status:         inv.status         || 'draft',
    issue_date:     inv.issue_date     || '',
    due_date:       inv.due_date       || '',
    client_name:    inv.client_name    || '',
    client_email:   inv.client_email   || '',
    client_phone:   inv.client_phone   || '',
    client_address: inv.client_address || '',
    business_name:  inv.business_name  || '',
    chef_name:      inv.chef_name      || '',
    chef_email:     inv.chef_email     || '',
    chef_phone:     inv.chef_phone     || '',
    message:        inv.message        || '',
    internal_notes: inv.internal_notes || '',
    materials_cost: inv.materials_cost ?? '',
    tax_rate:       inv.tax_rate       || 0,
    invoice_number: inv.invoice_number || '',
    line_items:     (inv.line_items || []).map(li => ({
      ...li,
      _key: Math.random().toString(36).slice(2),
    })),
  });

  // Load logo + chef defaults from settings once on mount.
  // Chef defaults only apply to new invoices — never overwrite saved invoice fields.
  useEffect(() => {
    fetch('/api/settings')
      .then(r => r.ok ? r.json() : {})
      .then((d: Partial<Settings>) => {
        if (d.logo_base64) setLogoBase64(d.logo_base64);
        if (isNew) {
          setForm(f => ({
            ...f,
            business_name: f.business_name || d.business_name || '',
            chef_name:     f.chef_name     || d.chef_name     || '',
            chef_email:    f.chef_email    || d.email         || '',
            chef_phone:    f.chef_phone    || d.phone         || '',
          }));
        }
      })
      .catch(() => console.warn('Could not load settings for invoice'));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const [form, setForm] = useState<InvoiceForm>({
    status:          'draft',
    issue_date:      localTodayStr(),
    due_date:        localDateStrOffset(14),
    client_name:     '',
    client_email:    '',
    client_phone:    '',
    client_address:  '',
    business_name:   '',
    chef_name:       '',
    chef_email:      '',
    chef_phone:      '',
    message:         '',
    internal_notes:  '',
    materials_cost:  '',
    tax_rate:        0,
    line_items:      [blankLine(0)],
    invoice_number:  '',
  });

  // Close preset dropdown on outside click
  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (presetsRef.current && !presetsRef.current.contains(e.target as Node)) {
        setShowPresets(false);
      }
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, []);

  // ── Load existing invoice ────────────────────────────────────────────────────
  useEffect(() => {
    if (isNew) {
      // Pre-fill from session or client via query params
      const sessionId = searchParams.get('session_id');
      const clientId  = searchParams.get('client_id');

      if (sessionId) {
        if (createdFromRef.current === `s${sessionId}`) return;
        createdFromRef.current = `s${sessionId}`;
        fetch(`/api/invoices/from-session/${sessionId}`, { method: 'POST' })
          .then(r => r.ok ? r.json() : { error: `Request failed: ${r.status}` })
          .then((inv: ApiResult<Invoice>) => {
            if (inv.error) { show(inv.error, 'error'); return; }
            navigate(`/invoices/${inv.id}`, { replace: true });
          })
          .catch(() => show('Could not create invoice from session', 'error'));
      } else if (clientId) {
        if (createdFromRef.current === `c${clientId}`) return;
        createdFromRef.current = `c${clientId}`;
        fetch(`/api/invoices/from-client/${clientId}`, { method: 'POST' })
          .then(r => r.ok ? r.json() : { error: `Request failed: ${r.status}` })
          .then((inv: ApiResult<Invoice>) => {
            if (inv.error) { show(inv.error, 'error'); return; }
            navigate(`/invoices/${inv.id}`, { replace: true });
          })
          .catch(() => show('Could not create invoice from client', 'error'));
      }
      return;
    }

    setLoading(true);
    fetch(`/api/invoices/${id}`)
      .then(r => r.ok ? r.json() : { error: 'Invoice not found' })
      .then((inv: ApiResult<Invoice>) => {
        if (inv.error) { show('Invoice not found', 'error'); navigate('/invoices'); return; }
        const loaded = invToForm(inv);
        setEmailFailedAt(inv.email_failed_at);
        setForm(loaded);
        setSavedKey(formKey(loaded));
        setSavedStatus(loaded.status);
        setSavedDue(loaded.due_date);
        setSavedPayment(paymentOf(inv));
        setHasSession(inv.session_id !== null);
      })
      .finally(() => setLoading(false));
  }, [id]);

  // ── Derived totals ───────────────────────────────────────────────────────────
  // In whole cents, as the server will store them, so the preview matches the saved invoice and PDF.
  const totals    = invoiceTotals(form.line_items.map(li => li.amount), form.tax_rate);
  const subtotal  = totals.subtotalCents / 100;
  const taxAmount = totals.taxCents / 100;
  const total     = totals.totalCents / 100;

  // ── Field helpers ────────────────────────────────────────────────────────────
  const setField = <K extends keyof InvoiceForm>(key: K, val: InvoiceForm[K]) => setForm(f => ({ ...f, [key]: val }));

  const updateLine = (key: string, field: 'description' | 'quantity' | 'unit_price', val: string) => {
    setForm(f => ({
      ...f,
      line_items: f.line_items.map(li => {
        if (li._key !== key) return li;
        const next: LineItemDraft = { ...li, [field]: val };
        if (field === 'quantity' || field === 'unit_price') {
          next.amount = (parseNum(field === 'quantity' ? val : next.quantity) || 0)
                      * (parseNum(field === 'unit_price' ? val : next.unit_price) || 0);
        }
        return next;
      }),
    }));
  };

  const addLine = (preset: Preset | null = null) => {
    const idx = form.line_items.length;
    if (preset) {
      setForm(f => ({
        ...f,
        line_items: [...f.line_items, {
          _key:        Math.random().toString(36).slice(2),
          sort_order:  idx,
          description: preset.description,
          quantity:    1,
          unit_price:  preset.unit_price,
          amount:      preset.unit_price,
        }],
      }));
    } else {
      setForm(f => ({ ...f, line_items: [...f.line_items, blankLine(idx)] }));
    }
    setShowPresets(false);
  };

  const removeLine = (key: string) => {
    setForm(f => ({ ...f, line_items: f.line_items.filter(li => li._key !== key) }));
  };

  // ── Save ──────────────────────────────────────────────────────────────────────
  // Saves the form. A new invoice is created and the page moves to it, unless
  // `stay` is set: then the caller finishes its own step (PDF, email) first and
  // calls `openSaved`. Returns the saved invoice, or null when saving failed.
  // Marking it paid sends `payment` (when and how); a refused payment field
  // is thrown to the payment dialog, which shows it at that field.
  const handleSave = async (nextStatus?: string, stay = false, payment?: PaymentBody): Promise<SavedRef | null> => {
    if (isBadAmount(form.materials_cost)) {
      show('Fix the materials cost first: a dollar amount, 0 or more', 'error');
      return null;
    }
    const materialsCost = String(form.materials_cost).trim() === '' ? null : readNumber(form.materials_cost);
    setSaving(true);
    // A paid or void invoice only takes the private fields. Sending just those means
    // the server never compares totals, so a record whose stored total doesn't
    // match its lines (e.g. migrated data) can still get notes.
    const payload = locked
      ? { internal_notes: form.internal_notes, materials_cost: materialsCost }
      : {
          ...form,
          materials_cost: materialsCost,
          status: nextStatus || form.status,
          line_items: form.line_items.map((li, i) => ({ ...li, sort_order: i })),
          ...payment,
        };

    try {
      const url    = isNew ? '/api/invoices' : `/api/invoices/${id}`;
      const method = isNew ? 'POST' : 'PUT';
      const r      = await fetch(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const inv: ApiResult<Invoice> & { code?: string } = await r.json();
      if (inv.error) {
        if (payment && paymentErrorField(inv.code)) throw Object.assign(new Error(inv.error), { code: inv.code });
        show(inv.error, 'error');
        return null;
      }

      if (isNew) {
        if (!stay) openSaved(inv.id);
      } else {
        const saved = invToForm(inv);
        setForm(saved);
        setSavedKey(formKey(saved));
        setSavedStatus(saved.status);
        setSavedDue(saved.due_date);
        setSavedPayment(paymentOf(inv));
        show('Invoice saved', 'success');
      }
      return { id: inv.id, invoice_number: inv.invoice_number || '' };
    } catch (err) {
      if (payment && paymentErrorField((err as { code?: unknown }).code)) throw err;
      show('Save failed', 'error');
      return null;
    } finally {
      setSaving(false);
    }
  };

  const openSaved = (savedId: number) => navigate(`/invoices/${savedId}`, { replace: true });

  // A paid invoice's date, method or note, corrected (not one paid online).
  const savePayment = async (body: PaymentBody) => {
    const inv = await apiCall<Invoice>(`/api/invoices/${id}/payment`, 'PUT', body);
    setSavedPayment(paymentOf(inv));
    setEditingPayment(false);
    show('Payment saved', 'success');
  };

  // Paid and void are final, so a save that reaches either asks first.
  const requestSave = (nextStatus?: string) => {
    const target = nextStatus || form.status;
    if (needsFinalConfirm(target, savedStatus, locked)) {
      setConfirmFinal(target);
      return;
    }
    void handleSave(nextStatus);
  };

  // The server renders the saved invoice, so save first: a new invoice is
  // created (as a draft or sent; a final status still goes through Save and its
  // question), an edited draft or sent one is updated. Null means stop.
  const saveForAction = async (): Promise<SavedRef | null> => {
    if (isNew) {
      if (FINAL_STATUSES.includes(form.status)) { setConfirmFinal(form.status); return null; }
      return handleSave(undefined, true);
    }
    const editable = form.status === 'draft' || form.status === 'sent';
    if (editable && formKey(form) !== savedKey) return handleSave();
    return { id: Number(id), invoice_number: form.invoice_number };
  };

  const handlePrint = async () => {
    const saved = await saveForAction();
    if (!saved) return;
    try {
      const number = saved.invoice_number || `INV-${saved.id}`;
      await downloadServerPdf(`/api/invoices/${saved.id}/pdf`, pdfFilename.invoice(number));
    } catch {
      // fallback to browser print if PDF gen fails
      window.print();
    } finally {
      if (isNew) openSaved(saved.id);
    }
  };

  const copyClientLink = async () => {
    try {
      const r = await fetch(`/api/invoices/${id}/client-link`);
      const data: ApiResult<ClientLink> = await r.json();
      if (!r.ok || !data.url) throw new Error(data.error || 'Could not get the link');
      await navigator.clipboard.writeText(data.url);
      show('Invoice link copied', 'success');
    } catch (err) {
      show(err instanceof Error ? err.message : 'Could not copy the link', 'error');
    }
  };

  const sendOnce = useSingleFlight();
  const handleEmail = () => sendOnce(emailInvoice);
  const emailInvoice = async () => {
    if (!form.client_email) {
      show('Add a client email address before sending', 'error');
      return;
    }
    setEmailing(true);
    let saved: SavedRef | null = null;
    try {
      saved = await saveForAction();
      if (!saved) return;
      // The server renders and attaches the saved invoice itself.
      const r = await fetch(`/api/invoices/${saved.id}/email`, { method: 'POST' });
      const data: ApiResult<EmailSentResponse> = await r.json();
      if (!r.ok) {
        if (isRecordedEmailFailure(data.code)) setEmailFailedAt(new Date().toISOString());
        show(data.error || 'The invoice was not sent', 'error', 8000);
        return;
      }
      setEmailFailedAt(null);
      show(emailSentMessage('Invoice', data), 'success', 5000);
      // Reflect status change (draft → sent) in form
      if (form.status === 'draft') setForm(f => ({ ...f, status: 'sent' }));
    } catch {
      show('The invoice was not sent: could not reach the server', 'error', 8000);
    } finally {
      setEmailing(false);
      if (isNew && saved) openSaved(saved.id);
    }
  };

  // ── Loading ────────────────────────────────────────────────────────────────
  if (loading) return (
    <div className="page">
      <PageHeader title="Invoice" back="/invoices" />
      <div className="px-4 pt-4 space-y-3">
        {[1,2,3].map(i => <div key={i} className="skeleton h-20 rounded-2xl" />)}
      </div>
    </div>
  );

  const statusCfg = STATUS_CONFIG[form.status] || STATUS_CONFIG.draft;

  return (
    <div className="page pb-0">
      <div className="invoice-no-print">
      <PageHeader
        title={form.invoice_number ? `Invoice ${form.invoice_number}` : 'New Invoice'}
        back="/invoices"
        action={
          <span className={`text-xs font-semibold px-2.5 py-1 rounded-full ${statusCfg.bg} ${statusCfg.text}`}>
            {statusCfg.label}
          </span>
        }
      />
      <EmailFailedBanner what="invoice" failedAt={form.status === 'draft' || form.status === 'sent' ? emailFailedAt : null} onRetry={handleEmail} retrying={emailing} onDownload={handlePrint} />

      </div>{/* end invoice-no-print (page header) */}

      {/* ── Split layout ──────────────────────────────────────────────────── */}
      <div className="invoice-builder-shell px-4 pt-4 pb-28 md:pb-6">

        {/* ══ LEFT: BUILDER ══════════════════════════════════════════════════ */}
        <div className="invoice-builder-panel space-y-4">

          {late !== null && (
            <div className="card flex items-center gap-3 border border-red-200 bg-red-50">
              <div className="flex-1 min-w-0 text-sm">
                <div className="font-semibold text-danger">{overdueLabel(late)}</div>
                <div className="text-xs text-gray-600">
                  Copy a short reminder with the client&apos;s invoice link and paste it into your own email or text.
                  Nothing is sent.
                </div>
              </div>
              <button
                onClick={() => { if (reminderBusyId === null) void copyReminder(Number(id)); }}
                disabled={saving || emailing}
                aria-busy={reminderBusyId !== null}
                aria-disabled={reminderBusyId !== null || undefined}
                className="shrink-0 text-xs font-semibold text-navy px-3 py-2 rounded-xl border border-gray-200 bg-white hover:bg-blue-light transition-colors disabled:opacity-60 aria-disabled:opacity-60 aria-disabled:cursor-wait"
              >
                {reminderBusyId !== null ? '📋 Copying…' : '📋 Copy reminder'}
              </button>
            </div>
          )}

          {locked && savedStatus === 'paid' && savedPayment.paid_at && (
            <div className="card flex items-center gap-3 border border-green-200 bg-green-50">
              <div className="flex-1 min-w-0 text-sm">
                <div className="font-semibold text-green-dark">
                  ✓ {paidSummary(savedPayment.paid_at, savedPayment.payment_method, timezone, true)}
                </div>
                {savedPayment.payment_note && (
                  <div className="text-xs text-gray-600 break-words">{savedPayment.payment_note}</div>
                )}
                {savedPayment.paid_online && (
                  <div className="text-xs text-gray-600">Paid online: the date comes from Stripe.</div>
                )}
              </div>
              {!savedPayment.paid_online && (
                <button type="button" onClick={() => setEditingPayment(true)}
                  className="shrink-0 text-xs font-semibold text-navy px-3 py-2 rounded-xl border border-gray-200 bg-white hover:bg-blue-light transition-colors">
                  Edit payment
                </button>
              )}
            </div>
          )}

          {locked && (
            <div className="card text-sm text-gray-600" role="status">
              This invoice is {savedStatus === 'paid' ? 'paid' : 'void'}, so its details are locked
              for your records. You can still edit the internal notes{hasSession ? '' : ' and materials cost'}.
            </div>
          )}

          {/* Paid and void invoices are records: only the private fields below stay editable. */}
          <fieldset disabled={locked} className={`space-y-4 min-w-0 ${locked ? 'opacity-60' : ''}`}>

          {/* Status selector */}
          <div className="card">
            <div className="section-header mb-3">Invoice Status</div>
            <div className="flex gap-2 flex-wrap">
              {Object.entries(STATUS_CONFIG).map(([s, cfg]) => (
                <button
                  key={s}
                  aria-pressed={form.status === s}
                  onClick={() => setField('status', s)}
                  className={`px-3 py-1.5 rounded-full text-xs font-semibold border transition-all ${
                    form.status === s
                      ? `${cfg.bg} ${cfg.text} border-transparent ring-2 ring-offset-1 ${s === 'paid' ? 'ring-green-500' : s === 'sent' ? 'ring-blue-400' : s === 'void' ? 'ring-red-400' : 'ring-gray-400'}`
                      : 'bg-white text-gray-500 border-gray-200 hover:border-gray-400'
                  }`}
                >
                  {cfg.label}
                </button>
              ))}
            </div>
          </div>

          {/* Dates */}
          <div className="card">
            <div className="section-header mb-3">Dates</div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label htmlFor="invoicebuilder-issue-date" className="text-xs text-gray-500 mb-1 block">Issue Date</label>
                <input id="invoicebuilder-issue-date"
                  type="date"
                  value={form.issue_date}
                  onChange={e => setField('issue_date', e.target.value)}
                  className="input-field w-full text-sm"
                />
              </div>
              <div>
                <label htmlFor="invoicebuilder-due-date" className="text-xs text-gray-500 mb-1 block">Due Date</label>
                <input id="invoicebuilder-due-date"
                  type="date"
                  value={form.due_date}
                  onChange={e => setField('due_date', e.target.value)}
                  className="input-field w-full text-sm"
                />
              </div>
            </div>
          </div>

          {/* Bill To */}
          <div className="card">
            <div className="section-header mb-3">Bill To (Client)</div>
            <div className="space-y-2.5">
              <div>
                <label htmlFor="invoicebuilder-client-name" className="text-xs text-gray-500 mb-1 block">Client Name</label>
                <input id="invoicebuilder-client-name"
                  type="text"
                  value={form.client_name}
                  onChange={e => setField('client_name', e.target.value)}
                  placeholder="Client name"
                  className="input-field w-full text-sm"
                />
              </div>
              <div>
                <label htmlFor="invoicebuilder-email" className="text-xs text-gray-500 mb-1 block">Email</label>
                <input id="invoicebuilder-email"
                  type="email"
                  value={form.client_email}
                  onChange={e => setField('client_email', e.target.value)}
                  placeholder="client@email.com"
                  className="input-field w-full text-sm"
                />
              </div>
              <div>
                <label htmlFor="invoicebuilder-phone" className="text-xs text-gray-500 mb-1 block">Phone</label>
                <input id="invoicebuilder-phone"
                  type="tel"
                  value={form.client_phone}
                  onChange={e => setField('client_phone', e.target.value)}
                  placeholder="(555) 000-0000"
                  className="input-field w-full text-sm"
                />
              </div>
              <div>
                <label htmlFor="invoicebuilder-address" className="text-xs text-gray-500 mb-1 block">Address</label>
                <textarea id="invoicebuilder-address"
                  value={form.client_address}
                  onChange={e => setField('client_address', e.target.value)}
                  placeholder="Client address"
                  rows={2}
                  className="input-field w-full text-sm resize-none"
                />
              </div>
            </div>
          </div>

          {/* From (Chef/Business) */}
          <div className="card">
            <div className="section-header mb-3">From (Your Business)</div>
            <div className="space-y-2.5">
              <div>
                <label htmlFor="invoicebuilder-business-name" className="text-xs text-gray-500 mb-1 block">Business Name</label>
                <input id="invoicebuilder-business-name"
                  type="text"
                  value={form.business_name}
                  onChange={e => setField('business_name', e.target.value)}
                  className="input-field w-full text-sm"
                />
              </div>
              <div>
                <label htmlFor="invoicebuilder-chef-contact-name" className="text-xs text-gray-500 mb-1 block">Chef / Contact Name</label>
                <input id="invoicebuilder-chef-contact-name"
                  type="text"
                  value={form.chef_name}
                  onChange={e => setField('chef_name', e.target.value)}
                  placeholder="Your name"
                  className="input-field w-full text-sm"
                />
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label htmlFor="invoicebuilder-email-2" className="text-xs text-gray-500 mb-1 block">Email</label>
                  <input id="invoicebuilder-email-2"
                    type="email"
                    value={form.chef_email}
                    onChange={e => setField('chef_email', e.target.value)}
                    placeholder="you@email.com"
                    className="input-field w-full text-sm"
                  />
                </div>
                <div>
                  <label htmlFor="invoicebuilder-phone-2" className="text-xs text-gray-500 mb-1 block">Phone</label>
                  <input id="invoicebuilder-phone-2"
                    type="tel"
                    value={form.chef_phone}
                    onChange={e => setField('chef_phone', e.target.value)}
                    placeholder="(555) 000-0000"
                    className="input-field w-full text-sm"
                  />
                </div>
              </div>
            </div>
          </div>

          {/* Line Items */}
          {/* A container query, not the viewport: the builder is a narrow panel on
              desktop too. Narrow: the description gets its own row above qty /
              price / amount; wide: one row per item. */}
          <div className="card @container">
            <div className="section-header mb-3">Line Items</div>

            {/* Column headers */}
            <div className="grid gap-x-2 text-xs text-gray-400 font-medium pb-1 border-b border-gray-100 mb-2 grid-cols-[52px_minmax(0,1fr)_minmax(0,1fr)_32px] @md:grid-cols-[minmax(0,1fr)_52px_80px_80px_32px]">
              <span className="hidden @md:block">Description</span>
              <span className="text-center">Qty</span>
              <span className="text-right">Price</span>
              <span className="text-right">Amount</span>
              <span />
            </div>

            {form.line_items.map((li, idx) => (
              <div key={li._key} className="grid gap-x-2 gap-y-1 mb-3 items-start grid-cols-[52px_minmax(0,1fr)_minmax(0,1fr)_32px] @md:grid-cols-[minmax(0,1fr)_52px_80px_80px_32px]">
                <textarea
                  aria-label={`Line ${idx + 1} description`}
                  value={li.description}
                  onChange={e => updateLine(li._key, 'description', e.target.value)}
                  rows={2}
                  placeholder="Service description…"
                  className="input-field text-sm resize-none py-2 leading-snug col-span-4 @md:col-span-1"
                />
                <input
                  type="number"
                  aria-label={`Line ${idx + 1} quantity`}
                  value={li.quantity}
                  min="0"
                  step="0.5"
                  onChange={e => updateLine(li._key, 'quantity', e.target.value)}
                  className="input-field text-sm text-center px-1"
                />
                <input
                  type="number"
                  aria-label={`Line ${idx + 1} price`}
                  value={li.unit_price}
                  min="0"
                  step="0.01"
                  onChange={e => updateLine(li._key, 'unit_price', e.target.value)}
                  className="input-field text-sm text-right px-2"
                />
                <div className="input-field text-sm text-right px-2 flex items-center justify-end text-navy font-medium bg-warm-white">
                  {fmt$(li.amount)}
                </div>
                <button aria-label={`Remove line ${idx + 1}`}
                  onClick={() => removeLine(li._key)}
                  className="text-gray-400 hover:text-red-400 transition-colors text-lg leading-none mt-2"
                  title="Remove line"
                >
                  ×
                </button>
              </div>
            ))}

            {/* Add line */}
            <div className="relative mt-2" ref={presetsRef}>
              <button
                onClick={() => setShowPresets(v => !v)}
                className="w-full py-2.5 border-2 border-dashed border-gray-200 rounded-xl text-sm text-gray-400 hover:border-green-mid hover:text-green-dark transition-colors flex items-center justify-center gap-2"
              >
                <span className="text-lg leading-none">+</span> Add Line Item
              </button>

              {showPresets && (
                <div className="absolute left-0 right-0 top-full mt-1 bg-white border border-gray-200 rounded-xl shadow-lg z-30 overflow-hidden">
                  <div className="p-2 border-b border-gray-100">
                    <button
                      onClick={() => addLine()}
                      className="w-full text-left px-3 py-2 text-sm text-navy font-medium hover:bg-blue-light rounded-lg transition-colors"
                    >
                      ✏️ Blank line item
                    </button>
                  </div>
                  <div className="p-2 max-h-60 overflow-y-auto">
                    <div className="text-xs text-gray-400 px-3 pb-1">Quick presets</div>
                    {LINE_ITEM_PRESETS.map(preset => (
                      <button
                        key={preset.description}
                        onClick={() => addLine(preset)}
                        className="w-full text-left px-3 py-2 text-sm text-gray-700 hover:bg-blue-light rounded-lg transition-colors"
                      >
                        {preset.description}
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>

            {/* Totals */}
            <div className="mt-4 pt-3 border-t border-gray-100 space-y-2">
              <div className="flex justify-between text-sm text-gray-600">
                <span>Subtotal</span>
                <span className="font-medium">{fmt$(subtotal)}</span>
              </div>
              <div className="flex items-center justify-between text-sm text-gray-600">
                <div className="flex items-center gap-2">
                  <span>Tax</span>
                  <input
                    type="number"
                    aria-label="Tax rate (%)"
                    value={form.tax_rate}
                    min="0"
                    max="100"
                    step="0.5"
                    onChange={e => setField('tax_rate', e.target.value)}
                    className="w-14 text-center text-xs border border-gray-200 rounded-lg py-1 px-1 focus:outline-hidden focus:ring-1 focus:ring-green-mid"
                  />
                  <span>%</span>
                </div>
                <span className="font-medium">{fmt$(taxAmount)}</span>
              </div>
              <div className="flex justify-between text-base font-bold text-navy pt-1 border-t border-gray-200">
                <span>Total</span>
                <span>{fmt$(total)}</span>
              </div>
            </div>
          </div>

          {/* Message to client */}
          <div className="card">
            <div className="section-header mb-3">Message to Client</div>
            <textarea
              value={form.message}
              onChange={e => setField('message', e.target.value)}
              placeholder="Thank you! Payment is due within 14 days."
              rows={3}
              className="input-field w-full text-sm resize-none"
            />
          </div>

          </fieldset>

          {/* Internal notes */}
          <div className="card">
            <div className="section-header mb-3">Internal Notes <span className="text-gray-400 font-normal">(chef only, not shown to client)</span></div>
            <textarea
              value={form.internal_notes}
              onChange={e => setField('internal_notes', e.target.value)}
              placeholder="Notes for your records…"
              rows={2}
              className="input-field w-full text-sm resize-none"
            />
          </div>

          {/* Materials cost: a session's invoice uses the session's ingredient cost instead */}
          {!hasSession && (
            <div className="card">
              <label htmlFor="materials-cost" className="section-header mb-3 block">Materials Cost <span className="text-gray-400 font-normal">(chef only, not shown to client)</span></label>
              <input
                id="materials-cost"
                type="text"
                inputMode="decimal"
                value={form.materials_cost}
                onChange={e => setField('materials_cost', e.target.value)}
                placeholder="0.00"
                aria-invalid={isBadAmount(form.materials_cost) || undefined}
                aria-describedby="materials-cost-help"
                className={`input-field w-full text-sm${isBadAmount(form.materials_cost) ? ' border-danger' : ''}`}
              />
              <p id="materials-cost-help" className="text-xs text-gray-500 mt-2">
                What you spent on ingredients, supplies and decorations. Profit &amp; Loss subtracts it
                in the month this invoice is paid.
              </p>
            </div>
          )}
        </div>

        {/* ══ RIGHT: CLIENT-FACING PREVIEW ═══════════════════════════════════ */}
        <div className="invoice-preview-panel">
          <div className="sticky top-4">
            <div className="text-xs font-semibold text-gray-400 uppercase tracking-wide mb-3">
              Client Preview
            </div>
            <InvoicePreview form={form} subtotal={subtotal} taxAmount={taxAmount} total={total} logoBase64={logoBase64} />
          </div>
        </div>

      </div>

      {confirmFinal === 'paid' && (
        <PaymentModal
          title="Mark as paid?"
          message={`A paid invoice is a record: its lines, amounts and status can no longer be changed (internal notes${hasSession ? '' : ' and materials cost'} stay editable).`}
          initial={{ paid_on: accountToday, payment_method: '', payment_note: '' }}
          today={accountToday}
          issueDate={form.issue_date}
          confirmLabel="Mark as Paid"
          onConfirm={async body => { await handleSave('paid', false, body); setConfirmFinal(null); }}
          onCancel={() => setConfirmFinal(null)}
        />
      )}
      <ConfirmModal
        open={confirmFinal === 'void'}
        title="Void this invoice?"
        message="A void invoice is cancelled for good: it can no longer be changed, sent or paid (internal notes stay editable)."
        confirmLabel="Void Invoice"
        confirmClass="bg-danger"
        onConfirm={async () => { await handleSave('void'); setConfirmFinal(null); }}
        onCancel={() => setConfirmFinal(null)}
      />
      {editingPayment && (
        <PaymentModal
          title="Edit payment"
          message="Correct the day the money came in, or how it was paid. Profit & Loss and the accountant export follow it."
          initial={savedPaymentForm(savedPayment.paid_at, savedPayment.payment_method, savedPayment.payment_note, timezone, accountToday)}
          today={accountToday}
          issueDate={form.issue_date}
          confirmLabel="Save payment"
          confirmClass="bg-navy"
          onConfirm={savePayment}
          onCancel={() => setEditingPayment(false)}
        />
      )}
      {reminderDialog}

      {/* ── Fixed action bar ──────────────────────────────────────────────── */}
      <div className="fixed fixed-action-bar left-0 right-0 bg-white border-t border-gray-100 px-4 py-3 z-20 md:left-[220px] invoice-no-print">
        <div className="max-w-5xl mx-auto flex gap-2">
          <button
            onClick={() => requestSave()}
            disabled={saving || emailing}
            className="flex-1 py-3.5 bg-navy text-white rounded-xl font-semibold text-sm disabled:opacity-60"
          >
            {saving ? 'Saving…' : '💾 Save'}
          </button>
          {(form.status === 'draft' || form.status === 'sent') && (
            <button
              onClick={handleEmail}
              disabled={saving || emailing}
              title={form.client_email ? `Email to ${form.client_email}` : 'Add a client email first'}
              className="flex-1 py-3.5 bg-blue-600 text-white rounded-xl font-semibold text-sm disabled:opacity-60"
            >
              {emailing ? 'Sending…' : '📧 Email'}
            </button>
          )}
          {(form.status === 'sent' || form.status === 'draft') && (
            <button
              onClick={() => requestSave('paid')}
              disabled={saving || emailing}
              className="flex-1 py-3.5 bg-green-dark text-white rounded-xl font-semibold text-sm disabled:opacity-60"
            >
              ✅ Paid
            </button>
          )}
          {!isNew && (
            <button
              onClick={copyClientLink}
              disabled={saving || emailing}
              title="Copy the client's invoice link: they can view it there and, when online payments are on, pay it"
              aria-label="Copy the client's invoice link"
              className="px-4 py-3.5 bg-warm-white border border-gray-200 text-navy rounded-xl font-semibold text-sm hover:bg-blue-light transition-colors disabled:opacity-60"
            >
              🔗
            </button>
          )}
          <button aria-label="Download as PDF"
            onClick={handlePrint}
            disabled={saving || emailing}
            title="Download as PDF"
            className="px-4 py-3.5 bg-warm-white border border-gray-200 text-navy rounded-xl font-semibold text-sm hover:bg-blue-light transition-colors disabled:opacity-60"
          >
            ⬇️
          </button>
        </div>
      </div>
    </div>
  );
}

// ── Invoice Preview ────────────────────────────────────────────────────────────
interface InvoicePreviewProps {
  form: InvoiceForm;
  subtotal: number;
  taxAmount: number;
  total: number;
  logoBase64: string | null;
}

function InvoicePreview({ form, subtotal, taxAmount, total, logoBase64 }: InvoicePreviewProps) {
  return (
    <div className="invoice-preview-card bg-white rounded-2xl shadow-lg overflow-hidden border border-gray-100">
      {/* Header band */}
      <div className="invoice-preview-header px-6 pt-6 pb-5" style={{ background: 'linear-gradient(135deg, #1B2B4B 0%, #2D6A4F 100%)' }}>
        {/* Logo */}
        <div className="flex items-start justify-between mb-5">
          <div className="w-20 h-20 rounded-xl border-2 border-white/20 flex items-center justify-center overflow-hidden bg-white/10 shrink-0">
            {logoBase64 ? (
              <img
                src={logoBase64}
                alt="Business logo"
                className="w-full h-full object-contain"
              />
            ) : (
              <div className="flex flex-col items-center text-white/50">
                <span className="text-2xl">🍽️</span>
                <span className="text-[10px] mt-0.5 font-medium">Add logo</span>
              </div>
            )}
          </div>
          <div className="text-right">
            <div className="text-white text-xl font-bold">{form.business_name || 'Your Business'}</div>
            {form.chef_name    && <div className="text-white/80 text-xs mt-0.5">{form.chef_name}</div>}
            {form.chef_email   && <div className="text-white/70 text-xs">{form.chef_email}</div>}
            {form.chef_phone   && <div className="text-white/70 text-xs">{form.chef_phone}</div>}
          </div>
        </div>

        {/* Invoice meta */}
        <div className="flex items-end justify-between">
          <div>
            <div className="text-white/60 text-xs uppercase tracking-widest font-semibold">Invoice</div>
            <div className="text-white text-2xl font-bold mt-0.5">
              {form.invoice_number || 'DRAFT'}
            </div>
          </div>
          <div className="text-right text-xs text-white/70 space-y-0.5">
            {form.issue_date && <div>Issued: <span className="text-white font-medium">{fmtDate(form.issue_date)}</span></div>}
            {form.due_date   && <div>Due: <span className="text-white font-medium">{fmtDate(form.due_date)}</span></div>}
          </div>
        </div>
      </div>

      <div className="px-6 py-5 space-y-5">
        {/* Bill to */}
        {(form.client_name || form.client_email || form.client_phone || form.client_address) && (
          <div>
            <div className="text-xs text-gray-400 uppercase tracking-wide font-semibold mb-1">Bill To</div>
            {form.client_name    && <div className="text-sm font-semibold text-navy">{form.client_name}</div>}
            {form.client_email   && <div className="text-xs text-gray-500">{form.client_email}</div>}
            {form.client_phone   && <div className="text-xs text-gray-500">{form.client_phone}</div>}
            {form.client_address && (
              <div className="text-xs text-gray-500 whitespace-pre-line">{form.client_address}</div>
            )}
          </div>
        )}

        {/* Line items */}
        <div>
          <div className="grid text-xs text-gray-400 font-semibold uppercase tracking-wide pb-1.5 border-b border-gray-100"
               style={{ gridTemplateColumns: '1fr 40px 70px 70px' }}>
            <span>Description</span>
            <span className="text-center">Qty</span>
            <span className="text-right">Price</span>
            <span className="text-right">Amount</span>
          </div>

          {form.line_items.filter(li => li.description || li.amount).map((li, i) => (
            <div key={li._key || i}
                 className="grid py-2.5 border-b border-gray-50 text-sm gap-x-2"
                 style={{ gridTemplateColumns: '1fr 40px 70px 70px' }}>
              <span className="text-navy whitespace-pre-line leading-snug">{li.description || '—'}</span>
              <span className="text-center text-gray-500">{li.quantity}</span>
              <span className="text-right text-gray-500">{fmt$(li.unit_price)}</span>
              <span className="text-right font-medium text-navy">{fmt$(li.amount)}</span>
            </div>
          ))}
        </div>

        {/* Totals */}
        <div className="space-y-1.5">
          <div className="flex justify-between text-sm text-gray-500">
            <span>Subtotal</span>
            <span>{fmt$(subtotal)}</span>
          </div>
          {parseNum(form.tax_rate) > 0 && (
            <div className="flex justify-between text-sm text-gray-500">
              <span>Tax ({form.tax_rate}%)</span>
              <span>{fmt$(taxAmount)}</span>
            </div>
          )}
          <div className="flex justify-between text-base font-bold text-navy pt-2 border-t border-gray-200">
            <span>Total Due</span>
            <span className="text-green-dark">{fmt$(total)}</span>
          </div>
        </div>

        {/* Message */}
        {form.message && (
          <div className="bg-warm-white rounded-xl px-4 py-3">
            <div className="text-xs text-gray-400 font-semibold mb-1">Note</div>
            <p className="text-xs text-gray-600 leading-relaxed">{form.message}</p>
          </div>
        )}

        {/* Footer */}
        <div className="text-center pt-2 pb-1 border-t border-gray-100">
          <p className="text-xs text-gray-400">
            {form.business_name || 'Your Business'}
          </p>
        </div>
      </div>
    </div>
  );
}
