import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  assertSecretAbsent,
  createAccount,
  findCategoryByName,
  getAccountBalance,
  registerUser,
} from '../lib/client.mjs';
import { assertDecimalEq, assertNoFloatDrift } from '../lib/decimal.mjs';
import {
  SAMPLE_BCA_CSV,
  buildFiveColBcaCsv,
  buildIndonesianBcaCsv,
  buildInternationalBcaCsv,
  buildMultiLineAndPendBcaCsv,
  buildSynthetic500RowBcaCsv,
} from '../lib/fixtures.mjs';
import { DEFAULT_BCA_PDF_LINES, generateBcaPdf } from '../lib/pdf.mjs';

// ============================================================================
// F9: BCA CSV e-Statement Ingestion (6 tests)
// ============================================================================

test('T1-F9-01: BCA CSV dry-run preview (commit=false) returns 200 with 4 Baru rows and leaves balance untouched', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA Tahapan',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '5000000.00',
    institution: 'Bank BCA',
  });

  const res = await client.uploadStatement({
    fileBytes: Buffer.from(SAMPLE_BCA_CSV, 'utf8'),
    filename: 'sample-statement.csv',
    mimeType: 'text/csv',
    accountId: bca.id,
    commit: false,
  });
  assert.equal(res.status, 200, `CSV preview failed: ${res.text}`);
  assertNoFloatDrift(res.text);
  assert.equal(res.json.format, 'bca_csv');
  assert.equal(res.json.committed, false);
  assert.equal(res.json.summary.total, 4);
  assert.equal(res.json.summary.baru, 4);
  assert.equal(res.json.rows.length, 4);
  assertDecimalEq(await getAccountBalance(client, bca.id), '5000000.00');
});

test('T1-F9-02: BCA CSV commit (commit=true) on canonical unquoted Indonesian CSV updates balance 5000000.00 -> 17349000.00', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA Tahapan',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '5000000.00',
    institution: 'Bank BCA',
  });

  const res = await client.uploadStatement({
    fileBytes: Buffer.from(SAMPLE_BCA_CSV, 'utf8'),
    filename: 'sample-statement.csv',
    mimeType: 'text/csv',
    accountId: bca.id,
    commit: true,
  });
  assert.equal(res.status, 201, `CSV commit failed: ${res.text}`);
  assertNoFloatDrift(res.text);
  assert.equal(res.json.format, 'bca_csv');
  assert.equal(res.json.committed, true);
  assert.equal(res.json.summary.baru, 4);
  assertDecimalEq(res.json.account_balance, '17349000.00');
  assertDecimalEq(await getAccountBalance(client, bca.id), '17349000.00');
});

test('T1-F9-03: International quoted KlikBCA CSV with metadata headers & footers parses cleanly', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA KlikBCA Intl',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '5000000.00',
  });

  const csv = buildInternationalBcaCsv({ includeMetadata: true, includeFooter: true });
  const res = await client.uploadStatement({
    fileBytes: Buffer.from(csv, 'utf8'),
    filename: 'klikbca-intl.csv',
    mimeType: 'text/csv',
    accountId: bca.id,
    commit: true,
  });
  assert.equal(res.status, 201, `Intl CSV commit failed: ${res.text}`);
  assertNoFloatDrift(res.text);
  assert.equal(res.json.summary.baru, 2);
  assert.equal(res.json.summary.perlu_review, 0);
  // 5000000.00 - 45000.00 + 1250000.00 = 6205000.00
  assertDecimalEq(await getAccountBalance(client, bca.id), '6205000.00');
});

test('T1-F9-04: 5-column KlikBCA CSV with merged Jumlah DB/CR column parses debit and credit accurately', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA 5-Col',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '5000000.00',
  });

  const csv = buildFiveColBcaCsv();
  const res = await client.uploadStatement({
    fileBytes: Buffer.from(csv, 'utf8'),
    filename: 'klikbca-5col.csv',
    mimeType: 'text/csv',
    accountId: bca.id,
    commit: true,
  });
  assert.equal(res.status, 201, `5-col CSV commit failed: ${res.text}`);
  assertNoFloatDrift(res.text);
  assert.equal(res.json.summary.baru, 2);
  // 5000000.00 - 250000.00 + 1500000.00 = 6250000.00
  assertDecimalEq(await getAccountBalance(client, bca.id), '6250000.00');
});

