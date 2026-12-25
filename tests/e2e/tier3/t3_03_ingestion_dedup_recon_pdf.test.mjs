import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  assertErrorEnvelope,
  assertSecretAbsent,
  createAccount,
  findCategoryByName,
  getAccountBalance,
  registerUser,
} from '../lib/client.mjs';
import { assertDecimalEq, assertNoFloatDrift } from '../lib/decimal.mjs';
import {
  SAMPLE_BCA_CSV,
  buildIndonesianBcaCsv,
  buildMalformedBcaCsv,
} from '../lib/fixtures.mjs';
import { DEFAULT_BCA_PDF_LINES, generateBcaPdf } from '../lib/pdf.mjs';

// ============================================================================
// Tier 3 (Part 3): Ingestion, Deduplication, Reconciliation & PDF (T3-14..T3-19)
// ============================================================================

test('T3-14: BCA CSV dry-run preview (zero mutation) -> commit -> full re-import (duplikat: 4, baru: 0, balance unchanged)', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA Tahapan Dedup',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '5000000.00',
    institution: 'Bank BCA',
  });

  // 1. Dry-run preview must NOT mutate balance or persist transactions
  const preview = await client.uploadStatement({
    fileBytes: Buffer.from(SAMPLE_BCA_CSV, 'utf8'),
    filename: 'sample-statement.csv',
    accountId: bca.id,
    commit: false,
  });
  assert.equal(preview.status, 200);
  assertNoFloatDrift(preview.text);
  assert.equal(preview.json.committed, false);
  assert.equal(preview.json.summary.total, 4);
  assert.equal(preview.json.summary.baru, 4);
  assertDecimalEq(await getAccountBalance(client, bca.id), '5000000.00');
  assert.equal((await client.get('/api/transactions')).json.transactions.length, 0);

  // 2. Commit
  const commit = await client.uploadStatement({
    fileBytes: Buffer.from(SAMPLE_BCA_CSV, 'utf8'),
    filename: 'sample-statement.csv',
    accountId: bca.id,
    commit: true,
  });
  assert.equal(commit.status, 201);
  assert.equal(commit.json.committed, true);
  assert.equal(commit.json.summary.baru, 4);
  assertDecimalEq(commit.json.account_balance, '17349000.00');
  assertDecimalEq(await getAccountBalance(client, bca.id), '17349000.00');

  // 3. Re-import exact same CSV: 4 Duplikat, 0 Baru, balance unchanged
  const reimport = await client.uploadStatement({
    fileBytes: Buffer.from(SAMPLE_BCA_CSV, 'utf8'),
    filename: 'sample-statement.csv',
    accountId: bca.id,
    commit: true,
  });
  assert.equal(reimport.status, 201);
  assert.equal(reimport.json.summary.baru, 0);
  assert.equal(reimport.json.summary.duplikat, 4);
  assertDecimalEq(await getAccountBalance(client, bca.id), '17349000.00');
  assert.equal((await client.get('/api/transactions')).json.transactions.length, 4);
});

