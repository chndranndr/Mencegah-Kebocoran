import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  apiRequest,
  assertErrorEnvelope,
  createAccount,
  createCategory,
  createGroup,
  extractExportTransactions,
  getAccountBalance,
  registerUser,
} from '../lib/client.mjs';
import { assertDecimalEq, assertNoFloatDrift } from '../lib/decimal.mjs';
import { buildIndonesianBcaCsv } from '../lib/fixtures.mjs';

// ============================================================================
// Tier 4 — S09: Multi-User (Budi & Siti) End-to-End Security & Tenant Isolation Audit
// ============================================================================

test('S09: Multi-user (Budi & Siti) security audit: unauth 401, tampered JWT 401, bad login 401, notif allowlist 403 & full cross-tenant isolation', async () => {
  // 1. Unauthenticated probes MUST return 401 with safe error envelope
  for (const path of ['/api/me', '/api/accounts', '/api/transactions', '/api/budgets', '/api/snapshots', '/api/export?format=json']) {
    assertErrorEnvelope(await apiRequest('GET', path), 401);
  }

  // 2. Register Budi & Siti as two completely isolated tenants
  const budi = await registerUser({ default_currency: 'IDR', closing_day: 25 });
  const siti = await registerUser({ default_currency: 'IDR', closing_day: 1 });

  // 3. Tampered JWT signature MUST be rejected with 401
  const jwtParts = budi.token.split('.');
  const tamperedJwt =
    jwtParts.length === 3
      ? `${jwtParts[0]}.${jwtParts[1]}.${jwtParts[2].split('').reverse().join('')}`
      : `${budi.token}tampered`;
  assertErrorEnvelope(await apiRequest('GET', '/api/me', { token: tamperedJwt }), 401, [budi.password]);

  // 4. Bad login credentials MUST return 401 without echoing password
  const badLoginPwd = 'WrongCanaryPassword!99';
  assertErrorEnvelope(
    await apiRequest('POST', '/api/auth/login', {
      body: { email: budi.email, password: badLoginPwd },
    }),
    401,
    [badLoginPwd, budi.password],
  );

  // 5. Notification non-allowlisted Android package MUST be rejected with 403
  for (const blockedPkg of ['com.whatsapp', 'com.android.mms', 'com.google.android.gm']) {
    assertErrorEnvelope(
      await budi.client.post('/api/ingest/notification', {
        package_name: blockedPkg,
        title: 'SMS OTP',
        text: 'Kode OTP bank Anda 123456',
        received_at: '2026-12-10T08:00:00Z',
      }),
      403,
    );
  }

  // 6. Budi builds a complete Phase 1 financial footprint
  const budiGroup = await createGroup(budi.client, 'Keuangan Pribadi Budi');
  const budiBca = await createAccount(budi.client, {
    name: 'BCA Prioritas Budi',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '15000000.00',
    group_id: budiGroup.id,
  });
  const budiCat = await createCategory(budi.client, { name: 'Investasi Budi', direction: 'expense' });
  const budiRule = (
    await budi.client.post('/api/category-rules', {
      category_id: budiCat.id,
      priority: 10,
      match_type: 'keyword',
      pattern: 'BUDI_SECRET_MERCHANT',
      field: 'any',
      is_active: true,
    })
  ).json.rule;
  const budiBudget = (
    await budi.client.post('/api/budgets', { category_id: budiCat.id, amount_limit: '5000000.00' })
  ).json.budget;
  const budiTx = (
    await budi.client.post('/api/transactions', {
      account_id: budiBca.id,
      category_id: budiCat.id,
      kind: 'expense',
      amount: '1250000.00',
      occurred_at: '2026-12-10T10:00:00Z',
      merchant: 'BUDI_SECRET_MERCHANT',
      memo: 'Rahasia Budi',
    })
  ).json.transaction;
  const budiEvent = (
    await budi.client.post('/api/ingest/notification', {
      package_name: 'com.bca.mybca.omni.android',
      title: 'Transaksi QRIS',
      text: 'Pembayaran Rp50.000 di BUDI_SECRET_MERCHANT',
      received_at: '2026-12-10T10:30:00Z',
    })
  ).json;
  await budi.client.post('/api/snapshots/trigger', { snapshot_date: '2026-12-10' });

  // 7. Siti executes exhaustive cross-tenant read/write/delete/import/reparse probes against Budi's IDs
  assertErrorEnvelope(await siti.client.patch(`/api/account-groups/${budiGroup.id}`, { name: 'Pwned' }), [403, 404]);
  assertErrorEnvelope(await siti.client.delete(`/api/account-groups/${budiGroup.id}`), [403, 404]);
  assertErrorEnvelope(await siti.client.patch(`/api/accounts/${budiBca.id}`, { name: 'Pwned' }), [403, 404]);
  assertErrorEnvelope(await siti.client.delete(`/api/accounts/${budiBca.id}`), [403, 404]);
  assertErrorEnvelope(await siti.client.patch(`/api/categories/${budiCat.id}`, { name: 'Pwned' }), [403, 404]);
  assertErrorEnvelope(await siti.client.delete(`/api/categories/${budiCat.id}`), [403, 404]);
  assertErrorEnvelope(await siti.client.patch(`/api/category-rules/${budiRule.id}`, { pattern: 'PWN' }), [403, 404]);
  assertErrorEnvelope(await siti.client.delete(`/api/category-rules/${budiRule.id}`), [403, 404]);
  assertErrorEnvelope(await siti.client.patch(`/api/budgets/${budiBudget.id}`, { amount_limit: '1.00' }), [403, 404]);
  assertErrorEnvelope(await siti.client.delete(`/api/budgets/${budiBudget.id}`), [403, 404]);
  assertErrorEnvelope(await siti.client.get(`/api/transactions/${budiTx.id}`), [403, 404]);
  assertErrorEnvelope(await siti.client.patch(`/api/transactions/${budiTx.id}`, { amount: '1.00' }), [403, 404]);
  assertErrorEnvelope(await siti.client.delete(`/api/transactions/${budiTx.id}`), [403, 404]);
  assertErrorEnvelope(await siti.client.post(`/api/ingestion-events/${budiEvent.event_id}/reparse`, {}), [403, 404]);

  // Siti tries creating a transaction on Budi's account
  assertErrorEnvelope(
    await siti.client.post('/api/transactions', {
      account_id: budiBca.id,
      kind: 'expense',
      amount: '500000.00',
      occurred_at: '2026-12-11T10:00:00Z',
    }),
    [403, 404],
  );

  // Siti tries uploading a BCA CSV statement into Budi's account
  const evilCsv = buildIndonesianBcaCsv([
    { date: '11/12/2026', description: 'EVIL_DEBIT', amount: '999000.00', direction: 'DB', balance: '12751000.00' },
  ]);
  assertErrorEnvelope(
    await siti.client.uploadStatement({
      fileBytes: Buffer.from(evilCsv, 'utf8'),
      filename: 'evil.csv',
      accountId: budiBca.id,
      commit: true,
    }),
    [403, 404],
  );

  // Siti's list/dashboard/export endpoints must contain ZERO data from Budi
  const sitiAccounts = await siti.client.get('/api/accounts');
  const sitiTxs = await siti.client.get('/api/transactions');
  const sitiEvents = await siti.client.get('/api/ingestion-events');
  const sitiDash = await siti.client.get('/api/dashboard/summary?month=2026-12');
  const sitiExp = await siti.client.get('/api/export?format=json');

  assertNoFloatDrift(sitiDash.text);
  assert.equal(sitiAccounts.json.accounts.length, 0);
  assert.equal(sitiTxs.json.transactions.length, 0);
  assert.equal(sitiEvents.text.includes('BUDI_SECRET_MERCHANT'), false);
  assertDecimalEq(sitiDash.json.net_worth_idr, '0.00');
  assert.equal(extractExportTransactions(sitiExp).length, 0);

  // 8. Confirm Budi's financial state is 100% untouched (15,000,000 - 1,250,000 = 13,750,000.00)
  assertDecimalEq(await getAccountBalance(budi.client, budiBca.id), '13750000.00');
  assert.equal((await budi.client.get(`/api/transactions/${budiTx.id}`)).status, 200);
});
