# Architecture — Mencegah Kebocoran

This document defines the top-level system map, strict crate dependency boundaries, and data-flow contracts for **Mencegah Kebocoran**.

## System Overview

```mermaid
flowchart LR
    subgraph Clients
        Web["apps/web\nNext.js + Tailwind"]
        Mobile["apps/mobile\nCompanion App + Android Listener"]
    end

    subgraph Backend["backend/ (Rust Cargo Workspace)"]
        API["crates/api\nAxum HTTP + Auth"]
        Worker["crates/worker\nAsync Recon, IMAP, Snapshots, Alerts"]
        Parsers["crates/parsers\nBCA & ShopeePay Parsers"]
        Ledger["crates/ledger\nACID Ledger, Dedup, Transfer Recon, Rules"]
        Storage["crates/storage\nPostgreSQL (sqlx) + AES-256-GCM"]
        Domain["crates/domain\nPure Types, Money, Traits, Errors"]
    end

    DB[("PostgreSQL 16\nNUMERIC(18,2)")]

    Web --> API
    Mobile --> API
    API --> Parsers
    API --> Ledger
    API --> Storage
    API --> Domain
    Worker --> Parsers
    Worker --> Ledger
    Worker --> Storage
    Worker --> Domain
    Parsers --> Domain
    Ledger --> Domain
    Storage --> Domain
    Storage --> DB
```

## Strict Dependency Layering (Mechanically Enforced)

Dependencies flow strictly downward. Violations are rejected both by Cargo and by `./scripts/check-invariants.sh`.

| Layer | Crates / Modules | Allowed Internal Dependencies | Responsibility |
| :--- | :--- | :--- | :--- |
| **Layer 1: Core Domain** | `backend/crates/domain` | None (pure Rust) | Domain models (`Account`, `Transaction`, `Money`, `Currency`), `TransactionParser` trait, reconciliation & rule types, domain errors. Zero I/O, zero SQL, zero HTTP. |
| **Layer 2: Capabilities** | `backend/crates/parsers`, `backend/crates/ledger`, `backend/crates/storage` | `domain` only | Isolated capability boundaries: provider parsing (no DB/HTTP), ledger/dedup/reconciliation/rule logic (no HTTP/raw SQL), persistence & encryption (no HTTP/parsing). |
| **Layer 3: Runtimes** | `backend/crates/api`, `backend/crates/worker` | `domain`, `parsers`, `ledger`, `storage` | Composition roots: Axum REST routes + boundary schema validation (`api`), background queue/IMAP/snapshot/alert workers (`worker`). |
| **Layer 4: Clients** | `apps/web`, `apps/mobile` | Backend HTTP JSON contract only | Web dashboard (analytics, e-Statement upload/preview, rule editor) and Mobile companion (quick entry, receipt OCR camera, Android `NotificationListenerService`). |

Cross-cutting concerns (authentication, telemetry, secrets/encryption providers, database pools) are injected at Layer 3 (`api` / `worker`) via explicit traits defined in `domain` or `storage`.

## Four Data Ingestion Paths

All automated ingestion paths follow a uniform **store-first, parse-async, reconcile-idempotently** pipeline:

1. **Manual & Receipt OCR (`POST /api/ingest/receipt`):** Extracts `{ merchant, occurred_at, total_amount, line_items[] }` into a user-confirmed draft before ledger commit.
2. **BCA CSV / PDF e-Statement (`POST /api/ingest/statement`):** Decrypts password-protected PDF strictly in RAM (never logged or persisted), parses multi-line BCA mutations, and returns a dry-run preview (`Baru`, `Duplikat`, `Transfer Terdeteksi`, `Perlu Review`) before commit.
3. **Android Real-Time Notification (`POST /api/ingest/notification`):** Device-side `NotificationListenerService` filters by explicit package allowlist (`com.bca.mybca.omni.android`, `com.bca`, `com.shopeepay.id`, `com.shopee.id`), prefers `EXTRA_BIG_TEXT`, drops `FLAG_GROUP_SUMMARY` and promos, queues offline via WorkManager, and posts raw payload. Server stores to `raw_ingestion_events` and responds `< 150ms` with HTTP `202 Accepted`; `worker` parses and reconciles asynchronously.
4. **Email Auto-Parser (`worker` IMAP poller):** Polls official BCA/ShopeePay notification emails using `AES-256-GCM` encrypted credentials, stores raw message metadata in `raw_ingestion_events`, and runs provider regex parsers.

## Deduplication & Internal Transfer Reconciliation

- **2-Layer Deduplication:**
  1. Provider unique reference number match when available.
  2. `dedup_hash` + fuzzy match on `(account_id, amount, ±24h)` to merge real-time Android notifications with delayed BCA e-Statement posting dates, enriching metadata and marking the transaction `reconciled`.
- **Internal Transfers (`BCA <-> ShopeePay`):**
  - Outgoing BCA transaction matching ShopeePay VA pattern + incoming ShopeePay credit within `±30 minutes` (exact amount or Rp1.000 admin fee delta) merges into a single `transfer` (`BCA -> ShopeePay`), optionally booking the fee under `Biaya Admin Bank`.
  - Outgoing ShopeePay withdrawal + incoming BCA credit within `±30 minutes` with identical amount merges into `transfer` (`ShopeePay -> BCA`).
  - SPayLater purchases record as `expense` on a `credit_card`/`liability` account; repayments from BCA/ShopeePay record as `transfer`.

## Extensibility & Parallel Agent Work

The workspace is partitioned so multiple agent sessions can work concurrently without colliding:

- Parser expansion (Mandiri, Jago, GoPay, OVO): add a new module implementing `domain::parser::TransactionParser` in `backend/crates/parsers` plus anonymized fixtures in `fixtures/anonymized/<provider>/`.
- Ledger / rules / reconciliation logic: pure unit-testable code in `backend/crates/ledger`.
- Persistence & schema migrations: `backend/migrations/` + `backend/crates/storage` + update `docs/generated/db-schema.md`.
- Frontend & mobile work: isolated under `apps/web/` and `apps/mobile/`.
