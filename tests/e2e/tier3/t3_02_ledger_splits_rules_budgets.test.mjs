import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  assertErrorEnvelope,
  createAccount,
  createCategory,
  getAccountBalance,
  parseRfc4180Csv,
  registerUser,
} from '../lib/client.mjs';
import {
  assertDecimalEq,
  assertNoFloatDrift,
  mulRateToIdr,
} from '../lib/decimal.mjs';
import { buildIndonesianBcaCsv } from '../lib/fixtures.mjs';

function findBreakdownAmount(breakdown, catId, catName) {
  const entry = (breakdown || []).find(
    (b) =>
      b.category_id === catId ||
      b.id === catId ||
      (catName && (b.category_name === catName || b.name === catName)),
  );
  if (!entry) return null;
  return entry.total_idr ?? entry.amount ?? entry.spent ?? entry.total ?? null;
}

// ============================================================================
// Tier 3 (Part 2): Ledger, Splits, Rules & Budgets Pairwise Tests (T3-07..T3-13)
// ============================================================================

test('T3-07: Foreign FX rate + foreign-currency transaction -> Snapshot trigger + CSV export exact decimal strings', async () => {
  const { client } = await registerUser();
  assert.equal(
    (await client.put('/api/exchange-rates', { currency: 'USD', rate_to_idr: '16200.000000' })).status,
    200,
  );

  const usdAcc = await createAccount(client, {
    name: 'Poket Valas USD',
    account_type: 'bank',
    currency: 'USD',
    initial_balance: '1000.00',
  });

  const txRes = await client.post('/api/transactions', {
    account_id: usdAcc.id,
    kind: 'expense',
    amount: '125.50',
    currency: 'USD',
    occurred_at: '2026-12-09T14:00:00Z',
    merchant: 'CLOUD HOSTING US',
    memo: 'Tagihan server bulanan USD',
  });
  assert.equal(txRes.status, 201, `USD expense failed: ${txRes.text}`);
  assertNoFloatDrift(txRes.text);
  assertDecimalEq(await getAccountBalance(client, usdAcc.id), '874.50');

  // Snapshot net_worth_idr = 874.50 * 16200.000000 = 14,166,900.00
  const expectedIdr = mulRateToIdr('874.50', '16200.000000');
  const snapRes = await client.post('/api/snapshots/trigger', { snapshot_date: '2026-12-09' });
  assert.equal(snapRes.status, 201, `snapshot trigger failed: ${snapRes.text}`);
  assertNoFloatDrift(snapRes.text);
  assertDecimalEq(snapRes.json.net_worth_idr, expectedIdr);

  const csvRes = await client.get('/api/export?format=csv');
  assert.equal(csvRes.status, 200);
  const rows = parseRfc4180Csv(csvRes.text);
  assert.equal(rows.length, 2);
  const flatRow = rows[1].join(' ');
  assert.ok(flatRow.includes('125.50'), `CSV export missing exact USD amount 125.50: ${flatRow}`);
  assert.ok(flatRow.includes('USD'), `CSV export missing USD currency: ${flatRow}`);
  assert.ok(flatRow.includes('CLOUD HOSTING US'));
});

