import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createAccount,
  createCategory,
  createGroup,
  extractExportTransactions,
  getAccountBalance,
  parseRfc4180Csv,
  registerUser,
} from '../lib/client.mjs';
import {
  addDec,
  assertDecimalEq,
  assertNoFloatDrift,
  cmpDec,
  sumDec,
} from '../lib/decimal.mjs';

function addDaysIso(isoDate, deltaDays, hour = 10) {
  const d = new Date(`${String(isoDate).slice(0, 10)}T${String(hour).padStart(2, '0')}:00:00Z`);
  d.setUTCDate(d.getUTCDate() + deltaDays);
  return d.toISOString();
}

// ============================================================================
// Tier 4 — S01: Full Payday-to-Payday (closing_day=25) Indonesian Kakeibo Cycle
// ============================================================================

test('S01: Full payday-to-payday (closing_day=25) Indonesian Kakeibo monthly cycle across BCA, ShopeePay, SPayLater, Cash & Dana Darurat', async () => {
  // 1. Register user with Indonesian payday closing_day=25
  const { client, user } = await registerUser({ default_currency: 'IDR', closing_day: 25 });
  assert.equal(user.closing_day, 25);

  // Discover exact dynamic bounds for month=2026-12 under closing_day=25
  const probe = await client.get('/api/dashboard/summary?month=2026-12');
  assert.equal(probe.status, 200);
  const { start, end, closing_day } = probe.json.period;
  assert.equal(closing_day, 25);

  // 2. Setup Account Groups (Operasional Harian vs Dana Darurat)
  const gOps = await createGroup(client, 'Operasional Harian');
  const gDarurat = await createGroup(client, 'Dana Darurat');

  // 3. Setup Accounts across bank, ewallet, credit_card, cash, and investment
  const bca = await createAccount(client, {
    name: 'BCA Tahapan Gaji',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '2000000.00',
    group_id: gOps.id,
    institution: 'Bank BCA',
  });
  const spay = await createAccount(client, {
    name: 'ShopeePay Saldo',
    account_type: 'ewallet',
    currency: 'IDR',
    initial_balance: '150000.00',
    group_id: gOps.id,
    institution: 'ShopeePay',
  });
  const spaylater = await createAccount(client, {
    name: 'SPayLater',
    account_type: 'credit_card',
    currency: 'IDR',
    initial_balance: '0.00',
    group_id: gOps.id,
    institution: 'ShopeePay',
  });
  const cash = await createAccount(client, {
    name: 'Dompet Tunai',
    account_type: 'cash',
    currency: 'IDR',
    initial_balance: '350000.00',
    group_id: gOps.id,
  });
  const darurat = await createAccount(client, {
    name: 'RDPU Dana Darurat',
    account_type: 'investment',
    currency: 'IDR',
    initial_balance: '15000000.00',
    group_id: gDarurat.id,
  });

  // Initial net worth = 2,000,000 + 150,000 + 0 + 350,000 + 15,000,000 = 17,500,000.00

  // 4. Setup 2-level Kakeibo Categories & Budgets
  const catGaji = await createCategory(client, { name: 'Gaji Pokok', direction: 'income' });
  const catTempatTinggal = await createCategory(client, { name: 'Tempat Tinggal', direction: 'expense' });
  const catKost = await createCategory(client, { name: 'Sewa Kost & Listrik', direction: 'expense', parent_id: catTempatTinggal.id });
  const catKonsumsi = await createCategory(client, { name: 'Konsumsi', direction: 'expense' });
  const catDapur = await createCategory(client, { name: 'Belanja Dapur Bulanan', direction: 'expense', parent_id: catKonsumsi.id });
  const catJajan = await createCategory(client, { name: 'Kopi & Jajan QRIS', direction: 'expense', parent_id: catKonsumsi.id });
  const catRumah = await createCategory(client, { name: 'Perlengkapan Rumah', direction: 'expense' });

  const bOverall = (await client.post('/api/budgets', { category_id: null, amount_limit: '6000000.00' })).json.budget;
  const bDapur = (await client.post('/api/budgets', { category_id: catDapur.id, amount_limit: '1500000.00' })).json.budget;
  const bJajan = (await client.post('/api/budgets', { category_id: catJajan.id, amount_limit: '500000.00' })).json.budget;

  // 5. Day 0 (Payday): Salary inflow Rp14,000,000.00 into BCA
  assert.equal(
    (await client.post('/api/transactions', {
      account_id: bca.id,
      category_id: catGaji.id,
      kind: 'income',
      amount: '14000000.00',
      occurred_at: addDaysIso(start, 0, 9),
      merchant: 'PT Teknologi Nusantara',
      memo: 'Gaji bulanan',
    })).status,
    201,
  );

  // 6. Day 1: Savings transfer Rp3,000,000.00 BCA -> RDPU Dana Darurat (NOT an expense!)
  assert.equal(
    (await client.post('/api/transactions', {
      account_id: bca.id,
      counterparty_account_id: darurat.id,
      kind: 'transfer',
      amount: '3000000.00',
      occurred_at: addDaysIso(start, 1, 10),
      memo: 'Alokasi dana darurat 20%',
    })).status,
    201,
  );

  // 7. Day 2: Rent & utilities Rp2,500,000.00 from BCA
  assert.equal(
    (await client.post('/api/transactions', {
      account_id: bca.id,
      category_id: catKost.id,
      kind: 'expense',
      amount: '2500000.00',
      occurred_at: addDaysIso(start, 2, 11),
      merchant: 'Kost Menteng Residence',
      memo: 'Sewa kost + token PLN',
    })).status,
    201,
  );

  // 8. Day 3: Top-up ShopeePay transfer Rp500,000.00 (BCA -> ShopeePay) + QRIS coffee Rp45,500.00 from ShopeePay
  assert.equal(
    (await client.post('/api/transactions', {
      account_id: bca.id,
      counterparty_account_id: spay.id,
      kind: 'transfer',
      amount: '500000.00',
      occurred_at: addDaysIso(start, 3, 8),
      memo: 'Isi saldo ShopeePay',
    })).status,
    201,
  );
  assert.equal(
    (await client.post('/api/transactions', {
      account_id: spay.id,
      category_id: catJajan.id,
      kind: 'expense',
      amount: '45500.00',
      occurred_at: addDaysIso(start, 3, 14),
      merchant: 'WARUNG KOPI NUSANTARA',
      memo: 'QRIS kopi sore',
    })).status,
    201,
  );

  // 9. Day 5: Cash lunch Rp54,500.00
  assert.equal(
    (await client.post('/api/transactions', {
      account_id: cash.id,
      category_id: catJajan.id,
      kind: 'expense',
      amount: '54500.00',
      occurred_at: addDaysIso(start, 5, 12),
      merchant: 'Warteg Bahari',
      memo: 'Makan siang tunai',
    })).status,
    201,
  );

  // 10. Day 7: Supermarket split receipt Rp750,000.00 from BCA (Dapur 500,000.50 + Rumah 249,999.50)
  assert.equal(
    (await client.post('/api/transactions', {
      account_id: bca.id,
      kind: 'expense',
      amount: '750000.00',
      occurred_at: addDaysIso(start, 7, 17),
      merchant: 'Superindo Kemang',
      memo: 'Belanja bulanan',
      splits: [
        { category_id: catDapur.id, amount: '500000.50', memo: 'Bahan masak' },
        { category_id: catRumah.id, amount: '249999.50', memo: 'Detergen & tisu' },
      ],
    })).status,
    201,
  );

  // 11. Day 10: SPayLater purchase Rp300,000.00 (Dapur) + Day 15: Repayment transfer BCA -> SPayLater Rp300,000.00
  assert.equal(
    (await client.post('/api/transactions', {
      account_id: spaylater.id,
      category_id: catDapur.id,
      kind: 'expense',
      amount: '300000.00',
      occurred_at: addDaysIso(start, 10, 19),
      merchant: 'Shopee Supermarket',
      memo: 'Beras & minyak goreng',
    })).status,
    201,
  );
  assert.equal(
    (await client.post('/api/transactions', {
      account_id: bca.id,
      counterparty_account_id: spaylater.id,
      kind: 'transfer',
      amount: '300000.00',
      occurred_at: addDaysIso(start, 15, 9),
      memo: 'Lunasi SPayLater',
    })).status,
    201,
  );

  // 12. Verify exact ending account balances via BigInt oracle
  // BCA: 2,000,000 + 14,000,000 - 3,000,000 - 2,500,000 - 500,000 - 750,000 - 300,000 = 8,950,000.00
  // ShopeePay: 150,000 + 500,000 - 45,500 = 604,500.00
  // SPayLater: 0 - 300,000 + 300,000 = 0.00
  // Cash: 350,000 - 54,500 = 295,500.00
  // Darurat: 15,000,000 + 3,000,000 = 18,000,000.00
  // Total Net Worth = 8,950,000 + 604,500 + 0 + 295,500 + 18,000,000 = 27,850,000.00
  assertDecimalEq(await getAccountBalance(client, bca.id), '8950000.00');
  assertDecimalEq(await getAccountBalance(client, spay.id), '604500.00');
  assertDecimalEq(await getAccountBalance(client, spaylater.id), '0.00');
  assertDecimalEq(await getAccountBalance(client, cash.id), '295500.00');
  assertDecimalEq(await getAccountBalance(client, darurat.id), '18000000.00');

  // 13. Verify Dashboard Summary (Total Income = 14,000,000.00, Total Expense = 2,500,000 + 45,500 + 54,500 + 750,000 + 300,000 = 3,650,000.00)
  const expectedExpense = sumDec(['2500000.00', '45500.00', '54500.00', '750000.00', '300000.00']);
  assertDecimalEq(expectedExpense, '3650000.00');

  const dashAll = await client.get('/api/dashboard/summary?month=2026-12');
  assert.equal(dashAll.status, 200);
  assertNoFloatDrift(dashAll.text);
  assertDecimalEq(dashAll.json.total_income, '14000000.00');
  assertDecimalEq(dashAll.json.total_expense, '3650000.00');
  assertDecimalEq(dashAll.json.net_cashflow, '10350000.00');
  assertDecimalEq(dashAll.json.net_worth_idr, '27850000.00');

  // Group-filtered dashboard check
  const dashOps = await client.get(`/api/dashboard/summary?month=2026-12&group_id=${encodeURIComponent(gOps.id)}`);
  const dashDarurat = await client.get(`/api/dashboard/summary?month=2026-12&group_id=${encodeURIComponent(gDarurat.id)}`);
  assertDecimalEq(dashOps.json.net_worth_idr, '9850000.00');
  assertDecimalEq(dashDarurat.json.net_worth_idr, '18000000.00');
  assertDecimalEq(addDec(dashOps.json.net_worth_idr, dashDarurat.json.net_worth_idr), dashAll.json.net_worth_idr);

  // 14. Verify Daily Calendar sum matches dashboard totals (transfers excluded)
  const calRes = await client.get('/api/dashboard/calendar?month=2026-12');
  assert.equal(calRes.status, 200);
  assertNoFloatDrift(calRes.text);
  const calDays = calRes.json.days || [];
  assertDecimalEq(sumDec(calDays.map((d) => d.income)), '14000000.00');
  assertDecimalEq(sumDec(calDays.map((d) => d.expense)), '3650000.00');

  // 15. Verify Budgets (Overall = 3,650,000; Dapur = 800,000.50; Jajan = 100,000.00)
  const budRes = await client.get('/api/budgets?month=2026-12');
  assert.equal(budRes.status, 200);
  assertNoFloatDrift(budRes.text);
  const ov = budRes.json.budgets.find((b) => b.id === bOverall.id);
  const dp = budRes.json.budgets.find((b) => b.id === bDapur.id);
  const jj = budRes.json.budgets.find((b) => b.id === bJajan.id);
  assertDecimalEq(ov.spent, '3650000.00');
  assertDecimalEq(ov.remaining, '2350000.00');
  assertDecimalEq(dp.spent, '800000.50');
  assertDecimalEq(dp.remaining, '699999.50');
  assertDecimalEq(jj.spent, '100000.00');
  assertDecimalEq(jj.usage_pct, '20.00');
  assert.ok(cmpDec(jj.safe_to_spend_daily, '0.00') >= 0);

  // 16. Trigger Daily Snapshot & verify net worth & exports
  const snapDate = String(end).slice(0, 10);
  const snapTrig = await client.post('/api/snapshots/trigger', { snapshot_date: snapDate });
  assert.equal(snapTrig.status, 201);
  assertDecimalEq(snapTrig.json.net_worth_idr, '27850000.00');

  const jsonExp = await client.get('/api/export?format=json');
  assertNoFloatDrift(jsonExp.text);
  const expTxs = extractExportTransactions(jsonExp);
  assert.equal(expTxs.length, 9, `expected 9 transactions in Kakeibo cycle, got ${expTxs.length}`);

  const csvExp = await client.get('/api/export?format=csv');
  assert.equal(csvExp.status, 200);
  const csvRows = parseRfc4180Csv(csvExp.text);
  assert.equal(csvRows.length, 10); // header + 9 transactions
});
