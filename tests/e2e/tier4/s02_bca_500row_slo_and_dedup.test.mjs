import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createAccount,
  extractExportTransactions,
  getAccountBalance,
  parseRfc4180Csv,
  registerUser,
} from '../lib/client.mjs';
import { assertDecimalEq, assertNoFloatDrift, subDec } from '../lib/decimal.mjs';
import { buildSynthetic500RowBcaCsv } from '../lib/fixtures.mjs';

// ============================================================================
// Tier 4 — S02: 500-Row BCA Statement Import SLO, Exact Checksum & Dedup
// ============================================================================

test('S02: 500-row synthetic BCA statement import (< 3000ms SLO), exact BigInt checksum, same-day dup preservation, re-import dedup & warm dashboard < 500ms', async () => {
  const { client } = await registerUser();
  const synth = buildSynthetic500RowBcaCsv('50000000.00');
  assert.equal(synth.rowCount, 500);

  const bca = await createAccount(client, {
    name: 'BCA Tahapan 500-Row',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: synth.openingBalance,
    institution: 'Bank BCA',
  });

  // 1. Dry-run preview must inspect all 500 rows cleanly without mutating ledger
  const preview = await client.uploadStatement({
    fileBytes: Buffer.from(synth.csv, 'utf8'),
    filename: 'synthetic-500-rows.csv',
    mimeType: 'text/csv',
    accountId: bca.id,
    commit: false,
    timeoutMs: 15000,
  });
  assert.equal(preview.status, 200, `500-row preview failed: ${preview.text}`);
  assertNoFloatDrift(preview.text);
  assert.equal(preview.json.summary.total, 500);
  assert.equal(preview.json.summary.baru, 500);
  assert.equal(preview.json.summary.duplikat, 0);
  assertDecimalEq(await getAccountBalance(client, bca.id), synth.openingBalance);

  // 2. ACID commit of 500 rows must complete under the < 3000ms SLO
  const commit = await client.uploadStatement({
    fileBytes: Buffer.from(synth.csv, 'utf8'),
    filename: 'synthetic-500-rows.csv',
    mimeType: 'text/csv',
    accountId: bca.id,
    commit: true,
    timeoutMs: 15000,
  });
  assert.equal(commit.status, 201, `500-row commit failed: ${commit.text}`);
  assertNoFloatDrift(commit.text);
  assert.equal(commit.json.summary.total, 500);
  assert.equal(commit.json.summary.baru, 500);
  assert.equal(commit.json.summary.perlu_review, 0);
  assert.ok(
    commit.durationMs < 3000,
    `500-row BCA CSV commit exceeded 3000ms SLO: took ${commit.durationMs.toFixed(1)}ms`,
  );

  // 3. Exact NUMERIC(18,2) BigInt balance verification
  assertDecimalEq(commit.json.account_balance, synth.expectedFinalBalance);
  assertDecimalEq(await getAccountBalance(client, bca.id), synth.expectedFinalBalance);

  // 4. Verify same-day identical-amount rows (indices 20 & 21: 2x WARUNG KOPI NUSANTARA Rp35,000.00) were BOTH preserved
  const kopiRes = await client.get('/api/transactions?search=WARUNG%20KOPI%20NUSANTARA&per_page=100');
  assert.equal(kopiRes.status, 200);
  const kopiMatches = (kopiRes.json.transactions || []).filter((t) => t.amount === '35000.00' || t.amount === '35000');
  assert.equal(
    kopiMatches.length,
    2,
    `expected both same-day Rp35.000 WARUNG KOPI transactions preserved via occurrence index, got ${kopiMatches.length}`,
  );

  // 5. Re-import the exact same 500-row CSV -> 500 Duplikat, 0 Baru, balance unchanged
  const reimport = await client.uploadStatement({
    fileBytes: Buffer.from(synth.csv, 'utf8'),
    filename: 'synthetic-500-rows.csv',
    mimeType: 'text/csv',
    accountId: bca.id,
    commit: true,
    timeoutMs: 15000,
  });
  assert.equal(reimport.status, 201, `500-row re-import failed: ${reimport.text}`);
  assert.equal(reimport.json.summary.total, 500);
  assert.equal(reimport.json.summary.baru, 0);
  assert.equal(reimport.json.summary.duplikat, 500);
  assertDecimalEq(await getAccountBalance(client, bca.id), synth.expectedFinalBalance);

  // 6. Warm Dashboard Summary load must be < 500ms with exact income, expense & net worth
  const dash = await client.get('/api/dashboard/summary?month=2026-12');
  assert.equal(dash.status, 200, `dashboard failed: ${dash.text}`);
  assertNoFloatDrift(dash.text);
  assert.ok(
    dash.durationMs < 500,
    `Dashboard summary over 500 rows exceeded 500ms SLO: took ${dash.durationMs.toFixed(1)}ms`,
  );
  assertDecimalEq(dash.json.total_income, synth.expectedTotalIncome);
  assertDecimalEq(dash.json.total_expense, synth.expectedTotalExpense);
  assertDecimalEq(
    dash.json.net_cashflow,
    subDec(synth.expectedTotalIncome, synth.expectedTotalExpense),
  );
  assertDecimalEq(dash.json.net_worth_idr, synth.expectedFinalBalance);

  // 7. Full JSON & CSV export must round-trip all 500 rows without float drift
  const jsonExp = await client.get('/api/export?format=json');
  assertNoFloatDrift(jsonExp.text);
  assert.equal(extractExportTransactions(jsonExp).length, 500);

  const csvExp = await client.get('/api/export?format=csv');
  assert.equal(csvExp.status, 200);
  const csvRows = parseRfc4180Csv(csvExp.text);
  assert.equal(csvRows.length, 501); // 1 header + 500 rows
});