test('T3-08: Liability credit_card (SPayLater) expense + BCA repayment transfer -> net worth invariance & zero expense double-counting', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA Tahapan',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '5000000.00',
  });
  const spaylater = await createAccount(client, {
    name: 'SPayLater',
    account_type: 'credit_card',
    currency: 'IDR',
    initial_balance: '0.00',
  });

  // Purchase Rp425.000,50 on SPayLater -> SPayLater = -425000.50, net worth = 4574999.50
  assert.equal(
    (await client.post('/api/transactions', {
      account_id: spaylater.id,
      kind: 'expense',
      amount: '425000.50',
      occurred_at: '2026-12-04T11:00:00Z',
      merchant: 'Shopee Mall',
    })).status,
    201,
  );
  assertDecimalEq(await getAccountBalance(client, spaylater.id), '-425000.50');

  const dashBeforeRepay = await client.get('/api/dashboard/summary?month=2026-12');
  assert.equal(dashBeforeRepay.status, 200);
  assertNoFloatDrift(dashBeforeRepay.text);
  assertDecimalEq(dashBeforeRepay.json.total_expense, '425000.50');
  assertDecimalEq(dashBeforeRepay.json.net_worth_idr, '4574999.50');

  // Partial repayment transfer Rp200.000,00 from BCA -> SPayLater
  assert.equal(
    (await client.post('/api/transactions', {
      account_id: bca.id,
      counterparty_account_id: spaylater.id,
      kind: 'transfer',
      amount: '200000.00',
      occurred_at: '2026-12-15T09:00:00Z',
      memo: 'Cicilan SPayLater 1',
    })).status,
    201,
  );
  assertDecimalEq(await getAccountBalance(client, bca.id), '4800000.00');
  assertDecimalEq(await getAccountBalance(client, spaylater.id), '-225000.50');

  // Final repayment transfer Rp225.000,50 from BCA -> SPayLater
  assert.equal(
    (await client.post('/api/transactions', {
      account_id: bca.id,
      counterparty_account_id: spaylater.id,
      kind: 'transfer',
      amount: '225000.50',
      occurred_at: '2026-12-25T09:00:00Z',
      memo: 'Pelunasan SPayLater',
    })).status,
    201,
  );
  assertDecimalEq(await getAccountBalance(client, bca.id), '4574999.50');
  assertDecimalEq(await getAccountBalance(client, spaylater.id), '0.00');

  // Net worth invariant & total_expense counted ONCE (425000.50)
  const dashAfterRepay = await client.get('/api/dashboard/summary?month=2026-12');
  assert.equal(dashAfterRepay.status, 200);
  assertDecimalEq(dashAfterRepay.json.total_expense, '425000.50');
  assertDecimalEq(dashAfterRepay.json.total_income, '0.00');
  assertDecimalEq(dashAfterRepay.json.net_worth_idr, '4574999.50');
});

test('T3-09: 2-level categories (reject depth-3) + priority-ordered regex/keyword rules -> POST /api/category-rules/apply', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA Rules',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '3000000.00',
  });

  // Level 1 + Level 2 succeed; Level 3 MUST be rejected with 400/422
  const lvl1 = await createCategory(client, { name: 'Makan & Minum', direction: 'expense' });
  const lvl2Kopi = await createCategory(client, { name: 'Kopi Spesialti', direction: 'expense', parent_id: lvl1.id });
  const lvl2General = await createCategory(client, { name: 'Kafe Umum', direction: 'expense', parent_id: lvl1.id });

  const lvl3Res = await client.post('/api/categories', {
    name: 'Espresso Single Origin',
    direction: 'expense',
    parent_id: lvl2Kopi.id,
  });
  assertErrorEnvelope(lvl3Res, [400, 422]);

  // Create uncategorized transactions BEFORE creating active rules so POST /api/transactions
  // does not auto-categorize them and POST /api/category-rules/apply updates both deterministically
  const txSpecific = await client.post('/api/transactions', {
    account_id: bca.id,
    kind: 'expense',
    amount: '38000.00',
    occurred_at: '2026-12-03T09:00:00Z',
    merchant: 'WARUNG KOPI NUSANTARA',
    memo: 'V60 Arabika',
  });
  const txGeneral = await client.post('/api/transactions', {
    account_id: bca.id,
    kind: 'expense',
    amount: '25000.00',
    occurred_at: '2026-12-03T15:00:00Z',
    merchant: 'KEDAI KOPI KANTOR',
    memo: 'Es kopi susu',
  });
  assert.equal(txSpecific.status, 201);
  assert.equal(txGeneral.status, 201);

  // Create lower-priority broad rule (priority=20) and higher-priority specific regex rule (priority=10)
  assert.equal(
    (await client.post('/api/category-rules', {
      category_id: lvl2General.id,
      priority: 20,
      match_type: 'keyword',
      pattern: 'KOPI',
      field: 'any',
      is_active: true,
    })).status,
    201,
  );
  assert.equal(
    (await client.post('/api/category-rules', {
      category_id: lvl2Kopi.id,
      priority: 10,
      match_type: 'regex',
      pattern: 'KOPI\\s+NUSANTARA',
      field: 'merchant',
      is_active: true,
    })).status,
    201,
  );

  const applyRes = await client.post('/api/category-rules/apply', { only_uncategorized: true });
  assert.equal(applyRes.status, 200, `apply rules failed: ${applyRes.text}`);
  assert.ok(applyRes.json.updated_count >= 2, `expected updated_count >= 2, got ${applyRes.text}`);

  const gotSpecific = await client.get(`/api/transactions/${txSpecific.json.transaction.id}`);
  const gotGeneral = await client.get(`/api/transactions/${txGeneral.json.transaction.id}`);
  assert.equal(gotSpecific.json.transaction.category_id, lvl2Kopi.id, 'priority=10 rule must win over priority=20');
  assert.equal(gotGeneral.json.transaction.category_id, lvl2General.id, 'priority=20 fallback rule must match');
});

