import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createAccount,
  createCategory,
  findCategoryByName,
  getAccountBalance,
  registerUser,
} from '../lib/client.mjs';
import { assertDecimalEq, assertNoFloatDrift } from '../lib/decimal.mjs';

// ============================================================================
// F5: Core Ledger Transactions & ACID Balance Integrity (6 tests)
// ============================================================================

test('T1-F5-01: POST /api/transactions records income and atomically increases account balance', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA Tahapan',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '1000000.00',
  });

  const res = await client.post('/api/transactions', {
    account_id: bca.id,
    kind: 'income',
    amount: '12500000.50',
    currency: 'IDR',
    occurred_at: '2026-12-05T08:00:00Z',
    merchant: 'PT Contoh Makmur',
    memo: 'Gaji Desember 2026',
  });
  assert.equal(res.status, 201, `create income failed: ${res.text}`);
  assertNoFloatDrift(res.text);
  assert.equal(res.json?.transaction?.kind, 'income');
  assertDecimalEq(res.json?.transaction?.amount, '12500000.50');
  assertDecimalEq(await getAccountBalance(client, bca.id), '13500000.50');
});

test('T1-F5-02: POST /api/transactions records expense and atomically decreases account balance', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA Tahapan',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '500000.00',
  });

  const res = await client.post('/api/transactions', {
    account_id: bca.id,
    kind: 'expense',
    amount: '35000.75',
    occurred_at: '2026-12-06T09:15:00Z',
    merchant: 'Warung Kopi Nusantara',
    memo: 'Kopi susu gula aren',
  });
  assert.equal(res.status, 201, `create expense failed: ${res.text}`);
  assertNoFloatDrift(res.text);
  assertDecimalEq(await getAccountBalance(client, bca.id), '464999.25');
});

test('T1-F5-03: POST /api/transactions records transfer updating both accounts and preserving net worth', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '2000000.00',
  });
  const spay = await createAccount(client, {
    name: 'ShopeePay',
    account_type: 'ewallet',
    currency: 'IDR',
    initial_balance: '100000.00',
  });

  const res = await client.post('/api/transactions', {
    account_id: bca.id,
    counterparty_account_id: spay.id,
    kind: 'transfer',
    amount: '350000.00',
    occurred_at: '2026-12-07T12:00:00Z',
    memo: 'Top up ShopeePay',
  });
  assert.equal(res.status, 201, `create transfer failed: ${res.text}`);
  assertNoFloatDrift(res.text);
  assertDecimalEq(await getAccountBalance(client, bca.id), '1650000.00');
  assertDecimalEq(await getAccountBalance(client, spay.id), '450000.00');

  const dash = await client.get('/api/dashboard/summary?month=2026-12');
  assert.equal(dash.status, 200);
  assertDecimalEq(dash.json.net_worth_idr, '2100000.00');
  assertDecimalEq(dash.json.total_expense, '0.00');
});

test('T1-F5-04: GET /api/transactions/:id and GET /api/transactions support filtering, search, and pagination', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '5000000.00',
  });
  const cat = await createCategory(client, { name: 'Kopi Spesial', direction: 'expense' });

  const tx1 = await client.post('/api/transactions', {
    account_id: bca.id,
    category_id: cat.id,
    kind: 'expense',
    amount: '42000.00',
    occurred_at: '2026-12-02T10:00:00Z',
    merchant: 'Kopi Kenangan',
    memo: 'Es kopi mantap',
  });
  assert.equal(tx1.status, 201);
  const tx2 = await client.post('/api/transactions', {
    account_id: bca.id,
    kind: 'income',
    amount: '500000.00',
    occurred_at: '2026-12-03T10:00:00Z',
    merchant: 'Klien Desain',
    memo: 'Bonus logo',
  });
  assert.equal(tx2.status, 201);

  const getOne = await client.get(`/api/transactions/${tx1.json.transaction.id}`);
  assert.equal(getOne.status, 200);
  assertNoFloatDrift(getOne.text);
  assert.equal(getOne.json.transaction.merchant, 'Kopi Kenangan');

  const filtered = await client.get(
    `/api/transactions?account_id=${encodeURIComponent(bca.id)}&kind=expense&category_id=${encodeURIComponent(cat.id)}&search=Kenangan&page=1&per_page=10`,
  );
  assert.equal(filtered.status, 200);
  assertNoFloatDrift(filtered.text);
  assert.equal(filtered.json.transactions.length, 1);
  assert.equal(filtered.json.transactions[0].id, tx1.json.transaction.id);
  assert.equal(filtered.json.total, 1);
  assert.equal(filtered.json.page, 1);
  assert.equal(filtered.json.per_page, 10);
});

