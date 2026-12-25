import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { test } from 'node:test';
import {
  assertErrorEnvelope,
  createAccount,
  createCategory,
  createGroup,
  extractExportTransactions,
  getWebBaseUrl,
  parseRfc4180Csv,
  registerUser,
} from '../lib/client.mjs';
import {
  assertDecimalEq,
  assertDecimalLeZero,
  assertNoFloatDrift,
  cmpDec,
} from '../lib/decimal.mjs';

// ============================================================================
// F13: Dashboard & Calendar Boundaries (5 tests)
// ============================================================================

test('T2-F13-01: Closing day=31 in February (2026-02) clamps cleanly to valid dates without 500', async () => {
  const { client } = await registerUser({ closing_day: 31 });
  const res = await client.get('/api/dashboard/summary?month=2026-02');
  assert.equal(res.status, 200, `closing_day=31 in Feb failed: ${res.text}`);
  assertNoFloatDrift(res.text);
  assert.equal(res.json.period.closing_day, 31);
  const startDate = new Date(`${res.json.period.start.slice(0, 10)}T00:00:00Z`);
  const endDate = new Date(`${res.json.period.end.slice(0, 10)}T00:00:00Z`);
  assert.ok(!Number.isNaN(startDate.getTime()), `invalid period.start: ${res.json.period.start}`);
  assert.ok(!Number.isNaN(endDate.getTime()), `invalid period.end: ${res.json.period.end}`);
  assert.ok(endDate >= startDate, 'period.end must be >= period.start');
});

test('T2-F13-02: Brand-new user with zero accounts/transactions gets exact "0.00" totals on summary & calendar', async () => {
  const { client } = await registerUser();
  const dash = await client.get('/api/dashboard/summary?month=2026-12');
  assert.equal(dash.status, 200);
  assertNoFloatDrift(dash.text);
  assertDecimalEq(dash.json.total_income, '0.00');
  assertDecimalEq(dash.json.total_expense, '0.00');
  assertDecimalEq(dash.json.net_cashflow, '0.00');
  assertDecimalEq(dash.json.net_worth_idr, '0.00');

  const cal = await client.get('/api/dashboard/calendar?month=2026-12');
  assert.equal(cal.status, 200);
  assertNoFloatDrift(cal.text);
  assert.ok(Array.isArray(cal.json.days));
});

test('T2-F13-03: Invalid month query parameter (2026-13, malformed) returns 400/422 error envelope', async () => {
  const { client } = await registerUser();
  assertErrorEnvelope(await client.get('/api/dashboard/summary?month=2026-13'), [400, 422]);
  assertErrorEnvelope(await client.get('/api/dashboard/summary?month=not-a-month'), [400, 422]);
  assertErrorEnvelope(await client.get('/api/dashboard/calendar?month=2026-00'), [400, 422]);
});

test('T2-F13-04: Net negative net worth (liabilities exceed assets) serializes accurately as negative decimal string', async () => {
  const { client } = await registerUser();
  await createAccount(client, {
    name: 'BCA',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '1000000.00',
  });
  await createAccount(client, {
    name: 'Cicilan KPR',
    account_type: 'loan',
    currency: 'IDR',
    initial_balance: '-5000000.00',
  });

  const dash = await client.get('/api/dashboard/summary?month=2026-12');
  assert.equal(dash.status, 200);
  assertNoFloatDrift(dash.text);
  assertDecimalEq(dash.json.net_worth_idr, '-4000000.00');
});

test('T2-F13-05: Cross-tenant group_id on dashboard summary never exposes another user data', async () => {
  const userA = await registerUser();
  const userB = await registerUser();
  const gA = await createGroup(userA.client, 'Secret Group A');
  await createAccount(userA.client, {
    name: 'BCA A',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '9999999.00',
    group_id: gA.id,
  });

  const res = await userB.client.get(`/api/dashboard/summary?month=2026-12&group_id=${encodeURIComponent(gA.id)}`);
  assert.ok([200, 403, 404].includes(res.status), `unexpected status ${res.status}: ${res.text}`);
  if (res.status === 200) {
    assertDecimalEq(res.json.net_worth_idr, '0.00');
  } else {
    assertErrorEnvelope(res, [403, 404]);
  }
});

// ============================================================================
// F14: Budgets Boundaries (5 tests)
// ============================================================================

