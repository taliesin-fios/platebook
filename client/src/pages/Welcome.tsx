// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { Link } from 'react-router';
import { APP_AUTHOR, APP_NAME, APP_REPO_URL } from '../constants';
import { useSignupStatus } from '../hooks/useSignupOpen';
import TryDemoButton from '../components/TryDemoButton';

const FEATURES = [
  { icon: '👥', title: 'Client profiles', body: 'Households, allergies, dietary styles, kitchen equipment and parking notes, all in one place.' },
  { icon: '📝', title: 'Online booking form', body: 'Share your own booking link. New inquiries land in your inbox with every preference filled in.' },
  { icon: '✨', title: 'AI recipe import', body: 'Paste a link or any recipe text and it’s parsed into ingredients, times and store sections.' },
  { icon: '🗓️', title: 'Session planning', body: 'Build menus that fit the time you have, with each household’s allergies and preferences in view.' },
  { icon: '🛒', title: 'Smart grocery lists', body: 'Ingredients merged and scaled across dishes, sorted by store aisle, ready to check off.' },
  { icon: '📄', title: 'Meal-plan PDFs', body: 'Branded menus with the dishes and allergies on file, emailed straight to your client.' },
  { icon: '💳', title: 'Invoices & deposits', body: 'Invoice from a session in one tap, track deposits and see what’s outstanding.' },
  { icon: '📈', title: 'Profit tracking', body: 'Revenue, grocery costs and margin per session and per client, plus CSV export for tax time.' },
];

// Hero buttons: a <button> (the demo) and links, sized the same.
const CTA = 'inline-flex items-center justify-center px-7 py-3.5 rounded-xl text-base leading-6 font-semibold';

const SELF_HOSTING_URL = `${APP_REPO_URL}/blob/main/docs/SELF_HOSTING.md`;
const FEEDBACK_URL = `${APP_REPO_URL}/discussions`;
const DATA_URL = `${APP_REPO_URL}/blob/main/docs/DATA.md`;

const HIGHLIGHTS = [
  ['Each household on file', 'Allergies, preferences and notes for every family you cook for.'],
  ['Recipes that fit the household', 'Scale a recipe to the people you’re feeding.'],
  ['One grocery list per cook day', 'Plan the menu, then shop from a single list.'],
  ['Meal-plan PDFs and invoices', 'Make the client’s meal-plan PDF and your invoice from the same place.'],
  ['Works on your phone', 'Open it in the browser at the store or in the client’s kitchen.'],
];

const WHO = ['In-home personal chefs', 'Weekly meal prep', 'Dinner parties & events', 'Special-diet cooking'];

// A made-up cook day for the illustration beside "What it does".
const SAMPLE_DISHES = [['Lemon herb chicken', '45 min'], ['Coconut lentil curry', '40 min'], ['Roasted vegetable orzo', '35 min']];

const EYEBROW = 'text-xs font-semibold uppercase tracking-wider text-terracotta';

const STEPS = [
  ['Choose where to run Menustead', 'Use the demo if enabled, or follow the self-hosting guide to run your own server.'],
  ['Set up your business', 'Name, services, pricing and booking policy on your own server.'],
  ['Share your booking link', 'Clients tell you everything you need up front.'],
];

