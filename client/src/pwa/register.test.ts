// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { describe, expect, it } from 'vitest';
import { SW_CACHE_PREFIX, createUpdater, type ContainerLike, type RegistrationLike, type WorkerLike } from './register';
import { CACHE_PREFIX } from '../sw/routing';

/** A fake ServiceWorker: records messages, fires statechange on demand. */
class FakeWorker implements WorkerLike {
  state = 'installed';
  messages: unknown[] = [];
  private listeners: (() => void)[] = [];
  postMessage(message: unknown) { this.messages.push(message); }
  addEventListener(_type: 'statechange', listener: () => void) { this.listeners.push(listener); }
  get listening() { return this.listeners.length; }
  setState(state: string) {
    this.state = state;
    for (const l of this.listeners) l();
  }
}

class FakeRegistration implements RegistrationLike {
  waiting: FakeWorker | null = null;
  installing: FakeWorker | null = null;
  updates = 0;
  private listeners: (() => void)[] = [];
  addEventListener(_type: 'updatefound', listener: () => void) { this.listeners.push(listener); }
  update() { this.updates += 1; return Promise.resolve(); }
  /** A new worker starts installing. */
  found(worker: FakeWorker) {
    worker.state = 'installing';
    this.installing = worker;
    for (const l of this.listeners) l();
  }
}

/** A fake navigator.serviceWorker for one tab. */
class FakeContainer implements ContainerLike {
  controller: FakeWorker | null;
  private listeners: (() => void)[] = [];
  constructor(controller: FakeWorker | null) { this.controller = controller; }
  addEventListener(_type: 'controllerchange', listener: () => void) { this.listeners.push(listener); }
  /** `worker` takes over this tab (skipWaiting + clients.claim). */
  takeOver(worker: FakeWorker) {
    this.controller = worker;
    for (const l of this.listeners) l();
  }
}

/** One tab running the old version, with a new one installed and waiting. */
function tab(opts: { controller?: FakeWorker | null; waiting?: FakeWorker | null; installing?: FakeWorker | null } = {}) {
  const container = new FakeContainer(opts.controller === undefined ? new FakeWorker() : opts.controller);
  const reg = new FakeRegistration();
  reg.waiting = opts.waiting ?? null;
  reg.installing = opts.installing ?? null;
  let reloads = 0;
  let notified = 0;
  const visible: (() => void)[] = [];
  const updater = createUpdater({
    container,
    reload: () => { reloads += 1; },
    onVisible: l => { visible.push(l); },
  }, () => { notified += 1; });
  updater.watch(reg);
  return {
    container, reg, updater,
    reloads: () => reloads,
    notified: () => notified,
    becomeVisible: () => { for (const l of visible) l(); },
  };
}

describe('the new-version banner', () => {
  it('shows for a waiting worker; Reload switches to it and reloads once it takes over', () => {
    const next = new FakeWorker();
    const t = tab({ waiting: next });
    expect(t.updater.isReady()).toBe(true);
    expect(t.notified()).toBe(1);

    t.updater.applyUpdate();
    expect(next.messages).toEqual([{ type: 'SKIP_WAITING' }]);
    expect(t.reloads()).toBe(0);

    next.setState('activated');
    t.container.takeOver(next);
    expect(t.reloads()).toBe(1);
    // Never twice, whatever fires again.
    t.container.takeOver(next);
    t.updater.applyUpdate();
    expect(t.reloads()).toBe(1);
    expect(next.messages).toHaveLength(1);
  });

  it('in a second tab, Reload still works after another tab switched to the new version', () => {
    const next = new FakeWorker();
    const a = tab({ waiting: next });
    const b = tab({ waiting: next });
    expect(b.updater.isReady()).toBe(true);

    // Tab A's Reload: the worker activates and takes over both tabs.
    a.updater.applyUpdate();
    next.setState('activated');
    a.container.takeOver(next);
    b.container.takeOver(next);
    expect(a.reloads()).toBe(1);
    // Tab B doesn't reload by itself (it may hold unsaved typing), but keeps
    // the banner: it still runs the old code.
    expect(b.reloads()).toBe(0);
    expect(b.updater.isReady()).toBe(true);

    // Tab B's Reload reloads straight away, with no message to a worker that's already active.
    b.updater.applyUpdate();
    expect(b.reloads()).toBe(1);
    expect(next.messages).toHaveLength(1);
  });

  it('reloads straight away when the waiting worker is already active, even before controllerchange', () => {
    const next = new FakeWorker();
    const t = tab({ waiting: next });
    next.setState('activated');
    t.updater.applyUpdate();
    expect(t.reloads()).toBe(1);
    expect(next.messages).toEqual([]);
  });

  it('reloads straight away when the waiting worker already runs this page', () => {
    const next = new FakeWorker();
    const t = tab({ waiting: next });
    t.container.controller = next;
    t.updater.applyUpdate();
    expect(t.reloads()).toBe(1);
  });

  it('reloads if the worker is replaced after Reload, instead of waiting forever', () => {
    const next = new FakeWorker();
    const t = tab({ waiting: next });
    t.updater.applyUpdate();
    next.setState('redundant');
    expect(t.reloads()).toBe(1);
  });

  it('Reload with nothing waiting just reloads', () => {
    const t = tab();
    expect(t.updater.isReady()).toBe(false);
    t.updater.applyUpdate();
    expect(t.reloads()).toBe(1);
  });

  it('is not an update on a first visit (no older worker), and never reloads then', () => {
    const first = new FakeWorker();
    const t = tab({ controller: null, waiting: first });
    expect(t.updater.isReady()).toBe(false);
    first.setState('activated');
    t.container.takeOver(first);
    expect(t.updater.isReady()).toBe(false);
    expect(t.reloads()).toBe(0);

    // A later deploy is one.
    const next = new FakeWorker();
    t.reg.found(next);
    next.setState('installed');
    expect(t.updater.isReady()).toBe(true);
  });

  it('shows once a deploy’s worker finishes installing, and checks for one when the tab comes back', () => {
    const t = tab();
    const next = new FakeWorker();
    t.reg.found(next);
    expect(t.updater.isReady()).toBe(false);
    next.setState('installed');
    expect(t.updater.isReady()).toBe(true);

    t.becomeVisible();
    expect(t.reg.updates).toBe(1);
  });

  it('shows for a worker that was already installing when register() resolved', () => {
    const next = new FakeWorker();
    next.state = 'installing';
    const t = tab({ installing: next });
    expect(t.updater.isReady()).toBe(false);
    next.setState('installed');
    expect(t.updater.isReady()).toBe(true);
    expect(t.notified()).toBe(1);

    // Its updatefound may still arrive afterwards: it is followed once, not twice.
    const later = new FakeWorker();
    later.state = 'installing';
    const u = tab({ installing: later });
    u.reg.found(later);
    expect(later.listening).toBe(1);
  });
});

describe('sign-out', () => {
  it('deletes the service worker’s own caches, by the name the worker gives them', () => {
    expect(SW_CACHE_PREFIX).toBe(CACHE_PREFIX);
  });
});
