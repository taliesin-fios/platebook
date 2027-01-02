// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { describe, expect, it } from 'vitest';
import { copyMethod, startCopy, type ClipboardEnv } from './clipboard';

/** A stand-in ClipboardItem that keeps what it was given. */
class FakeItem {
  constructor(public readonly data: Record<string, Promise<Blob> | Blob | string>) {}
}

/** A clipboard that records what it was asked, and when. */
function fakeEnv({ write = true, writeText = true, item = true, refuse = false } = {}) {
  const calls: string[] = [];
  const written: string[] = [];
  const env: ClipboardEnv = {
    ClipboardItem: item ? FakeItem as unknown as typeof ClipboardItem : undefined,
    clipboard: {
      write: write ? (async (items: ClipboardItem[]) => {
        calls.push('write');
        const blob = await (items[0] as unknown as FakeItem).data['text/plain'];
        if (refuse) throw new Error('denied');
        written.push(await (blob as Blob).text());
      }) : undefined,
      writeText: writeText ? (async (text: string) => {
        calls.push('writeText');
        if (refuse) throw new Error('denied');
        written.push(text);
      }) : undefined,
    },
  };
  return { env, calls, written };
}

/** A promise of text, resolved by hand. */
function later() {
  let resolve!: (t: string) => void;
  let reject!: (e: Error) => void;
  const text = new Promise<string>((res, rej) => { resolve = res; reject = rej; });
  return { text, resolve, reject };
}

describe('copyMethod', () => {
  it('uses clipboard.write with a ClipboardItem where both exist (Safari, iPhone included)', () => {
    expect(copyMethod(fakeEnv().env)).toBe('write');
  });

  it('falls back to writeText without ClipboardItem or clipboard.write', () => {
    expect(copyMethod(fakeEnv({ item: false }).env)).toBe('writeText');
    expect(copyMethod(fakeEnv({ write: false }).env)).toBe('writeText');
  });

  it('is none without a clipboard', () => {
    expect(copyMethod({})).toBe('none');
    expect(copyMethod(fakeEnv({ write: false, writeText: false }).env)).toBe('none');
  });
});

describe('startCopy', () => {
  it('calls clipboard.write in the same tick, before the text has loaded', async () => {
    const { env, calls, written } = fakeEnv();
    const { text, resolve } = later();
    const copy = startCopy(text, env);
    expect(copy.method).toBe('write');
    // Synchronously, inside the tap: Safari refuses a write that starts later.
    expect(calls).toEqual(['write']);
    resolve('Hi Maria,');
    await copy.done;
    expect(written).toEqual(['Hi Maria,']);
  });

  it('writes the text once loaded where only writeText exists', async () => {
    const { env, calls, written } = fakeEnv({ item: false });
    const { text, resolve } = later();
    const copy = startCopy(text, env);
    expect(copy.method).toBe('writeText');
    expect(calls).toEqual([]);
    resolve('Hi Maria,');
    await copy.done;
    expect(calls).toEqual(['writeText']);
    expect(written).toEqual(['Hi Maria,']);
  });

  it('rejects when the browser refuses, or there is no clipboard, so the caller can fall back', async () => {
    const refused = startCopy(Promise.resolve('x'), fakeEnv({ refuse: true }).env);
    await expect(refused.done).rejects.toThrow('denied');
    const none = startCopy(Promise.resolve('x'), {});
    expect(none.method).toBe('none');
    await expect(none.done).rejects.toThrow('no clipboard');
  });

  it('rejects when the text fails to load', async () => {
    const { env, written } = fakeEnv();
    const { text, reject } = later();
    const copy = startCopy(text, env);
    reject(new Error('offline'));
    await expect(copy.done).rejects.toThrow('offline');
    expect(written).toEqual([]);
  });
});