test('T3-15: BCA CSV SHOPEEPAY VA (101.000 DB) + ShopeePay inflow (100000) -> Transfer Terdeteksi + Rp1.000 Biaya Admin Bank without inflating budget/dashboard', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA Tahapan',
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

  // Set overall monthly budget to verify transfer principal does NOT inflate budget spent
  const overallBudget = (
    await client.post('/api/budgets', { category_id: null, amount_limit: '500000.00' })
  ).json.budget;

  // Pre-existing ShopeePay inflow of Rp100.000 on 01/12/2026
  assert.equal(
    (await client.post('/api/transactions', {
      account_id: spay.id,
      kind: 'income',
      amount: '100000.00',
      occurred_at: '2026-12-01T10:10:00Z',
      merchant: 'Bank BCA',
      memo: 'Isi Saldo sebesar Rp100.000 dari Bank BCA',
    })).status,
    201,
  );

  // Preview single-row BCA ShopeePay VA top-up (101.000 DB)
  const topupCsv = buildIndonesianBcaCsv([
    {
      date: '01/12/2026',
      description: 'TRSF E-BANKING DB 0112/FTSCY/WS95011 101000.00 SHOPEEPAY VA 122081200000000',
      amount: '101000.00',
      direction: 'DB',
      balance: '4899000.00',
    },
  ]);

  const preview = await client.uploadStatement({
    fileBytes: Buffer.from(topupCsv, 'utf8'),
    filename: 'topup-fee.csv',
    accountId: bca.id,
    commit: false,
  });
  assert.equal(preview.status, 200);
  assert.equal(preview.json.summary.transfer_terdeteksi, 1);
  assert.equal(preview.json.rows[0].status, 'Transfer Terdeteksi');
  assertDecimalEq(preview.json.rows[0].admin_fee, '1000.00');

  // Commit reconciliation
  const commit = await client.uploadStatement({
    fileBytes: Buffer.from(topupCsv, 'utf8'),
    filename: 'topup-fee.csv',
    accountId: bca.id,
    commit: true,
  });
  assert.equal(commit.status, 201);
  assertDecimalEq(await getAccountBalance(client, bca.id), '4899000.00');
  assertDecimalEq(await getAccountBalance(client, spay.id), '100000.00');

  // Verify Rp1.000 fee booked under Biaya Admin Bank
  const adminCat = await findCategoryByName(client, 'Biaya Admin Bank', 'expense');
  assert.ok(adminCat);
  const adminTxs = await client.get(`/api/transactions?category_id=${encodeURIComponent(adminCat.id)}`);
  assert.equal(adminTxs.json.transactions.length, 1);
  assertDecimalEq(adminTxs.json.transactions[0].amount, '1000.00');

  // Dashboard & overall budget must show ONLY Rp1.000 expense (NOT Rp101.000)
  const dash = await client.get('/api/dashboard/summary?month=2026-12');
  assertDecimalEq(dash.json.total_expense, '1000.00');
  assertDecimalEq(dash.json.total_income, '0.00');
  assertDecimalEq(dash.json.net_worth_idr, '4999000.00');

  const budgets = await client.get('/api/budgets?month=2026-12');
  const b = budgets.json.budgets.find((x) => x.id === overallBudget.id);
  assertDecimalEq(b.spent, '1000.00');
  assertDecimalEq(b.remaining, '499000.00');
});

test('T3-16: Encrypted RC4-128 BCA PDF wrong password (4xx, zero leak) -> valid password commit -> zero password persistence audit', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA PDF Encrypted',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '5000000.00',
    institution: 'Bank BCA',
  });

  const validPwd = 'CanaryValidPwd_17081994';
  const wrongPwd = 'CanaryWrongPwd_99999999';
  const pdfBytes = generateBcaPdf({ lines: DEFAULT_BCA_PDF_LINES, password: validPwd });

  // Wrong password must fail cleanly without leaking password
  const badRes = await client.uploadStatement({
    fileBytes: pdfBytes,
    filename: 'estatement-enc.pdf',
    mimeType: 'application/pdf',
    accountId: bca.id,
    password: wrongPwd,
    commit: true,
  });
  assertErrorEnvelope(badRes, [400, 401, 422], [wrongPwd, validPwd]);
  assertDecimalEq(await getAccountBalance(client, bca.id), '5000000.00');

  // Valid password commits cleanly
  const okRes = await client.uploadStatement({
    fileBytes: pdfBytes,
    filename: 'estatement-enc.pdf',
    mimeType: 'application/pdf',
    accountId: bca.id,
    password: validPwd,
    commit: true,
  });
  assert.equal(okRes.status, 201, `valid PDF commit failed: ${okRes.text}`);
  assertNoFloatDrift(okRes.text);
  assertSecretAbsent(okRes.text, [validPwd, wrongPwd]);
  assert.equal(okRes.json.format, 'bca_pdf');
  assert.equal(okRes.json.summary.baru, 4);
  assertDecimalEq(await getAccountBalance(client, bca.id), '17349000.00');

  // Audit GET /api/ingestion-events & GET /api/transactions for zero password persistence
  const eventsRes = await client.get('/api/ingestion-events');
  const txsRes = await client.get('/api/transactions');
  assert.equal(eventsRes.status, 200);
  assert.equal(txsRes.status, 200);
  assertSecretAbsent(eventsRes.text, [validPwd, wrongPwd]);
  assertSecretAbsent(txsRes.text, [validPwd, wrongPwd]);
});

