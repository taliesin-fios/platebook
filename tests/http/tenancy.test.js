// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

/**
 * Multi-tenant isolation — one chef must never see or touch another chef's data.
 */
const { test, describe, before } = require('node:test');
const assert = require('node:assert/strict');
const { request, app, makeAccount, as } = require('./helpers');

let A, B, a, b;
const ids = {};

before(async () => {
  A = await makeAccount('Alpha Kitchen');
  B = await makeAccount('Beta Kitchen');
  a = as(A);
  b = as(B);

  // Account A builds out a little of everything
  const client = await a.post('/api/clients').send({ name: 'Alpha Client', email: 'ac@example.com' });
  ids.client = client.body.id;

  const recipe = await a.post('/api/recipes').send({
    name: 'Alpha Stew', ingredients: [{ name: 'onion', qty_4_serving: '1' }],
  });
  ids.recipe = recipe.body.id;

  const session = await a.post('/api/sessions').send({
    client_id: ids.client, session_date: '2026-11-01', service_fee: 200, recipe_ids: [ids.recipe],
  });
  ids.session = session.body.id;

  const grocery = await a.post(`/api/sessions/${ids.session}/grocery/generate`);
  ids.groceryItem = grocery.body.items[0].id;

  const template = await a.post('/api/templates').send({ name: 'Weeknight', recipe_ids: [ids.recipe] });
  ids.template = template.body.id;

  const invoice = await a.post(`/api/invoices/from-session/${ids.session}`);
  ids.invoice = invoice.body.id;

  const intake = await request(app).post('/api/intake').send({ slug: A.slug, name: 'Lead', terms_accepted: true });
  ids.intake = intake.body.id;
  ids.intakeToken = intake.body.edit_token;
});

describe('setup sanity', () => {
  test('account A created every record', () => {
    for (const [k, v] of Object.entries(ids)) assert.ok(v, `${k} missing`);
  });
});

describe('account B cannot read account A records by id', () => {
  const cases = [
    ['client',   () => `/api/clients/${ids.client}`],
    ['recipe',   () => `/api/recipes/${ids.recipe}`],
    ['session',  () => `/api/sessions/${ids.session}`],
    ['grocery',  () => `/api/sessions/${ids.session}/grocery`],
    ['cook-day sheet', () => `/api/sessions/${ids.session}/cook-day/pdf`],
    ['invoice',  () => `/api/invoices/${ids.invoice}`],
    ['payments', () => `/api/payments/status/${ids.intake}`],
  ];
  for (const [name, url] of cases) {
    test(name, async () => {
      const res = await b.get(url());
      assert.equal(res.status, 404, `${name}: expected 404, got ${res.status}`);
    });
  }

  test('A still gets its own cook-day sheet', async () => {
    const res = await a.get(`/api/sessions/${ids.session}/cook-day/pdf`).buffer(true);
    assert.equal(res.status, 200);
    assert.match(res.headers['content-type'], /^application\/pdf/);
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.match(res.headers['content-disposition'], /filename="cook-day-2026-11-01-alpha-client\.pdf"/);
  });

  test('intake (signed in as another chef, no token) is refused', async () => {
    const res = await b.get(`/api/intake/${ids.intake}`);
    assert.equal(res.status, 401);
  });
});

