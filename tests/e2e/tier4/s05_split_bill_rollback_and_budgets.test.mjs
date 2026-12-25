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
import {
  assertDecimalEq,
  assertDecimalLeZero,
  assertNoFloatDrift,
  cmpDec,
} from '../lib/decimal.mjs';

// ============================================================================
// Tier 4 — S05: Split-Bill ACID Rollback Recovery, Split Edit & Budget Overrun
// ============================================================================

test('S05: Split-bill dining & grocery Kakeibo workflow with ACID rollback recovery, cent-exact 3-way split, PATCH edit & budget overrun', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA Split Kakeibo',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '3000000.00',
  });

  const catMakan = await createCategory(client, { name: 'Makan Bersama', direction: 'expense' });
  const catBelanja = await createCategory(client, { name: 'Belanja Dapur Keluarga', direction: 'expense' });
  const catPribadi = await createCategory(client, { name: 'Perawatan Diri', direction: 'expense' });

  // Setup category budgets and overall budget
  const bOverall = (await client.post('/api/budgets', { category_id: null, amount_limit: '500000.00' })).json.budget;
  const bMakan = (await client.post('/api/budgets', { category_id: catMakan.id, amount_limit: '250000.00' })).json.budget;
  const bBelanja = (await client.post('/api/budgets', { category_id: catBelanja.id, amount_limit: '200000.00' })).json.budget;

  // 1. Atomic failure #1: sum mismatch off by -0.01 -> 400/422 & zero balance/ledger mutation
  const badSumRes = await client.post('/api/transactions', {
    account_id: bca.id,
    kind: 'expense',
    amount: '100000.00',
    occurred_at: '2026-12-04T19:00:00Z',
    merchant: 'Restoran Padang',
    splits: [
      { category_id: catMakan.id, amount: '33333.33' },
      { category_id: catBelanja.id, amount: '33333.33' },
      { category_id: catPribadi.id, amount: '33333.33' },
    ],
  });
  assertErrorEnvelope(badSumRes, [400, 422]);
  assertDecimalEq(await getAccountBalance(client, bca.id), '3000000.00');
  assert.equal((await client.get('/api/transactions')).json.transactions.length, 0);

  // 2. Atomic failure #2: invalid/non-existent category FK inside split -> rollback cleanly
  const badFkRes = await client.post('/api/transactions', {
    account_id: bca.id,
    kind: 'expense',
    amount: '100000.00',
    occurred_at: '2026-12-04T19:05:00Z',
    merchant: 'Restoran Padang',
    splits: [
      { category_id: catMakan.id, amount: '50000.00' },
      { category_id: crypto.randomUUID(), amount: '50000.00' },
    ],
  });
  assertErrorEnvelope(badFkRes, [400, 404, 422]);
  assertDecimalEq(await getAccountBalance(client, bca.id), '3000000.00');
  assert.equal((await client.get('/api/transactions')).json.transactions.length, 0);

  // 3. Valid cent-exact 3-way split (33333.34 + 33333.33 + 33333.33 = 100000.00)
  const validSplit = await client.post('/api/transactions', {
    account_id: bca.id,
    kind: 'expense',
    amount: '100000.00',
    occurred_at: '2026-12-04T19:10:00Z',
    merchant: 'Superindo & Resto',
    splits: [
      { category_id: catMakan.id, amount: '33333.34', memo: 'Makan malam' },
      { category_id: catBelanja.id, amount: '33333.33', memo: 'Sayuran' },
      { category_id: catPribadi.id, amount: '33333.33', memo: 'Sabun' },
    ],
  });
  assert.equal(validSplit.status, 201, `valid 3-way split failed: ${validSplit.text}`);
  assertNoFloatDrift(validSplit.text);
  const splitTxId = validSplit.json.transaction.id;
  assertDecimalEq(await getAccountBalance(client, bca.id), '2900000.00');

  // Verify mid-stage budgets
  const budMid = await client.get('/api/budgets?month=2026-12');
  assertNoFloatDrift(budMid.text);
  assertDecimalEq(budMid.json.budgets.find((b) => b.id === bOverall.id).spent, '100000.00');
  assertDecimalEq(budMid.json.budgets.find((b) => b.id === bMakan.id).spent, '33333.34');
  assertDecimalEq(budMid.json.budgets.find((b) => b.id === bBelanja.id).spent, '33333.33');

  // 4. PATCH split transaction to reallocate & increase total to 300,000.00 (Makan 200,000.00 + Belanja 100,000.00)
  const patchRes = await client.patch(`/api/transactions/${splitTxId}`, {
    amount: '300000.00',
    splits: [
      { category_id: catMakan.id, amount: '200000.00', memo: 'Traktir keluarga' },
      { category_id: catBelanja.id, amount: '100000.00', memo: 'Belanja tambahan' },
    ],
  });
  assert.equal(patchRes.status, 200, `PATCH split failed: ${patchRes.text}`);
  assertDecimalEq(await getAccountBalance(client, bca.id), '2700000.00');

  // 5. Add a second grocery + dining bill pushing BOTH Makan (>250k) and Overall (>500k) into overrun
  assert.equal(
    (await client.post('/api/transactions', {
      account_id: bca.id,
      kind: 'expense',
      amount: '280000.00',
      occurred_at: '2026-12-12T12:00:00Z',
      merchant: 'Mall Grand Indonesia',
      splits: [
        { category_id: catMakan.id, amount: '150000.00' },
        { category_id: catBelanja.id, amount: '130000.00' },
      ],
    })).status,
    201,
  );
  assertDecimalEq(await getAccountBalance(client, bca.id), '2420000.00');

  // 6. Verify final budget burn-rate & overrun handling:
  // Overall: limit 500,000, spent 580,000 -> remaining -80,000.00, usage_pct 116.00, safe_to_spend_daily <= 0
  // Makan: limit 250,000, spent 350,000 -> remaining -100,000.00, usage_pct 140.00, safe_to_spend_daily <= 0
  // Belanja: limit 200,000, spent 230,000 -> remaining -30,000.00, usage_pct 115.00, safe_to_spend_daily <= 0
  const budFinal = await client.get('/api/budgets?month=2026-12');
  assert.equal(budFinal.status, 200);
  assertNoFloatDrift(budFinal.text);

  const ov = budFinal.json.budgets.find((b) => b.id === bOverall.id);
  const mk = budFinal.json.budgets.find((b) => b.id === bMakan.id);
  const bl = budFinal.json.budgets.find((b) => b.id === bBelanja.id);

  assertDecimalEq(ov.spent, '580000.00');
  assertDecimalEq(ov.remaining, '-80000.00');
  assert.ok(cmpDec(ov.usage_pct, '100.00') > 0);
  assertDecimalLeZero(ov.safe_to_spend_daily, 'overall overrun safe_to_spend_daily');

  assertDecimalEq(mk.spent, '350000.00');
  assertDecimalEq(mk.remaining, '-100000.00');
  assertDecimalEq(mk.usage_pct, '140.00');
  assertDecimalLeZero(mk.safe_to_spend_daily, 'Makan overrun safe_to_spend_daily');

  assertDecimalEq(bl.spent, '230000.00');
  assertDecimalEq(bl.remaining, '-30000.00');
  assertDecimalEq(bl.usage_pct, '115.00');
  assertDecimalLeZero(bl.safe_to_spend_daily, 'Belanja overrun safe_to_spend_daily');
});
