# Test Infrastructure — Mencegah Kebocoran (Phase 1)

## 1. Test Philosophy

The E2E suite in `tests/e2e/` is a **strictly opaque-box, requirement-driven** verification harness authored directly against the frozen HTTP REST API and Web MVP contracts in [PROJECT.md](PROJECT.md) and product requirements in [docs/product-specs/prd.md](docs/product-specs/prd.md):

- **Opaque-box isolation:** Tests interact exclusively with the running backend HTTP API (`API_BASE_URL`) and Web MVP frontend (`WEB_BASE_URL`). They never import backend Rust crates, query PostgreSQL directly, or rely on internal implementation details.
- **Per-test tenant isolation:** Every API test registers a brand-new user with a unique `@example.test` email via `POST /api/auth/register`. Tests are completely order-independent, repeatable, and safe to re-run against a live database.
- **Zero-float monetary verification (`BigInt` minor units):** JavaScript binary floats (`Number`, `parseFloat`, `Math.*`) are strictly forbidden for monetary assertions. Every balance, amount, budget metric, and 6-decimal FX rate is verified via exact `BigInt` minor-unit math in [tests/e2e/lib/decimal.mjs](tests/e2e/lib/decimal.mjs) and checked with `assertNoFloatDrift(...)` to ensure JSON responses never emit raw numbers or scientific notation.
- **Security & privacy invariants:** RAM-only BCA e-Statement PDF passwords are verified never to leak in API responses, `GET /api/ingestion-events`, or `GET /api/transactions`; non-allowlisted Android packages are strictly rejected with HTTP `403`; cross-tenant resource access is rejected with `403`/`404`.
- **Zero external dependencies:** Runs directly on **Node.js 22+** built-in modules (`node:test`, `node:assert/strict`, `node:http`, `node:crypto`, `node:fs`, `node:path`, `node:url`, `node:perf_hooks`, and native `fetch`/`FormData`/`Blob`) with no `package.json` or `node_modules`.

---

## 2. Feature Inventory Table (N = 17 User-Facing Phase 1 Features)

| ID | Feature | Frozen Endpoints / Routes | `PROJECT.md` Milestones | Tier 1 Coverage | Tier 2 Coverage |
|---|---|---|---|---:|---:|
| **F1** | Health & Auth (Argon2id + JWT + Profile + Starter Categories) | `GET /health`, `POST /api/auth/register`, `POST /api/auth/login`, `GET/PATCH /api/me` | M1, M2, M6 | 6 | 6 |
| **F2** | Custom Account Groups | `GET/POST/PATCH/DELETE /api/account-groups` | M2, M6 | 5 | 6 |
| **F3** | Multi-Account Management & Signed Balance Convention | `GET/POST/PATCH/DELETE /api/accounts` (`cash`, `bank`, `ewallet`, `credit_card`, `investment`, `loan`) | M1, M2, M6 | 6 | 6 |
| **F4** | Multi-Currency FX Rates (`IDR`, `USD`, `JPY`, `SGD` -> `IDR`) | `GET/PUT /api/exchange-rates` | M2, M3, M6 | 5 | 5 |
| **F5** | Core Ledger Transactions & ACID Balance Integrity | `GET/POST /api/transactions`, `GET/PATCH/DELETE /api/transactions/:id` | M2, M3, M6 | 6 | 6 |
| **F6** | Split Transactions & Exact Decimal Sum Validation | `POST/PATCH /api/transactions` (`splits[]`) | M2, M3, M6 | 5 | 5 |
| **F7** | 2-Level Hierarchical Categories | `GET/POST/PATCH/DELETE /api/categories` | M2, M6 | 5 | 5 |
| **F8** | Priority-Ordered Deterministic Category Rules Engine | `GET/POST/PATCH/DELETE /api/category-rules`, `POST /api/category-rules/apply` | M3, M6 | 6 | 5 |
| **F9** | BCA CSV e-Statement Ingestion (Preview, Commit, Formats, `< 3s` 500-row SLA) | `POST /api/ingest/statement` (`text/csv`) | M4, M6 | 6 | 6 |
| **F10** | BCA PDF e-Statement Ingestion & RAM-Only RC4-128 Decryption | `POST /api/ingest/statement` (`application/pdf`, transient `password`) | M4, M6 | 5 | 6 |
| **F11** | 2-Layer Deduplication Engine (`provider_ref` + `dedup_hash` / `±24h` Fuzzy) | `POST /api/ingest/statement` (`Duplikat`, cross-format, occurrence index) | M3, M6 | 6 | 6 |
| **F12** | `BCA <-> ShopeePay` Transfer Reconciliation & Admin Fee (`Biaya Admin Bank`) | `POST /api/ingest/statement`, `POST /api/transactions` (`Transfer Terdeteksi`, `Rp1.000` fee, SPayLater repayment) | M3, M6 | 6 | 6 |
| **F13** | Dashboard Overview, Custom `closing_day` & Daily Spending Calendar | `GET /api/dashboard/summary` (`< 500ms`), `GET /api/dashboard/calendar` | M3, M6 | 5 | 5 |
| **F14** | Monthly Budgets, Burn Rate & Safe-to-Spend | `GET/POST/PATCH/DELETE /api/budgets` | M3, M6 | 5 | 5 |
| **F15** | Daily Asset Snapshots, Trend Ranges & Asset Allocation | `GET /api/snapshots`, `POST /api/snapshots/trigger` | M2, M6 | 5 | 5 |
| **F16** | Data Portability & Export (RFC-4180 CSV & JSON) | `GET /api/export?format=csv\|json` | M6 | 5 | 5 |
| **F17** | Android Notification Ingestion (`202` `< 150ms`, Allowlist `403`), Raw Event Archive & Web MVP Routes | `POST /api/ingest/notification`, `GET /api/ingestion-events`, `POST /api/ingestion-events/:id/reparse`, 9 Web routes (`/`, `/login`, `/register`, `/accounts`, `/transactions`, `/import`, `/rules`, `/budgets`, `/settings`) | M5, M6 | 6 | 6 |

