import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  addDec,
  assertDecimalEq,
  assertDecimalLeZero,
  assertNoFloatDrift,
  cmpDec,
  formatMinor,
  isDecimalString,
  mulRateToIdr,
  negDec,
  parseDecimalToMinor,
  subDec,
  sumDec,
} from './decimal.mjs';
import {
  apiRequest,
  assertErrorEnvelope,
  assertSecretAbsent,
  authedClient,
  extractExportTransactions,
  parseRfc4180Csv,
  registerUser,
  uniqueEmail,
} from './client.mjs';
import {
  DEFAULT_BCA_PDF_LINES,
  decryptGeneratedBcaPdf,
  generateBcaPdf,
  rc4,
} from './pdf.mjs';
import {
  ANDROID_ALLOWLIST,
  SAMPLE_BCA_CSV,
  buildFiveColBcaCsv,
  buildIndonesianBcaCsv,
  buildInternationalBcaCsv,
  buildMalformedBcaCsv,
  buildMultiLineAndPendBcaCsv,
  buildSynthetic500RowBcaCsv,
} from './fixtures.mjs';
import { discoverTierFiles, parseCliArgs } from '../run.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RUNNER_PATH = path.resolve(__dirname, '../run.mjs');

test('decimal.mjs: BigInt arithmetic, NUMERIC(18,2) overflow safety, and JS number rejection', () => {
  assert.throws(() => parseDecimalToMinor(100.5), TypeError);
  assert.throws(() => parseDecimalToMinor(0), TypeError);
  assert.throws(() => parseDecimalToMinor('12.345', 2), RangeError);
  assert.throws(() => parseDecimalToMinor('1e5', 2), TypeError);

  assert.equal(parseDecimalToMinor('0.00'), 0n);
  assert.equal(parseDecimalToMinor('-0.00'), 0n);
  assert.equal(formatMinor(-0n, 2), '0.00');
  assert.equal(parseDecimalToMinor('1250000.5', 2), 125000050n);
  assert.equal(parseDecimalToMinor('-100000.00', 2), -10000000n);

  // Exceeds Number.MAX_SAFE_INTEGER (9_007_199_254_740_991) without any precision loss
  const maxNumeric18_2 = '9999999999999999.99';
  assert.equal(parseDecimalToMinor(maxNumeric18_2, 2), 999999999999999999n);
  assert.equal(formatMinor(999999999999999999n, 2), maxNumeric18_2);
  assert.equal(subDec(maxNumeric18_2, '0.01'), '9999999999999999.98');

  assert.equal(addDec('0.10', '0.20'), '0.30');
  assert.equal(sumDec(['35000.00', '101000.00', '15000.00']), '151000.00');
  assert.equal(cmpDec('-100000.00', '0.00'), -1);
  assert.equal(cmpDec('100.00', '100'), 0);
  assert.equal(negDec('25000.50'), '-25000.50');
  assert.equal(negDec('0.00'), '0.00');

  assertDecimalEq('100000', '100000.00');
  assertDecimalLeZero('0.00');
  assertDecimalLeZero('-5000.00');
  assert.throws(() => assertDecimalLeZero('0.01'));
  assert.throws(() => assertDecimalEq(100000, '100000.00'));
});

