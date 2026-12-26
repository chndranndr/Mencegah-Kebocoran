import { registerUser, createAccount, getAccountBalance } from '../e2e/lib/client.mjs';
import { buildSynthetic500RowBcaCsv } from '../e2e/lib/fixtures.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

const base = process.env.API_BASE_URL || 'http://127.0.0.1:8080';
async function call(path, status, token, body, method = body ? 'POST' : 'GET') {
  const res = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token && { Authorization: 'Bearer ' + token }) },
    body: JSON.stringify(body),
  });
  assert.equal(res.status, status, method + ' ' + path + ' returned ' + res.status);
  if (status !== 204) return res.json();
}
await call('/health', 200);
await call('/api/accounts', 401);
const register = () => call('/api/auth/register', 201, null, {
  email: randomUUID() + '@example.test', password: randomUUID(),
});
const { token } = await register();
const other = await register();
const { account } = await call('/api/accounts', 201, token, {
  name: 'Tunai', account_type: 'cash', currency: 'IDR', initial_balance: '100.00',
});
const entry = { account_id: account.id, kind: 'expense', amount: '12.34',
  occurred_at: new Date().toISOString(), memo: 'Synthetic' };
await call('/api/transactions', 400, token, { ...entry, amount: 12.34 });
const { transaction } = await call('/api/transactions', 201, token, entry);
const path = '/api/transactions/' + transaction.id;
await call(path, 404, other.token);
await call(path, 404, other.token, undefined, 'DELETE');
const balance = async () => (await call('/api/accounts', 200, token)).accounts[0].balance;
assert.equal(await balance(), '87.66');
await call(path, 204, token, undefined, 'DELETE');
assert.equal(await balance(), '100.00');

const cats = (await call('/api/categories?direction=expense', 200, token)).categories;
await call('/api/transactions', 400, token, {
  ...entry, splits: [{ category_id: cats[0].id, amount: '12.33' }],
});
assert.equal(await balance(), '100.00');
assert.equal((await call('/api/transactions', 200, token)).total, 0);

const { client } = await registerUser();
const fixture = buildSynthetic500RowBcaCsv();
const bank = await createAccount(client, {
  name: 'BCA', institution: 'Bank BCA', account_type: 'bank',
  initial_balance: fixture.openingBalance, currency: 'IDR',
});
const upload = () => client.uploadStatement({
  fileBytes: Buffer.from(fixture.csv), accountId: bank.id, commit: true,
});
const start = performance.now();
const imported = await upload();
const elapsed = performance.now() - start;
assert.equal(imported.status, 201);
assert.equal(imported.json.summary.baru, 500);
console.log('500-row commit took', Math.round(elapsed), 'ms');
assert.ok(elapsed < 3000);
assert.equal(await getAccountBalance(client, bank.id), fixture.expectedFinalBalance);
const repeated = await upload();
assert.equal(repeated.status, 201);
assert.equal(repeated.json.summary.duplikat, 500);
assert.equal(await getAccountBalance(client, bank.id), fixture.expectedFinalBalance);

for (const [debit, fee] of [['100000.00', '0.00'], ['101000.00', '1000.00']]) {
  const { client: c } = await registerUser();
  const src = await createAccount(c, { name: 'Bank BCA', account_type: 'bank', currency: 'IDR' });
  const dst = await createAccount(c, { name: 'ShopeePay', account_type: 'ewallet', currency: 'IDR' });
  const credit = await c.post('/api/transactions', {
    account_id: dst.id, kind: 'income', amount: '100000.00',
    occurred_at: '2026-12-10T09:00:00Z', memo: 'Isi Saldo dari Bank BCA',
  });
  assert.equal(credit.status, 201);
  const out = await c.post('/api/transactions', {
    account_id: src.id, kind: 'expense', amount: debit,
    occurred_at: '2026-12-10T09:20:00Z', memo: 'TRSF E-BANKING DB SHOPEEPAY VA 122081200000000',
  });
  assert.equal(out.status, 201);
  assert.equal(out.json.transaction.kind, 'transfer');
  assert.equal(await getAccountBalance(c, src.id), '-' + debit);
  assert.equal(await getAccountBalance(c, dst.id), '100000.00');
  assert.equal((await c.get('/api/dashboard/summary?month=2026-12')).json.total_expense, fee);
}

// Neither a forged owner nor a subsequent write can change another user's valuations.
const fxPath = '/api/exchange-rates';
const usd = async t => (await call(fxPath, 200, t)).rates.find(r => r.currency === 'USD').rate_to_idr;
const alice = await register();
const bob = await register();
const original = await usd(bob.token);
await call(fxPath, 200, alice.token, {
  currency: 'USD', rate_to_idr: '17001.000000', user_id: bob.user.id,
}, 'PUT');
assert.equal(await usd(bob.token), original);
await call(fxPath, 200, bob.token, { currency: 'USD', rate_to_idr: '18002.000000' }, 'PUT');
for (const [owner, expected] of [[alice, '17001'], [bob, '18002']]) {
  assert.equal(await usd(owner.token), expected + '.000000');
  const { account: wallet } = await call('/api/accounts', 201, owner.token, {
    name: 'USD', account_type: 'bank', currency: 'USD', initial_balance: '2.00',
  });
  assert.equal(wallet.idr_balance, String(2n * BigInt(expected)) + '.00');
  const { transaction: debit } = await call('/api/transactions', 201, owner.token, {
    ...entry, account_id: wallet.id, amount: '1.00',
  });
  assert.equal(debit.idr_amount, expected + '.00');
  const snapshot = await call('/api/snapshots/trigger', 201, owner.token, {});
  assert.equal(snapshot.net_worth_idr, expected + '.00');
}
console.log('Per-user FX isolation passed');
