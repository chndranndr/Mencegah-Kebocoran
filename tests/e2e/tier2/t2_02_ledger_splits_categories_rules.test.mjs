import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { test } from 'node:test';
import {
  assertErrorEnvelope,
  createAccount,
  createCategory,
  getAccountBalance,
  registerUser,
} from '../lib/client.mjs';
import { assertDecimalEq, assertNoFloatDrift } from '../lib/decimal.mjs';

// ============================================================================
// F5: Transactions & ACID Rollback Boundaries (6 tests)
// ============================================================================

test('T2-F5-01: POST /api/transactions rejects zero and negative amounts with 400/422 and preserves balance', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '1000000.00',
  });

  for (const badAmt of ['0.00', '-50000.00', '-0.01']) {
    const res = await client.post('/api/transactions', {
      account_id: bca.id,
      kind: 'expense',
      amount: badAmt,
      occurred_at: '2026-12-05T10:00:00Z',
    });
    assertErrorEnvelope(res, [400, 422]);
  }
  assertDecimalEq(await getAccountBalance(client, bca.id), '1000000.00');
});

test('T2-F5-02: Transfer rejects missing counterparty_account_id and self-transfer with 400/422', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '1000000.00',
  });

  const missingCp = await client.post('/api/transactions', {
    account_id: bca.id,
    kind: 'transfer',
    amount: '100000.00',
    occurred_at: '2026-12-05T10:00:00Z',
  });
  assertErrorEnvelope(missingCp, [400, 422]);

  const selfXfer = await client.post('/api/transactions', {
    account_id: bca.id,
    counterparty_account_id: bca.id,
    kind: 'transfer',
    amount: '100000.00',
    occurred_at: '2026-12-05T10:00:00Z',
  });
  assertErrorEnvelope(selfXfer, [400, 422]);
  assertDecimalEq(await getAccountBalance(client, bca.id), '1000000.00');
});

test('T2-F5-03: Transfer to another user counterparty_account_id fails and ACID-rolls back source balance', async () => {
  const userA = await registerUser();
  const userB = await registerUser();
  const accA = await createAccount(userA.client, {
    name: 'BCA A',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '1000000.00',
  });
  const accB = await createAccount(userB.client, {
    name: 'BCA B',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '500000.00',
  });

  const res = await userA.client.post('/api/transactions', {
    account_id: accA.id,
    counterparty_account_id: accB.id,
    kind: 'transfer',
    amount: '200000.00',
    occurred_at: '2026-12-06T10:00:00Z',
  });
  assertErrorEnvelope(res, [400, 403, 404]);
  assertDecimalEq(await getAccountBalance(userA.client, accA.id), '1000000.00');
  assertDecimalEq(await getAccountBalance(userB.client, accB.id), '500000.00');
});

test('T2-F5-04: Cross-tenant isolation: User B cannot GET, PATCH, or DELETE User A transaction', async () => {
  const userA = await registerUser();
  const userB = await registerUser();
  const accA = await createAccount(userA.client, {
    name: 'BCA A',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '1000000.00',
  });

  const txA = await userA.client.post('/api/transactions', {
    account_id: accA.id,
    kind: 'expense',
    amount: '50000.00',
    occurred_at: '2026-12-07T10:00:00Z',
  });
  assert.equal(txA.status, 201);
  const txId = txA.json.transaction.id;

  assertErrorEnvelope(await userB.client.get(`/api/transactions/${txId}`), [403, 404]);
  assertErrorEnvelope(await userB.client.patch(`/api/transactions/${txId}`, { amount: '1.00' }), [403, 404]);
  assertErrorEnvelope(await userB.client.delete(`/api/transactions/${txId}`), [403, 404]);
  assertDecimalEq(await getAccountBalance(userA.client, accA.id), '950000.00');
});

