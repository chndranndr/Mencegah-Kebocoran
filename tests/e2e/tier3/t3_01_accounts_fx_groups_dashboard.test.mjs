import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  assertErrorEnvelope,
  createAccount,
  createCategory,
  createGroup,
  extractExportTransactions,
  findCategoryByName,
  parseRfc4180Csv,
  registerUser,
} from '../lib/client.mjs';
import {
  addDec,
  assertDecimalEq,
  assertNoFloatDrift,
  cmpDec,
  mulRateToIdr,
  subDec,
  sumDec,
} from '../lib/decimal.mjs';

function addDaysIso(isoDate, deltaDays) {
  const d = new Date(`${String(isoDate).slice(0, 10)}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + deltaDays);
  return d.toISOString();
}

function daySpanInclusive(startIso, endIso) {
  const s = Date.parse(`${String(startIso).slice(0, 10)}T00:00:00Z`);
  const e = Date.parse(`${String(endIso).slice(0, 10)}T00:00:00Z`);
  return (e - s) / 86_400_000 + 1;
}

// ============================================================================
// Tier 3 (Part 1): Accounts, FX, Groups, Custom Closing Day & Dashboard (T3-01..T3-06)
// ============================================================================

test('T3-01: Auth register seed -> 2-level categories (Biaya Admin Bank seeded & tenant-isolated across 2 users)', async () => {
  const userA = await registerUser();
  const userB = await registerUser();

  const adminA = await findCategoryByName(userA.client, 'Biaya Admin Bank', 'expense');
  const adminB = await findCategoryByName(userB.client, 'Biaya Admin Bank', 'expense');
  assert.ok(adminA, 'User A must receive seeded Biaya Admin Bank category on register');
  assert.ok(adminB, 'User B must receive seeded Biaya Admin Bank category on register');
  assert.notEqual(
    adminA.id,
    adminB.id,
    'Seeded Biaya Admin Bank categories must be distinct per tenant',
  );

  // User A creates a 2-level hierarchy (parent + child)
  const parentA = await createCategory(userA.client, {
    name: 'Pengeluaran Rumah Tangga A',
    direction: 'expense',
  });
  const childA = await createCategory(userA.client, {
    name: 'Listrik & Air A',
    direction: 'expense',
    parent_id: parentA.id,
  });
  assert.equal(childA.parent_id, parentA.id);

  // User B must NOT see User A's categories and must NOT attach a child under User A's parent
  const catsBRes = await userB.client.get('/api/categories');
  assert.equal(catsBRes.status, 200);
  const idsB = new Set((catsBRes.json?.categories || []).map((c) => c.id));
  assert.equal(idsB.has(parentA.id), false, 'User B must not see User A parent category');
  assert.equal(idsB.has(childA.id), false, 'User B must not see User A child category');

  const crossAttach = await userB.client.post('/api/categories', {
    name: 'Cross Tenant Child',
    direction: 'expense',
    parent_id: parentA.id,
  });
  assertErrorEnvelope(crossAttach, [400, 403, 404, 422]);
});

test('T3-02: Custom closing_day=25 (PATCH /api/me) -> Dashboard summary & Daily calendar period shift & sum consistency', async () => {
  const { client } = await registerUser({ closing_day: 1 });
  const bca = await createAccount(client, {
    name: 'BCA Gajian',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '3000000.00',
  });

  // Shift user closing_day from 1 -> 25 via PATCH /api/me
  const patchRes = await client.patch('/api/me', { closing_day: 25 });
  assert.equal(patchRes.status, 200, `PATCH /api/me failed: ${patchRes.text}`);
  assert.equal(patchRes.json.user.closing_day, 25);

  // Discover exact shifted period bounds dynamically
  const probe = await client.get('/api/dashboard/summary?month=2026-12');
  assert.equal(probe.status, 200);
  const { start, end, closing_day } = probe.json.period;
  assert.equal(closing_day, 25);
  const span = daySpanInclusive(start, end);
  assert.ok(span >= 28 && span <= 31, `expected 28..31 days, got ${span} (${start}..${end})`);

  // Inside shifted period: salary + 2 expenses on different days
  const dIn1 = addDaysIso(start, 1);
  const dIn2 = addDaysIso(start, 4);
  const dIn3 = addDaysIso(start, 10);
  // Outside shifted period: before start and after end
  const dBefore = addDaysIso(start, -3);
  const dAfter = addDaysIso(end, 3);

  assert.equal(
    (await client.post('/api/transactions', { account_id: bca.id, kind: 'income', amount: '12000000.00', occurred_at: dIn1, memo: 'Gaji' })).status,
    201,
  );
  assert.equal(
    (await client.post('/api/transactions', { account_id: bca.id, kind: 'expense', amount: '450000.25', occurred_at: dIn2, memo: 'Belanja' })).status,
    201,
  );
  assert.equal(
    (await client.post('/api/transactions', { account_id: bca.id, kind: 'expense', amount: '149999.75', occurred_at: dIn3, memo: 'Transport' })).status,
    201,
  );
  assert.equal(
    (await client.post('/api/transactions', { account_id: bca.id, kind: 'expense', amount: '999000.00', occurred_at: dBefore, memo: 'Periode Lalu' })).status,
    201,
  );
  assert.equal(
    (await client.post('/api/transactions', { account_id: bca.id, kind: 'income', amount: '888000.00', occurred_at: dAfter, memo: 'Periode Depan' })).status,
    201,
  );

  const summaryRes = await client.get('/api/dashboard/summary?month=2026-12');
  const calRes = await client.get('/api/dashboard/calendar?month=2026-12');
  assert.equal(summaryRes.status, 200);
  assert.equal(calRes.status, 200);
  assertNoFloatDrift(summaryRes.text);
  assertNoFloatDrift(calRes.text);

  assert.equal(String(calRes.json.period.start).slice(0, 10), String(start).slice(0, 10));
  assert.equal(String(calRes.json.period.end).slice(0, 10), String(end).slice(0, 10));

  assertDecimalEq(summaryRes.json.total_income, '12000000.00');
  assertDecimalEq(summaryRes.json.total_expense, '600000.00');
  assertDecimalEq(summaryRes.json.net_cashflow, '11400000.00');

  const days = calRes.json.days || [];
  const calIncomeSum = sumDec(days.map((d) => d.income));
  const calExpenseSum = sumDec(days.map((d) => d.expense));
  const calNetSum = sumDec(days.map((d) => d.net));

  assertDecimalEq(calIncomeSum, summaryRes.json.total_income, 'calendar income sum matches summary');
  assertDecimalEq(calExpenseSum, summaryRes.json.total_expense, 'calendar expense sum matches summary');
  assertDecimalEq(calNetSum, summaryRes.json.net_cashflow, 'calendar net sum matches summary');
});

test('T3-03: Custom closing_day=25 -> Monthly budget cycle alignment (spent, remaining, usage_pct, safe_to_spend_daily)', async () => {
  const { client } = await registerUser({ closing_day: 25 });
  const bca = await createAccount(client, {
    name: 'BCA Budget 25',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '10000000.00',
  });
  const catMakan = await createCategory(client, { name: 'Konsumsi Bulanan', direction: 'expense' });

  const bCreate = await client.post('/api/budgets', {
    category_id: catMakan.id,
    amount_limit: '2000000.00',
    currency: 'IDR',
  });
  assert.equal(bCreate.status, 201);
  const budgetId = bCreate.json.budget.id;

  const bProbe = await client.get('/api/budgets?month=2026-12');
  assert.equal(bProbe.status, 200);
  const { start, end } = bProbe.json.period;

  // Inside shifted period: 500000.00 + 300000.00 = 800000.00 (40.00% of 2,000,000)
  assert.equal(
    (await client.post('/api/transactions', { account_id: bca.id, category_id: catMakan.id, kind: 'expense', amount: '500000.00', occurred_at: addDaysIso(start, 2) })).status,
    201,
  );
  assert.equal(
    (await client.post('/api/transactions', { account_id: bca.id, category_id: catMakan.id, kind: 'expense', amount: '300000.00', occurred_at: addDaysIso(start, 5) })).status,
    201,
  );
  // Outside shifted period: must NOT count toward 2026-12 budget
  assert.equal(
    (await client.post('/api/transactions', { account_id: bca.id, category_id: catMakan.id, kind: 'expense', amount: '1500000.00', occurred_at: addDaysIso(start, -4) })).status,
    201,
  );
  assert.equal(
    (await client.post('/api/transactions', { account_id: bca.id, category_id: catMakan.id, kind: 'expense', amount: '700000.00', occurred_at: addDaysIso(end, 4) })).status,
    201,
  );

  const bRes = await client.get('/api/budgets?month=2026-12');
  assert.equal(bRes.status, 200);
  assertNoFloatDrift(bRes.text);
  const b = (bRes.json.budgets || []).find((item) => item.id === budgetId);
  assert.ok(b, 'created budget must be present in GET /api/budgets');
  assertDecimalEq(b.amount_limit, '2000000.00');
  assertDecimalEq(b.spent, '800000.00');
  assertDecimalEq(b.remaining, '1200000.00');
  assertDecimalEq(b.usage_pct, '40.00');
  assert.ok(
    cmpDec(b.safe_to_spend_daily, '0.00') >= 0,
    `expected non-negative safe_to_spend_daily, got ${b.safe_to_spend_daily}`,
  );
});

test('T3-04: Account groups (Operasional Harian vs Dana Darurat) -> Dashboard summary & calendar group_id isolation', async () => {
  const { client } = await registerUser();
  const gOps = await createGroup(client, 'Operasional Harian');
  const gEmerg = await createGroup(client, 'Dana Darurat');

  const bcaOps = await createAccount(client, {
    name: 'BCA Operasional',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '4000000.00',
    group_id: gOps.id,
  });
  const spayOps = await createAccount(client, {
    name: 'ShopeePay Operasional',
    account_type: 'ewallet',
    currency: 'IDR',
    initial_balance: '500000.00',
    group_id: gOps.id,
  });
  const rdpuEmerg = await createAccount(client, {
    name: 'RDPU Dana Darurat',
    account_type: 'investment',
    currency: 'IDR',
    initial_balance: '25000000.00',
    group_id: gEmerg.id,
  });

  // Transactions in Operasional Harian on 2026-12-08
  assert.equal(
    (await client.post('/api/transactions', { account_id: bcaOps.id, kind: 'income', amount: '8000000.00', occurred_at: '2026-12-08T08:00:00Z' })).status,
    201,
  );
  assert.equal(
    (await client.post('/api/transactions', { account_id: spayOps.id, kind: 'expense', amount: '125000.00', occurred_at: '2026-12-08T12:00:00Z' })).status,
    201,
  );
  // Transaction in Dana Darurat on same day
  assert.equal(
    (await client.post('/api/transactions', { account_id: rdpuEmerg.id, kind: 'income', amount: '350000.00', occurred_at: '2026-12-08T16:00:00Z' })).status,
    201,
  );

  const opsDash = await client.get(`/api/dashboard/summary?month=2026-12&group_id=${encodeURIComponent(gOps.id)}`);
  const emergDash = await client.get(`/api/dashboard/summary?month=2026-12&group_id=${encodeURIComponent(gEmerg.id)}`);
  const allDash = await client.get('/api/dashboard/summary?month=2026-12');
  assert.equal(opsDash.status, 200);
  assert.equal(emergDash.status, 200);
  assert.equal(allDash.status, 200);
  assertNoFloatDrift(opsDash.text);
  assertNoFloatDrift(emergDash.text);

  // Ops net worth: 4,000,000 + 8,000,000 + 500,000 - 125,000 = 12,375,000.00
  assertDecimalEq(opsDash.json.net_worth_idr, '12375000.00');
  assertDecimalEq(opsDash.json.total_income, '8000000.00');
  assertDecimalEq(opsDash.json.total_expense, '125000.00');

  // Emerg net worth: 25,000,000 + 350,000 = 25,350,000.00
  assertDecimalEq(emergDash.json.net_worth_idr, '25350000.00');
  assertDecimalEq(emergDash.json.total_income, '350000.00');
  assertDecimalEq(emergDash.json.total_expense, '0.00');

  // Combined equals sum of groups
  assertDecimalEq(
    allDash.json.net_worth_idr,
    addDec(opsDash.json.net_worth_idr, emergDash.json.net_worth_idr),
  );

  // Calendar scoped to Operasional Harian excludes Dana Darurat's 350k income
  const opsCal = await client.get(`/api/dashboard/calendar?month=2026-12&group_id=${encodeURIComponent(gOps.id)}`);
  assert.equal(opsCal.status, 200);
  const dec8 = (opsCal.json.days || []).find((d) => String(d.date).startsWith('2026-12-08'));
  assert.ok(dec8, '2026-12-08 must appear in Operasional calendar');
  assertDecimalEq(dec8.income, '8000000.00');
  assertDecimalEq(dec8.expense, '125000.00');
  assertDecimalEq(dec8.net, '7875000.00');
  assert.equal(dec8.transaction_count, 2);
});

test('T3-05: Account groups -> Daily asset snapshots (group_id filter) + JSON/CSV export (group_id filter)', async () => {
  const { client } = await registerUser();
  const gOps = await createGroup(client, 'Operasional Snapshot');
  const gSav = await createGroup(client, 'Tabungan Snapshot');

  const aOps = await createAccount(client, {
    name: 'BCA Harian',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '2000000.00',
    group_id: gOps.id,
  });
  const aSav = await createAccount(client, {
    name: 'Deposito Darurat',
    account_type: 'investment',
    currency: 'IDR',
    initial_balance: '10000000.00',
    group_id: gSav.id,
  });

  assert.equal(
    (await client.post('/api/transactions', { account_id: aOps.id, kind: 'expense', amount: '75000.50', occurred_at: '2026-12-11T09:00:00Z', merchant: 'OPS_MERCHANT' })).status,
    201,
  );
  assert.equal(
    (await client.post('/api/transactions', { account_id: aSav.id, kind: 'income', amount: '250000.00', occurred_at: '2026-12-11T10:00:00Z', merchant: 'SAV_MERCHANT' })).status,
    201,
  );

  const trig = await client.post('/api/snapshots/trigger', { snapshot_date: '2026-12-11' });
  assert.equal(trig.status, 201, `snapshot trigger failed: ${trig.text}`);
  assertNoFloatDrift(trig.text);
  // 1,924,999.50 + 10,250,000.00 = 12,174,999.50
  assertDecimalEq(trig.json.net_worth_idr, '12174999.50');

  const snapOps = await client.get(`/api/snapshots?range=ALL&group_id=${encodeURIComponent(gOps.id)}`);
  assert.equal(snapOps.status, 200);
  assertNoFloatDrift(snapOps.text);
  const pt = (snapOps.json.series || []).find((s) => String(s.date).startsWith('2026-12-11'));
  assert.ok(pt, '2026-12-11 snapshot point must exist for Operasional group');
  assertDecimalEq(pt.net_worth_idr, '1924999.50');

  // JSON export scoped to gOps
  const jsonExp = await client.get(`/api/export?format=json&group_id=${encodeURIComponent(gOps.id)}`);
  assertNoFloatDrift(jsonExp.text);
  const exported = extractExportTransactions(jsonExp);
  assert.equal(exported.length, 1);
  assertDecimalEq(exported[0].amount, '75000.50');

  // CSV export scoped to gSav
  const csvExp = await client.get(`/api/export?format=csv&group_id=${encodeURIComponent(gSav.id)}`);
  assert.equal(csvExp.status, 200);
  const rows = parseRfc4180Csv(csvExp.text);
  assert.equal(rows.length, 2, 'CSV scoped to gSav must have header + 1 row');
  assert.ok(csvExp.text.includes('SAV_MERCHANT'));
  assert.equal(csvExp.text.includes('OPS_MERCHANT'), false);
});

test('T3-06: Multi-currency accounts (IDR + USD + JPY) + PUT /api/exchange-rates -> exact BigInt idr_balance & net_worth_idr revaluation', async () => {
  const { client } = await registerUser();

  assert.equal((await client.put('/api/exchange-rates', { currency: 'USD', rate_to_idr: '16000.000000' })).status, 200);
  assert.equal((await client.put('/api/exchange-rates', { currency: 'JPY', rate_to_idr: '105.500000' })).status, 200);

  const idrAcc = await createAccount(client, {
    name: 'BCA IDR',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '5000000.00',
  });
  const usdAcc = await createAccount(client, {
    name: 'Poket Valas USD',
    account_type: 'bank',
    currency: 'USD',
    initial_balance: '250.00',
  });
  const jpyAcc = await createAccount(client, {
    name: 'Poket Valas JPY',
    account_type: 'bank',
    currency: 'JPY',
    initial_balance: '10000.00',
  });

  // Initial valuation:
  // IDR: 5,000,000.00
  // USD: 250.00 * 16000.000000 = 4,000,000.00
  // JPY: 10000.00 * 105.500000 = 1,055,000.00
  // Total = 10,055,000.00
  const expectedUsd1 = mulRateToIdr('250.00', '16000.000000');
  const expectedJpy1 = mulRateToIdr('10000.00', '105.500000');
  const expectedNw1 = sumDec(['5000000.00', expectedUsd1, expectedJpy1]);

  const accList1 = await client.get('/api/accounts');
  assert.equal(accList1.status, 200);
  assertNoFloatDrift(accList1.text);
  assertDecimalEq(accList1.json.accounts.find((a) => a.id === idrAcc.id).idr_balance, '5000000.00');
  assertDecimalEq(accList1.json.accounts.find((a) => a.id === usdAcc.id).idr_balance, expectedUsd1);
  assertDecimalEq(accList1.json.accounts.find((a) => a.id === jpyAcc.id).idr_balance, expectedJpy1);

  const dash1 = await client.get('/api/dashboard/summary?month=2026-12');
  assert.equal(dash1.status, 200);
  assertNoFloatDrift(dash1.text);
  assertDecimalEq(dash1.json.net_worth_idr, expectedNw1);

  // Revalue USD and JPY rates
  assert.equal((await client.put('/api/exchange-rates', { currency: 'USD', rate_to_idr: '16400.250000' })).status, 200);
  assert.equal((await client.put('/api/exchange-rates', { currency: 'JPY', rate_to_idr: '110.250000' })).status, 200);

  // New valuation:
  // USD: 250.00 * 16400.250000 = 4,100,062.50
  // JPY: 10000.00 * 110.250000 = 1,102,500.00
  // Total = 10,202,562.50
  const expectedUsd2 = mulRateToIdr('250.00', '16400.250000');
  const expectedJpy2 = mulRateToIdr('10000.00', '110.250000');
  const expectedNw2 = sumDec(['5000000.00', expectedUsd2, expectedJpy2]);

  const accList2 = await client.get('/api/accounts');
  assert.equal(accList2.status, 200);
  assertNoFloatDrift(accList2.text);
  assertDecimalEq(accList2.json.accounts.find((a) => a.id === usdAcc.id).idr_balance, expectedUsd2);
  assertDecimalEq(accList2.json.accounts.find((a) => a.id === jpyAcc.id).idr_balance, expectedJpy2);

  const dash2 = await client.get('/api/dashboard/summary?month=2026-12');
  assert.equal(dash2.status, 200);
  assertDecimalEq(dash2.json.net_worth_idr, expectedNw2);
  assertDecimalEq(subDec(dash2.json.net_worth_idr, dash1.json.net_worth_idr), '147562.50');
});
