import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  apiRequest,
  createAccount,
  createGroup,
  findCategoryByName,
  getAccountBalance,
  registerUser,
} from '../lib/client.mjs';
import {
  assertDecimalEq,
  assertNoFloatDrift,
  mulRateToIdr,
} from '../lib/decimal.mjs';

// ============================================================================
// F1: Health & Auth (6 tests)
// ============================================================================

test('T1-F1-01: GET /health returns 200 { status: "ok", db: "ok" } without authentication', async () => {
  const res = await apiRequest('GET', '/health');
  assert.equal(res.status, 200, `expected 200, got ${res.status} (${res.text})`);
  assert.equal(res.json?.status, 'ok');
  assert.equal(res.json?.db, 'ok');
});

test('T1-F1-02: POST /api/auth/register creates user with defaults and seeds starter Kakeibo categories including Biaya Admin Bank', async () => {
  const { user, email, client } = await registerUser();
  assert.equal(user.email, email);
  assert.equal(user.default_currency, 'IDR');
  assert.equal(user.closing_day, 1);

  const catRes = await client.get('/api/categories');
  assert.equal(catRes.status, 200);
  const categories = catRes.json?.categories || [];
  assert.ok(categories.length >= 1, 'starter categories should be seeded on registration');

  const biayaAdmin = await findCategoryByName(client, 'Biaya Admin Bank');
  assert.ok(biayaAdmin, 'starter categories must include "Biaya Admin Bank"');
  assert.equal(biayaAdmin.direction, 'expense');
});

test('T1-F1-03: POST /api/auth/login authenticates registered user and returns valid JWT', async () => {
  const { email, password, user } = await registerUser();
  const loginRes = await apiRequest('POST', '/api/auth/login', {
    body: { email, password },
  });
  assert.equal(loginRes.status, 200, `login failed: ${loginRes.text}`);
  assert.ok(typeof loginRes.json?.token === 'string' && loginRes.json.token.length > 10);
  assert.equal(loginRes.json?.user?.id, user.id);
  assert.equal(loginRes.json?.user?.email, email);

  // Verify the newly issued token works on /api/me
  const meRes = await apiRequest('GET', '/api/me', { token: loginRes.json.token });
  assert.equal(meRes.status, 200);
  assert.equal(meRes.json?.user?.id, user.id);
});

test('T1-F1-04: GET /api/me returns authenticated user profile matching registered details', async () => {
  const { user, email, client } = await registerUser();
  const res = await client.get('/api/me');
  assert.equal(res.status, 200, `GET /api/me failed: ${res.text}`);
  assert.equal(res.json?.user?.id, user.id);
  assert.equal(res.json?.user?.email, email);
  assert.equal(res.json?.user?.default_currency, 'IDR');
  assert.equal(res.json?.user?.closing_day, 1);
});

test('T1-F1-05: PATCH /api/me updates default_currency and closing_day and persists across requests', async () => {
  const { client } = await registerUser();
  const patchRes = await client.patch('/api/me', {
    default_currency: 'SGD',
    closing_day: 25,
  });
  assert.equal(patchRes.status, 200, `PATCH /api/me failed: ${patchRes.text}`);
  assert.equal(patchRes.json?.user?.default_currency, 'SGD');
  assert.equal(patchRes.json?.user?.closing_day, 25);

  const meRes = await client.get('/api/me');
  assert.equal(meRes.status, 200);
  assert.equal(meRes.json?.user?.default_currency, 'SGD');
  assert.equal(meRes.json?.user?.closing_day, 25);
});

test('T1-F1-06: POST /api/auth/register honors explicit default_currency and closing_day', async () => {
  const { user, client } = await registerUser({
    default_currency: 'USD',
    closing_day: 28,
  });
  assert.equal(user.default_currency, 'USD');
  assert.equal(user.closing_day, 28);

  const meRes = await client.get('/api/me');
  assert.equal(meRes.status, 200);
  assert.equal(meRes.json?.user?.default_currency, 'USD');
  assert.equal(meRes.json?.user?.closing_day, 28);
});

// ============================================================================
// F2: Account Groups (5 tests)
// ============================================================================

test('T1-F2-01: POST /api/account-groups creates a custom account group with id and created_at', async () => {
  const { client } = await registerUser();
  const res = await client.post('/api/account-groups', { name: 'Operasional Harian' });
  assert.equal(res.status, 201, `create group failed: ${res.text}`);
  assert.ok(res.json?.group?.id);
  assert.equal(res.json?.group?.name, 'Operasional Harian');
  assert.ok(res.json?.group?.created_at);
});