describe('account B cannot modify account A records', () => {
  test('update client', async () => {
    assert.equal((await b.put(`/api/clients/${ids.client}`).send({ name: 'Hacked' })).status, 404);
  });
  test('delete client', async () => {
    assert.equal((await b.delete(`/api/clients/${ids.client}`)).status, 404);
  });
  test('restore a removed client', async () => {
    const removed = await a.post('/api/clients').send({ name: 'Alpha Removed' });
    assert.equal((await a.delete(`/api/clients/${removed.body.id}`)).status, 200);
    assert.equal((await b.post(`/api/clients/${removed.body.id}/restore`)).status, 404);
    assert.equal((await a.get(`/api/clients/${removed.body.id}`)).status, 404, 'still removed for A');
  });
  test('restore a removed recipe', async () => {
    const removed = await a.post('/api/recipes').send({ name: 'Alpha Removed Recipe' });
    assert.equal((await a.delete(`/api/recipes/${removed.body.id}`)).status, 200);
    assert.equal((await b.post(`/api/recipes/${removed.body.id}/restore`)).status, 404);
    assert.equal((await a.post(`/api/recipes/${removed.body.id}/restore`)).status, 200, 'A can restore it');
  });
  test('update recipe', async () => {
    assert.equal((await b.put(`/api/recipes/${ids.recipe}`).send({ name: 'Hacked' })).status, 404);
  });
  test('delete session', async () => {
    assert.equal((await b.delete(`/api/sessions/${ids.session}`)).status, 404);
  });
  test('toggle grocery item', async () => {
    assert.equal((await b.put(`/api/grocery/${ids.groceryItem}`).send({ is_checked: true })).status, 404);
  });
  test('delete template', async () => {
    assert.equal((await b.delete(`/api/templates/${ids.template}`)).status, 404);
  });
  test('update invoice', async () => {
    assert.equal((await b.put(`/api/invoices/${ids.invoice}`).send({ status: 'void' })).status, 404);
  });
  test('change an invoice payment', async () => {
    assert.equal((await b.put(`/api/invoices/${ids.invoice}/payment`).send({ payment_method: 'cash' })).status, 404);
  });
  test('convert intake', async () => {
    assert.equal((await b.post(`/api/intake/${ids.intake}/convert`)).status, 404);
  });
  test('resend intake confirmation', async () => {
    assert.equal((await b.post(`/api/intake/${ids.intake}/resend-confirmation`)).status, 404);
  });
  test('restore intake', async () => {
    assert.equal((await b.post(`/api/intake/${ids.intake}/restore`)).status, 404);
  });
  test('invoice client link', async () => {
    assert.equal((await b.get(`/api/invoices/${ids.invoice}/client-link`)).status, 404);
  });
  test('invoice page without its link token', async () => {
    assert.equal((await b.get(`/api/invoices/${ids.invoice}/public`)).status, 401);
    assert.equal((await b.post(`/api/invoices/${ids.invoice}/checkout`)).status, 401);
  });
  test('intake client link', async () => {
    assert.equal((await b.get(`/api/intake/${ids.intake}/client-link`)).status, 404);
  });
  test('intake checkout without the client\'s token', async () => {
    // Another chef is neither the owner nor holding the token.
    assert.equal((await b.post(`/api/intake/${ids.intake}/checkout`)).status, 401);
  });
  test('intake payment timeline', async () => {
    assert.equal((await b.get(`/api/intake/${ids.intake}/payments`)).status, 404);
  });
  test('delete intake', async () => {
    assert.equal((await b.delete(`/api/intake/${ids.intake}`)).status, 404);
  });
  test('record manual payment on intake', async () => {
    const res = await b.post('/api/payments/manual/action').send({ intake_id: ids.intake, action: 'mark_paid_offline' });
    assert.equal(res.status, 404);
  });
});

describe('account B cannot reference account A records in its own writes', () => {
  test('session for A client', async () => {
    const res = await b.post('/api/sessions').send({ client_id: ids.client });
    assert.equal(res.status, 400);
  });
  test('session with A recipe', async () => {
    const own = await b.post('/api/clients').send({ name: 'Beta Client' });
    const res = await b.post('/api/sessions').send({ client_id: own.body.id, recipe_ids: [ids.recipe] });
    assert.equal(res.status, 400);
  });
  test('allergen override does not get past ownership', async () => {
    const own = await b.post('/api/clients').send({ name: 'Beta Allergic', allergens: ['Dairy'] });
    const cheese = await a.post('/api/recipes').send({ name: 'Alpha Gratin', ingredients: [{ name: 'gruyere cheese' }] });
    assert.deepEqual((await a.get('/api/recipes')).body.find(r => r.id === cheese.body.id).allergens, ['Dairy']);
    const res = await b.post('/api/sessions').send({
      client_id: own.body.id, recipe_ids: [cheese.body.id], allergen_acknowledged: true,
    });
    assert.equal(res.status, 400);
    const res2 = await b.post('/api/sessions').send({ client_id: ids.client, allergen_acknowledged: true });
    assert.equal(res2.status, 400);
  });
  test('invoice for A client', async () => {
    assert.equal((await b.post(`/api/invoices/from-client/${ids.client}`)).status, 404);
  });
  test('template with A recipe silently drops it', async () => {
    const res = await b.post('/api/templates').send({ name: 'Sneaky', recipe_ids: [ids.recipe] });
    assert.equal(res.status, 201);
    assert.deepEqual(res.body.recipe_ids, []);
  });
  test('planner ignores A recipes', async () => {
    const res = await b.post('/api/planner/ingredients').send({ recipe_ids: [ids.recipe] });
    assert.equal(res.status, 200);
    assert.equal(res.body.total_items, 0);
  });
});

