// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import type { PlannerSection } from '../types';

/**
 * A quoted CSV field, like the server's `csv_field`
 * (server-rs/src/routes/costs.rs): quotes doubled, and a leading
 * = + - @ tab or CR prefixed with ' so a spreadsheet doesn't run it.
 */
export function csvField(v: string): string {
  const s = v.replace(/"/g, '""');
  return `"${/^[=+\-@\t\r]/.test(s) ? `'${s}` : s}"`;
}

/** The planner's ingredient list as CSV: one row per item. */
export function plannerCsv(sections: ReadonlyArray<PlannerSection>): string {
  const lines = ['Name,Quantity,Store Section,Dishes'];
  for (const sec of sections) {
    for (const item of sec.items) {
      lines.push([item.name, item.quantity, sec.section, item.source_dishes.join('; ')].map(csvField).join(','));
    }
  }
  return lines.join('\n');
}

/** `planner-YYYY-MM-DD.csv`, with `today` the account's date. */
export const plannerCsvFilename = (today: string): string => `planner-${today}.csv`;
