// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { Link } from 'react-router';
import TryDemoButton from '../components/TryDemoButton';
import { APP_NAME, INVITE_REQUEST_URL } from '../constants';
import { useSignupStatus } from '../hooks/useSignupOpen';
import CakePreview from '../site/CakePreview';
import SiteLayout from '../site/SiteLayout';
import grocery480 from '../site/img/grocery-480.webp';
import grocery from '../site/img/grocery.webp';
import invoices480 from '../site/img/invoices-480.webp';
import invoices from '../site/img/invoices.webp';
import limits from '../site/img/limits.webp';
import pnl from '../site/img/pnl.webp';
import quote480 from '../site/img/quote-480.webp';
import quote from '../site/img/quote.webp';
import session from '../site/img/session.webp';

/**
 * The public home page. Every picture is a real screen of the app with the
 * demo's sample data, and the copy claims only what the code does today: when
 * a feature changes, change its words here too.
 *
 * Servers other than menustead.com show it as well, so the button and the
 * invite-only notes follow the server's own sign-up setting.
 */

// Hero phones: [480px file, 640px file, alt]. The side two repeat screens described further down.
const PHONES = [
  [quote480, quote, `An event quote in ${APP_NAME}: $55.00 per guest, $660.00 for 10 guests`],
  [grocery480, grocery, ''],
  [invoices480, invoices, ''],
] as const;

const FEATURES = [
  {
    title: 'Quote a dinner by the guest',
    body: `Enter guests, food cost for each course, your hours, extras and travel. ${APP_NAME} works out a price per guest, the total and the deposit. Download the quote as a PDF, then turn it into an invoice draft.`,
    src: quote, width: 640, height: 1387,
    alt: 'Event quote screen: $55.00 per guest, $660.00 total for 10 guests and a $165.00 deposit to book',
  },
  {
    title: 'See who has paid and who hasn’t',
    body: 'Make an invoice from a cook day or a quote and email it. Drafts, sent, paid and overdue are marked in one list. Ask for a booking deposit and record when it arrives.',
    src: invoices, width: 640, height: 1387,
    alt: 'Invoice list with draft, sent, paid and overdue invoices',
  },
  {
    title: 'Know what each job really earned',
    body: 'Record the fee and what the ingredients cost for each cook day and see the margin straight away. For cakes, work out ingredient costs from package prices.',
    src: session, width: 640, height: 575,
    alt: 'Cook day screen: $340.00 service fee, $144.00 ingredient cost, 57.6% gross margin',
  },
  {
    title: 'Profit and loss, with the driving counted',
    body: 'Paid invoices less ingredient costs, month by month. Add the miles for each job and your own rate per mile, and see what’s left. Export income, expenses and a mileage log for your accountant.',
    src: pnl, width: 720, height: 1113,
    alt: 'Profit and Loss for 2026: revenue, costs, mileage and net after mileage for each month',
  },
  {
    title: 'Keep an eye on California’s home kitchen limits',
    body: 'Optional. Counts meals a day, meals a week and yearly sales against the limits on a California home kitchen permit. It’s a guide: it doesn’t check legal compliance.',
    src: limits, width: 640, height: 776,
    alt: 'Home kitchen limits card: 18 of 30 meals today, 18 of 90 this week, $7,206 of $110,442 in 2026 sales',
  },
];

const WHO = [
  {
    title: 'Private chefs',
    body: 'You cook in clients’ homes, for weekly meal prep, dinner parties and events.',
    points: [
      'Allergies, preferences and kitchen notes for each household',
      'Menus scaled to the people you’re feeding',
      'One grocery list per cook day, sorted by store section',
    ],
  },
  {
    title: 'Home bakers',
    body: 'You sell custom cakes from your own kitchen and need a price you can stand behind.',
    points: [
      'Tiers, servings, batches, delivery and tax',
      'Your hours counted as a cost, not a favor',
      'A cake price becomes an invoice draft in one tap',
    ],
  },
];

interface Faq { q: string; a: string }
const FAQ_INVITE: Faq[] = [
  { q: 'What does it cost?', a: 'Nothing during the beta. There’s no paid plan today.' },
  { q: 'Why is it invite-only?', a: 'It’s an early beta, so new accounts open by invite. The cake price calculator is open to everyone, with no account.' },
];
const FAQ: Faq[] = [
  { q: 'Do I need to install anything?', a: `No, it runs in your phone’s browser. You can add it to your home screen, and the last few cook days you opened, with their grocery lists, still open when there’s no signal.` },
  { q: 'Can I take my data with me?', a: 'Yes. Export everything from Settings, or delete your account and its data there. Copies can stay in backups until those expire.' },
  { q: `Is ${APP_NAME} open source?`, a: `No, it’s source-available. You can read the code, change it and run it yourself under the PolyForm Shield license, which doesn’t allow using it to compete with ${APP_NAME}.` },
];

