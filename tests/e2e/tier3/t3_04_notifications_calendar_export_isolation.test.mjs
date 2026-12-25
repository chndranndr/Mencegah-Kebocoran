import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  assertErrorEnvelope,
  createAccount,
  createCategory,
  createGroup,
  extractExportTransactions,
  getAccountBalance,
  parseRfc4180Csv,
  registerUser,
} from '../lib/client.mjs';
import { assertDecimalEq, assertNoFloatDrift, sumDec } from '../lib/decimal.mjs';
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
// Tier 3 (Part 4): Notifications, Calendar, Rules->Export, Cent Precision & Isolation (T3-20..T3-24)
// ============================================================================

test('T3-20: Thin notification ingest allowlist (com.whatsapp 403, com.shopee.id promo 202 <150ms & zero tx, myBCA 202 <150ms) + archive', async () => {
  const { client } = await registerUser();

  // 1. Non-allowlisted package MUST be rejected with 403
  const blocked = await client.post('/api/ingest/notification', {
    package_name: 'com.whatsapp',
    title: 'Grup Keluarga',
    text: 'Transfer Rp500.000 sudah masuk ya',
    received_at: '2026-12-12T09:00:00Z',
  });
  assertErrorEnvelope(blocked, 403);

  // 2. Allowlisted Shopee promo notification -> 202 < 150ms, zero ledger transaction created
  const promo = await client.post('/api/ingest/notification', {
    package_name: 'com.shopee.id',
    title: 'FLASH SALE 12.12!',
    text: 'Klaim voucher diskon 90% dan gratis ongkir Rp0 khusus hari ini!',
    received_at: '2026-12-12T09:05:00Z',
  });
  assert.equal(promo.status, 202, `promo ingest failed: ${promo.text}`);
  assert.equal(promo.json.status, 'pending');
  assert.ok(promo.durationMs < 150, `promo ingest exceeded 150ms SLA: ${promo.durationMs}ms`);

  // 3. Allowlisted myBCA transactional notification -> 202 < 150ms
  const mybca = await client.post('/api/ingest/notification', {
    package_name: 'com.bca.mybca.omni.android',
    title: 'Transaksi QRIS Berhasil',
    text: 'Pembayaran QRIS sebesar Rp42.500 di KOPI KENANGAN SUDIRMAN berhasil.',
    received_at: '2026-12-12T09:10:00Z',
  });
  assert.equal(mybca.status, 202, `myBCA ingest failed: ${mybca.text}`);
  assert.equal(mybca.json.status, 'pending');
  assert.ok(mybca.durationMs < 150, `myBCA ingest exceeded 150ms SLA: ${mybca.durationMs}ms`);

  // Verify lossless archive preserves both accepted events and excludes blocked com.whatsapp
  const eventsRes = await client.get('/api/ingestion-events');
  assert.equal(eventsRes.status, 200);
  const ids = new Set((eventsRes.json.events || []).map((e) => e.id));
  assert.equal(ids.has(promo.json.event_id), true);
  assert.equal(ids.has(mybca.json.event_id), true);
  assert.equal(eventsRes.text.includes('com.whatsapp'), false);

  // Reparse promo event and confirm zero ledger transactions are created from marketing promo
  const reparsePromo = await client.post(`/api/ingestion-events/${promo.json.event_id}/reparse`, {});
  assert.equal(reparsePromo.status, 200);
  const txsAfterPromo = await client.get('/api/transactions');
  assert.equal(txsAfterPromo.json.transactions.length, 0, 'promo notification must never create a ledger transaction');
});

