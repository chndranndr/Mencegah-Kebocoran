# Code Review Guide

Use this checklist for both automated agent PR reviews and human reviews. Focus on defects that corrupt financial state, leak user privacy, or silently weaken verification — not stylistic nitpicks already handled by `rustfmt` / `clippy`.

## High-Priority Failure Modes

1. **Financial precision & ACID integrity**
   - Flag any use of `f32`, `f64`, JS `number` for persisted money math, or SQL `FLOAT`/`DOUBLE`/`REAL` columns. Money must stay `rust_decimal::Decimal` / `NUMERIC(18,2)` (or exact integer minor units / decimal strings across JSON boundaries).
   - Flag any transaction insert/update/delete, split write, or transfer merge that mutates balances outside a single database transaction.
   - Flag double-counting when pairing `BCA <-> ShopeePay` top-ups, withdrawals, or SPayLater / Kartu Kredit BCA repayments.

2. **Privacy, secrets, and Android safety**
   - Flag any logging, tracing, error message, or database write that could contain a BCA PDF password, IMAP password, JWT secret, or raw PII outside `raw_ingestion_events`.
   - Flag any Android manifest permission expansion (especially `READ_SMS` or broad notification reading before checking the package allowlist `com.bca.mybca.omni.android`, `com.bca`, `com.shopeepay.id`, `com.shopee.id`).
   - Flag any real bank statement, real account number, or `.env` file added to the repository.

3. **Parser resilience & deduplication**
   - Every parser change must include anonymized fixture tests in `fixtures/anonymized/` covering both valid transactions and non-transactional noise (e.g., Shopee/ShopeePay promos, `FLAG_GROUP_SUMMARY`).
   - Unparseable payloads must land in `raw_ingestion_events` with `needs_review` status rather than silently dropping data or crashing the worker.
   - Check both Indonesian (`1.250.000,00`) and international (`1,250,000.00`) number formats and `DB`/`CR` direction handling in BCA parsers.

4. **Harness & check integrity**
   - Flag any PR that weakens or bypasses `scripts/check.sh`, `scripts/check-invariants.sh`, `.agents/hooks.json`, `.agents/hooks/`, CI workflows, clippy lints, or existing tests in `tests/acceptance/` without explicit rationale and human approval.
   - Verify that `docs/generated/db-schema.md`, `docs/exec-plans/`, or `docs/QUALITY_SCORE.md` are updated when schema, architecture, or phase deliverables change.