test('T1-F2-02: GET /api/account-groups lists all account groups for authenticated user', async () => {
  const { client } = await registerUser();
  const g1 = await createGroup(client, 'Operasional Harian');
  const g2 = await createGroup(client, 'Dana Darurat');
  const g3 = await createGroup(client, 'Investasi');

  const res = await client.get('/api/account-groups');
  assert.equal(res.status, 200);
  const ids = (res.json?.groups || []).map((g) => g.id);
  assert.ok(ids.includes(g1.id));
  assert.ok(ids.includes(g2.id));
  assert.ok(ids.includes(g3.id));
});

test('T1-F2-03: PATCH /api/account-groups/:id renames group and persists update', async () => {
  const { client } = await registerUser();
  const group = await createGroup(client, 'Tabungan Awal');

  const patchRes = await client.patch(`/api/account-groups/${group.id}`, {
    name: 'Dana Darurat 12 Bulan',
  });
  assert.equal(patchRes.status, 200, `rename group failed: ${patchRes.text}`);
  assert.equal(patchRes.json?.group?.name, 'Dana Darurat 12 Bulan');

  const listRes = await client.get('/api/account-groups');
  assert.equal(listRes.status, 200);
  const found = (listRes.json?.groups || []).find((g) => g.id === group.id);
  assert.equal(found?.name, 'Dana Darurat 12 Bulan');
});

test('T1-F2-04: DELETE /api/account-groups/:id deletes an unused account group with 204', async () => {
  const { client } = await registerUser();
  const group = await createGroup(client, 'Sementara');

  const delRes = await client.delete(`/api/account-groups/${group.id}`);
  assert.equal(delRes.status, 204, `delete group failed: ${delRes.text}`);

  const listRes = await client.get('/api/account-groups');
  assert.equal(listRes.status, 200);
  const ids = (listRes.json?.groups || []).map((g) => g.id);
  assert.equal(ids.includes(group.id), false);
});

test('T1-F2-05: GET /api/accounts?group_id=... filters accounts accurately by custom group', async () => {
  const { client } = await registerUser();
  const ops = await createGroup(client, 'Operasional');
  const emergency = await createGroup(client, 'Darurat');

  const bca = await createAccount(client, {
    name: 'BCA Tahapan',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '5000000.00',
    group_id: ops.id,
    institution: 'Bank BCA',
  });
  const deposit = await createAccount(client, {
    name: 'Deposito Darurat',
    account_type: 'investment',
    currency: 'IDR',
    initial_balance: '20000000.00',
    group_id: emergency.id,
  });

  const opsRes = await client.get(`/api/accounts?group_id=${encodeURIComponent(ops.id)}`);
  assert.equal(opsRes.status, 200);
  assertNoFloatDrift(opsRes.text);
  const opsIds = (opsRes.json?.accounts || []).map((a) => a.id);
  assert.deepEqual(opsIds, [bca.id]);

  const emRes = await client.get(`/api/accounts?group_id=${encodeURIComponent(emergency.id)}`);
  assert.equal(emRes.status, 200);
  const emIds = (emRes.json?.accounts || []).map((a) => a.id);
  assert.deepEqual(emIds, [deposit.id]);
});

// ============================================================================
// F3: Multi-Account Management & Signed Balance Convention (6 tests)
// ============================================================================

test('T1-F3-01: POST /api/accounts supports all 6 account types with exact decimal strings', async () => {
  const { client } = await registerUser();
  const specs = [
    { name: 'Dompet Tunai', account_type: 'cash', currency: 'IDR', initial_balance: '450000.00' },
    { name: 'BCA Tahapan', account_type: 'bank', currency: 'IDR', initial_balance: '10000000.50', institution: 'Bank BCA' },
    { name: 'ShopeePay Saldo', account_type: 'ewallet', currency: 'IDR', initial_balance: '250000.25', institution: 'ShopeePay' },
    { name: 'SPayLater', account_type: 'credit_card', currency: 'IDR', initial_balance: '0.00', institution: 'Shopee' },
    { name: 'Reksa Dana Pasar Uang', account_type: 'investment', currency: 'IDR', initial_balance: '15000000.00' },
    { name: 'Cicilan KPR', account_type: 'loan', currency: 'IDR', initial_balance: '-50000000.00' },
  ];

  for (const spec of specs) {
    const res = await client.post('/api/accounts', spec);
    assert.equal(res.status, 201, `failed creating ${spec.account_type}: ${res.text}`);
    assertNoFloatDrift(res.text);
    assert.equal(res.json.account.account_type, spec.account_type);
    assertDecimalEq(res.json.account.balance, spec.initial_balance);
    assertDecimalEq(res.json.account.idr_balance, spec.initial_balance);
  }
});