test('T3-21: Multi-kind ledger (income, expense, transfer, credit_card) -> Daily calendar (transfers excluded) + Snapshot allocation', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '4000000.00',
  });
  const spay = await createAccount(client, {
    name: 'ShopeePay',
    account_type: 'ewallet',
    currency: 'IDR',
    initial_balance: '500000.00',
  });
  const cc = await createAccount(client, {
    name: 'SPayLater',
    account_type: 'credit_card',
    currency: 'IDR',
    initial_balance: '0.00',
  });

  // All on 2026-12-14
  assert.equal(
    (await client.post('/api/transactions', { account_id: bca.id, kind: 'income', amount: '2000000.00', occurred_at: '2026-12-14T08:00:00Z' })).status,
    201,
  );
  assert.equal(
    (await client.post('/api/transactions', { account_id: bca.id, counterparty_account_id: spay.id, kind: 'transfer', amount: '1000000.00', occurred_at: '2026-12-14T09:00:00Z' })).status,
    201,
  );
  assert.equal(
    (await client.post('/api/transactions', { account_id: spay.id, kind: 'expense', amount: '120000.00', occurred_at: '2026-12-14T12:00:00Z' })).status,
    201,
  );
  assert.equal(
    (await client.post('/api/transactions', { account_id: cc.id, kind: 'expense', amount: '80000.00', occurred_at: '2026-12-14T18:00:00Z' })).status,
    201,
  );

  // Calendar on 2026-12-14: income=2,000,000, expense=200,000 (transfer 1M excluded), net=1,800,000
  const cal = await client.get('/api/dashboard/calendar?month=2026-12');
  assert.equal(cal.status, 200);
  assertNoFloatDrift(cal.text);
  const dec14 = (cal.json.days || []).find((d) => String(d.date).startsWith('2026-12-14'));
  assert.ok(dec14);
  assertDecimalEq(dec14.income, '2000000.00');
  assertDecimalEq(dec14.expense, '200000.00');
  assertDecimalEq(dec14.net, '1800000.00');

  // Trigger snapshot and verify allocation across bank, ewallet, credit_card
  // bank = 5,000,000, ewallet = 1,380,000, credit_card = -80,000 => net_worth = 6,300,000.00
  const trig = await client.post('/api/snapshots/trigger', { snapshot_date: '2026-12-14' });
  assert.equal(trig.status, 201);
  assertDecimalEq(trig.json.net_worth_idr, '6300000.00');

  const snap = await client.get('/api/snapshots?range=1M');
  assert.equal(snap.status, 200);
  assertNoFloatDrift(snap.text);
  const alloc = snap.json.allocation || [];
  const bankAlloc = alloc.find((a) => a.account_type === 'bank');
  const ewalletAlloc = alloc.find((a) => a.account_type === 'ewallet');
  const ccAlloc = alloc.find((a) => a.account_type === 'credit_card');
  assert.ok(bankAlloc && ewalletAlloc && ccAlloc, `allocation missing account types: ${snap.text}`);
  assertDecimalEq(bankAlloc.idr_balance, '5000000.00');
  assertDecimalEq(ewalletAlloc.idr_balance, '1380000.00');
  assertDecimalEq(ccAlloc.idr_balance, '-80000.00');
  assertDecimalEq(sumDec(alloc.map((a) => a.idr_balance)), '6300000.00');
});

test('T3-22: Manual uncategorized transactions -> Create rule -> Retroactive apply -> Dashboard + Budget + CSV/JSON export sync', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA Retro Rule',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '4000000.00',
  });
  const catListrik = await createCategory(client, { name: 'Utilitas Listrik', direction: 'expense' });
  const budget = (await client.post('/api/budgets', { category_id: catListrik.id, amount_limit: '1000000.00' })).json.budget;

  // Insert 2 uncategorized PLN expenses
  assert.equal(
    (await client.post('/api/transactions', {
      account_id: bca.id,
      kind: 'expense',
      amount: '350000.00',
      occurred_at: '2026-12-03T10:00:00Z',
      merchant: 'PLN PASCABAYAR',
      memo: 'Tagihan listrik rumah',
    })).status,
    201,
  );
  assert.equal(
    (await client.post('/api/transactions', {
      account_id: bca.id,
      kind: 'expense',
      amount: '150000.00',
      occurred_at: '2026-12-18T10:00:00Z',
      merchant: 'TOKEN PLN PRABAYAR',
      memo: 'Token listrik apartemen',
    })).status,
    201,
  );

  // Before rule: budget spent is 0.00
  const budBefore = await client.get('/api/budgets?month=2026-12');
  assertDecimalEq(budBefore.json.budgets.find((b) => b.id === budget.id).spent, '0.00');

  // Create rule and apply retroactively
  assert.equal(
    (await client.post('/api/category-rules', {
      category_id: catListrik.id,
      priority: 10,
      match_type: 'keyword',
      pattern: 'PLN',
      field: 'merchant',
      is_active: true,
    })).status,
    201,
  );
  const apply = await client.post('/api/category-rules/apply', { only_uncategorized: true });
  assert.equal(apply.status, 200);
  assert.equal(apply.json.updated_count, 2);

  // Dashboard category_breakdown reflects 500,000.00
  const dash = await client.get('/api/dashboard/summary?month=2026-12');
  assertNoFloatDrift(dash.text);
  const brkAmt = findBreakdownAmount(dash.json.category_breakdown, catListrik.id, catListrik.name);
  assert.ok(brkAmt !== null, `Utilitas Listrik missing from dashboard breakdown: ${dash.text}`);
  assertDecimalEq(brkAmt, '500000.00');

  // Budget reflects 500,000.00 spent / 50.00% usage
  const budAfter = await client.get('/api/budgets?month=2026-12');
  const b = budAfter.json.budgets.find((x) => x.id === budget.id);
  assertDecimalEq(b.spent, '500000.00');
  assertDecimalEq(b.remaining, '500000.00');
  assertDecimalEq(b.usage_pct, '50.00');

  // JSON & CSV exports reflect updated category
  const jsonExp = await client.get('/api/export?format=json');
  assertNoFloatDrift(jsonExp.text);
  const exported = extractExportTransactions(jsonExp);
  assert.equal(exported.length, 2);
  for (const tx of exported) {
    assert.equal(tx.category_id, catListrik.id);
  }
  const csvExp = await client.get('/api/export?format=csv');
  assert.equal(csvExp.status, 200);
  const csvRows = parseRfc4180Csv(csvExp.text);
  assert.equal(csvRows.length, 3);
  assert.ok(
    csvExp.text.includes('Utilitas Listrik') || csvExp.text.includes(catListrik.id),
    'CSV export must reflect categorized transactions',
  );
});

