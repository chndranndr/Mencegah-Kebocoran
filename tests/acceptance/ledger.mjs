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
