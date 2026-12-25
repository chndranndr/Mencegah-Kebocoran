#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { run } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { apiRequest, getApiBaseUrl, getWebBaseUrl } from './lib/client.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const VALID_TIERS = ['1', '2', '3', '4'];

export function parseCliArgs(argv) {
  const opts = {
    tiers: ['1', '2', '3', '4'],
    tierExplicit: false,
    selfTest: false,
    list: false,
    verbose: false,
    filter: null,
    timeoutMs: 60000,
    help: false,
    error: null,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--self-test') {
      opts.selfTest = true;
    } else if (arg === '--list') {
      opts.list = true;
    } else if (arg === '--verbose' || arg === '-v') {
      opts.verbose = true;
    } else if (arg.startsWith('--tier=')) {
      const raw = arg.slice('--tier='.length).trim();
      opts.tierExplicit = true;
      if (raw === 'all') {
        opts.tiers = [...VALID_TIERS];
      } else {
        const parts = raw.split(',').map((s) => s.trim()).filter(Boolean);
        if (parts.length === 0) {
          opts.error = 'Empty --tier value; expected 1, 2, 3, 4, comma-separated list, or all';
          return opts;
        }
        const unique = [];
        for (const p of parts) {
          if (!VALID_TIERS.includes(p)) {
            opts.error = `Invalid tier "${p}"; valid values are 1, 2, 3, 4, or all`;
            return opts;
          }
          if (!unique.includes(p)) unique.push(p);
        }
        opts.tiers = unique;
      }
    } else if (arg.startsWith('--filter=')) {
      opts.filter = arg.slice('--filter='.length);
    } else if (arg.startsWith('--timeout=')) {
      const parsed = Number.parseInt(arg.slice('--timeout='.length), 10);
      if (!Number.isInteger(parsed) || parsed <= 0) {
        opts.error = `Invalid --timeout value: ${arg}`;
        return opts;
      }
      opts.timeoutMs = parsed;
    } else {
      opts.error = `Unknown CLI argument: ${arg}`;
      return opts;
    }
  }

  return opts;
}

export function discoverTierFiles(tiers, baseDir = __dirname, filterSubstr = null) {
  const byTier = new Map();
  for (const tier of tiers) {
    const tierDir = path.join(baseDir, `tier${tier}`);
    let files = [];
    if (fs.existsSync(tierDir) && fs.statSync(tierDir).isDirectory()) {
      files = fs
        .readdirSync(tierDir)
        .filter((f) => f.endsWith('.test.mjs'))
        .sort((a, b) => a.localeCompare(b))
        .map((f) => path.join(tierDir, f));
    }
    if (filterSubstr) {
      const needle = filterSubstr.toLowerCase();
      files = files.filter((f) => path.basename(f).toLowerCase().includes(needle));
    }
    byTier.set(tier, files);
  }
  return byTier;
}

function printUsage() {
  console.log(`Usage: node tests/e2e/run.mjs [options]

Options:
  --tier=<1|2|3|4|all>   Select tier(s), e.g. --tier=1 or --tier=1,2 or --tier=all (default: all)
  --self-test            Run offline harness self-tests (no live backend required)
  --list                 List discovered test files per tier and exit 0
  --filter=<substr>      Filter test files by filename substring
  --timeout=<ms>         Per-test timeout in milliseconds (default: 60000)
  --verbose, -v          Print every individual passing test
  --help, -h             Show this help message

Environment (pass inline, never via .env):
  API_BASE_URL           Backend REST API URL (fallback: E2E_BASE_URL, default: http://127.0.0.1:8080)
  WEB_BASE_URL           Web MVP frontend URL (default: http://127.0.0.1:3000)
`);
}

async function runFiles(files, { verbose = false, timeoutMs = 60000, label = '' } = {}) {
  const start = performance.now();
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  const failures = [];

  if (files.length === 0) {
    return { label, passed, failed, skipped, durationMs: 0, failures };
  }

  const stream = run({
    files,
    concurrency: 1,
    timeout: timeoutMs,
  });

  for await (const event of stream) {
    if (event.type === 'test:pass') {
      const evt = event.data;
      if (evt.details?.type === 'suite') continue;
      if (evt.skip !== undefined && evt.skip !== false) {
        skipped += 1;
        if (verbose) console.log(`  [SKIP] ${evt.name}`);
        continue;
      }
      passed += 1;
      if (verbose) {
        const ms = evt.details?.duration_ms ? ` (${Math.round(evt.details.duration_ms)}ms)` : '';
        console.log(`  [PASS] ${evt.name}${ms}`);
      }
    } else if (event.type === 'test:fail') {
      const evt = event.data;
      if (evt.details?.type === 'suite') continue;
      failed += 1;
      const errMsg =
        evt.details?.error?.cause?.message ||
        evt.details?.error?.message ||
        String(evt.details?.error || 'unknown error');
      failures.push({ name: evt.name, file: evt.file, message: errMsg });
      console.error(`  [FAIL] ${evt.name}\n         ${errMsg}`);
    }
  }

  return {
    label,
    passed,
    failed,
    skipped,
    durationMs: Math.round(performance.now() - start),
    failures,
  };
}

