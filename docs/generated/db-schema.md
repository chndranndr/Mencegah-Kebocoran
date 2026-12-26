# Core Database Schema Specification

> Synchronized with [202612240001_init_core_ledger.sql](../../backend/migrations/202612240001_init_core_ledger.sql) and [user rates](../../backend/migrations/202612260001_user_exchange_rates.sql). All monetary columns use `NUMERIC(18,2)` and FX exchange rates use `NUMERIC(18,6)`. Never use `FLOAT`, `REAL`, or `DOUBLE PRECISION` in SQL migrations.

Related documents:
- Frozen REST API contract: [api-contract.md](api-contract.md)
- Product requirements (PRD v1.2): [prd.md](../product-specs/prd.md)
- Security & privacy controls: [SECURITY.md](../SECURITY.md)
- Reliability & ACID SLOs: [RELIABILITY.md](../RELIABILITY.md)
- Migrations directory: [backend/migrations/](../../backend/migrations/)

## Phase 1 Core Tables (Implemented)

All tables use UUID primary keys generated via PostgreSQL 16 built-in `gen_random_uuid()`, UTC `TIMESTAMPTZ` timestamps, and strict `CHECK` constraints matching `mk-domain` canonical string enums.

### Shared Triggers
- `set_updated_at()`: keeps `updated_at = now()` on `BEFORE UPDATE` for `users`, `accounts`, `budgets`, `raw_ingestion_events`, `transactions`, and `exchange_rates`.
- `enforce_category_hierarchy()`: enforces strict 2-level Kakeibo categories, same-user parent ownership, matching `direction` (`income` / `expense`), and prevents moving a parent that already has subcategories under another parent (raises SQLSTATE `23514`).

### 1. `users`
- `id UUID PRIMARY KEY DEFAULT gen_random_uuid()`
- `email TEXT NOT NULL CHECK (btrim(email) <> '')` — unique case-insensitive index `uq_users_email_lower (lower(btrim(email)))`
- `password_hash TEXT NOT NULL CHECK (btrim(password_hash) <> '')` — Argon2id PHC hash (never serialized in API responses)
- `default_currency TEXT NOT NULL DEFAULT 'IDR'` (`'IDR' | 'USD' | 'JPY' | 'SGD'`)
- `closing_day SMALLINT NOT NULL DEFAULT 1 CHECK (closing_day BETWEEN 1 AND 31)`
- `imap_config_encrypted BYTEA` — optional AES-256-GCM encrypted credential payload
- `created_at TIMESTAMPTZ NOT NULL`, `updated_at TIMESTAMPTZ NOT NULL`

### 2. `account_groups`
- `id UUID PRIMARY KEY`, `user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE`
- `name TEXT NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 100)`
- `created_at TIMESTAMPTZ NOT NULL`
- Indexes: `uq_account_groups_user_name (user_id, lower(btrim(name)))`, `idx_account_groups_user_created`

### 3. `accounts`
- `id UUID PRIMARY KEY`, `user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE`
- `group_id UUID REFERENCES account_groups(id) ON DELETE SET NULL`
- `name TEXT NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 120)`
- `account_type TEXT NOT NULL` (`'cash' | 'bank' | 'ewallet' | 'credit_card' | 'investment' | 'loan'`)
- `currency TEXT NOT NULL DEFAULT 'IDR'` (`'IDR' | 'USD' | 'JPY' | 'SGD'`)
- `balance NUMERIC(18,2) NOT NULL DEFAULT 0.00` — signed cached balance (negative allowed for `credit_card` / `loan` liabilities)
- `institution TEXT`, `created_at TIMESTAMPTZ NOT NULL`, `updated_at TIMESTAMPTZ NOT NULL`
- Indexes: `idx_accounts_user`, `idx_accounts_user_group` (partial), `idx_accounts_user_type`

### 4. `asset_snapshots`
- `id UUID PRIMARY KEY`, `user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE`
- `account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE`
- `snapshot_date DATE NOT NULL`
- `balance NUMERIC(18,2) NOT NULL`, `currency TEXT NOT NULL`, `idr_balance NUMERIC(18,2) NOT NULL`
- `created_at TIMESTAMPTZ NOT NULL`
- Constraints/Indexes: `uq_asset_snapshots_account_date UNIQUE (account_id, snapshot_date)`, `idx_asset_snapshots_user_date (user_id, snapshot_date ASC)`