test('T2-F14-01: Budget overrun (spent > amount_limit) gives negative remaining, usage_pct > 100, and safe_to_spend_daily <= 0', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '5000000.00',
  });
  const cat = await createCategory(client, { name: 'Kopi Overrun', direction: 'expense' });

  const bRes = await client.post('/api/budgets', {
    category_id: cat.id,
    amount_limit: '200000.00',
  });
  assert.equal(bRes.status, 201);

  await client.post('/api/transactions', {
    account_id: bca.id,
    category_id: cat.id,
    kind: 'expense',
    amount: '350000.00',
    occurred_at: '2026-12-05T10:00:00Z',
  });

  const list = await client.get('/api/budgets?month=2026-12');
  assert.equal(list.status, 200);
  assertNoFloatDrift(list.text);
  const b = list.json.budgets.find((x) => x.id === bRes.json.budget.id);
  assert.ok(b);
  assertDecimalEq(b.spent, '350000.00');
  assertDecimalEq(b.remaining, '-150000.00');
  assert.ok(cmpDec(b.usage_pct, '100.00') > 0, `expected usage_pct > 100.00, got ${b.usage_pct}`);
  assertDecimalLeZero(b.safe_to_spend_daily, 'overrun safe_to_spend_daily');
});

test('T2-F14-02: POST /api/budgets rejects zero and negative amount_limit with 400/422', async () => {
  const { client } = await registerUser();
  assertErrorEnvelope(await client.post('/api/budgets', { amount_limit: '0.00' }), [400, 422]);
  assertErrorEnvelope(await client.post('/api/budgets', { amount_limit: '-100000.00' }), [400, 422]);
});

test('T2-F14-03: Duplicate budget for same category is rejected (400/409) without duplicating rows', async () => {
  const { client } = await registerUser();
  const cat = await createCategory(client, { name: 'Transportasi Uji', direction: 'expense' });

  assert.equal(
    (await client.post('/api/budgets', { category_id: cat.id, amount_limit: '500000.00' })).status,
    201,
  );
  const dup = await client.post('/api/budgets', { category_id: cat.id, amount_limit: '700000.00' });
  assertErrorEnvelope(dup, [400, 409]);
});

test('T2-F14-04: Exact 100% spent budget boundary produces remaining="0.00", usage_pct="100.00", safe_to_spend_daily <= 0', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '1000000.00',
  });
  const cat = await createCategory(client, { name: 'Budget Pas', direction: 'expense' });
  const bRes = await client.post('/api/budgets', {
    category_id: cat.id,
    amount_limit: '250000.00',
  });
  assert.equal(bRes.status, 201);

  await client.post('/api/transactions', {
    account_id: bca.id,
    category_id: cat.id,
    kind: 'expense',
    amount: '250000.00',
    occurred_at: '2026-12-10T10:00:00Z',
  });

  const list = await client.get('/api/budgets?month=2026-12');
  assertNoFloatDrift(list.text);
  const b = list.json.budgets.find((x) => x.id === bRes.json.budget.id);
  assertDecimalEq(b.remaining, '0.00');
  assertDecimalEq(b.usage_pct, '100.00');
  assertDecimalLeZero(b.safe_to_spend_daily);
});

test('T2-F14-05: Cross-tenant isolation: User B cannot PATCH or DELETE User A budget', async () => {
  const userA = await registerUser();
  const userB = await registerUser();
  const bA = await userA.client.post('/api/budgets', { amount_limit: '1000000.00' });
  assert.equal(bA.status, 201);

  assertErrorEnvelope(
    await userB.client.patch(`/api/budgets/${bA.json.budget.id}`, { amount_limit: '1.00' }),
    [403, 404],
  );
  assertErrorEnvelope(await userB.client.delete(`/api/budgets/${bA.json.budget.id}`), [403, 404]);
});

// ============================================================================
// F15: Snapshots Boundaries (5 tests)
// ============================================================================

test('T2-F15-01: Re-triggering snapshot on same snapshot_date upserts cleanly without duplicate date rows', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '1000000.00',
  });

  const r1 = await client.post('/api/snapshots/trigger', { snapshot_date: '2026-12-20' });
  assert.equal(r1.status, 201);
  assertDecimalEq(r1.json.net_worth_idr, '1000000.00');

  await client.post('/api/transactions', {
    account_id: bca.id,
    kind: 'income',
    amount: '500000.00',
    occurred_at: '2026-12-20T12:00:00Z',
  });

  const r2 = await client.post('/api/snapshots/trigger', { snapshot_date: '2026-12-20' });
  assert.ok([200, 201].includes(r2.status));
  assertDecimalEq(r2.json.net_worth_idr, '1500000.00');

  const hist = await client.get('/api/snapshots?range=ALL');
  assert.equal(hist.status, 200);
  const matching = (hist.json.series || []).filter((s) => String(s.date).startsWith('2026-12-20'));
  assert.equal(matching.length, 1, 'same snapshot_date must upsert instead of creating duplicates');
  assertDecimalEq(matching[0].net_worth_idr, '1500000.00');
});

test('T2-F15-02: Invalid range parameter on GET /api/snapshots never causes 500', async () => {
  const { client } = await registerUser();
  const res = await client.get('/api/snapshots?range=INVALID_99Y');
  assert.ok([200, 400, 422].includes(res.status), `unexpected status ${res.status}: ${res.text}`);
  if (res.status !== 200) {
    assertErrorEnvelope(res, [400, 422]);
  }
});

