import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  assertErrorEnvelope,
  assertSecretAbsent,
  createAccount,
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
// F9: BCA CSV Boundaries (6 tests)
// ============================================================================

test('T2-F9-01: Malformed CSV commits 2 valid rows and flags 3 malformed rows as Perlu Review without 500', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA Malformed',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '5000000.00',
  });

  const csv = buildMalformedBcaCsv();
  const res = await client.uploadStatement({
    fileBytes: Buffer.from(csv, 'utf8'),
    filename: 'malformed.csv',
    accountId: bca.id,
    commit: true,
  });
  assert.equal(res.status, 201, `malformed CSV should not 500: ${res.text}`);
  assertNoFloatDrift(res.text);
  assert.equal(res.json.summary.baru, 2);
  assert.equal(res.json.summary.perlu_review, 3);
  // Valid rows: -50000 + 200000 = +150000 -> 5150000.00
  assertDecimalEq(await getAccountBalance(client, bca.id), '5150000.00');
});

test('T2-F9-02: Empty 0-byte file upload returns 400/422 error envelope (never 500)', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA Empty',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '1000000.00',
  });

  const res = await client.uploadStatement({
    fileBytes: Buffer.alloc(0),
    filename: 'empty.csv',
    accountId: bca.id,
    commit: false,
  });
  assertErrorEnvelope(res, [400, 422]);
  assertDecimalEq(await getAccountBalance(client, bca.id), '1000000.00');
});

test('T2-F9-03: Header-only CSV parses cleanly with 0 transactions and leaves balance untouched', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA Header Only',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '2500000.00',
  });

  const headerOnly = 'Tanggal,Keterangan,Cabang,Jumlah,Tipe,Saldo\n';
  const res = await client.uploadStatement({
    fileBytes: Buffer.from(headerOnly, 'utf8'),
    filename: 'header-only.csv',
    accountId: bca.id,
    commit: true,
  });
  assert.ok([200, 201, 400, 422].includes(res.status), `unexpected status ${res.status}: ${res.text}`);
  if (res.status === 200 || res.status === 201) {
    assert.equal(res.json.summary.total, 0);
  }
  assertDecimalEq(await getAccountBalance(client, bca.id), '2500000.00');
});

test('T2-F9-04: Statement upload with missing or cross-tenant account_id is rejected (400/403/404/422)', async () => {
  const userA = await registerUser();
  const userB = await registerUser();
  const accA = await createAccount(userA.client, {
    name: 'BCA User A',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '5000000.00',
  });

  const missingAcc = await userA.client.uploadStatement({
    fileBytes: Buffer.from(SAMPLE_BCA_CSV, 'utf8'),
    filename: 'sample.csv',
    commit: false,
  });
  assertErrorEnvelope(missingAcc, [400, 422]);

  const crossTenant = await userB.client.uploadStatement({
    fileBytes: Buffer.from(SAMPLE_BCA_CSV, 'utf8'),
    filename: 'sample.csv',
    accountId: accA.id,
    commit: true,
  });
  assertErrorEnvelope(crossTenant, [403, 404]);
  assertDecimalEq(await getAccountBalance(userA.client, accA.id), '5000000.00');
});

test('T2-F9-05: UTF-8 BOM and Windows CRLF line endings in KlikBCA CSV parse identically to LF UTF-8', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA BOM CRLF',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '5000000.00',
  });

  const bomCrlfCsv = `\uFEFF${SAMPLE_BCA_CSV.replace(/\n/g, '\r\n')}`;
  const res = await client.uploadStatement({
    fileBytes: Buffer.from(bomCrlfCsv, 'utf8'),
    filename: 'bom-crlf.csv',
    accountId: bca.id,
    commit: true,
  });
  assert.equal(res.status, 201, `BOM/CRLF CSV failed: ${res.text}`);
  assert.equal(res.json.summary.baru, 4);
  assertDecimalEq(await getAccountBalance(client, bca.id), '17349000.00');
});

