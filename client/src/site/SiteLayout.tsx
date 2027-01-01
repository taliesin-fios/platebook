// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { type ReactNode, useEffect } from 'react';
import { Link, useLocation, useNavigationType } from 'react-router';
import { useAuth } from '../App';
import { APP_AUTHOR, APP_NAME, APP_REPO_URL, CONTACT_URL } from '../constants';
import './site.css';

/**
 * The public website's shell: header, skip link and footer, shared by the home
 * page, the free cake calculator and the privacy page. Everything under
 * `.site` takes the site's font and colours (`site.css`); the app's own pages
 * don't.
 */
interface SiteLayoutProps {
  children: ReactNode;
  /** The header's link on the right (Sign in, or back to the app for a signed-in chef, unless given). */
  action?: ReactNode;
  className?: string;
}

/** Opens a page at the top, or at its #section, when it's reached by a link inside the app. */
function useScrollOnOpen() {
  const { pathname, hash } = useLocation();
  const how = useNavigationType();
  useEffect(() => {
    const target = hash ? document.getElementById(hash.slice(1)) : null;
    if (target) target.scrollIntoView();
    else if (how === 'PUSH') window.scrollTo(0, 0);
  }, [pathname, hash, how]);
}

export default function SiteLayout({ children, action, className = '' }: SiteLayoutProps) {
  useScrollOnOpen();
  const { chef } = useAuth();
  return (
    <div className={`site ${className}`}>
      <a href="#main" className="site-skip">Skip to content</a>
      <header className="site-header">
        <div className="site-w">
          <Link to="/welcome" className="site-brand">{APP_NAME}</Link>
          {action ?? (chef ? <Link to="/">Open {APP_NAME}</Link> : <Link to="/login">Sign in</Link>)}
        </div>
      </header>
      <main id="main" tabIndex={-1}>{children}</main>
      <footer className="site-footer">
        <div className="site-w">
          <div className="site-brand">{APP_NAME}</div>
          <nav aria-label="Footer">
            <Link to="/cake-price-calculator">Cake price calculator</Link>
            <Link to="/privacy">Privacy</Link>
            <Link to="/privacy#your-data">Your data</Link>
            <a href={CONTACT_URL}>Contact</a>
            <a href={APP_REPO_URL}>Source code</a>
          </nav>
          <p>
            {APP_NAME} by <a href={APP_REPO_URL}>{APP_AUTHOR}</a>. Source-available under{' '}
            <a href={`${APP_REPO_URL}/blob/main/LICENSE`}>PolyForm Shield 1.0.0</a>, which is not an open-source license.
          </p>
        </div>
      </footer>
    </div>
  );
}
