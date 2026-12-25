import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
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
  assertNoFloatDrift,
  isDecimalString,
  subDec,
} from '../lib/decimal.mjs';
import { ANDROID_ALLOWLIST, buildMalformedBcaCsv } from '../lib/fixtures.mjs';

function daysBetweenIsoDates(startIso, endIso) {
  const s = new Date(`${startIso.slice(0, 10)}T00:00:00Z`).getTime();
  const e = new Date(`${endIso.slice(0, 10)}T00:00:00Z`).getTime();
  return Math.round((e - s) / 86_400_000) + 1;
}

function addDaysIso(isoDate, deltaDays) {
  const d = new Date(`${isoDate.slice(0, 10)}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + deltaDays);
  return d.toISOString();
}

// ============================================================================
// F13: Dashboard Overview, Custom Closing Day & Daily Calendar (5 tests)
// ============================================================================

test('T1-F13-01: GET /api/dashboard/summary returns exact cashflow, net_worth_idr, and completes < 500ms', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '5000000.00',
  });
  const cc = await createAccount(client, {
    name: 'Kartu Kredit BCA',
    account_type: 'credit_card',
    currency: 'IDR',
    initial_balance: '0.00',
  });

  await client.post('/api/transactions', {
    account_id: bca.id,
    kind: 'income',
    amount: '10000000.00',
    occurred_at: '2026-12-05T09:00:00Z',
  });
  await client.post('/api/transactions', {
    account_id: bca.id,
    kind: 'expense',
    amount: '2500000.00',
    occurred_at: '2026-12-06T09:00:00Z',
  });
  await client.post('/api/transactions', {
    account_id: cc.id,
    kind: 'expense',
    amount: '500000.00',
    occurred_at: '2026-12-07T09:00:00Z',
  });

  const res = await client.get('/api/dashboard/summary?month=2026-12');
  assert.equal(res.status, 200, `dashboard summary failed: ${res.text}`);
  assertNoFloatDrift(res.text);
  assert.ok(res.durationMs < 500, `dashboard summary exceeded 500ms SLA: ${Math.round(res.durationMs)}ms`);
  assertDecimalEq(res.json.total_income, '10000000.00');
  assertDecimalEq(res.json.total_expense, '3000000.00');
  assertDecimalEq(res.json.net_cashflow, '7000000.00');
  // BCA=12500000 + CC=-500000 => 12000000
  assertDecimalEq(res.json.net_worth_idr, '12000000.00');
  assert.ok(Array.isArray(res.json.category_breakdown));
  assert.ok(Array.isArray(res.json.account_balances));
});

test('T1-F13-02: GET /api/dashboard/summary?group_id=... filters net worth and cashflow by account group', async () => {
  const { client } = await registerUser();
  const gOps = await createGroup(client, 'Operasional');
  const gInv = await createGroup(client, 'Investasi');

  const bca = await createAccount(client, {
    name: 'BCA Ops',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '1000000.00',
    group_id: gOps.id,
  });
  const inv = await createAccount(client, {
    name: 'RDPU',
    account_type: 'investment',
    currency: 'IDR',
    initial_balance: '5000000.00',
    group_id: gInv.id,
  });

  await client.post('/api/transactions', {
    account_id: bca.id,
    kind: 'expense',
    amount: '200000.00',
    occurred_at: '2026-12-04T10:00:00Z',
  });
  await client.post('/api/transactions', {
    account_id: inv.id,
    kind: 'income',
    amount: '100000.00',
    occurred_at: '2026-12-04T10:00:00Z',
  });

  const opsDash = await client.get(`/api/dashboard/summary?month=2026-12&group_id=${encodeURIComponent(gOps.id)}`);
  assert.equal(opsDash.status, 200);
  assertDecimalEq(opsDash.json.total_expense, '200000.00');
  assertDecimalEq(opsDash.json.total_income, '0.00');
  assertDecimalEq(opsDash.json.net_worth_idr, '800000.00');
});

test('T1-F13-03: Custom closing_day=25 sets valid 28-31 day period and includes/excludes transactions accurately', async () => {
  const { client } = await registerUser({ closing_day: 25 });
  const bca = await createAccount(client, {
    name: 'BCA Gajian 25',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '5000000.00',
  });

  const probe = await client.get('/api/dashboard/summary?month=2026-12');
  assert.equal(probe.status, 200);
  const { start, end, closing_day } = probe.json.period;
  assert.equal(closing_day, 25);
  const span = daysBetweenIsoDates(start, end);
  assert.ok(span >= 28 && span <= 31, `expected 28..31 day period span, got ${span} (${start}..${end})`);

  // Inside period: start + 2 days; outside period: start - 3 days and end + 3 days
  await client.post('/api/transactions', {
    account_id: bca.id,
    kind: 'expense',
    amount: '111000.00',
    occurred_at: addDaysIso(start, 2),
  });
  await client.post('/api/transactions', {
    account_id: bca.id,
    kind: 'expense',
    amount: '222000.00',
    occurred_at: addDaysIso(start, -3),
  });
  await client.post('/api/transactions', {
    account_id: bca.id,
    kind: 'expense',
    amount: '333000.00',
    occurred_at: addDaysIso(end, 3),
  });

  const summary = await client.get('/api/dashboard/summary?month=2026-12');
  assert.equal(summary.status, 200);
  assertDecimalEq(summary.json.total_expense, '111000.00');
});

test('T1-F13-04: GET /api/dashboard/calendar aggregates daily income, expense, net, and transaction_count', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA Calendar',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '2000000.00',
  });

  await client.post('/api/transactions', {
    account_id: bca.id,
    kind: 'income',
    amount: '500000.00',
    occurred_at: '2026-12-10T08:00:00Z',
  });
  await client.post('/api/transactions', {
    account_id: bca.id,
    kind: 'expense',
    amount: '125000.00',
    occurred_at: '2026-12-10T12:00:00Z',
  });
  await client.post('/api/transactions', {
    account_id: bca.id,
    kind: 'expense',
    amount: '75000.00',
    occurred_at: '2026-12-10T18:00:00Z',
  });

  const calRes = await client.get('/api/dashboard/calendar?month=2026-12');
  assert.equal(calRes.status, 200, `calendar failed: ${calRes.text}`);
  assertNoFloatDrift(calRes.text);
  const dec10 = (calRes.json?.days || []).find((d) => String(d.date).startsWith('2026-12-10'));
  assert.ok(dec10, '2026-12-10 entry must exist in daily calendar');
  assertDecimalEq(dec10.income, '500000.00');
  assertDecimalEq(dec10.expense, '200000.00');
  assertDecimalEq(dec10.net, '300000.00');
  assert.equal(dec10.transaction_count, 3);
});

test('T1-F13-05: GET /api/dashboard/calendar?group_id=... scopes daily calendar totals to group', async () => {
  const { client } = await registerUser();
  const g1 = await createGroup(client, 'Grup A');
  const g2 = await createGroup(client, 'Grup B');

  const a1 = await createAccount(client, {
    name: 'Akun A',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '1000000.00',
    group_id: g1.id,
  });
  const a2 = await createAccount(client, {
    name: 'Akun B',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '1000000.00',
    group_id: g2.id,
  });

  await client.post('/api/transactions', {
    account_id: a1.id,
    kind: 'expense',
    amount: '40000.00',
    occurred_at: '2026-12-15T10:00:00Z',
  });
  await client.post('/api/transactions', {
    account_id: a2.id,
    kind: 'expense',
    amount: '90000.00',
    occurred_at: '2026-12-15T11:00:00Z',
  });

  const cal = await client.get(`/api/dashboard/calendar?month=2026-12&group_id=${encodeURIComponent(g1.id)}`);
  assert.equal(cal.status, 200);
  const dec15 = (cal.json?.days || []).find((d) => String(d.date).startsWith('2026-12-15'));
  assert.ok(dec15);
  assertDecimalEq(dec15.expense, '40000.00');
  assert.equal(dec15.transaction_count, 1);
});

// ============================================================================
// F14: Monthly Budgets, Burn Rate & Safe-to-Spend (5 tests)
// ============================================================================

test('T1-F14-01: POST /api/budgets creates a category budget with exact decimal string amount_limit', async () => {
  const { client } = await registerUser();
  const cat = await createCategory(client, { name: 'Makan & Kopi', direction: 'expense' });

  const res = await client.post('/api/budgets', {
    category_id: cat.id,
    amount_limit: '1500000.00',
    currency: 'IDR',
  });
  assert.equal(res.status, 201, `create budget failed: ${res.text}`);
  assertNoFloatDrift(res.text);
  assert.equal(res.json.budget.category_id, cat.id);
  assertDecimalEq(res.json.budget.amount_limit, '1500000.00');
});

test('T1-F14-02: POST /api/budgets creates an overall monthly budget with category_id=null', async () => {
  const { client } = await registerUser();
  const res = await client.post('/api/budgets', {
    category_id: null,
    amount_limit: '5000000.00',
    currency: 'IDR',
  });
  assert.equal(res.status, 201, `create overall budget failed: ${res.text}`);
  assertNoFloatDrift(res.text);
  assert.equal(res.json.budget.category_id ?? null, null);
  assertDecimalEq(res.json.budget.amount_limit, '5000000.00');
});

test('T1-F14-03: GET /api/budgets computes spent, remaining, usage_pct, safe_to_spend_daily, projected_end_of_month', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '5000000.00',
  });
  const cat = await createCategory(client, { name: 'Makan Siang', direction: 'expense' });

  const created = await client.post('/api/budgets', {
    category_id: cat.id,
    amount_limit: '1000000.00',
  });
  assert.equal(created.status, 201);

  await client.post('/api/transactions', {
    account_id: bca.id,
    category_id: cat.id,
    kind: 'expense',
    amount: '250000.00',
    occurred_at: '2026-12-05T12:00:00Z',
  });

  const listRes = await client.get('/api/budgets?month=2026-12');
  assert.equal(listRes.status, 200, `GET budgets failed: ${listRes.text}`);
  assertNoFloatDrift(listRes.text);

  const b = (listRes.json?.budgets || []).find((x) => x.id === created.json.budget.id);
  assert.ok(b, 'created budget must appear in GET /api/budgets');
  assertDecimalEq(b.amount_limit, '1000000.00');
  assertDecimalEq(b.spent, '250000.00');
  assertDecimalEq(b.remaining, subDec('1000000.00', '250000.00'));
  assertDecimalEq(b.usage_pct, '25.00');
  assert.ok(isDecimalString(b.safe_to_spend_daily));
  assert.ok(isDecimalString(b.projected_end_of_month));
});

test('T1-F14-04: PATCH /api/budgets/:id updates amount_limit and recalculates remaining & usage_pct', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '3000000.00',
  });
  const cat = await createCategory(client, { name: 'Hiburan Uji', direction: 'expense' });

  const created = await client.post('/api/budgets', {
    category_id: cat.id,
    amount_limit: '500000.00',
  });
  assert.equal(created.status, 201);
  await client.post('/api/transactions', {
    account_id: bca.id,
    category_id: cat.id,
    kind: 'expense',
    amount: '200000.00',
    occurred_at: '2026-12-08T19:00:00Z',
  });

  const patchRes = await client.patch(`/api/budgets/${created.json.budget.id}`, {
    amount_limit: '1000000.00',
  });
  assert.equal(patchRes.status, 200);
  assertDecimalEq(patchRes.json.budget.amount_limit, '1000000.00');

  const getRes = await client.get('/api/budgets?month=2026-12');
  const b = getRes.json.budgets.find((x) => x.id === created.json.budget.id);
  assertDecimalEq(b.remaining, '800000.00');
  assertDecimalEq(b.usage_pct, '20.00');
});

test('T1-F14-05: DELETE /api/budgets/:id removes budget with HTTP 204', async () => {
  const { client } = await registerUser();
  const created = await client.post('/api/budgets', { amount_limit: '2000000.00' });
  assert.equal(created.status, 201);

  const delRes = await client.delete(`/api/budgets/${created.json.budget.id}`);
  assert.equal(delRes.status, 204);

  const listRes = await client.get('/api/budgets?month=2026-12');
  assert.equal((listRes.json?.budgets || []).some((b) => b.id === created.json.budget.id), false);
});

// ============================================================================
// F15: Daily Asset Snapshots & Net Worth History (5 tests)
// ============================================================================

test('T1-F15-01: POST /api/snapshots/trigger captures daily snapshot with exact net_worth_idr and count', async () => {
  const { client } = await registerUser();
  await createAccount(client, {
    name: 'BCA',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '8000000.00',
  });
  await createAccount(client, {
    name: 'ShopeePay',
    account_type: 'ewallet',
    currency: 'IDR',
    initial_balance: '500000.00',
  });

  const res = await client.post('/api/snapshots/trigger', { snapshot_date: '2026-12-15' });
  assert.equal(res.status, 201, `snapshot trigger failed: ${res.text}`);
  assertNoFloatDrift(res.text);
  assert.equal(res.json.snapshot_date, '2026-12-15');
  assert.equal(res.json.count, 2);
  assertDecimalEq(res.json.net_worth_idr, '8500000.00');
});

test('T1-F15-02: GET /api/snapshots?range=1M returns triggered date in series with exact net_worth_idr', async () => {
  const { client } = await registerUser();
  await createAccount(client, {
    name: 'BCA',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '4200000.00',
  });

  const todayIso = new Date().toISOString().slice(0, 10);
  const trig = await client.post('/api/snapshots/trigger', { snapshot_date: todayIso });
  assert.equal(trig.status, 201);

  const res = await client.get('/api/snapshots?range=1M');
  assert.equal(res.status, 200, `GET snapshots failed: ${res.text}`);
  assertNoFloatDrift(res.text);
  const point = (res.json?.series || []).find((s) => String(s.date).startsWith(todayIso));
  assert.ok(point, `expected snapshot point for ${todayIso} in series`);
  assertDecimalEq(point.net_worth_idr, '4200000.00');
});

test('T1-F15-03: GET /api/snapshots supports all ranges (1M, 3M, 6M, 1Y, ALL) with zero float drift', async () => {
  const { client } = await registerUser();
  await createAccount(client, {
    name: 'BCA',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '1000000.00',
  });
  await client.post('/api/snapshots/trigger', { snapshot_date: '2026-12-01' });

  for (const range of ['1M', '3M', '6M', '1Y', 'ALL']) {
    const res = await client.get(`/api/snapshots?range=${range}`);
    assert.equal(res.status, 200, `range=${range} failed: ${res.text}`);
    assertNoFloatDrift(res.text);
    assert.ok(Array.isArray(res.json.series));
    assert.ok(Array.isArray(res.json.allocation));
  }
});

test('T1-F15-04: GET /api/snapshots returns asset allocation breakdown by account_type with decimal share_pct', async () => {
  const { client } = await registerUser();
  await createAccount(client, {
    name: 'BCA',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '6000000.00',
  });
  await createAccount(client, {
    name: 'RDPU',
    account_type: 'investment',
    currency: 'IDR',
    initial_balance: '4000000.00',
  });
  await client.post('/api/snapshots/trigger', { snapshot_date: '2026-12-10' });

  const res = await client.get('/api/snapshots?range=ALL');
  assert.equal(res.status, 200);
  assertNoFloatDrift(res.text);

  const alloc = res.json.allocation || [];
  const bankAlloc = alloc.find((a) => a.account_type === 'bank');
  const invAlloc = alloc.find((a) => a.account_type === 'investment');
  assert.ok(bankAlloc && invAlloc);
  assertDecimalEq(bankAlloc.idr_balance, '6000000.00');
  assertDecimalEq(invAlloc.idr_balance, '4000000.00');
  assertDecimalEq(bankAlloc.share_pct, '60.00');
  assertDecimalEq(invAlloc.share_pct, '40.00');
});

test('T1-F15-05: GET /api/snapshots?range=ALL&group_id=... filters snapshot series to selected group', async () => {
  const { client } = await registerUser();
  const g1 = await createGroup(client, 'Pribadi');
  const g2 = await createGroup(client, 'Darurat');

  await createAccount(client, {
    name: 'BCA Pribadi',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '3000000.00',
    group_id: g1.id,
  });
  await createAccount(client, {
    name: 'BCA Darurat',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '7000000.00',
    group_id: g2.id,
  });
  await client.post('/api/snapshots/trigger', { snapshot_date: '2026-12-12' });

  const res = await client.get(`/api/snapshots?range=ALL&group_id=${encodeURIComponent(g1.id)}`);
  assert.equal(res.status, 200);
  assertNoFloatDrift(res.text);
  const pt = (res.json.series || []).find((s) => String(s.date).startsWith('2026-12-12'));
  assert.ok(pt);
  assertDecimalEq(pt.net_worth_idr, '3000000.00');
});

// ============================================================================
// F16: Data Portability & Export (5 tests)
// ============================================================================

test('T1-F16-01: GET /api/export?format=csv returns valid RFC-4180 CSV with exact decimal amounts', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '2000000.00',
  });
  await client.post('/api/transactions', {
    account_id: bca.id,
    kind: 'expense',
    amount: '123456.75',
    occurred_at: '2026-12-03T10:00:00Z',
    merchant: 'Warung "Sederhana", Jakarta',
    memo: 'Makan siang, berdua',
  });

  const res = await client.get('/api/export?format=csv');
  assert.equal(res.status, 200, `CSV export failed: ${res.text}`);
  assert.ok((res.headers.get('content-type') || '').includes('text/csv'));
  const rows = parseRfc4180Csv(res.text);
  assert.ok(rows.length >= 2, 'CSV export must include header + at least 1 data row');
  const flat = rows.slice(1).flat().join(' ');
  assert.ok(flat.includes('123456.75'), `CSV export missing exact decimal amount: ${res.text}`);
  assert.ok(flat.includes('Warung "Sederhana", Jakarta'), 'RFC-4180 quoting must preserve commas & quotes');
});

test('T1-F16-02: GET /api/export?format=json returns decimal-string transactions with zero float drift', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '1000000.00',
  });
  await client.post('/api/transactions', {
    account_id: bca.id,
    kind: 'expense',
    amount: '88500.25',
    occurred_at: '2026-12-04T10:00:00Z',
    merchant: 'Alfamart',
  });

  const res = await client.get('/api/export?format=json');
  assertNoFloatDrift(res.text);
  const txs = extractExportTransactions(res);
  assert.equal(txs.length, 1);
  assertDecimalEq(txs[0].amount, '88500.25');
});

test('T1-F16-03: GET /api/export?format=json&account_id=... exports only target account transactions', async () => {
  const { client } = await registerUser();
  const a1 = await createAccount(client, { name: 'A1', account_type: 'bank', currency: 'IDR', initial_balance: '1000000.00' });
  const a2 = await createAccount(client, { name: 'A2', account_type: 'cash', currency: 'IDR', initial_balance: '1000000.00' });

  await client.post('/api/transactions', { account_id: a1.id, kind: 'expense', amount: '11000.00', occurred_at: '2026-12-05T10:00:00Z' });
  await client.post('/api/transactions', { account_id: a2.id, kind: 'expense', amount: '22000.00', occurred_at: '2026-12-05T11:00:00Z' });

  const res = await client.get(`/api/export?format=json&account_id=${encodeURIComponent(a1.id)}`);
  const txs = extractExportTransactions(res);
  assert.equal(txs.length, 1);
  assertDecimalEq(txs[0].amount, '11000.00');
});

test('T1-F16-04: GET /api/export?format=json&group_id=... exports only transactions in selected group', async () => {
  const { client } = await registerUser();
  const g1 = await createGroup(client, 'Group Export 1');
  const g2 = await createGroup(client, 'Group Export 2');
  const a1 = await createAccount(client, { name: 'A1', account_type: 'bank', currency: 'IDR', group_id: g1.id });
  const a2 = await createAccount(client, { name: 'A2', account_type: 'bank', currency: 'IDR', group_id: g2.id });

  await client.post('/api/transactions', { account_id: a1.id, kind: 'expense', amount: '33000.00', occurred_at: '2026-12-06T10:00:00Z' });
  await client.post('/api/transactions', { account_id: a2.id, kind: 'expense', amount: '44000.00', occurred_at: '2026-12-06T11:00:00Z' });

  const res = await client.get(`/api/export?format=json&group_id=${encodeURIComponent(g1.id)}`);
  const txs = extractExportTransactions(res);
  assert.equal(txs.length, 1);
  assertDecimalEq(txs[0].amount, '33000.00');
});

test('T1-F16-05: GET /api/export?format=csv&from=...&to=... filters strictly by date window', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, { name: 'BCA', account_type: 'bank', currency: 'IDR', initial_balance: '1000000.00' });

  await client.post('/api/transactions', { account_id: bca.id, kind: 'expense', amount: '10000.00', occurred_at: '2026-11-15T10:00:00Z', merchant: 'NOV_ONLY' });
  await client.post('/api/transactions', { account_id: bca.id, kind: 'expense', amount: '20000.00', occurred_at: '2026-12-10T10:00:00Z', merchant: 'DEC_TARGET' });
  await client.post('/api/transactions', { account_id: bca.id, kind: 'expense', amount: '30000.00', occurred_at: '2027-01-05T10:00:00Z', merchant: 'JAN_ONLY' });

  const res = await client.get('/api/export?format=csv&from=2026-12-01&to=2026-12-31');
  assert.equal(res.status, 200);
  const rows = parseRfc4180Csv(res.text);
  assert.equal(rows.length, 2); // header + 1 Dec row
  assert.ok(res.text.includes('DEC_TARGET'));
  assert.equal(res.text.includes('NOV_ONLY'), false);
  assert.equal(res.text.includes('JAN_ONLY'), false);
});

// ============================================================================
// F17: Notification Ingestion, Raw Event Archive & Web MVP (6 tests)
// ============================================================================

test('T1-F17-01: POST /api/ingest/notification accepts all 4 allowlisted Android packages with 202 < 150ms', async () => {
  const { client } = await registerUser();

  for (const pkg of ANDROID_ALLOWLIST) {
    const res = await client.post('/api/ingest/notification', {
      package_name: pkg,
      title: 'Pembayaran Berhasil',
      text: 'Pembayaran berhasil sebesar Rp35.000 di WARUNG KOPI NUSANTARA',
      received_at: '2026-12-02T09:00:00Z',
    });
    assert.equal(res.status, 202, `expected 202 for allowlisted package ${pkg}, got ${res.status} (${res.text})`);
    assert.ok(res.json?.event_id, `missing event_id for ${pkg}`);
    assert.equal(res.json?.status, 'pending');
    assert.ok(
      res.durationMs < 150,
      `notification ingest for ${pkg} exceeded 150ms SLA: ${Math.round(res.durationMs)}ms`,
    );
  }
});

test('T1-F17-02: GET /api/ingestion-events preserves lossless raw payload archive', async () => {
  const { client } = await registerUser();
  const payloadText = 'Isi Saldo sebesar Rp100.000 dari Bank BCA telah masuk ke Saldo ShopeePay kamu.';

  const notif = await client.post('/api/ingest/notification', {
    package_name: 'com.shopeepay.id',
    title: 'Isi Saldo Berhasil',
    text: payloadText,
    received_at: '2026-12-01T10:00:00Z',
  });
  assert.equal(notif.status, 202);

  const listRes = await client.get('/api/ingestion-events');
  assert.equal(listRes.status, 200);
  const events = listRes.json?.events || [];
  const found = events.find((e) => e.id === notif.json.event_id);
  assert.ok(found, 'archived notification event must appear in GET /api/ingestion-events');
  assert.ok(
    JSON.stringify(found).includes('Rp100.000'),
    'raw payload archive must preserve original notification payload',
  );
});

test('T1-F17-03: Malformed CSV rows are archived with status=needs_review and retrievable via GET /api/ingestion-events?status=needs_review', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA Malformed Archive',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '5000000.00',
  });

  const csv = buildMalformedBcaCsv();
  const res = await client.uploadStatement({
    fileBytes: Buffer.from(csv, 'utf8'),
    filename: 'malformed.csv',
    accountId: bca.id,
    commit: true,
  });
  assert.equal(res.status, 201);
  assert.equal(res.json.summary.baru, 2);
  assert.equal(res.json.summary.perlu_review, 3);

  const reviewRes = await client.get('/api/ingestion-events?status=needs_review');
  assert.equal(reviewRes.status, 200);
  assert.ok(
    (reviewRes.json?.events || []).length >= 1,
    'malformed rows must be preserved in raw_ingestion_events with needs_review status',
  );
});

test('T1-F17-04: POST /api/ingestion-events/:id/reparse re-runs parser on archived event and returns 200', async () => {
  const { client } = await registerUser();
  const notif = await client.post('/api/ingest/notification', {
    package_name: 'com.shopeepay.id',
    title: 'Pembayaran Berhasil',
    text: 'Pembayaran berhasil sebesar Rp35.000 di WARUNG KOPI NUSANTARA menggunakan Saldo ShopeePay. Ref: SP202612020001',
    received_at: '2026-12-02T09:30:00Z',
  });
  assert.equal(notif.status, 202);

  const reparseRes = await client.post(`/api/ingestion-events/${notif.json.event_id}/reparse`, {});
  assert.equal(reparseRes.status, 200, `reparse failed: ${reparseRes.text}`);
  assert.ok(reparseRes.json?.event, 'reparse response must include event');
  assert.equal(reparseRes.json.event.id, notif.json.event_id);
});

test('T1-F17-05: Web Dashboard MVP auth routes (/login, /register) respond cleanly (200/302/307)', async () => {
  const webUrl = getWebBaseUrl();
  for (const route of ['/login', '/register']) {
    const res = await fetch(`${webUrl}${route}`, { redirect: 'manual' });
    assert.ok(
      [200, 302, 307].includes(res.status),
      `Web route ${route} returned unexpected status ${res.status}`,
    );
    const body = await res.text();
    assert.ok(res.status !== 200 || body.length > 0, `Web route ${route} returned empty 200 body`);
  }
});

test('T1-F17-06: Web Dashboard MVP core routes (/, /accounts, /transactions, /import, /rules, /budgets, /settings) respond cleanly without 500', async () => {
  const webUrl = getWebBaseUrl();
  const routes = ['/', '/accounts', '/transactions', '/import', '/rules', '/budgets', '/settings'];
  for (const route of routes) {
    const res = await fetch(`${webUrl}${route}`, { redirect: 'manual' });
    assert.ok(
      [200, 302, 307].includes(res.status),
      `Web route ${route} returned unexpected status ${res.status}`,
    );
  }
});