test('T3-10: Category rules -> BCA CSV dry-run preview (suggested_category_id) & commit auto-categorization', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA Auto Cat',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '5000000.00',
  });
  const catKopi = await createCategory(client, { name: 'Ngopi Harian', direction: 'expense' });
  const catGaji = await createCategory(client, { name: 'Gaji Bulanan', direction: 'income' });

  assert.equal(
    (await client.post('/api/category-rules', {
      category_id: catKopi.id,
      priority: 10,
      match_type: 'keyword',
      pattern: 'WARUNG KOPI',
      field: 'any',
      is_active: true,
    })).status,
    201,
  );
  assert.equal(
    (await client.post('/api/category-rules', {
      category_id: catGaji.id,
      priority: 10,
      match_type: 'regex',
      pattern: 'PT CONTOH MAKMUR.*GAJI',
      field: 'any',
      is_active: true,
    })).status,
    201,
  );

  const csv = buildIndonesianBcaCsv([
    {
      date: '02/12/2026',
      description: 'QRIS 0212 WARUNG KOPI NUSANTARA JAKARTA',
      amount: '35000.00',
      direction: 'DB',
      balance: '4965000.00',
    },
    {
      date: '05/12/2026',
      description: 'BI-FAST CR TRANSFER DARI PT CONTOH MAKMUR GAJI',
      amount: '10000000.00',
      direction: 'CR',
      balance: '14965000.00',
    },
  ]);

  // Dry-run preview must populate suggested_category_id
  const preview = await client.uploadStatement({
    fileBytes: Buffer.from(csv, 'utf8'),
    filename: 'rules-preview.csv',
    accountId: bca.id,
    commit: false,
  });
  assert.equal(preview.status, 200);
  const kopiRow = preview.json.rows.find((r) => JSON.stringify(r).includes('WARUNG KOPI'));
  const gajiRow = preview.json.rows.find((r) => JSON.stringify(r).includes('PT CONTOH MAKMUR'));
  assert.ok(kopiRow, 'preview must contain WARUNG KOPI row');
  assert.ok(gajiRow, 'preview must contain PT CONTOH MAKMUR row');
  assert.equal(kopiRow.suggested_category_id, catKopi.id);
  assert.equal(gajiRow.suggested_category_id, catGaji.id);

  // Commit must persist those auto-categorized transactions
  const commit = await client.uploadStatement({
    fileBytes: Buffer.from(csv, 'utf8'),
    filename: 'rules-preview.csv',
    accountId: bca.id,
    commit: true,
  });
  assert.equal(commit.status, 201);

  const kopiTxs = await client.get(`/api/transactions?category_id=${encodeURIComponent(catKopi.id)}`);
  const gajiTxs = await client.get(`/api/transactions?category_id=${encodeURIComponent(catGaji.id)}`);
  assert.equal(kopiTxs.json.transactions.length, 1);
  assertDecimalEq(kopiTxs.json.transactions[0].amount, '35000.00');
  assert.equal(gajiTxs.json.transactions.length, 1);
  assertDecimalEq(gajiTxs.json.transactions[0].amount, '10000000.00');
});