test('T1-F3-02: GET /api/accounts supports account_type filter and returns zero float drift', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA Giro',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '3000000.00',
  });
  await createAccount(client, {
    name: 'ShopeePay',
    account_type: 'ewallet',
    currency: 'IDR',
    initial_balance: '150000.00',
  });

  const res = await client.get('/api/accounts?account_type=bank');
  assert.equal(res.status, 200);
  assertNoFloatDrift(res.text);
  const accounts = res.json?.accounts || [];
  assert.equal(accounts.length, 1);
  assert.equal(accounts[0].id, bca.id);
  assertDecimalEq(accounts[0].balance, '3000000.00');
});

test('T1-F3-03: PATCH /api/accounts/:id updates name, group_id, and institution without changing balance', async () => {
  const { client } = await registerUser();
  const group = await createGroup(client, 'Utama');
  const acc = await createAccount(client, {
    name: 'Rekening Lama',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '7500000.00',
  });

  const patchRes = await client.patch(`/api/accounts/${acc.id}`, {
    name: 'BCA Tahapan Xpresi',
    group_id: group.id,
    institution: 'Bank BCA',
  });
  assert.equal(patchRes.status, 200, `PATCH account failed: ${patchRes.text}`);
  assertNoFloatDrift(patchRes.text);
  assert.equal(patchRes.json.account.name, 'BCA Tahapan Xpresi');
  assert.equal(patchRes.json.account.group_id, group.id);
  assert.equal(patchRes.json.account.institution, 'Bank BCA');
  assertDecimalEq(patchRes.json.account.balance, '7500000.00');
});

test('T1-F3-04: DELETE /api/accounts/:id deletes an unused account with HTTP 204', async () => {
  const { client } = await registerUser();
  const acc = await createAccount(client, {
    name: 'Akun Sementara',
    account_type: 'cash',
    currency: 'IDR',
    initial_balance: '0.00',
  });

  const delRes = await client.delete(`/api/accounts/${acc.id}`);
  assert.equal(delRes.status, 204, `DELETE account failed: ${delRes.text}`);

  const listRes = await client.get('/api/accounts');
  assert.equal(listRes.status, 200);
  assert.equal((listRes.json?.accounts || []).some((a) => a.id === acc.id), false);
});

test('T1-F3-05: Signed liability convention: credit_card/SPayLater decreases to negative on expense and returns to 0.00 on repayment transfer', async () => {
  const { client } = await registerUser();
  const bca = await createAccount(client, {
    name: 'BCA Tahapan',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '1000000.00',
  });
  const spaylater = await createAccount(client, {
    name: 'SPayLater',
    account_type: 'credit_card',
    currency: 'IDR',
    initial_balance: '0.00',
  });

  const expRes = await client.post('/api/transactions', {
    account_id: spaylater.id,
    kind: 'expense',
    amount: '100000.00',
    occurred_at: '2026-12-10T10:00:00Z',
    merchant: 'Shopee Mall',
    memo: 'Belanja SPayLater',
  });
  assert.equal(expRes.status, 201, `expense failed: ${expRes.text}`);
  assertDecimalEq(await getAccountBalance(client, spaylater.id), '-100000.00');

  const repayRes = await client.post('/api/transactions', {
    account_id: bca.id,
    counterparty_account_id: spaylater.id,
    kind: 'transfer',
    amount: '100000.00',
    occurred_at: '2026-12-15T10:00:00Z',
    memo: 'Pelunasan SPayLater',
  });
  assert.equal(repayRes.status, 201, `repayment transfer failed: ${repayRes.text}`);
  assertDecimalEq(await getAccountBalance(client, bca.id), '900000.00');
  assertDecimalEq(await getAccountBalance(client, spaylater.id), '0.00');
});

test('T1-F3-06: POST /api/accounts defaults initial_balance to 0.00 when omitted', async () => {
  const { client } = await registerUser();
  const res = await client.post('/api/accounts', {
    name: 'Dompet Baru',
    account_type: 'cash',
    currency: 'IDR',
  });
  assert.equal(res.status, 201, `create account failed: ${res.text}`);
  assertNoFloatDrift(res.text);
  assertDecimalEq(res.json.account.balance, '0.00');
  assertDecimalEq(res.json.account.idr_balance, '0.00');
});

// ============================================================================
// F4: Multi-Currency FX Rates (5 tests)
// ============================================================================

