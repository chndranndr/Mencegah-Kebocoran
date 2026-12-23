# Phase 1 Execution Plan: Core Ledger, BCA Import & Web MVP

**Status:** Active  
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

## Decision Log

| Date | Decision | Rationale |
| :--- | :--- | :--- |
| 2026-12-24 | Initialized agent-first harness and layered Rust workspace before adding external crates | Keeps `./scripts/check.sh` fast and green from commit 1 while enforcing architecture and financial invariants early. |