test('T3-11: Split transaction off-by-0.01 400 ACID rollback -> valid split commit -> Dashboard category_breakdown attribution', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA Split ACID',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '1000000.00',
  });
  const catGroceries = await createCategory(client, { name: 'Belanja Dapur Segar', direction: 'expense' });
  const catHousehold = await createCategory(client, { name: 'Perlengkapan Rumah', direction: 'expense' });

  // Off-by-0.01 split MUST fail with 400/422 and leave balance & ledger untouched
  const badSplit = await client.post('/api/transactions', {
    account_id: bca.id,
    kind: 'expense',
    amount: '250000.00',
    occurred_at: '2026-12-06T13:00:00Z',
    merchant: 'Superindo Kemang',
    splits: [
      { category_id: catGroceries.id, amount: '150000.00', memo: 'Sayur & buah' },
      { category_id: catHousehold.id, amount: '99999.99', memo: 'Sabun (kurang 0.01)' },
    ],
  });
  assertErrorEnvelope(badSplit, [400, 422]);
  assertDecimalEq(await getAccountBalance(client, bca.id), '1000000.00');
  assert.equal((await client.get('/api/transactions')).json.transactions.length, 0);

  // Valid exact split commits atomically
  const goodSplit = await client.post('/api/transactions', {
    account_id: bca.id,
    kind: 'expense',
    amount: '250000.00',
    occurred_at: '2026-12-06T13:05:00Z',
    merchant: 'Superindo Kemang',
    splits: [
      { category_id: catGroceries.id, amount: '150000.25', memo: 'Sayur & buah' },
      { category_id: catHousehold.id, amount: '99999.75', memo: 'Sabun & tisu' },
    ],
  });
  assert.equal(goodSplit.status, 201, `valid split failed: ${goodSplit.text}`);
  assertDecimalEq(await getAccountBalance(client, bca.id), '750000.00');

  // Dashboard category_breakdown attributes split slices accurately without double-counting
  const dash = await client.get('/api/dashboard/summary?month=2026-12');
  assert.equal(dash.status, 200);
  assertNoFloatDrift(dash.text);
  assertDecimalEq(dash.json.total_expense, '250000.00');

  const amtGroc = findBreakdownAmount(dash.json.category_breakdown, catGroceries.id, catGroceries.name);
  const amtHouse = findBreakdownAmount(dash.json.category_breakdown, catHousehold.id, catHousehold.name);
  assert.ok(amtGroc !== null, `Belanja Dapur missing from category_breakdown: ${dash.text}`);
  assert.ok(amtHouse !== null, `Perlengkapan Rumah missing from category_breakdown: ${dash.text}`);
  assertDecimalEq(amtGroc, '150000.25');
  assertDecimalEq(amtHouse, '99999.75');
});

