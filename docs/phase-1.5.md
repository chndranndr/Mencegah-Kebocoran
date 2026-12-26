# Phase 1.5 — private staging and recovery

[PR #2](https://github.com/chndranndr/Mencegah-Kebocoran/pull/2) merged. [Main CI](https://github.com/chndranndr/Mencegah-Kebocoran/actions/runs/51876735979) verified Phase 1 through E2E tiers 1–4. Tier 5 remains separate. A disposable CI rehearsal covers the deployment recipe. Persistent host deployment, scheduled backup observation and a masked bank export check remain operator-specific.

## Upgrade

Back up the previous database before upgrading. Stop the old API and worker together. Review the four shared rates against trusted values before opening access because earlier users could modify them. The append-only migration preserves those values as installation defaults. The JWT subject owns all new overrides. Existing transactions and snapshots are not rewritten. Rolling back to an old API would ignore overrides and re-enable shared writes. Restore the previous backup into an isolated database if needed and reconcile later writes before cutover.

## Start a fresh staging host

Use Docker Engine with Compose v2 on a private Linux host. From the repository root, create a new owner-only environment file outside the checkout. The following assumes a private writable /etc/mk directory and a mounted encrypted backup location. Keep this file across restarts.

```bash
umask 077
(
  set -eC
  {
    printf 'PG_ADMIN_PASSWORD=%s\n' "$(openssl rand -hex 32)"
    printf 'POSTGRES_PASSWORD=%s\n' "$(openssl rand -hex 32)"
    printf 'JWT_SECRET=%s\n' "$(openssl rand -hex 32)"
    echo BACKUP_DIR=/secure/backups
    echo STAGING_HOST=localhost
    echo STAGING_IP=127.0.0.1
    echo STAGING_PORT=8443
  } > /etc/mk/staging.env
)
```

For phone testing, change STAGING_IP to a private VPN address and STAGING_HOST to its matching private DNS name. Restrict ingress to invited devices. Registration is open to anyone who can reach staging. Keep the port off the public Internet.

```bash
set -a
. /etc/mk/staging.env
set +a
cd infra/staging
docker compose up -d --build --wait
docker compose exec -T edge cat /data/caddy/pki/authorities/local/root.crt > /etc/mk/staging.crt
curl -fsS --cacert /etc/mk/staging.crt "https://$STAGING_HOST:$STAGING_PORT/health"
curl -fsS --cacert /etc/mk/staging.crt "https://$STAGING_HOST:$STAGING_PORT/register" >/dev/null
docker compose ps
```

Trust only the verified public staging root certificate on designated test clients. Protect the Caddy data volume containing the CA private key. Only the edge publishes a port. Keep database and TLS volumes across restarts. Configure [nightly backups and recovery](../infra/backup/README.md) before onboarding testers.

## Rehearsal and masked CSV

Run `bash infra/staging/smoke.sh` on an isolated CI runner with Docker, curl, OpenSSL and Node 22. It starts a disposable project on localhost port 8443, validates the TLS chain and runs the ledger checks against the HTTPS endpoint. It compares restored user, transaction and override counts and destroys the disposable volumes on exit.

For a masked export, use a disposable [local database and API](phase-1-local.md) with no other users. Keep the file outside Git. Replace account numbers, names, identifiers and free text with synthetic values while preserving CSV structure. Substitute the independently counted transaction row count for 42.

```bash
API_BASE_URL=http://127.0.0.1:8080 node tests/acceptance/bca-preview.mjs 42 < /private/masked.csv
```

The preview creates an isolated test user and empty account, requests commit=false and checks row count, review count and unchanged balance. It prints no statement rows. Discard the disposable database after testing. Never upload real exports to CI.