describe('lists only show the account\'s own rows', () => {
  const lists = ['/api/clients', '/api/recipes', '/api/sessions', '/api/invoices', '/api/intake'];
  for (const url of lists) {
    test(url, async () => {
      const resA = await a.get(url);
      const resB = await b.get(url);
      assert.equal(resA.status, 200);
      assert.ok(resA.body.length >= 1, `${url}: A should see its rows`);
      const aIds = new Set(resA.body.map(r => r.id));
      assert.ok(resB.body.every(r => !aIds.has(r.id)), `${url}: B sees A's rows`);
    });
  }

  test('cost summary is per account', async () => {
    const res = await b.get('/api/costs/by-client');
    assert.ok(res.body.every(r => r.client_name !== 'Alpha Client'));
  });

  test('profit and loss is per account', async () => {
    // A gets a 2025 session with ingredient costs, and a paid invoice (paid now).
    const s = await a.post('/api/sessions').send({
      client_id: ids.client, session_date: '2025-06-10', service_fee: 200, ingredient_cost: 40,
    });
    assert.equal(s.status, 201);
    const inv = await a.post(`/api/invoices/from-session/${s.body.id}`);
    const full = await a.get(`/api/invoices/${inv.body.id}`); // PUT replaces the whole invoice
    const paid = await a.put(`/api/invoices/${inv.body.id}`).send({ ...full.body, status: 'paid' });
    assert.equal(paid.status, 200);
    // The year it was paid in (UTC, the account's default zone), so the test holds across New Year.
    const paidAt = (await a.get(`/api/invoices/${inv.body.id}`)).body.paid_at;
    const paidYear = Number(paidAt.slice(0, 4)); // "YYYY-MM-DD HH:MM:SS" UTC

    const mineCosts = await a.get('/api/costs/pnl?year=2025');
    assert.ok(mineCosts.body.totals.ingredient_costs >= 40, 'A should see its costs');
    const mineRevenue = await a.get(`/api/costs/pnl?year=${paidYear}`);
    assert.ok(mineRevenue.body.totals.revenue >= 200, 'A should see its revenue');

    const costs = await b.get('/api/costs/pnl?year=2025');
    assert.equal(costs.status, 200);
    assert.equal(costs.body.totals.ingredient_costs, 0, "B sees A's costs");
    const res = await b.get(`/api/costs/pnl?year=${paidYear}`);
    assert.equal(res.body.totals.revenue, 0, "B sees A's revenue");
    const csv = await b.get(`/api/costs/pnl/export-csv?year=${paidYear}`);
    assert.equal(csv.status, 200);
    assert.ok(!csv.text.includes('"200"'), "B's CSV shows A's revenue");

    // The accountant export: A's files list the payment (the year it was
    // paid) and the ingredient cost (2025); B's have only their header, in
    // both years, for every file. (With the P&L CSV above, that is 9 of B's
    // 10 exports in 15 minutes.)
    const lines = (res) => res.text.trim().split('\r\n').length;
    const mineIncome = await a.get(`/api/costs/accountant/income?year=${paidYear}`);
    assert.equal(mineIncome.status, 200);
    assert.ok(lines(mineIncome) > 1, 'A should see its payment');
    const mineExpenses = await a.get('/api/costs/accountant/expenses?year=2025');
    assert.equal(mineExpenses.status, 200);
    assert.ok(lines(mineExpenses) > 1, 'A should see its ingredient cost');
    for (const year of new Set([2025, paidYear])) {
      for (const file of ['income', 'expenses', 'mileage', 'quickbooks']) {
        const theirs = await b.get(`/api/costs/accountant/${file}?year=${year}`);
        assert.equal(theirs.status, 200, `${file} ${year}`);
        assert.equal(lines(theirs), 1, `B's ${file} export for ${year} shows A's rows: ${theirs.text}`);
      }
    }
  });

  test('home kitchen limits and meal counts are per account', async () => {
    const on = await a.put('/api/settings').send({
      home_kitchen: { enabled: true, meals_per_day: 30, meals_per_week: 90, annual_sales: 1000 },
    });
    assert.equal(on.status, 200);
    const meals = await a.put(`/api/sessions/${ids.session}`).send({ meals_served: 25, prepared_at_home: true });
    assert.equal(meals.status, 200);
    const mine = await a.get('/api/home-kitchen/summary?date=2026-11-01');
    assert.equal(mine.status, 200);
    assert.equal(mine.body.enabled, true);
    assert.equal(mine.body.day_meals, 25, 'A should see its meals');

    const theirs = await b.get('/api/home-kitchen/summary?date=2026-11-01');
    assert.equal(theirs.status, 200);
    assert.equal(theirs.body.enabled, false, "B has A's limits");
    assert.equal(theirs.body.limits, null);
    assert.equal(theirs.body.day_meals, 0, "B counts A's meals");
    assert.equal(theirs.body.week_meals, 0);
    const settings = await b.get('/api/settings');
    assert.equal(settings.body.home_kitchen, null);
    // B can't name A's session in the check, or change its meals.
    const excluded = await b.get(`/api/home-kitchen/summary?exclude_session=${ids.session}`);
    assert.equal(excluded.status, 404);
    const changed = await b.put(`/api/sessions/${ids.session}`).send({ meals_served: 999 });
    assert.equal(changed.status, 404);
    const unmarked = await b.put(`/api/sessions/${ids.session}`).send({ prepared_at_home: false });
    assert.equal(unmarked.status, 404);
    const own = (await a.get(`/api/sessions/${ids.session}`)).body;
    assert.equal(own.meals_served, 25);
    assert.equal(own.prepared_at_home, 1);
  });

  test('data export only contains own rows', async () => {
    const res = await b.get('/api/settings/export');
    assert.equal(res.status, 200);
    assert.ok(res.body.clients.every(c => c.name !== 'Alpha Client'));
    assert.ok(res.body.invoices.every(i => i.id !== ids.invoice));
  });

  test('whole-database download no longer exists', async () => {
    const res = await a.get('/api/settings/export-db');
    assert.notEqual(res.status, 200);
  });
});

