import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  assertErrorEnvelope,
  assertSecretAbsent,
  createAccount,
  extractExportTransactions,
  getAccountBalance,
  registerUser,
} from '../lib/client.mjs';
import { assertDecimalEq, assertNoFloatDrift } from '../lib/decimal.mjs';
import { SAMPLE_BCA_CSV } from '../lib/fixtures.mjs';
import { DEFAULT_BCA_PDF_LINES, generateBcaPdf } from '../lib/pdf.mjs';

// ============================================================================
// Tier 4 — S04: Encrypted RC4-128 BCA PDF Workflow & Zero-Password Privacy Audit
// ============================================================================

test('S04: Encrypted RC4-128 BCA PDF workflow (missing pwd, wrong pwd, valid preview+commit, cross-format CSV dedup, exhaustive zero-password audit)', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA Tahapan E-Statement',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '5000000.00',
    institution: 'Bank BCA',
  });

  const secretValidPwd = 'BCA_CANARY_VALID_08051992';
  const secretWrongPwd = 'BCA_CANARY_WRONG_11111111';
  const encPdf = generateBcaPdf({ lines: DEFAULT_BCA_PDF_LINES, password: secretValidPwd });

  // 1. Missing password on encrypted PDF MUST fail with 400/401/422 and zero mutation
  const noPwdRes = await client.uploadStatement({
    fileBytes: encPdf,
    filename: 'mybca-dec-2026.pdf',
    mimeType: 'application/pdf',
    accountId: bca.id,
    commit: false,
  });
  assertErrorEnvelope(noPwdRes, [400, 401, 422], [secretValidPwd, secretWrongPwd]);
  assertDecimalEq(await getAccountBalance(client, bca.id), '5000000.00');

  // 2. Wrong password MUST fail cleanly without echoing or leaking either canary password
  const badPwdRes = await client.uploadStatement({
    fileBytes: encPdf,
    filename: 'mybca-dec-2026.pdf',
    mimeType: 'application/pdf',
    accountId: bca.id,
    password: secretWrongPwd,
    commit: true,
  });
  assertErrorEnvelope(badPwdRes, [400, 401, 422], [secretValidPwd, secretWrongPwd]);
  assertDecimalEq(await getAccountBalance(client, bca.id), '5000000.00');
  assert.equal((await client.get('/api/transactions')).json.transactions.length, 0);

  // 3. Valid password dry-run preview (commit=false) returns 200 with 4 Baru rows & zero mutation
  const previewRes = await client.uploadStatement({
    fileBytes: encPdf,
    filename: 'mybca-dec-2026.pdf',
    mimeType: 'application/pdf',
    accountId: bca.id,
    password: secretValidPwd,
    commit: false,
  });
  assert.equal(previewRes.status, 200, `encrypted PDF preview failed: ${previewRes.text}`);
  assertNoFloatDrift(previewRes.text);
  assertSecretAbsent(previewRes.text, [secretValidPwd, secretWrongPwd]);
  assert.equal(previewRes.json.format, 'bca_pdf');
  assert.equal(previewRes.json.committed, false);
  assert.equal(previewRes.json.summary.total, 4);
  assert.equal(previewRes.json.summary.baru, 4);
  assertDecimalEq(await getAccountBalance(client, bca.id), '5000000.00');

  // 4. Valid password commit (commit=true) updates balance 5,000,000.00 -> 17,349,000.00
  const commitRes = await client.uploadStatement({
    fileBytes: encPdf,
    filename: 'mybca-dec-2026.pdf',
    mimeType: 'application/pdf',
    accountId: bca.id,
    password: secretValidPwd,
    commit: true,
  });
  assert.equal(commitRes.status, 201, `encrypted PDF commit failed: ${commitRes.text}`);
  assertNoFloatDrift(commitRes.text);
  assertSecretAbsent(commitRes.text, [secretValidPwd, secretWrongPwd]);
  assert.equal(commitRes.json.format, 'bca_pdf');
  assert.equal(commitRes.json.committed, true);
  assert.equal(commitRes.json.summary.baru, 4);
  assertDecimalEq(commitRes.json.account_balance, '17349000.00');
  assertDecimalEq(await getAccountBalance(client, bca.id), '17349000.00');

  // 5. Cross-format deduplication: uploading matching KlikBCA CSV marks all 4 rows Duplikat
  const csvOverlap = await client.uploadStatement({
    fileBytes: Buffer.from(SAMPLE_BCA_CSV, 'utf8'),
    filename: 'klikbca-dec-2026.csv',
    mimeType: 'text/csv',
    accountId: bca.id,
    commit: true,
  });
  assert.equal(csvOverlap.status, 201, `cross-format CSV dedup failed: ${csvOverlap.text}`);
  assert.equal(csvOverlap.json.summary.total, 4);
  assert.equal(csvOverlap.json.summary.duplikat, 4);
  assert.equal(csvOverlap.json.summary.baru, 0);
  assertDecimalEq(await getAccountBalance(client, bca.id), '17349000.00');

  // 6. Exhaustive zero-password persistence audit across events, transactions, and JSON export
  const eventsRes = await client.get('/api/ingestion-events');
  const txsRes = await client.get('/api/transactions');
  const exportRes = await client.get('/api/export?format=json');

  assert.equal(eventsRes.status, 200);
  assert.equal(txsRes.status, 200);
  assertNoFloatDrift(exportRes.text);
  assert.equal(extractExportTransactions(exportRes).length, 4);

  assertSecretAbsent(eventsRes.text, [secretValidPwd, secretWrongPwd]);
  assertSecretAbsent(txsRes.text, [secretValidPwd, secretWrongPwd]);
  assertSecretAbsent(exportRes.text, [secretValidPwd, secretWrongPwd]);
});