test('T1-F5-05: PATCH /api/transactions/:id atomically recalculates account balance on amount change', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '1000000.00',
  });

  const created = await client.post('/api/transactions', {
    account_id: bca.id,
    kind: 'expense',
    amount: '100000.00',
    occurred_at: '2026-12-04T11:00:00Z',
    merchant: 'Superindo',
  });
  assert.equal(created.status, 201);
  assertDecimalEq(await getAccountBalance(client, bca.id), '900000.00');

  const patched = await client.patch(`/api/transactions/${created.json.transaction.id}`, {
    amount: '175000.50',
    memo: 'Koreksi total belanja',
  });
  assert.equal(patched.status, 200, `PATCH tx failed: ${patched.text}`);
  assertNoFloatDrift(patched.text);
  assertDecimalEq(patched.json.transaction.amount, '175000.50');
  assertDecimalEq(await getAccountBalance(client, bca.id), '824999.50');
});

test('T1-F5-06: DELETE /api/transactions/:id returns 204 and reverses balance for expense and transfer', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '1000000.00',
  });
  const spay = await createAccount(client, {
    name: 'ShopeePay',
    account_type: 'ewallet',
    currency: 'IDR',
    initial_balance: '200000.00',
  });

  const exp = await client.post('/api/transactions', {
    account_id: bca.id,
    kind: 'expense',
    amount: '75000.00',
    occurred_at: '2026-12-05T10:00:00Z',
  });
  assert.equal(exp.status, 201);
  assertDecimalEq(await getAccountBalance(client, bca.id), '925000.00');

  const delExp = await client.delete(`/api/transactions/${exp.json.transaction.id}`);
  assert.equal(delExp.status, 204);
  assertDecimalEq(await getAccountBalance(client, bca.id), '1000000.00');

  const xfer = await client.post('/api/transactions', {
    account_id: bca.id,
    counterparty_account_id: spay.id,
    kind: 'transfer',
    amount: '150000.00',
    occurred_at: '2026-12-06T10:00:00Z',
  });
  assert.equal(xfer.status, 201);
  assertDecimalEq(await getAccountBalance(client, bca.id), '850000.00');
  assertDecimalEq(await getAccountBalance(client, spay.id), '350000.00');

  const delXfer = await client.delete(`/api/transactions/${xfer.json.transaction.id}`);
  assert.equal(delXfer.status, 204);
  assertDecimalEq(await getAccountBalance(client, bca.id), '1000000.00');
  assertDecimalEq(await getAccountBalance(client, spay.id), '200000.00');
});

// ============================================================================
// F6: Split Transactions (5 tests)
// ============================================================================

test('T1-F6-01: POST /api/transactions creates a 2-way split expense whose splits sum to total', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '1000000.00',
  });
  const catGroceries = await createCategory(client, { name: 'Belanja Bahan', direction: 'expense' });
  const catHouse = await createCategory(client, { name: 'Kebutuhan Rumah Uji', direction: 'expense' });

  const res = await client.post('/api/transactions', {
    account_id: bca.id,
    kind: 'expense',
    amount: '250000.00',
    occurred_at: '2026-12-08T14:00:00Z',
    merchant: 'Superindo',
    splits: [
      { category_id: catGroceries.id, amount: '175000.00', memo: 'Sayur & buah' },
      { category_id: catHouse.id, amount: '75000.00', memo: 'Sabun & tisu' },
    ],
  });
  assert.equal(res.status, 201, `split create failed: ${res.text}`);
  assertNoFloatDrift(res.text);
  assert.equal(res.json.transaction.splits.length, 2);
  assertDecimalEq(await getAccountBalance(client, bca.id), '750000.00');
});

