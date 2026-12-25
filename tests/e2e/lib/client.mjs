import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';

const SQL_OR_STACK_LEAK_TOKENS = [
  'SQLSTATE',
  'pq:',
  'sqlx::',
  'panicked at',
  'stack backtrace',
  'relation "',
  'syntax error at or near',
];

export function getApiBaseUrl() {
  const raw = process.env.API_BASE_URL || process.env.E2E_BASE_URL || 'http://127.0.0.1:8080';
  return raw.replace(/\/+$/, '');
}

export function getWebBaseUrl() {
  const raw = process.env.WEB_BASE_URL || 'http://127.0.0.1:3000';
  return raw.replace(/\/+$/, '');
}

export function uniqueEmail(prefix = 'e2e') {
  const safePrefix = String(prefix).replace(/[^a-zA-Z0-9._-]/g, '_');
  const suffix = crypto.randomUUID().slice(0, 8);
  return `${safePrefix}_${Date.now()}_${suffix}@example.test`;
}

/**
 * Performs an HTTP request against the API without throwing on 4xx/5xx.
 * Returns { status, headers, text, json, durationMs }.
 */
export async function apiRequest(
  method,
  path,
  { token, body, formData, headers = {}, baseUrl = getApiBaseUrl(), timeoutMs = 15000 } = {},
) {
  const url = path.startsWith('http://') || path.startsWith('https://')
    ? path
    : `${baseUrl.replace(/\/+$/, '')}${path.startsWith('/') ? '' : '/'}${path}`;

  const reqHeaders = new Headers(headers);
  if (token) {
    reqHeaders.set('Authorization', `Bearer ${token}`);
  }

  let fetchBody;
  if (formData !== undefined) {
    fetchBody = formData;
  } else if (body !== undefined) {
    if (!reqHeaders.has('Content-Type')) {
      reqHeaders.set('Content-Type', 'application/json');
    }
    fetchBody = typeof body === 'string' ? body : JSON.stringify(body);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const start = performance.now();

  try {
    const res = await fetch(url, {
      method,
      headers: reqHeaders,
      body: fetchBody,
      signal: controller.signal,
    });
    const text = await res.text();
    const durationMs = performance.now() - start;

    let json = null;
    const contentType = res.headers.get('content-type') || '';
    const trimmed = text.trim();
    if (
      trimmed.length > 0 &&
      (contentType.includes('application/json') ||
        contentType.includes('+json') ||
        trimmed.startsWith('{') ||
        trimmed.startsWith('['))
    ) {
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    }

    return {
      status: res.status,
      headers: res.headers,
      text,
      json,
      durationMs,
    };
  } finally {
    clearTimeout(timer);
  }
}

export function authedClient(token, baseUrl = getApiBaseUrl()) {
  const req = (method, path, opts = {}) =>
    apiRequest(method, path, { ...opts, token, baseUrl });

  return {
    token,
    baseUrl,
    request: req,
    get: (path, opts = {}) => req('GET', path, opts),
    post: (path, body, opts = {}) => req('POST', path, { ...opts, body }),
    patch: (path, body, opts = {}) => req('PATCH', path, { ...opts, body }),
    put: (path, body, opts = {}) => req('PUT', path, { ...opts, body }),
    delete: (path, opts = {}) => req('DELETE', path, opts),
    uploadStatement: async ({
      fileBytes,
      filename,
      mimeType = 'text/csv',
      accountId,
      password,
      commit,
      timeoutMs = 30000,
    }) => {
      const form = new FormData();
      if (fileBytes !== undefined && fileBytes !== null) {
        const blob = new Blob([fileBytes], { type: mimeType });
        form.append('file', blob, filename || 'statement.csv');
      }
      if (accountId !== undefined && accountId !== null) {
        form.append('account_id', String(accountId));
      }
      if (password !== undefined && password !== null) {
        form.append('password', String(password));
      }
      if (commit !== undefined && commit !== null) {
        form.append('commit', String(commit));
      }
      return req('POST', '/api/ingest/statement', { formData: form, timeoutMs });
    },
  };
}

/**
 * Registers a brand-new isolated user and returns { token, user, email, password, client }.
 */
export async function registerUser(overrides = {}, baseUrl = getApiBaseUrl()) {
  const email = overrides.email ?? uniqueEmail('mk_user');
  const password = overrides.password ?? 'Str0ng!Kakeibo2026';
  const payload = {
    email,
    password,
    ...overrides,
  };
  const res = await apiRequest('POST', '/api/auth/register', { body: payload, baseUrl });
  assert.equal(
    res.status,
    201,
    `registerUser failed: expected 201, got ${res.status} (${res.text})`,
  );
  assert.ok(res.json?.token, `registerUser response missing token: ${res.text}`);
  assert.ok(res.json?.user?.id, `registerUser response missing user.id: ${res.text}`);

  const client = authedClient(res.json.token, baseUrl);
  return {
    token: res.json.token,
    user: res.json.user,
    email,
    password,
    client,
  };
}

export async function createGroup(client, name) {
  const res = await client.post('/api/account-groups', { name });
  assert.equal(
    res.status,
    201,
    `createGroup(${name}) failed: expected 201, got ${res.status} (${res.text})`,
  );
  assert.ok(res.json?.group?.id, `createGroup response missing group.id: ${res.text}`);
  return res.json.group;
}

export async function createAccount(client, payload) {
  const res = await client.post('/api/accounts', payload);
  assert.equal(
    res.status,
    201,
    `createAccount(${payload?.name}) failed: expected 201, got ${res.status} (${res.text})`,
  );
  assert.ok(res.json?.account?.id, `createAccount response missing account.id: ${res.text}`);
  return res.json.account;
}

export async function findCategoryByName(client, name, direction = undefined) {
  const qs = direction ? `?direction=${encodeURIComponent(direction)}` : '';
  const res = await client.get(`/api/categories${qs}`);
  assert.equal(
    res.status,
    200,
    `GET /api/categories failed: expected 200, got ${res.status} (${res.text})`,
  );
  const categories = res.json?.categories || [];
  const lower = name.toLowerCase();
  return categories.find((c) => typeof c.name === 'string' && c.name.toLowerCase() === lower) || null;
}

export async function createCategory(client, payload) {
  const res = await client.post('/api/categories', payload);
  assert.equal(
    res.status,
    201,
    `createCategory(${payload?.name}) failed: expected 201, got ${res.status} (${res.text})`,
  );
  assert.ok(res.json?.category?.id, `createCategory response missing category.id: ${res.text}`);
  return res.json.category;
}

export async function getAccountBalance(client, accountId) {
  const res = await client.get('/api/accounts');
  assert.equal(
    res.status,
    200,
    `GET /api/accounts failed: expected 200, got ${res.status} (${res.text})`,
  );
  const accounts = res.json?.accounts || [];
  const acc = accounts.find((a) => a.id === accountId);
  assert.ok(acc, `Account ${accountId} not found in GET /api/accounts`);
  return acc.balance;
}

/**
 * Normalizes JSON export response whether top-level array `[...]` or `{ transactions: [...] }`.
 */
export function extractExportTransactions(res) {
  assert.equal(
    res.status,
    200,
    `GET /api/export?format=json failed: expected 200, got ${res.status} (${res.text})`,
  );
  if (Array.isArray(res.json)) {
    return res.json;
  }
  if (res.json && Array.isArray(res.json.transactions)) {
    return res.json.transactions;
  }
  assert.fail(`Unexpected JSON export shape: ${res.text.slice(0, 300)}`);
}

/**
 * Validates canonical API error envelope and verifies no secrets or SQL internals leak.
 */
export function assertErrorEnvelope(res, allowedStatuses, forbiddenSubstrings = []) {
  const allowed = Array.isArray(allowedStatuses) ? allowedStatuses : [allowedStatuses];
  assert.ok(
    allowed.includes(res.status),
    `Expected HTTP status in [${allowed.join(', ')}], got ${res.status} (${res.text})`,
  );
  assert.ok(
    res.json && typeof res.json === 'object' && res.json.error && typeof res.json.error === 'object',
    `Expected error envelope { error: { code, message } }, got: ${res.text}`,
  );
  assert.equal(
    typeof res.json.error.code,
    'string',
    `error.code must be a string: ${res.text}`,
  );
  assert.match(
    res.json.error.code,
    /^[A-Za-z0-9_]+$/,
    `error.code must match /^[A-Za-z0-9_]+$/, got ${JSON.stringify(res.json.error.code)}`,
  );
  assert.equal(
    typeof res.json.error.message,
    'string',
    `error.message must be a string: ${res.text}`,
  );
  assert.ok(
    res.json.error.message.trim().length > 0,
    `error.message must be non-empty: ${res.text}`,
  );

  assertSecretAbsent(res.text, [...SQL_OR_STACK_LEAK_TOKENS, ...forbiddenSubstrings]);
}

/**
 * Asserts none of the provided sensitive substrings appear in `rawText`.
 */
export function assertSecretAbsent(rawText, secrets) {
  const haystack = String(rawText ?? '');
  for (const secret of secrets) {
    if (!secret) continue;
    assert.ok(
      !haystack.includes(secret),
      `Sensitive value leaked in output (forbidden substring matched: ${JSON.stringify(secret)})`,
    );
  }
}

/**
 * Genuine RFC-4180 CSV parser supporting quoted fields, escaped quotes (""),
 * embedded commas, and embedded newlines inside quoted fields.
 */
export function parseRfc4180Csv(csvText) {
  const text = String(csvText ?? '').replace(/^\uFEFF/, '');
  if (text.length === 0) return [];

  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  let i = 0;

  while (i < text.length) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
        } else {
          inQuotes = false;
          i += 1;
        }
      } else {
        field += ch;
        i += 1;
      }
    } else if (ch === '"' && field.length === 0) {
      inQuotes = true;
      i += 1;
    } else if (ch === ',') {
      row.push(field);
      field = '';
      i += 1;
    } else if (ch === '\r' && text[i + 1] === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      i += 2;
    } else if (ch === '\n' || ch === '\r') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      i += 1;
    } else {
      field += ch;
      i += 1;
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  return rows;
}