test('T1-F9-05: Multi-line RFC-4180 quoted descriptions and PEND date rows parse without dropping entries', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA Multiline',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '5000000.00',
  });

  const csv = buildMultiLineAndPendBcaCsv();
  const res = await client.uploadStatement({
    fileBytes: Buffer.from(csv, 'utf8'),
    filename: 'multiline-pend.csv',
    mimeType: 'text/csv',
    accountId: bca.id,
    commit: true,
  });
  assert.equal(res.status, 201, `Multiline/PEND CSV commit failed: ${res.text}`);
  assertNoFloatDrift(res.text);
  assert.equal(res.json.summary.total, 3);
  assert.ok(res.json.summary.baru >= 2, 'at least non-PEND multiline rows must commit as Baru');
  assert.equal(res.json.summary.baru + res.json.summary.perlu_review, 3);
});

test('T1-F9-06: Performance SLA: 500-row synthetic BCA CSV commits in < 3000ms with exact BigInt balance', async () => {
  const { client } = await registerUser();
  const synth = buildSynthetic500RowBcaCsv('50000000.00');
  const bca = await createAccount(client, {
    name: 'BCA 500 Rows',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: synth.openingBalance,
  });

  const res = await client.uploadStatement({
    fileBytes: Buffer.from(synth.csv, 'utf8'),
    filename: 'synthetic-500-rows.csv',
    mimeType: 'text/csv',
    accountId: bca.id,
    commit: true,
    timeoutMs: 15000,
  });
  assert.equal(res.status, 201, `500-row commit failed: ${res.text}`);
  assertNoFloatDrift(res.text);
  assert.equal(res.json.summary.total, 500);
  assert.equal(res.json.summary.baru, 500);
  assert.ok(
    res.durationMs < 3000,
    `500-row BCA CSV commit exceeded 3000ms SLA: took ${Math.round(res.durationMs)}ms`,
  );
  assertDecimalEq(res.json.account_balance, synth.expectedFinalBalance);
  assertDecimalEq(await getAccountBalance(client, bca.id), synth.expectedFinalBalance);
});

// ============================================================================
// F10: BCA PDF e-Statement Ingestion & RAM-Only Password Decryption (5 tests)
// ============================================================================

test('T1-F10-01: Unencrypted BCA PDF dry-run preview returns 200 format="bca_pdf" with 4 Baru rows', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA PDF Plain',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '5000000.00',
  });

  const pdfBytes = generateBcaPdf({ lines: DEFAULT_BCA_PDF_LINES, password: null });
  const res = await client.uploadStatement({
    fileBytes: pdfBytes,
    filename: 'estatement-plain.pdf',
    mimeType: 'application/pdf',
    accountId: bca.id,
    commit: false,
  });
  assert.equal(res.status, 200, `Plain PDF preview failed: ${res.text}`);
  assertNoFloatDrift(res.text);
  assert.equal(res.json.format, 'bca_pdf');
  assert.equal(res.json.committed, false);
  assert.equal(res.json.summary.baru, 4);
  assertDecimalEq(await getAccountBalance(client, bca.id), '5000000.00');
});

test('T1-F10-02: Unencrypted BCA PDF commit returns 201 and updates balance 5000000.00 -> 17349000.00', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA PDF Commit',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '5000000.00',
  });

  const pdfBytes = generateBcaPdf({ lines: DEFAULT_BCA_PDF_LINES, password: null });
  const res = await client.uploadStatement({
    fileBytes: pdfBytes,
    filename: 'estatement-plain.pdf',
    mimeType: 'application/pdf',
    accountId: bca.id,
    commit: true,
  });
  assert.equal(res.status, 201, `Plain PDF commit failed: ${res.text}`);
  assertNoFloatDrift(res.text);
  assert.equal(res.json.format, 'bca_pdf');
  assert.equal(res.json.committed, true);
  assertDecimalEq(res.json.account_balance, '17349000.00');
  assertDecimalEq(await getAccountBalance(client, bca.id), '17349000.00');
});