async function preflightHealthCheck(apiBaseUrl) {
  try {
    const res = await apiRequest('GET', '/health', { baseUrl: apiBaseUrl, timeoutMs: 5000 });
    if (res.status !== 200 || res.json?.status !== 'ok') {
      console.error(
        `Preflight FAILED: GET ${apiBaseUrl}/health returned HTTP ${res.status}: ${res.text}`,
      );
      return false;
    }
    return true;
  } catch (err) {
    console.error(
      `Preflight FAILED: Could not reach ${apiBaseUrl}/health (${err.message}).\n` +
        `Ensure the backend server is running and pass API_BASE_URL inline if using a non-default port.`,
    );
    return false;
  }
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.error) {
    console.error(`Argument error: ${opts.error}`);
    printUsage();
    process.exit(2);
  }
  if (opts.help) {
    printUsage();
    process.exit(0);
  }

  if (opts.selfTest) {
    const selfTestFile = path.join(__dirname, 'lib', 'self_test.mjs');
    console.log('Running offline E2E harness self-test...');
    const summary = await runFiles([selfTestFile], {
      verbose: opts.verbose,
      timeoutMs: opts.timeoutMs,
      label: 'self-test',
    });
    console.log(
      `\nSelf-test summary: passed=${summary.passed} failed=${summary.failed} skipped=${summary.skipped} duration=${summary.durationMs}ms`,
    );
    process.exit(summary.failed === 0 && summary.passed > 0 && summary.skipped === 0 ? 0 : 1);
  }

  const byTier = discoverTierFiles(opts.tiers, __dirname, opts.filter);

  if (opts.list) {
    let totalFiles = 0;
    for (const [tier, files] of byTier.entries()) {
      console.log(`Tier ${tier} (${files.length} file${files.length === 1 ? '' : 's'}):`);
      for (const f of files) {
        console.log(`  - ${path.relative(process.cwd(), f)}`);
        totalFiles += 1;
      }
    }
    console.log(`Total discovered test files: ${totalFiles}`);
    process.exit(0);
  }

  const apiBaseUrl = getApiBaseUrl();
  const webBaseUrl = getWebBaseUrl();
  console.log(`Mencegah Kebocoran Opaque-Box E2E Runner`);
  console.log(`  API_BASE_URL = ${apiBaseUrl}`);
  console.log(`  WEB_BASE_URL = ${webBaseUrl}`);
  console.log(`  TIERS        = ${opts.tiers.join(', ')}`);

  const healthy = await preflightHealthCheck(apiBaseUrl);
  if (!healthy) {
    process.exit(2);
  }

  const tierSummaries = [];
  for (const [tier, files] of byTier.entries()) {
    console.log(`\n=== Running Tier ${tier} (${files.length} file${files.length === 1 ? '' : 's'}) ===`);
    const summary = await runFiles(files, {
      verbose: opts.verbose,
      timeoutMs: opts.timeoutMs,
      label: `Tier ${tier}`,
    });
    tierSummaries.push(summary);
    console.log(
      `--- Tier ${tier}: passed=${summary.passed} failed=${summary.failed} skipped=${summary.skipped} duration=${summary.durationMs}ms`,
    );
  }

  console.log('\n================ E2E SUMMARY ================');
  let totalPassed = 0;
  let totalFailed = 0;
  let totalSkipped = 0;
  let totalMs = 0;
  for (const s of tierSummaries) {
    totalPassed += s.passed;
    totalFailed += s.failed;
    totalSkipped += s.skipped;
    totalMs += s.durationMs;
    console.log(
      `  ${s.label.padEnd(8)} | passed=${String(s.passed).padStart(3)} | failed=${String(s.failed).padStart(3)} | skipped=${String(s.skipped).padStart(2)} | ${s.durationMs}ms`,
    );
  }
  console.log('---------------------------------------------');
  console.log(
    `  TOTAL    | passed=${String(totalPassed).padStart(3)} | failed=${String(totalFailed).padStart(3)} | skipped=${String(totalSkipped).padStart(2)} | ${totalMs}ms`,
  );
  console.log('=============================================');

  if (totalFailed > 0 || totalPassed === 0) {
    process.exit(1);
  }
  process.exit(0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await main();
}