export default function Welcome() {
  const { open: signupOpen, demo, invite_only: inviteOnly } = useSignupStatus();
  return (
    <div className="min-h-dvh bg-ivory font-sans text-olive">
      {/* Top bar */}
      <header className="max-w-5xl mx-auto flex items-center justify-between px-4 py-5">
        <div className="font-display text-xl font-bold text-green-dark">🍳 {APP_NAME}</div>
        <Link to="/login" className="text-sm font-semibold text-green-dark hover:underline">Sign in</Link>
      </header>

      <main>
      {/* Hero */}
      <section className="max-w-3xl mx-auto px-4 pt-8 pb-12 text-center">
        <h1 className="font-display text-3xl sm:text-5xl font-bold leading-tight text-olive">
          Every household you cook for, in one place.
        </h1>
        <p className="mt-5 text-base sm:text-lg text-gray-600 leading-relaxed">
          {APP_NAME} is a web app for personal chefs. Allergies and preferences, scaled recipes,
          cook-day grocery lists, meal plans and invoices, kept together for each client household.
        </p>
        <div className="mt-8 flex flex-col sm:flex-row gap-3 justify-center">
          {demo && (
            <TryDemoButton className={`${CTA} bg-herb text-white shadow-card hover:shadow-card-hover transition-shadow`} />
          )}
          {signupOpen && (
            <Link to="/signup" className={`${CTA} ${demo
              ? 'bg-white text-green-dark border border-herb'
              : 'bg-herb text-white shadow-card hover:shadow-card-hover transition-shadow'}`}>
              Create an account on this server
            </Link>
          )}
          <a href={SELF_HOSTING_URL} target="_blank" rel="noopener noreferrer" className={`${CTA} bg-white text-green-dark border border-gray-200`}>
            Self-host Menustead
          </a>
          <Link to="/login" className={`${CTA} bg-white text-green-dark border border-gray-200`}>
            I already have an account
          </Link>
        </div>
        {demo && (
          <p className="mt-3 text-xs text-gray-500">No sign-up needed: the shared demo uses sample data, may be reset at any time, and is not for private information.</p>
        )}
        <p className="mt-5 text-sm text-gray-600">
          Bake cakes? Try the{' '}
          <Link to="/cake-price-calculator" className="font-semibold text-green-dark underline">free cake price calculator</Link>,
          no account needed.
        </p>
        <ul className="mt-6 flex flex-wrap gap-2 justify-center" aria-label="Who it’s for">
          {WHO.map(w => (
            <li key={w} className="bg-sage text-green-dark text-sm font-medium px-3.5 py-1.5 rounded-full">{w}</li>
          ))}
        </ul>
      </section>

      {/* What it does */}
      <section className="max-w-5xl mx-auto px-4 pb-12" aria-labelledby="what-it-does">
        <div className="grid gap-8 md:grid-cols-2 items-center">
          <div>
            <div className={EYEBROW}>Made for the work</div>
            <h2 id="what-it-does" className="font-display text-2xl sm:text-3xl font-semibold mt-1 mb-4 text-green-dark">What it does</h2>
            <ul>
              {HIGHLIGHTS.map(([title, body]) => (
                <li key={title} className="relative pl-7 py-2.5 border-b border-gray-200 last:border-0">
                  <span className="absolute left-0 top-2.5 font-bold text-herb" aria-hidden="true">✓</span>
                  <span className="font-semibold text-sm">{title}.</span>{' '}
                  <span className="text-sm text-gray-500">{body}</span>
                </li>
              ))}
            </ul>
          </div>
          <figure className="bg-white rounded-2xl shadow-card p-5">
            <div aria-hidden="true">
              <div className="flex justify-between items-center gap-3 py-2.5 border-b border-gray-100 text-sm">
                <span className="font-semibold text-green-dark">Thursday · A sample family</span>
                <span className="text-xs font-semibold px-2.5 py-0.5 rounded-full bg-sage text-green-dark">Confirmed</span>
              </div>
              {SAMPLE_DISHES.map(([dish, time]) => (
                <div key={dish} className="flex justify-between gap-3 py-2.5 border-b border-gray-100 text-sm">
                  <span>{dish}</span><span className="text-gray-500">{time}</span>
                </div>
              ))}
              <div className="flex justify-between gap-3 py-2.5 border-b border-gray-100 text-sm">
                <span>Allergies on file</span><span className="text-gray-500">Tree nuts</span>
              </div>
              <div className="flex justify-between gap-3 py-2.5 text-sm">
                <span>Grocery list</span><span className="font-semibold text-green-dark">1 list, sorted by aisle</span>
              </div>
            </div>
            <figcaption className="mt-3 text-xs text-gray-500">An example cook day with made-up dishes.</figcaption>
          </figure>
        </div>
        {inviteOnly && (
          <p className="mt-6 text-sm text-gray-600 text-center leading-relaxed">
            Accounts on this server are by invite for now. If you cook weekly for families, honest feedback is welcome.
          </p>
        )}
      </section>

      {/* How it works */}
      <section className="max-w-4xl mx-auto px-4 pb-12" aria-labelledby="how-it-works">
        <div className={`${EYEBROW} text-center`}>How it works</div>
        <h2 id="how-it-works" className="font-display text-2xl font-semibold text-center mt-1 mb-6 text-green-dark">Set up your kitchen office</h2>
        <ol className="grid gap-3 sm:grid-cols-3">
          {STEPS.map(([title, body], i) => (
            <li key={title} className="card flex gap-3 items-start">
              <span className="shrink-0 w-8 h-8 rounded-full bg-sage text-green-dark font-bold flex items-center justify-center">{i + 1}</span>
              <div>
                <div className="font-semibold text-sm">{title}</div>
                <div className="text-xs text-gray-500 mt-0.5">{body}</div>
              </div>
            </li>
          ))}
        </ol>
      </section>

      {/* Features */}
      <section className="max-w-5xl mx-auto px-4 pb-16">
        <div className={`${EYEBROW} text-center`}>Features</div>
        <h2 className="font-display text-2xl font-semibold text-center mt-1 mb-8 text-green-dark">Everything between a new inquiry and a paid invoice</h2>
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {FEATURES.map(f => (
            <div key={f.title} className="card">
              <div className="text-2xl mb-2" aria-hidden="true">{f.icon}</div>
              <div className="font-semibold text-sm mb-1">{f.title}</div>
              <p className="text-xs text-gray-500 leading-relaxed">{f.body}</p>
            </div>
          ))}
        </div>
      </section>

      {/* Closing CTA */}
      <section className="bg-green-dark text-white">
        <div className="max-w-3xl mx-auto px-4 py-12 text-center">
          <h2 className="font-display text-2xl sm:text-3xl font-semibold">Run your chef business from one app</h2>
          <p className="mt-3 text-sage/90 text-sm">Your account and data belong to this server. Run Menustead yourself with the self-hosting guide.</p>
          <div className="mt-6 flex flex-col sm:flex-row gap-3 justify-center">
            {signupOpen && (
              <Link to="/signup" className="inline-block px-7 py-3.5 rounded-xl bg-white text-green-dark font-semibold">
                Create an account on this server
              </Link>
            )}
            <Link to="/login" className="inline-block px-7 py-3.5 rounded-xl border border-white/40 text-white font-semibold">
              Sign in
            </Link>
          </div>
        </div>
      </section>
      </main>

      <footer className="text-center text-xs text-gray-400 py-6 px-4">
        <div className="flex flex-wrap justify-center gap-x-5 gap-y-2 mb-3">
          <a href={APP_REPO_URL} target="_blank" rel="noopener noreferrer" className="underline decoration-dotted">Source code</a>
          <a href={SELF_HOSTING_URL} target="_blank" rel="noopener noreferrer" className="underline decoration-dotted">Self-hosting guide</a>
          <a href={FEEDBACK_URL} target="_blank" rel="noopener noreferrer" className="underline decoration-dotted">Give feedback</a>
          <Link to="/cake-price-calculator" className="underline decoration-dotted">Free cake price calculator</Link>
          <a href={DATA_URL} target="_blank" rel="noopener noreferrer" className="underline decoration-dotted">Your data and privacy</a>
        </div>
        <div>{APP_NAME} by <a href={APP_REPO_URL} target="_blank" rel="noopener noreferrer" className="underline decoration-dotted">{APP_AUTHOR}</a></div>
        <div className="mt-2">Source-available under <a href={`${APP_REPO_URL}/blob/main/LICENSE`} target="_blank" rel="noopener noreferrer" className="underline decoration-dotted">PolyForm Shield 1.0.0</a> (not an OSI-approved open-source license).</div>
      </footer>
    </div>
  );
}
