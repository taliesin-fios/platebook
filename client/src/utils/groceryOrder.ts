// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

/**
 * A store section's items in shopping order: what is still to buy first, what
 * is already ticked off after it. Each group keeps the order it came in, so
 * nothing else moves when one item is ticked. Returns a new array.
 */
export function sinkTicked<T extends { is_checked?: unknown }>(items: readonly T[]): T[] {
  return [...items.filter(i => !i.is_checked), ...items.filter(i => Boolean(i.is_checked))];
}

/** Store sections in walking order; anything else goes under Other. */
export const STORE_SECTION_ORDER = ['Produce', 'Meat & Seafood', 'Dairy & Eggs', 'Pantry & Dry Goods', 'Canned & Jarred', 'Herbs & Spices', 'Other'];

/** A grocery list grouped by store section, in `STORE_SECTION_ORDER`; empty sections are left out. */
export function groupByStoreSection<T extends { store_section: string }>(items: readonly T[]): Record<string, T[]> {
  const grouped = STORE_SECTION_ORDER.reduce<Record<string, T[]>>((acc, section) => {
    const inSection = items.filter(i => i.store_section === section);
    if (inSection.length > 0) acc[section] = inSection;
    return acc;
  }, {});
  const otherItems = items.filter(i => !STORE_SECTION_ORDER.includes(i.store_section));
  if (otherItems.length > 0) grouped['Other'] = [...(grouped['Other'] || []), ...otherItems];
  return grouped;
}
