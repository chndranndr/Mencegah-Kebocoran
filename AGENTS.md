# Mencegah Kebocoran

Personal finance (*kakeibo*) and asset management platform for Indonesia, starting with Bank BCA (`myBCA` / `BCA mobile` / `KlikBCA`) and ShopeePay (Saldo + SPayLater).

## Commands

- Run all checks (format, lint, tests, architecture/security invariants, doc links): `./scripts/check.sh`
- Run backend checks only: `cargo test --manifest-path backend/Cargo.toml --workspace`
- Start local PostgreSQL: `docker compose up -d postgres`
- Verify an end-to-end change: invoke the `verify` skill (`.agents/skills/verify/SKILL.md`)

## Where Things Live

Use these documents as the system of record rather than guessing from memory:

- Architecture, crate dependency DAG, and boundaries: [ARCHITECTURE.md](ARCHITECTURE.md)
- Product requirements (PRD v1.2): [docs/product-specs/prd.md](docs/product-specs/prd.md)
- Product specs catalog: [docs/product-specs/index.md](docs/product-specs/index.md)
- Design docs and golden principles: [docs/design-docs/index.md](docs/design-docs/index.md)
- Core operating beliefs: [docs/design-docs/core-beliefs.md](docs/design-docs/core-beliefs.md)
- Active execution plans: [docs/exec-plans/active/phase-1-core-ledger-bca.md](docs/exec-plans/active/phase-1-core-ledger-bca.md)
- Technical debt tracker: [docs/exec-plans/tech-debt-tracker.md](docs/exec-plans/tech-debt-tracker.md)
- Core database schema: [docs/generated/db-schema.md](docs/generated/db-schema.md)
- Provider format references: [docs/references/bca-formats.md](docs/references/bca-formats.md), [docs/references/shopeepay-formats.md](docs/references/shopeepay-formats.md)
- Security, reliability, and quality grades: [docs/SECURITY.md](docs/SECURITY.md), [docs/RELIABILITY.md](docs/RELIABILITY.md), [docs/QUALITY_SCORE.md](docs/QUALITY_SCORE.md)
- Code review priorities: [REVIEW.md](REVIEW.md)

## Non-Negotiable Domain Invariants

Mechanical checks in `./scripts/check.sh`, `.agents/hooks.json`, and CI enforce these rules; they are summarized here so planning and review sessions share the same context:

- Represent all monetary values with fixed-precision decimals (`rust_decimal::Decimal` in Rust, `NUMERIC(18,2)` in PostgreSQL), because binary floats (`f32`/`f64`) introduce rounding drift in ledger balances.
- Wrap every balance-affecting transaction mutation in a single PostgreSQL ACID transaction, because partial writes corrupt net worth and transfer reconciliation.
- Keep BCA e-Statement PDF passwords strictly transient in memory and redact sensitive fields from logs, because bank credentials and statement passwords must never be persisted.
- Preserve raw payloads in `raw_ingestion_events` before parsing, because bank and e-wallet formats change and need lossless re-parsing.
- Do not request `READ_SMS` in the Android companion app and filter `NotificationListenerService` by explicit package allowlist (`com.bca.mybca.omni.android`, `com.bca`, `com.shopeepay.id`, `com.shopee.id`) before reading notification text, because user privacy and Play Store policy depend on strict scoping.
- Never commit real bank statements, personal notifications, or `.env` files; use synthetic fixtures under `fixtures/anonymized/`.

## Working Style

- For non-trivial changes, write or update outside-in acceptance tests in `tests/acceptance/` before implementation, and keep existing acceptance tests intact unless the specification itself changes.
- Respect the Cargo workspace dependency direction defined in [ARCHITECTURE.md](ARCHITECTURE.md); move shared abstractions down to `domain` rather than adding reverse edges.
- Update the relevant doc in `docs/` (including `docs/exec-plans/` and `docs/QUALITY_SCORE.md`) in the same PR whenever architecture, schema, or phase progress changes.
- Before finishing a task, ensure `./scripts/check.sh` passes with exit code 0.
