// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { describe, expect, it } from 'vitest';
import type { PlannerItem } from '../types';
import { csvField, plannerCsv, plannerCsvFilename } from './plannerCsv';

const item = (over: Partial<PlannerItem>): PlannerItem => ({
  name: 'Onion', quantity: '2', amount: 2, unit: '', store_section: 'Produce', source_dishes: ['Soup'],
  multi_source: false, ...over,
});

describe('plannerCsv', () => {
  it('writes one quoted row per item under a header', () => {
    expect(plannerCsv([
      { section: 'Produce', items: [item({}), item({ name: 'Garlic', quantity: '3 cloves', source_dishes: ['Soup', 'Stew'] })] },
      { section: 'Dairy', items: [item({ name: 'Butter', quantity: '1/2 cup', source_dishes: ['Stew'] })] },
    ])).toBe([
      'Name,Quantity,Store Section,Dishes',
      '"Onion","2","Produce","Soup"',
      '"Garlic","3 cloves","Produce","Soup; Stew"',
      '"Butter","1/2 cup","Dairy","Stew"',
    ].join('\n'));
  });

  it('doubles quotes in every field and defuses formulas', () => {
    expect(csvField('12" pan')).toBe('"12"" pan"');
    expect(csvField('=SUM(A1)')).toBe('"\'=SUM(A1)"');
    expect(csvField('@cmd')).toBe('"\'@cmd"');
    expect(plannerCsv([{ section: 'Bake "shop"', items: [item({ name: '"Good" flour', source_dishes: ['+Pie'] })] }]))
      .toContain('"""Good"" flour","2","Bake ""shop""","\'+Pie"');
  });
});

describe('plannerCsvFilename', () => {
  it('names the file by the given date', () => {
    expect(plannerCsvFilename('2026-12-31')).toBe('planner-2026-12-31.csv');
  });
});
