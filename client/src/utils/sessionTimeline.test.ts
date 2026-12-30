// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { describe, expect, it } from 'vitest';
import { generateTimeline } from './sessionTimeline';

describe('generateTimeline', () => {
  it('is empty with no dishes', () => {
    expect(generateTimeline([])).toEqual({ steps: [], ovenConflicts: [] });
  });

  it('starts the longest cook first and flags oven overlaps', () => {
    const { steps, ovenConflicts } = generateTimeline([
      { name: 'Salad', category: 'Side', prep_time_min: 10, cook_time_min: 0 },
      { name: 'Roast', category: 'Main', prep_time_min: 20, cook_time_min: 90 },
    ]);
    expect(steps[0].type).toBe('setup');
    expect(steps[1].label).toBe('0:15 — Begin Roast prep (20 min active)');
    expect(steps[2].label).toBe('0:35 — Roast in oven/stovetop (90 min passive)');
    expect(steps.at(-1)?.type).toBe('cleanup');
    expect(ovenConflicts).toEqual(['Salad and Roast overlap. Stagger start or use two racks.']);
  });
});