test('T1-F10-03: RC4-128 password-protected BCA PDF preview with valid password extracts all 4 rows', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA PDF Encrypted Preview',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '5000000.00',
  });

  const pdfPassword = 'DOB15081995SECRET';
  const pdfBytes = generateBcaPdf({ lines: DEFAULT_BCA_PDF_LINES, password: pdfPassword });
  const res = await client.uploadStatement({
    fileBytes: pdfBytes,
    filename: 'estatement-encrypted.pdf',
    mimeType: 'application/pdf',
    accountId: bca.id,
    password: pdfPassword,
    commit: false,
  });
  assert.equal(res.status, 200, `Encrypted PDF preview failed: ${res.text}`);
  assertNoFloatDrift(res.text);
  assert.equal(res.json.format, 'bca_pdf');
  assert.equal(res.json.summary.baru, 4);
  assertSecretAbsent(res.text, [pdfPassword]);
  assertDecimalEq(await getAccountBalance(client, bca.id), '5000000.00');
});

test('T1-F10-04: RC4-128 password-protected BCA PDF commit updates balance accurately to 17349000.00', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA PDF Encrypted Commit',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '5000000.00',
  });

  const pdfPassword = 'MYBCA_RAM_ONLY_99';
  const pdfBytes = generateBcaPdf({ lines: DEFAULT_BCA_PDF_LINES, password: pdfPassword });
  const res = await client.uploadStatement({
    fileBytes: pdfBytes,
    filename: 'estatement-encrypted.pdf',
    mimeType: 'application/pdf',
    accountId: bca.id,
    password: pdfPassword,
    commit: true,
  });
  assert.equal(res.status, 201, `Encrypted PDF commit failed: ${res.text}`);
  assertNoFloatDrift(res.text);
  assert.equal(res.json.committed, true);
  assertDecimalEq(res.json.account_balance, '17349000.00');
  assertDecimalEq(await getAccountBalance(client, bca.id), '17349000.00');
});

test('T1-F10-05: RAM-only PDF password never leaks to ingest response, ingestion-events, or transactions', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA PDF Secret Check',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '5000000.00',
  });

  const secretPwd = 'TOPSECRET_PDF_PWD_88421';
  const pdfBytes = generateBcaPdf({ lines: DEFAULT_BCA_PDF_LINES, password: secretPwd });
  const ingestRes = await client.uploadStatement({
    fileBytes: pdfBytes,
    filename: 'secret-check.pdf',
    mimeType: 'application/pdf',
    accountId: bca.id,
    password: secretPwd,
    commit: true,
  });
  assert.equal(ingestRes.status, 201);
  assertSecretAbsent(ingestRes.text, [secretPwd]);

  const eventsRes = await client.get('/api/ingestion-events');
  assert.equal(eventsRes.status, 200);
  assertSecretAbsent(eventsRes.text, [secretPwd]);

  const txRes = await client.get('/api/transactions');
  assert.equal(txRes.status, 200);
  assertSecretAbsent(txRes.text, [secretPwd]);
});

// ============================================================================
// F11: 2-Layer Deduplication Engine (6 tests)
// ============================================================================

test('T1-F11-01: Re-previewing committed SAMPLE_BCA_CSV flags all 4 rows as Duplikat with matched_existing_id', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA Dedup Preview',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '5000000.00',
  });

  const first = await client.uploadStatement({
    fileBytes: Buffer.from(SAMPLE_BCA_CSV, 'utf8'),
    filename: 'sample.csv',
    accountId: bca.id,
    commit: true,
  });
  assert.equal(first.status, 201);

  const secondPreview = await client.uploadStatement({
    fileBytes: Buffer.from(SAMPLE_BCA_CSV, 'utf8'),
    filename: 'sample.csv',
    accountId: bca.id,
    commit: false,
  });
  assert.equal(secondPreview.status, 200);
  assert.equal(secondPreview.json.summary.duplikat, 4);
  assert.equal(secondPreview.json.summary.baru, 0);
  for (const row of secondPreview.json.rows) {
    assert.equal(row.status, 'Duplikat');
    assert.ok(row.matched_existing_id, 'Duplikat preview row must reference matched_existing_id');
  }
});

