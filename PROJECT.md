# Project: Mencegah-Kebocoran — Phase 1 (Core Ledger, BCA CSV/PDF Import & Web MVP)

## Architecture
- **Layered 3-Tier Rust Cargo Workspace + Next.js Web Frontend + PostgreSQL 16**:
  - **Layer 1 (`backend/crates/domain`, crate `mk-domain`)**: Pure domain types, `Money` (`rust_decimal::Decimal`), enums, errors, `TransactionParser` / `StatementParser` traits, `ANDROID_PACKAGE_ALLOWLIST`. **Zero** sibling `mk-*` dependencies, zero I/O, zero SQL, zero HTTP.
  - **Layer 2 (`backend/crates/parsers`, `backend/crates/ledger`, `backend/crates/storage`)**: Depend **ONLY** on `mk-domain` (strictly enforced by `scripts/check-invariants.sh`).
    - `mk-parsers`: Pure-Rust KlikBCA CSV & myBCA/KlikBCA PDF (including RAM-only zeroized password decryption via `lopdf` + `zeroize`) parsers, Indonesian & international decimal parser, ShopeePay VA detector, existing `ShopeePayNotificationParser` promo gate.
    - `mk-ledger`: Pure financial logic — 2-layer deduplication, bidirectional `BCA <-> ShopeePay` transfer reconciliation (`±30m` / posting-date for date-only statements, optional `Rp1.000` fee -> `Biaya Admin Bank`), priority-ordered `category_rules` engine (`keyword`/`regex`), split sum validator, custom `closing_day` period calculator, budget burn-rate & safe-to-spend calculator, multi-currency FX -> IDR conversion.
    - `mk-storage`: `sqlx` PostgreSQL 16 pool + `sqlx::migrate!("../../migrations")` (runtime queries, no `sqlx-cli`), Argon2id & AES-256-GCM helpers, ACID repositories using single PostgreSQL transactions with `SELECT ... FOR UPDATE` balance locking.
  - **Layer 3 (`backend/crates/api`, `backend/crates/worker`)**: Composition roots depending on `mk-domain`, `mk-parsers`, `mk-ledger`, `mk-storage`.
    - `mk-api`: Exposes `src/lib.rs` (`build_router`, `AppState`) + `src/main.rs` (`API_BIND_ADDR=127.0.0.1:8080`). Axum + Tokio + Tower-HTTP (CORS + secret-redacted tracing) + JWT auth + multipart upload + CSV/JSON export.
    - `mk-worker`: Tokio background runtime for daily `asset_snapshots` scheduling and pending `raw_ingestion_events` processing.
  - **Layer 4 (`apps/web`)**: Next.js (App Router, TypeScript) + Tailwind CSS + Recharts + Vitest + Testing Library + ESLint (`pnpm`). Communicates strictly over HTTP JSON with `mk-api` (via Next.js `/api/*` rewrite proxy + CORS). Uses `BigInt` minor-unit / decimal-string arithmetic (zero JS float math for persisted/validated money).
