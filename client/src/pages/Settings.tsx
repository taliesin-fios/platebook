// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { useRef, useState, useEffect, useContext, type ChangeEvent, type ReactNode } from 'react';
import { useNavigate } from 'react-router';
import PageHeader from '../components/PageHeader';
import ConfirmModal from '../components/ConfirmModal';
import AiSettings from '../components/AiSettings';
import DeleteAccount from '../components/DeleteAccount';
import { useToast } from '../components/Toast';
import { apiCall, errorMessage } from '../hooks/useApi';
import { SettingsContext, useAuth } from '../App';
import { SERVICE_TYPES, APP_AUTHOR, APP_NAME, APP_REPO_URL, APP_TAGLINE, APP_VERSION, bookingUrl, dollarsToCents, centsToDollars, TIMEZONE_OPTIONS, browserTimeZone } from '../constants';
import type { Settings as SettingsData } from '../types';
import { localTodayStr } from '../utils/dateUtils';
import { changedMileageRates, mileageRateError, mileageYearError, mileageYears } from '../utils/mileage';
import { limitsDraftError, limitsDraftFrom, limitsPayload, turnOn, type LimitsDraft } from '../utils/homeKitchen';

const Label = ({ children, htmlFor }: { children: ReactNode; htmlFor?: string }) => (
  <label htmlFor={htmlFor} className="block text-sm font-medium text-gray-700 mb-1.5">{children}</label>
);

const SectionHeader = ({ children }: { children: ReactNode }) => (
  <h2 className="font-display text-base font-semibold text-green-dark mb-3 mt-1">{children}</h2>
);

/** One rate input per year the card lists, filled with the saved rates. */
function rateDraftsFrom(d: SettingsData): Record<string, string> {
  const thisYear = Number(localTodayStr().slice(0, 4));
  const rates = d.mileage_rates;
  return Object.fromEntries(
    mileageYears(thisYear, rates, d.mileage_years).map(y => [String(y), y in rates ? String(rates[y]) : '']),
  );
}

