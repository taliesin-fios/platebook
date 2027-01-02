# Platebook — Architecture

> A technical reference for contributors and code reviewers.

---

## Stack at a Glance

| Layer | Technology |
|-------|-----------|
| Frontend | React 19 + TypeScript (strict) + Vite 7 + Tailwind CSS 4 |
| Routing (client) | React Router 7 |
| Backend | Rust: Axum + Tokio (`server-rs/`) |
| Database | PostgreSQL 14+ via SQLx, Row-Level Security per account |
| Auth | Accounts: email + password (bcrypt) or magic link → httpOnly JWT cookie `{ accountId, email }` |
| AI | Per-account provider (`llm.rs`, reqwest): Anthropic Messages API or OpenAI-style Chat Completions; keys encrypted at rest (`ai_keys.rs`) |
| PDF | Typst, rendered on the server (`server-rs/src/pdf/`); the client only downloads them |
| Email | lettre (SMTP) or the Resend HTTPS API (`EMAIL_PROVIDER=resend`); with neither configured, sends fail (no fake success); `EMAIL_CAPTURE=true` keeps mail in memory in dev/tests |
| Payments | Mode-gated: `manual` (default) / `stripe` / `disabled` |
| Deploy | Docker image (`server-rs/Dockerfile`); self-hosting with `docker-compose.selfhost.yml` (`docs/SELF_HOSTING.md`) |
| Data migration | `tools/migrate-sqlite/`: one-time copy of the old Express server's SQLite file into Postgres |

---

## Repository Layout