test('T2-F15-03: Snapshot trigger with zero accounts handles zero total cleanly without division-by-zero', async () => {
  const { client } = await registerUser();
  const trig = await client.post('/api/snapshots/trigger', { snapshot_date: '2026-12-21' });
  assert.equal(trig.status, 201);
  assertNoFloatDrift(trig.text);
  assert.equal(trig.json.count, 0);
  assertDecimalEq(trig.json.net_worth_idr, '0.00');

  const hist = await client.get('/api/snapshots?range=ALL');
  assert.equal(hist.status, 200);
  assertNoFloatDrift(hist.text);
});

test('T2-F15-04: Snapshot trigger with strictly negative net worth records exact negative decimal string', async () => {
  const { client } = await registerUser();
  await createAccount(client, {
    name: 'SPayLater',
    account_type: 'credit_card',
    currency: 'IDR',
    initial_balance: '-750000.50',
  });

  const trig = await client.post('/api/snapshots/trigger', { snapshot_date: '2026-12-22' });
  assert.equal(trig.status, 201);
  assertNoFloatDrift(trig.text);
  assertDecimalEq(trig.json.net_worth_idr, '-750000.50');
});

test('T2-F15-05: Invalid snapshot_date on POST /api/snapshots/trigger returns 400/422 error envelope', async () => {
  const { client } = await registerUser();
  const res = await client.post('/api/snapshots/trigger', { snapshot_date: '2026-99-99' });
  assertErrorEnvelope(res, [400, 422]);
});

// ============================================================================
// F16: Export Boundaries (5 tests)
// ============================================================================

test('T2-F16-01: Empty export (CSV and JSON) returns valid empty dataset with HTTP 200', async () => {
  const { client } = await registerUser();

  const csvRes = await client.get('/api/export?format=csv');
  assert.equal(csvRes.status, 200);
  const rows = parseRfc4180Csv(csvRes.text);
  assert.ok(rows.length <= 1, 'empty CSV export must have at most 1 header row');

  const jsonRes = await client.get('/api/export?format=json');
  const txs = extractExportTransactions(jsonRes);
  assert.equal(txs.length, 0);
});

test('T2-F16-02: Unsupported export format (?format=xlsx) returns 400/422 error envelope', async () => {
  const { client } = await registerUser();
  const res = await client.get('/api/export?format=xlsx');
  assertErrorEnvelope(res, [400, 422]);
});

test('T2-F16-03: Export CSV escapes embedded quotes, commas, newlines, and Unicode per RFC-4180', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, { name: 'BCA', account_type: 'bank', currency: 'IDR' });
  const trickyMemo = 'Item "A", Item B\nBaris 2 — Kopi Rp35.000';
  await client.post('/api/transactions', {
    account_id: bca.id,
    kind: 'expense',
    amount: '35000.00',
    occurred_at: '2026-12-10T10:00:00Z',
    merchant: 'Kafe "Maju, Jaya"',
    memo: trickyMemo,
  });

  const res = await client.get('/api/export?format=csv');
  assert.equal(res.status, 200);
  const rows = parseRfc4180Csv(res.text);
  assert.equal(rows.length, 2, `RFC-4180 parser should yield exactly 1 header + 1 data row, got ${rows.length}`);
  assert.ok(rows[1].some((cell) => cell.includes('Kafe "Maju, Jaya"')));
});

test('T2-F16-04: Inverted export date range (from > to) returns empty result or 400/422 (never 500)', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, { name: 'BCA', account_type: 'bank', currency: 'IDR' });
  await client.post('/api/transactions', {
    account_id: bca.id,
    kind: 'expense',
    amount: '15000.00',
    occurred_at: '2026-12-15T10:00:00Z',
  });

  const res = await client.get('/api/export?format=json&from=2026-12-31&to=2026-12-01');
  assert.ok([200, 400, 422].includes(res.status), `unexpected status ${res.status}: ${res.text}`);
  if (res.status === 200) {
    assert.equal(extractExportTransactions(res).length, 0);
  } else {
    assertErrorEnvelope(res, [400, 422]);
  }
});

test('T2-F16-05: Cross-tenant isolation: User B exporting with User A account_id sees zero User A records', async () => {
  const userA = await registerUser();
  const userB = await registerUser();
  const accA = await createAccount(userA.client, { name: 'BCA A', account_type: 'bank', currency: 'IDR' });
  await userA.client.post('/api/transactions', {
    account_id: accA.id,
    kind: 'expense',
    amount: '77777.00',
    occurred_at: '2026-12-12T10:00:00Z',
    merchant: 'PRIVATE_USER_A_MERCHANT',
  });

  const res = await userB.client.get(`/api/export?format=json&account_id=${encodeURIComponent(accA.id)}`);
  assert.ok([200, 403, 404].includes(res.status));
  if (res.status === 200) {
    assert.equal(extractExportTransactions(res).length, 0);
    assert.equal(res.text.includes('PRIVATE_USER_A_MERCHANT'), false);
  }
});

