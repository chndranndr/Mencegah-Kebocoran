-- Preserve the existing installation's last shared rates as read-only API defaults.
CREATE TABLE user_exchange_rates (
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    currency TEXT NOT NULL REFERENCES exchange_rates(currency),
    rate_to_idr NUMERIC(18,6) NOT NULL CHECK (rate_to_idr > 0),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, currency),
    CHECK (currency <> 'IDR' OR rate_to_idr = 1.000000)
);

CREATE TRIGGER trg_user_exchange_rates_updated_at
    BEFORE UPDATE ON user_exchange_rates
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();