test('T1-F11-02: Re-committing identical SAMPLE_BCA_CSV is idempotent with zero balance drift', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA Dedup Idempotent',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '5000000.00',
  });

  assert.equal(
    (
      await client.uploadStatement({
        fileBytes: Buffer.from(SAMPLE_BCA_CSV, 'utf8'),
        filename: 'sample.csv',
        accountId: bca.id,
        commit: true,
      })
    ).status,
    201,
  );
  assertDecimalEq(await getAccountBalance(client, bca.id), '17349000.00');

  const secondCommit = await client.uploadStatement({
    fileBytes: Buffer.from(SAMPLE_BCA_CSV, 'utf8'),
    filename: 'sample.csv',
    accountId: bca.id,
    commit: true,
  });
  assert.ok([200, 201].includes(secondCommit.status));
  assert.equal(secondCommit.json.summary.baru, 0);
  assert.equal(secondCommit.json.summary.duplikat, 4);
  assertDecimalEq(await getAccountBalance(client, bca.id), '17349000.00');

  const txList = await client.get(`/api/transactions?account_id=${encodeURIComponent(bca.id)}`);
  assert.equal(txList.json.total, 4);
});

test('T1-F11-03: Layer 1 deduplication matches existing transaction by provider_ref', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA Layer1',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '5000000.00',
  });

  const existing = await client.post('/api/transactions', {
    account_id: bca.id,
    kind: 'expense',
    amount: '101000.00',
    occurred_at: '2026-12-01T10:00:00Z',
    merchant: 'SHOPEEPAY VA',
    memo: 'TRSF E-BANKING DB 0112/FTSCY/WS95011 101000.00 SHOPEEPAY VA 122081200000000',
    provider_ref: '0112/FTSCY/WS95011',
  });
  assert.equal(existing.status, 201);

  const preview = await client.uploadStatement({
    fileBytes: Buffer.from(SAMPLE_BCA_CSV, 'utf8'),
    filename: 'sample.csv',
    accountId: bca.id,
    commit: false,
  });
  assert.equal(preview.status, 200);
  assert.ok(preview.json.summary.duplikat >= 1, 'row with matching provider_ref must be Duplikat');
});

test('T1-F11-04: Layer 2 fuzzy deduplication matches manual/notification tx on (account_id, amount, ±24h)', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA Layer2 Fuzzy',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '5000000.00',
  });

  // Pre-insert QRIS coffee purchase on same day with no provider_ref
  const manual = await client.post('/api/transactions', {
    account_id: bca.id,
    kind: 'expense',
    amount: '35000.00',
    occurred_at: '2026-12-02T07:30:00Z',
    merchant: 'Warung Kopi Nusantara',
  });
  assert.equal(manual.status, 201);

  const preview = await client.uploadStatement({
    fileBytes: Buffer.from(SAMPLE_BCA_CSV, 'utf8'),
    filename: 'sample.csv',
    accountId: bca.id,
    commit: false,
  });
  assert.equal(preview.status, 200);
  const dupRows = preview.json.rows.filter((r) => r.status === 'Duplikat');
  assert.ok(dupRows.length >= 1, 'matching 35000.00 row within ±24h must be flagged Duplikat');
  assert.ok(
    dupRows.some((r) => r.matched_existing_id === manual.json.transaction.id),
    'matched_existing_id should reference the pre-existing manual transaction',
  );
});