```
platebook/
├── client/                         # Vite SPA
│   ├── index.html                  # viewport-fit=cover for iOS safe-area
│   └── src/
│       ├── main.tsx                # React root, BrowserRouter
│       ├── App.tsx                 # Route table, auth gate, BottomNav/SideNav layout
│       ├── constants.ts            # Shared enums, allergen data, feasibility calc
│       ├── types/                  # API response shapes, one file per domain
│       ├── pages/                  # Route-level components (see Pages below)
│       ├── components/             # Shared: Toast, SideNav, BottomNav, PageHeader, …
│       ├── hooks/useApi.ts         # typed fetch wrapper (apiCall<T>) — throws on !ok
│       └── utils/
│           ├── serverPdf.ts        # download / attach the server-rendered PDFs
│           └── quantityScale.ts    # Recipe scaling math
│       ├── offline/                # Offline copies of recent sessions (IndexedDB), network helpers
│       ├── pwa/                    # Web app manifest, service worker build plugin, registration
│       └── sw/                     # The service worker (sw.ts) and its routing rules
│
├── server-rs/                      # Rust API (see server-rs/README.md)
│   ├── src/
│   │   ├── main.rs                 # Boot: config, pool, migrations, listen, SIGTERM
│   │   ├── app.rs                  # Router: /health, middleware, /api routes, SPA
│   │   ├── auth.rs                 # JWT cookie auth, is_public_route allowlist, one-time tokens
│   │   ├── db.rs                   # Pool, MIGRATOR, Tenant extractor / begin_tenant (RLS)
│   │   ├── ownership.rs            # owned / owned_ids (ids from the request)
│   │   ├── accounts.rs             # accounts, slugs, get_settings
│   │   ├── routes/                 # One module per resource (same URLs as the old Express routers)
│   │   ├── pdf/                    # Typst engine, data builders, templates/*.typ
│   │   ├── quotes.rs               # event quote pricing (integer cents), no database
│   │   ├── email.rs                # SMTP (lettre) / Resend transports + templates (magic link, intake, invoice, meal plan)
│   │   ├── stripe.rs, anthropic.rs # External APIs over reqwest
│   │   ├── money.rs                # integer-cents money helpers
│   │   ├── rate_limit.rs           # Postgres-backed rate limits (per IP / per account)
│   │   └── error.rs                # AppError, err_msg (prod-safe errors)
│   ├── migrations/                 # 0001 schema … 0005 recurring sessions, 0006 session reminders, 0007 email failures, 0008 intake email failures, 0009 intake soft delete, 0010 invoice payments, 0011 account AI provider, 0012 sign-up invites, 0013 email send claims, 0014 client dietary notes, … 0019 event quotes
│   ├── tests/                      # cargo integration tests (HTTP, RLS, PDFs, tenancy)
│   └── scripts/                    # cargo/dev launchers, db-setup
│
├── tests/http/                     # Black-box HTTP suites (api.smoke, auth, tenancy) against server-rs
└── tools/migrate-sqlite/           # SQLite → Postgres data migration (+ end-to-end test with a legacy fixture)

---

## Entry Points

### Server — `server-rs/src/main.rs`

Boot sequence:

1. Read config from the environment (and `server-rs/.env` via dotenvy)
2. Connect the Postgres pool and run pending migrations (`db::MIGRATOR`)
3. Start the SMTP check, the optional `pg_dump` scheduler and hourly pruning of rate-limit / token rows
4. Build the router (`app::build`): `GET /health` (no database), security headers, CORS (gated to `CLIENT_URL` in production), auth middleware with the public allowlist, the `/api` routes (the Stripe webhook reads the raw body), JSON 404 for unknown `/api/*`, and the React build when `CLIENT_DIST` is set (hashed `/assets/*` cached for a year, everything else `no-cache`; see Offline and the Service Worker)
5. Listen on `0.0.0.0:PORT`; SIGTERM lets in-flight requests finish

### Client — `client/src/main.tsx` → `App.tsx`

`App.tsx` wraps everything in `<BrowserRouter>`. It checks for an authenticated session (stored as a cookie; the client verifies via `GET /api/auth/verify`). Unauthenticated users are redirected to `/login`. Authenticated users see the full app with `<SideNav>` (desktop) and `<BottomNav>` (mobile).

---

## Data Flow

### Typical API Request

```
React page
  └── fetch('/api/resource')          # .ok check before .json()
        └── auth middleware           # verify httpOnly JWT cookie + account row (or public allowlist)
              └── handler (Tenant)    # transaction: SET LOCAL ROLE chef_app + app.account_id
                    └── Json(...)     # AppError → { error, code }; err_msg() hides internals in prod
```

### Accounts & Authentication

Every chef business is an `accounts` row (`email`, bcrypt `password_hash`, public `slug`, `onboarding_completed_at`).

```
Sign up   POST /api/auth/signup {email, password, business_name, invite?} → account + settings row, session cookie
          SIGNUP_MODE=open (default) | first (only while no account exists) | closed → 403 SIGNUP_CLOSED
          | invite (needs a one-time link from `chef-server invite create`) → 403 INVITE_INVALID / INVITE_EMAIL_MISMATCH;
          GET /api/auth/signup[?invite=] → { open, invite_only, demo } so the client hides its sign-up links
Demo      DEMO_MODE=true: POST /api/auth/demo signs in to a shared account (demo@platebook.invalid, no
          password) that server-rs/src/demo.rs wipes and reseeds on start and every DEMO_RESET_HOURS.
          It sends no email, can't save AI keys and doesn't count for SIGNUP_MODE=first.
Sign in   POST /api/auth/login  {email, password}                → session cookie
Magic     POST /api/auth/request-link → emailed single-use link (15 min) → GET /api/auth/verify
Reset     POST /api/auth/forgot-password → emailed single-use link (30 min) → POST /api/auth/reset-password
Session   httpOnly authToken JWT { accountId, email }, 7 days; POST /api/auth/logout clears it.
          Every request also checks the account still exists and the token isn't older than
          accounts.sessions_valid_after (set by a password reset, which ends every other session).
```

The public website is `/welcome` (the home page), `/cake-price-calculator` and `/privacy`: client pages in `client/src/pages/` inside `client/src/site/SiteLayout.tsx`, with their styles, font and pictures in `client/src/site/`. They need no API route beyond the signed-out checks. `server-rs/src/page_meta.rs` gives each its own title, description and share picture in the HTML the server sends, because link previews don't run scripts.

The client `AuthGate` (App.tsx) sends signed-out visitors to `/welcome` (or `/login` for deep links) and signed-in accounts that haven't finished setup to `/onboarding`.

### Multi-tenancy

- Top-level tables carry `account_id NOT NULL`: `clients`, `recipes`, `sessions`, `session_templates`, `client_intakes`, `invoices`, `recipe_import_log`, `payment_events`, `event_quotes`, plus `settings` (one row per account, `account_id` primary key, including booking policy: `deposit_cents`, `cancellation_hours`, `payment_methods`, `booking_terms`, `response_time_text`, `service_types`, `invoice_prefix`).
- Child tables (`ingredients`, `session_dishes`, `grocery_items`, `invoice_line_items`) are scoped through their parent row.
- **Row-Level Security** (`migrations/0002_row_level_security.sql`): handlers run inside a `db::Tenant` transaction that switches to the `chef_app` role and sets `app.account_id`, so a query only ever sees (and can only write) that account's rows. Cross-table references are composite foreign keys on `(account_id, id)`.
- Handlers still filter on `account_id` explicitly, and ids from the request are checked with `ownership::owned` / `owned_ids` (404 / 400), so RLS is the backstop.
- Pre-tenant lookups (login, the auth middleware's session check, public profile and intake by slug, intake by token, Stripe webhook, and the reminder job's scan for due sessions) use the pool as the connecting user for that one lookup only.
- Background jobs (`main.rs`): hourly pruning of rate-limit windows and used token ids; every 5 minutes `reminders::run_once`, which sends due reminders one at a time: each in a transaction that locks the session (`FOR UPDATE SKIP LOCKED`, safe with several instances), switches to the owning tenant (`db::enter_tenant`), marks it sent, sends, and commits only after the send. A crash or failed send rolls back for a retry (at-least-once).
- Invoice numbers (`<PREFIX>-<YEAR>-0001`) and template names are unique per account.
- AI, import, CSV, PDF and client-email rate limits are keyed by account (each account uses its own AI key; the optional `ANTHROPIC_API_KEY` is a shared fallback). Public intake submission is limited per IP.
- Emails to clients attach PDFs the server renders itself; the email routes never accept file content from the request.


### Client Intake Flow (Public)

```
1. Client visits /book/<slug> (public; the slug is the only way a submission picks its chef)
2. POST /api/intake { slug, … } — stored under that chef's account; emails chef + client
3. Server returns { id, edit_token } — HMAC-signed, 30-day expiry
4. Client can edit via /intake/:id?token=... (PUT /api/intake/:id — token verified server-side).
   With PAYMENTS_MODE=stripe the same page offers "Pay deposit" (POST /api/intake/:id/checkout):
   a fresh Checkout session each time (an open earlier one is expired first), and Stripe
   returns the client to /intake/:id?token=…&paid=1 (or &cancelled=1). The webhook marks it paid.
   Token holders get `ClientIntakeView` (their answers and booking status), never the
   chef's internal/payment notes, Stripe ids or bookkeeping; the owning chef gets the full row.
5. Chef reviews in IntakeAdmin → converts to Client record if accepted
```

### Invoice State Machine

```
draft ──→ sent ──→ paid
  │         │
  └────────→┴──→ void
```

- `paid` and `void` are **terminal states** — the server rejects status changes with `409`.
- The email-invoice action auto-transitions `draft → sent` as a side-effect.
- Sessions with a non-void invoice cannot be deleted (returns `409 INVOICE_ATTACHED`).

---

## Database Schema (key tables)

| Table | Purpose |
|-------|---------|
| `clients` | Client profiles; soft-deleted via `is_active = false` |
| `sessions` | Cook sessions; linked to one client |
| `session_dishes` | Many-to-many: sessions ↔ recipes |
| `recipes` | Recipe library with prep/cook times, allergen flags; ingredients in `ingredients` |
| `invoices` | Invoice records; linked to one session |
| `invoice_line_items` | Line items for each invoice |
| `client_intakes` | Intake form submissions; soft-deleted via `deleted_at` |
| `payment_events` | Append-only audit log for payment actions |
| `session_templates` | Saved recipe sets for quick session creation |
| `grocery_items` | Generated grocery lists per session |
| `event_quotes` | Event quotes (dinner parties, events): client, status, event name/date, note, pricing inputs as JSONB; the invoice draft made from it (`invoice_id`) |
| `accounts` | One row per chef business: login email, password hash, booking slug, onboarding state |
| `settings` | Per-account business config and booking policy (`account_id` primary key) |
| `used_jtis`, `rate_limit_hits` | Single-use token ids and rate-limit windows shared across instances (no tenant data) |
| `signup_invites` | One-time sign-up invites for `SIGNUP_MODE=invite` (token SHA-256, optional email, expiry, used/revoked). Server-wide, read before any account exists; `chef_app` has no access. Rows are kept as a record (revoking sets `revoked_at`) |

### What "delete" does, per table

| Table | `DELETE` route | Kept? |
|-------|----------------|-------|
| `clients` | `is_active = false` | Yes: hidden from lists, sessions and invoices keep pointing at it |
| `recipes` | `is_active = false` | Yes: past sessions keep their dishes |
| `client_intakes` | `deleted_at = now()`; `POST /api/intake/:id/restore` undoes it | Yes, with its `payment_events`. Hidden from the inbox (`?deleted=1` lists them), the client's edit link and every action (404). A completed Stripe checkout restores it |
| `invoices` | `paid`: refused (`409 STATUS_LOCKED`). `void`: `deleted_at = now()`. `draft` / `sent`: removed, their `payment_events` detached (`invoice_id = NULL`) | Paid and void ones, yes |
| `sessions` | Refused while a non-void invoice is attached (`409 INVOICE_ATTACHED`); otherwise removed with its dishes, grocery items and its void invoices | No |
| `session_templates` | Removed | No |
| `event_quotes` | Removed. An invoice made from it stays; deleting that invoice (draft or sent) clears the quote's `invoice_id`, and clearing sample data clears a sample client from it | No |
| `payment_events` | Never deleted (append-only audit log). Deposit events point at an intake, invoice events at an invoice | Yes |

**Deleting the whole account** (`DELETE /api/auth/account`, Settings → Data Management) is the exception to all of the above: the chef types their account email back (and their password, if the account has one), and one transaction removes every row the account owns from every table above, children included, plus its `settings`, its `acct:<id>` rate-limit rows and the `accounts` row. An invite it used keeps its record with `used_by_account_id` cleared. Nothing is kept, apart from copies in database backups until they expire. The demo account can't be deleted (`403 DEMO_DISABLED`). `accounts::delete_account` runs the data deletion under the account's own tenant (RLS), then `RESET ROLE` for the `accounts` row, which `chef_app` may not delete.

List columns (`allergens`, `dietary_styles`, `liked_proteins`, `equipment`, `recipe_ids`, …) are `JSONB`. Flags are `BOOLEAN` (sent as `0`/`1` in JSON), dates `DATE`, timestamps `TIMESTAMPTZ`, dollar amounts `NUMERIC(12,2)`. The full SQLite → Postgres mapping is in [`server-rs/README.md`](server-rs/README.md#schema-differences-from-sqlite).

---

## Key Dependencies

### Server (`server-rs/Cargo.toml`)

| Crate | Role |
|---------|------|
| `axum` + `tokio` + `tower-http` | HTTP framework, runtime, CORS / tracing layers |
| `sqlx` (Postgres) | Async queries, migrations, compile-time checked SQL (`.sqlx/` cache) |
| `jsonwebtoken` | JWT sign/verify for auth cookies (same format as the old Express server) |
| `bcrypt` | Password hashes (reads the old bcryptjs `$2a$` hashes) |
| `lettre` | SMTP email |
| `reqwest` | AI providers (chef-supplied base URLs SSRF-guarded), Stripe REST, recipe URL import (SSRF-guarded) |
| `typst` | Server-side PDFs |
| `rust_decimal` | Money |
| `ts-rs` | Generates the client's API types |
| `rustls` (aws-lc-rs provider) | TLS for every outgoing connection; prefers post-quantum key exchange (see below) |

### Cryptography inventory

Everything the server does with cryptography, and how it stands against a future quantum computer. Platebook itself uses no public-key cryptography; the only public-key step is the TLS handshake.

| What | Algorithm | Where | Quantum outlook |
|------|-----------|-------|-----------------|
| Outgoing TLS (Postgres, SMTP, AI providers, Stripe, recipe import) | TLS 1.3/1.2 via rustls + aws-lc-rs; key exchange **X25519MLKEM768** first, X25519 / P-256 fallback | `server-rs/src/tls.rs` | Hybrid ML-KEM protects recorded traffic when the other side supports it (Anthropic and Cloudflare do; Stripe falls back to X25519 for now). Certificates are still RSA/ECDSA, which only matters for live impersonation, not recorded traffic |
| Incoming HTTPS | Terminated by the reverse proxy (Caddy, nginx, Railway's edge) | `docs/SELF_HOSTING.md` | Up to the proxy: Caddy 2.10+ offers X25519MLKEM768 by default; nginx needs OpenSSL 3.5+ |
| Sign-in cookies, one-time sign-in / reset links | JWT HS256 (HMAC-SHA256), `JWT_SECRET` | `server-rs/src/auth.rs` | Symmetric: safe with a long random secret (startup warns in production below 32 characters) |
| Intake and invoice links | HMAC-SHA256, truncated to 128 bits, `INTAKE_SECRET` | `server-rs/src/intake_token.rs` | Symmetric, as above |
| Chefs' AI API keys at rest | XChaCha20-Poly1305 (256-bit key, HMAC-SHA256-derived from `JWT_SECRET`, account id as associated data) | `server-rs/src/ai_keys.rs` | 256-bit symmetric: keeps ~128-bit strength against Grover's algorithm |
| Invite tokens | 32 random bytes from the OS, stored as SHA-256 | `server-rs/src/invites.rs` | Safe |
| Passwords | bcrypt, cost 12 | `server-rs/src/routes/auth.rs` | Not affected by quantum attacks beyond a modest speed-up |
| Stripe webhooks | HMAC-SHA256 (Stripe's scheme) | `server-rs/src/stripe.rs` | Symmetric, set by Stripe |
| Off-site backups | age (X25519) public-key encryption | `tools/backup/` | Quantum-vulnerable: a stored backup could be decrypted later. age 1.3+ has hybrid ML-KEM recipients; the backup image (Debian bookworm's age 1.1) doesn't yet. See [docs/BACKUPS.md](docs/BACKUPS.md) |

### Client

| Package | Role |
|---------|------|
| `react` + `react-dom` | UI framework |
| `react-router` | Client-side routing |
| `recharts` | Cost dashboard charts |
| `date-fns` | Date formatting |
| `tailwindcss` + `@tailwindcss/vite` | Utility-first CSS; theme in the `@theme` block of `index.css` |
| `typescript` | Strict type-checking (`npm run typecheck`, also run by `npm run build`) |

---

## Authentication Guard — Public Route Allowlist

The following routes bypass authentication (see `auth::is_public_route` in `server-rs/src/auth.rs`, unit-tested).
Public (no cookie required; `req.account` is still set when signed in):

| Method | Path |
|---|---|
| POST | `/api/auth/signup`, `/login`, `/request-link`, `/forgot-password`, `/reset-password`, `/logout` |
| POST | `/api/auth/demo` (signs in to the shared demo account; 404 unless `DEMO_MODE=true`; rate-limited like login) |
| GET | `/api/auth/verify`, `/api/auth/signup` (`{ open, invite_only, demo }`: may an account be created now, per `SIGNUP_MODE` (`?invite=` checks an invite link), and is there a demo) |
| GET | `/api/public/:slug/settings` |
| POST | `/api/intake` (`slug` required: it is the only thing that picks the chef) |
| GET, PUT | `/api/intake/:id` (owner's session **or** HMAC token bound to that id; another account's session gets nothing) |
| POST | `/api/intake/:id/checkout` (owner's session **or** HMAC token; opens a Stripe Checkout for the deposit; rate-limited per IP) |
| GET | `/api/invoices/:id/public` (invoice-link token only: the invoice as the client sees it) |
| POST | `/api/invoices/:id/checkout` (invoice-link token only; opens a Stripe Checkout for the invoice; rate-limited per IP) |
| POST | `/api/payments/webhook` |
| * | non-`/api/*` paths (SPA + static files, including `/sw.js` and `/manifest.webmanifest`) |

Change the function and this table together.

---

## Error Handling

Handlers return `Result<_, AppError>`. Errors are JSON `{ "error", "code" }`; internal errors go through `error::err_msg` (`server-rs/src/error.rs`):

```rust
// In production (NODE_ENV=production): "Internal server error"
// Otherwise: the error's text (full detail)
pub fn err_msg(err: &dyn std::fmt::Display) -> String
```

Every handler runs in one transaction, so a failed request never leaves partial writes.

On the client, every `fetch()` call checks `r.ok` before calling `r.json()`, preventing the app from trying to parse HTML error pages as JSON.

---

## Payments Architecture

The payments system is mode-gated via `PAYMENTS_MODE` env var:

```
PAYMENTS_MODE=manual   → chef records offline; no checkout UI (default)
PAYMENTS_MODE=disabled → status display only; checkout returns 503
PAYMENTS_MODE=stripe   → Stripe Checkout; requires STRIPE_SECRET_KEY
```

Mode logic is in `server-rs/src/routes/payments.rs`; Stripe REST calls and webhook signature checks are in `server-rs/src/stripe.rs`.

With `stripe`, clients pay from their own pages, never through a chef session: the booking deposit from `/intake/:id?token=…` (intake token) and an invoice from `/invoice/:id?token=…` (invoice token, 180 days, signed over `invoice:<id>`). Each press opens a fresh Checkout session; an earlier one still open is expired first, and one already paid gives `409 ALREADY_PAID`. The session's metadata names `intake_id` or `invoice_id`, and the webhook updates and logs against that record (tenant from one pre-tenant lookup by id). Switching modes requires only an env var change — no code changes.

---

## Offline and the Service Worker

The app installs from its web app manifest and opens with no signal through a hand-written service worker. Nothing about it is in the database, and the server holds no extra route for it.

| Piece | Where | What it does |
|---|---|---|
| Manifest | `client/src/pwa/manifest.ts`, emitted as `/manifest.webmanifest` by `client/src/pwa/vitePlugin.ts` | Name from `APP_NAME`, theme colours from the design tokens, icons in `client/public/icons/` |
| Service worker | `client/src/sw/sw.ts` (routing in `sw/routing.ts`, unit-tested), built to `/sw.js` with this build's file list and a version hash filled in; type-checked by `tsconfig.sw.json` | Precaches the build (hashed assets with the default cache mode; `index.html`, manifest and icons, the Apple touch icon included, with `cache: 'reload'`). Page loads: network first, the cached `index.html` when offline, on 502/503/504, or when the network takes longer than 4.5 s (`NAVIGATION_TIMEOUT_MS`; with no cached shell it keeps waiting). Build files: cache first. **Never** handles `/api/*` or `/health`, so no API response is cached |
| Registration and updates | `client/src/pwa/register.ts`, `components/UpdateBanner.tsx` | Registered for signed-in chefs in production builds; unregistered, with its `menustead-shell-*` caches, on sign-out, a 401 from `/api/auth/me` and account deletion. A new worker waits; the app shows "A new version is ready — Reload", which posts `SKIP_WAITING` and reloads on `controllerchange` (or at once when the worker is already active: another tab's Reload switches every tab, and those tabs keep the banner, as they still run the old code, and reload on their own Reload). Never reloads a tab by itself. Old caches are deleted on activate. Logic in `createUpdater`, unit-tested with a fake container |
| Offline copies | `client/src/offline/snapshotStore.ts` (IndexedDB `menustead-offline`) | The session page saves what it shows (no client email, costs, invoices or payment links) for its account; last 3 sessions, 14 days (demo: until its next reset). The Dashboard also saves up to 4 of today's and tomorrow's sessions ahead (`offline/prefetch.ts`: GETs only, account's time zone, at most hourly per session, not offline or on Save-Data), in a separate quota that never drops an opened copy. Deleted on sign-out, a 401 from `/api/auth/me`, another account signing in, and account deletion |
| Offline views | `client/src/pages/OfflineSession.tsx`, `AuthGate` in `App.tsx` | A network error (or 502/503/504) on `/api/auth/me` puts the app in offline mode: saved sessions read-only with a banner, other pages "You're offline". It asks again on the browser's `online` event, on "Try again", and, while the browser thinks it's online (a deploy, Wi-Fi with no internet), after 15 s, 30 s, then every 60 s (`retryDelayMs` in `offline/network.ts`), keeping the saved copy on screen meanwhile; never in a loop |

Caching headers (`app.rs` `fallback`): `/assets/*` (content-hashed) is `public, max-age=31536000, immutable`; everything else from the client build is `no-cache`, so a deploy's `index.html` and `sw.js` are picked up on the next load and pages are never stuck on old chunks. A missing `/assets/*` file is a 404, not `index.html`. The CSP needs nothing new: `worker-src 'self' blob:` and `default-src 'self'` (manifest) already cover it.

### Replacing or removing the service worker

A broken worker can keep serving an old app to installed phones, so keep this way out working:

1. **Keep the path.** The worker is always `/sw.js`, served `no-cache` (browsers also re-check it at least daily). Never rename or move it: a browser only updates the worker at the URL it registered.
2. **To remove it**, deploy a `/sw.js` (in place of the built one, e.g. by building with a tiny `src/sw/sw.ts`) that takes over at once and cleans up:

   ```js
   self.addEventListener('install', () => self.skipWaiting());
   self.addEventListener('activate', (event) => event.waitUntil((async () => {
     for (const key of await caches.keys()) if (key.startsWith('menustead-shell-')) await caches.delete(key);
     await self.clients.claim();
     await self.registration.unregister();
     for (const client of await self.clients.matchAll({ type: 'window' })) client.navigate(client.url);
   })()));
   ```

   The build (`pwa/vitePlugin.ts`) fills in the `__MENUSTEAD_PRECACHE__` and `__MENUSTEAD_SW_VERSION__` placeholders and fails when the worker source doesn't use both, so a replacement `src/sw/sw.ts` keeps them: start it with `export {};` and the `declare const self` / `__MENUSTEAD_PRECACHE__` / `__MENUSTEAD_SW_VERSION__` lines of the real one, and add a line that uses them, such as `console.info('Menustead clean-up worker', __MENUSTEAD_SW_VERSION__, __MENUSTEAD_PRECACHE__.length);`. Or build as usual and replace `dist/sw.js` with the script above afterwards.

   It has no fetch handler, so pages load straight from the server, and it reloads every open tab once. Also stop registering a worker (`registerServiceWorker` in `pwa/register.ts`), or the app installs one again; keep this `/sw.js` deployed for months, as an installed app may not open for weeks.
3. **To replace it with a fixed one**, just deploy: the new worker waits, and open tabs show "A new version is ready — Reload". To skip the wait for a bad release, add `self.skipWaiting()` to its `install` handler for that one release.
4. **Optionally**, the server can send `Clear-Site-Data: "cache", "storage"` on one response (for example `/api/auth/logout`): the browser then unregisters the worker and deletes its caches, but also the offline copies and everything in local storage (the tour flag, the cake calculator's inputs), so use it only for a one-off clean-up.

The offline copies (`menustead-offline` in IndexedDB) are separate from the worker: removing the worker doesn't delete them, and sign-out does.

---

## Mobile / iOS Considerations

- `client/index.html` includes `viewport-fit=cover` — required for `env(safe-area-inset-bottom)` to return non-zero values on iOS.
- Bottom action bars use the `.fixed-action-bar` CSS class (`client/src/index.css`) which applies `bottom: calc(60px + env(safe-area-inset-bottom))` on mobile and `bottom: 0` on desktop (≥768px).
- The `<BottomNav>` component applies `padding-bottom: env(safe-area-inset-bottom)` directly.

---

## Verification Checklist

Manual tests to run after changes:

1. **Error leakage** — set `NODE_ENV=production`, send an invalid request to any `/api/*` route; response body must say `"Internal server error"`, not a SQL message.
2. **Invoice terminal state** — attempt a status change on a `paid` or `void` invoice → expect `409 STATUS_LOCKED`.
3. **Session idempotency** — POST `/api/sessions/:id/complete` twice → second call returns `409 ALREADY_COMPLETED`.
4. **Invoice-attached delete** — try to DELETE a session with a non-void invoice → expect `409 INVOICE_ATTACHED`.
5. **NaN guard** — send `days_offset=abc` to `POST /api/sessions/:id/clone` → expect `400 VALIDATION_ERROR`.
6. **Fetch resilience** — kill the API server, navigate the React app → should show error states, not blank pages or JS exceptions.
7. **iOS safe area** — open on an iPhone with notch; action bars must clear the home indicator bar.
8. **Auth gate** — request any authenticated API endpoint without a cookie → expect `401 UNAUTHORIZED`.
