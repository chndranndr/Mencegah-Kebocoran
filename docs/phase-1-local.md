# Run the Phase 1 web MVP locally

Use stable Rust with Clippy and rustfmt, PostgreSQL 16, Node.js 22 and pnpm 10. Run from the repository root. Use an isolated development database because verification writes synthetic users and transactions and exercises exchange-rate changes.

```sh
docker compose up -d --wait postgres
export DATABASE_URL=postgres://mk_dev:mk_dev_password@localhost:5432/mencegah_kebocoran
export JWT_SECRET="$(openssl rand -hex 32)"
pnpm --dir apps/web install --frozen-lockfile
cargo build --manifest-path backend/Cargo.toml -p mk-api -p mk-worker
backend/target/debug/mk-api &
api=$!
backend/target/debug/mk-worker &
worker=$!
unset JWT_SECRET
pnpm --dir apps/web dev
```

Open [the registration page](http://localhost:3000/register). Next.js forwards requests under `/api` to `http://127.0.0.1:8080`. The API and worker apply pending migrations on startup. The local example generates a new JWT secret for each session, which invalidates earlier sessions. For persistent sessions supply a stable random secret of at least 32 bytes from a secret manager. Keep the database and development servers private.

The worker captures daily UTC balances and processes the pending notification queue. Phase 1 only classifies notification events for review or ignores promotions. Mobile extraction belongs to Phase 2. Replaying an incomplete statement row may require the original statement for its period. PDF passwords are transient.

## Verify

Run these commands in a second terminal while the three services are running.

```sh
export DATABASE_URL=postgres://mk_dev:mk_dev_password@localhost:5432/mencegah_kebocoran
./scripts/check.sh
node tests/acceptance/ledger.mjs
node tests/e2e/run.mjs --self-test
node tests/e2e/run.mjs --tier=all
```

The browser check requires Chrome and Playwright Core. See the CI workflow for the isolated installation command. After stopping Next.js with Ctrl+C, run `kill "$api" "$worker"` in the original terminal and `docker compose stop postgres` to stop the database without removing data.
