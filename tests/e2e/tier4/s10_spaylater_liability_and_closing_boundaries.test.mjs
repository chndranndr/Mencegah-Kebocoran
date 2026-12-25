import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createAccount,
  createCategory,
  getAccountBalance,
  registerUser,
} from '../lib/client.mjs';
import {
  addDec,
  assertDecimalEq,
  assertNoFloatDrift,
  subDec,
} from '../lib/decimal.mjs';

function addDaysIso(isoDate, deltaDays, hour = 10) {
  const d = new Date(`${String(isoDate).slice(0, 10)}T${String(hour).padStart(2, '0')}:00:00Z`);
  d.setUTCDate(d.getUTCDate() + deltaDays);
  return d.toISOString();
}

// ============================================================================
// Tier 4 — S10: SPayLater & Kartu Kredit BCA Liability Lifecycle, closing_day=31
//               Short-Month Clamping & High-Precision BigInt Ledger Oracle
// ============================================================================

test('S10: SPayLater & Kartu Kredit BCA signed liability lifecycle + closing_day=31 short-month clamping + high-precision BigInt oracle', async () => {
  const { client } = await registerUser({ closing_day: 31 });

  // 1. Verify closing_day=31 short-month clamping across non-leap Feb (2026-02), leap Feb (2028-02), and 30-day Apr (2026-04)
  let aprStart = '2026-04-01';
  for (const month of ['2026-02', '2028-02', '2026-04']) {
    const res = await client.get(`/api/dashboard/summary?month=${month}`);
    assert.equal(res.status, 200, `closing_day=31 clamping failed for ${month}: ${res.text}`);
    assertNoFloatDrift(res.text);
    assert.equal(res.json.period.closing_day, 31);
    const startMs = Date.parse(`${String(res.json.period.start).slice(0, 10)}T00:00:00Z`);
    const endMs = Date.parse(`${String(res.json.period.end).slice(0, 10)}T00:00:00Z`);
    assert.ok(!Number.isNaN(startMs) && !Number.isNaN(endMs), `invalid dates for ${month}: ${res.text}`);
    assert.ok(endMs >= startMs, `period.end < period.start for ${month}: ${res.text}`);
    const span = (endMs - startMs) / 86_400_000 + 1;
    assert.ok(span >= 28 && span <= 31, `expected 28..31 day span for ${month}, got ${span}`);
    if (month === '2026-04') {
      aprStart = res.json.period.start;
    }

    const cal = await client.get(`/api/dashboard/calendar?month=${month}`);
    assert.equal(cal.status, 200, `calendar failed for ${month} with closing_day=31: ${cal.text}`);
  }

  // 2. Setup BCA bank + SPayLater & Kartu Kredit BCA (credit_card liabilities) + high-precision vault
  const bca = await createAccount(client, {
    name: 'BCA Tahapan',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '10000000.00',
  });
  const spaylater = await createAccount(client, {
    name: 'SPayLater',
    account_type: 'credit_card',
    currency: 'IDR',
    initial_balance: '0.00',
  });
  const ccBca = await createAccount(client, {
    name: 'Kartu Kredit BCA',
    account_type: 'credit_card',
    currency: 'IDR',
    initial_balance: '0.00',
  });
  const catElektronik = await createCategory(client, { name: 'Elektronik', direction: 'expense' });
  const catDining = await createCategory(client, { name: 'Restoran', direction: 'expense' });

  // 3. Split credit card bill on Kartu Kredit BCA (600,000.50 + 399,999.50 = 1,000,000.00)
  //    & expense on SPayLater (450,000.25) placed dynamically inside the 2026-04 cycle
  assert.equal(
    (await client.post('/api/transactions', {
      account_id: ccBca.id,
      kind: 'expense',
      amount: '1000000.00',
      occurred_at: addDaysIso(aprStart, 2, 19),
      merchant: 'Mall Senayan City',
      splits: [
        { category_id: catElektronik.id, amount: '600000.50' },
        { category_id: catDining.id, amount: '399999.50' },
      ],
    })).status,
    201,
  );
  assert.equal(
    (await client.post('/api/transactions', {
      account_id: spaylater.id,
      category_id: catElektronik.id,
      kind: 'expense',
      amount: '450000.25',
      occurred_at: addDaysIso(aprStart, 3, 12),
      merchant: 'Shopee Gadget',
    })).status,
    201,
  );

  // Signed liability balances: CC = -1,000,000.00, SPayLater = -450,000.25
  // Net worth = 10,000,000 - 1,000,000 - 450,000.25 = 8,549,999.75
  assertDecimalEq(await getAccountBalance(client, ccBca.id), '-1000000.00');
  assertDecimalEq(await getAccountBalance(client, spaylater.id), '-450000.25');

  const dashPrePay = await client.get('/api/dashboard/summary?month=2026-04');
  assertNoFloatDrift(dashPrePay.text);
  assertDecimalEq(dashPrePay.json.net_worth_idr, '8549999.75');

  // 4. Partial repayment to CC BCA (400k), then full repayment to CC BCA (600k) and SPayLater (450,000.25)
  assert.equal(
    (await client.post('/api/transactions', {
      account_id: bca.id,
      counterparty_account_id: ccBca.id,
      kind: 'transfer',
      amount: '400000.00',
      occurred_at: addDaysIso(aprStart, 6, 9),
      memo: 'Bayar sebagian CC BCA',
    })).status,
    201,
  );
  assertDecimalEq(await getAccountBalance(client, ccBca.id), '-600000.00');

  assert.equal(
    (await client.post('/api/transactions', {
      account_id: bca.id,
      counterparty_account_id: ccBca.id,
      kind: 'transfer',
      amount: '600000.00',
      occurred_at: addDaysIso(aprStart, 8, 9),
      memo: 'Lunasi CC BCA',
    })).status,
    201,
  );
  assert.equal(
    (await client.post('/api/transactions', {
      account_id: bca.id,
      counterparty_account_id: spaylater.id,
      kind: 'transfer',
      amount: '450000.25',
      occurred_at: addDaysIso(aprStart, 8, 10),
      memo: 'Lunasi SPayLater',
    })).status,
    201,
  );

  // Net worth remains strictly invariant at 8,549,999.75; both liabilities are 0.00
  assertDecimalEq(await getAccountBalance(client, ccBca.id), '0.00');
  assertDecimalEq(await getAccountBalance(client, spaylater.id), '0.00');
  assertDecimalEq(await getAccountBalance(client, bca.id), '8549999.75');

  const dashPostPay = await client.get('/api/dashboard/summary?month=2026-04');
  assertDecimalEq(dashPostPay.json.net_worth_idr, '8549999.75');
  assertDecimalEq(dashPostPay.json.total_expense, '1450000.25');

  // 5. High-precision NUMERIC(18,2) BigInt ledger oracle across create, PATCH edit & DELETE
  const vault = await createAccount(client, {
    name: 'Brankas Presisi Tinggi',
    account_type: 'investment',
    currency: 'IDR',
    initial_balance: '999999999999.99',
  });

  // Add 0.01 -> 1000000000000.00 (exceeds IEEE-754 float accuracy for cent precision on large balances)
  const txInc = await client.post('/api/transactions', {
    account_id: vault.id,
    kind: 'income',
    amount: '0.01',
    occurred_at: addDaysIso(aprStart, 10, 10),
    memo: 'Bunga 1 sen',
  });
  assert.equal(txInc.status, 201);
  assertNoFloatDrift(txInc.text);
  assertDecimalEq(await getAccountBalance(client, vault.id), addDec('999999999999.99', '0.01'));

  // Edit 0.01 -> 123456.78 -> balance = 999999999999.99 + 123456.78 = 1000000123456.77
  const txId = txInc.json.transaction.id;
  const patchBig = await client.patch(`/api/transactions/${txId}`, { amount: '123456.78' });
  assert.equal(patchBig.status, 200);
  assertNoFloatDrift(patchBig.text);
  assertDecimalEq(await getAccountBalance(client, vault.id), addDec('999999999999.99', '123456.78'));

  // Delete transaction -> exact reversal back to 999999999999.99
  const delBig = await client.delete(`/api/transactions/${txId}`);
  assert.equal(delBig.status, 204);
  assertDecimalEq(await getAccountBalance(client, vault.id), '999999999999.99');

  // Final total net worth across all accounts = 999999999999.99 + 8549999.75 = 1000008549999.74
  const finalDash = await client.get('/api/dashboard/summary?month=2026-04');
  assert.equal(finalDash.status, 200);
  assertNoFloatDrift(finalDash.text);
  assertDecimalEq(finalDash.json.net_worth_idr, addDec('999999999999.99', '8549999.75'));
  assertDecimalEq(subDec(finalDash.json.net_worth_idr, '8549999.75'), '999999999999.99');
});
