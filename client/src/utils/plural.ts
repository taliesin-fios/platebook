// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

/** "1 dish", "2 dishes", "0 dishes": a count with the right noun form. */
export function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** "1 dish" / "3 dishes", the most common count in the app. */
export const dishes = (count: number | null | undefined): string => plural(count || 0, 'dish', 'dishes');
