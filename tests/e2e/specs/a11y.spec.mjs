// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

/**
 * Accessibility at phone width: axe-core (WCAG 2.0/2.1 A and AA rules) on
 * every main page and dialog, plus the keyboard checks axe can't make
 * (focus moves into a dialog, Tab stays in it, Escape closes it, and focus
 * goes back to the button that opened it).
 */
import AxeBuilder from '@axe-core/playwright';
import { test, expect, expectNoSidewaysScroll, watchErrors } from './fixtures.mjs';

const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'best-practice'];

/** Runs axe on the page (or one part of it) and fails softly with a readable list. */
async function expectAccessible(page, label, include) {
  // Let entry animations finish so colours are measured at rest.
  await page.waitForLoadState('networkidle');
  await page.waitForTimeout(350);
  // preload: false keeps axe from fetching the (cross-origin) font stylesheet,
  // which the app's CSP blocks and would log as a console error.
  // (.options() replaces the tag filter too, so the tags go in runOnly here.)
  let builder = new AxeBuilder({ page }).options({ preload: false, runOnly: { type: 'tag', values: TAGS } });
  if (include) builder = builder.include(include);
  const { violations } = await builder.analyze();
  const report = violations.map((v) => `${v.id} (${v.impact}): ${v.help}\n${
    v.nodes.slice(0, 6).map((n) => `    ${n.target.join(' ')}  ${n.failureSummary?.split('\n').slice(1, 2).join(' ') ?? ''}`).join('\n')}`);
  expect.soft(report, `${label}: axe violations\n${report.join('\n')}`).toEqual([]);
}

async function seed(chef) {
  const client = await chef.api('POST', '/api/clients', {
    name: 'Rivera Household', email: 'rivera@example.test', phone: '555-0100',
    allergens: ['Peanuts'], serving_size: 4,
  });
  expect(client.status, JSON.stringify(client.body)).toBe(201);
  const recipe = await chef.api('POST', '/api/recipes', {
    name: 'Harvest Stew', servings_base: 4, category: 'Soups',
    ingredients: [{ name: 'carrots', qty_4_serving: '2 cups' }],
    instructions: 'Simmer everything for an hour.',
  });
  expect(recipe.status, JSON.stringify(recipe.body)).toBe(201);
  const session = await chef.api('POST', '/api/sessions', {
    client_id: client.body.id, session_date: '2026-12-20', service_fee: 240, ingredient_cost: 60,
    recipe_ids: [recipe.body.id],
  });
  expect(session.status, JSON.stringify(session.body)).toBe(201);
  const invoice = await chef.api('POST', `/api/invoices/from-session/${session.body.id}`, {});
  expect(invoice.status, JSON.stringify(invoice.body)).toBeLessThan(300);
  const template = await chef.api('POST', '/api/templates', {
    name: 'Family Week', description: 'Five dinners', recipe_ids: [recipe.body.id],
  });
  expect(template.status, JSON.stringify(template.body)).toBe(201);
  return { client: client.body, recipe: recipe.body, session: session.body, invoice: invoice.body };
}

test('signed-out pages pass axe', async ({ page }) => {
  for (const path of ['/welcome', '/privacy', '/login', '/signup', '/forgot']) {
    await test.step(path, async () => {
      await page.goto(path);
      await expectAccessible(page, path);
    });
  }
});

test('the chef\'s pages pass axe', async ({ page, chef }) => {
  const errors = watchErrors(page);
  const { client, recipe, session, invoice } = await seed(chef);
  const paths = [
    '/', '/clients', `/clients/${client.id}`, '/clients/new', `/clients/${client.id}/edit`,
    '/recipes', `/recipes/${recipe.id}`, '/recipes/new', `/recipes/${recipe.id}/edit`, '/recipes/import',
    '/sessions', '/sessions/new', `/sessions/${session.id}`,
    '/invoices', '/invoices/new', `/invoices/${invoice.id}`,
    '/calendar', '/planner', '/settings', '/templates', '/intake', '/costs', '/pricing/cake', '/guide',
  ];
  for (const path of paths) {
    await test.step(path, async () => {
      await page.goto(path);
      await expect(page.locator('main').first()).toBeVisible();
      await expectAccessible(page, path);
    });
  }
  expect(errors).toEqual([]);
});