### 5. `categories`
- `id UUID PRIMARY KEY`, `user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE`
- `parent_id UUID REFERENCES categories(id) ON DELETE SET NULL` (no self-parent via `chk_categories_no_self_parent`)
- `name TEXT NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 100)`
- `direction TEXT NOT NULL CHECK (direction IN ('income', 'expense'))`
- `created_at TIMESTAMPTZ NOT NULL`
- Indexes: `uq_categories_root_name` (partial `WHERE parent_id IS NULL`), `uq_categories_child_name` (partial `WHERE parent_id IS NOT NULL`), `idx_categories_user_direction`, `idx_categories_parent` (partial)
- Trigger: `trg_categories_hierarchy`
- Seeded atomically on user registration: 2-level Indonesian Kakeibo expense categories (including `Biaya Admin Bank`) and 3 income categories.

### 6. `category_rules`
- `id UUID PRIMARY KEY`, `user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE`
- `category_id UUID NOT NULL REFERENCES categories(id) ON DELETE CASCADE`
- `priority INTEGER NOT NULL DEFAULT 100 CHECK (priority >= 0)` (lower = higher priority)
- `match_type TEXT NOT NULL CHECK (match_type IN ('keyword', 'regex'))`
- `pattern TEXT NOT NULL CHECK (char_length(pattern) BETWEEN 1 AND 256)`
- `field TEXT NOT NULL DEFAULT 'any' CHECK (field IN ('merchant', 'memo', 'any'))`
- `is_active BOOLEAN NOT NULL DEFAULT TRUE`, `created_at TIMESTAMPTZ NOT NULL`
- Indexes: `idx_category_rules_user_priority`, `idx_category_rules_user_active` (partial `WHERE is_active = TRUE`)

### 7. `budgets`
- `id UUID PRIMARY KEY`, `user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE`
- `category_id UUID REFERENCES categories(id) ON DELETE CASCADE` (`NULL` = overall monthly budget)
- `amount_limit NUMERIC(18,2) NOT NULL CHECK (amount_limit > 0)`
- `currency TEXT NOT NULL DEFAULT 'IDR'` (`'IDR' | 'USD' | 'JPY' | 'SGD'`)
- `created_at TIMESTAMPTZ NOT NULL`, `updated_at TIMESTAMPTZ NOT NULL`
- Indexes: `uq_budgets_user_overall` (partial `WHERE category_id IS NULL`), `uq_budgets_user_category` (partial `WHERE category_id IS NOT NULL`), `idx_budgets_user`

### 8. `raw_ingestion_events`
- `id UUID PRIMARY KEY`, `user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE`
- `account_id UUID REFERENCES accounts(id) ON DELETE SET NULL`
- `provider_key TEXT NOT NULL CHECK (btrim(provider_key) <> '')`
- `source TEXT NOT NULL` (`'manual' | 'receipt_ocr' | 'statement_csv' | 'statement_pdf' | 'android_notification' | 'email_imap'`)
- `payload_hash TEXT NOT NULL CHECK (btrim(payload_hash) <> '')`
- `raw_payload TEXT NOT NULL` (lossless archive; never stores PDF passwords)
- `parse_status TEXT NOT NULL DEFAULT 'pending'` (`'pending' | 'parsed' | 'needs_review' | 'ignored_promo'`)
- `parse_error TEXT`, `reparse_count INTEGER NOT NULL DEFAULT 0 CHECK (reparse_count >= 0)`
- `created_at TIMESTAMPTZ NOT NULL`, `updated_at TIMESTAMPTZ NOT NULL`
- Indexes: `uq_raw_ingestion_events_idempotency (user_id, provider_key, payload_hash)`, `idx_raw_ingestion_events_user_status`, `idx_raw_ingestion_events_pending` (partial `WHERE parse_status = 'pending'`)

