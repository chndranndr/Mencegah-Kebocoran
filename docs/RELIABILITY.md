# Reliability & Performance SLOs

Derived from PRD v1.2 Section 6 & Section 9.

## Latency & Throughput Targets
| Operation | Target | Notes |
| :--- | :--- | :--- |
| `POST /api/ingest/notification` | `< 150ms` p95 | Persist raw payload to `raw_ingestion_events` and return HTTP `202 Accepted`; parse/reconcile asynchronously in `worker`. |
| Monthly Dashboard load | `< 500ms` p95 | Backed by indexed PostgreSQL queries and precomputed `asset_snapshots`. |
| BCA 1-month e-Statement import (`< 500` rows) | `< 3s` | Includes parsing, deduplication preview, and transfer detection. |
| End-to-end Android notif -> Dashboard | `< 5s` | Across online mobile delivery, `202` ingest, and async worker reconciliation. |

## Data Integrity & Resilience
- **ACID mutations:** Every balance-modifying write (transaction, split, transfer pairing, reconciliation update) runs inside a single PostgreSQL transaction.
- **Idempotency & lossless raw storage:** Re-submitting the same notification, email, or e-Statement must produce `< 1%` false duplicates (target: 0% on identical ref/hash). Failed parses stay in `raw_ingestion_events` with `needs_review` for safe re-parsing.
- **Offline resilience (Android):** `WorkManager` durable local queue retries failed notification uploads with exponential backoff when connectivity returns, accompanied by an in-app listener health indicator and battery-optimization onboarding guide.
- **Portability & backup:** Full self-hosted deployment via `docker-compose.yml`, scheduled PostgreSQL backups (`infra/backup/`), and on-demand full CSV/JSON export.
