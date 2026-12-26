# Technical Debt Tracker

Track known shortcuts, pending decisions, and cleanup candidates here so background maintenance runs can pay them down incrementally.

| ID | Area | Description | Priority | Target Phase | Status |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TD-001 | `backend/crates/domain` | Replace initial `i64` minor-unit placeholder in `Money` stub with `rust_decimal::Decimal` once external crates (`rust_decimal`, `serde`, `chrono`, `uuid`) are added to `backend/Cargo.toml`. | High | Phase 1 | Done (M1) |
| TD-002 | `apps/web` | Scaffold Next.js + Tailwind + ECharts/Recharts workspace and add frontend lint/typecheck/test hook into `scripts/check.sh`. | High | Phase 1 | Done (M5) |
| TD-003 | `apps/mobile` | Review [ADR-002](../design-docs/adr-002-mobile-stack.md) (React Native + TypeScript and native Kotlin) before scaffolding. See [Phase 2 M0](active/phase-2-mobile-listener-ocr.md). | Medium | Phase 2 | Open (proposed) |
| TD-004 | `tests/acceptance` | Protect `tests/acceptance/` in the safety hook after reviewing and committing the acceptance scenarios. | Medium | Phase 1 | Done (M6) |