test('decimal.mjs: exact 6-decimal FX conversion (HALF_EVEN & HALF_UP) and assertNoFloatDrift', () => {
  // 100.00 USD * 16000.123456 IDR/USD = 1600012.3456 -> 1600012.35
  assert.equal(mulRateToIdr('100.00', '16000.123456', 'HALF_EVEN'), '1600012.35');
  // Exact tie 0.005: 1.00 * 0.005000 = 0.005 -> HALF_EVEN rounds to 0.00, HALF_UP rounds to 0.01
  assert.equal(mulRateToIdr('1.00', '0.005000', 'HALF_EVEN'), '0.00');
  assert.equal(mulRateToIdr('1.00', '0.005000', 'HALF_UP'), '0.01');
  // Exact tie 0.015: 1.00 * 0.015000 = 0.015 -> HALF_EVEN rounds to 0.02
  assert.equal(mulRateToIdr('1.00', '0.015000', 'HALF_EVEN'), '0.02');
  // Negative FX conversion
  assert.equal(mulRateToIdr('-50.00', '16250.500000', 'HALF_EVEN'), '-812525.00');

  assert.equal(isDecimalString('1250000.00'), true);
  assert.equal(isDecimalString('1.25e6'), false);
  assert.equal(isDecimalString(1250000), false);

  const validJson = JSON.stringify({
    account: { balance: '5000000.00', idr_balance: '5000000.00' },
    rate: { rate_to_idr: '16000.000000' },
  });
  assertNoFloatDrift(validJson);

  const badNumJson = '{"account":{"balance":5000000.00}}';
  assert.throws(() => assertNoFloatDrift(badNumJson));

  const badSciJson = '{"account":{"balance":"5e6"}}';
  assert.throws(() => assertNoFloatDrift(badSciJson));
});

test('pdf.mjs: pure-JS RC4-128 encrypted & unencrypted BCA PDF cryptographic round-trip', () => {
  // Known RC4 symmetry check
  const key = Buffer.from('Key');
  const plain = Buffer.from('Plaintext');
  assert.deepEqual(rc4(key, rc4(key, plain)), plain);

  // Unencrypted PDF
  const plainPdf = generateBcaPdf({ lines: DEFAULT_BCA_PDF_LINES, password: null });
  assert.ok(plainPdf.subarray(0, 8).toString('latin1').startsWith('%PDF-1.4'));
  assert.ok(plainPdf.toString('latin1').includes('WARUNG KOPI NUSANTARA'));
  const parsedPlain = decryptGeneratedBcaPdf(plainPdf, null);
  assert.equal(parsedPlain.encrypted, false);
  assert.deepEqual(parsedPlain.lines, DEFAULT_BCA_PDF_LINES);

  // Encrypted PDF (RC4-128, R=3)
  const secretPwd = '15081995';
  const encPdf = generateBcaPdf({ lines: DEFAULT_BCA_PDF_LINES, password: secretPwd });
  const rawLatin = encPdf.toString('latin1');
  assert.ok(rawLatin.includes('/Encrypt 6 0 R'));
  assert.ok(rawLatin.includes('/V 2 /R 3 /Length 128'));
  // Plaintext transaction data must NOT appear in raw encrypted PDF bytes
  assert.equal(rawLatin.includes('WARUNG KOPI NUSANTARA'), false);
  assert.equal(rawLatin.includes('SHOPEEPAY VA'), false);
  // Password itself must NOT appear in raw PDF bytes
  assert.equal(rawLatin.includes(secretPwd), false);

  // Decrypt with correct password recovers exact BCA lines
  const decrypted = decryptGeneratedBcaPdf(encPdf, secretPwd);
  assert.equal(decrypted.encrypted, true);
  assert.deepEqual(decrypted.lines, DEFAULT_BCA_PDF_LINES);

  // Wrong password or missing password MUST throw
  assert.throws(() => decryptGeneratedBcaPdf(encPdf, 'WRONG_PASSWORD'), /Invalid PDF password/);
  assert.throws(() => decryptGeneratedBcaPdf(encPdf, null), /requires a password/);
});