test('T2-F9-06: Corrupt binary file upload returns 400/422 error envelope (never 500)', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA Corrupt',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '1000000.00',
  });

  const randomBinary = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe]);
  const res = await client.uploadStatement({
    fileBytes: randomBinary,
    filename: 'not-a-statement.png',
    mimeType: 'image/png',
    accountId: bca.id,
    commit: false,
  });
  assertErrorEnvelope(res, [400, 422]);
});

// ============================================================================
// F10: BCA PDF Boundaries (6 tests)
// ============================================================================

test('T2-F10-01: Encrypted BCA PDF uploaded without password returns 400/422 error envelope', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA PDF NoPwd',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '5000000.00',
  });

  const secretPwd = 'MUST_NOT_OPEN_1234';
  const encPdf = generateBcaPdf({ lines: DEFAULT_BCA_PDF_LINES, password: secretPwd });
  const res = await client.uploadStatement({
    fileBytes: encPdf,
    filename: 'locked.pdf',
    mimeType: 'application/pdf',
    accountId: bca.id,
    commit: false,
  });
  assertErrorEnvelope(res, [400, 422], [secretPwd]);
  assertDecimalEq(await getAccountBalance(client, bca.id), '5000000.00');
});

test('T2-F10-02: Encrypted BCA PDF uploaded with WRONG password returns 400/422 and NEVER echoes the password', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA PDF WrongPwd',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '5000000.00',
  });

  const realPwd = 'REAL_BCA_PWD_9911';
  const wrongPwd = 'WRONG_ATTEMPT_PWD_7722';
  const encPdf = generateBcaPdf({ lines: DEFAULT_BCA_PDF_LINES, password: realPwd });

  const res = await client.uploadStatement({
    fileBytes: encPdf,
    filename: 'locked.pdf',
    mimeType: 'application/pdf',
    accountId: bca.id,
    password: wrongPwd,
    commit: true,
  });
  assertErrorEnvelope(res, [400, 422], [realPwd, wrongPwd]);

  // Verify wrong password was not persisted into raw_ingestion_events either
  const events = await client.get('/api/ingestion-events');
  assert.equal(events.status, 200);
  assertSecretAbsent(events.text, [realPwd, wrongPwd]);
  assertDecimalEq(await getAccountBalance(client, bca.id), '5000000.00');
});

test('T2-F10-03: Corrupt/truncated PDF bytes return 400/422 error envelope (never 500)', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA Corrupt PDF',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '1000000.00',
  });

  const truncatedPdf = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog', 'latin1');
  const res = await client.uploadStatement({
    fileBytes: truncatedPdf,
    filename: 'broken.pdf',
    mimeType: 'application/pdf',
    accountId: bca.id,
    commit: false,
  });
  assertErrorEnvelope(res, [400, 422]);
});

test('T2-F10-04: Valid PDF containing only header lines (0 transactions) succeeds cleanly with unchanged balance', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA Empty PDF',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '3000000.00',
  });

  const emptyPdf = generateBcaPdf({
    lines: [
      'PT BANK CENTRAL ASIA TBK',
      'REKENING TAHAPAN BCA - E-STATEMENT',
      'PERIODE : DESEMBER 2026',
      'SALDO AWAL : 3.000.000,00',
      'SALDO AKHIR : 3.000.000,00',
    ],
    password: null,
  });
  const res = await client.uploadStatement({
    fileBytes: emptyPdf,
    filename: 'no-mutations.pdf',
    mimeType: 'application/pdf',
    accountId: bca.id,
    commit: true,
  });
  assert.ok([200, 201, 400, 422].includes(res.status), `unexpected status ${res.status}: ${res.text}`);
  if (res.status === 200 || res.status === 201) {
    assert.equal(res.json.summary.baru, 0);
  }
  assertDecimalEq(await getAccountBalance(client, bca.id), '3000000.00');
});