describe('per-account uniqueness and numbering', () => {
  test('template names may repeat across accounts', async () => {
    const res = await b.post('/api/templates').send({ name: 'Weeknight', recipe_ids: [] });
    assert.equal(res.status, 201);
  });

  test('duplicate template name within one account is rejected', async () => {
    const res = await a.post('/api/templates').send({ name: 'Weeknight', recipe_ids: [] });
    assert.equal(res.status, 409);
  });

  test('invoice numbers are sequenced per account with each account\'s prefix', async () => {
    await b.put('/api/settings').send({ invoice_prefix: 'bk' });
    const own = await b.post('/api/clients').send({ name: 'Numbered Client' });
    const inv = await b.post(`/api/invoices/from-client/${own.body.id}`);
    const year = new Date().getFullYear();
    assert.equal(inv.body.invoice_number, `BK-${year}-0001`);

    const invA = await a.get(`/api/invoices/${ids.invoice}`);
    assert.equal(invA.body.invoice_number, `INV-${year}-0001`);
  });
});

describe('intake ownership', () => {
  test('owning chef can update admin fields without a token (intake-admin fix)', async () => {
    const res = await a.put(`/api/intake/${ids.intake}`).send({ status: 'reviewed_by_chef', internal_notes: 'call Tue' });
    assert.equal(res.status, 200);
    assert.equal(res.body.status, 'reviewed_by_chef');
    assert.equal(res.body.internal_notes, 'call Tue');
  });

  test('the client\'s edit link never returns the chef\'s private fields', async () => {
    const url = `/api/intake/${ids.intake}?token=${ids.intakeToken}`;
    for (const res of [await request(app).get(url), await request(app).put(url).send({ phone: '555-0101' })]) {
      assert.equal(res.status, 200);
      assert.equal(res.body.name, 'Lead');
      for (const key of ['internal_notes', 'payment_notes', 'stripe_session_id', 'account_id']) {
        assert.ok(!(key in res.body), `${key} leaked to the client`);
      }
    }
  });

  test('intake submitted to B\'s slug lands only in B\'s inbox', async () => {
    const res = await request(app).post('/api/intake').send({ slug: B.slug, name: 'Beta Lead', terms_accepted: true });
    assert.equal(res.status, 201);
    const listA = await a.get('/api/intake');
    assert.ok(listA.body.every(i => i.name !== 'Beta Lead'));
    const listB = await b.get('/api/intake');
    assert.ok(listB.body.some(i => i.name === 'Beta Lead'));
  });

  test('unknown slug is rejected', async () => {
    const res = await request(app).post('/api/intake').send({ slug: 'nobody-here', name: 'X', terms_accepted: true });
    assert.equal(res.status, 404);
  });

  // DEFECTS P1-1: /intake/<anything> used to open account #1's form, and a
  // submission without a slug landed in account #1.
  test('a submission without a slug is refused, not given to another account', async () => {
    const before = [(await a.get('/api/intake')).body.length, (await b.get('/api/intake')).body.length];
    const res = await request(app).post('/api/intake')
      .send({ name: 'Okafor Household', allergens: ['peanuts'], terms_accepted: true });
    assert.equal(res.status, 404);
    const after = [(await a.get('/api/intake')).body.length, (await b.get('/api/intake')).body.length];
    assert.deepEqual(after, before);
  });

  test('B\'s own edit token neither loads nor edits A\'s intake', async () => {
    const mine = await request(app).post('/api/intake').send({ slug: B.slug, name: 'Beta Token', terms_accepted: true });
    const token = mine.body.edit_token;
    const read = await request(app).get(`/api/intake/${ids.intake}?token=${token}`);
    assert.equal(read.status, 403);
    assert.ok(!JSON.stringify(read.body).includes('Lead'));
    const edit = await request(app).put(`/api/intake/${ids.intake}?token=${token}`).send({ name: 'Hijacked' });
    assert.equal(edit.status, 403);
    const guess = await request(app).get(`/api/intake/${ids.intake + 1000}`);
    assert.equal(guess.status, 401);
    const stillA = await a.get(`/api/intake/${ids.intake}`);
    assert.equal(stillA.body.name, 'Lead');
  });

  test('the account #1 booking profile is no longer public', async () => {
    const res = await request(app).get('/api/settings/public');
    assert.notEqual(res.status, 200);
  });
});