test('T1-F11-05: Partial overlap CSV commits only Baru rows and adjusts balance solely by new rows', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA Partial Overlap',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '5000000.00',
  });

  const batch1 = buildIndonesianBcaCsv([
    { date: '01/12/2026', description: 'QRIS WARUNG A', amount: '20000.00', direction: 'DB', balance: '4980000.00' },
    { date: '02/12/2026', description: 'QRIS WARUNG B', amount: '30000.00', direction: 'DB', balance: '4950000.00' },
  ]);
  assert.equal(
    (
      await client.uploadStatement({
        fileBytes: Buffer.from(batch1, 'utf8'),
        filename: 'batch1.csv',
        accountId: bca.id,
        commit: true,
      })
    ).status,
    201,
  );
  assertDecimalEq(await getAccountBalance(client, bca.id), '4950000.00');

  // Batch 2 repeats the 2 rows above and adds 2 new rows (-50000 + 200000 = +150000 net)
  const batch2 = buildIndonesianBcaCsv([
    { date: '01/12/2026', description: 'QRIS WARUNG A', amount: '20000.00', direction: 'DB', balance: '4980000.00' },
    { date: '02/12/2026', description: 'QRIS WARUNG B', amount: '30000.00', direction: 'DB', balance: '4950000.00' },
    { date: '03/12/2026', description: 'QRIS WARUNG C', amount: '50000.00', direction: 'DB', balance: '4900000.00' },
    { date: '04/12/2026', description: 'BI-FAST CR BONUS', amount: '200000.00', direction: 'CR', balance: '5100000.00' },
  ]);
  const res2 = await client.uploadStatement({
    fileBytes: Buffer.from(batch2, 'utf8'),
    filename: 'batch2.csv',
    accountId: bca.id,
    commit: true,
  });
  assert.equal(res2.status, 201);
  assert.equal(res2.json.summary.duplikat, 2);
  assert.equal(res2.json.summary.baru, 2);
  assertDecimalEq(await getAccountBalance(client, bca.id), '5100000.00');
});

test('T1-F11-06: Cross-format deduplication flags BCA PDF rows as Duplikat after committing matching BCA CSV', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA Cross Format',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '5000000.00',
  });

  assert.equal(
    (
      await client.uploadStatement({
        fileBytes: Buffer.from(SAMPLE_BCA_CSV, 'utf8'),
        filename: 'sample.csv',
        accountId: bca.id,
        commit: true,
      })
    ).status,
    201,
  );

  const pdfBytes = generateBcaPdf({ lines: DEFAULT_BCA_PDF_LINES, password: null });
  const pdfPreview = await client.uploadStatement({
    fileBytes: pdfBytes,
    filename: 'sample.pdf',
    mimeType: 'application/pdf',
    accountId: bca.id,
    commit: false,
  });
  assert.equal(pdfPreview.status, 200);
  assert.equal(pdfPreview.json.summary.duplikat, 4);
  assert.equal(pdfPreview.json.summary.baru, 0);
});

// ============================================================================
// F12: BCA <-> ShopeePay Transfer Reconciliation & Admin Fee (6 tests)
// ============================================================================

test('T1-F12-01: BCA SHOPEEPAY VA 101000.00 pairs with ShopeePay inflow 100000.00 as Transfer Terdeteksi + Rp1.000 Biaya Admin Bank', async () => {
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

  // Pre-record ShopeePay top-up inflow on 01/12/2026
  const inflow = await client.post('/api/transactions', {
    account_id: spay.id,
    kind: 'income',
    amount: '100000.00',
    occurred_at: '2026-12-01T10:15:00Z',
    merchant: 'Bank BCA',
    memo: 'Isi Saldo sebesar Rp100.000 dari Bank BCA',
  });
  assert.equal(inflow.status, 201);

  const preview = await client.uploadStatement({
    fileBytes: Buffer.from(SAMPLE_BCA_CSV, 'utf8'),
    filename: 'sample.csv',
    accountId: bca.id,
    commit: false,
  });
  assert.equal(preview.status, 200);
  assert.ok(preview.json.summary.transfer_terdeteksi >= 1, `expected Transfer Terdeteksi, got ${preview.text}`);
  const xferRow = preview.json.rows.find((r) => r.status === 'Transfer Terdeteksi');
  assert.ok(xferRow);
  assertDecimalEq(xferRow.admin_fee, '1000.00');

  const commitRes = await client.uploadStatement({
    fileBytes: Buffer.from(SAMPLE_BCA_CSV, 'utf8'),
    filename: 'sample.csv',
    accountId: bca.id,
    commit: true,
  });
  assert.equal(commitRes.status, 201);

  const adminCat = await findCategoryByName(client, 'Biaya Admin Bank');
  assert.ok(adminCat);
  const feeTxs = await client.get(`/api/transactions?category_id=${encodeURIComponent(adminCat.id)}`);
  assert.equal(feeTxs.status, 200);
  assert.ok(
    (feeTxs.json.transactions || []).some((t) => t.amount === '1000.00' || t.amount === '1000'),
    `expected Rp1.000 Biaya Admin Bank expense after reconciliation: ${feeTxs.text}`,
  );
  assertDecimalEq(await getAccountBalance(client, spay.id), '100000.00');
  assertDecimalEq(await getAccountBalance(client, bca.id), '17349000.00');
});

