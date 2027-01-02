// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

/**
 * Server-rendered PDFs (meal plan, grocery list, cook-day sheet, planner,
 * invoice): the API renders them with Typst (GET …/pdf, see
 * server-rs/src/pdf). Also server CSV exports, downloaded the same way.
 */

/**
 * Fetches a file the server makes (a PDF, a CSV export); throws with the
 * API's error message (e.g. the export limit's) on failure, or when the
 * answer isn't `type`.
 */
export async function fetchServerFile(url: string, type: string, what: string): Promise<Blob> {
  const res = await fetch(url);
  if (!res.ok) {
    const body: { error?: string } = await res.json().catch(() => ({}));
    throw new Error(body.error || `${what} request failed (${res.status})`);
  }
  const blob = await res.blob();
  // A Blob's type keeps parameters such as "; charset=utf-8".
  if (blob.type.split(';')[0].trim() !== type) throw new Error(`The server did not return a ${what}`);
  return blob;
}

/** Fetches a server PDF; throws with the API's error message on failure. */
export async function fetchServerPdf(url: string): Promise<Blob> {
  return fetchServerFile(url, 'application/pdf', 'PDF');
}

/** Saves a blob as a file download. */
export function saveBlob(blob: Blob, filename: string) {
  const href = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = href;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  // Let the browser start the download before the URL goes away.
  setTimeout(() => URL.revokeObjectURL(href), 10_000);
}

/** Downloads the server CSV at `url` as `filename`. */
export async function downloadServerCsv(url: string, filename: string) {
  saveBlob(await fetchServerFile(url, 'text/csv', 'CSV'), filename);
}

/** Downloads the server PDF at `url` as `filename`. */
export async function downloadServerPdf(url: string, filename: string) {
  saveBlob(await fetchServerPdf(url), filename);
}

const slug = (name: string | null | undefined) =>
  name?.replace(/\s+/g, '-').toLowerCase() || 'client';

/** Download filenames. */
export const pdfFilename = {
  mealPlan: (s: { client_name?: string | null; session_date?: string | null }) =>
    `meal-plan-${slug(s.client_name)}-${s.session_date || 'session'}.pdf`,
  grocery: (s: { client_name?: string | null; session_date?: string | null }) =>
    `grocery-${slug(s.client_name)}-${s.session_date || 'session'}.pdf`,
  /** Like the server's `docs::cook_day_filename`: ASCII letters, digits and dashes, the name cut short. */
  cookDay: (s: { client_name?: string | null; session_date?: string | null }) => {
    const short = (s.client_name ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+/, '')
      .slice(0, 24).replace(/-+$/, '');
    const date = /^\d{4}-\d{2}-\d{2}/.test(s.session_date ?? '') ? (s.session_date as string).slice(0, 10) : 'undated';
    return `cook-day-${date}-${short || 'client'}.pdf`;
  },
  planner: (date: string) => `planner-${date}.pdf`,
  invoice: (invoiceNumber: string) => `invoice-${invoiceNumber}.pdf`,
};
