import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { test } from 'node:test';
import {
  apiRequest,
  assertErrorEnvelope,
  assertSecretAbsent,
  createAccount,
  createGroup,
  registerUser,
  uniqueEmail,
} from '../lib/client.mjs';
import { assertDecimalEq, assertNoFloatDrift, mulRateToIdr } from '../lib/decimal.mjs';

// ============================================================================
// F1: Health & Auth Boundaries (6 tests)
// ============================================================================

test('T2-F1-01: Duplicate email registration is rejected (400/409) without leaking password', async () => {
  const { email, password } = await registerUser();
  const secretPwd = 'DupSecretPwd!9981';
  const res = await apiRequest('POST', '/api/auth/register', {
    body: { email, password: secretPwd },
  });
  assertErrorEnvelope(res, [400, 409], [password, secretPwd]);
});

test('T2-F1-02: Login with wrong password returns exact 401 without echoing credentials', async () => {
  const { email, password } = await registerUser();
  const wrongPwd = 'WrongPass!7766';
  const res = await apiRequest('POST', '/api/auth/login', {
    body: { email, password: wrongPwd },
  });
  assertErrorEnvelope(res, 401, [password, wrongPwd]);
});

test('T2-F1-03: Protected API endpoints reject missing, malformed, and forged Bearer tokens with exact 401', async () => {
  const forgedJwt =
    'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIwMDAwMDAwMC0wMDAwLTAwMDAtMDAwMC0wMDAwMDAwMDAwMDAiLCJleHAiOjk5OTk5OTk5OTl9.invalidSignature';

  for (const path of ['/api/me', '/api/accounts', '/api/transactions']) {
    const noAuth = await apiRequest('GET', path);
    assertErrorEnvelope(noAuth, 401);

    const malformed = await apiRequest('GET', path, {
      headers: { Authorization: 'Bearer not-a-jwt' },
    });
    assertErrorEnvelope(malformed, 401);

    const forged = await apiRequest('GET', path, { token: forgedJwt });
    assertErrorEnvelope(forged, 401);
  }
});

test('T2-F1-04: PATCH /api/me rejects out-of-range closing_day (0, 32, -5) with 400/422', async () => {
  const { client } = await registerUser();
  for (const badDay of [0, 32, -5]) {
    const res = await client.patch('/api/me', { closing_day: badDay });
    assertErrorEnvelope(res, [400, 422]);
  }
});

test('T2-F1-05: POST /api/auth/register rejects invalid email or empty password and never echoes password', async () => {
  const secretPwd = 'BadEmailPwd!4433';
  const badEmail = await apiRequest('POST', '/api/auth/register', {
    body: { email: 'not-an-email', password: secretPwd },
  });
  assertErrorEnvelope(badEmail, [400, 422], [secretPwd]);

  const emptyPwd = await apiRequest('POST', '/api/auth/register', {
    body: { email: uniqueEmail('empty_pwd'), password: '' },
  });
  assertErrorEnvelope(emptyPwd, [400, 422]);
});

test('T2-F1-06: PATCH /api/me accepts boundary closing_day=1 and closing_day=31', async () => {
  const { client } = await registerUser();
  const r31 = await client.patch('/api/me', { closing_day: 31 });
  assert.equal(r31.status, 200);
  assert.equal(r31.json.user.closing_day, 31);

  const r1 = await client.patch('/api/me', { closing_day: 1 });
  assert.equal(r1.status, 200);
  assert.equal(r1.json.user.closing_day, 1);
});

// ============================================================================
// F2: Account Groups Boundaries (6 tests)
// ============================================================================

test('T2-F2-01: POST /api/account-groups rejects empty and whitespace-only names with 400/422', async () => {
  const { client } = await registerUser();
  assertErrorEnvelope(await client.post('/api/account-groups', { name: '' }), [400, 422]);
  assertErrorEnvelope(await client.post('/api/account-groups', { name: '   ' }), [400, 422]);
});

test('T2-F2-02: Duplicate group name for same user is rejected (400/409) while separate users can reuse same name', async () => {
  const u1 = await registerUser();
  const u2 = await registerUser();

  await createGroup(u1.client, 'Dana Darurat');
  const dupRes = await u1.client.post('/api/account-groups', { name: 'Dana Darurat' });
  assertErrorEnvelope(dupRes, [400, 409]);

  // Distinct tenant must still succeed with identical group name
  const u2Group = await createGroup(u2.client, 'Dana Darurat');
  assert.equal(u2Group.name, 'Dana Darurat');
});

