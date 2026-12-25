import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  apiRequest,
  createAccount,
  createCategory,
  extractExportTransactions,
  getWebBaseUrl,
  parseRfc4180Csv,
  registerUser,
} from '../lib/client.mjs';
import { assertDecimalEq, assertNoFloatDrift } from '../lib/decimal.mjs';

const MVP_WEB_ROUTES = [
  '/',
  '/login',
  '/register',
  '/accounts',
  '/transactions',
  '/import',
  '/rules',
  '/budgets',
  '/settings',
];

// ============================================================================
// Tier 4 — S08: Full Web MVP + Backend REST API Live User-Journey Smoke
// ============================================================================

test('S08: Full Web + API live user journey (/health, auth register/login, accounts & tx, all 9 Next.js MVP routes + 404, CSV/JSON portability)', async () => {
  // 1. Verify /health returns 200 { status: "ok", db: "ok" }
  const health = await apiRequest('GET', '/health');
  assert.equal(health.status, 200, `/health failed: ${health.text}`);
  assert.equal(health.json?.status, 'ok');
  assert.equal(health.json?.db, 'ok');

  // 2. Register user and verify explicit login flow works cleanly
  const reg = await registerUser({ default_currency: 'IDR', closing_day: 1 });
  const loginRes = await apiRequest('POST', '/api/auth/login', {
    body: { email: reg.email, password: reg.password },
  });
  assert.equal(loginRes.status, 200, `login failed: ${loginRes.text}`);
  assert.ok(loginRes.json?.token);
  assert.equal(loginRes.json?.user?.email, reg.email);

  // 3. Create accounts, category & transactions via API
  const bca = await createAccount(reg.client, {
    name: 'BCA Live Journey',
    account_type: 'bank',
    currency: 'IDR',
    initial_balance: '3500000.00',
    institution: 'Bank BCA',
  });
  const catMakan = await createCategory(reg.client, { name: 'Kuliner Jakarta', direction: 'expense' });

  assert.equal(
    (await reg.client.post('/api/transactions', {
      account_id: bca.id,
      category_id: catMakan.id,
      kind: 'expense',
      amount: '125750.25',
      occurred_at: '2026-12-10T12:30:00Z',
      merchant: 'Sate Khas Senayan, "Menteng"',
      memo: 'Makan siang tim',
    })).status,
    201,
  );
  assert.equal(
    (await reg.client.post('/api/transactions', {
      account_id: bca.id,
      kind: 'income',
      amount: '500000.00',
      occurred_at: '2026-12-11T09:00:00Z',
      merchant: 'Reimburse Kantor',
      memo: 'Klaim transportasi',
    })).status,
    201,
  );

  const dash = await reg.client.get('/api/dashboard/summary?month=2026-12');
  assert.equal(dash.status, 200);
  assertNoFloatDrift(dash.text);
  // 3,500,000 - 125,750.25 + 500,000 = 3,874,249.75
  assertDecimalEq(dash.json.net_worth_idr, '3874249.75');

  // 4. Verify all 9 frozen Next.js Web MVP routes respond cleanly (200 HTML or 302/307 redirect, NEVER 500)
  const webBase = getWebBaseUrl();
  for (const route of MVP_WEB_ROUTES) {
    const res = await fetch(`${webBase}${route}`, { redirect: 'manual' });
    assert.ok(
      [200, 302, 307].includes(res.status),
      `Web MVP route ${route} returned unexpected HTTP ${res.status}`,
    );
    const body = await res.text();
    if (res.status === 200) {
      assert.ok(body.length > 0, `Web MVP route ${route} returned empty 200 body`);
      const contentType = res.headers.get('content-type') || '';
      assert.ok(
        contentType.includes('text/html') || body.includes('<html') || body.includes('<!DOCTYPE'),
        `Web MVP route ${route} did not serve HTML (content-type=${contentType})`,
      );
    }
  }

  // 5. Verify unknown Web MVP route returns 404 (not 500)
  const notFoundRes = await fetch(`${webBase}/nonexistent-route-kakeibo-e2e-404`, {
    redirect: 'manual',
  });
  assert.equal(
    notFoundRes.status,
    404,
    `Expected 404 for unknown web route, got ${notFoundRes.status}`,
  );

  // 6. Verify full API-to-Export CSV & JSON data portability
  const jsonExp = await reg.client.get('/api/export?format=json');
  assertNoFloatDrift(jsonExp.text);
  const expTxs = extractExportTransactions(jsonExp);
  assert.equal(expTxs.length, 2);

  const csvExp = await reg.client.get('/api/export?format=csv');
  assert.equal(csvExp.status, 200);
  assert.ok((csvExp.headers.get('content-type') || '').includes('text/csv'));
  const csvRows = parseRfc4180Csv(csvExp.text);
  assert.equal(csvRows.length, 3); // header + 2 rows
  const flat = csvRows.slice(1).flat().join(' ');
  assert.ok(flat.includes('125750.25'), 'CSV export must preserve exact cent precision');
  assert.ok(flat.includes('Sate Khas Senayan, "Menteng"'), 'RFC-4180 CSV must preserve embedded quotes & commas');
});
