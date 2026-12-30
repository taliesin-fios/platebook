// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { CATEGORY_BAR_COLORS } from '../constants';
import type { SessionDish } from '../types';

export interface TimelineStep {
  time: number;
  label: string;
  type: 'setup' | 'prep' | 'cook' | 'label' | 'cleanup';
  dish?: string;
  color?: string;
}

/** The dish fields the timeline reads (a saved offline copy has just these). */
export type TimelineDish = Pick<SessionDish, 'name' | 'category' | 'prep_time_min' | 'cook_time_min'>;

/** The session page's prep timeline: longest cook first, with oven overlaps flagged. */
export function generateTimeline(dishes: readonly TimelineDish[]): { steps: TimelineStep[]; ovenConflicts: string[] } {
  if (!dishes || dishes.length === 0) return { steps: [], ovenConflicts: [] };
  const sorted = [...dishes].sort((a, b) => (b.cook_time_min || 0) - (a.cook_time_min || 0));
  const steps: TimelineStep[] = [{ time: 0, label: 'Setup: review kitchen, organize stations, check pantry, preheat oven', type: 'setup' }];
  let cursor = 15;
  const ovenConflicts: string[] = [];
  const activeWindows: Array<{ start: number; end: number; name: string }> = [];

  for (const dish of sorted) {
    const prep = dish.prep_time_min || 0;
    const cook = dish.cook_time_min || 0;
    const cookStart = cursor + prep;
    const cookEnd = cookStart + cook;

    // Check oven conflict
    for (const w of activeWindows) {
      if (cookStart < w.end && cookEnd > w.start) {
        ovenConflicts.push(`${dish.name} and ${w.name} overlap. Stagger start or use two racks.`);
      }
    }
    activeWindows.push({ start: cookStart, end: cookEnd, name: dish.name });

    const hStart = Math.floor(cursor / 60);
    const mStart = cursor % 60;
    steps.push({
      time: cursor,
      label: `${hStart}:${String(mStart).padStart(2, '0')} — Begin ${dish.name} prep (${prep} min active)`,
      type: 'prep',
      dish: dish.name,
      color: CATEGORY_BAR_COLORS[dish.category ?? ''] || '#6b7280',
    });
    steps.push({
      time: cookStart,
      label: `${Math.floor(cookStart / 60)}:${String(cookStart % 60).padStart(2, '0')} — ${dish.name} in oven/stovetop (${cook} min passive)`,
      type: 'cook',
      dish: dish.name,
    });
    cursor = cookStart;
  }

  const lastEnd = Math.max(...sorted.map(d => (d.prep_time_min || 0) + (d.cook_time_min || 0))) + 15;
  steps.push({
    time: lastEnd,
    label: `${Math.floor(lastEnd / 60)}:${String(lastEnd % 60).padStart(2, '0')} — Begin labeling and portioning as dishes finish`,
    type: 'label',
  });
  steps.push({
    time: lastEnd + 15,
    label: `${Math.floor((lastEnd + 15) / 60)}:${String((lastEnd + 15) % 60).padStart(2, '0')} — Cleanup, pack containers, client handoff`,
    type: 'cleanup',
  });

  return { steps, ovenConflicts };
}