test('T2-F5-05: Invalid transaction kind or malformed occurred_at returns 400/422 with unchanged balance', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '1000000.00',
  });

  assertErrorEnvelope(
    await client.post('/api/transactions', {
      account_id: bca.id,
      kind: 'dividend',
      amount: '50000.00',
      occurred_at: '2026-12-08T10:00:00Z',
    }),
    [400, 422],
  );
  assertErrorEnvelope(
    await client.post('/api/transactions', {
      account_id: bca.id,
      kind: 'expense',
      amount: '50000.00',
      occurred_at: 'not-a-timestamp',
    }),
    [400, 422],
  );
  assertDecimalEq(await getAccountBalance(client, bca.id), '1000000.00');
});

test('T2-F5-06: Repeated cent-level create/patch/delete mutations maintain exact balance with zero drift', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA Cent Test',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '100.00',
  });

  // Classic IEEE-754 trap: 0.10 + 0.20 !== 0.30 in binary floats
  const t1 = await client.post('/api/transactions', {
    account_id: bca.id,
    kind: 'expense',
    amount: '0.10',
    occurred_at: '2026-12-01T10:00:00Z',
  });
  const t2 = await client.post('/api/transactions', {
    account_id: bca.id,
    kind: 'expense',
    amount: '0.20',
    occurred_at: '2026-12-01T11:00:00Z',
  });
  assert.equal(t1.status, 201);
  assert.equal(t2.status, 201);
  assertDecimalEq(await getAccountBalance(client, bca.id), '99.70');

  const p1 = await client.patch(`/api/transactions/${t1.json.transaction.id}`, { amount: '0.15' });
  assert.equal(p1.status, 200);
  assertDecimalEq(await getAccountBalance(client, bca.id), '99.65');

  assert.equal((await client.delete(`/api/transactions/${t1.json.transaction.id}`)).status, 204);
  assert.equal((await client.delete(`/api/transactions/${t2.json.transaction.id}`)).status, 204);
  assertDecimalEq(await getAccountBalance(client, bca.id), '100.00');
});

// ============================================================================
// F6: Split Transactions Boundaries (5 tests)
// ============================================================================

test('T2-F6-01: Split sum LESS than transaction amount by 0.01 returns exact 400 and ACID-rolls back balance', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '1000000.00',
  });
  const c1 = await createCategory(client, { name: 'Cat1', direction: 'expense' });
  const c2 = await createCategory(client, { name: 'Cat2', direction: 'expense' });

  const res = await client.post('/api/transactions', {
    account_id: bca.id,
    kind: 'expense',
    amount: '100000.00',
    occurred_at: '2026-12-08T10:00:00Z',
    splits: [
      { category_id: c1.id, amount: '50000.00' },
      { category_id: c2.id, amount: '49999.99' },
    ],
  });
  assertErrorEnvelope(res, 400);
  assertDecimalEq(await getAccountBalance(client, bca.id), '1000000.00');
  const txs = await client.get(`/api/transactions?account_id=${encodeURIComponent(bca.id)}`);
  assert.equal(txs.json.total, 0);
});

test('T2-F6-02: Split sum GREATER than transaction amount by 0.01 returns exact 400 and ACID-rolls back balance', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '1000000.00',
  });
  const c1 = await createCategory(client, { name: 'Cat1', direction: 'expense' });
  const c2 = await createCategory(client, { name: 'Cat2', direction: 'expense' });

  const res = await client.post('/api/transactions', {
    account_id: bca.id,
    kind: 'expense',
    amount: '100000.00',
    occurred_at: '2026-12-08T10:00:00Z',
    splits: [
      { category_id: c1.id, amount: '60000.00' },
      { category_id: c2.id, amount: '40000.01' },
    ],
  });
  assertErrorEnvelope(res, 400);
  assertDecimalEq(await getAccountBalance(client, bca.id), '1000000.00');
});