test('T2-F10-05: Unnecessary password supplied for unencrypted PDF still parses and NEVER leaks password', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA Plain With Extra Pwd',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '5000000.00',
  });

  const extraPwd = 'UNNEEDED_SECRET_554433';
  const plainPdf = generateBcaPdf({ lines: DEFAULT_BCA_PDF_LINES, password: null });
  const res = await client.uploadStatement({
    fileBytes: plainPdf,
    filename: 'plain.pdf',
    mimeType: 'application/pdf',
    accountId: bca.id,
    password: extraPwd,
    commit: true,
  });
  assert.equal(res.status, 201, `plain PDF with extra password failed: ${res.text}`);
  assertSecretAbsent(res.text, [extraPwd]);
  assertSecretAbsent((await client.get('/api/ingestion-events')).text, [extraPwd]);
  assertDecimalEq(await getAccountBalance(client, bca.id), '17349000.00');
});

test('T2-F10-06: PDF mixing valid mutations with an unparseable mutation line handles gracefully without 500', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA Mixed PDF',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '5000000.00',
  });

  const mixedPdf = generateBcaPdf({
    lines: [
      'PT BANK CENTRAL ASIA TBK',
      'PERIODE : DESEMBER 2026',
      '02/12/2026 QRIS 0212 WARUNG KOPI NUSANTARA 0000 35.000,00 DB 4.965.000,00',
      '99/99/2026 BARIS CORRUPT BUKAN_ANGKA XX',
      '05/12/2026 BI-FAST CR BONUS 0000 100.000,00 CR 5.065.000,00',
    ],
    password: null,
  });
  const res = await client.uploadStatement({
    fileBytes: mixedPdf,
    filename: 'mixed.pdf',
    mimeType: 'application/pdf',
    accountId: bca.id,
    commit: true,
  });
  assert.equal(res.status, 201, `mixed PDF should not fail with 500: ${res.text}`);
  assert.equal(res.json.summary.baru, 2);
  assertDecimalEq(await getAccountBalance(client, bca.id), '5065000.00');
});

// ============================================================================
// F11: 2-Layer Deduplication Boundaries (6 tests)
// ============================================================================

test('T2-F11-01: Two identical same-day Rp35.000 coffees in same CSV BOTH import as Baru (occurrence index)', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA Two Coffees',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '500000.00',
  });

  const csv = buildIndonesianBcaCsv([
    { date: '02/12/2026', description: 'QRIS 0212 WARUNG KOPI NUSANTARA', amount: '35000.00', direction: 'DB', balance: '465000.00' },
    { date: '02/12/2026', description: 'QRIS 0212 WARUNG KOPI NUSANTARA', amount: '35000.00', direction: 'DB', balance: '430000.00' },
  ]);

  const res = await client.uploadStatement({
    fileBytes: Buffer.from(csv, 'utf8'),
    filename: 'two-coffees.csv',
    accountId: bca.id,
    commit: true,
  });
  assert.equal(res.status, 201);
  assert.equal(res.json.summary.baru, 2);
  assert.equal(res.json.summary.duplikat, 0);
  assertDecimalEq(await getAccountBalance(client, bca.id), '430000.00');
});

test('T2-F11-02: Re-uploading CSV with two identical same-day coffees flags BOTH as Duplikat', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA Two Coffees Reupload',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '500000.00',
  });

  const csv = buildIndonesianBcaCsv([
    { date: '02/12/2026', description: 'QRIS 0212 WARUNG KOPI NUSANTARA', amount: '35000.00', direction: 'DB', balance: '465000.00' },
    { date: '02/12/2026', description: 'QRIS 0212 WARUNG KOPI NUSANTARA', amount: '35000.00', direction: 'DB', balance: '430000.00' },
  ]);

  assert.equal(
    (
      await client.uploadStatement({
        fileBytes: Buffer.from(csv, 'utf8'),
        filename: 'two-coffees.csv',
        accountId: bca.id,
        commit: true,
      })
    ).status,
    201,
  );

  const reupload = await client.uploadStatement({
    fileBytes: Buffer.from(csv, 'utf8'),
    filename: 'two-coffees.csv',
    accountId: bca.id,
    commit: false,
  });
  assert.equal(reupload.status, 200);
  assert.equal(reupload.json.summary.duplikat, 2);
  assert.equal(reupload.json.summary.baru, 0);
});