- **Database**: PostgreSQL 16 via `docker compose up -d postgres` (`postgres:16-alpine`, `postgres://mk_dev:mk_dev_password@localhost:5432/mencegah_kebocoran`).
- **Non-Negotiable Domain Invariants (mechanically enforced by `./scripts/check.sh`)**:
  1. **Zero floats for money**: `rust_decimal::Decimal` in Rust, `NUMERIC(18,2)` in SQL (`NUMERIC(18,6)` for FX rates), decimal strings (`"1250000.00"`) in JSON. Never use `f32`/`f64` in Layers 1–2 or `FLOAT|REAL|DOUBLE PRECISION` anywhere in `backend/migrations/*.sql` (not even in `--` SQL comments!).
  2. **Strict Cargo lints on `--all-targets` (including tests)**: `unsafe_code = "forbid"`, `clippy::all = "deny"`, `clippy::float_arithmetic = "deny"`, `clippy::unwrap_used = "deny"`, `clippy::expect_used = "deny"`. Tests must return `Result<(), Box<dyn std::error::Error>>` or use explicit error handling — never `.unwrap()` / `.expect()`.
  3. **Single-transaction ACID balance updates**: Every balance-affecting mutation runs in a single `sqlx::Transaction`; any error rolls back completely.
  4. **Signed Ledger Balance Convention**: For ALL account types (`cash`, `bank`, `ewallet`, `credit_card`, `investment`, `loan`), `expense` decreases balance and `income` increases balance. A `credit_card` / SPayLater account starts at `0.00`; a Rp100.000 purchase decreases its balance to `-100000.00` (counted as `expense` once); a repayment `transfer` of Rp100.000 from BCA -> SPayLater decreases BCA by `100000.00` and increases SPayLater back to `0.00` without inflating total expenses. Consequently, `net_worth_idr = SUM(account_idr_balance)` uniformly across all accounts.
  5. **RAM-Only PDF Passwords & Secret Redaction**: Decrypt PDFs strictly in RAM with `zeroize::Zeroizing<String>`; drop immediately; NEVER persist to DB, `raw_ingestion_events`, logs, tracing spans, or HTTP error responses.
  6. **Lossless Raw Payload Archive**: Persist raw payloads in `raw_ingestion_events` before parsing; malformed rows become `needs_review` (never dropped or panicking).
  7. **Harness & Safety-Gate Rules**: Never edit protected files (`scripts/check.sh`, `scripts/check-invariants.sh`, `.agents/hooks.json`, `.agents/hooks/*`). Never create/reference `.env` in shell commands (pass env vars inline; `.env.example` only). Never commit real bank data (synthetic fixtures under `fixtures/anonymized/` only).

## Code Layout
```
backend/
  Cargo.toml                    # Workspace members, lints, central [workspace.dependencies]
  Cargo.lock                    # Resolved in M1; frozen during parallel Wave 1
  migrations/                   # Append-only sqlx SQL migrations (M2)
  crates/
    domain/                     # Layer 1: mk-domain (M1)
    storage/                    # Layer 2: mk-storage (M2)
    ledger/                     # Layer 2: mk-ledger (M3)
    parsers/                    # Layer 2: mk-parsers (M4)
    api/                        # Layer 3: mk-api lib + bin + [[test]] acceptance wiring (M6)
    worker/                     # Layer 3: mk-worker bin (M6)
apps/
  web/                          # Layer 4: Next.js + Tailwind + Recharts + Vitest (M5)
fixtures/
  anonymized/
    bca/                        # Synthetic BCA CSV & PDF fixtures (M4; preserve sample-statement.csv)
    shopeepay/                  # Existing sample-notifications.json
tests/
  acceptance/                   # Outside-in acceptance tests wired to mk-api Cargo [[test]] (M6)
  e2e/                          # Opaque-box E2E test suite Tiers 1-4 (E2E Testing Track) & Tier 5 (M7)
docs/
  generated/
    api-contract.md             # Frozen HTTP JSON contract (M1)
    db-schema.md                # Living PostgreSQL schema reference (M2, M7)
  exec-plans/active/phase-1-core-ledger-bca.md   # Updated in M7
  exec-plans/tech-debt-tracker.md                # Updated in M7
  QUALITY_SCORE.md                               # Updated in M7
.github/workflows/ci.yml        # Updated in M7 (add Postgres 16 + Node 22 + pnpm)
```

## Feature Inventory
Every Survey feature is assigned to an explicit milestone (none unassigned).