test('T2-F6-03: Split item with zero or negative amount is rejected (400/422) and leaves balance intact', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '500000.00',
  });
  const c1 = await createCategory(client, { name: 'Cat1', direction: 'expense' });
  const c2 = await createCategory(client, { name: 'Cat2', direction: 'expense' });

  const negSplit = await client.post('/api/transactions', {
    account_id: bca.id,
    kind: 'expense',
    amount: '100000.00',
    occurred_at: '2026-12-08T11:00:00Z',
    splits: [
      { category_id: c1.id, amount: '120000.00' },
      { category_id: c2.id, amount: '-20000.00' },
    ],
  });
  assertErrorEnvelope(negSplit, [400, 422]);

  const zeroSplit = await client.post('/api/transactions', {
    account_id: bca.id,
    kind: 'expense',
    amount: '100000.00',
    occurred_at: '2026-12-08T11:00:00Z',
    splits: [
      { category_id: c1.id, amount: '100000.00' },
      { category_id: c2.id, amount: '0.00' },
    ],
  });
  assertErrorEnvelope(zeroSplit, [400, 422]);
  assertDecimalEq(await getAccountBalance(client, bca.id), '500000.00');
});

test('T2-F6-04: PATCH /api/transactions/:id with mismatched split sum returns exact 400 and preserves original state', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '1000000.00',
  });
  const c1 = await createCategory(client, { name: 'Cat1', direction: 'expense' });
  const c2 = await createCategory(client, { name: 'Cat2', direction: 'expense' });

  const created = await client.post('/api/transactions', {
    account_id: bca.id,
    kind: 'expense',
    amount: '100000.00',
    occurred_at: '2026-12-09T10:00:00Z',
    splits: [
      { category_id: c1.id, amount: '60000.00' },
      { category_id: c2.id, amount: '40000.00' },
    ],
  });
  assert.equal(created.status, 201);
  assertDecimalEq(await getAccountBalance(client, bca.id), '900000.00');

  const badPatch = await client.patch(`/api/transactions/${created.json.transaction.id}`, {
    amount: '150000.00',
    splits: [
      { category_id: c1.id, amount: '60000.00' },
      { category_id: c2.id, amount: '40000.00' },
    ],
  });
  assertErrorEnvelope(badPatch, 400);
  assertDecimalEq(await getAccountBalance(client, bca.id), '900000.00');

  const after = await client.get(`/api/transactions/${created.json.transaction.id}`);
  assertNoFloatDrift(after.text);
  assertDecimalEq(after.json.transaction.amount, '100000.00');
});

test('T2-F6-05: Split referencing non-existent or cross-tenant category_id rolls back entire transaction', async () => {
  const userA = await registerUser();
  const userB = await registerUser();
  const bcaA = await createAccount(userA.client, {
    name: 'BCA A',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '500000.00',
  });
  const catA = await createCategory(userA.client, { name: 'Cat A', direction: 'expense' });
  const catB = await createCategory(userB.client, { name: 'Cat B', direction: 'expense' });

  const badCatRes = await userA.client.post('/api/transactions', {
    account_id: bcaA.id,
    kind: 'expense',
    amount: '100000.00',
    occurred_at: '2026-12-10T10:00:00Z',
    splits: [
      { category_id: catA.id, amount: '50000.00' },
      { category_id: catB.id, amount: '50000.00' },
    ],
  });
  assertErrorEnvelope(badCatRes, [400, 403, 404, 422]);
  assertDecimalEq(await getAccountBalance(userA.client, bcaA.id), '500000.00');

  const missingCatRes = await userA.client.post('/api/transactions', {
    account_id: bcaA.id,
    kind: 'expense',
    amount: '100000.00',
    occurred_at: '2026-12-10T10:00:00Z',
    splits: [
      { category_id: catA.id, amount: '50000.00' },
      { category_id: crypto.randomUUID(), amount: '50000.00' },
    ],
  });
  assertErrorEnvelope(missingCatRes, [400, 404, 422]);
  assertDecimalEq(await getAccountBalance(userA.client, bcaA.id), '500000.00');
});

// ============================================================================
// F7: Categories Boundaries (5 tests)
// ============================================================================