test('T1-F6-02: POST /api/transactions creates a 3-way cent-precision split (.33 + .33 + .34 = 1.00)', async () => {
  const { client } = await registerUser();
  const cash = await createAccount(client, {
    name: 'Tunai',
    account_type: 'cash',
    currency: 'IDR',
    initial_balance: '100000.00',
  });
  const c1 = await createCategory(client, { name: 'Split A', direction: 'expense' });
  const c2 = await createCategory(client, { name: 'Split B', direction: 'expense' });
  const c3 = await createCategory(client, { name: 'Split C', direction: 'expense' });

  const res = await client.post('/api/transactions', {
    account_id: cash.id,
    kind: 'expense',
    amount: '10000.00',
    occurred_at: '2026-12-08T15:00:00Z',
    splits: [
      { category_id: c1.id, amount: '3333.33' },
      { category_id: c2.id, amount: '3333.33' },
      { category_id: c3.id, amount: '3333.34' },
    ],
  });
  assert.equal(res.status, 201, `3-way cent split failed: ${res.text}`);
  assertNoFloatDrift(res.text);
  assert.equal(res.json.transaction.splits.length, 3);
  assertDecimalEq(await getAccountBalance(client, cash.id), '90000.00');
});

test('T1-F6-03: GET /api/transactions and GET /api/transactions/:id return full splits[] payload', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '500000.00',
  });
  const c1 = await createCategory(client, { name: 'Makan', direction: 'expense' });
  const c2 = await createCategory(client, { name: 'Minum', direction: 'expense' });

  const created = await client.post('/api/transactions', {
    account_id: bca.id,
    kind: 'expense',
    amount: '80000.00',
    occurred_at: '2026-12-09T12:00:00Z',
    splits: [
      { category_id: c1.id, amount: '55000.00', memo: 'Nasi goreng' },
      { category_id: c2.id, amount: '25000.00', memo: 'Es teh' },
    ],
  });
  assert.equal(created.status, 201);
  const txId = created.json.transaction.id;

  const detail = await client.get(`/api/transactions/${txId}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.json.transaction.splits.length, 2);

  const list = await client.get(`/api/transactions?account_id=${encodeURIComponent(bca.id)}`);
  assert.equal(list.status, 200);
  const listed = list.json.transactions.find((t) => t.id === txId);
  assert.ok(listed);
  assert.equal(listed.splits.length, 2);
});

test('T1-F6-04: PATCH /api/transactions/:id atomically updates splits and parent amount', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '1000000.00',
  });
  const c1 = await createCategory(client, { name: 'S1', direction: 'expense' });
  const c2 = await createCategory(client, { name: 'S2', direction: 'expense' });

  const created = await client.post('/api/transactions', {
    account_id: bca.id,
    kind: 'expense',
    amount: '100000.00',
    occurred_at: '2026-12-10T10:00:00Z',
    splits: [
      { category_id: c1.id, amount: '60000.00' },
      { category_id: c2.id, amount: '40000.00' },
    ],
  });
  assert.equal(created.status, 201);

  const patched = await client.patch(`/api/transactions/${created.json.transaction.id}`, {
    amount: '120000.00',
    splits: [
      { category_id: c1.id, amount: '70000.00' },
      { category_id: c2.id, amount: '50000.00' },
    ],
  });
  assert.equal(patched.status, 200, `PATCH split failed: ${patched.text}`);
  assertNoFloatDrift(patched.text);
  assertDecimalEq(patched.json.transaction.amount, '120000.00');
  assert.equal(patched.json.transaction.splits.length, 2);
  assertDecimalEq(await getAccountBalance(client, bca.id), '880000.00');
});

test('T1-F6-05: Dashboard category_breakdown attributes split portions to child categories without double counting', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '1000000.00',
  });
  const c1 = await createCategory(client, { name: 'Split Makanan', direction: 'expense' });
  const c2 = await createCategory(client, { name: 'Split Transport', direction: 'expense' });

  const created = await client.post('/api/transactions', {
    account_id: bca.id,
    kind: 'expense',
    amount: '150000.00',
    occurred_at: '2026-12-11T10:00:00Z',
    splits: [
      { category_id: c1.id, amount: '100000.00' },
      { category_id: c2.id, amount: '50000.00' },
    ],
  });
  assert.equal(created.status, 201);

  const dash = await client.get('/api/dashboard/summary?month=2026-12');
  assert.equal(dash.status, 200);
  assertNoFloatDrift(dash.text);
  assertDecimalEq(dash.json.total_expense, '150000.00');

  const breakdown = dash.json.category_breakdown || [];
  const b1 = breakdown.find((b) => b.category_id === c1.id);
  const b2 = breakdown.find((b) => b.category_id === c2.id);
  assert.ok(b1, 'first split category must appear in category_breakdown');
  assert.ok(b2, 'second split category must appear in category_breakdown');
  assertDecimalEq(b1.total_idr ?? b1.amount ?? b1.total, '100000.00');
  assertDecimalEq(b2.total_idr ?? b2.amount ?? b2.total, '50000.00');
});

// ============================================================================
// F7: 2-Level Hierarchical Categories (5 tests)
// ============================================================================

test('T1-F7-01: Starter Kakeibo categories are seeded with both income and expense directions plus Biaya Admin Bank', async () => {
  const { client } = await registerUser();
  const res = await client.get('/api/categories');
  assert.equal(res.status, 200);
  const categories = res.json?.categories || [];
  assert.ok(categories.some((c) => c.direction === 'expense'), 'must seed expense starter categories');
  assert.ok(categories.some((c) => c.direction === 'income'), 'must seed income starter categories');
  const adminFee = await findCategoryByName(client, 'Biaya Admin Bank', 'expense');
  assert.ok(adminFee, 'Biaya Admin Bank starter category must exist');
});

test('T1-F7-02: GET /api/categories?direction=... filters strictly by income or expense', async () => {
  const { client } = await registerUser();
  await createCategory(client, { name: 'Dividen Saham', direction: 'income' });
  await createCategory(client, { name: 'Langganan Cloud', direction: 'expense' });

  const incRes = await client.get('/api/categories?direction=income');
  assert.equal(incRes.status, 200);
  assert.ok(incRes.json.categories.length >= 1);
  for (const c of incRes.json.categories) {
    assert.equal(c.direction, 'income');
  }

  const expRes = await client.get('/api/categories?direction=expense');
  assert.equal(expRes.status, 200);
  assert.ok(expRes.json.categories.length >= 1);
  for (const c of expRes.json.categories) {
    assert.equal(c.direction, 'expense');
  }
});

test('T1-F7-03: POST /api/categories creates a 2-level hierarchy (parent -> child)', async () => {
  const { client } = await registerUser();
  const parent = await createCategory(client, { name: 'Kuliner', direction: 'expense' });
  assert.equal(parent.parent_id ?? null, null);

  const child = await createCategory(client, {
    name: 'Kopi & Kafe',
    direction: 'expense',
    parent_id: parent.id,
  });
  assert.equal(child.parent_id, parent.id);
  assert.equal(child.direction, 'expense');
});

test('T1-F7-04: PATCH /api/categories/:id renames category and reassigns parent_id cleanly', async () => {
  const { client } = await registerUser();
  const p1 = await createCategory(client, { name: 'Utilitas', direction: 'expense' });
  const p2 = await createCategory(client, { name: 'Tagihan Rutin', direction: 'expense' });
  const sub = await createCategory(client, {
    name: 'Listrik',
    direction: 'expense',
    parent_id: p1.id,
  });

  const patchRes = await client.patch(`/api/categories/${sub.id}`, {
    name: 'Token PLN',
    parent_id: p2.id,
  });
  assert.equal(patchRes.status, 200, `PATCH category failed: ${patchRes.text}`);
  assert.equal(patchRes.json.category.name, 'Token PLN');
  assert.equal(patchRes.json.category.parent_id, p2.id);
});

test('T1-F7-05: DELETE /api/categories/:id deletes an unused custom category with 204', async () => {
  const { client } = await registerUser();
  const custom = await createCategory(client, { name: 'Kategori Uji Hapus', direction: 'expense' });

  const delRes = await client.delete(`/api/categories/${custom.id}`);
  assert.equal(delRes.status, 204, `DELETE category failed: ${delRes.text}`);

  const listRes = await client.get('/api/categories');
  assert.equal((listRes.json?.categories || []).some((c) => c.id === custom.id), false);
});

// ============================================================================
// F8: Priority-Ordered Category Rules Engine (6 tests)
// ============================================================================

test('T1-F8-01: POST /api/category-rules creates a keyword rule and GET lists it', async () => {
  const { client } = await registerUser();
  const cat = await createCategory(client, { name: 'Kopi Harian', direction: 'expense' });

  const createRes = await client.post('/api/category-rules', {
    category_id: cat.id,
    priority: 10,
    match_type: 'keyword',
    pattern: 'WARUNG KOPI',
    field: 'merchant',
    is_active: true,
  });
  assert.equal(createRes.status, 201, `create rule failed: ${createRes.text}`);
  assert.equal(createRes.json.rule.category_id, cat.id);
  assert.equal(createRes.json.rule.match_type, 'keyword');

  const listRes = await client.get('/api/category-rules');
  assert.equal(listRes.status, 200);
  assert.ok((listRes.json?.rules || []).some((r) => r.id === createRes.json.rule.id));
});

test('T1-F8-02: Regex rule on memo matches BCA mutation text when applying rules', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '1000000.00',
  });
  const cat = await createCategory(client, { name: 'Gaji Bulanan', direction: 'income' });

  const ruleRes = await client.post('/api/category-rules', {
    category_id: cat.id,
    priority: 5,
    match_type: 'regex',
    pattern: 'BI-FAST\\s+CR.*GAJI',
    field: 'memo',
    is_active: true,
  });
  assert.equal(ruleRes.status, 201);

  const txRes = await client.post('/api/transactions', {
    account_id: bca.id,
    kind: 'income',
    amount: '12500000.00',
    occurred_at: '2026-12-05T08:00:00Z',
    memo: 'BI-FAST CR TRANSFER DARI PT CONTOH MAKMUR GAJI',
  });
  assert.equal(txRes.status, 201);

  const applyRes = await client.post('/api/category-rules/apply', { only_uncategorized: true });
  assert.equal(applyRes.status, 200);

  const txAfter = await client.get(`/api/transactions/${txRes.json.transaction.id}`);
  assert.equal(txAfter.status, 200);
  assert.equal(txAfter.json.transaction.category_id, cat.id);
});

test('T1-F8-03: Ascending priority ordering ensures lower numeric priority wins over higher priority', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '1000000.00',
  });
  const catHighPri = await createCategory(client, { name: 'Kopi Spesifik', direction: 'expense' });
  const catLowPri = await createCategory(client, { name: 'QRIS Umum', direction: 'expense' });

  // Create lower-precedence (priority=50) rule FIRST, higher-precedence (priority=1) rule SECOND
  assert.equal(
    (
      await client.post('/api/category-rules', {
        category_id: catLowPri.id,
        priority: 50,
        match_type: 'keyword',
        pattern: 'QRIS',
        field: 'any',
        is_active: true,
      })
    ).status,
    201,
  );
  assert.equal(
    (
      await client.post('/api/category-rules', {
        category_id: catHighPri.id,
        priority: 1,
        match_type: 'keyword',
        pattern: 'WARUNG KOPI',
        field: 'any',
        is_active: true,
      })
    ).status,
    201,
  );

  const txRes = await client.post('/api/transactions', {
    account_id: bca.id,
    kind: 'expense',
    amount: '35000.00',
    occurred_at: '2026-12-02T09:00:00Z',
    merchant: 'WARUNG KOPI NUSANTARA',
    memo: 'QRIS 0212 WARUNG KOPI NUSANTARA JAKARTA',
  });
  assert.equal(txRes.status, 201);

  await client.post('/api/category-rules/apply', { only_uncategorized: true });
  const detail = await client.get(`/api/transactions/${txRes.json.transaction.id}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.json.transaction.category_id, catHighPri.id);
});