test('T2-F2-03: Cross-tenant isolation: User B cannot PATCH or DELETE User A account group (403/404)', async () => {
  const userA = await registerUser();
  const userB = await registerUser();
  const groupA = await createGroup(userA.client, 'Privat A');

  const patchRes = await userB.client.patch(`/api/account-groups/${groupA.id}`, { name: 'Hijacked' });
  assertErrorEnvelope(patchRes, [403, 404]);

  const delRes = await userB.client.delete(`/api/account-groups/${groupA.id}`);
  assertErrorEnvelope(delRes, [403, 404]);

  // Confirm User A's group is intact
  const listA = await userA.client.get('/api/account-groups');
  assert.equal(listA.json.groups.find((g) => g.id === groupA.id)?.name, 'Privat A');
});

test('T2-F2-04: Deleting a non-existent account group UUID returns 404 error envelope', async () => {
  const { client } = await registerUser();
  const missingId = crypto.randomUUID();
  const res = await client.delete(`/api/account-groups/${missingId}`);
  assertErrorEnvelope(res, 404);
});

test('T2-F2-05: Deleting an account group that has linked accounts returns 204 or 409 (never 500)', async () => {
  const { client } = await registerUser();
  const group = await createGroup(client, 'Grup Terpakai');
  await createAccount(client, {
    name: 'BCA Terkait',
    account_type: 'bank',
    currency: 'IDR',
    group_id: group.id,
  });

  const delRes = await client.delete(`/api/account-groups/${group.id}`);
  assert.ok(
    [204, 409].includes(delRes.status),
    `expected 204 or 409 when deleting group in use, got ${delRes.status} (${delRes.text})`,
  );
  if (delRes.status === 409) {
    assertErrorEnvelope(delRes, 409);
  }
});

test('T2-F2-06: Unicode Indonesian & symbol group name round-trips safely without 500', async () => {
  const { client } = await registerUser();
  const name = 'Tabungan Liburan & Pendidikan — 2026/2027 (¥/$)';
  const created = await createGroup(client, name);
  assert.equal(created.name, name);

  const list = await client.get('/api/account-groups');
  assert.equal(list.status, 200);
  assert.ok(list.json.groups.some((g) => g.id === created.id && g.name === name));
});

// ============================================================================
// F3: Accounts Boundaries (6 tests)
// ============================================================================

test('T2-F3-01: POST /api/accounts rejects invalid account_type and unsupported currency with 400/422', async () => {
  const { client } = await registerUser();

  const badType = await client.post('/api/accounts', {
    name: 'Crypto Wallet',
    account_type: 'crypto',
    currency: 'IDR',
  });
  assertErrorEnvelope(badType, [400, 422]);

  const badCur = await client.post('/api/accounts', {
    name: 'Euro Bank',
    account_type: 'bank',
    currency: 'EUR',
  });
  assertErrorEnvelope(badCur, [400, 422]);
});

test('T2-F3-02: POST /api/accounts rejects malformed or over-scale initial_balance with 400/422', async () => {
  const { client } = await registerUser();

  for (const badBal of ['not_a_number', '100.123', '1e5', '']) {
    const res = await client.post('/api/accounts', {
      name: 'Bad Balance Account',
      account_type: 'bank',
      currency: 'IDR',
      initial_balance: badBal,
    });
    assertErrorEnvelope(res, [400, 422]);
  }
});

test('T2-F3-03: Large NUMERIC(18,2) boundary (999999999999.99) preserves exact precision without float drift', async () => {
  const { client } = await registerUser();
  const largeBal = '999999999999.99';
  const res = await client.post('/api/accounts', {
    name: 'Rekening Triliun',
    account_type: 'investment',
    currency: 'IDR',
    initial_balance: largeBal,
  });
  assert.equal(res.status, 201, `large balance create failed: ${res.text}`);
  assertNoFloatDrift(res.text);
  assertDecimalEq(res.json.account.balance, largeBal);

  const list = await client.get('/api/accounts');
  assert.equal(list.status, 200);
  assertNoFloatDrift(list.text);
  const acc = list.json.accounts.find((a) => a.id === res.json.account.id);
  assertDecimalEq(acc.balance, largeBal);
});

test('T2-F3-04: Cross-tenant isolation: User B cannot PATCH, DELETE, or post transactions to User A account', async () => {
  const userA = await registerUser();
  const userB = await registerUser();
  const accA = await createAccount(userA.client, {
    name: 'BCA User A',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '1000000.00',
  });

  assertErrorEnvelope(
    await userB.client.patch(`/api/accounts/${accA.id}`, { name: 'Stolen' }),
    [403, 404],
  );
  assertErrorEnvelope(await userB.client.delete(`/api/accounts/${accA.id}`), [403, 404]);
  assertErrorEnvelope(
    await userB.client.post('/api/transactions', {
      account_id: accA.id,
      kind: 'expense',
      amount: '50000.00',
      occurred_at: '2026-12-10T10:00:00Z',
    }),
    [403, 404],
  );
});