test('T2-F7-01: 3rd-level category nesting (grandchild) is rejected with 400/422 (max 2 levels)', async () => {
  const { client } = await registerUser();
  const level1 = await createCategory(client, { name: 'Level 1', direction: 'expense' });
  const level2 = await createCategory(client, {
    name: 'Level 2',
    direction: 'expense',
    parent_id: level1.id,
  });

  const level3Res = await client.post('/api/categories', {
    name: 'Level 3 Forbidden',
    direction: 'expense',
    parent_id: level2.id,
  });
  assertErrorEnvelope(level3Res, [400, 422]);
});

test('T2-F7-02: Subcategory with direction mismatching parent direction is rejected with 400/422', async () => {
  const { client } = await registerUser();
  const expParent = await createCategory(client, { name: 'Parent Expense', direction: 'expense' });

  const mismatch = await client.post('/api/categories', {
    name: 'Income Under Expense',
    direction: 'income',
    parent_id: expParent.id,
  });
  assertErrorEnvelope(mismatch, [400, 422]);
});

test('T2-F7-03: Empty category name or invalid direction returns 400/422', async () => {
  const { client } = await registerUser();
  assertErrorEnvelope(
    await client.post('/api/categories', { name: '   ', direction: 'expense' }),
    [400, 422],
  );
  assertErrorEnvelope(
    await client.post('/api/categories', { name: 'Transfer Cat', direction: 'transfer' }),
    [400, 422],
  );
});

test('T2-F7-04: Cross-tenant isolation: User B cannot PATCH, DELETE, or attach subcategory to User A category', async () => {
  const userA = await registerUser();
  const userB = await registerUser();
  const catA = await createCategory(userA.client, { name: 'Cat Private A', direction: 'expense' });

  assertErrorEnvelope(
    await userB.client.patch(`/api/categories/${catA.id}`, { name: 'Hijacked' }),
    [403, 404],
  );
  assertErrorEnvelope(await userB.client.delete(`/api/categories/${catA.id}`), [403, 404]);
  assertErrorEnvelope(
    await userB.client.post('/api/categories', {
      name: 'Child Under A',
      direction: 'expense',
      parent_id: catA.id,
    }),
    [400, 403, 404],
  );
});

test('T2-F7-05: Deleting a category referenced by transactions returns 204 or 409 (never 500)', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '500000.00',
  });
  const cat = await createCategory(client, { name: 'Cat Used', direction: 'expense' });
  await client.post('/api/transactions', {
    account_id: bca.id,
    category_id: cat.id,
    kind: 'expense',
    amount: '25000.00',
    occurred_at: '2026-12-05T10:00:00Z',
  });

  const delRes = await client.delete(`/api/categories/${cat.id}`);
  assert.ok(
    [204, 409].includes(delRes.status),
    `expected 204 or 409 when deleting referenced category, got ${delRes.status} (${delRes.text})`,
  );
  if (delRes.status === 409) {
    assertErrorEnvelope(delRes, 409);
  }
});

// ============================================================================
// F8: Category Rules Boundaries (5 tests)
// ============================================================================

test('T2-F8-01: Invalid regex syntax returns exact HTTP 400 error envelope', async () => {
  const { client } = await registerUser();
  const cat = await createCategory(client, { name: 'Regex Test', direction: 'expense' });

  const res = await client.post('/api/category-rules', {
    category_id: cat.id,
    priority: 10,
    match_type: 'regex',
    pattern: '[unclosed(group',
    field: 'memo',
    is_active: true,
  });
  assertErrorEnvelope(res, 400);
});