test('T2-F11-03: Fuzzy dedup window boundary: identical amount 48 hours apart is NOT falsely deduplicated', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA 48h Window',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '500000.00',
  });

  // Pre-existing transaction on Dec 2
  assert.equal(
    (
      await client.post('/api/transactions', {
        account_id: bca.id,
        kind: 'expense',
        amount: '35000.00',
        occurred_at: '2026-12-02T10:00:00Z',
        merchant: 'Warung Kopi',
      })
    ).status,
    201,
  );

  // New statement row on Dec 4 (48h later) with identical amount
  const csv = buildIndonesianBcaCsv([
    { date: '04/12/2026', description: 'QRIS WARUNG KOPI', amount: '35000.00', direction: 'DB', balance: '430000.00' },
  ]);
  const preview = await client.uploadStatement({
    fileBytes: Buffer.from(csv, 'utf8'),
    filename: 'dec4.csv',
    accountId: bca.id,
    commit: false,
  });
  assert.equal(preview.status, 200);
  assert.equal(preview.json.summary.baru, 1);
  assert.equal(preview.json.summary.duplikat, 0);
});

test('T2-F11-04: Cross-account isolation: identical transaction on Account B is NOT deduplicated against Account A', async () => {
  const { client } = await registerUser();
  const bcaA = await createAccount(client, {
    name: 'BCA A',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '5000000.00',
  });
  const bcaB = await createAccount(client, {
    name: 'BCA B',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '5000000.00',
  });

  assert.equal(
    (
      await client.uploadStatement({
        fileBytes: Buffer.from(SAMPLE_BCA_CSV, 'utf8'),
        filename: 'sample.csv',
        accountId: bcaA.id,
        commit: true,
      })
    ).status,
    201,
  );

  const previewB = await client.uploadStatement({
    fileBytes: Buffer.from(SAMPLE_BCA_CSV, 'utf8'),
    filename: 'sample.csv',
    accountId: bcaB.id,
    commit: false,
  });
  assert.equal(previewB.status, 200);
  assert.equal(previewB.json.summary.baru, 4);
  assert.equal(previewB.json.summary.duplikat, 0);
});

test('T2-F11-05: Same amount & date on same account with OPPOSITE direction (CR vs DB) is NOT falsely deduplicated', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA Opposite Dir',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '1000000.00',
  });

  // Pre-existing income (CR) of 50000.00 on 05/12/2026
  assert.equal(
    (
      await client.post('/api/transactions', {
        account_id: bca.id,
        kind: 'income',
        amount: '50000.00',
        occurred_at: '2026-12-05T09:00:00Z',
        memo: 'Refund',
      })
    ).status,
    201,
  );

  // Statement row is expense (DB) of 50000.00 on 05/12/2026
  const csv = buildIndonesianBcaCsv([
    { date: '05/12/2026', description: 'QRIS BELANJA', amount: '50000.00', direction: 'DB', balance: '1000000.00' },
  ]);
  const preview = await client.uploadStatement({
    fileBytes: Buffer.from(csv, 'utf8'),
    filename: 'opposite-dir.csv',
    accountId: bca.id,
    commit: false,
  });
  assert.equal(preview.status, 200);
  assert.equal(preview.json.summary.baru, 1);
  assert.equal(preview.json.summary.duplikat, 0);
});

test('T2-F11-06: 1-cent difference (35000.00 vs 35000.01) on same day is NOT falsely deduplicated', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA Cent Diff',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '1000000.00',
  });

  assert.equal(
    (
      await client.post('/api/transactions', {
        account_id: bca.id,
        kind: 'expense',
        amount: '35000.00',
        occurred_at: '2026-12-02T09:00:00Z',
        merchant: 'Warung Kopi',
      })
    ).status,
    201,
  );

  const csv = buildIndonesianBcaCsv([
    { date: '02/12/2026', description: 'QRIS WARUNG KOPI', amount: '35000.01', direction: 'DB', balance: '929999.99' },
  ]);
  const preview = await client.uploadStatement({
    fileBytes: Buffer.from(csv, 'utf8'),
    filename: 'cent-diff.csv',
    accountId: bca.id,
    commit: false,
  });
  assert.equal(preview.status, 200);
  assert.equal(preview.json.summary.baru, 1);
  assert.equal(preview.json.summary.duplikat, 0);
});