| # | Feature | Description | Milestone | Source |
|---|---------|-------------|-----------|--------|
| 1 | Workspace Deps & `rust_decimal` `Money` (`TD-001`) | Central `[workspace.dependencies]`, replace `i64` stub in `mk-domain::Money` with `rust_decimal::Decimal`, decimal-string serde, signed liability convention, full domain entities & traits, `docs/generated/api-contract.md` | M1 | survey_1, survey_2, survey_3 |
| 2 | PostgreSQL 16 Migrations (10 Phase 1 Tables + `exchange_rates`) | Append-only `sqlx` migrations for `users`, `account_groups`, `accounts`, `asset_snapshots`, `categories`, `category_rules`, `budgets`, `raw_ingestion_events`, `transactions`, `transaction_splits`, `exchange_rates` using strictly `NUMERIC(18,2)` / `NUMERIC(18,6)` | M2 | survey_1, survey_2 |
| 3 | ACID Storage Repositories & Crypto Helpers | `sqlx::PgPool` + `sqlx::migrate!()`, `FOR UPDATE` single-tx balance/split/transfer/batch repositories, idempotent `raw_ingestion_events`, starter Kakeibo categories (incl. `Biaya Admin Bank`), Argon2id & AES-256-GCM helpers, `db-schema.md` sync | M2 | survey_1, survey_2 |
| 4 | 2-Layer Deduplication Engine (FR-10) | Layer 1 exact `(account_id, provider_ref)` + Layer 2 deterministic SHA-256 `dedup_hash` (with same-day occurrence index) & `(account_id, amount, ±24h)` fuzzy match | M3 | survey_1, survey_3 |
| 5 | `BCA <-> ShopeePay` Internal Transfer Reconciliation (PRD 3.3) | Pair BCA ShopeePay VA outflow + ShopeePay inflow (`±30m` exact timestamps or same-day/±24h posting-date for date-only statements; `0` or `Rp1.000` fee -> `Biaya Admin Bank` expense); pair ShopeePay -> BCA exact match; SPayLater/CC repayment semantics | M3 | survey_1, survey_2, survey_3 |
| 6 | Priority-Ordered Deterministic `category_rules` Engine (FR-12) | Evaluate `keyword`/`regex` rules on `merchant`/`memo`/`any` by ascending priority; unmatched -> `needs_review`; safe regex validation | M3 | survey_1 |
| 7 | Split Validator, Closing-Day Cycle, Budget Burn-Rate & Multi-Currency FX (FR-02, FR-05, FR-13, FR-14) | Exact `Decimal` split sum validation, `closing_day` (1–31 clamped) period bounds, budget progress/burn-rate/safe-to-spend (no div-by-zero), `IDR`/`USD`/`JPY`/`SGD` -> `IDR` conversion | M3 | survey_1, survey_3 |
| 8 | KlikBCA CSV e-Statement Parser (`BcaStatementParser`) | Parse `sample-statement.csv` (unquoted Indonesian comma-decimals yielding 8 tokens), RFC-4180 quoted/international CSV, 5-col merged `Jumlah DB/CR`, headers/footers, `DD/MM/YYYY`/`DD/MM`/`PEND`, multi-line descriptions, `SHOPEEPAY VA`, `NeedsReview` fallback | M4 | survey_1, survey_2, survey_3 |
| 9 | myBCA/KlikBCA PDF e-Statement Parser (`BcaStatementParser`) | Pure-Rust (`lopdf` + `zeroize`) PDF text extraction & RAM-only password decryption (Tabungan/Giro & CC/Paylater), zero password persistence/logging, zero `f32`/`f64` | M4 | survey_1, survey_2, survey_3 |
| 10 | Synthetic Anonymized BCA Fixtures | Keep `sample-statement.csv`; add `klikbca-international.csv`, `malformed-rows.csv`, `synthetic-500-rows.csv`, `sample-estatement-unencrypted.pdf`, `sample-estatement-encrypted.pdf` | M4 | survey_1, survey_3 |
| 11 | Web Dashboard MVP (`apps/web/`) | Next.js App Router + TypeScript + Tailwind + Recharts + Vitest + ESLint + `tsc --noEmit` (`pnpm lint`/`test`); Auth/Settings, Dashboard + Custom Closing Day + Daily Spending Calendar + Charts, Accounts & Groups, Transactions & Decimal-Safe Split Editor + Create Rule + Export, Drag-and-Drop BCA CSV/PDF Import Preview (`Baru`/`Duplikat`/`Transfer Terdeteksi`/`Perlu Review`), Categories & Rules, Budgets | M5 | survey_1, survey_3 |
| 12 | Backend REST API (`mk-api`) | Axum router (`src/lib.rs` + `src/main.rs`), `/health`, Argon2id+JWT auth, CORS, secret-redacted tracing, full CRUD for accounts/groups/categories/rules/budgets/transactions/splits, `POST /api/ingest/statement` (dry-run preview + ACID commit `< 3s` for 500 rows), ingestion events list/reparse, thin `POST /api/ingest/notification` (`202 Accepted`), dashboard summary (`< 500ms`), daily calendar, asset snapshots + trigger, FX rates, CSV/JSON export | M6 | survey_1, survey_2, survey_3 |
| 13 | Background Worker (`mk-worker`) | Tokio runtime running scheduled daily `asset_snapshots` and pending `raw_ingestion_events` processing | M6 | survey_1, survey_2 |
| 14 | Outside-In Acceptance Tests (`tests/acceptance/`) | Wire `tests/acceptance/{bca_statement_import,bca_shopeepay_transfer,acid_ledger_rollback}.rs` via Cargo `[[test]]` in `mk-api`; verify against Docker PostgreSQL 16 | M6 | survey_1, survey_2, survey_3 |
| 15 | Opaque-Box E2E Test Suite (Tiers 1–4) | Requirement-driven opaque-box test suite in `tests/e2e/` covering all features (Tier 1 >=5/feature, Tier 2 >=5/feature, Tier 3 pairwise, Tier 4 real-world Indonesian personal finance scenarios); publishes `TEST_INFRA.md` and `TEST_READY.md` | E2E Track | survey_1, survey_3 |
| 16 | Final Milestone: E2E Tiers 1–4 Pass, Tier 5 Adversarial Hardening, CI & Docs | Pass 100% of E2E Tiers 1–4 sequentially, run Tier 5 white-box adversarial hardening loop, update `.github/workflows/ci.yml` (Node 22 + pnpm + Postgres 16) & `docs/` (`phase-1-core-ledger-bca.md`, `tech-debt-tracker.md`, `QUALITY_SCORE.md`, `db-schema.md`), pass `./scripts/check.sh` exit 0 | M7 | survey_1, survey_2, survey_3 |

