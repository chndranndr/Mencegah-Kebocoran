//! Global FX exchange rates (`exchange_rates`) repository.

use std::collections::HashMap;

use chrono::{DateTime, Utc};
use mk_domain::{Currency, DomainError, ExchangeRate};
use rust_decimal::Decimal;
use sqlx::{PgPool, Postgres, Row, Transaction as SqlxTx};

use crate::db::{map_sqlx_error, parse_enum};

/// Repository for `exchange_rates`.
#[derive(Debug, Clone)]
pub struct ExchangeRateRepo {
    pool: PgPool,
}

impl ExchangeRateRepo {
    pub const fn new(pool: PgPool) -> Self {
        Self { pool }
    }

    /// Lists all exchange rates ordered by currency code ascending.
    pub async fn list(&self) -> Result<Vec<ExchangeRate>, DomainError> {
        let rows = sqlx::query(
            r#"
            SELECT currency, rate_to_idr, updated_at
            FROM exchange_rates
            ORDER BY currency ASC
            "#,
        )
        .fetch_all(&self.pool)
        .await
        .map_err(map_sqlx_error)?;

        rows.iter().map(row_to_exchange_rate).collect()
    }

    /// Returns a map of `Currency -> rate_to_idr` for fast conversion lookups.
    pub async fn get_map(&self) -> Result<HashMap<Currency, Decimal>, DomainError> {
        let rates = self.list().await?;
        let mut map = HashMap::with_capacity(rates.len());
        for rate in rates {
            map.insert(rate.currency, rate.rate_to_idr);
        }
        Ok(map)
    }

    /// Fetches the rate to IDR for a single currency inside an existing SQL transaction.
    pub async fn get_rate_in_tx(
        tx: &mut SqlxTx<'_, Postgres>,
        currency: Currency,
    ) -> Result<Decimal, DomainError> {
        if currency == Currency::Idr {
            return Ok(Decimal::ONE);
        }
        let rate: Option<Decimal> =
            sqlx::query_scalar("SELECT rate_to_idr FROM exchange_rates WHERE currency = $1")
                .bind(currency.as_str())
                .fetch_optional(&mut **tx)
                .await
                .map_err(map_sqlx_error)?;

        rate.ok_or_else(|| {
            DomainError::NotFound(format!("exchange rate not found for {}", currency.as_str()))
        })
    }

    /// Inserts or updates a currency's `rate_to_idr` (`NUMERIC(18,6)`).
    ///
    /// Rejects non-positive rates and rejects modifying `IDR` away from `1.000000`.
    pub async fn upsert(
        &self,
        currency: Currency,
        rate_to_idr: Decimal,
    ) -> Result<ExchangeRate, DomainError> {
        if rate_to_idr <= Decimal::ZERO {
            return Err(DomainError::Validation(
                "rate_to_idr must be strictly positive".to_string(),
            ));
        }
        if currency == Currency::Idr && rate_to_idr != Decimal::ONE {
            return Err(DomainError::Validation(
                "IDR exchange rate must equal 1.000000".to_string(),
            ));
        }
        if rate_to_idr.scale() > 6 {
            return Err(DomainError::Validation(
                "rate_to_idr supports at most 6 decimal places".to_string(),
            ));
        }

        let normalized = rate_to_idr.round_dp(6);
        let row = sqlx::query(
            r#"
            INSERT INTO exchange_rates (currency, rate_to_idr)
            VALUES ($1, $2)
            ON CONFLICT (currency) DO UPDATE
                SET rate_to_idr = EXCLUDED.rate_to_idr
            RETURNING currency, rate_to_idr, updated_at
            "#,
        )
        .bind(currency.as_str())
        .bind(normalized)
        .fetch_one(&self.pool)
        .await
        .map_err(map_sqlx_error)?;

        row_to_exchange_rate(&row)
    }
}

fn row_to_exchange_rate(row: &sqlx::postgres::PgRow) -> Result<ExchangeRate, DomainError> {
    let raw_currency: String = row.try_get("currency").map_err(map_sqlx_error)?;
    let rate_to_idr: Decimal = row.try_get("rate_to_idr").map_err(map_sqlx_error)?;
    let updated_at: DateTime<Utc> = row.try_get("updated_at").map_err(map_sqlx_error)?;

    Ok(ExchangeRate {
        currency: parse_enum(&raw_currency)?,
        rate_to_idr,
        updated_at,
    })
}