test('fixtures.mjs: 500-row synthetic CSV exact BigInt checksum and format builders', () => {
  const synth = buildSynthetic500RowBcaCsv('50000000.00');
  assert.equal(synth.rowCount, 500);
  const rows = parseRfc4180Csv(synth.csv);
  assert.equal(rows.length, 501); // 1 header + 500 data rows

  // Independently recompute running balance from emitted CSV rows using BigInt
  let running = parseDecimalToMinor('50000000.00', 2);
  let inc = 0n;
  let exp = 0n;
  for (let i = 1; i < rows.length; i += 1) {
    const [, , , amtIntl, dir, balIntl] = rows[i];
    const amt = parseDecimalToMinor(amtIntl.replace(/,/g, ''), 2);
    const bal = parseDecimalToMinor(balIntl.replace(/,/g, ''), 2);
    if (dir === 'CR') {
      running += amt;
      inc += amt;
    } else {
      running -= amt;
      exp += amt;
    }
    assert.equal(bal, running, `Row ${i} running balance mismatch`);
  }
  assertDecimalEq(synth.expectedFinalBalance, formatMinor(running, 2));
  assertDecimalEq(synth.expectedTotalIncome, formatMinor(inc, 2));
  assertDecimalEq(synth.expectedTotalExpense, formatMinor(exp, 2));

  // Verify intentional same-day identical-amount & identical-description duplicate pair (occurrence index)
  const kopi35kRows = rows
    .slice(1)
    .filter(
      ([, desc, , amtIntl, dir]) =>
        desc.includes('WARUNG KOPI NUSANTARA') &&
        parseDecimalToMinor(amtIntl.replace(/,/g, ''), 2) === 3500000n &&
        dir === 'DB',
    );
  assert.equal(kopi35kRows.length, 2, `Expected exactly 2 WARUNG KOPI NUSANTARA 35,000.00 DB rows, got ${kopi35kRows.length}`);
  assert.equal(kopi35kRows[0][0], kopi35kRows[1][0], 'Both WARUNG KOPI NUSANTARA 35,000.00 DB rows must share the same date');

  // Verify other fixture builders produce valid non-empty content
  assert.equal(ANDROID_ALLOWLIST.length, 4);
  assert.ok(SAMPLE_BCA_CSV.includes('SHOPEEPAY VA'));
  assert.ok(buildIndonesianBcaCsv([{ date: '01/12/2026', description: 'TEST', amount: '10000.00', direction: 'DB', balance: '90000.00' }]).includes('10.000,00'));
  assert.ok(buildInternationalBcaCsv().includes('No. Rekening'));
  assert.ok(buildFiveColBcaCsv().includes('250,000.00 DB'));
  assert.ok(buildMultiLineAndPendBcaCsv().includes('PEND'));
  assert.ok(buildMalformedBcaCsv().includes('99/99/2026'));
});