describe('event quotes stay inside their account', () => {
  let quote;
  before(async () => {
    const res = await a.post('/api/quotes').send({
      client_id: ids.client, event_name: 'Alpha Dinner',
      inputs: { guests: 8, labour_hours: 4, hourly_rate: 50,
        courses: [{ name: 'Main', recipe_ids: [ids.recipe], food_cost_per_guest: 12 }] },
    });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    quote = res.body;
  });

  test('B gets 404 for every route of A\'s quote', async () => {
    const url = `/api/quotes/${quote.id}`;
    for (const res of [
      await b.get(url),
      await b.put(url).send({ event_name: 'Hacked', inputs: { guests: 1 } }),
      await b.get(`${url}/pdf`),
      await b.post(`${url}/invoice`).send({}),
      await b.delete(url),
    ]) {
      assert.equal(res.status, 404, `${res.req.method} ${res.req.path}: ${res.status}`);
    }
    const mine = await a.get(url);
    assert.equal(mine.status, 200);
    assert.equal(mine.body.event_name, 'Alpha Dinner');
    assert.equal(mine.body.inputs.guests, 8);
  });

  test('B\'s quote list and data export show none of A\'s quotes', async () => {
    assert.equal((await a.get('/api/quotes')).body.length, 1);
    assert.deepEqual((await b.get('/api/quotes')).body, []);
    assert.deepEqual((await b.get(`/api/quotes?client_id=${ids.client}`)).body, []);
    assert.equal((await a.get('/api/settings/export')).body.event_quotes.length, 1);
    assert.deepEqual((await b.get('/api/settings/export')).body.event_quotes, []);
  });

  test('B cannot put A\'s client or recipes on its own quote or price preview', async () => {
    const withClient = await b.post('/api/quotes').send({ client_id: ids.client, inputs: { guests: 2 } });
    assert.equal(withClient.status, 400);
    const withRecipe = { inputs: { guests: 2, courses: [{ recipe_ids: [ids.recipe] }] } };
    assert.equal((await b.post('/api/quotes').send(withRecipe)).status, 400);
    assert.equal((await b.post('/api/quotes/price').send(withRecipe)).status, 400);
    const own = await b.post('/api/quotes').send({ inputs: { guests: 2 } });
    assert.equal(own.status, 201);
    const moved = await b.put(`/api/quotes/${own.body.id}`).send({ client_id: ids.client, inputs: { guests: 2 } });
    assert.equal(moved.status, 400);
  });

  test('A\'s invoice draft from the quote is A\'s alone', async () => {
    const made = await a.post(`/api/quotes/${quote.id}/invoice`).send({});
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.equal(made.body.invoice.total, made.body.invoice.subtotal);
    assert.equal((await b.get(`/api/invoices/${made.body.invoice.id}`)).status, 404);
  });
});

