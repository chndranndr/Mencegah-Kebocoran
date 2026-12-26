// Run against a disposable local API only. Never print bank rows or server responses.
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { registerUser, createAccount, getAccountBalance } from '../e2e/lib/client.mjs';

try {
  const url = new URL(process.env.API_BASE_URL || 'http://127.0.0.1:8080');
  if (!['127.0.0.1', 'localhost'].includes(url.hostname) || !['http:', 'https:'].includes(url.protocol)) {
    throw new Error();
  }
  const fileBytes = readFileSync(0);
  const expected = Number(process.argv[2]);
  if (!Number.isSafeInteger(expected) || expected < 1 || !fileBytes.length) throw new Error();
  const { client } = await registerUser({ password: randomUUID() }, url.origin);
  const bank = await createAccount(client, {
    name: 'BCA Preview', account_type: 'bank', currency: 'IDR', initial_balance: '0.00',
  });
  const res = await client.uploadStatement({ accountId: bank.id, fileBytes, commit: false });
  if (res.status !== 200 || res.json.committed !== false) throw new Error();
  const { total, perlu_review: review } = res.json.summary;
  console.log('Preview rows=%d review=%d', total, review);
  if (total !== expected || review !== 0 || await getAccountBalance(client, bank.id) !== '0.00') {
    throw new Error();
  }
} catch {
  console.error('BCA preview failed. Check local API, expected row count and masked CSV format.');
  process.exitCode = 1;
}