test('client.mjs: HTTP client, JWT auth, multipart upload, error envelope, and RFC-4180 CSV parser', async () => {
  const captured = { authHeaders: [], uploadContentType: '', uploadBody: '' };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyBuf = Buffer.concat(chunks);
    const bodyStr = bodyBuf.toString('utf8');

    if (req.url === '/health' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', db: 'ok' }));
      return;
    }
    if (req.url === '/api/auth/register' && req.method === 'POST') {
      const parsed = JSON.parse(bodyStr);
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          token: 'mock-jwt-token',
          user: { id: 'u-1', email: parsed.email, default_currency: 'IDR', closing_day: 1 },
        }),
      );
      return;
    }
    if (req.url === '/api/ingest/statement' && req.method === 'POST') {
      captured.authHeaders.push(req.headers.authorization || '');
      captured.uploadContentType = req.headers['content-type'] || '';
      captured.uploadBody = bodyStr;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ format: 'bca_csv', committed: false, summary: { total: 4 } }));
      return;
    }
    if (req.url === '/api/export?format=json' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ transactions: [{ id: 'tx-1', amount: '35000.00' }] }));
      return;
    }
    if (req.url === '/api/fail-test' && req.method === 'GET') {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'VALIDATION_ERROR', message: 'Invalid input' } }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'Not found' } }));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const health = await apiRequest('GET', '/health', { baseUrl });
    assert.equal(health.status, 200);
    assert.equal(health.json.status, 'ok');
    assert.ok(health.durationMs >= 0);

    const reg = await registerUser({}, baseUrl);
    assert.equal(reg.token, 'mock-jwt-token');
    assert.ok(uniqueEmail('check').endsWith('@example.test'));

    const client = authedClient(reg.token, baseUrl);
    const upload = await client.uploadStatement({
      fileBytes: Buffer.from(SAMPLE_BCA_CSV, 'utf8'),
      filename: 'sample.csv',
      mimeType: 'text/csv',
      accountId: 'acc-123',
      commit: false,
    });
    assert.equal(upload.status, 200);
    assert.equal(captured.authHeaders[0], 'Bearer mock-jwt-token');
    assert.ok(captured.uploadContentType.startsWith('multipart/form-data;'));
    assert.ok(captured.uploadBody.includes('acc-123'));
    assert.ok(captured.uploadBody.includes('WARUNG KOPI NUSANTARA'));

    const expRes = await client.get('/api/export?format=json');
    const txs = extractExportTransactions(expRes);
    assert.equal(txs.length, 1);
    assertDecimalEq(txs[0].amount, '35000.00');

    const failRes = await client.get('/api/fail-test');
    assertErrorEnvelope(failRes, 400, ['supersecret']);
    assertSecretAbsent(failRes.text, ['supersecret']);

    const csvParsed = parseRfc4180Csv('a,b,c\n"hello, ""world""","line1\nline2",100.00\n');
    assert.deepEqual(csvParsed, [
      ['a', 'b', 'c'],
      ['hello, "world"', 'line1\nline2', '100.00'],
    ]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('run.mjs: CLI argument parsing, tier discovery, and exit code 2 on invalid tier', () => {
  const defaultOpts = parseCliArgs([]);
  assert.deepEqual(defaultOpts.tiers, ['1', '2', '3', '4']);
  assert.equal(defaultOpts.error, null);

  const t12 = parseCliArgs(['--tier=1,2', '--verbose', '--filter=auth']);
  assert.deepEqual(t12.tiers, ['1', '2']);
  assert.equal(t12.verbose, true);
  assert.equal(t12.filter, 'auth');
  assert.equal(t12.error, null);

  const bad = parseCliArgs(['--tier=99']);
  assert.ok(bad.error && bad.error.includes('Invalid tier'));

  const discovered = discoverTierFiles(['1', '2', '3', '4']);
  assert.equal(discovered.get('1').length, 4);
  assert.equal(discovered.get('2').length, 4);
  assert.equal(discovered.get('3').length, 4);
  assert.equal(discovered.get('4').length, 10);

  // Verify subprocess exits 0 on --list (including Tiers 1-4) and --tier=3/--tier=4, and exits 2 on invalid --tier=99
  const listOut = execFileSync(process.execPath, [RUNNER_PATH, '--list'], { encoding: 'utf8' });
  assert.ok(listOut.includes('Tier 1 (4 files)'));
  assert.ok(listOut.includes('Tier 2 (4 files)'));
  assert.ok(listOut.includes('Tier 3 (4 files)'));
  assert.ok(listOut.includes('Tier 4 (10 files)'));
  assert.ok(listOut.includes('Total discovered test files: 22'));

  const listTier3 = execFileSync(process.execPath, [RUNNER_PATH, '--tier=3', '--list'], {
    encoding: 'utf8',
  });
  assert.ok(listTier3.includes('Tier 3 (4 files)'));
  assert.ok(listTier3.includes('t3_01_accounts_fx_groups_dashboard.test.mjs'));

  const listTier4 = execFileSync(process.execPath, [RUNNER_PATH, '--tier=4', '--list'], {
    encoding: 'utf8',
  });
  assert.ok(listTier4.includes('Tier 4 (10 files)'));
  assert.ok(listTier4.includes('s01_payday_kakeibo_cycle.test.mjs'));
  assert.ok(listTier4.includes('s10_spaylater_liability_and_closing_boundaries.test.mjs'));

  let exitCode = 0;
  try {
    execFileSync(process.execPath, [RUNNER_PATH, '--tier=99'], { stdio: 'pipe' });
  } catch (err) {
    exitCode = err.status;
  }
  assert.equal(exitCode, 2);
});
