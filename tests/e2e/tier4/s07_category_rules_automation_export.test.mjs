import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createAccount,
  createCategory,
  extractExportTransactions,
  getAccountBalance,
  parseRfc4180Csv,
  registerUser,
} from '../lib/client.mjs';
import { assertDecimalEq, assertNoFloatDrift } from '../lib/decimal.mjs';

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
// Tier 4 — S07: Category-Rules Automation Lifecycle, Malformed Recovery & Export
// ============================================================================

test('S07: BCA statement with uncategorized + malformed rows -> needs_review reparse -> priority rules -> apply -> dashboard, budgets & CSV/JSON export', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA Auto-Rule Lifecycle',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '5000000.00',
    institution: 'Bank BCA',
  });

  // 1. Import BCA statement containing 4 valid uncategorized rows + 2 malformed rows
  const mixedCsv = [
    'Tanggal,Keterangan,Cabang,Jumlah,Tipe,Saldo',
    '02/12/2026,"QRIS 0212 WARUNG KOPI NUSANTARA JAKARTA",0000,"35,000.00",DB,"4,965,000.00"',
    '03/12/2026,"QRIS 0312 KEDAI KOPI STASIUN",0000,"25,000.00",DB,"4,940,000.00"',
    '99/99/2026,"BARIS RUSAK TANGGAL",0000,"10,000.00",DB,"4,930,000.00"',
    '04/12/2026,"DEBIT CARD ALFAMART SUDIRMAN",0000,"80,000.00",DB,"4,860,000.00"',
    '05/12/2026,"BARIS RUSAK NOMINAL",0000,"NOT_A_NUMBER",DB,"4,860,000.00"',
    '06/12/2026,"DEBIT CARD INDOMARET KUNINGAN",0000,"60,000.00",DB,"4,800,000.00"',
    '',
  ].join('\n');

  const importRes = await client.uploadStatement({
    fileBytes: Buffer.from(mixedCsv, 'utf8'),
    filename: 'mixed-rules-malformed.csv',
    accountId: bca.id,
    commit: true,
  });
  assert.equal(importRes.status, 201, `mixed CSV import failed: ${importRes.text}`);
  assertNoFloatDrift(importRes.text);
  assert.equal(importRes.json.summary.total, 6);
  assert.equal(importRes.json.summary.baru, 4);
  assert.equal(importRes.json.summary.perlu_review, 2);
  // Balance = 5,000,000 - (35k + 25k + 80k + 60k) = 4,800,000.00
  assertDecimalEq(await getAccountBalance(client, bca.id), '4800000.00');

  // 2. Inspect lossless raw_ingestion_events (?status=needs_review) and invoke reparse
  const reviewRes = await client.get('/api/ingestion-events?status=needs_review');
  assert.equal(reviewRes.status, 200);
  const reviewEvents = reviewRes.json.events || [];
  assert.ok(reviewEvents.length >= 1, 'malformed rows must be archived with status=needs_review');
  const reparseRes = await client.post(`/api/ingestion-events/${reviewEvents[0].id}/reparse`, {});
  assert.equal(reparseRes.status, 200, `reparse failed: ${reparseRes.text}`);
  assertDecimalEq(await getAccountBalance(client, bca.id), '4800000.00');

  // 3. Create categories + budgets (simulating "Buat aturan otomatis dari koreksi ini")
  const catKopiSpesial = await createCategory(client, { name: 'Kopi Spesialti', direction: 'expense' });
  const catKopiUmum = await createCategory(client, { name: 'Kopi Harian', direction: 'expense' });
  const catMinimarket = await createCategory(client, { name: 'Minimarket', direction: 'expense' });

  const bKopiSpesial = (await client.post('/api/budgets', { category_id: catKopiSpesial.id, amount_limit: '100000.00' })).json.budget;
  const bMinimarket = (await client.post('/api/budgets', { category_id: catMinimarket.id, amount_limit: '200000.00' })).json.budget;

  // Priority 10 specific regex beats Priority 20 broad keyword
  assert.equal(
    (await client.post('/api/category-rules', {
      category_id: catKopiSpesial.id,
      priority: 10,
      match_type: 'regex',
      pattern: 'WARUNG\\s+KOPI\\s+NUSANTARA',
      field: 'any',
      is_active: true,
    })).status,
    201,
  );
  assert.equal(
    (await client.post('/api/category-rules', {
      category_id: catKopiUmum.id,
      priority: 20,
      match_type: 'keyword',
      pattern: 'KOPI',
      field: 'any',
      is_active: true,
    })).status,
    201,
  );
  assert.equal(
    (await client.post('/api/category-rules', {
      category_id: catMinimarket.id,
      priority: 15,
      match_type: 'regex',
      pattern: 'ALFAMART|INDOMARET',
      field: 'any',
      is_active: true,
    })).status,
    201,
  );

  // 4. Apply rules retroactively to all 4 uncategorized transactions
  const applyRes = await client.post('/api/category-rules/apply', { only_uncategorized: true });
  assert.equal(applyRes.status, 200, `apply rules failed: ${applyRes.text}`);
  assert.equal(applyRes.json.updated_count, 4);

  // 5. Verify Dashboard category breakdown reflects exact rule attribution
  const dash = await client.get('/api/dashboard/summary?month=2026-12');
  assert.equal(dash.status, 200);
  assertNoFloatDrift(dash.text);
  assertDecimalEq(dash.json.total_expense, '200000.00');

  const amtSpesial = findBreakdownAmount(dash.json.category_breakdown, catKopiSpesial.id, catKopiSpesial.name);
  const amtUmum = findBreakdownAmount(dash.json.category_breakdown, catKopiUmum.id, catKopiUmum.name);
  const amtMini = findBreakdownAmount(dash.json.category_breakdown, catMinimarket.id, catMinimarket.name);
  assertDecimalEq(amtSpesial, '35000.00');
  assertDecimalEq(amtUmum, '25000.00');
  assertDecimalEq(amtMini, '140000.00');

  // 6. Verify Budgets updated accurately
  const budRes = await client.get('/api/budgets?month=2026-12');
  assertNoFloatDrift(budRes.text);
  assertDecimalEq(budRes.json.budgets.find((b) => b.id === bKopiSpesial.id).spent, '35000.00');
  assertDecimalEq(budRes.json.budgets.find((b) => b.id === bMinimarket.id).spent, '140000.00');
  assertDecimalEq(budRes.json.budgets.find((b) => b.id === bMinimarket.id).usage_pct, '70.00');

  // 7. Verify RFC-4180 CSV & JSON exports preserve categorized transactions with zero float drift
  const jsonExp = await client.get('/api/export?format=json');
  assertNoFloatDrift(jsonExp.text);
  const expTxs = extractExportTransactions(jsonExp);
  assert.equal(expTxs.length, 4);
  assert.equal(expTxs.filter((t) => t.category_id === catMinimarket.id).length, 2);
  assert.equal(expTxs.filter((t) => t.category_id === catKopiSpesial.id).length, 1);
  assert.equal(expTxs.filter((t) => t.category_id === catKopiUmum.id).length, 1);

  const csvExp = await client.get('/api/export?format=csv');
  assert.equal(csvExp.status, 200);
  const csvRows = parseRfc4180Csv(csvExp.text);
  assert.equal(csvRows.length, 5); // header + 4 rows
});