test('T1-F12-02: Zero-fee BCA SHOPEEPAY VA 100000.00 pairs with ShopeePay 100000.00 without inflating expenses', async () => {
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
    initial_balance: '0.00',
    institution: 'ShopeePay',
  });

  assert.equal(
    (
      await client.post('/api/transactions', {
        account_id: spay.id,
        kind: 'income',
        amount: '100000.00',
        occurred_at: '2026-12-05T14:00:00Z',
        merchant: 'Bank BCA',
        memo: 'Isi Saldo dari Bank BCA',
      })
    ).status,
    201,
  );

  const csv = buildIndonesianBcaCsv([
    {
      date: '05/12/2026',
      description: 'TRSF E-BANKING DB 0512/FTSCY/WS95011 100000.00 SHOPEEPAY VA 122081200000000',
      amount: '100000.00',
      direction: 'DB',
      balance: '900000.00',
    },
  ]);

  const commitRes = await client.uploadStatement({
    fileBytes: Buffer.from(csv, 'utf8'),
    filename: 'topup-nofee.csv',
    accountId: bca.id,
    commit: true,
  });
  assert.equal(commitRes.status, 201);
  assert.equal(commitRes.json.summary.transfer_terdeteksi, 1);
  assertDecimalEq(await getAccountBalance(client, bca.id), '900000.00');
  assertDecimalEq(await getAccountBalance(client, spay.id), '100000.00');

  const dash = await client.get('/api/dashboard/summary?month=2026-12');
  assert.equal(dash.status, 200);
  assertDecimalEq(dash.json.total_expense, '0.00');
  assertDecimalEq(dash.json.total_income, '0.00');
  assertDecimalEq(dash.json.net_worth_idr, '1000000.00');
});

test('T1-F12-03: Reverse transfer: ShopeePay outflow 250000.00 pairs with BCA inflow 250000.00 within ±30m', async () => {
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
    initial_balance: '500000.00',
    institution: 'ShopeePay',
  });

  // Outflow from ShopeePay at 10:00
  const spayOut = await client.post('/api/transactions', {
    account_id: spay.id,
    kind: 'expense',
    amount: '250000.00',
    occurred_at: '2026-12-10T10:00:00Z',
    merchant: 'Transfer ke Bank BCA',
    memo: 'Tarik saldo ShopeePay ke BCA',
  });
  assert.equal(spayOut.status, 201);

  // Matching inflow into BCA 10 minutes later
  const bcaIn = await client.post('/api/transactions', {
    account_id: bca.id,
    kind: 'income',
    amount: '250000.00',
    occurred_at: '2026-12-10T10:10:00Z',
    merchant: 'ShopeePay',
    memo: 'BI-FAST CR TRANSFER DARI SHOPEEPAY',
  });
  assert.equal(bcaIn.status, 201);
  assert.equal(bcaIn.json.reconciled_transfer, true);

  assertDecimalEq(await getAccountBalance(client, spay.id), '250000.00');
  assertDecimalEq(await getAccountBalance(client, bca.id), '1250000.00');

  const dash = await client.get('/api/dashboard/summary?month=2026-12');
  assert.equal(dash.status, 200);
  assertDecimalEq(dash.json.net_worth_idr, '1500000.00');
  assertDecimalEq(dash.json.total_expense, '0.00');
  assertDecimalEq(dash.json.total_income, '0.00');
});