// ============================================================================
// F12: Transfer Reconciliation Boundaries (6 tests)
// ============================================================================

test('T2-F12-01: Non-standard fee difference (Rp5.000 != Rp0 and != Rp1.000) does NOT falsely pair BCA -> ShopeePay', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '1000000.00',
    institution: 'Bank BCA',
  });
  const spay = await createAccount(client, {
    name: 'ShopeePay',
    account_type: 'ewallet',
    currency: 'IDR',
    initial_balance: '0.00',
    institution: 'ShopeePay',
  });

  assert.equal(
    (
      await client.post('/api/transactions', {
        account_id: spay.id,
        kind: 'income',
        amount: '100000.00',
        occurred_at: '2026-12-05T10:00:00Z',
        memo: 'Isi Saldo dari Bank BCA',
      })
    ).status,
    201,
  );

  const csv = buildIndonesianBcaCsv([
    {
      date: '05/12/2026',
      description: 'TRSF E-BANKING DB SHOPEEPAY VA 122081200000000',
      amount: '105000.00',
      direction: 'DB',
      balance: '895000.00',
    },
  ]);

  const preview = await client.uploadStatement({
    fileBytes: Buffer.from(csv, 'utf8'),
    filename: 'bad-fee.csv',
    accountId: bca.id,
    commit: false,
  });
  assert.equal(preview.status, 200);
  assert.equal(preview.json.summary.transfer_terdeteksi, 0);
  assert.equal(preview.json.summary.baru, 1);
});

test('T2-F12-02: Exact-timestamp transactions outside ±30m window (90m apart) do NOT auto-pair', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '1000000.00',
    institution: 'Bank BCA',
  });
  const spay = await createAccount(client, {
    name: 'ShopeePay',
    account_type: 'ewallet',
    currency: 'IDR',
    initial_balance: '0.00',
    institution: 'ShopeePay',
  });

  assert.equal(
    (
      await client.post('/api/transactions', {
        account_id: spay.id,
        kind: 'income',
        amount: '100000.00',
        occurred_at: '2026-12-06T08:00:00Z',
        memo: 'Isi Saldo ShopeePay',
      })
    ).status,
    201,
  );

  // 90 minutes later (outside ±30m exact window)
  const bcaOut = await client.post('/api/transactions', {
    account_id: bca.id,
    kind: 'expense',
    amount: '101000.00',
    occurred_at: '2026-12-06T09:30:00Z',
    memo: 'TRSF E-BANKING DB SHOPEEPAY VA 122081200000000',
  });
  assert.equal(bcaOut.status, 201);
  assert.notEqual(bcaOut.json.reconciled_transfer, true);
});

test('T2-F12-03: Regular QRIS expense (non-ShopeePay VA) does NOT falsely pair with same-amount ShopeePay inflow', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '1000000.00',
    institution: 'Bank BCA',
  });
  const spay = await createAccount(client, {
    name: 'ShopeePay',
    account_type: 'ewallet',
    currency: 'IDR',
    initial_balance: '0.00',
    institution: 'ShopeePay',
  });

  assert.equal(
    (
      await client.post('/api/transactions', {
        account_id: spay.id,
        kind: 'income',
        amount: '100000.00',
        occurred_at: '2026-12-07T10:00:00Z',
        memo: 'Cashback / refund teman',
      })
    ).status,
    201,
  );

  const csv = buildIndonesianBcaCsv([
    {
      date: '07/12/2026',
      description: 'QRIS 0712 TOKO BUKU GRAMEDIA',
      amount: '100000.00',
      direction: 'DB',
      balance: '900000.00',
    },
  ]);
  const preview = await client.uploadStatement({
    fileBytes: Buffer.from(csv, 'utf8'),
    filename: 'regular-qris.csv',
    accountId: bca.id,
    commit: false,
  });
  assert.equal(preview.status, 200);
  assert.equal(preview.json.summary.transfer_terdeteksi, 0);
  assert.equal(preview.json.summary.baru, 1);
});