test('the session wizard passes axe on every step', async ({ page, chef }) => {
  const { client } = await seed(chef);
  await page.goto('/sessions/new');
  await expectAccessible(page, 'wizard: client');
  await page.getByLabel('Client').selectOption(String(client.id));
  await page.getByRole('button', { name: 'Next →' }).click();
  await expectAccessible(page, 'wizard: date');
  await page.getByLabel(/^Date/).fill('2026-12-21');
  await page.getByRole('button', { name: 'Next →' }).click();
  await expectAccessible(page, 'wizard: menu');
  await page.getByRole('switch', { name: 'Hide allergen conflicts' }).click();
  await page.getByRole('checkbox', { name: /Harvest Stew/ }).click();
  await page.getByRole('button', { name: /Next →/ }).click();
  await expectAccessible(page, 'wizard: costs');
  await page.getByRole('button', { name: 'Next →' }).click();
  await expectAccessible(page, 'wizard: review');
});

test('dialogs pass axe', async ({ page, chef }) => {
  const { client, session } = await seed(chef);

  await test.step('confirm delete (client)', async () => {
    await page.goto(`/clients/${client.id}`);
    await page.getByRole('button', { name: 'Delete client' }).click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await expectAccessible(page, 'client delete dialog');
  });
  await test.step('template editor', async () => {
    await page.goto('/templates');
    await page.getByRole('button', { name: 'Edit Family Week' }).click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await expectAccessible(page, 'template dialog');
  });
  await test.step('repeat session', async () => {
    await page.goto(`/sessions/${session.id}`);
    await page.getByRole('button', { name: /Repeat/ }).click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await expectAccessible(page, 'repeat dialog');
  });
  await test.step('container notice', async () => {
    await page.goto(`/clients/${client.id}/edit`);
    await page.getByRole('button', { name: /Kitchen Info/ }).click();
    await page.getByRole('group', { name: 'Client Provides Containers' }).getByRole('button', { name: 'No' }).click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await expectAccessible(page, 'container dialog');
  });
});

test('public booking form, intake admin and the client\'s invoice page pass axe', async ({ page, chef, browser }) => {
  const { session } = await seed(chef);
  const inv = await chef.api('POST', `/api/invoices/from-session/${session.id}`, {});
  const link = await chef.api('GET', `/api/invoices/${inv.body.id}/client-link`);
  const url = new URL(link.body.url || link.body.link);

  const visitor = await browser.newContext({ viewport: { width: 375, height: 812 }, timezoneId: 'America/New_York' });
  const vp = await visitor.newPage();
  await vp.route('**/api/**', (r) => r.continue({ headers: { ...r.request().headers(), 'x-forwarded-for': '10.89.0.1' } }));
  await vp.goto(`/book/${chef.slug}`);
  await expect(vp.getByLabel(/Full Name/)).toBeVisible();
  await expectAccessible(vp, 'booking form');
  await vp.getByLabel(/Full Name/).fill('Nakamura Family');
  await vp.getByLabel(/^Email/).fill('nakamura@example.test');
  await vp.getByLabel('Adults').fill('2');
  const terms = vp.getByRole('checkbox').last();
  if (await terms.count()) await terms.check();
  await vp.getByRole('button', { name: /Send Booking Request/ }).click();
  await expect(vp.getByText(/has received your request/)).toBeVisible();
  await expectAccessible(vp, 'booking sent');

  await vp.goto(url.pathname + url.search);
  await expect(vp.getByText('Rivera Household').first()).toBeVisible();
  await expectAccessible(vp, 'public invoice');
  await visitor.close();

  await page.goto('/intake');
  await page.getByText('Nakamura Family').first().click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await expectAccessible(page, 'intake dialog');
});

/** The focused element's tag, name and whether a focus ring is drawn. */
const focused = (page) => page.evaluate(() => {
  const el = document.activeElement;
  if (!el || el === document.body) return null;
  const cs = getComputedStyle(el);
  const ring = (cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) > 0)
    || (cs.boxShadow && cs.boxShadow !== 'none');
  return {
    tag: el.tagName.toLowerCase(),
    name: (el.getAttribute('aria-label') || el.textContent || el.getAttribute('name') || '').trim(),
    inDialog: !!el.closest('[role="dialog"]'),
    ring,
  };
});