test('T1-F4-01: GET /api/exchange-rates returns decimal-string FX rates with zero float drift', async () => {
  const { client } = await registerUser();
  const res = await client.get('/api/exchange-rates');
  assert.equal(res.status, 200, `GET /api/exchange-rates failed: ${res.text}`);
  assertNoFloatDrift(res.text);
  assert.ok(Array.isArray(res.json?.rates), 'response must contain rates array');
});

test('T1-F4-02: PUT /api/exchange-rates sets USD -> IDR 6-decimal rate and persists in GET', async () => {
  const { client } = await registerUser();
  const putRes = await client.put('/api/exchange-rates', {
    currency: 'USD',
    rate_to_idr: '16125.500000',
  });
  assert.equal(putRes.status, 200, `PUT /api/exchange-rates failed: ${putRes.text}`);
  assertNoFloatDrift(putRes.text);
  assert.equal(putRes.json?.rate?.currency, 'USD');
  assertDecimalEq(putRes.json?.rate?.rate_to_idr, '16125.500000', 'USD rate', 6);

  const getRes = await client.get('/api/exchange-rates');
  assert.equal(getRes.status, 200);
  const usd = (getRes.json?.rates || []).find((r) => r.currency === 'USD');
  assert.ok(usd, 'USD rate must be present in GET /api/exchange-rates');
  assertDecimalEq(usd.rate_to_idr, '16125.500000', 'persisted USD rate', 6);
});

test('T1-F4-03: USD Poket Valas account computes exact BigInt idr_balance from FX rate', async () => {
  const { client } = await registerUser();
  const putRes = await client.put('/api/exchange-rates', {
    currency: 'USD',
    rate_to_idr: '16000.123456',
  });
  assert.equal(putRes.status, 200);

  const usdAcc = await createAccount(client, {
    name: 'BCA Poket Valas USD',
    account_type: 'bank',
    currency: 'USD',
    initial_balance: '100.00',
    institution: 'Bank BCA',
  });

  const expectedIdr = mulRateToIdr('100.00', '16000.123456', 'HALF_EVEN');
  assertDecimalEq(usdAcc.balance, '100.00');
  assertDecimalEq(usdAcc.idr_balance, expectedIdr);
});

test('T1-F4-04: JPY and SGD accounts convert accurately to IDR using configured FX rates', async () => {
  const { client } = await registerUser();
  assert.equal(
    (await client.put('/api/exchange-rates', { currency: 'JPY', rate_to_idr: '108.500000' })).status,
    200,
  );
  assert.equal(
    (await client.put('/api/exchange-rates', { currency: 'SGD', rate_to_idr: '12000.250000' })).status,
    200,
  );

  const jpyAcc = await createAccount(client, {
    name: 'Poket JPY',
    account_type: 'bank',
    currency: 'JPY',
    initial_balance: '50000.00',
  });
  const sgdAcc = await createAccount(client, {
    name: 'Poket SGD',
    account_type: 'bank',
    currency: 'SGD',
    initial_balance: '250.00',
  });

  assertDecimalEq(jpyAcc.idr_balance, mulRateToIdr('50000.00', '108.500000'));
  assertDecimalEq(sgdAcc.idr_balance, mulRateToIdr('250.00', '12000.250000'));
});

test('T1-F4-05: Updating FX rate dynamically updates account idr_balance and dashboard net_worth_idr', async () => {
  const { client } = await registerUser();
  assert.equal(
    (await client.put('/api/exchange-rates', { currency: 'USD', rate_to_idr: '15000.000000' })).status,
    200,
  );
  await createAccount(client, {
    name: 'BCA IDR',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '1000000.00',
  });
  const usdAcc = await createAccount(client, {
    name: 'BCA USD',
    account_type: 'bank',
    currency: 'USD',
    initial_balance: '100.00',
  });
  assertDecimalEq(usdAcc.idr_balance, '1500000.00');

  // Update USD rate to 16500
  assert.equal(
    (await client.put('/api/exchange-rates', { currency: 'USD', rate_to_idr: '16500.000000' })).status,
    200,
  );

  const accRes = await client.get('/api/accounts');
  assert.equal(accRes.status, 200);
  const refreshedUsd = (accRes.json?.accounts || []).find((a) => a.id === usdAcc.id);
  assertDecimalEq(refreshedUsd.idr_balance, '1650000.00');

  const dashRes = await client.get('/api/dashboard/summary?month=2026-12');
  assert.equal(dashRes.status, 200);
  assertNoFloatDrift(dashRes.text);
  assertDecimalEq(dashRes.json.net_worth_idr, '2650000.00');
});