### 9. `transactions`
- `id UUID PRIMARY KEY`, `user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE`
- `account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT`
- `counterparty_account_id UUID REFERENCES accounts(id) ON DELETE RESTRICT`
- `category_id UUID REFERENCES categories(id) ON DELETE SET NULL`
- `kind TEXT NOT NULL CHECK (kind IN ('income', 'expense', 'transfer'))`
- `amount NUMERIC(18,2) NOT NULL CHECK (amount > 0)`
- `currency TEXT NOT NULL`, `idr_amount NUMERIC(18,2) NOT NULL CHECK (idr_amount > 0)`
- `occurred_at TIMESTAMPTZ NOT NULL`, `posted_at TIMESTAMPTZ`
- `merchant TEXT`, `memo TEXT NOT NULL DEFAULT ''`
- `provider_ref TEXT`, `dedup_hash TEXT`
- `reconciliation_status TEXT NOT NULL DEFAULT 'unreconciled'` (`'unreconciled' | 'reconciled' | 'needs_review'`)
- `source_event_id UUID REFERENCES raw_ingestion_events(id) ON DELETE SET NULL`
- `created_at TIMESTAMPTZ NOT NULL`, `updated_at TIMESTAMPTZ NOT NULL`
- Constraint: `chk_transactions_transfer_counterparty` ensures `transfer` has a distinct `counterparty_account_id`, and non-transfers have `counterparty_account_id IS NULL`.
- Indexes: `uq_transactions_account_provider_ref` (partial `WHERE provider_ref IS NOT NULL`), `idx_transactions_account_dedup_hash`, `idx_transactions_user_occurred`, `idx_transactions_account_occurred`, `idx_transactions_counterparty_occurred`, `idx_transactions_user_kind_occurred`, `idx_transactions_user_category`, `idx_transactions_user_recon`

### 10. `transaction_splits`
- `id UUID PRIMARY KEY`, `transaction_id UUID NOT NULL REFERENCES transactions(id) ON DELETE CASCADE`
- `category_id UUID NOT NULL REFERENCES categories(id) ON DELETE RESTRICT`
- `amount NUMERIC(18,2) NOT NULL CHECK (amount > 0)`, `memo TEXT`
- `created_at TIMESTAMPTZ NOT NULL`
- Indexes: `idx_transaction_splits_tx`, `idx_transaction_splits_category`
- ACID invariant: `SUM(amount)` for a transaction's splits must equal parent `transactions.amount`, enforced inside the same PostgreSQL transaction by `mk-storage`.

### 11. `exchange_rates`
- `currency TEXT PRIMARY KEY CHECK (currency IN ('IDR', 'USD', 'JPY', 'SGD'))`
- `rate_to_idr NUMERIC(18,6) NOT NULL CHECK (rate_to_idr > 0)`
- `updated_at TIMESTAMPTZ NOT NULL`
- Constraint: `chk_exchange_rates_idr_unity` (`currency <> 'IDR' OR rate_to_idr = 1.000000`)
- Seeded defaults: `IDR = 1.000000`, `USD = 16000.000000`, `JPY = 105.000000`, `SGD = 11800.000000`.

### 12. `user_exchange_rates`
- Primary key `(user_id, currency)` references users (cascade on delete) and default exchange rates respectively.
- Positive `NUMERIC(18,6)` with IDR fixed at one. A trigger refreshes `updated_at`.
- Missing overrides use the last installation-wide rate for that currency. The API only writes overrides.

## Planned Future Tables (Not Yet Migrated)

### Investments (Phase 3)
- `investment_holdings`: asset symbol/name, asset class (stock, mutual fund, bond, crypto), `units NUMERIC(18,8)`, `avg_buy_price NUMERIC(18,2)`, linked `account_id`.
- `investment_prices`: periodic/manual market prices (`NUMERIC(18,2)`) for unrealized P&L and day-over-day change.

### Shared Boards, Alerts & Audit (Phase 4)
- `shared_boards`: invitation-based household/partner boards.
- `shared_board_accounts`: selective per-account visibility mapping into a `shared_board` (private accounts stay hidden).
- `alert_rules`: thresholds for large transactions, budget breach (80% / 100%), low balance before autodebit, and Kartu Kredit BCA / SPayLater due dates.
- `notifications_log`: delivery log and deduplication record for sent smart alerts.