---

## 3. Test Architecture & Usage

### Directory Layout

```text
tests/e2e/
  run.mjs                                                      # Zero-dependency Node.js 22 CLI test runner
  lib/
    decimal.mjs                                                # BigInt minor-unit math, 6-dec FX rounding, assertNoFloatDrift
    client.mjs                                                 # Native fetch client, JWT auth, multipart upload, RFC-4180 CSV parser
    pdf.mjs                                                    # Pure-JS ISO 32000-1 PDF 1.4 generator + RC4-128 encryptor/verifier
    fixtures.mjs                                               # Synthetic BCA CSV builders (indonesian, intl, 5-col, 500-row, malformed)
    self_test.mjs                                              # Offline harness self-test suite (ephemeral node:http mock)
  tier1/
    t1_01_auth_groups_accounts_fx.test.mjs                     # F1–F4 feature coverage (22 tests)
    t1_02_ledger_splits_categories_rules.test.mjs              # F5–F8 feature coverage (22 tests)
    t1_03_bca_csv_pdf_dedup_recon.test.mjs                     # F9–F12 feature coverage (23 tests)
    t1_04_dashboard_budgets_snapshots_export_notif_web.test.mjs# F13–F17 feature coverage (26 tests)
  tier2/
    t2_01_auth_groups_accounts_fx.test.mjs                     # F1–F4 boundaries & security (23 tests)
    t2_02_ledger_splits_categories_rules.test.mjs              # F5–F8 boundaries & ACID rollback (21 tests)
    t2_03_bca_csv_pdf_dedup_recon.test.mjs                     # F9–F12 parser, dedup & recon boundaries (24 tests)
    t2_04_dashboard_budgets_snapshots_export_notif_web.test.mjs# F13–F17 boundaries & allowlist (26 tests)
  tier3/
    t3_01_accounts_fx_groups_dashboard.test.mjs                # T3-01..T3-06: Auth/Categories, closing_day, Groups, FX, Snapshots (6 tests)
    t3_02_ledger_splits_rules_budgets.test.mjs                 # T3-07..T3-13: FX+Export, SPayLater, Rules+CSV, Splits+ACID+Budgets (7 tests)
    t3_03_ingestion_dedup_recon_pdf.test.mjs                   # T3-14..T3-19: CSV preview/dedup, ShopeePay VA, Encrypted PDF, Reparse (6 tests)
    t3_04_notifications_calendar_export_isolation.test.mjs     # T3-20..T3-24: Notif allowlist, Calendar+Snapshots, Rules->Export, Isolation (5 tests)
  tier4/
    s01_payday_kakeibo_cycle.test.mjs                          # S01: Payday-to-payday (closing_day=25) Indonesian Kakeibo monthly cycle
    s02_bca_500row_slo_and_dedup.test.mjs                      # S02: 500-row BCA CSV (<3s SLO), BigInt checksum, dedup & warm dashboard (<500ms)
    s03_multicurrency_poket_valas_snapshots.test.mjs           # S03: Multi-currency Poket Valas (IDR+USD+JPY+SGD) FX revaluation & snapshots
    s04_encrypted_bca_pdf_privacy.test.mjs                     # S04: Encrypted RC4-128 BCA PDF workflow & zero-password persistence audit
    s05_split_bill_rollback_and_budgets.test.mjs               # S05: Split-bill ACID rollback recovery, PATCH edit & budget overrun
    s06_bca_shopeepay_roundtrip_recon.test.mjs                 # S06: BCA <-> ShopeePay round-trip top-up (Rp1.000 fee), withdrawal & QRIS
    s07_category_rules_automation_export.test.mjs              # S07: Malformed recovery, priority category rules, retroactive apply & export
    s08_web_and_api_live_journey.test.mjs                      # S08: Full Web MVP (9 routes + 404) & Backend REST API live journey smoke
    s09_multi_tenant_security_isolation.test.mjs               # S09: Multi-user (Budi & Siti) auth, allowlist 403 & full cross-tenant isolation
    s10_spaylater_liability_and_closing_boundaries.test.mjs    # S10: SPayLater/CC signed liability, closing_day=31 clamping & high-precision oracle
```