test('T2-F12-04: Reverse ShopeePay -> BCA with mismatched amount (251000 vs 250000) does NOT auto-pair', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '1000000.00',
    institution: 'Bank BCA',
  });
  const spay = await createAccount(client, {
    name: 'ShopeePay',
    account_type: 'ewallet',
    currency: 'IDR',
    initial_balance: '500000.00',
    institution: 'ShopeePay',
  });

  assert.equal(
    (
      await client.post('/api/transactions', {
        account_id: spay.id,
        kind: 'expense',
        amount: '251000.00',
        occurred_at: '2026-12-08T10:00:00Z',
        memo: 'Transfer ke BCA',
      })
    ).status,
    201,
  );

  const bcaIn = await client.post('/api/transactions', {
    account_id: bca.id,
    kind: 'income',
    amount: '250000.00',
    occurred_at: '2026-12-08T10:05:00Z',
    memo: 'BI-FAST CR SHOPEEPAY',
  });
  assert.equal(bcaIn.status, 201);
  assert.notEqual(bcaIn.json.reconciled_transfer, true);
});

test('T2-F12-05: Cross-tenant isolation: User A BCA SHOPEEPAY VA NEVER pairs with User B ShopeePay inflow', async () => {
  const userA = await registerUser();
  const userB = await registerUser();

  const bcaA = await createAccount(userA.client, {
    name: 'BCA A',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '5000000.00',
    institution: 'Bank BCA',
  });
  const spayB = await createAccount(userB.client, {
    name: 'ShopeePay B',
    account_type: 'ewallet',
    currency: 'IDR',
    initial_balance: '0.00',
    institution: 'ShopeePay',
  });

  assert.equal(
    (
      await userB.client.post('/api/transactions', {
        account_id: spayB.id,
        kind: 'income',
        amount: '100000.00',
        occurred_at: '2026-12-01T10:00:00Z',
        memo: 'Isi Saldo dari Bank BCA',
      })
    ).status,
    201,
  );

  const previewA = await userA.client.uploadStatement({
    fileBytes: Buffer.from(SAMPLE_BCA_CSV, 'utf8'),
    filename: 'sample.csv',
    accountId: bcaA.id,
    commit: false,
  });
  assert.equal(previewA.status, 200);
  assert.equal(previewA.json.summary.transfer_terdeteksi, 0);
});

test('T2-F12-06: Already-reconciled ShopeePay inflow is NOT double-paired against a second BCA outflow', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '2000000.00',
    institution: 'Bank BCA',
  });
  const spay = await createAccount(client, {
    name: 'ShopeePay',
    account_type: 'ewallet',
    currency: 'IDR',
    initial_balance: '0.00',
    institution: 'ShopeePay',
  });

  // Single ShopeePay inflow
  assert.equal(
    (
      await client.post('/api/transactions', {
        account_id: spay.id,
        kind: 'income',
        amount: '100000.00',
        occurred_at: '2026-12-09T10:00:00Z',
        memo: 'Isi Saldo dari Bank BCA',
      })
    ).status,
    201,
  );

  // First BCA outflow reconciles against it
  const first = await client.post('/api/transactions', {
    account_id: bca.id,
    kind: 'expense',
    amount: '100000.00',
    occurred_at: '2026-12-09T10:02:00Z',
    memo: 'TRSF E-BANKING DB 0912/REF1 SHOPEEPAY VA 122081200000000',
    provider_ref: '0912/REF1',
  });
  assert.equal(first.status, 201);
  assert.equal(first.json.reconciled_transfer, true);

  // Second distinct BCA outflow on same day must NOT re-pair the already reconciled ShopeePay inflow
  const second = await client.post('/api/transactions', {
    account_id: bca.id,
    kind: 'expense',
    amount: '100000.00',
    occurred_at: '2026-12-09T10:05:00Z',
    memo: 'TRSF E-BANKING DB 0912/REF2 SHOPEEPAY VA 122081200000000',
    provider_ref: '0912/REF2',
  });
  assert.equal(second.status, 201);
  assert.notEqual(second.json.reconciled_transfer, true);
});