export default function Settings() {
  const { show } = useToast();
  const navigate = useNavigate();
  const { refreshSettings } = useContext(SettingsContext);
  const { chef, logout } = useAuth();
  const [settings,     setSettings]     = useState<SettingsData | null>(null);
  const [deposit,      setDeposit]      = useState('0');
  const [clearConfirm, setClearConfirm] = useState(false);
  const [saving,       setSaving]       = useState(false);
  const [logoPreview,  setLogoPreview]  = useState<string | null>(null);
  // Mileage rates as typed, by year ('' = no rate for that year).
  const [rateDrafts,   setRateDrafts]   = useState<Record<string, string>>({});
  const [addYear,      setAddYear]      = useState('');
  // Home kitchen limits as typed.
  const [limitsDraft,  setLimitsDraft]  = useState<LimitsDraft>(limitsDraftFrom(null));
  const logoInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    fetch('/api/settings')
      .then(r => r.ok ? r.json() : Promise.reject(new Error(String(r.status))))
      .then((d: SettingsData) => {
        setSettings(d);
        setDeposit(centsToDollars(d.deposit_cents));
        setRateDrafts(rateDraftsFrom(d));
        setLimitsDraft(limitsDraftFrom(d.home_kitchen));
        if (d.logo_base64) setLogoPreview(d.logo_base64);
        // A link to one card (/settings#mileage, #home-kitchen) lands on it once the page has rendered.
        const target = window.location.hash.slice(1);
        if (target) setTimeout(() => document.getElementById(target)?.scrollIntoView({ block: 'start' }), 0);
      })
      .catch(() => {});
  }, []);

  // Inputs store what was typed (numbers can be strings mid-edit); the server validates on save
  const set = (field: keyof SettingsData, val: unknown) => setSettings(prev => ({ ...prev, [field]: val }) as SettingsData);

  const handleSave = async () => {
    if (!settings) return;
    for (const [year, text] of Object.entries(rateDrafts)) {
      const rateProblem = mileageRateError(year, text);
      if (rateProblem) { show(rateProblem, 'error'); return; }
    }
    const limitsProblem = limitsDraftError(limitsDraft);
    if (limitsProblem) { show(limitsProblem, 'error'); return; }
    setSaving(true);
    try {
      // cake_pricing is saved by the cake calculator; sending a stale copy back would undo it.
      const {
        slug: _slug, account_email: _email, ai_configured: _ai, cake_pricing: _cake,
        mileage_rates: loadedRates, mileage_years: _years, home_kitchen: savedLimits, ...fields
      } = settings;
      const home_kitchen = limitsPayload(limitsDraft, savedLimits);
      // Only the years changed here (blank clears that year's rate): a year left as
      // loaded may have been set meanwhile on the P&L card or in another tab.
      const mileage_rates = changedMileageRates(loadedRates, rateDrafts);
      const saved = await apiCall<SettingsData>('/api/settings', 'PUT', {
        ...fields,
        deposit_cents: dollarsToCents(deposit),
        ...(mileage_rates ? { mileage_rates } : {}),
        ...(home_kitchen ? { home_kitchen } : {}),
      });
      setSettings(saved);
      setRateDrafts(rateDraftsFrom(saved));
      setLimitsDraft(limitsDraftFrom(saved.home_kitchen));
      show('Settings saved', 'success');
      refreshSettings?.(); // Refresh global context so Dashboard header updates immediately
    } catch (err) {
      show(errorMessage(err) || 'Could not save settings', 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleAddYear = () => {
    const problem = mileageYearError(addYear);
    if (problem) { show(problem, 'error'); return; }
    const year = addYear.trim();
    setRateDrafts(prev => (year in prev ? prev : { ...prev, [year]: '' }));
    setAddYear('');
  };

  // Turning a reminder on also fills in this device's time zone if none is set,
  // so "24 hours before" lines up with the chef's own clock.
  const setReminder = (field: 'remind_client' | 'remind_chef', on: boolean) => setSettings(prev => prev && ({
    ...prev,
    [field]: on ? 1 : 0,
    timezone: on && !prev.timezone ? (browserTimeZone() || prev.timezone) : prev.timezone,
  }));

  const toggleService = (label: string) => {
    if (!settings) return;
    const current = Array.isArray(settings.service_types) ? settings.service_types : [];
    set('service_types', current.includes(label) ? current.filter(t => t !== label) : [...current, label]);
  };

  const copyBookingLink = () => {
    navigator.clipboard?.writeText(bookingUrl(settings?.slug))
      .then(() => show('Booking link copied', 'success'))
      .catch(() => {});
  };

  const handleLogoUpload = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.size > 2 * 1024 * 1024) {
      show('Logo file must be under 2 MB', 'error');
      return;
    }
    const reader = new FileReader();
    reader.onload = (ev) => {
      // readAsDataURL always yields a string
      const dataUrl = ev.target?.result as string;
      setLogoPreview(dataUrl);
      setSettings(prev => ({ ...prev, logo_base64: dataUrl }) as SettingsData);
    };
    reader.readAsDataURL(file);
  };

  const handleRemoveLogo = () => {
    setLogoPreview(null);
    setSettings(prev => ({ ...prev, logo_base64: null }) as SettingsData);
    if (logoInputRef.current) logoInputRef.current.value = '';
  };

  const handleClearSample = async () => {
    try {
      await apiCall('/api/settings/clear-sample', 'DELETE');
      show('Sample data cleared', 'success');
    } catch {
      show('Could not clear sample data', 'error');
    }
    setClearConfirm(false);
  };

  if (!settings) return (
    <div className="page">
      <PageHeader title="Settings" back="/" />
      <div className="px-4 pt-4 space-y-3">
        <div className="skeleton h-6 w-1/3" /><div className="skeleton h-12 w-full" /><div className="skeleton h-12 w-full" />
      </div>
    </div>
  );

  return (
    <div className="page">
      <PageHeader title="Settings" back="/" />

      <div className="px-4 pt-4 pb-28 space-y-4">
        {/* Business Info */}
        <div className="card">
          <SectionHeader>Business Info</SectionHeader>
          <div className="space-y-3">
            <div>
              <Label htmlFor="settings-business-name">Business Name</Label>
              <input id="settings-business-name" value={settings.business_name || ''} onChange={e => set('business_name', e.target.value)} />
            </div>
            <div>
              <Label htmlFor="settings-chef-name">Chef Name</Label>
              <input id="settings-chef-name" value={settings.chef_name || ''} onChange={e => set('chef_name', e.target.value)} placeholder="Your name" />
            </div>
            <div>
              <Label htmlFor="settings-phone">Phone</Label>
              <input id="settings-phone" type="tel" value={settings.phone || ''} onChange={e => set('phone', e.target.value)} />
            </div>
            <div>
              <Label htmlFor="settings-business-email">Business Email</Label>
              <input id="settings-business-email" type="email" value={settings.email || ''} onChange={e => set('email', e.target.value)} placeholder={settings.account_email} />
              <p className="text-xs text-gray-400 mt-1">Shown to clients and used for new-booking alerts. You sign in with {settings.account_email}.</p>
            </div>
            <div>
              <Label htmlFor="settings-website">Website</Label>
              <input id="settings-website" value={settings.website || ''} onChange={e => set('website', e.target.value)} placeholder="yourchefwebsite.com" />
            </div>
            <div>
              <Label htmlFor="settings-location-city">Location / City</Label>
              <input id="settings-location-city" value={settings.location || ''} onChange={e => set('location', e.target.value)} placeholder="e.g. Austin, TX" />
            </div>
          </div>
        </div>

        {/* Logo */}
        <div className="card">
          <SectionHeader>Business Logo</SectionHeader>
          <p className="text-xs text-gray-400 mb-3">
            Shown in the sidebar and on invoices. PNG or JPG, under 2 MB.
          </p>

          {logoPreview ? (
            <div className="flex items-center gap-4">
              <img
                src={logoPreview}
                alt="Business logo"
                className="w-20 h-20 object-contain rounded-xl border border-gray-200 bg-warm-white"
              />
              <div className="flex flex-col gap-2">
                <button
                  onClick={() => logoInputRef.current?.click()}
                  className="px-4 py-2 bg-navy text-white rounded-xl text-sm font-medium"
                  style={{ minHeight: '36px' }}
                >
                  Replace Logo
                </button>
                <button
                  onClick={handleRemoveLogo}
                  className="px-4 py-2 border border-gray-200 text-danger rounded-xl text-sm font-medium hover:bg-red-50 transition-colors"
                  style={{ minHeight: '36px' }}
                >
                  Remove Logo
                </button>
              </div>
            </div>
          ) : (
            <button
              onClick={() => logoInputRef.current?.click()}
              className="w-full py-8 border-2 border-dashed border-gray-200 rounded-xl text-center hover:border-green-mid hover:bg-green-light transition-colors"
              style={{ minHeight: 'auto' }}
            >
              <div className="text-3xl mb-2">🖼️</div>
              <div className="text-sm font-medium text-gray-600">Upload Logo</div>
              <div className="text-xs text-gray-400 mt-0.5">PNG or JPG · Max 2 MB</div>
            </button>
          )}

          <input
            ref={logoInputRef}
            type="file"
            accept="image/png,image/jpeg,image/jpg,image/webp"
            onChange={handleLogoUpload}
            className="hidden"
          />
        </div>

        {/* Booking & payments */}
        <div className="card">
          <SectionHeader>Booking &amp; Payments</SectionHeader>
          <div className="p-3 bg-green-light rounded-xl mb-4">
            <div className="text-xs font-semibold text-green-dark mb-1.5">Your booking link</div>
            <div className="flex items-center gap-2">
              <code className="text-xs bg-white px-2 py-1.5 rounded-lg border border-green-mid flex-1 overflow-hidden text-ellipsis whitespace-nowrap">
                {bookingUrl(settings.slug)}
              </code>
              <button onClick={copyBookingLink} className="px-3 py-1.5 bg-navy text-white text-xs rounded-lg font-medium" style={{ minHeight: 'auto' }}>
                Copy
              </button>
            </div>
          </div>
          <div className="space-y-3">
            <div className="grid grid-cols-2 gap-3">
              <div>
                <Label htmlFor="settings-booking-deposit">Booking Deposit ($)</Label>
                <input id="settings-booking-deposit" type="number" min="0" step="5" value={deposit} onChange={e => setDeposit(e.target.value)} />
              </div>
              <div>
                <Label htmlFor="settings-cancellation-notice">Cancellation Notice (hrs)</Label>
                <input id="settings-cancellation-notice" type="number" min="0" max="720" value={settings.cancellation_hours ?? 48}
                  onChange={e => set('cancellation_hours', e.target.value)} />
              </div>
            </div>
            <div>
              <Label htmlFor="settings-payment-methods-accepted">Payment Methods Accepted</Label>
              <input id="settings-payment-methods-accepted" value={settings.payment_methods || ''} onChange={e => set('payment_methods', e.target.value)} placeholder="e.g. Venmo, Zelle, card, or check" />
            </div>
            <div>
              <Label htmlFor="settings-response-time">Response Time (shown after a client books)</Label>
              <input id="settings-response-time" value={settings.response_time_text || ''} onChange={e => set('response_time_text', e.target.value)} placeholder="within 24 hours" />
            </div>
            <div>
              <Label htmlFor="settings-booking-terms">Booking Terms</Label>
              <textarea id="settings-booking-terms" rows={4} value={settings.booking_terms || ''} onChange={e => set('booking_terms', e.target.value)}
                placeholder="Deposit, cancellation and refund policy clients must accept before booking" />
            </div>
          </div>
        </div>

        {/* Services */}
        <div className="card">
          <SectionHeader>Services You Offer</SectionHeader>
          <div className="flex flex-wrap gap-2">
            {SERVICE_TYPES.map(t => {
              const on = (settings.service_types || []).includes(t.label);
              return (
                <button key={t.id} type="button" aria-pressed={on} onClick={() => toggleService(t.label)}
                  className={`chip ${on ? 'chip-active' : 'chip-inactive'}`}>
                  <span className="mr-1" aria-hidden="true">{t.icon}</span>{t.label}
                </button>
              );
            })}
          </div>
        </div>

        {/* Session Defaults */}
        <div className="card">
          <SectionHeader>Session Defaults</SectionHeader>
          <div className="space-y-3">
            <div>
              <Label htmlFor="settings-default-session-window">Default Session Window (hours)</Label>
              <input id="settings-default-session-window" type="number" step="0.5" min="0.5" max="24"
                value={settings.default_session_window || 3.0}
                onChange={e => set('default_session_window', parseFloat(e.target.value))} />
            </div>
            <div>
              <Label htmlFor="settings-default-serving-size">Default Serving Size</Label>
              <input id="settings-default-serving-size" type="number" min="1" max="100" value={settings.default_serving_size || 4}
                onChange={e => set('default_serving_size', parseInt(e.target.value, 10) || '')} />
            </div>
            <div>
              <Label htmlFor="settings-default-service-fee">Default Service Fee</Label>
              <div className="relative">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400">$</span>
                <input id="settings-default-service-fee"
                  type="number"
                  min="0"
                  step="10"
                  value={settings.default_service_fee || 0}
                  onChange={e => set('default_service_fee', parseFloat(e.target.value))}
                  className="pl-7"
                />
              </div>
            </div>
            <div>
              <Label htmlFor="settings-invoice-number-prefix">Invoice Number Prefix</Label>
              <input id="settings-invoice-number-prefix" value={settings.invoice_prefix || ''} maxLength={8}
                onChange={e => set('invoice_prefix', e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ''))} placeholder="INV" />
              <p className="text-xs text-gray-400 mt-1">Invoices are numbered {settings.invoice_prefix || 'INV'}-{new Date().getFullYear()}-0001, 0002…</p>
            </div>
          </div>
        </div>

        {/* Mileage rates, one per year */}
        <div className="card" id="mileage">
          <SectionHeader>Mileage rates</SectionHeader>
          <p id="settings-mileage-help" className="text-xs text-gray-500 mb-3">
            Profit &amp; Loss counts the miles you enter on each session at the rate for the session&apos;s
            year, in dollars per mile. Use the rate your tax adviser gives you, or the IRS standard mileage
            rate for that year. Each year keeps its own rate, so a new year&apos;s rate leaves past years as
            they were, and fixing a year&apos;s rate updates that year&apos;s Profit &amp; Loss. Leave a year
            blank if you don&apos;t track mileage.
          </p>
          <div className="space-y-3">
            {Object.keys(rateDrafts).sort((a, b) => Number(b) - Number(a)).map(year => (
              <div key={year} className="flex items-center gap-3">
                <label htmlFor={`settings-mileage-rate-${year}`} className="text-sm font-medium text-gray-700 w-40 shrink-0">
                  {year} rate ($ per mile)
                </label>
                <div className="relative flex-1">
                  <span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400">$</span>
                  <input id={`settings-mileage-rate-${year}`}
                    type="text"
                    inputMode="decimal"
                    autoComplete="off"
                    placeholder="Not set"
                    aria-describedby="settings-mileage-help"
                    value={rateDrafts[year]}
                    onChange={e => setRateDrafts(prev => ({ ...prev, [year]: e.target.value }))}
                    className="pl-7"
                  />
                </div>
              </div>
            ))}
          </div>
          <div className="flex items-end gap-2 mt-3">
            <div>
              <Label htmlFor="settings-mileage-add-year">Add a year</Label>
              <input id="settings-mileage-add-year"
                type="text"
                inputMode="numeric"
                autoComplete="off"
                maxLength={4}
                placeholder="YYYY"
                value={addYear}
                onChange={e => setAddYear(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); handleAddYear(); } }}
                className="w-24"
              />
            </div>
            <button type="button" onClick={handleAddYear}
              className="px-3 py-2 text-sm font-medium text-navy-mid border border-navy-mid rounded-lg">
              Add year
            </button>
          </div>
        </div>

        {/* Home kitchen limits (California MEHKO), off by default */}
        <div className="card" id="home-kitchen">
          <SectionHeader>Home kitchen limits</SectionHeader>
          <label className="flex items-start gap-3 cursor-pointer">
            <input id="settings-home-kitchen-enabled" type="checkbox" className="mt-1 w-4 h-4 shrink-0" style={{ minHeight: 'auto' }}
              aria-describedby="settings-home-kitchen-help"
              checked={limitsDraft.enabled}
              onChange={e => setLimitsDraft(prev => (e.target.checked ? turnOn(prev) : { ...prev, enabled: false }))} />
            <span>
              <span className="block text-sm font-medium text-gray-800">Track home kitchen limits (California MEHKO)</span>
              <span className="block text-xs text-gray-500">
                Shows meals and sales against your limits on the Dashboard, and warns you when a session would go over.
              </span>
            </span>
          </label>
          <p id="settings-home-kitchen-help" className="text-xs text-gray-500 mt-3">
            Turning this on fills in California&apos;s 2026 limits for home kitchen permits (Microenterprise
            Home Kitchen Operations). Check your county permit and change them to match: counties issue the
            permits and the sales limit changes each year. {APP_NAME} tracks these limits as a guide and
            doesn&apos;t check legal compliance.
          </p>
          {limitsDraft.enabled && (
            <div className="space-y-3 mt-3">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <Label htmlFor="settings-home-kitchen-day">Meals per day</Label>
                  <input id="settings-home-kitchen-day" type="text" inputMode="numeric" autoComplete="off"
                    value={limitsDraft.meals_per_day}
                    onChange={e => setLimitsDraft(prev => ({ ...prev, meals_per_day: e.target.value }))} />
                </div>
                <div>
                  <Label htmlFor="settings-home-kitchen-week">Meals per week</Label>
                  <input id="settings-home-kitchen-week" type="text" inputMode="numeric" autoComplete="off"
                    aria-describedby="settings-home-kitchen-week-help"
                    value={limitsDraft.meals_per_week}
                    onChange={e => setLimitsDraft(prev => ({ ...prev, meals_per_week: e.target.value }))} />
                  <p id="settings-home-kitchen-week-help" className="text-xs text-gray-400 mt-1">Monday to Sunday</p>
                </div>
              </div>
              <div>
                <Label htmlFor="settings-home-kitchen-sales">Annual gross sales ($)</Label>
                <div className="relative">
                  <span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400">$</span>
                  <input id="settings-home-kitchen-sales" type="text" inputMode="decimal" autoComplete="off"
                    value={limitsDraft.annual_sales}
                    onChange={e => setLimitsDraft(prev => ({ ...prev, annual_sales: e.target.value }))}
                    className="pl-7" />
                </div>
              </div>
              <p className="text-xs text-gray-500" data-testid="settings-home-kitchen-counting">
                Meals: only sessions marked &ldquo;Made in my home kitchen&rdquo; count, since the limits cover your
                own permitted kitchen and not meals cooked in a client&apos;s kitchen. Each one that isn&apos;t
                cancelled counts its &ldquo;Meals served&rdquo;, or its servings when that&apos;s blank, on the
                session&apos;s date. New sessions start ticked; untick it for a client&apos;s kitchen. Sessions from
                before you turned this on aren&apos;t marked and don&apos;t count: to count one, open it, tap Edit
                costs and tick the box.
              </p>
              <p className="text-xs text-gray-500">
                Sales: all paid invoices this calendar year, the same revenue as Profit &amp; Loss. That includes
                work in clients&apos; kitchens, so it may read higher than your home kitchen sales.
              </p>
            </div>
          )}
        </div>

        {/* Reminder emails */}
        <div className="card">
          <SectionHeader>Reminder Emails</SectionHeader>
          <p className="text-xs text-gray-500 mb-3">
            Sent automatically about 24 hours before each pending or confirmed session. Off until you turn them on.
          </p>
          <div className="space-y-3">
            {([
              ['remind_client', 'Remind clients', 'Date, time and menu. Replies go to your business email.'],
              ['remind_chef', 'Send me a prep sheet', 'Address, parking, phone, allergens and menu, to your business email.'],
            ] as const).map(([field, title, hint]) => (
              <label key={field} className="flex items-start gap-3 cursor-pointer">
                <input type="checkbox" className="mt-1 w-4 h-4 shrink-0" style={{ minHeight: 'auto' }}
                  checked={!!settings[field]} onChange={e => setReminder(field, e.target.checked)} />
                <span>
                  <span className="block text-sm font-medium text-gray-800">{title}</span>
                  <span className="block text-xs text-gray-500">{hint}</span>
                </span>
              </label>
            ))}
            <div>
              <Label htmlFor="timezone">Your time zone</Label>
              <select id="timezone" value={settings.timezone ?? ''} onChange={e => set('timezone', e.target.value || null)}>
                <option value="">Not set (UTC)</option>
                {[...new Set([settings.timezone, browserTimeZone()].filter((z): z is string => !!z))]
                  .filter(z => !TIMEZONE_OPTIONS.some(([v]) => v === z))
                  .map(z => <option key={z} value={z}>{z}</option>)}
                {TIMEZONE_OPTIONS.map(([v, label]) => <option key={v} value={v}>{label}</option>)}
              </select>
              <p className="text-xs text-gray-400 mt-1">Used for reminder times, and for "today", this month's totals and overdue invoices.</p>
            </div>
          </div>
        </div>

        <div className="card">
          <SectionHeader>AI Assistant</SectionHeader>
          <AiSettings />
        </div>

        {/* Data Management */}
        <div className="card">
          <SectionHeader>Data Management</SectionHeader>
          <div className="space-y-2">
            <a
              href="/api/settings/export"
              download
              className="flex items-center justify-between p-3 bg-warm-white rounded-xl text-sm font-medium text-navy hover:bg-blue-light transition-colors"
            >
              <span>Export All My Data (JSON)</span>
              <span>↓</span>
            </a>
            <a
              href="/api/costs/export-csv"
              download="costs.csv"
              className="flex items-center justify-between p-3 bg-warm-white rounded-xl text-sm font-medium text-navy hover:bg-blue-light transition-colors"
            >
              <span>Export Costs as CSV</span>
              <span>↓</span>
            </a>
            <button
              onClick={() => setClearConfirm(true)}
              className="w-full flex items-center justify-between p-3 bg-red-50 rounded-xl text-sm font-medium text-danger"
              style={{ minHeight: '50px' }}
            >
              <span>Clear Sample Data</span>
              <span>⚠</span>
            </button>
            {/* The shared demo account resets itself and can't be deleted. */}
            {chef && !chef.demo && <DeleteAccount email={chef.email} />}
          </div>
        </div>

        {/* Help */}
        <div className="card">
          <SectionHeader>Help</SectionHeader>
          <p className="text-sm text-gray-500 mb-3">
            Step-by-step help for the everyday jobs, and a short tour of the main screens.
          </p>
          <button
            type="button"
            onClick={() => navigate('/guide')}
            className="px-4 py-2.5 rounded-xl bg-warm-white border border-gray-200 text-navy font-semibold text-sm"
          >
            Open the guide
          </button>
        </div>

        {/* About */}
        <div className="card">
          <SectionHeader>About</SectionHeader>
          <div className="text-sm text-gray-500 space-y-1">
            <div>{APP_NAME} {APP_VERSION}: {APP_TAGLINE.toLowerCase()}</div>
            <div>
              Created by <a href={APP_REPO_URL} target="_blank" rel="noopener noreferrer" className="underline">{APP_AUTHOR}</a>.
              Source-available under the PolyForm Shield License 1.0.0.
            </div>
          </div>
        </div>

        <button onClick={handleSave} disabled={saving} className="w-full py-3.5 bg-navy text-white rounded-xl font-semibold text-base disabled:opacity-60">
          {saving ? 'Saving…' : 'Save Settings'}
        </button>

        {/* Phones: the bottom bar has no room for Sign Out, so it lives here (desktop has it in the side nav). */}
        <button onClick={logout} className="md:hidden w-full py-3.5 bg-white border border-gray-200 text-gray-700 rounded-xl font-semibold text-base">
          Sign Out
        </button>
      </div>

      <ConfirmModal
        open={clearConfirm}
        title="Clear Sample Data"
        message="This will delete The Chen Family and all sample data. This cannot be undone."
        confirmLabel="Clear Sample Data"
        onConfirm={handleClearSample}
        onCancel={() => setClearConfirm(false)}
      />
    </div>
  );
}