test('T1-F8-04: PATCH /api/category-rules/:id updates rule fields and DELETE removes rule with 204', async () => {
  const { client } = await registerUser();
  const cat = await createCategory(client, { name: 'Minimarket', direction: 'expense' });
  const created = await client.post('/api/category-rules', {
    category_id: cat.id,
    priority: 20,
    match_type: 'keyword',
    pattern: 'ALFAMART',
    field: 'merchant',
    is_active: true,
  });
  assert.equal(created.status, 201);
  const ruleId = created.json.rule.id;

  const patched = await client.patch(`/api/category-rules/${ruleId}`, {
    priority: 5,
    pattern: 'INDOMARET',
    is_active: false,
  });
  assert.equal(patched.status, 200);
  assert.equal(patched.json.rule.priority, 5);
  assert.equal(patched.json.rule.pattern, 'INDOMARET');
  assert.equal(patched.json.rule.is_active, false);

  const del = await client.delete(`/api/category-rules/${ruleId}`);
  assert.equal(del.status, 204);
});

test('T1-F8-05: POST /api/category-rules/apply categorizes uncategorized transactions and returns updated_count', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '1000000.00',
  });
  const catExisting = await createCategory(client, { name: 'Sudah Dikategori', direction: 'expense' });
  const catTarget = await createCategory(client, { name: 'Transportasi Online Uji', direction: 'expense' });

  const txUncat = await client.post('/api/transactions', {
    account_id: bca.id,
    kind: 'expense',
    amount: '22000.00',
    occurred_at: '2026-12-03T08:00:00Z',
    merchant: 'GOJEK INDONESIA',
  });
  const txAlready = await client.post('/api/transactions', {
    account_id: bca.id,
    category_id: catExisting.id,
    kind: 'expense',
    amount: '25000.00',
    occurred_at: '2026-12-03T09:00:00Z',
    merchant: 'GOJEK INDONESIA',
  });
  assert.equal(txUncat.status, 201);
  assert.equal(txAlready.status, 201);

  assert.equal(
    (
      await client.post('/api/category-rules', {
        category_id: catTarget.id,
        priority: 10,
        match_type: 'keyword',
        pattern: 'GOJEK',
        field: 'merchant',
        is_active: true,
      })
    ).status,
    201,
  );

  const applyRes = await client.post('/api/category-rules/apply', { only_uncategorized: true });
  assert.equal(applyRes.status, 200);
  assert.equal(applyRes.json.updated_count, 1);

  const afterUncat = await client.get(`/api/transactions/${txUncat.json.transaction.id}`);
  const afterAlready = await client.get(`/api/transactions/${txAlready.json.transaction.id}`);
  assert.equal(afterUncat.json.transaction.category_id, catTarget.id);
  assert.equal(afterAlready.json.transaction.category_id, catExisting.id);
});

