-- Phase 1 Core Ledger Schema for Mencegah Kebocoran
-- Append-only migration: all monetary values use NUMERIC(18,2) and FX rates use NUMERIC(18,6).

CREATE OR REPLACE FUNCTION set_updated_at()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = now();
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION enforce_category_hierarchy()
RETURNS TRIGGER AS $$
DECLARE
    v_parent_user_id UUID;
    v_parent_parent_id UUID;
    v_parent_direction TEXT;
BEGIN
    IF NEW.parent_id IS NOT NULL THEN
        SELECT user_id, parent_id, direction
          INTO v_parent_user_id, v_parent_parent_id, v_parent_direction
          FROM categories
         WHERE id = NEW.parent_id;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'parent category % does not exist', NEW.parent_id
                USING ERRCODE = '23503';
        END IF;

        IF v_parent_user_id <> NEW.user_id THEN
            RAISE EXCEPTION 'parent category must belong to the same user'
                USING ERRCODE = '23514';
        END IF;

        IF v_parent_parent_id IS NOT NULL THEN
            RAISE EXCEPTION 'category hierarchy cannot exceed 2 levels'
                USING ERRCODE = '23514';
        END IF;

        IF v_parent_direction <> NEW.direction THEN
            RAISE EXCEPTION 'subcategory direction must match parent category direction'
                USING ERRCODE = '23514';
        END IF;

        IF TG_OP = 'UPDATE' AND EXISTS (
            SELECT 1 FROM categories WHERE parent_id = NEW.id
        ) THEN
            RAISE EXCEPTION 'cannot move a parent category with existing subcategories under another parent'
                USING ERRCODE = '23514';
        END IF;
    END IF;

    IF TG_OP = 'UPDATE' AND NEW.direction <> OLD.direction AND EXISTS (
        SELECT 1 FROM categories WHERE parent_id = NEW.id
    ) THEN
        RAISE EXCEPTION 'cannot change direction of a parent category with existing subcategories'
            USING ERRCODE = '23514';
    END IF;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- 1. users
CREATE TABLE users (
    id                    UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
    email                 TEXT        NOT NULL CHECK (btrim(email) <> ''),
    password_hash         TEXT        NOT NULL CHECK (btrim(password_hash) <> ''),
    default_currency      TEXT        NOT NULL DEFAULT 'IDR'
                                      CHECK (default_currency IN ('IDR', 'USD', 'JPY', 'SGD')),
    closing_day           SMALLINT    NOT NULL DEFAULT 1
                                      CHECK (closing_day BETWEEN 1 AND 31),
    imap_config_encrypted BYTEA,
    created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX uq_users_email_lower ON users (lower(btrim(email)));

CREATE TRIGGER trg_users_updated_at
    BEFORE UPDATE ON users
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- 2. account_groups
CREATE TABLE account_groups (
    id         UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id    UUID        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name       TEXT        NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 100),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX uq_account_groups_user_name
    ON account_groups (user_id, lower(btrim(name)));

CREATE INDEX idx_account_groups_user_created
    ON account_groups (user_id, created_at ASC, name ASC);

-- 3. accounts
CREATE TABLE accounts (
    id           UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id      UUID          NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    group_id     UUID          REFERENCES account_groups(id) ON DELETE SET NULL,
    name         TEXT          NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 120),
    account_type TEXT          NOT NULL
                               CHECK (account_type IN ('cash', 'bank', 'ewallet', 'credit_card', 'investment', 'loan')),
    currency     TEXT          NOT NULL DEFAULT 'IDR'
                               CHECK (currency IN ('IDR', 'USD', 'JPY', 'SGD')),
    balance      NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    institution  TEXT,
    created_at   TIMESTAMPTZ   NOT NULL DEFAULT now(),
    updated_at   TIMESTAMPTZ   NOT NULL DEFAULT now()
);

CREATE INDEX idx_accounts_user ON accounts (user_id);
CREATE INDEX idx_accounts_user_group ON accounts (user_id, group_id) WHERE group_id IS NOT NULL;
CREATE INDEX idx_accounts_user_type ON accounts (user_id, account_type);

CREATE TRIGGER trg_accounts_updated_at
    BEFORE UPDATE ON accounts
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- 4. asset_snapshots
CREATE TABLE asset_snapshots (
    id            UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id       UUID          NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    account_id    UUID          NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    snapshot_date DATE          NOT NULL,
    balance       NUMERIC(18,2) NOT NULL,
    currency      TEXT          NOT NULL CHECK (currency IN ('IDR', 'USD', 'JPY', 'SGD')),
    idr_balance   NUMERIC(18,2) NOT NULL,
    created_at    TIMESTAMPTZ   NOT NULL DEFAULT now(),
    CONSTRAINT uq_asset_snapshots_account_date UNIQUE (account_id, snapshot_date)
);

