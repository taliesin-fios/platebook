// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { type CakeCalcState, STARTING_STATE, parseSavedState } from './cakeCalculatorState';

/**
 * Where the free cake calculator keeps what's typed: this browser only
 * (localStorage). The home page's short version uses it to hand its numbers
 * to the full one. Browsers can refuse storage (private windows, blocked site
 * data): then nothing is remembered and the calculator still works.
 */
const STATE_KEY = 'platebook.cakeCalculator.v1';

export function readStored(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function writeStored(key: string, value: string) {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Nothing to do: it just won't be remembered.
  }
}

export const loadCake = (): CakeCalcState => parseSavedState(readStored(STATE_KEY));
export const saveCake = (state: CakeCalcState) => writeStored(STATE_KEY, JSON.stringify(state));

const same = (a: CakeCalcState, b: CakeCalcState) => JSON.stringify(a) === JSON.stringify(b);

/** Whether a cake other than `state` is saved here, so handing `state` over would replace it. */
export function wouldReplaceSavedCake(state: CakeCalcState): boolean {
  const saved = loadCake();
  return !same(saved, STARTING_STATE) && !same(saved, state);
}