test('T3-23: Cent-precision Indonesian BCA CSV import (1.250.345,67 CR, 35.000,50 DB, 15.000,00 DB) -> CSV & JSON export exact round-trip', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA Cent Precision',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '100000.00',
  });

  // 100,000.00 + 1,250,345.67 - 35,000.50 - 15,000.00 = 1,300,345.17
  const csv = buildIndonesianBcaCsv([
    {
      date: '02/12/2026',
      description: 'BI-FAST CR PEMBAYARAN INVOICE PRESISI',
      amount: '1250345.67',
      direction: 'CR',
      balance: '1350345.67',
    },
    {
      date: '03/12/2026',
      description: 'QRIS 0312 KEDAI KOPI PRESISI',
      amount: '35000.50',
      direction: 'DB',
      balance: '1315345.17',
    },
    {
      date: '31/12/2026',
      description: 'BIAYA ADM BULANAN',
      amount: '15000.00',
      direction: 'DB',
      balance: '1300345.17',
    },
  ]);

  const commit = await client.uploadStatement({
    fileBytes: Buffer.from(csv, 'utf8'),
    filename: 'cent-precision.csv',
    accountId: bca.id,
    commit: true,
  });
  assert.equal(commit.status, 201);
  assertNoFloatDrift(commit.text);
  assertDecimalEq(await getAccountBalance(client, bca.id), '1300345.17');

  // JSON export round-trip check
  const jsonRes = await client.get('/api/export?format=json');
  assertNoFloatDrift(jsonRes.text);
  const txs = extractExportTransactions(jsonRes);
  assert.equal(txs.length, 3);
  const amounts = txs.map((t) => t.amount).sort();
  assert.deepEqual(amounts, ['1250345.67', '15000.00', '35000.50']);

  // CSV export round-trip check via RFC-4180 parser
  const csvRes = await client.get('/api/export?format=csv');
  assert.equal(csvRes.status, 200);
  const rows = parseRfc4180Csv(csvRes.text);
  assert.equal(rows.length, 4); // header + 3 rows
  const flat = rows.slice(1).flat().join(' ');
  assert.ok(flat.includes('1250345.67'), 'CSV export missing 1250345.67');
  assert.ok(flat.includes('35000.50'), 'CSV export missing 35000.50');
  assert.ok(flat.includes('15000.00'), 'CSV export missing 15000.00');
});