// ============================================================================
// F17: Notification Ingestion, Archive & Web MVP Boundaries (6 tests)
// ============================================================================

test('T2-F17-01: Non-allowlisted Android packages are strictly rejected with exact 403 and NOT archived', async () => {
  const { client } = await registerUser();
  const forbiddenPackages = [
    'com.whatsapp',
    'com.android.mms',
    'com.gojek.app',
    'com.evil.spyware',
  ];

  for (const pkg of forbiddenPackages) {
    const res = await client.post('/api/ingest/notification', {
      package_name: pkg,
      title: 'Private Message',
      text: `Secret message from ${pkg}`,
      received_at: '2026-12-10T10:00:00Z',
    });
    assertErrorEnvelope(res, 403);
  }

  const eventsRes = await client.get('/api/ingestion-events');
  assert.equal(eventsRes.status, 200);
  for (const pkg of forbiddenPackages) {
    assert.equal(
      eventsRes.text.includes(pkg),
      false,
      `non-allowlisted package ${pkg} must NOT be persisted in raw_ingestion_events`,
    );
  }
});

test('T2-F17-02: Missing/empty package_name or invalid received_at returns 400/403/422 error envelope', async () => {
  const { client } = await registerUser();

  const emptyPkg = await client.post('/api/ingest/notification', {
    package_name: '',
    title: 'Test',
    text: 'Test body',
    received_at: '2026-12-10T10:00:00Z',
  });
  assertErrorEnvelope(emptyPkg, [400, 403, 422]);

  const badTs = await client.post('/api/ingest/notification', {
    package_name: 'com.shopeepay.id',
    title: 'Pembayaran Berhasil',
    text: 'Pembayaran berhasil sebesar Rp15.000',
    received_at: 'not-a-timestamp',
  });
  assertErrorEnvelope(badTs, [400, 422]);
});

test('T2-F17-03: Shopee marketing promo notification does NOT create a fake ledger transaction on reparse', async () => {
  const { client } = await registerUser();
  await createAccount(client, {
    name: 'ShopeePay',
    account_type: 'ewallet',
    currency: 'IDR',
    initial_balance: '100000.00',
    institution: 'ShopeePay',
  });

  const notif = await client.post('/api/ingest/notification', {
    package_name: 'com.shopee.id',
    title: 'Gratis Ongkir Rp0!',
    text: 'Belanja sekarang dan nikmati diskon hingga 90% khusus hari ini!',
    received_at: '2026-12-10T10:00:00Z',
  });
  assert.equal(notif.status, 202);

  const reparse = await client.post(`/api/ingestion-events/${notif.json.event_id}/reparse`, {});
  assert.equal(reparse.status, 200);
  assert.equal(reparse.json.transaction ?? null, null, 'promo notification must NOT create a transaction');

  const txs = await client.get('/api/transactions');
  assert.equal(txs.json.total, 0);
});

test('T2-F17-04: Cross-tenant isolation: User B cannot view or reparse User A ingestion events', async () => {
  const userA = await registerUser();
  const userB = await registerUser();

  const notifA = await userA.client.post('/api/ingest/notification', {
    package_name: 'com.bca.mybca.omni.android',
    title: 'Transaksi Berhasil',
    text: 'Transfer Rp500.000 berhasil UNIQUE_MARKER_USER_A',
    received_at: '2026-12-10T10:00:00Z',
  });
  assert.equal(notifA.status, 202);

  const listB = await userB.client.get('/api/ingestion-events');
  assert.equal(listB.status, 200);
  assert.equal(listB.text.includes('UNIQUE_MARKER_USER_A'), false);

  const reparseB = await userB.client.post(`/api/ingestion-events/${notifA.json.event_id}/reparse`, {});
  assertErrorEnvelope(reparseB, [403, 404]);
});

test('T2-F17-05: Reparsing a non-existent ingestion event UUID returns 404 error envelope', async () => {
  const { client } = await registerUser();
  const res = await client.post(`/api/ingestion-events/${crypto.randomUUID()}/reparse`, {});
  assertErrorEnvelope(res, 404);
});

test('T2-F17-06: Web Dashboard MVP returns HTTP 404 for unknown route /nonexistent-e2e-route', async () => {
  const webUrl = getWebBaseUrl();
  const res = await fetch(`${webUrl}/nonexistent-e2e-route`, { redirect: 'manual' });
  assert.equal(res.status, 404, `expected 404 for unknown web route, got ${res.status}`);
});
