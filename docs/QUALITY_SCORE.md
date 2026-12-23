# Quality Score Matrix

Tracks implementation maturity, test coverage, and architectural compliance across every domain and layer. Update this matrix as phases progress or during garbage-collection passes.

| Domain / Layer | Location | Grade | Current State | Key Gaps / Next Action |
| :--- | :--- | :--- | :--- | :--- |
| Harness & Guardrails | `AGENTS.md`, `.agents/`, `scripts/`, `.github/` | **A** | Canonical `scripts/check.sh`, Antigravity `PreToolUse` safety gate & `Stop` hook (`decision: "continue"`), skills (`verify`, `add-parser`), invariant checks, doc-link checks, CI, `CODEOWNERS` active. | Uncomment `tests/acceptance/` in `.agents/hooks/safety-gate.py` once Phase 1 acceptance tests are committed (`TD-004`). |
| Core Domain | `backend/crates/domain` | **B-** | Clean zero-I/O crate, `TransactionParser` trait, `Money` & core enums compiling with unit tests. | Replace minor-unit `i64` stub with `rust_decimal::Decimal` (`TD-001`). |
| Provider Parsers (BCA & ShopeePay) | `backend/crates/parsers` | **C** | Crate boundary, registry skeleton, and anonymized fixtures ready. | Implement Phase 1 `BcaStatementParser` (CSV + PDF) and Phase 2 notification parsers. |
| Ledger, Dedup & Rules | `backend/crates/ledger` | **C** | Crate boundary and transfer-matching / dedup skeleton ready. | Implement 2-layer dedup, `±30m` BCA↔ShopeePay transfer pairing, and `category_rules`. |
| Storage & Migrations | `backend/crates/storage`, `backend/migrations` | **C-** | Crate boundary and `docs/generated/db-schema.md` defined. | Add `sqlx` PostgreSQL migrations and ACID repository implementations. |
| API & Worker Runtimes | `backend/crates/api`, `backend/crates/worker` | **C-** | Workspace composition roots wired. | Implement `axum` routes, `Argon2id`+JWT auth, `202` async ingest, and background workers. |
| Web Dashboard | `apps/web` | **D** | Placeholder boundary documented. | Scaffold Next.js + Tailwind + ECharts/Recharts for Phase 1 MVP (`TD-002`). |
| Mobile & Android Listener | `apps/mobile` | **D** | Privacy & allowlist contract documented; framework ADR deferred to Phase 2. | Finalize ADR-002 (Flutter vs. RN) and implement Kotlin `NotificationListenerService` (`TD-003`). |