test('T3-24: Full cross-tenant isolation across groups, accounts, transactions, rules, budgets, statements, events, snapshots & export', async () => {
  const userA = await registerUser();
  const userB = await registerUser();

  const gA = await createGroup(userA.client, 'Grup Rahasia A');
  const accA = await createAccount(userA.client, {
    name: 'BCA Rahasia A',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '9500000.00',
    group_id: gA.id,
  });
  const catA = await createCategory(userA.client, { name: 'Kategori A', direction: 'expense' });
  const ruleA = (
    await userA.client.post('/api/category-rules', {
      category_id: catA.id,
      priority: 10,
      match_type: 'keyword',
      pattern: 'SECRET_A',
      field: 'any',
      is_active: true,
    })
  ).json.rule;
  const budgetA = (
    await userA.client.post('/api/budgets', { category_id: catA.id, amount_limit: '1000000.00' })
  ).json.budget;
  const txA = (
    await userA.client.post('/api/transactions', {
      account_id: accA.id,
      category_id: catA.id,
      kind: 'expense',
      amount: '250000.00',
      occurred_at: '2026-12-10T10:00:00Z',
      merchant: 'MERCHANT_SECRET_A',
    })
  ).json.transaction;
  const notifA = (
    await userA.client.post('/api/ingest/notification', {
      package_name: 'com.shopeepay.id',
      title: 'Pembayaran Berhasil',
      text: 'Pembayaran berhasil sebesar Rp25.000 di RAHASIA_A',
      received_at: '2026-12-10T11:00:00Z',
    })
  ).json;
  await userA.client.post('/api/snapshots/trigger', { snapshot_date: '2026-12-10' });

  // User B attempts direct read/write/delete/import/reparse against every resource of User A
  assertErrorEnvelope(await userB.client.patch(`/api/account-groups/${gA.id}`, { name: 'Hijack' }), [403, 404]);
  assertErrorEnvelope(await userB.client.delete(`/api/account-groups/${gA.id}`), [403, 404]);
  assertErrorEnvelope(await userB.client.patch(`/api/accounts/${accA.id}`, { name: 'Hijack' }), [403, 404]);
  assertErrorEnvelope(await userB.client.delete(`/api/accounts/${accA.id}`), [403, 404]);
  assertErrorEnvelope(await userB.client.get(`/api/transactions/${txA.id}`), [403, 404]);
  assertErrorEnvelope(await userB.client.patch(`/api/transactions/${txA.id}`, { amount: '1.00' }), [403, 404]);
  assertErrorEnvelope(await userB.client.delete(`/api/transactions/${txA.id}`), [403, 404]);
  assertErrorEnvelope(await userB.client.patch(`/api/category-rules/${ruleA.id}`, { pattern: 'HIJACK' }), [403, 404]);
  assertErrorEnvelope(await userB.client.delete(`/api/category-rules/${ruleA.id}`), [403, 404]);
  assertErrorEnvelope(await userB.client.patch(`/api/budgets/${budgetA.id}`, { amount_limit: '1.00' }), [403, 404]);
  assertErrorEnvelope(await userB.client.delete(`/api/budgets/${budgetA.id}`), [403, 404]);
  assertErrorEnvelope(await userB.client.post(`/api/ingestion-events/${notifA.event_id}/reparse`, {}), [403, 404]);

  const csvHijack = buildIndonesianBcaCsv([
    { date: '11/12/2026', description: 'HIJACK', amount: '10000.00', direction: 'DB', balance: '9240000.00' },
  ]);
  const stmtHijack = await userB.client.uploadStatement({
    fileBytes: Buffer.from(csvHijack, 'utf8'),
    filename: 'hijack.csv',
    accountId: accA.id,
    commit: true,
  });
  assertErrorEnvelope(stmtHijack, [403, 404]);

  // Scoped queries from User B must NEVER leak User A's data
  const snapB = await userB.client.get(`/api/snapshots?range=ALL&group_id=${encodeURIComponent(gA.id)}`);
  assert.ok([200, 403, 404].includes(snapB.status));
  if (snapB.status === 200) {
    assert.equal(snapB.text.includes('9250000'), false);
  }
  const expB = await userB.client.get(`/api/export?format=json&account_id=${encodeURIComponent(accA.id)}`);
  assert.ok([200, 403, 404].includes(expB.status));
  if (expB.status === 200) {
    assert.equal(extractExportTransactions(expB).length, 0);
  }

  // Confirm User A's state is completely intact
  assertDecimalEq(await getAccountBalance(userA.client, accA.id), '9250000.00');
  assert.equal((await userA.client.get(`/api/transactions/${txA.id}`)).status, 200);
});
