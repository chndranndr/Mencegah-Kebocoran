# ADR-001: Layered Cargo Workspace, Decimal Money & Privacy Boundaries

**Status:** Accepted  
**Date:** 2026-12-24  
**Context:** PRD v1.2 ([../product-specs/prd.md](../product-specs/prd.md))

## Decisions

### 1. Rust Cargo Workspace Enforces Architecture at Compile Time
Instead of a single monolithic crate where HTTP handlers can accidentally execute SQL or leak into parser logic, `backend/` is split into six workspace crates with a strict DAG:
- `domain` (Layer 1): pure types, traits, errors — zero I/O crates.
- `parsers`, `ledger`, `storage` (Layer 2): depend **only** on `domain`.
- `api`, `worker` (Layer 3): composition roots depending on Layer 1 + Layer 2.

This lets multiple agent sessions work in parallel on parsers, ledger rules, and storage without coupling or accidental boundary violations.

### 2. Fixed-Precision Money Everywhere
All monetary values use `rust_decimal::Decimal` in Rust and `NUMERIC(18,2)` in PostgreSQL (and decimal strings or minor-unit integers in JSON payloads). `f32`/`f64` are forbidden in financial crates and mechanically checked by `./scripts/check-invariants.sh`.

### 3. Store-First Lossless Ingestion
All automated ingestion paths persist the raw payload to `raw_ingestion_events` before parsing. If BCA or ShopeePay changes notification wording or e-Statement layout, failed records are flagged `needs_review` and can be re-parsed once the regex/parser is updated.

### 4. Privacy-First Boundary for Bank Credentials & Android
- No banking PIN, m-PIN, or mobile banking credentials are ever collected or stored.
- BCA e-Statement PDF passwords exist only transiently in memory during request decryption and must be zeroized/excluded from logs and `raw_ingestion_events`.
- Android uses `NotificationListenerService` with a strict package allowlist (`com.bca.mybca.omni.android`, `com.bca`, `com.shopeepay.id`, `com.shopee.id`) checked before inspecting notification text, and explicitly forbids `READ_SMS`.

### 5. Mobile Framework Selection (Deferred to Phase 2)
The PRD allows Flutter or React Native for `apps/mobile`, paired with a native Kotlin module for Android `NotificationListenerService` + WorkManager. Phase 1 focuses on Backend + Web MVP; the Flutter vs. React Native decision will be finalized in ADR-002 before starting Phase 2.
