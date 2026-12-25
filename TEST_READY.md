# TEST_READY — Opaque-Box E2E Test Suite (Tiers 1–4)

**Status:** `READY`
**Project:** Mencegah-Kebocoran — Phase 1 (Core Ledger, BCA CSV/PDF Import & Web MVP)
**Infrastructure Doc:** [TEST_INFRA.md](TEST_INFRA.md)
**Frozen Contracts Verified Against:** [PROJECT.md](PROJECT.md) & [docs/generated/api-contract.md](docs/generated/api-contract.md)

## Ready Summary

The zero-dependency Node.js 22+ opaque-box E2E test suite (`tests/e2e/`) is complete, contract-aligned, mutation-verified, and forensically audited (`CLEAN`). It is ready for Milestone M7 (Final Integration & Tier 5 Adversarial Hardening) to execute against the live `mk-api` (`http://127.0.0.1:8080`) and `apps/web` (`http://localhost:3000`) servers.

## Coverage & Threshold Verification (`N = 17` Features: `F1`–`F17`)

| Tier | Scope | Required Threshold | Delivered | Test Files |
|---|---|---:|---:|---:|
| **Tier 1** | Feature Coverage (happy paths) | `>= 85` (`>= 5` per feature) | **93** (`F1`–`F17`: all `5`–`6`) | 4 |
| **Tier 2** | Boundary, Error & Security Cases | `>= 85` (`>= 5` per feature) | **94** (`F1`–`F17`: all `5`–`6`) | 4 |
| **Tier 3** | Cross-Feature Pairwise Integration | `>= 20` | **24** | 4 |
| **Tier 4** | Real-World Indonesian Personal Finance Scenarios (`S01`–`S10`) | `>= 10` | **10** | 10 |
| **Total Live E2E** | Tiers 1–4 | `>= 200` | **221** | **22** |
| **Offline Self-Test** | `tests/e2e/lib/*` + `run.mjs` | All harness modules | **6** | 1 |

## Canonical Execution Commands (For M7 Final Integration)

```bash
# 1. Offline harness self-test (no server required)
node tests/e2e/run.mjs --self-test --verbose

# 2. List all discovered test files across Tiers 1-4
node tests/e2e/run.mjs --list

# 3. Run sequentially against live mk-api (127.0.0.1:8080) & apps/web (localhost:3000)
API_BASE_URL=http://127.0.0.1:8080 WEB_BASE_URL=http://localhost:3000 node tests/e2e/run.mjs --tier=1 --verbose
API_BASE_URL=http://127.0.0.1:8080 WEB_BASE_URL=http://localhost:3000 node tests/e2e/run.mjs --tier=2 --verbose
API_BASE_URL=http://127.0.0.1:8080 WEB_BASE_URL=http://localhost:3000 node tests/e2e/run.mjs --tier=3 --verbose
API_BASE_URL=http://127.0.0.1:8080 WEB_BASE_URL=http://localhost:3000 node tests/e2e/run.mjs --tier=4 --verbose

# 4. Run full Tiers 1-4 suite in one invocation
API_BASE_URL=http://127.0.0.1:8080 WEB_BASE_URL=http://localhost:3000 node tests/e2e/run.mjs --tier=all
```

## Verification Gate Evidence (Iteration 2 — Unanimous PASS)

- **Forensic Auditor (`auditor_e2e_r2`)**: `CLEAN` — Opaque-box discipline verified (zero `backend/`/`apps/web/`/`sqlx`/DB imports), zero vacuous/skipped tests, zero JS float arithmetic for money, zero external npm dependencies (`node:*` built-ins only), zero protected-file edits, `.agents/teamwork/` metadata-only.
- **Reviewer 1 (`reviewer_e2e_r2_1`)**: `APPROVE` — `node --check` (28 `.mjs` files), `--list` (22 test files), `--self-test` (`6/6`), `./scripts/check-docs.sh`, `./scripts/check-invariants.sh` all exit `0`; zero seeded Kakeibo category collisions across all 22 test files; all thresholds verified.
- **Reviewer 2 (`reviewer_e2e_r2_2`)**: `APPROVE` — Deep contract verification of Tiers 3 & 4 against `PROJECT.md` and `docs/generated/api-contract.md` (`T3-09` rule-apply ordering, `S02` 500-row same-day duplicate pair, signed ledger convention, RAM-only PDF privacy, Android allowlist 403).
- **Challenger 1 (`challenger_e2e_r2_1`)**: `PASS` — Adversarial probes on `decimal.mjs` (BigInt edge cases, `HALF_EVEN`/`HALF_UP`, 12/12 `total_idr`/`transfer_amount` float-drift rejections), `pdf.mjs` (ISO 32000-1 PDF 1.4 + RC4-128 RFC 6229 vector + zero plaintext/password leak), `fixtures.mjs` (exact 500-row BigInt checksum + 2 identical `WARUNG KOPI NUSANTARA` `35,000.00 DB` rows on `02/12/2026`), `client.mjs`, and `run.mjs` CLI exit codes.
- **Challenger 2 (`challenger_e2e_r2_2`)**: `PASS` — Mock-server mutation probes (6/6 baseline controls PASS, 6/6 mutations FAIL): `T1-F6-05` `total_idr` float drift, `T3-09` priority inversion, `T1-F3-01` balance float drift, `T1-F3-05` wrong liability sign, `T2-F10-02` leaked PDF password, `T2-F17-01` non-allowlisted Android package 403 bypass.