CREATE INDEX idx_asset_snapshots_user_date
    ON asset_snapshots (user_id, snapshot_date ASC);

-- 5. categories
CREATE TABLE categories (
    id         UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id    UUID        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    parent_id  UUID        REFERENCES categories(id) ON DELETE SET NULL,
    name       TEXT        NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 100),
    direction  TEXT        NOT NULL CHECK (direction IN ('income', 'expense')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT chk_categories_no_self_parent CHECK (parent_id IS NULL OR parent_id <> id)
);

CREATE UNIQUE INDEX uq_categories_root_name
    ON categories (user_id, direction, lower(btrim(name)))
    WHERE parent_id IS NULL;

CREATE UNIQUE INDEX uq_categories_child_name
    ON categories (user_id, parent_id, lower(btrim(name)))
    WHERE parent_id IS NOT NULL;

CREATE INDEX idx_categories_user_direction ON categories (user_id, direction);
CREATE INDEX idx_categories_parent ON categories (parent_id) WHERE parent_id IS NOT NULL;

CREATE TRIGGER trg_categories_hierarchy
    BEFORE INSERT OR UPDATE ON categories
    FOR EACH ROW EXECUTE FUNCTION enforce_category_hierarchy();

-- 6. category_rules
CREATE TABLE category_rules (
    id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id     UUID        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    category_id UUID        NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
    priority    INTEGER     NOT NULL DEFAULT 100 CHECK (priority >= 0),
    match_type  TEXT        NOT NULL CHECK (match_type IN ('keyword', 'regex')),
    pattern     TEXT        NOT NULL CHECK (char_length(pattern) BETWEEN 1 AND 256),
    field       TEXT        NOT NULL DEFAULT 'any' CHECK (field IN ('merchant', 'memo', 'any')),
    is_active   BOOLEAN     NOT NULL DEFAULT TRUE,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_category_rules_user_priority
    ON category_rules (user_id, priority ASC, created_at ASC);

CREATE INDEX idx_category_rules_user_active
    ON category_rules (user_id, priority ASC, created_at ASC)
    WHERE is_active = TRUE;

-- 7. budgets
CREATE TABLE budgets (
    id           UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id      UUID          NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    category_id  UUID          REFERENCES categories(id) ON DELETE CASCADE,
    amount_limit NUMERIC(18,2) NOT NULL CHECK (amount_limit > 0),
    currency     TEXT          NOT NULL DEFAULT 'IDR'
                               CHECK (currency IN ('IDR', 'USD', 'JPY', 'SGD')),
    created_at   TIMESTAMPTZ   NOT NULL DEFAULT now(),
    updated_at   TIMESTAMPTZ   NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX uq_budgets_user_overall
    ON budgets (user_id)
    WHERE category_id IS NULL;

CREATE UNIQUE INDEX uq_budgets_user_category
    ON budgets (user_id, category_id)
    WHERE category_id IS NOT NULL;

CREATE INDEX idx_budgets_user ON budgets (user_id);

CREATE TRIGGER trg_budgets_updated_at
    BEFORE UPDATE ON budgets
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- 8. raw_ingestion_events
CREATE TABLE raw_ingestion_events (
    id            UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id       UUID        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    account_id    UUID        REFERENCES accounts(id) ON DELETE SET NULL,
    provider_key  TEXT        NOT NULL CHECK (btrim(provider_key) <> ''),
    source        TEXT        NOT NULL
                              CHECK (source IN ('manual', 'receipt_ocr', 'statement_csv', 'statement_pdf', 'android_notification', 'email_imap')),
    payload_hash  TEXT        NOT NULL CHECK (btrim(payload_hash) <> ''),
    raw_payload   TEXT        NOT NULL,
    parse_status  TEXT        NOT NULL DEFAULT 'pending'
                              CHECK (parse_status IN ('pending', 'parsed', 'needs_review', 'ignored_promo')),
    parse_error   TEXT,
    reparse_count INTEGER     NOT NULL DEFAULT 0 CHECK (reparse_count >= 0),
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX uq_raw_ingestion_events_idempotency
    ON raw_ingestion_events (user_id, provider_key, payload_hash);

CREATE INDEX idx_raw_ingestion_events_user_status
    ON raw_ingestion_events (user_id, parse_status, created_at DESC);

CREATE INDEX idx_raw_ingestion_events_pending
    ON raw_ingestion_events (created_at ASC)
    WHERE parse_status = 'pending';

CREATE TRIGGER trg_raw_ingestion_events_updated_at
    BEFORE UPDATE ON raw_ingestion_events
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- 9. transactions
CREATE TABLE transactions (
    id                      UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id                 UUID          NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    account_id              UUID          NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
    counterparty_account_id UUID          REFERENCES accounts(id) ON DELETE RESTRICT,
    category_id             UUID          REFERENCES categories(id) ON DELETE SET NULL,
    kind                    TEXT          NOT NULL CHECK (kind IN ('income', 'expense', 'transfer')),
    amount                  NUMERIC(18,2) NOT NULL CHECK (amount > 0),
    currency                TEXT          NOT NULL CHECK (currency IN ('IDR', 'USD', 'JPY', 'SGD')),
    idr_amount              NUMERIC(18,2) NOT NULL CHECK (idr_amount > 0),
    occurred_at             TIMESTAMPTZ   NOT NULL,
    posted_at               TIMESTAMPTZ,
    merchant                TEXT,
    memo                    TEXT          NOT NULL DEFAULT '',
    provider_ref            TEXT,
    dedup_hash              TEXT,
    reconciliation_status   TEXT          NOT NULL DEFAULT 'unreconciled'
                                          CHECK (reconciliation_status IN ('unreconciled', 'reconciled', 'needs_review')),
    source_event_id         UUID          REFERENCES raw_ingestion_events(id) ON DELETE SET NULL,
    created_at              TIMESTAMPTZ   NOT NULL DEFAULT now(),
    updated_at              TIMESTAMPTZ   NOT NULL DEFAULT now(),
    CONSTRAINT chk_transactions_transfer_counterparty CHECK (
        (kind = 'transfer' AND counterparty_account_id IS NOT NULL AND counterparty_account_id <> account_id)
        OR
        (kind <> 'transfer' AND counterparty_account_id IS NULL)
    )
);

-- Layer 1 dedup: exact (account_id, provider_ref) uniqueness when provider_ref is present
CREATE UNIQUE INDEX uq_transactions_account_provider_ref
    ON transactions (account_id, provider_ref)
    WHERE provider_ref IS NOT NULL;

-- Layer 2 dedup: hash lookup per account
CREATE INDEX idx_transactions_account_dedup_hash
    ON transactions (account_id, dedup_hash)
    WHERE dedup_hash IS NOT NULL;

-- Primary listing, dashboard summary (< 500ms SLO), and daily calendar queries
CREATE INDEX idx_transactions_user_occurred
    ON transactions (user_id, occurred_at DESC, created_at DESC, id DESC);

-- Account-scoped filtering, fuzzy dedup, and transfer matching
CREATE INDEX idx_transactions_account_occurred
    ON transactions (account_id, occurred_at DESC);

CREATE INDEX idx_transactions_counterparty_occurred
    ON transactions (counterparty_account_id, occurred_at DESC)
    WHERE counterparty_account_id IS NOT NULL;

-- Dashboard/budget cashflow aggregation excluding transfers
CREATE INDEX idx_transactions_user_kind_occurred
    ON transactions (user_id, kind, occurred_at DESC);

CREATE INDEX idx_transactions_user_category
    ON transactions (user_id, category_id)
    WHERE category_id IS NOT NULL;

CREATE INDEX idx_transactions_user_recon
    ON transactions (user_id, reconciliation_status, occurred_at DESC);

CREATE TRIGGER trg_transactions_updated_at
    BEFORE UPDATE ON transactions
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- 10. transaction_splits
CREATE TABLE transaction_splits (
    id             UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
    transaction_id UUID          NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
    category_id    UUID          NOT NULL REFERENCES categories(id) ON DELETE RESTRICT,
    amount         NUMERIC(18,2) NOT NULL CHECK (amount > 0),
    memo           TEXT,
    created_at     TIMESTAMPTZ   NOT NULL DEFAULT now()
);

CREATE INDEX idx_transaction_splits_tx ON transaction_splits (transaction_id);
CREATE INDEX idx_transaction_splits_category ON transaction_splits (category_id);

-- 11. exchange_rates + Phase 1 default seed data
CREATE TABLE exchange_rates (
    currency    TEXT          PRIMARY KEY CHECK (currency IN ('IDR', 'USD', 'JPY', 'SGD')),
    rate_to_idr NUMERIC(18,6) NOT NULL CHECK (rate_to_idr > 0),
    updated_at  TIMESTAMPTZ   NOT NULL DEFAULT now(),
    CONSTRAINT chk_exchange_rates_idr_unity CHECK (currency <> 'IDR' OR rate_to_idr = 1.000000)
);

CREATE TRIGGER trg_exchange_rates_updated_at
    BEFORE UPDATE ON exchange_rates
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

INSERT INTO exchange_rates (currency, rate_to_idr) VALUES
    ('IDR', 1.000000),
    ('USD', 16000.000000),
    ('JPY', 105.000000),
    ('SGD', 11800.000000)
ON CONFLICT (currency) DO NOTHING;