test('T1-F12-04: Reconciled BCA -> ShopeePay top-up with Rp1.000 fee counts ONLY Rp1.000 as expense in dashboard', async () => {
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
        occurred_at: '2026-12-12T08:00:00Z',
        memo: 'Isi Saldo dari Bank BCA',
      })
    ).status,
    201,
  );

  const bcaOut = await client.post('/api/transactions', {
    account_id: bca.id,
    kind: 'expense',
    amount: '101000.00',
    occurred_at: '2026-12-12T08:05:00Z',
    memo: 'TRSF E-BANKING DB SHOPEEPAY VA 122081200000000',
  });
  assert.equal(bcaOut.status, 201);
  assert.equal(bcaOut.json.reconciled_transfer, true);

  const dash = await client.get('/api/dashboard/summary?month=2026-12');
  assert.equal(dash.status, 200);
  assertDecimalEq(dash.json.total_expense, '1000.00');
  assertDecimalEq(dash.json.total_income, '0.00');
  assertDecimalEq(dash.json.net_worth_idr, '999000.00');
});

test('T1-F12-05: Reverse statement import: BCA CR from ShopeePay reconciles against existing ShopeePay outflow', async () => {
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
    initial_balance: '400000.00',
    institution: 'ShopeePay',
  });

  assert.equal(
    (
      await client.post('/api/transactions', {
        account_id: spay.id,
        kind: 'expense',
        amount: '200000.00',
        occurred_at: '2026-12-14T11:00:00Z',
        merchant: 'Transfer ke BCA',
        memo: 'Kirim uang ke Bank BCA',
      })
    ).status,
    201,
  );

  const csv = buildIndonesianBcaCsv([
    {
      date: '14/12/2026',
      description: 'BI-FAST CR SHOPEEPAY TRANSFER MASUK',
      amount: '200000.00',
      direction: 'CR',
      balance: '1200000.00',
    },
  ]);

  const res = await client.uploadStatement({
    fileBytes: Buffer.from(csv, 'utf8'),
    filename: 'spay-to-bca.csv',
    accountId: bca.id,
    commit: true,
  });
  assert.equal(res.status, 201);
  assert.equal(res.json.summary.transfer_terdeteksi, 1);
  assertDecimalEq(await getAccountBalance(client, bca.id), '1200000.00');
  assertDecimalEq(await getAccountBalance(client, spay.id), '200000.00');
});

test('T1-F12-06: SPayLater expense + BCA repayment transfer counts expense exactly once and restores SPayLater to 0.00', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '2000000.00',
  });
  const spaylater = await createAccount(client, {
    name: 'SPayLater',
    account_type: 'credit_card',
    currency: 'IDR',
    initial_balance: '0.00',
  });

  assert.equal(
    (
      await client.post('/api/transactions', {
        account_id: spaylater.id,
        kind: 'expense',
        amount: '150000.00',
        occurred_at: '2026-12-03T15:00:00Z',
        merchant: 'Shopee Elektronik',
      })
    ).status,
    201,
  );
  assertDecimalEq(await getAccountBalance(client, spaylater.id), '-150000.00');

  assert.equal(
    (
      await client.post('/api/transactions', {
        account_id: bca.id,
        counterparty_account_id: spaylater.id,
        kind: 'transfer',
        amount: '150000.00',
        occurred_at: '2026-12-20T09:00:00Z',
        memo: 'Bayar tagihan SPayLater',
      })
    ).status,
    201,
  );

  assertDecimalEq(await getAccountBalance(client, bca.id), '1850000.00');
  assertDecimalEq(await getAccountBalance(client, spaylater.id), '0.00');

  const dash = await client.get('/api/dashboard/summary?month=2026-12');
  assert.equal(dash.status, 200);
  assertDecimalEq(dash.json.total_expense, '150000.00');
  assertDecimalEq(dash.json.net_worth_idr, '1850000.00');
});
