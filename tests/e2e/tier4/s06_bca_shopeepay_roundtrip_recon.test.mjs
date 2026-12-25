import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createAccount,
  createCategory,
  findCategoryByName,
  getAccountBalance,
  registerUser,
} from '../lib/client.mjs';
import { assertDecimalEq, assertNoFloatDrift, sumDec } from '../lib/decimal.mjs';
import { buildIndonesianBcaCsv } from '../lib/fixtures.mjs';

// ============================================================================
// Tier 4 — S06: Bidirectional BCA <-> ShopeePay Round-Trip Reconciliation & Expense Accuracy
// ============================================================================

test('S06: BCA <-> ShopeePay round-trip top-up (Rp1.000 Biaya Admin Bank via CSV) + exact withdrawal + QRIS spend without transfer inflation', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA Tahapan Utama',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '5000000.00',
    institution: 'Bank BCA',
  });
  const spay = await createAccount(client, {
    name: 'ShopeePay Saldo',
    account_type: 'ewallet',
    currency: 'IDR',
    initial_balance: '0.00',
    institution: 'ShopeePay',
  });
  const catQris = await createCategory(client, { name: 'Kopi & Jajan QRIS', direction: 'expense' });
  const overallBudget = (
    await client.post('/api/budgets', { category_id: null, amount_limit: '500000.00' })
  ).json.budget;

  // 1. User tops up ShopeePay Rp500.000 from BCA (charged Rp501.000 on BCA incl. Rp1.000 admin fee)
  // Step 1a: ShopeePay inflow captured first (e.g., from real-time app/manual)
  assert.equal(
    (await client.post('/api/transactions', {
      account_id: spay.id,
      kind: 'income',
      amount: '500000.00',
      occurred_at: '2026-12-02T09:10:00Z',
      merchant: 'Bank BCA',
      memo: 'Isi Saldo sebesar Rp500.000 dari Bank BCA',
    })).status,
    201,
  );

  // Step 1b: BCA CSV statement arrives with SHOPEEPAY VA 501.000,00 DB -> Preview & Commit
  const topupCsv = buildIndonesianBcaCsv([
    {
      date: '02/12/2026',
      description: 'TRSF E-BANKING DB 0212/FTSCY/WS95011 501000.00 SHOPEEPAY VA 122081200000000',
      amount: '501000.00',
      direction: 'DB',
      balance: '4499000.00',
    },
  ]);

  const preview = await client.uploadStatement({
    fileBytes: Buffer.from(topupCsv, 'utf8'),
    filename: 'bca-topup-501k.csv',
    accountId: bca.id,
    commit: false,
  });
  assert.equal(preview.status, 200);
  assertNoFloatDrift(preview.text);
  assert.equal(preview.json.summary.transfer_terdeteksi, 1);
  assert.equal(preview.json.rows[0].status, 'Transfer Terdeteksi');
  assertDecimalEq(preview.json.rows[0].admin_fee, '1000.00');

  const commit = await client.uploadStatement({
    fileBytes: Buffer.from(topupCsv, 'utf8'),
    filename: 'bca-topup-501k.csv',
    accountId: bca.id,
    commit: true,
  });
  assert.equal(commit.status, 201);
  assertDecimalEq(await getAccountBalance(client, bca.id), '4499000.00');
  assertDecimalEq(await getAccountBalance(client, spay.id), '500000.00');

  // 2. Daily ShopeePay QRIS spending (Rp42,500.00 + Rp57,500.00 = Rp100,000.00)
  assert.equal(
    (await client.post('/api/transactions', {
      account_id: spay.id,
      category_id: catQris.id,
      kind: 'expense',
      amount: '42500.00',
      occurred_at: '2026-12-03T11:30:00Z',
      merchant: 'Kopi Kenangan Sudirman',
      memo: 'QRIS kopi',
    })).status,
    201,
  );
  assert.equal(
    (await client.post('/api/transactions', {
      account_id: spay.id,
      category_id: catQris.id,
      kind: 'expense',
      amount: '57500.00',
      occurred_at: '2026-12-04T18:15:00Z',
      merchant: 'Bakmi GM Senayan',
      memo: 'QRIS makan malam',
    })).status,
    201,
  );

  // 3. Reverse withdrawal: user withdraws Rp250.000 from ShopeePay back to BCA (12m apart -> reconciles!)
  assert.equal(
    (await client.post('/api/transactions', {
      account_id: spay.id,
      kind: 'expense',
      amount: '250000.00',
      occurred_at: '2026-12-05T15:00:00Z',
      merchant: 'Transfer ke Bank BCA',
      memo: 'Tarik saldo ShopeePay ke BCA',
    })).status,
    201,
  );
  const bcaWithdrawIn = await client.post('/api/transactions', {
    account_id: bca.id,
    kind: 'income',
    amount: '250000.00',
    occurred_at: '2026-12-05T15:12:00Z',
    merchant: 'ShopeePay',
    memo: 'BI-FAST CR TRANSFER DARI SHOPEEPAY',
  });
  assert.equal(bcaWithdrawIn.status, 201);
  assert.equal(bcaWithdrawIn.json.reconciled_transfer, true, 'reverse ShopeePay -> BCA withdrawal must reconcile');

  // 4. Verify exact ending balances:
  // BCA: 5,000,000 - 501,000 + 250,000 = 4,749,000.00
  // ShopeePay: 0 + 500,000 - 42,500 - 57,500 - 250,000 = 150,000.00
  // Net worth: 4,899,000.00 (initial 5,000,000 - 1,000 fee - 100,000 QRIS)
  assertDecimalEq(await getAccountBalance(client, bca.id), '4749000.00');
  assertDecimalEq(await getAccountBalance(client, spay.id), '150000.00');

  // 5. Verify Biaya Admin Bank received the Rp1.000 fee
  const adminCat = await findCategoryByName(client, 'Biaya Admin Bank', 'expense');
  assert.ok(adminCat);
  const feeTxs = await client.get(`/api/transactions?category_id=${encodeURIComponent(adminCat.id)}`);
  assert.equal(feeTxs.json.transactions.length, 1);
  assertDecimalEq(feeTxs.json.transactions[0].amount, '1000.00');

  // 6. Proving zero transfer inflation on Dashboard, Daily Calendar, and Overall Budget:
  // total_expense MUST be EXACTLY 1,000.00 + 42,500.00 + 57,500.00 = 101,000.00; total_income MUST be 0.00
  const expectedExpense = sumDec(['1000.00', '42500.00', '57500.00']);
  const dash = await client.get('/api/dashboard/summary?month=2026-12');
  assert.equal(dash.status, 200);
  assertNoFloatDrift(dash.text);
  assertDecimalEq(dash.json.total_income, '0.00');
  assertDecimalEq(dash.json.total_expense, expectedExpense);
  assertDecimalEq(dash.json.net_worth_idr, '4899000.00');

  const budgets = await client.get('/api/budgets?month=2026-12');
  const ov = budgets.json.budgets.find((b) => b.id === overallBudget.id);
  assertDecimalEq(ov.spent, '101000.00');
  assertDecimalEq(ov.remaining, '399000.00');
});