test('T3-17: Cross-format Layer-2 deduplication: BCA CSV commit followed by overlapping BCA PDF (3 shared + 1 new)', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA Cross-Format',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '5000000.00',
    institution: 'Bank BCA',
  });

  // First commit 3 rows via KlikBCA CSV
  const csv3 = buildIndonesianBcaCsv([
    {
      date: '01/12/2026',
      description: 'TRSF E-BANKING DB 0112/FTSCY/WS95011 101000.00 SHOPEEPAY VA 122081200000000',
      amount: '101000.00',
      direction: 'DB',
      balance: '4899000.00',
    },
    {
      date: '02/12/2026',
      description: 'QRIS 0212 WARUNG KOPI NUSANTARA JAKARTA',
      amount: '35000.00',
      direction: 'DB',
      balance: '4864000.00',
    },
    {
      date: '05/12/2026',
      description: 'BI-FAST CR TRANSFER DARI PT CONTOH MAKMUR GAJI',
      amount: '12500000.00',
      direction: 'CR',
      balance: '17364000.00',
    },
  ]);

  const csvRes = await client.uploadStatement({
    fileBytes: Buffer.from(csv3, 'utf8'),
    filename: 'bca-first-3.csv',
    accountId: bca.id,
    commit: true,
  });
  assert.equal(csvRes.status, 201);
  assert.equal(csvRes.json.summary.baru, 3);
  assertDecimalEq(await getAccountBalance(client, bca.id), '17364000.00');

  // Then upload unencrypted BCA PDF with all 4 rows (the 3 shared rows + 31/12 BIAYA ADM 15.000 DB)
  const pdf4 = generateBcaPdf({ lines: DEFAULT_BCA_PDF_LINES, password: null });
  const pdfRes = await client.uploadStatement({
    fileBytes: pdf4,
    filename: 'bca-overlap-4.pdf',
    mimeType: 'application/pdf',
    accountId: bca.id,
    commit: true,
  });
  assert.equal(pdfRes.status, 201, `overlapping PDF commit failed: ${pdfRes.text}`);
  assertNoFloatDrift(pdfRes.text);
  assert.equal(pdfRes.json.summary.total, 4);
  assert.equal(pdfRes.json.summary.duplikat, 3);
  assert.equal(pdfRes.json.summary.baru, 1);
  // Final balance = 17,364,000.00 - 15,000.00 = 17,349,000.00
  assertDecimalEq(await getAccountBalance(client, bca.id), '17349000.00');
  assert.equal((await client.get('/api/transactions')).json.transactions.length, 4);
});