### Running the Suite

Pass configuration strictly via **inline environment variables** (never create or reference `.env` files, per [AGENTS.md](AGENTS.md)):

```bash
# 1. Offline harness self-test (no running backend required)
node tests/e2e/run.mjs --self-test

# 2. List discovered test files per tier
node tests/e2e/run.mjs --list

# 3. Run individual or combined tiers against a live backend + web frontend
API_BASE_URL=http://127.0.0.1:8080 WEB_BASE_URL=http://127.0.0.1:3000 node tests/e2e/run.mjs --tier=1
API_BASE_URL=http://127.0.0.1:8080 WEB_BASE_URL=http://127.0.0.1:3000 node tests/e2e/run.mjs --tier=2
API_BASE_URL=http://127.0.0.1:8080 WEB_BASE_URL=http://127.0.0.1:3000 node tests/e2e/run.mjs --tier=3
API_BASE_URL=http://127.0.0.1:8080 WEB_BASE_URL=http://127.0.0.1:3000 node tests/e2e/run.mjs --tier=4
API_BASE_URL=http://127.0.0.1:8080 WEB_BASE_URL=http://127.0.0.1:3000 node tests/e2e/run.mjs --tier=all --verbose
```

### Runner Exit Codes

- `0`: All executed tests passed (`passed > 0`, `failed === 0`).
- `1`: One or more tests failed (or zero tests executed).
- `2`: Invalid CLI arguments or failed `/health` preflight check.

---

## 4. Tier 4 Real-World Indonesian Personal Finance Scenarios (`S01`–`S10`)

Tier 4 simulates end-to-end monthly Indonesian *kakeibo* workflows combining BCA, ShopeePay, SPayLater, Poket Valas, budgets, snapshots, Web MVP routes, and exports:

1. **S01 — Payday-to-Payday Indonesian Kakeibo Cycle ([s01_payday_kakeibo_cycle.test.mjs](tests/e2e/tier4/s01_payday_kakeibo_cycle.test.mjs)):** Custom `closing_day = 25` payday cycle across BCA, ShopeePay Saldo, SPayLater, Cash, and *Dana Darurat* groups — salary, rent/utilities, QRIS coffee, split supermarket bill, savings transfer, daily snapshots, dashboard, daily calendar, budgets, and CSV/JSON export.
2. **S02 — 500-Row BCA Statement SLO & Deduplication ([s02_bca_500row_slo_and_dedup.test.mjs](tests/e2e/tier4/s02_bca_500row_slo_and_dedup.test.mjs)):** 500-row synthetic KlikBCA CSV preview & ACID commit (`< 3000ms` SLO), exact `NUMERIC(18,2)` `BigInt` balance verification, same-day identical-amount preservation, re-import zero-duplicate check, warm dashboard `< 500ms` SLO, and 500-row CSV/JSON export.
3. **S03 — Multi-Currency BCA Poket Valas & Snapshots ([s03_multicurrency_poket_valas_snapshots.test.mjs](tests/e2e/tier4/s03_multicurrency_poket_valas_snapshots.test.mjs)):** Maintaining `IDR`, `USD`, `JPY`, and `SGD` accounts across *Domestik IDR* and *Poket Valas* groups, setting & revaluing 6-decimal FX rates, recording foreign expenses, capturing multi-date `asset_snapshots` across `1M`/`3M`/`6M`/`1Y`/`ALL`, and exporting float-free multi-currency records.
4. **S04 — Encrypted RC4-128 BCA PDF & Zero-Password Privacy Audit ([s04_encrypted_bca_pdf_privacy.test.mjs](tests/e2e/tier4/s04_encrypted_bca_pdf_privacy.test.mjs)):** Missing password rejection, wrong password rejection with canary redaction check, valid password dry-run preview & commit, cross-format CSV deduplication, and exhaustive zero-password audit across `GET /api/ingestion-events`, `GET /api/transactions`, and `GET /api/export?format=json`.
5. **S05 — Split-Bill ACID Rollback Recovery & Budget Overrun ([s05_split_bill_rollback_and_budgets.test.mjs](tests/e2e/tier4/s05_split_bill_rollback_and_budgets.test.mjs)):** Atomic failure rollback on both `-0.01` sum mismatch and invalid category FK, cent-exact 3-way split (`33333.34 + 33333.33 + 33333.33`), split `PATCH` reallocation, and category + overall budget burn-rate & overrun (`safe_to_spend_daily <= 0`) tracking.
6. **S06 — Bidirectional `BCA <-> ShopeePay` Round-Trip Reconciliation ([s06_bca_shopeepay_roundtrip_recon.test.mjs](tests/e2e/tier4/s06_bca_shopeepay_roundtrip_recon.test.mjs)):** BCA -> ShopeePay top-up with `Rp1.000` `Biaya Admin Bank` via CSV preview/commit, daily QRIS spending, reverse ShopeePay -> BCA withdrawal reconciliation, and proof that `total_expense` equals ONLY `Rp1.000` fee + QRIS spend without transfer inflation.
7. **S07 — Category-Rules Automation Lifecycle & Malformed Recovery ([s07_category_rules_automation_export.test.mjs](tests/e2e/tier4/s07_category_rules_automation_export.test.mjs)):** Importing a BCA statement with uncategorized + malformed (`Perlu Review`) rows, inspecting `GET /api/ingestion-events?status=needs_review` & reparsing, creating priority-ordered regex/keyword rules, applying retroactively via `POST /api/category-rules/apply`, and verifying dashboard breakdown, budgets, and RFC-4180 CSV + JSON exports.
8. **S08 — Full Web MVP & Backend REST API Live Journey ([s08_web_and_api_live_journey.test.mjs](tests/e2e/tier4/s08_web_and_api_live_journey.test.mjs)):** `/health`, auth register & login, account & transaction lifecycle, all 9 Next.js MVP web routes (`/`, `/login`, `/register`, `/accounts`, `/transactions`, `/import`, `/rules`, `/budgets`, `/settings`) plus unknown route `404`, and API-to-export CSV/JSON data portability.
9. **S09 — Multi-Tenant Security & Isolation Audit (Budi & Siti) ([s09_multi_tenant_security_isolation.test.mjs](tests/e2e/tier4/s09_multi_tenant_security_isolation.test.mjs)):** Unauthenticated `401`, tampered JWT `401`, bad login `401`, non-allowlisted Android package `403`, and exhaustive cross-tenant read/write/delete/statement-import/reparse probes confirming zero leakage and zero state corruption.
10. **S10 — SPayLater/CC Signed Liability, `closing_day = 31` Clamping & High-Precision Oracle ([s10_spaylater_liability_and_closing_boundaries.test.mjs](tests/e2e/tier4/s10_spaylater_liability_and_closing_boundaries.test.mjs)):** SPayLater & Kartu Kredit BCA negative liability tracking, split credit card bill, partial & full repayment transfers with net-worth invariance, `closing_day = 31` short-month clamping (`2026-02`, `2028-02`, `2026-04`), and high-precision `BigInt` oracle (`999999999999.99` + `0.01`, `PATCH`, `DELETE`).

---

## 5. Coverage Thresholds

| Tier | Purpose | Required Threshold (N = 17) | Implemented |
|---|---|---|---:|
| **Tier 1** | Core Feature Coverage (`tests/e2e/tier1/`) | `>= 5 * N` (`>= 85` tests, `>= 5` per feature F1–F17) | **93 tests** (4 files) |
| **Tier 2** | Boundary, Error, Security & Corner Cases (`tests/e2e/tier2/`) | `>= 5 * N` (`>= 85` tests, `>= 5` per feature F1–F17) | **94 tests** (4 files) |
| **Tier 3** | Cross-Feature Pairwise Interactions (`tests/e2e/tier3/`) | `>= 20` tests | **24 tests** (4 files) |
| **Tier 4** | Real-World Indonesian Personal Finance Scenarios (`tests/e2e/tier4/`) | `>= 9` scenarios (`S01`–`S10`) | **10 scenarios** (10 files) |
| **Total Live E2E** | All Opaque-Box Live Tests (`tests/e2e/tier1..4/`) | `>= 199` tests | **221 tests** (22 files) |
| **Self-Test** | Offline Harness Verification (`--self-test`) | All library modules (`decimal`, `client`, `pdf`, `fixtures`, `run`) | **6 tests** ([tests/e2e/lib/self_test.mjs](tests/e2e/lib/self_test.mjs)) |

### Reference Documents

- Product Requirements: [docs/product-specs/prd.md](docs/product-specs/prd.md)
- Bank BCA Formats: [docs/references/bca-formats.md](docs/references/bca-formats.md)
- ShopeePay Formats: [docs/references/shopeepay-formats.md](docs/references/shopeepay-formats.md)
- Architecture & Crate DAG: [ARCHITECTURE.md](ARCHITECTURE.md)
- Frozen Contracts & Milestones: [PROJECT.md](PROJECT.md)
