// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import AccountantExport from './AccountantExport';

describe('AccountantExport', () => {
  const html = renderToStaticMarkup(<AccountantExport thisYear={2026} />);

  it('labels the year and month pickers, defaulting to the whole of this year', () => {
    expect(html).toContain('<label for="accountant-export-year"');
    expect(html).toContain('<label for="accountant-export-from"');
    expect(html).toContain('<label for="accountant-export-to"');
    expect(html).toContain('<option value="2026" selected="">2026</option>');
    expect(html).toContain('<option value="2017">2017</option>');
    expect(html).toContain('<option value="1" selected="">January</option>');
    expect(html).toContain('<option value="12" selected="">December</option>');
  });

  it('offers each file as its own download, described for screen readers', () => {
    for (const [file, label] of [
      ['income', 'Income (CSV)'], ['expenses', 'Expenses (CSV)'],
      ['mileage', 'Mileage log (CSV)'], ['quickbooks', 'QuickBooks bank upload (CSV)'],
    ]) {
      expect(html).toContain(label);
      expect(html).toContain(`aria-describedby="accountant-export-${file}-detail"`);
      expect(html).toContain(`id="accountant-export-${file}-detail"`);
    }
    expect(html).toContain('role="status"');
    expect(html).not.toContain('role="alert"');
  });

  it("explains the QuickBooks file's format and limits", () => {
    expect(html).toContain('Dates are day/month/year');
    expect(html).toContain('up to 1,000 lines per upload');
    expect(html).toContain('each payment will show twice');
  });
});
