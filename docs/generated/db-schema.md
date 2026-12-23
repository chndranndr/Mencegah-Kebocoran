# Core Database Schema Specification

> Keep this file synchronized with `backend/migrations/`. All monetary columns must use `NUMERIC(18,2)` (never `FLOAT`, `REAL`, or `DOUBLE PRECISION`).

## Core Tables (PRD v1.2 — Section 7)

### Identity & Shared Board
- `users`: user credentials (`Argon2id` password hash), default currency (`IDR`), custom monthly closing day (e.g., payday), encrypted IMAP config reference.
- `shared_boards`: invitation-based household/partner boards (Phase 4+).
- `shared_board_accounts`: selective per-account visibility mapping into a `shared_board` (private accounts stay hidden).

### Accounts & Assets
- `account_groups`: custom user-defined groups (e.g., *Operasional Harian*, *Dana Darurat*, *Investasi*).
- `accounts`: `cash`, `bank` (BCA), `ewallet` (ShopeePay Saldo), `credit_card` (Kartu Kredit BCA / SPayLater), `investment`, `loan`; currency (`IDR`, `USD`, `JPY`, `SGD`), cached balance (`NUMERIC(18,2)`), optional `group_id`.
- `asset_snapshots`: daily automated snapshots of per-account balances and IDR-converted net worth for 1M/3M/6M/1Y/All trend charts.

### Categorization & Budgeting
- `categories`: 2-level hierarchy (`parent_id` nullable for main category -> subcategory), transaction direction (`income` / `expense`).
- `category_rules`: priority-ordered deterministic rules (`keyword` / `regex` matching merchant & BCA/ShopeePay mutation memo) mapping to `category_id`.
- `budgets`: monthly limits per category (and overall total) aligned with the user's custom closing day.

### Ledger & Data Ingestion
- `raw_ingestion_events`: lossless raw payload archive (Android notification JSON, email snippet/headers, CSV/PDF row, OCR response), provider key, parse status (`pending`, `parsed`, `needs_review`, `ignored_promo`), and `re-parse` metadata. Never stores PDF passwords.
- `transactions`: core ledger entries (`income`, `expense`, `transfer`), `account_id`, optional `counterparty_account_id`, `amount NUMERIC(18,2)`, `currency`, `idr_amount NUMERIC(18,2)`, `occurred_at`, `posted_at`, `merchant`, `memo`, `provider_ref`, `dedup_hash`, `reconciliation_status` (`unreconciled`, `reconciled`, `needs_review`), `source_event_id`.
- `transaction_splits`: multi-category splits linked to a parent `transaction_id` whose `SUM(amount)` equals the parent transaction amount inside the same ACID transaction.

### Investments (Phase 3)
- `investment_holdings`: asset symbol/name, asset class (stock, mutual fund, bond, crypto), `units NUMERIC(18,8)`, `avg_buy_price NUMERIC(18,2)`, linked `account_id`.
- `investment_prices`: periodic/manual market prices (`NUMERIC(18,2)`) for unrealized P&L and day-over-day change.

### Alerts & Audit (Phase 4)
- `alert_rules`: thresholds for large transactions, budget breach (80% / 100%), low balance before autodebit, and Kartu Kredit BCA / SPayLater due dates.
- `notifications_log`: delivery log and deduplication record for sent smart alerts.