test('T1-F8-06: Rule with field="any" matches pattern present in either merchant or memo', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '1000000.00',
  });
  const cat = await createCategory(client, { name: 'Kesehatan Uji', direction: 'expense' });

  const txMerch = await client.post('/api/transactions', {
    account_id: bca.id,
    kind: 'expense',
    amount: '45000.00',
    occurred_at: '2026-12-04T10:00:00Z',
    merchant: 'APOTEK K24',
    memo: 'Pembayaran QRIS',
  });
  const txMemo = await client.post('/api/transactions', {
    account_id: bca.id,
    kind: 'expense',
    amount: '55000.00',
    occurred_at: '2026-12-04T11:00:00Z',
    merchant: 'QRIS MERCHANT',
    memo: 'Beli vitamin di APOTEK',
  });
  assert.equal(txMerch.status, 201);
  assert.equal(txMemo.status, 201);

  assert.equal(
    (
      await client.post('/api/category-rules', {
        category_id: cat.id,
        priority: 10,
        match_type: 'keyword',
        pattern: 'APOTEK',
        field: 'any',
        is_active: true,
      })
    ).status,
    201,
  );

  const applyRes = await client.post('/api/category-rules/apply', { only_uncategorized: true });
  assert.equal(applyRes.status, 200);
  assert.equal(applyRes.json.updated_count, 2);

  assert.equal((await client.get(`/api/transactions/${txMerch.json.transaction.id}`)).json.transaction.category_id, cat.id);
  assert.equal((await client.get(`/api/transactions/${txMemo.json.transaction.id}`)).json.transaction.category_id, cat.id);
});
