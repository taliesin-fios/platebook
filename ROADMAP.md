# Roadmap

Planned work, in priority order. Ideas and pull requests are welcome: open an issue first for anything large.

**How it's ordered:** first, nothing should fail silently or lose a chef's data. Next comes finishing what's half-built. New features come last. Each milestone is a release. Work on the next milestone starts only when the current one has shipped.

Sizes are rough: **S** is under a day, **M** is a few days, **L** is a week or more.

## Now: ship what's already merged

| # | Item | Size | Status |
|---|---|---|---|
| — | Nothing is waiting to ship: `v0.4.0` is released. The next milestone is the first item under Later, the client portal. | — | — |

## Later: features, ordered by what chefs ask for

| Feature | Size | Notes |
|---|---|---|
| Client portal (read-only) | L | A signed-token link for each client: their upcoming session, current menu, past meal plans and invoices. No login needed. Adds public routes, so it needs a security review. |
| Menu feedback loop | M | A post-session email asking for 1–5 stars per dish. Ratings are stored per client and fed into AI menu suggestions. |

## Known limitations

- **Online payments are beta, and suit one chef per server.** `PAYMENTS_MODE=stripe` uses one Stripe account for the whole server, so on a server hosting several chefs every chef's client payments would go to that one account. Payments for many chefs on one server would need each chef to connect their own Stripe account (Stripe Connect); that's not planned until chefs ask for it.
- **The accountant export is CSV only.** There's no direct QuickBooks, Xero or Wave connection and no IIF or QBO file: the QuickBooks file uses QuickBooks Online's bank-upload format, so payments arrive as bank lines the chef or accountant categorizes, with sales tax inside the payment's amount, not split out. An invoice records one payment, in full: partial payments aren't recorded yet, and invoices marked paid before methods were recorded show "Not recorded". The mileage log has no destination or purpose columns (the client's name stands in). The files have no byte order mark, like the other exports, so older Excel versions may show accented names wrongly; Google Sheets and Numbers read them correctly.
- **Allergen detection is advisory only.** It matches keywords in ingredient names (`detectAllergens`). It is not a certified check, and a chef must always confirm allergens with the client.

## Done

- **Record a payment (unreleased):** marking an invoice paid records the day the money came in (so a late-marked check counts in its own month and tax year), the method and an optional note; a hand-marked payment can be corrected afterwards, and the accountant's Income file shows both (migration 0021).
- **Works offline in the kitchen (unreleased):** an installable app (web app manifest and icons) with a service worker that caches the app's code, so it opens with no signal; the last 3 sessions a chef opened, and their grocery lists, open read-only offline with an "Offline — showing what you last saw" banner, and are deleted on sign-out, account switch or deletion and after 14 days. Opening the Dashboard online also saves up to 4 of today's and tomorrow's sessions (and their grocery lists) ahead, in their own quota, at most hourly and not on Save-Data, labelled "Saved ahead" offline. Not yet: ticking grocery items off offline and syncing later. No migration.
- **v0.4.0 (released 2026-11-24, tag `v0.4.0`):** invite-only sign-up (migration 0012), a public demo account that resets itself, a first-run tour and in-app guide, server-side allergen checks that block conflicting sessions and an honest meal-plan PDF, Undo for deleted clients, keyboard and screen-reader fixes, and a welcome page and README that present Platebook as self-hosted software.
- **P&L / tax export (in v0.3.0):** a monthly Profit & Loss card on the Costs page with CSV export. Cash basis, no mileage yet.
- **Event quotes (unreleased):** price dinner parties and events by the guest (courses, labour, extras, travel, service fee, tax, deposit), save them with a status, download the client's PDF or copy it as text, and make an invoice draft with the same total that P&L counts (migration 0019).
- **Home kitchen limits (unreleased):** opt-in California MEHKO mode: editable meals-a-day, meals-a-week and annual sales limits (prefilled with California's 2026 figures), a Dashboard card, and an advisory warning when a session would go over a meal limit; a per-session "Made in my home kitchen" mark (only marked sessions count) and optional meals served per session (migration 0018).
- **Other business expenses (unreleased):** equipment, supplies, permits and licenses, insurance, marketing, software, vehicle costs other than mileage and other expenses on the Costs page, taken off net in Profit & Loss and listed in the accountant's Expenses and QuickBooks files with the same totals (migration 0020). The categories are the app's own, not a tax form's lines.
- **Export for your accountant (unreleased):** income, expenses and mileage-log CSVs for a year or a run of its months, whose totals match the P&L, and a QuickBooks Online bank-upload CSV (three columns). No migration.
- **Mileage in the P&L (unreleased):** round-trip miles per session and a mileage rate per year in Settings (no default rate), so each year's miles count at that year's rate; the P&L and its CSV add miles, mileage and net after mileage (migration 0017).
- **v0.3.0 (released 2026-11-04, tag `v0.3.0` on `22f9406`):** clients pay the booking deposit online from their booking page and invoices from their invoice link (Stripe), with working return pages, retries that can't double-charge, the webhook marking them paid, and copyable client links for the chef.
- **v0.2.0 (released 2026-11-02, tag `v0.2.0` on `7c27e62`):** failed booking emails (the client's confirmation and the chef's new-booking alert) are remembered and shown on the Client Intakes page, with **Try again** for the confirmation. A client's booking link no longer exposes the chef's private notes. Inquiries can be deleted and restored without losing their history, and each shows its payment history. The deletion rule for every table is in `ARCHITECTURE.md`. The dashboard's Collected (MTD) tile shows a trend against the same days of last month.
- **v0.1.1 (never published; part of v0.2.0):** failed meal-plan and invoice emails are remembered and shown with **Try again**, every email gets one automatic retry, and "today", "this month" and "overdue" follow the account's time zone.
- **v0.1.0:** session reminder emails, recurring sessions, time-aware calendar conflicts, a real "this week" dashboard stat, a share/print/copy grocery list, and consistent margin colors.
