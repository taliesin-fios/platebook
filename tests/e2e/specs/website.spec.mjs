// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

/**
 * The public website: home page, its short cake calculator, and the privacy
 * page, signed out, at phone width and on a desktop.
 */
import { test, expect, expectNoSidewaysScroll, watchErrors } from './fixtures.mjs';

/** menustead.com is invite-only; the test server's sign-up is open. */
const inviteOnly = (page) => page.route('**/api/auth/signup', (r) => r.fulfill({ json: { open: false, invite_only: true, demo: false } }));

test('a visitor reads the home page, prices a cake and takes the numbers to the full calculator', async ({ page }) => {
  await inviteOnly(page);
  const errors = watchErrors(page);
  const writes = [];
  const outside = [];
  page.on('request', (req) => { if (/^https?:/.test(req.url()) && new URL(req.url()).origin !== new URL(page.url()).origin && page.url() !== 'about:blank') outside.push(req.url()); });
  page.on('request', (req) => { if (req.method() !== 'GET') writes.push(`${req.method()} ${req.url()}`); });

  await page.goto('/');
  await page.waitForURL(/\/welcome$/);
  await expect(page).toHaveTitle('Menustead | Software for private chefs and home bakers');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Run your home food business from your phone');
  await expect(page.getByRole('link', { name: 'Request an invite' })).toHaveCount(2); // hero and the end of the page
  await expect(page.getByRole('link', { name: 'Request an invite' }).first()).toBeInViewport();
  await expectNoSidewaysScroll(page);

  const price = page.getByTestId('site-cake-price');
  await expect(price).toHaveText('$235.00');
  await page.getByRole('button', { name: 'Remove a tier' }).click();
  await expect(page.getByText('1 tier', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Remove a tier' })).toBeDisabled();
  await page.getByLabel('Your hours').fill('2');
  // 14 + 3.15 + 2 × 25 + 20 = $87.15; ÷ 0.7 = $124.50, up to the next $5.
  await expect(price).toHaveText('$125.00');
  await page.getByLabel('Ingredients').fill('lots');
  await expect(price).toHaveCount(0);
  await expect(page.getByLabel('Ingredients')).toHaveAttribute('aria-invalid', 'true');
  await expect(page.getByText('isn’t a number I can read')).toBeVisible();
  await page.getByLabel('Ingredients').fill('14');
  await expect(price).toHaveText('$125.00');

  await page.getByRole('link', { name: 'Open the full calculator' }).click();
  await page.waitForURL(/\/cake-price-calculator$/);
  await expect(page.getByTestId('cake-price')).toHaveText('$125.00');
  await expect(page.getByLabel('Your time hours')).toHaveValue('2');
  expect(await page.evaluate(() => window.scrollY)).toBe(0);

  expect(writes).toEqual([]);
  expect(outside, 'the website asks no other host for anything').toEqual([]);
  expect(errors).toEqual([]);
});

test('a cake already saved in the full calculator is replaced only if the visitor agrees', async ({ page }) => {
  await page.goto('/cake-price-calculator');
  await page.getByLabel('Cake batter cost').fill('9');
  await page.getByRole('link', { name: 'Menustead', exact: true }).first().click();
  await page.waitForURL(/\/welcome$/);

  // Untouched example: the saved cake opens, with no question.
  await page.getByRole('link', { name: 'Open the full calculator' }).click();
  await expect(page.getByLabel('Cake batter cost')).toHaveValue('9');

  await page.goBack();
  await page.getByLabel('Ingredients').fill('30');
  page.once('dialog', (d) => d.dismiss());
  await page.getByRole('link', { name: 'Open the full calculator' }).click();
  await expect(page.getByLabel('Cake batter cost')).toHaveValue('9');

  await page.goBack();
  await expect(page.getByLabel('Ingredients')).toHaveValue('30'); // still what they typed
  page.once('dialog', (d) => d.accept());
  await page.getByRole('link', { name: 'Open the full calculator' }).click();
  await expect(page.getByLabel('Ingredients cost')).toHaveValue('30');
});

test('the untouched example carries over too when nothing is saved', async ({ page }) => {
  await page.goto('/welcome');
  await page.getByRole('link', { name: 'Open the full calculator' }).click();
  await expect(page.getByTestId('cake-price')).toHaveText('$235.00');
});

test('the home page works by keyboard, and its pictures load', async ({ page }) => {
  await inviteOnly(page);
  await page.goto('/welcome');
  await expect(page.getByText('Free during the invite-only beta.')).toBeVisible();

  await page.keyboard.press('Tab');
  await expect(page.getByRole('link', { name: 'Skip to content' })).toBeFocused();
  await expect(page.getByRole('link', { name: 'Skip to content' })).toBeInViewport();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  await expect(page.getByRole('link', { name: 'Request an invite' }).first()).toBeFocused();

  const question = page.getByText('What does it cost?');
  await question.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByText('There’s no paid plan today.')).toBeVisible();

  for (const img of await page.locator('main img').all()) {
    await img.scrollIntoViewIfNeeded();
    await expect.poll(() => img.evaluate((el) => el.complete && el.naturalWidth > 0)).toBe(true);
  }
});

test('the footer leads to the privacy page and its data section', async ({ page, request }) => {
  await page.goto('/welcome');
  const footer = page.getByRole('navigation', { name: 'Footer' });
  await footer.getByRole('link', { name: 'Privacy' }).click();
  await expect(page).toHaveTitle('Privacy and your data | Menustead');
  await expect(page.getByRole('heading', { level: 1 })).toBeInViewport();
  await expectNoSidewaysScroll(page);
  await footer.getByRole('link', { name: 'Your data' }).click();
  await expect(page.getByRole('heading', { name: 'Your data: take it or delete it' })).toBeInViewport();

  // Each page's own share picture, and the file behind it.
  for (const [path, image] of [['/', 'og-image'], ['/welcome', 'og-image'], ['/cake-price-calculator', 'og-cake-calculator'], ['/privacy', 'og-privacy']]) {
    const html = await (await request.get(path)).text();
    expect(html, path).toContain(`<meta property="og:image" content="https://menustead.com/${image}.png"`);
    expect(html, path).toContain(`<meta name="twitter:image" content="https://menustead.com/${image}.png"`);
    expect((await request.get(`/${image}.png`)).headers()['content-type']).toBe('image/png');
  }
});

test('a signed-in chef can read the privacy page', async ({ page, chef }) => {
  void chef;
  await page.goto('/privacy');
  await expect(page.getByRole('heading', { level: 1, name: 'Privacy and your data' })).toBeVisible();
  await expect(page).toHaveTitle('Privacy and your data | Menustead');
  // Back into the app, not to sign in again, with the business's name as the title.
  const header = page.getByRole('banner');
  await expect(header.getByRole('link', { name: 'Sign in' })).toHaveCount(0);
  await header.getByRole('link', { name: 'Open Menustead' }).click();
  await expect(page).toHaveTitle(/^E2E Kitchen/);
});

test('the hero words and phones never overlap', async ({ page }) => {
  await page.goto('/welcome');
  for (const width of [768, 900, 1024, 1099, 1100, 1180, 1366]) {
    await page.setViewportSize({ width, height: 800 });
    const overlaps = await page.locator('.site-hero').evaluate((hero) => {
      const words = [...hero.querySelectorAll('h1, p, .site-btn')].map((el) => {
        const range = document.createRange();
        range.selectNodeContents(el);
        return range.getBoundingClientRect();
      });
      const phones = [...hero.querySelectorAll('.site-phones > div')].map((el) => el.getBoundingClientRect());
      return words.some((w) => phones.some((p) => w.left < p.right && p.left < w.right && w.top < p.bottom && p.top < w.bottom));
    });
    expect(overlaps, `${width}px`).toBe(false);
  }
});

test('the public pages fit a small phone and a desktop', async ({ page }) => {
  for (const width of [320, 768, 1366]) {
    await page.setViewportSize({ width, height: 800 });
    for (const path of ['/welcome', '/cake-price-calculator', '/privacy']) {
      await page.goto(path);
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
      await expectNoSidewaysScroll(page);
      // The page's own background reaches the footer, past the first screen.
      const { box, content } = await page.locator('.site').evaluate((el) => ({ box: el.offsetHeight, content: el.scrollHeight }));
      expect(content - box, `${path} at ${width}px`).toBeLessThanOrEqual(1);
    }
  }
});
