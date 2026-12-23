# Core Operating Beliefs & Golden Principles

This repository is designed for high-autonomy agent execution with minimal human bottlenecking.

## Operating Principles

1. **Repository knowledge is the system of record.** Any decision, format quirk (BCA e-Statement layout, ShopeePay promo keyword), or architectural constraint must live in versioned markdown or code inside this repo — never solely in chat history.
2. **Enforce invariants mechanically.** When a rule truly cannot be broken (no floating-point money, strict Cargo layer boundaries, no `READ_SMS`, no secrets committed), encode it in `./scripts/check-invariants.sh`, Cargo lints, `.agents/hooks.json`, or CI rather than relying on longer prose instructions.
3. **Parse and validate at boundaries.** External inputs (HTTP requests, CSV/PDF e-Statements, Android notification payloads, IMAP emails, OCR responses) are untrusted. Validate and normalize them into typed `domain` structs at the edge; never pass raw unvalidated maps into `ledger` or `storage`.
4. **Tests before implementation.** For each feature or parser change, write outside-in acceptance tests in `tests/acceptance/` or anonymized fixture tests in `fixtures/anonymized/` first, verify they fail for the expected reason, and then implement until green.
5. **Prefer boring, inspectable dependencies.** Favor well-known Rust (`axum`, `tokio`, `sqlx`, `rust_decimal`, `argon2`, `jsonwebtoken`) and TypeScript libraries whose behavior is deterministic and legible in-repo.
6. **Pay down entropy continuously.** Keep `docs/QUALITY_SCORE.md` and `docs/exec-plans/tech-debt-tracker.md` accurate; fix doc drift and repeated helpers in small, focused PRs instead of letting debt accumulate.
