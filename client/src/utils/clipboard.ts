// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

/** The parts of `navigator.clipboard` this uses. */
export interface ClipboardLike {
  write?: (items: ClipboardItem[]) => Promise<void>;
  writeText?: (text: string) => Promise<void>;
}

/** What copying text that is still loading needs from the browser. */
export interface ClipboardEnv {
  clipboard?: ClipboardLike;
  ClipboardItem?: typeof ClipboardItem;
}

/** The browser's own clipboard, where there is one. */
export function browserClipboardEnv(): ClipboardEnv {
  return {
    clipboard: typeof navigator !== 'undefined' ? navigator.clipboard : undefined,
    ClipboardItem: typeof ClipboardItem !== 'undefined' ? ClipboardItem : undefined,
  };
}

/**
 * How text that is still loading gets copied:
 *
 * - `write`: `clipboard.write` with a ClipboardItem holding a promise of the
 *   text. Safari (iPhone included) only copies inside the tap itself, so the
 *   write has to start before the text has loaded; the item waits for it.
 * - `writeText`: the text once it has loaded (browsers without ClipboardItem).
 * - `none`: no clipboard; the caller shows the text to copy by hand.
 */
export type CopyMethod = 'write' | 'writeText' | 'none';

export function copyMethod(env: ClipboardEnv): CopyMethod {
  if (env.ClipboardItem && typeof env.clipboard?.write === 'function') return 'write';
  if (typeof env.clipboard?.writeText === 'function') return 'writeText';
  return 'none';
}

/**
 * Starts copying `text` straight away, in the same tick, so it still counts
 * as part of the tap that asked for it. Call it synchronously from the event
 * handler, before any `await`. `done` settles once the text is on the
 * clipboard, and rejects when the text didn't load or the browser refused.
 */
export function startCopy(text: Promise<string>, env: ClipboardEnv = browserClipboardEnv()): { method: CopyMethod; done: Promise<void> } {
  const method = copyMethod(env);
  let done: Promise<void>;
  try {
    if (method === 'write') {
      const blob = text.then(t => new Blob([t], { type: 'text/plain' }));
      // The browser reads the promise; a failed load is reported through `done`.
      blob.catch(() => {});
      done = env.clipboard!.write!([new env.ClipboardItem!({ 'text/plain': blob })]);
    } else if (method === 'writeText') {
      done = text.then(t => env.clipboard!.writeText!(t));
    } else {
      done = Promise.reject(new Error('no clipboard'));
    }
  } catch (err) {
    done = Promise.reject(err);
  }
  // Callers await it later; don't report it as unhandled meanwhile.
  done.catch(() => {});
  return { method, done };
}