test('T3-12: Split transaction creation & PATCH split reallocation -> Category budgets + overall budget update atomically', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA Split Budget',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '5000000.00',
  });
  const catA = await createCategory(client, { name: 'Makanan Harian Uji', direction: 'expense' });
  const catB = await createCategory(client, { name: 'Kebutuhan Rumah Tangga', direction: 'expense' });

  const bOverall = (await client.post('/api/budgets', { category_id: null, amount_limit: '1000000.00' })).json.budget;
  const bA = (await client.post('/api/budgets', { category_id: catA.id, amount_limit: '600000.00' })).json.budget;
  const bB = (await client.post('/api/budgets', { category_id: catB.id, amount_limit: '400000.00' })).json.budget;

  // Initial split: 300k (A) + 100k (B) = 400k
  const txRes = await client.post('/api/transactions', {
    account_id: bca.id,
    kind: 'expense',
    amount: '400000.00',
    occurred_at: '2026-12-07T10:00:00Z',
    merchant: 'Hypermart',
    splits: [
      { category_id: catA.id, amount: '300000.00' },
      { category_id: catB.id, amount: '100000.00' },
    ],
  });
  assert.equal(txRes.status, 201);
  const txId = txRes.json.transaction.id;

  const list1 = await client.get('/api/budgets?month=2026-12');
  assertNoFloatDrift(list1.text);
  assertDecimalEq(list1.json.budgets.find((x) => x.id === bOverall.id).spent, '400000.00');
  assertDecimalEq(list1.json.budgets.find((x) => x.id === bA.id).spent, '300000.00');
  assertDecimalEq(list1.json.budgets.find((x) => x.id === bB.id).spent, '100000.00');

  // Reallocate split via PATCH: 150k (A) + 250k (B) = 400k
  const patchRes = await client.patch(`/api/transactions/${txId}`, {
    amount: '400000.00',
    splits: [
      { category_id: catA.id, amount: '150000.00' },
      { category_id: catB.id, amount: '250000.00' },
    ],
  });
  assert.equal(patchRes.status, 200, `PATCH split failed: ${patchRes.text}`);

  const list2 = await client.get('/api/budgets?month=2026-12');
  assertNoFloatDrift(list2.text);
  assertDecimalEq(list2.json.budgets.find((x) => x.id === bOverall.id).spent, '400000.00');
  assertDecimalEq(list2.json.budgets.find((x) => x.id === bA.id).spent, '150000.00');
  assertDecimalEq(list2.json.budgets.find((x) => x.id === bA.id).remaining, '450000.00');
  assertDecimalEq(list2.json.budgets.find((x) => x.id === bB.id).spent, '250000.00');
  assertDecimalEq(list2.json.budgets.find((x) => x.id === bB.id).remaining, '150000.00');
  assertDecimalEq(await getAccountBalance(client, bca.id), '4600000.00');
});

test('T3-13: Manual transaction edit (PATCH) & deletion (DELETE 204) -> Account balance + Dashboard + Budget sync', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA Edit Delete',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '2000000.00',
  });
  const cat = await createCategory(client, { name: 'Transportasi Harian', direction: 'expense' });
  const budget = (await client.post('/api/budgets', { category_id: cat.id, amount_limit: '500000.00' })).json.budget;

  // Create expense 100,000.00 -> balance 1,900,000.00, spent 100,000.00
  const txRes = await client.post('/api/transactions', {
    account_id: bca.id,
    category_id: cat.id,
    kind: 'expense',
    amount: '100000.00',
    occurred_at: '2026-12-10T08:00:00Z',
    merchant: 'MRT Jakarta',
  });
  assert.equal(txRes.status, 201);
  const txId = txRes.json.transaction.id;

  // Edit amount 100,000.00 -> 275,000.50 -> balance 1,724,999.50, spent 275,000.50
  const patchRes = await client.patch(`/api/transactions/${txId}`, { amount: '275000.50' });
  assert.equal(patchRes.status, 200, `PATCH tx failed: ${patchRes.text}`);
  assertDecimalEq(await getAccountBalance(client, bca.id), '1724999.50');

  const dashMid = await client.get('/api/dashboard/summary?month=2026-12');
  const budMid = await client.get('/api/budgets?month=2026-12');
  assertDecimalEq(dashMid.json.total_expense, '275000.50');
  assertDecimalEq(budMid.json.budgets.find((b) => b.id === budget.id).spent, '275000.50');

  // Delete transaction -> balance restored to 2,000,000.00, dashboard & budget back to 0.00
  const delRes = await client.delete(`/api/transactions/${txId}`);
  assert.equal(delRes.status, 204, `DELETE tx failed: ${delRes.text}`);
  assertDecimalEq(await getAccountBalance(client, bca.id), '2000000.00');

  const dashAfter = await client.get('/api/dashboard/summary?month=2026-12');
  const budAfter = await client.get('/api/budgets?month=2026-12');
  assertDecimalEq(dashAfter.json.total_expense, '0.00');
  assertDecimalEq(dashAfter.json.net_worth_idr, '2000000.00');
  assertDecimalEq(budAfter.json.budgets.find((b) => b.id === budget.id).spent, '0.00');
  assertDecimalEq(budAfter.json.budgets.find((b) => b.id === budget.id).remaining, '500000.00');
});