## Milestones

| # | Name | Scope & Exclusive Write Paths | Dependencies | Status | Sub-Orch Conv ID |
|---|------|-------------------------------|--------------|--------|------------------|
| M1 | Foundation, Workspace Deps & Core Domain | `backend/Cargo.toml`, `backend/Cargo.lock`, `backend/crates/*/Cargo.toml` (dep wiring only), `backend/crates/domain/**`, `docs/generated/api-contract.md` | none | DONE (Iter 3 unanimous PASS; `./scripts/check.sh` exit 0) | `7066e7b1dba4478c7b3004442c043019` |
| M2 | Database Migrations & ACID Storage | `backend/migrations/**`, `backend/crates/storage/src/**`, `backend/crates/storage/tests/**`, `docs/generated/db-schema.md` | M1 | IN_PROGRESS | `256139ae75afb199aca38debf856f5ef` |
| M3 | Core Ledger, Dedup, Recon & Rules Engine | `backend/crates/ledger/src/**`, `backend/crates/ledger/tests/**` | M1 | DONE (Iter 2 unanimous PASS 5/5; 21/21 tests) | `a95fe2772b46627a1b1cdb7316df269a` |
| M4 | BCA CSV/PDF Parser & Synthetic Fixtures | `backend/crates/parsers/src/**`, `backend/crates/parsers/tests/**`, `fixtures/anonymized/bca/**` | M1 | DONE (Iter 2 unanimous PASS 5/5; 23/23 tests) | `cda922ac7e4eb6b1a138ed66933eecda` |
| M5 | Web Dashboard MVP | `apps/web/**` | M1 | DONE (Iter 2 unanimous PASS 5/5; 21/21 tests, build/lint ok) | `40d58fb79c39a50d3b3223c7519f5bf7` |
| M6 | Backend REST API, Worker & Acceptance Tests | `backend/crates/api/**`, `backend/crates/worker/**`, `tests/acceptance/**` | M2, M3, M4 | DONE (PR #2) | — |
| E2E | E2E Testing Track (Opaque-Box Suite Tiers 1–4) | `tests/e2e/**`, `TEST_INFRA.md`, `TEST_READY.md` | none (uses frozen Interface Contracts below) | DONE (`TEST_READY.md` published, 221 live tests + 6 self-tests) | `4dae5b0575e33be57114137691d6d9ec` |
| M7 | Final Milestone (E2E Tiers 1–4 + Tier 5 Hardening + CI + Docs) | Full repo integration fixes, `tests/e2e/tier5/**`, `.github/workflows/ci.yml`, `docs/exec-plans/active/phase-1-core-ledger-bca.md`, `docs/exec-plans/tech-debt-tracker.md`, `docs/QUALITY_SCORE.md`, `docs/generated/db-schema.md` | M5, M6, E2E (`TEST_READY.md`) | Tiers 1–4 passed (PR #2), Tier 5 pending | — |

See [Phase 1.5](docs/phase-1.5.md) for user-specific FX, private staging and recovery.

## Interface Contracts

### 1. Monetary & Serialization Contract (All Layers)
- **Rust (`mk-domain`)**: `Money { amount: Decimal, currency: Currency }` with `Currency ∈ { Idr, Usd, Jpy, Sgd }` (serialized as `"IDR"`, `"USD"`, `"JPY"`, `"SGD"`).
- **JSON**: ALL monetary fields and exchange rates serialize/deserialize as exact decimal strings (e.g., `"1250000.00"`, `"-100000.00"`, `"16000.000000"`). NEVER JSON floats.
- **SQL**: `NUMERIC(18,2)` for all balances, amounts, limits; `NUMERIC(18,6)` for `exchange_rates.rate_to_idr`.
- **Signed Balance Convention**: `income` adds `+amount`; `expense` adds `-amount`; `transfer` (`account_id` -> `counterparty_account_id`) adds `-amount` to source and `+amount` to counterparty. `net_worth_idr = SUM(account_idr_balance)`.

### 2. Layer 1 (`mk-domain`) ↔ Layer 2 (`mk-parsers`, `mk-ledger`, `mk-storage`)
- `AccountType`: `cash | bank | ewallet | credit_card | investment | loan` (snake_case JSON/SQL)
- `TransactionKind`: `income | expense | transfer`
- `IngestionSource`: `manual | receipt_ocr | statement_csv | statement_pdf | android_notification | email_imap`
- `ReconciliationStatus`: `unreconciled | reconciled | needs_review`
- `PreviewRowStatus`: `Baru | Duplikat | Transfer Terdeteksi | Perlu Review`
- `TimestampPrecision`: `ExactTimestamp | DateOnly`
- `RuleMatchType`: `keyword | regex`; `RuleTargetField`: `merchant | memo | any`
- `ParsedTransaction`: `{ occurred_at: DateTime<Utc>, posted_at: Option<DateTime<Utc>>, timestamp_precision: TimestampPrecision, amount: Money, kind: TransactionKind, merchant: Option<String>, memo: String, provider_ref: Option<String>, balance_after: Option<Decimal>, is_shopeepay_va: bool, source: IngestionSource }`
- `ParseOutcome`: `Parsed(ParsedTransaction) | NeedsReview { reason: String, raw_excerpt: String } | IgnoredPromo { reason: String }`
- `StatementParseResult`: `{ format: String, opening_balance: Option<Decimal>, closing_balance: Option<Decimal>, rows: Vec<StatementRowOutcome> }` where `StatementRowOutcome` carries `row_index: usize`, `raw_payload: String`, and `outcome: ParseOutcome`.
- `StatementParser` trait: `fn parse_csv(&self, input: &[u8]) -> Result<StatementParseResult, DomainError>` and `fn parse_pdf(&self, input: &[u8], password: Option<&str>) -> Result<StatementParseResult, DomainError>`.
- `DomainError`: `CurrencyMismatch`, `Overflow`, `InvalidFormat(String)`, `InvalidPassword(String)`, `Validation(String)`, `NotFound(String)`, `Conflict(String)`, `Unauthorized(String)`, `Internal(String)`.

### 3. Frozen HTTP REST API Contract (`mk-api` ↔ `apps/web` & `tests/e2e`)
Base URL: `http://127.0.0.1:8080` (configurable via `API_BIND_ADDR`).
Error envelope (all 4xx/5xx): `{ "error": { "code": "<SNAKE_CODE>", "message": "<safe human message>" } }`. Never expose passwords, tokens, or SQL errors.
Auth header on all `/api/*` routes (except `/api/auth/register`, `/api/auth/login`, `/health`): `Authorization: Bearer <jwt>`.

| Method & Path | Request | Response |
|---|---|---|
| `GET /health` | none | `200 { "status": "ok", "db": "ok" }` |
| `POST /api/auth/register` | `{ "email", "password", "default_currency"?, "closing_day"? }` | `201 { "token", "user": { "id", "email", "default_currency", "closing_day" } }` (seeds starter Indonesian Kakeibo categories incl. `Biaya Admin Bank`) |
| `POST /api/auth/login` | `{ "email", "password" }` | `200 { "token", "user" }` (`401` on bad credentials) |
| `GET /api/me` | — | `200 { "user" }` |
| `PATCH /api/me` | `{ "default_currency"?, "closing_day"? }` (1..=31) | `200 { "user" }` |
| `GET /api/account-groups` | — | `200 { "groups": [{ "id", "name", "created_at" }] }` |
| `POST /api/account-groups` | `{ "name" }` | `201 { "group" }` |
| `PATCH /api/account-groups/:id` | `{ "name" }` | `200 { "group" }` |
| `DELETE /api/account-groups/:id` | — | `204` |
| `GET /api/accounts` | `?group_id=&account_type=` | `200 { "accounts": [{ "id", "group_id", "name", "account_type", "currency", "balance", "idr_balance", "institution" }] }` |
| `POST /api/accounts` | `{ "name", "account_type", "currency", "initial_balance"?, "group_id"?, "institution"? }` | `201 { "account" }` |
| `PATCH /api/accounts/:id` | `{ "name"?, "group_id"?, "institution"? }` | `200 { "account" }` |
| `DELETE /api/accounts/:id` | — | `204` |
| `GET /api/categories` | `?direction=` | `200 { "categories": [{ "id", "parent_id", "name", "direction" }] }` |
| `POST /api/categories` | `{ "name", "direction", "parent_id"? }` (max 2 levels) | `201 { "category" }` |
| `PATCH /api/categories/:id` | `{ "name"?, "parent_id"? }` | `200 { "category" }` |
| `DELETE /api/categories/:id` | — | `204` |
| `GET /api/category-rules` | — | `200 { "rules": [{ "id", "category_id", "priority", "match_type", "pattern", "field", "is_active" }] }` |
| `POST /api/category-rules` | `{ "category_id", "priority"?, "match_type", "pattern", "field"?, "is_active"? }` (`400` invalid regex) | `201 { "rule" }` |
| `PATCH /api/category-rules/:id` | partial fields | `200 { "rule" }` |
| `DELETE /api/category-rules/:id` | — | `204` |
| `POST /api/category-rules/apply` | `{ "only_uncategorized"?: true }` | `200 { "updated_count": N }` |
| `GET /api/transactions` | `?account_id=&group_id=&category_id=&kind=&reconciliation_status=&from=&to=&search=&page=&per_page=` | `200 { "transactions": [...], "total": N, "page": P, "per_page": S }` (each tx includes `splits[]`) |
| `POST /api/transactions` | `{ "account_id", "counterparty_account_id"?, "category_id"?, "kind", "amount", "currency"?, "occurred_at", "posted_at"?, "merchant"?, "memo"?, "provider_ref"?, "splits"?: [{ "category_id", "amount", "memo"? }] }` | `201 { "transaction", "reconciled_transfer"?: bool, "admin_fee_transaction"?: ... }` (ACID; `400` if split sum mismatch) |
| `GET /api/transactions/:id` | — | `200 { "transaction" }` |
| `PATCH /api/transactions/:id` | partial fields + optional `splits` | `200 { "transaction" }` (ACID balance recalc) |
| `DELETE /api/transactions/:id` | — | `204` (ACID balance reversal) |
| `POST /api/ingest/statement` | `multipart/form-data`: `file` (CSV or PDF), `account_id`, `password`? (RAM-only), `commit` (`"false"` default preview \| `"true"` ACID commit) | `200` (preview) / `201` (commit): `{ "format": "bca_csv"\|"bca_pdf", "committed": bool, "summary": { "total", "baru", "duplikat", "transfer_terdeteksi", "perlu_review" }, "rows": [{ "row_index", "status": "Baru"\|"Duplikat"\|"Transfer Terdeteksi"\|"Perlu Review", "transaction"?, "matched_existing_id"?, "transfer_candidate"?, "suggested_category_id"?, "admin_fee"?, "error_reason?" }], "account_balance": "..." }` |
| `POST /api/ingest/notification` | `{ "package_name", "title", "text", "received_at" }` | `202 { "event_id", "status": "pending" }` (`403` non-allowlisted package) |
| `GET /api/ingestion-events` | `?status=needs_review` | `200 { "events": [...] }` |
| `POST /api/ingestion-events/:id/reparse` | `{}` | `200 { "event", "transaction"? }` |
| `GET /api/dashboard/summary` | `?month=YYYY-MM&group_id=` | `200 { "period": { "start", "end", "closing_day" }, "total_income", "total_expense", "net_cashflow", "net_worth_idr", "safe_to_spend_daily", "category_breakdown": [...], "account_balances": [...] }` |
| `GET /api/dashboard/calendar` | `?month=YYYY-MM&group_id=` | `200 { "period": { "start", "end" }, "days": [{ "date", "income", "expense", "net", "transaction_count" }] }` |
| `GET /api/budgets` | `?month=YYYY-MM` | `200 { "period": { "start", "end" }, "budgets": [{ "id", "category_id", "category_name", "amount_limit", "spent", "remaining", "usage_pct", "safe_to_spend_daily", "projected_end_of_month" }] }` |
| `POST /api/budgets` | `{ "category_id"?, "amount_limit", "currency"? }` | `201 { "budget" }` |
| `PATCH /api/budgets/:id` | `{ "amount_limit" }` | `200 { "budget" }` |
| `DELETE /api/budgets/:id` | — | `204` |
| `GET /api/snapshots` | `?range=1M\|3M\|6M\|1Y\|ALL&group_id=` | `200 { "series": [{ "date", "net_worth_idr", "by_account": [...] }], "allocation": [{ "account_type", "idr_balance", "share_pct" }] }` |
| `POST /api/snapshots/trigger` | `{ "snapshot_date"? }` | `201 { "snapshot_date", "count", "net_worth_idr" }` |
| `GET /api/exchange-rates` | — | `200 { "rates": [{ "currency", "rate_to_idr", "updated_at" }] }` |
| `PUT /api/exchange-rates` | `{ "currency", "rate_to_idr" }` | `200 { "rate" }` |
| `GET /api/export` | `?format=csv\|json&from=&to=&account_id=&group_id=` | `200` (`text/csv` or `application/json` download) |

### 4. Web Routes Contract (`apps/web`, base `http://localhost:3000`)
- `/login`, `/register` — Auth screens
- `/` — Dashboard Overview (account group filter, net worth, monthly cashflow, safe-to-spend, daily calendar, charts)
- `/accounts` — Accounts & Account Groups management
- `/transactions` — Transactions table, manual entry, decimal-safe split editor, create rule from correction, CSV/JSON export
- `/import` — BCA e-Statement drag-and-drop CSV/PDF uploader + transient password + dry-run Import Preview (`Baru`, `Duplikat`, `Transfer Terdeteksi`, `Perlu Review`) + commit
- `/rules` — 2-level Categories & Priority-ordered Category Rules editor
- `/budgets` — Monthly Budgets, burn rate & safe-to-spend
- `/settings` — User profile (`closing_day`, `default_currency`) & FX rates