test('T2-F8-02: Inactive category rule (is_active=false) is skipped during apply', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, { name: 'BCA', account_type: 'bank', currency: 'IDR' });
  const cat = await createCategory(client, { name: 'Disabled Rule Cat', direction: 'expense' });

  const tx = await client.post('/api/transactions', {
    account_id: bca.id,
    kind: 'expense',
    amount: '30000.00',
    occurred_at: '2026-12-05T10:00:00Z',
    merchant: 'STARBUCKS RESERVE',
  });
  assert.equal(tx.status, 201);

  assert.equal(
    (
      await client.post('/api/category-rules', {
        category_id: cat.id,
        priority: 1,
        match_type: 'keyword',
        pattern: 'STARBUCKS',
        field: 'merchant',
        is_active: false,
      })
    ).status,
    201,
  );

  const applyRes = await client.post('/api/category-rules/apply', { only_uncategorized: true });
  assert.equal(applyRes.status, 200);
  assert.equal(applyRes.json.updated_count, 0);

  const after = await client.get(`/api/transactions/${tx.json.transaction.id}`);
  assert.equal(after.json.transaction.category_id ?? null, null);
});

test('T2-F8-03: Empty pattern or invalid match_type/field returns 400/422', async () => {
  const { client } = await registerUser();
  const cat = await createCategory(client, { name: 'Rule Validation', direction: 'expense' });

  assertErrorEnvelope(
    await client.post('/api/category-rules', {
      category_id: cat.id,
      match_type: 'keyword',
      pattern: '',
      field: 'merchant',
    }),
    [400, 422],
  );
  assertErrorEnvelope(
    await client.post('/api/category-rules', {
      category_id: cat.id,
      match_type: 'glob',
      pattern: 'KOPI*',
      field: 'merchant',
    }),
    [400, 422],
  );
  assertErrorEnvelope(
    await client.post('/api/category-rules', {
      category_id: cat.id,
      match_type: 'keyword',
      pattern: 'KOPI',
      field: 'invalid_field',
    }),
    [400, 422],
  );
});

test('T2-F8-04: POST /api/category-rules/apply with only_uncategorized=false re-categorizes existing transactions', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, { name: 'BCA', account_type: 'bank', currency: 'IDR' });
  const catOld = await createCategory(client, { name: 'Kategori Lama', direction: 'expense' });
  const catNew = await createCategory(client, { name: 'Kategori Baru', direction: 'expense' });

  const tx = await client.post('/api/transactions', {
    account_id: bca.id,
    category_id: catOld.id,
    kind: 'expense',
    amount: '50000.00',
    occurred_at: '2026-12-06T10:00:00Z',
    merchant: 'TOKOPEDIA',
  });
  assert.equal(tx.status, 201);

  assert.equal(
    (
      await client.post('/api/category-rules', {
        category_id: catNew.id,
        priority: 1,
        match_type: 'keyword',
        pattern: 'TOKOPEDIA',
        field: 'merchant',
        is_active: true,
      })
    ).status,
    201,
  );

  const applyAll = await client.post('/api/category-rules/apply', { only_uncategorized: false });
  assert.equal(applyAll.status, 200);
  assert.ok(applyAll.json.updated_count >= 1);

  const after = await client.get(`/api/transactions/${tx.json.transaction.id}`);
  assert.equal(after.json.transaction.category_id, catNew.id);
});

test('T2-F8-05: Cross-tenant isolation: User B cannot create rule for User A category or edit User A rule', async () => {
  const userA = await registerUser();
  const userB = await registerUser();
  const catA = await createCategory(userA.client, { name: 'Cat A', direction: 'expense' });

  const ruleA = await userA.client.post('/api/category-rules', {
    category_id: catA.id,
    priority: 10,
    match_type: 'keyword',
    pattern: 'KOPI',
    field: 'merchant',
  });
  assert.equal(ruleA.status, 201);

  assertErrorEnvelope(
    await userB.client.post('/api/category-rules', {
      category_id: catA.id,
      priority: 1,
      match_type: 'keyword',
      pattern: 'KOPI',
      field: 'merchant',
    }),
    [400, 403, 404],
  );
  assertErrorEnvelope(
    await userB.client.patch(`/api/category-rules/${ruleA.json.rule.id}`, { pattern: 'HACKED' }),
    [403, 404],
  );
  assertErrorEnvelope(
    await userB.client.delete(`/api/category-rules/${ruleA.json.rule.id}`),
    [403, 404],
  );
});
