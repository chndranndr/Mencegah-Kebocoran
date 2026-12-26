# Phase 1 Execution Plan: Core Ledger, BCA Import & Web MVP

**Status:** Merged in [PR #2](https://github.com/chndranndr/Mencegah-Kebocoran/pull/2). [Main CI passed](https://github.com/chndranndr/Mencegah-Kebocoran/actions/runs/51876735979). See [Phase 1.5](../../phase-1.5.md).
**Source PRD:** [../../product-specs/prd.md](../../product-specs/prd.md) (Section 9 — Fase 1)

## Goal & Definition of Done

Deliver a self-hostable MVP where a user can sign in, manage Bank BCA, ShopeePay (Saldo + SPayLater), Kartu Kredit BCA, and Cash accounts, import a 1-month BCA CSV/PDF e-Statement (`< 500` rows in `< 3s`) with dry-run preview and duplicate/transfer detection, categorize transactions via `category_rules`, view daily calendar & monthly budget burn rate, track daily asset snapshots, and export CSV/JSON.

## Workstreams (Parallelizable Across Agent Sessions)

1. **Database & Storage (`backend/migrations/`, `backend/crates/storage`)**
   - Add `sqlx` PostgreSQL migrations matching [../../generated/db-schema.md](../../generated/db-schema.md) for Phase 1 tables (`users`, `accounts`, `account_groups`, `asset_snapshots`, `categories`, `category_rules`, `budgets`, `transactions`, `transaction_splits`, `raw_ingestion_events`).
   - Implement ACID repositories for account balance updates, transaction + split creation, and idempotent `raw_ingestion_events` writes.

2. **Core Domain & Ledger Engine (`backend/crates/domain`, `backend/crates/ledger`)**
   - Wire `rust_decimal::Decimal` (`Money`), multi-currency conversion to `IDR`, and `TransactionParser` trait.
   - Implement 2-layer deduplication (provider ref + `dedup_hash` / `(account_id, amount, ±24h)` fuzzy match).
   - Implement `BCA <-> ShopeePay` internal transfer reconciliation (`±30m` window, optional Rp1.000 admin fee) and priority-based `category_rules` matching.

3. **BCA e-Statement Parser (`backend/crates/parsers`, `fixtures/anonymized/bca/`)**
   - Implement `BcaStatementParser` for KlikBCA CSV and myBCA/KlikBCA PDF e-Statements (including RAM-only password decryption).
   - Handle multi-line descriptions (`TRSF E-BANKING DB`, `QRIS`, `BI-FAST`, `DEBIT CARD`, `BUNGA`, `BIAYA ADM`), `DB`/`CR` signs, and both `1.250.000,00` and `1,250,000.00` number formats.

4. **Backend REST API (`backend/crates/api`)**
   - Auth (`Argon2id` + JWT), account/group/category/rule/budget/transaction CRUD, `POST /api/ingest/statement` (preview + commit), dashboard summary (custom closing day), daily calendar, daily snapshot job trigger, and CSV/JSON export.

5. **Web Dashboard MVP (`apps/web/`)**
   - Scaffold Next.js (TypeScript) + Tailwind CSS + ECharts/Recharts.
   - Pages: Auth, Dashboard (cashflow, net worth, safe-to-spend, daily calendar), Transactions & Split editor, BCA e-Statement drag-and-drop Import Preview (`Baru`, `Duplikat`, `Transfer Terdeteksi`, `Perlu Review`), Category Rules editor, Budgets, and CSV/JSON Export.

## Acceptance Criteria (`tests/acceptance/`)

Write and review these tests before implementing the corresponding vertical slice:
- `bca_statement_import`: 500-row synthetic BCA statement imports in `< 3s`, balances reconcile exactly (`NUMERIC(18,2)`), and re-importing produces zero duplicates.
- `bca_shopeepay_transfer`: Outgoing BCA VA ShopeePay + incoming ShopeePay credit within 30 minutes (with/without Rp1.000 fee) becomes one `transfer` + optional `Biaya Admin Bank` expense without inflating total expenses.
- `acid_ledger_rollback`: A failing split transaction leaves account balances unchanged.

## Progress Snapshot (2026-12-25)

| Milestone | Scope | Status | Verification Summary |
| :--- | :--- | :--- | :--- |
| **M1: Core Domain & API Contract** | `backend/Cargo.toml`, `mk-domain`, `docs/generated/api-contract.md` | **Done** | Passed Gate 3 (5/5 verifiers). `Money` migrated to `rust_decimal::Decimal` (`TD-001` resolved). 12/12 `mk-domain` unit tests pass. |
| **M2: Database Migrations & ACID Storage** | `backend/migrations/202612240001_init_core_ledger.sql`, `mk-storage` | **CI verified** | All 3 unit tests + 15/15 PostgreSQL integration tests pass in `./scripts/check.sh` (including deadlock-free opposite transfers, ACID split rollback, tenant isolation, and signed ledger CRUD). Reverified with PostgreSQL and live HTTP tests in CI. |
| **M3: Core Ledger, Dedup, Recon & Rules** | `mk-ledger` | **Done** | Passed Gate 2 (5/5 verifiers). 21/21 integration tests pass (14 dedup/reconcile + 7 rules/splits/period/budget/FX/balance). |
| **M4: BCA CSV/PDF Parser & Fixtures** | `mk-parsers`, `fixtures/anonymized/bca/` | **Done** | Passed Gate 2 (5/5 verifiers). 23/23 tests pass (2 unit + 11 CSV + 7 PDF incl. RAM-only encrypted PDF + 3 number/ShopeePay regression). |
| **M5: Web Dashboard MVP** | `apps/web/` | **CI verified** | Next.js + Tailwind + Recharts + Vitest scaffolded (`TD-002` resolved). `tsc --noEmit && eslint .` and 21/21 Vitest tests pass. Reverified with PostgreSQL and live HTTP tests in CI. |
| **M6: REST API, Worker & Acceptance Tests** | `mk-api`, `mk-worker`, `tests/acceptance/` | **CI verified** | Axum routes, JWT auth, PostgreSQL repositories, ingestion, daily snapshots and financial acceptance tests implemented. |
| **M7: Full Integration & E2E Run** | `tests/e2e/` (221 live tests Tiers 1–4) | **CI verified** | CI starts the API, worker and Next.js and runs the live suite after canonical and acceptance checks. |

## Decision Log

| Date | Decision | Rationale |
| :--- | :--- | :--- |
| 2026-12-24 | Initialized agent-first harness and layered Rust workspace before adding external crates | Keeps `./scripts/check.sh` fast and green from commit 1 while enforcing architecture and financial invariants early. |
| 2026-12-25 | Checkpoint commit after M1/M3/M4 passed gates and `./scripts/check.sh` went green across backend + web | Persists verified progress (M1–M5 code + `TEST_READY.md` E2E suite) before resuming M2/M5 final gates and M6–M7 implementation. |
| 2026-12-25 | Verified API, worker, web and PostgreSQL in [CI](https://github.com/chndranndr/Mencegah-Kebocoran/actions/runs/51788366280) | 221/221 live cases, 6/6 harness tests and all acceptance checks passed. The 500-row synthetic commit took 709 ms. Re-import preserved the exact balance. |

See the [local setup and verification guide](../../phase-1-local.md) for a reproducible development environment.
