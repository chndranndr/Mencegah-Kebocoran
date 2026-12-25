# Technical Debt Tracker

Track known shortcuts, pending decisions, and cleanup candidates here so background maintenance runs can pay them down incrementally.

| ID | Area | Description | Priority | Target Phase | Status |
| :--- | :--- | :--- | :--- | :--- | :--- |
| TD-001 | `backend/crates/domain` | Replace initial `i64` minor-unit placeholder in `Money` stub with `rust_decimal::Decimal` once external crates (`rust_decimal`, `serde`, `chrono`, `uuid`) are added to `backend/Cargo.toml`. | High | Phase 1 | Done (M1) |
| TD-002 | `apps/web` | Scaffold Next.js + Tailwind + ECharts/Recharts workspace and add frontend lint/typecheck/test hook into `scripts/check.sh`. | High | Phase 1 | Done (M5) |
| TD-003 | `apps/mobile` | Finalize ADR-002 (Flutter vs. React Native) before scaffolding mobile app and native Kotlin `NotificationListenerService`. | Medium | Phase 2 | Open |
| TD-004 | `tests/acceptance` | Uncomment `tests/acceptance/` in `.agents/hooks/safety-gate.py` (`PROTECTED_WRITE_PATHS`) once Phase 1 acceptance tests are reviewed and committed. | Medium | Phase 1 | Open |
