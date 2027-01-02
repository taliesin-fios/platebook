// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { APP_NAME, CONTACT_EMAIL, CONTACT_URL } from '../constants';
import { usePageMeta } from '../hooks/usePageMeta';
import SiteLayout from '../site/SiteLayout';

/**
 * Privacy and data, for visitors. It says what docs/DATA.md says, shorter and
 * with the product's name: change both together. It describes the software,
 * so it holds for any server that runs it.
 */

// The server sends these same tags for link previews: keep in step with
// PRIVACY in server-rs/src/page_meta.rs.
const TITLE = `Privacy and your data | ${APP_NAME}`;
const DESCRIPTION = 'What Menustead stores for private chefs, home bakers and their clients, who can see it, '
  + 'which outside services it uses, and how to export or delete it.';

export default function Privacy() {
  usePageMeta(TITLE, DESCRIPTION);
  return (
    <SiteLayout>
      <div className="site-w site-prose">
        <h1>Privacy and your data</h1>
        <p className="site-lead">
          A plain summary of what {APP_NAME} stores and who can see it. “Chef” here means any business with an
          account, home bakers included. “The server owner” is whoever runs the {APP_NAME} server you’re using.
        </p>

        <h2>Visiting this site</h2>
        <p>
          There are no advertising or analytics trackers. The sign-in, booking and invoice pages and the app itself load
          their fonts from Google Fonts, which sees your IP address when they do; the home page, the cake price
          calculator and this page don’t. What you type into the cake price calculator stays in your browser and
          isn’t sent to the server.
        </p>

        <h2>What’s stored for an account</h2>
        <ul>
          <li><b>The chef’s account:</b> email address, a one-way hash of the password, business details, booking policy, logo and settings.</li>
          <li><b>Clients:</b> names, contact details, address, household size, allergies, food preferences, kitchen notes and the chef’s private notes.</li>
          <li><b>Booking requests:</b> everything typed into a chef’s booking form, and whether the booking terms were accepted.</li>
          <li><b>Work records:</b> recipes, cook days, menus, grocery lists, quotes, invoices and payment records. Card details are never stored.</li>
          <li><b>Security records:</b> sign-in times, and counters against abuse that briefly hold IP addresses.</li>
        </ul>
        <p>
          Signing in sets one cookie. A signed-in chef’s browser also keeps a copy of the last few cook days they
          opened, and of today’s and tomorrow’s, so those work with no signal. Signing out deletes it.
        </p>

        <h2>Who can see it</h2>
        <ul>
          <li><b>The chef</b> sees only their own account. One chef can’t open another’s clients, cook days or invoices.</li>
          <li><b>A client</b> sees their own booking request and invoices through private links, and the PDFs the chef sends. Anyone who has one of those links can open it.</li>
          <li><b>Anyone</b> can see a chef’s public booking page: business and chef name, logo, location, website, services and booking policy. No client details are on it.</li>
          <li><b>The server owner</b> and their hosting provider can technically reach the database, its backups and the server logs.</li>
        </ul>

        <h2>Outside services</h2>
        <p>These are used only where they’re switched on:</p>
        <ul>
          <li><b>Email:</b> messages to clients go through the server owner’s email provider.</li>
          <li><b>Online payments:</b> clients pay on Stripe’s own page. {APP_NAME} never sees card numbers.</li>
          <li><b>AI features:</b> these need an AI key, added by the chef or the server owner. Pasted recipe text goes to the AI provider. Menu suggestions send the household’s type and size, allergies, food preferences and dietary notes, your recipe names, and your business name and location. They don’t send the client’s name or contact details, unless those are typed into the notes.</li>
        </ul>

        <h2 id="your-data">Your data: take it or delete it</h2>
        <ul>
          <li><b>Export:</b> a chef can download all of their data at any time, in Settings under Data Management.</li>
          <li><b>Delete:</b> deleting an account removes all of its data from the server at once. Copies can stay in database backups until those expire.</li>
          <li><b>Deleting one client</b> hides them from lists but keeps them with past cook days and invoices. Only deleting the whole account removes them completely.</li>
          <li><b>If you’re a client,</b> ask your chef first: they decide what to record about you and can correct it.</li>
        </ul>

        <h2>Questions</h2>
        <p>Email <a href={CONTACT_URL}>{CONTACT_EMAIL}</a>. Please leave out private details about clients.</p>
      </div>
    </SiteLayout>
  );
}