test('T2-F3-05: Deleting an account with existing transactions returns 204 or 409 (never 500)', async () => {
  const { client } = await registerUser();
  const acc = await createAccount(client, {
    name: 'BCA Active',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '500000.00',
  });
  const tx = await client.post('/api/transactions', {
    account_id: acc.id,
    kind: 'expense',
    amount: '25000.00',
    occurred_at: '2026-12-05T10:00:00Z',
  });
  assert.equal(tx.status, 201);

  const delRes = await client.delete(`/api/accounts/${acc.id}`);
  assert.ok(
    [204, 409].includes(delRes.status),
    `expected 204 or 409 deleting account with transactions, got ${delRes.status} (${delRes.text})`,
  );
  if (delRes.status === 409) {
    assertErrorEnvelope(delRes, 409);
  }
});

test('T2-F3-06: Creating an account linked to another user group_id is rejected (400/403/404)', async () => {
  const userA = await registerUser();
  const userB = await registerUser();
  const groupA = await createGroup(userA.client, 'User A Private Group');

  const res = await userB.client.post('/api/accounts', {
    name: 'Cross-Tenant Group Link',
    account_type: 'bank',
    currency: 'IDR',
    group_id: groupA.id,
  });
  assertErrorEnvelope(res, [400, 403, 404]);
});

// ============================================================================
// F4: Multi-Currency FX Rates Boundaries (5 tests)
// ============================================================================

test('T2-F4-01: PUT /api/exchange-rates rejects zero and negative rates with 400/422', async () => {
  const { client } = await registerUser();
  assertErrorEnvelope(
    await client.put('/api/exchange-rates', { currency: 'USD', rate_to_idr: '0.000000' }),
    [400, 422],
  );
  assertErrorEnvelope(
    await client.put('/api/exchange-rates', { currency: 'USD', rate_to_idr: '-16000.000000' }),
    [400, 422],
  );
});

test('T2-F4-02: PUT /api/exchange-rates rejects unsupported currencies (EUR, BTC) with 400/422', async () => {
  const { client } = await registerUser();
  assertErrorEnvelope(
    await client.put('/api/exchange-rates', { currency: 'EUR', rate_to_idr: '17500.000000' }),
    [400, 422],
  );
  assertErrorEnvelope(
    await client.put('/api/exchange-rates', { currency: 'BTC', rate_to_idr: '1500000000.000000' }),
    [400, 422],
  );
});

test('T2-F4-03: PUT /api/exchange-rates rejects malformed rate string with 400/422', async () => {
  const { client } = await registerUser();
  const res = await client.put('/api/exchange-rates', {
    currency: 'SGD',
    rate_to_idr: 'invalid-rate',
  });
  assertErrorEnvelope(res, [400, 422]);
  assertSecretAbsent(res.text, ['SQLSTATE']);
});

test('T2-F4-04: High-precision 6-decimal FX rate rounds cleanly to 2-decimal IDR without float drift', async () => {
  const { client } = await registerUser();
  const rate = '16123.456789';
  const putRes = await client.put('/api/exchange-rates', { currency: 'USD', rate_to_idr: rate });
  assert.equal(putRes.status, 200);
  assertNoFloatDrift(putRes.text);

  const acc = await createAccount(client, {
    name: 'Poket Valas Precision',
    account_type: 'bank',
    currency: 'USD',
    initial_balance: '123.45',
  });
  const expectedEven = mulRateToIdr('123.45', rate, 'HALF_EVEN');
  const expectedUp = mulRateToIdr('123.45', rate, 'HALF_UP');
  assert.ok(
    acc.idr_balance === expectedEven || acc.idr_balance === expectedUp,
    `expected ${expectedEven} (or ${expectedUp}), got ${acc.idr_balance}`,
  );
});

test('T2-F4-05: Negative foreign-currency credit_card liability converts to exact negative idr_balance', async () => {
  const { client } = await registerUser();
  assert.equal(
    (await client.put('/api/exchange-rates', { currency: 'USD', rate_to_idr: '16000.000000' })).status,
    200,
  );
  const ccUsd = await createAccount(client, {
    name: 'USD Card',
    account_type: 'credit_card',
    currency: 'USD',
    initial_balance: '0.00',
  });
  assert.equal(
    (
      await client.post('/api/transactions', {
        account_id: ccUsd.id,
        kind: 'expense',
        amount: '200.00',
        currency: 'USD',
        occurred_at: '2026-12-10T10:00:00Z',
      })
    ).status,
    201,
  );

  const list = await client.get('/api/accounts');
  assertNoFloatDrift(list.text);
  const refreshed = list.json.accounts.find((a) => a.id === ccUsd.id);
  assertDecimalEq(refreshed.balance, '-200.00');
  assertDecimalEq(refreshed.idr_balance, '-3200000.00');
});