test('T3-18: Malformed BCA CSV rows -> lossless raw_ingestion_events (?status=needs_review) -> reparse idempotent recovery', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA Needs Review',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '5000000.00',
  });

  const malformedCsv = buildMalformedBcaCsv();
  const res = await client.uploadStatement({
    fileBytes: Buffer.from(malformedCsv, 'utf8'),
    filename: 'malformed-recovery.csv',
    accountId: bca.id,
    commit: true,
  });
  assert.equal(res.status, 201, `malformed CSV commit failed: ${res.text}`);
  assert.equal(res.json.summary.baru, 2);
  assert.equal(res.json.summary.perlu_review, 3);
  // Only the 2 valid rows affect balance: 5,000,000 - 50,000 + 200,000 = 5,150,000.00
  assertDecimalEq(await getAccountBalance(client, bca.id), '5150000.00');

  const reviewRes = await client.get('/api/ingestion-events?status=needs_review');
  assert.equal(reviewRes.status, 200);
  const events = reviewRes.json.events || [];
  assert.ok(events.length >= 1, 'malformed rows must be archived under needs_review');

  // Reparse an archived event twice to confirm idempotent recovery without corrupting balance
  const targetEvent = events[0];
  const reparse1 = await client.post(`/api/ingestion-events/${targetEvent.id}/reparse`, {});
  const reparse2 = await client.post(`/api/ingestion-events/${targetEvent.id}/reparse`, {});
  assert.equal(reparse1.status, 200, `reparse1 failed: ${reparse1.text}`);
  assert.equal(reparse2.status, 200, `reparse2 failed: ${reparse2.text}`);
  assert.equal(reparse1.json.event.id, targetEvent.id);
  assert.equal(reparse2.json.event.id, targetEvent.id);
  assertDecimalEq(await getAccountBalance(client, bca.id), '5150000.00');
});

test('T3-19: Bidirectional ShopeePay -> BCA withdrawal reconciliation (±18m merges cleanly vs 45m outside ±30m does NOT merge)', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA Tahapan',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '1000000.00',
    institution: 'Bank BCA',
  });
  const spay = await createAccount(client, {
    name: 'ShopeePay Saldo',
    account_type: 'ewallet',
    currency: 'IDR',
    initial_balance: '1000000.00',
    institution: 'ShopeePay',
  });

  // Case A: 18 minutes apart (within ±30m) -> MUST reconcile as transfer
  assert.equal(
    (await client.post('/api/transactions', {
      account_id: spay.id,
      kind: 'expense',
      amount: '300000.00',
      occurred_at: '2026-12-10T10:00:00Z',
      merchant: 'Transfer ke BCA',
      memo: 'Tarik saldo ShopeePay ke BCA',
    })).status,
    201,
  );
  const bcaIn18 = await client.post('/api/transactions', {
    account_id: bca.id,
    kind: 'income',
    amount: '300000.00',
    occurred_at: '2026-12-10T10:18:00Z',
    merchant: 'ShopeePay',
    memo: 'BI-FAST CR TRANSFER DARI SHOPEEPAY',
  });
  assert.equal(bcaIn18.status, 201);
  assert.equal(bcaIn18.json.reconciled_transfer, true, '18m apart withdrawal must reconcile');

  // Case B: 45 minutes apart (outside ±30m) -> MUST NOT reconcile
  assert.equal(
    (await client.post('/api/transactions', {
      account_id: spay.id,
      kind: 'expense',
      amount: '150000.00',
      occurred_at: '2026-12-11T10:00:00Z',
      merchant: 'Transfer ke BCA',
      memo: 'Tarik saldo ShopeePay ke BCA',
    })).status,
    201,
  );
  const bcaIn45 = await client.post('/api/transactions', {
    account_id: bca.id,
    kind: 'income',
    amount: '150000.00',
    occurred_at: '2026-12-11T10:45:00Z',
    merchant: 'ShopeePay',
    memo: 'BI-FAST CR TRANSFER DARI SHOPEEPAY',
  });
  assert.equal(bcaIn45.status, 201);
  assert.notEqual(
    bcaIn45.json.reconciled_transfer,
    true,
    '45m apart entries exceed ±30m window and must NOT auto-reconcile',
  );

  // Dashboard shows only the unreconciled 150k expense & 150k income; reconciled 300k excluded from expense/income
  const dash = await client.get('/api/dashboard/summary?month=2026-12');
  assert.equal(dash.status, 200);
  assertDecimalEq(dash.json.total_expense, '150000.00');
  assertDecimalEq(dash.json.total_income, '150000.00');
  assertDecimalEq(dash.json.net_worth_idr, '2000000.00');
});