test('a chef signs in, opens a client and cancels a delete with the keyboard only', async ({ page, chef, clientIp }) => {
  const errors = watchErrors(page);
  const client = await chef.api('POST', '/api/clients', { name: 'Keyboard Household', email: 'kb@example.test' });
  expect(client.status).toBe(201);
  await page.request.post('/api/auth/logout', { headers: { 'x-forwarded-for': clientIp } });

  // Sign in: Email has focus, Tab goes to Password, then on to the button.
  await page.goto('/login');
  await expect(page.getByLabel('Email')).toBeFocused();
  await page.keyboard.type(chef.email);
  await page.keyboard.press('Tab');
  await expect(page.getByLabel('Password')).toBeFocused();
  await page.keyboard.type(chef.password);
  let stop = null;
  for (let i = 0; i < 4 && stop?.tag !== 'button'; i++) {
    await page.keyboard.press('Tab');
    stop = await focused(page);
  }
  expect(stop?.tag).toBe('button');
  expect(stop?.ring, 'the focused sign-in button shows a focus ring').toBe(true);
  await page.keyboard.press('Enter');
  await page.waitForURL((u) => new URL(u).pathname === '/');

  // Open the client from the list by Tab + Enter.
  await page.goto('/clients');
  const card = page.getByRole('button', { name: /Keyboard Household/ }).first();
  await expect(card).toBeVisible();
  let reached = false;
  for (let i = 0; i < 40 && !reached; i++) {
    await page.keyboard.press('Tab');
    reached = await card.evaluate((el) => el === document.activeElement);
    if (!reached) {
      const f = await focused(page);
      if (f) expect(f.ring, `focus ring on ${f.tag} "${f.name}"`).toBe(true);
    }
  }
  expect(reached, 'the client card is reachable with Tab').toBe(true);
  expect((await focused(page)).ring).toBe(true);
  await page.keyboard.press('Enter');
  await page.waitForURL(/\/clients\/\d+$/);

  // The delete dialog: focus moves in, Tab stays in, Escape closes it and
  // focus goes back to the button that opened it.
  const trigger = page.getByRole('button', { name: 'Delete client' });
  await trigger.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog).toHaveAccessibleName(/Delete/);
  await expect.poll(async () => (await focused(page))?.inDialog, { message: 'focus moves into the dialog' }).toBe(true);
  for (let i = 0; i < 5; i++) {
    await page.keyboard.press('Tab');
    expect((await focused(page))?.inDialog, `Tab ${i + 1} stays in the dialog`).toBe(true);
  }
  await page.keyboard.press('Shift+Tab');
  expect((await focused(page))?.inDialog).toBe(true);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
  expect((await chef.api('GET', `/api/clients/${client.body.id}`)).status).toBe(200);
  expect(errors).toEqual([]);
});

test('every dialog closes on Escape and gives focus back to its button', async ({ page, chef }) => {
  const { client, session } = await seed(chef);
  const cases = [
    ['/templates', page.getByRole('button', { name: 'Edit Family Week' })],
    [`/sessions/${session.id}`, page.getByRole('button', { name: /Repeat/ })],
    [`/clients/${client.id}/edit`, null],
  ];
  for (const [path, trigger] of cases) {
    await test.step(path, async () => {
      await page.goto(path);
      let opener = trigger;
      if (!opener) {
        // The container notice opens from the "No" answer; its link reopens it.
        await page.getByRole('button', { name: /Kitchen Info/ }).click();
        const no = page.getByRole('group', { name: 'Client Provides Containers' }).getByRole('button', { name: 'No' });
        await no.click();
        await expect(page.getByRole('dialog')).toBeVisible();
        await page.keyboard.press('Escape');
        // Let this dialog finish closing (focus back on "No") before opening
        // the next, or both key presses land in one render.
        await expect(page.getByRole('dialog')).toHaveCount(0);
        await expect(no).toBeFocused();
        opener = page.getByRole('button', { name: /see details/ });
      }
      await opener.focus();
      await page.keyboard.press('Enter');
      await expect(page.getByRole('dialog')).toBeVisible();
      // The dialog paints before its focus effect runs: wait for focus, don't sample it.
      await expect.poll(async () => (await focused(page))?.inDialog, { message: 'focus moves into the dialog' }).toBe(true);
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await expect(opener).toBeFocused();
    });
  }
});

/** Font sizes (px) of the visible text fields that are under 16px. */
const smallFields = (page) => page.evaluate(() => Array.from(
  document.querySelectorAll('input:not([type=checkbox]):not([type=radio]):not([type=hidden]):not([type=file]), select, textarea'),
).filter((el) => el.offsetParent !== null)
  .map((el) => ({ field: el.id || el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.tagName, px: parseFloat(getComputedStyle(el).fontSize) }))
  .filter((f) => f.px < 16));