export default function Welcome() {
  const { open, demo, invite_only, loading, failed } = useSignupStatus();
  // Until the server answers, or if it doesn't, show what menustead.com shows:
  // its button then doesn't change under a visitor or offer a sign-up it refuses.
  const inviteOnly = loading || failed || invite_only;

  const cta = inviteOnly
    ? <a href={INVITE_REQUEST_URL} className="site-btn">Request an invite</a>
    : open
      ? <Link to="/signup" className="site-btn">Create an account</Link>
      : <Link to="/login" className="site-btn">Sign in</Link>;

  return (
    <SiteLayout>
      <section className="site-hero">
        <div className="site-w">
          <div>
            <h1>Run your home food business from your phone</h1>
            <p>Clients, menus, quotes, invoices and profit in one web app, for private chefs and home bakers.</p>
            {cta}
            {inviteOnly && <p className="site-note">Free during the invite-only beta.</p>}
          </div>
          <div className="site-phones">
            {PHONES.map(([small, large, alt], i) => (
              <div key={large}>
                <img src={small} srcSet={`${small} 480w, ${large} 640w`} sizes="(min-width: 1100px) 274px, 234px"
                  width={480} height={1040} alt={alt} fetchPriority={i === 0 ? 'high' : undefined} />
              </div>
            ))}
          </div>
        </div>
      </section>

      <section className="site-butter" aria-labelledby="calculator">
        <div className="site-w">
          <h2 id="calculator">What should that cake cost?</h2>
          <p>Try the free calculator. These are example numbers, so change any of them.</p>
          <CakePreview />
        </div>
      </section>

      <section aria-labelledby="features">
        <div className="site-w">
          <h2 id="features">From the first quote to the year’s profit</h2>
          {FEATURES.map(f => (
            <article key={f.title} className="site-feature">
              <div>
                <h3>{f.title}</h3>
                <p>{f.body}</p>
              </div>
              <div className="site-shot">
                <img src={f.src} width={f.width} height={f.height} alt={f.alt} loading="lazy" decoding="async" />
              </div>
            </article>
          ))}
          <p className="site-note site-center">Screens show sample data.</p>
          {demo && (
            <div className="site-demo">
              <p>Want to look around first? The demo is shared, uses sample data and resets regularly, so don’t put real details in it.</p>
              <TryDemoButton className="site-btn site-btn-quiet" />
            </div>
          )}
        </div>
      </section>

      <section className="site-light" aria-labelledby="who">
        <div className="site-w">
          <h2 id="who">Made for food made at home</h2>
          <div className="site-who">
            {WHO.map(w => (
              <div key={w.title}>
                <h3>{w.title}</h3>
                <p>{w.body}</p>
                <ul>{w.points.map(p => <li key={p}>{p}</li>)}</ul>
              </div>
            ))}
          </div>
        </div>
      </section>

      <section aria-labelledby="how">
        <div className="site-w">
          <h2 id="how">How it works</h2>
          <ol className="site-steps">
            {inviteOnly ? (
              <li><h3>Request an invite</h3><p>When there’s room, you get a one-time link to create your account.</p></li>
            ) : (
              <li><h3>Create your account</h3><p>All it takes is your business name, an email address and a password.</p></li>
            )}
            <li><h3>Set up your business</h3><p>Add your name, services, deposit and booking terms. Load starter recipes if you want them.</p></li>
            <li><h3>Take your first booking</h3><p>Share your booking link, plan the menu, shop from one list and send the invoice.</p></li>
          </ol>
        </div>
      </section>

      <section className="site-after" aria-labelledby="faq">
        <div className="site-w site-faq">
          <h2 id="faq">Questions</h2>
          <div>
            {[...(inviteOnly ? FAQ_INVITE : []), ...FAQ].map(({ q, a }) => (
              <details key={q}><summary>{q}</summary><p>{a}</p></details>
            ))}
            <details>
              <summary>Who can see my clients’ details?</summary>
              <p>
                Each business’s data is kept apart, so other chefs can’t open yours. Whoever runs the server can
                technically reach the database. There are no advertising or analytics trackers.{' '}
                <Link to="/privacy">Read what’s stored and who can see it</Link>.
              </p>
            </details>
          </div>
        </div>
      </section>

      <section className="site-green" aria-labelledby="start">
        <div className="site-w">
          <h2 id="start">Bring your next booking</h2>
          <p>{inviteOnly ? 'Tell us what you cook and we’ll send an invite when there’s room.' : 'Your clients, menus, quotes and invoices in one place.'}</p>
          {cta}
        </div>
      </section>
    </SiteLayout>
  );
}
