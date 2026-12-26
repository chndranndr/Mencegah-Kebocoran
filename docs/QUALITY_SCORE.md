# Quality Score Matrix

Tracks implementation maturity, test coverage, and architectural compliance across every domain and layer. Update this matrix as phases progress or during garbage-collection passes.

**Phase 2 planning update (2026-12-26)** · [ADR-002](design-docs/adr-002-mobile-stack.md) proposes React Native and Kotlin. TD-003 stays open until the decision is accepted at [M0](exec-plans/active/phase-2-mobile-listener-ocr.md). Mobile stays at **D** pending [acceptance evidence](product-specs/phase-2-acceptance.md).

| Domain / Layer | Location | Grade | Current State | Key Gaps / Next Action |
| :--- | :--- | :--- | :--- | :--- |
| Harness & Guardrails | `AGENTS.md`, `.agents/`, `scripts/`, `.github/` | **A** | Canonical `scripts/check.sh`, Antigravity `PreToolUse` safety gate & `Stop` hook (`decision: "continue"`), skills (`verify`, `add-parser`), invariant checks, doc-link checks, CI, `CODEOWNERS` active. | Keep acceptance tests protected (TD-004). |
| Core Domain | `backend/crates/domain` | **A** | M1 passed Gate 3 (5/5). Clean zero-I/O crate with `rust_decimal::Decimal` `Money`, signed ledger math, core entities/enums/errors, `TransactionParser` trait, and 12/12 passing tests. | Keep synced with the frozen HTTP contract. |
| Provider Parsers (BCA & ShopeePay) | `backend/crates/parsers` | **A-** | M4 passed Gate 2 (5/5). `BcaStatementParser` (CSV & PDF incl. RAM-only decryption) + 5 synthetic BCA fixtures; 23/23 passing tests. | Implement Phase 2 ShopeePay/BCA notification parsers. |
| Ledger, Dedup & Rules | `backend/crates/ledger` | **A-** | M3 passed Gate 2 (5/5). 2-layer dedup, `±30m` BCA↔ShopeePay transfer recon, SPayLater liability repayment, rules, splits, period, budget, FX, and balance modules; 21/21 passing tests. | Transfer reconciliation and rules wired into the API. |
| Storage & Migrations | `backend/crates/storage`, `backend/migrations` | **B+** | Migration `202612240001_init_core_ledger.sql`, crypto helpers (`Argon2id`/`AES-256-GCM`), and ACID repos implemented; 3 unit + 15/15 PostgreSQL integration tests pass. | Rollback and cross-tenant tests passed through the live API. |
| API & Worker Runtimes | `backend/crates/api`, `backend/crates/worker` | **B** | Axum REST API with JWT, statement preview and commit, reporting, asynchronous notification intake and daily snapshot worker. | Acceptance checks and 221 live tests passed in CI. Full notification parsing belongs to Phase 2. |
| Web Dashboard | `apps/web` | **B** | Next.js + Tailwind + Recharts + Vitest MVP scaffolded; `tsc --noEmit && eslint .` and 21/21 Vitest tests pass. | Web routes passed the live suite. |
| E2E Test Suite | `tests/e2e`, `TEST_INFRA.md`, `TEST_READY.md` | **A-** | E2E track passed Gate 2 (5/5); 221 live tests (Tiers 1–4) + 6 offline self-tests ready. | 221/221 live tests passed against PostgreSQL, Axum and Next.js in CI. |
| Mobile & Android Listener | `apps/mobile` | **D** | Privacy & allowlist contract documented; framework ADR deferred to Phase 2. | Finalize ADR-002 (Flutter vs. RN) and implement Kotlin `NotificationListenerService` (`TD-003`). |