// Zoom is allowed, so iOS would zoom into any field under 16px when it's tapped.
test('text fields are at least 16px at phone width, so focusing one doesn\'t zoom the page', async ({ page, chef, browser }) => {
  const { recipe, invoice } = await seed(chef);
  const visitor = await browser.newContext({ viewport: { width: 375, height: 812 } });
  const vp = await visitor.newPage();
  await vp.route('**/api/**', (r) => r.continue({ headers: { ...r.request().headers(), 'x-forwarded-for': '10.89.0.2' } }));
  await vp.goto(`/book/${chef.slug}`);
  await expect(vp.getByLabel(/Full Name/)).toBeVisible();
  expect(await smallFields(vp), 'booking form').toEqual([]);
  await visitor.close();

  for (const path of [`/invoices/${invoice.id}`, `/recipes/${recipe.id}/edit`, '/planner', '/sessions', `/clients/new`]) {
    await test.step(path, async () => {
      await page.goto(path);
      await expect(page.locator('main').first()).toBeVisible();
      await page.waitForLoadState('networkidle');
      expect(await smallFields(page), path).toEqual([]);
    });
  }

  // At 16px the recipe editor's section picker has its own row, wide enough
  // for the longest section name.
  await page.goto(`/recipes/${recipe.id}/edit`);
  const section = page.getByLabel('Ingredient 1 store section');
  await section.selectOption('Pantry & Dry Goods');
  const room = await section.evaluate((s) => {
    const ctx = document.createElement('canvas').getContext('2d');
    const cs = getComputedStyle(s);
    ctx.font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
    // clientWidth includes the padding and the native arrow (about 24px).
    return s.clientWidth - 32 - ctx.measureText(s.value).width;
  });
  expect(room, 'the longest section name fits its picker').toBeGreaterThanOrEqual(0);
  await expectNoSidewaysScroll(page);
});

test('the bottom bar is links, and the current page is marked', async ({ page, chef }) => {
  await page.goto('/recipes');
  const nav = page.getByRole('navigation', { name: 'Main' }).first();
  await expect(nav.getByRole('link', { name: 'Recipes' })).toHaveAttribute('aria-current', 'page');
  await expect(nav.getByRole('link', { name: 'Clients' })).not.toHaveAttribute('aria-current', /.+/);
  await expect(nav.getByRole('link', { name: 'Clients' })).toHaveAttribute('href', '/clients');
  await nav.getByRole('link', { name: 'Clients' }).click();
  await page.waitForURL(/\/clients$/);
});

test('the Recipes add menu closes on Escape and gives focus back to its button', async ({ page, chef }) => {
  await page.goto('/recipes');
  const add = page.getByRole('button', { name: 'Add recipe' });
  await add.click();
  await expect(add).toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByRole('button', { name: 'Add Manually' })).toBeVisible();
  // Tab moves from the + button into the menu.
  await add.focus();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: /Menu Planner/ })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button', { name: 'Add Manually' })).toHaveCount(0);
  await expect(add).toHaveAttribute('aria-expanded', 'false');
  await expect(add).toBeFocused();
});

test('a toast is announced, and waits while the pointer or focus is on it', async ({ page, chef }) => {
  const recipe = await chef.api('POST', '/api/recipes', { name: 'Quince Tart', category: 'Desserts' });
  expect(recipe.status, JSON.stringify(recipe.body)).toBe(201);
  await page.goto(`/recipes/${recipe.body.id}`);
  await page.getByRole('button', { name: 'Delete recipe' }).click();
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  await page.waitForURL(/\/recipes$/);

  const toast = page.getByTestId('toast');
  await expect(toast).toContainText('Quince Tart deleted');
  // It sits in a live region, so screen readers read it out.
  await expect(page.locator('[aria-live="polite"]').filter({ has: toast })).toHaveCount(1);

  // The Undo toast shows for 6 seconds; with the pointer on it, it stays.
  await toast.hover();
  await page.waitForTimeout(7500);
  await expect(toast).toBeVisible();
  // Keyboard focus on Undo keeps it too, after the pointer leaves.
  await page.getByRole('button', { name: 'Undo' }).focus();
  await page.mouse.move(5, 5);
  await page.waitForTimeout(2500);
  await expect(toast).toBeVisible();
  // Once neither is on it, it goes, after the time it had left when the
  // pointer first reached it (nearly all of its 6 seconds here).
  await page.getByRole('button', { name: 'Add recipe' }).focus();
  await expect(toast).toHaveCount(0, { timeout: 9000 });
});
