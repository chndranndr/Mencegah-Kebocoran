# Database Migrations

Store append-only PostgreSQL SQL migrations here (e.g., `202612240001_init_core_ledger.sql` for `sqlx migrate`).

Rules:
- Use `NUMERIC(18,2)` for monetary columns and `NUMERIC(18,8)` for investment unit quantities — never `FLOAT`, `REAL`, or `DOUBLE PRECISION`.
- Never store BCA PDF e-Statement passwords or raw banking PINs.
- Update `docs/generated/db-schema.md` in the same PR as any migration.
