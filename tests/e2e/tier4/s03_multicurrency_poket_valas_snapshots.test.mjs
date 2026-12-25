import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createAccount,
  createGroup,
  extractExportTransactions,
  getAccountBalance,
  parseRfc4180Csv,
  registerUser,
} from '../lib/client.mjs';
import {
  assertDecimalEq,
  assertNoFloatDrift,
  mulRateToIdr,
  sumDec,
} from '../lib/decimal.mjs';

// ============================================================================
// Tier 4 — S03: Multi-Currency BCA Poket Valas (IDR + USD + JPY + SGD) & Snapshots
// ============================================================================

test('S03: Multi-currency Poket Valas (IDR + USD + JPY + SGD) FX setup, revaluation, foreign expenses, multi-date snapshot ranges & export', async () => {
  const { client } = await registerUser();

  // 1. Set initial 6-decimal FX rates
  assert.equal((await client.put('/api/exchange-rates', { currency: 'USD', rate_to_idr: '16000.000000' })).status, 200);
  assert.equal((await client.put('/api/exchange-rates', { currency: 'JPY', rate_to_idr: '105.000000' })).status, 200);
  assert.equal((await client.put('/api/exchange-rates', { currency: 'SGD', rate_to_idr: '12000.000000' })).status, 200);

  const fxList = await client.get('/api/exchange-rates');
  assert.equal(fxList.status, 200);
  assertNoFloatDrift(fxList.text);

  // 2. Create groups: Domestik IDR vs Poket Valas
  const gIdr = await createGroup(client, 'Domestik IDR');
  const gValas = await createGroup(client, 'Poket Valas');

  const accIdr = await createAccount(client, {
    name: 'BCA Tahapan IDR',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '10000000.00',
    group_id: gIdr.id,
  });
  const accUsd = await createAccount(client, {
    name: 'Poket Valas USD',
    account_type: 'bank',
    currency: 'USD',
    initial_balance: '500.00',
    group_id: gValas.id,
  });
  const accJpy = await createAccount(client, {
    name: 'Poket Valas JPY',
    account_type: 'bank',
    currency: 'JPY',
    initial_balance: '20000.00',
    group_id: gValas.id,
  });
  const accSgd = await createAccount(client, {
    name: 'Poket Valas SGD',
    account_type: 'bank',
    currency: 'SGD',
    initial_balance: '300.00',
    group_id: gValas.id,
  });

  // Day 1 (2026-10-15) valuation:
  // IDR: 10,000,000.00
  // USD: 500 * 16,000 = 8,000,000.00
  // JPY: 20,000 * 105 = 2,100,000.00
  // SGD: 300 * 12,000 = 3,600,000.00
  // Valas sum = 13,700,000.00; Total = 23,700,000.00
  const nwOct = sumDec([
    '10000000.00',
    mulRateToIdr('500.00', '16000.000000'),
    mulRateToIdr('20000.00', '105.000000'),
    mulRateToIdr('300.00', '12000.000000'),
  ]);
  const snap1 = await client.post('/api/snapshots/trigger', { snapshot_date: '2026-10-15' });
  assert.equal(snap1.status, 201);
  assertNoFloatDrift(snap1.text);
  assertDecimalEq(snap1.json.net_worth_idr, nwOct);

  // 3. Record foreign currency expenses in November & December
  assert.equal(
    (await client.post('/api/transactions', {
      account_id: accUsd.id,
      kind: 'expense',
      amount: '50.50',
      currency: 'USD',
      occurred_at: '2026-11-10T10:00:00Z',
      merchant: 'SAAS SUBSCRIPTION USD',
    })).status,
    201,
  );
  assert.equal(
    (await client.post('/api/transactions', {
      account_id: accJpy.id,
      kind: 'expense',
      amount: '4000.00',
      currency: 'JPY',
      occurred_at: '2026-11-12T10:00:00Z',
      merchant: 'JR EAST TOKYO',
    })).status,
    201,
  );
  assert.equal(
    (await client.post('/api/transactions', {
      account_id: accSgd.id,
      kind: 'expense',
      amount: '40.00',
      currency: 'SGD',
      occurred_at: '2026-12-05T10:00:00Z',
      merchant: 'CHANGI AIRPORT MRT',
    })).status,
    201,
  );

  // Verify foreign balances
  assertDecimalEq(await getAccountBalance(client, accUsd.id), '449.50');
  assertDecimalEq(await getAccountBalance(client, accJpy.id), '16000.00');
  assertDecimalEq(await getAccountBalance(client, accSgd.id), '260.00');

  // Snapshot on 2026-11-20 at initial rates
  const nwNov = sumDec([
    '10000000.00',
    mulRateToIdr('449.50', '16000.000000'),
    mulRateToIdr('16000.00', '105.000000'),
    mulRateToIdr('260.00', '12000.000000'),
  ]);
  const snap2 = await client.post('/api/snapshots/trigger', { snapshot_date: '2026-11-20' });
  assert.equal(snap2.status, 201);
  assertDecimalEq(snap2.json.net_worth_idr, nwNov);

  // 4. Revalue FX rates in December
  assert.equal((await client.put('/api/exchange-rates', { currency: 'USD', rate_to_idr: '16500.500000' })).status, 200);
  assert.equal((await client.put('/api/exchange-rates', { currency: 'JPY', rate_to_idr: '110.250000' })).status, 200);
  assert.equal((await client.put('/api/exchange-rates', { currency: 'SGD', rate_to_idr: '12250.500000' })).status, 200);

  const usdIdrDec = mulRateToIdr('449.50', '16500.500000'); // 7,416,974.75
  const jpyIdrDec = mulRateToIdr('16000.00', '110.250000'); // 1,764,000.00
  const sgdIdrDec = mulRateToIdr('260.00', '12250.500000'); // 3,185,130.00
  const valasIdrDec = sumDec([usdIdrDec, jpyIdrDec, sgdIdrDec]);
  const nwDec = sumDec(['10000000.00', valasIdrDec]);

  const snap3 = await client.post('/api/snapshots/trigger', { snapshot_date: '2026-12-15' });
  assert.equal(snap3.status, 201);
  assertNoFloatDrift(snap3.text);
  assertDecimalEq(snap3.json.net_worth_idr, nwDec);

  // 5. Verify all 5 snapshot ranges (1M, 3M, 6M, 1Y, ALL) respond cleanly without float drift
  for (const range of ['1M', '3M', '6M', '1Y', 'ALL']) {
    const r = await client.get(`/api/snapshots?range=${range}`);
    assert.equal(r.status, 200, `GET /api/snapshots?range=${range} failed: ${r.text}`);
    assertNoFloatDrift(r.text);
    assert.ok(Array.isArray(r.json.series));
    assert.ok(Array.isArray(r.json.allocation));
  }

  const allSnap = await client.get('/api/snapshots?range=ALL');
  assert.ok(allSnap.json.series.length >= 3, 'ALL range must include all 3 multi-date snapshots');

  // Verify Poket Valas group-filtered snapshot trajectory
  const valasSnap = await client.get(`/api/snapshots?range=ALL&group_id=${encodeURIComponent(gValas.id)}`);
  assert.equal(valasSnap.status, 200);
  assertNoFloatDrift(valasSnap.text);
  const decValasPt = valasSnap.json.series.find((p) => String(p.date).startsWith('2026-12-15'));
  assert.ok(decValasPt, '2026-12-15 snapshot point must exist for Poket Valas group');
  assertDecimalEq(decValasPt.net_worth_idr, valasIdrDec);

  // Verify account list idr_balance matches exact revalued BigInt math
  const accRes = await client.get('/api/accounts');
  assertNoFloatDrift(accRes.text);
  assertDecimalEq(accRes.json.accounts.find((a) => a.id === accIdr.id).idr_balance, '10000000.00');
  assertDecimalEq(accRes.json.accounts.find((a) => a.id === accUsd.id).idr_balance, usdIdrDec);
  assertDecimalEq(accRes.json.accounts.find((a) => a.id === accJpy.id).idr_balance, jpyIdrDec);
  assertDecimalEq(accRes.json.accounts.find((a) => a.id === accSgd.id).idr_balance, sgdIdrDec);

  // 6. Verify exact float-free JSON & CSV export for Poket Valas group
  const jsonExp = await client.get(`/api/export?format=json&group_id=${encodeURIComponent(gValas.id)}`);
  assertNoFloatDrift(jsonExp.text);
  const expTxs = extractExportTransactions(jsonExp);
  assert.equal(expTxs.length, 3);
  const currencies = new Set(expTxs.map((t) => t.currency));
  assert.ok(currencies.has('USD') && currencies.has('JPY') && currencies.has('SGD'));

  const csvExp = await client.get(`/api/export?format=csv&group_id=${encodeURIComponent(gValas.id)}`);
  assert.equal(csvExp.status, 200);
  const rows = parseRfc4180Csv(csvExp.text);
  assert.equal(rows.length, 4);
  assert.ok(csvExp.text.includes('50.50'));
  assert.ok(csvExp.text.includes('4000.00') || csvExp.text.includes('4000'));
});