describe('other business expenses stay inside their account', () => {
  let expense;
  const year = '2026';
  before(async () => {
    const res = await a.post('/api/costs/expenses').send({
      expense_date: `${year}-03-10`, category: 'insurance', description: 'Alpha cover', amount: 129.5,
      client_id: ids.client,
    });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    expense = res.body;
  });

  test('B gets 404 for every route of A\'s expense, and A\'s is unchanged', async () => {
    const url = `/api/costs/expenses/${expense.id}`;
    for (const res of [
      await b.put(url).send({ expense_date: `${year}-03-11`, category: 'other', amount: 1 }),
      await b.delete(url),
    ]) {
      assert.equal(res.status, 404, `${res.req.method} ${res.req.path}: ${res.status}`);
    }
    const mine = (await a.get(`/api/costs/expenses?year=${year}`)).body;
    const kept = mine.find(e => e.id === expense.id);
    assert.ok(kept, JSON.stringify(mine));
    assert.equal(kept.description, 'Alpha cover');
    assert.equal(kept.amount_cents, 12950);
    assert.equal(kept.category, 'insurance');
  });

  test('B\'s list, Profit & Loss and data export show none of A\'s expenses', async () => {
    assert.deepEqual((await b.get(`/api/costs/expenses?year=${year}`)).body, []);
    assert.equal((await b.get(`/api/costs/pnl?year=${year}`)).body.totals.other_expenses, 0);
    assert.equal((await a.get(`/api/costs/pnl?year=${year}`)).body.totals.other_expenses, 129.5);
    // (B's accountant files are checked above, within B's CSV export limit,
    // and with an expense of A's in server-rs/tests/tenancy.rs.)
    const mine = await a.get(`/api/costs/accountant/expenses?year=${year}`);
    assert.ok(mine.text.includes('Alpha cover'), mine.text);
    assert.equal((await a.get('/api/settings/export')).body.business_expenses.length, 1);
    assert.deepEqual((await b.get('/api/settings/export')).body.business_expenses, []);
  });

  test('B cannot put A\'s client on its own expense, new or edited', async () => {
    const body = { expense_date: `${year}-03-10`, category: 'other', amount: 5, client_id: ids.client };
    assert.equal((await b.post('/api/costs/expenses').send(body)).status, 400);
    const own = await b.post('/api/costs/expenses').send({ ...body, client_id: null });
    assert.equal(own.status, 201, JSON.stringify(own.body));
    assert.equal((await b.put(`/api/costs/expenses/${own.body.id}`).send(body)).status, 400);
    assert.equal((await b.delete(`/api/costs/expenses/${own.body.id}`)).status, 200);
  });
});

describe('deleting an account', () => {
  test('removes only that account and its data', async () => {
    const C = await makeAccount('Gamma Kitchen');
    const c = as(C);
    const client = await c.post('/api/clients').send({ name: 'Gamma Client' });
    assert.equal(client.status, 201);
    // A quote with an invoice draft made from it goes too.
    const quote = await c.post('/api/quotes').send({ client_id: client.body.id, inputs: { guests: 2, price_per_guest: 50 } });
    assert.equal(quote.status, 201);
    assert.equal((await c.post(`/api/quotes/${quote.body.id}/invoice`).send({})).status, 201);
    // And an expense for its client.
    const expense = await c.post('/api/costs/expenses').send({
      expense_date: '2026-03-10', category: 'software', amount: 12, client_id: client.body.id,
    });
    assert.equal(expense.status, 201, JSON.stringify(expense.body));
    const aBefore = (await a.get('/api/clients')).body.length;
    const aQuotes = (await a.get('/api/quotes')).body.length;

    const wrong = await c.delete('/api/auth/account').send({ confirm_email: A.email, password: 'test-password-1234' });
    assert.equal(wrong.status, 400);
    const badPassword = await c.delete('/api/auth/account').send({ confirm_email: C.email, password: 'nope-nope-nope' });
    assert.equal(badPassword.status, 403);

    const res = await c.delete('/api/auth/account').send({ confirm_email: C.email, password: 'test-password-1234' });
    assert.equal(res.status, 200);
    assert.equal((await c.get('/api/clients')).status, 401);
    assert.equal((await a.get('/api/clients')).body.length, aBefore);
    assert.equal((await a.get(`/api/clients/${ids.client}`)).status, 200);
    assert.equal((await b.get('/api/intake')).status, 200);
    assert.equal((await a.get('/api/quotes')).body.length, aQuotes);
  });
});
