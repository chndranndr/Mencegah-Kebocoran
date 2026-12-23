#!/usr/bin/env bash
set -euo pipefail

# Mechanically enforces architectural, financial-precision, and privacy invariants.
# Error messages intentionally include remediation instructions for coding agents.

PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$PROJECT_ROOT"

FAILED=0

fail() {
  echo "INVARIANT VIOLATION: $1" >&2
  echo "  Remediation: $2" >&2
  FAILED=1
}

# 1. Forbid f32/f64 in financial Rust crates (domain, parsers, ledger, storage)
FLOAT_MATCHES="$(rg -n --glob '*.rs' '\b(f32|f64)\b' backend/crates/domain backend/crates/parsers backend/crates/ledger backend/crates/storage 2>/dev/null | grep -vE '^[^:]+:[0-9]+:\s*//' || true)"
if [ -n "$FLOAT_MATCHES" ]; then
  echo "$FLOAT_MATCHES" >&2
  fail \
    "Binary floating-point types (f32/f64) found in financial backend crates." \
    "Use mk_domain::Money / rust_decimal::Decimal for all monetary values and rates."
fi

# 2. Forbid SQL floating-point column types in migrations
if [ -d "backend/migrations" ] && rg -ni --glob '*.sql' '\b(FLOAT|FLOAT4|FLOAT8|REAL|DOUBLE\s+PRECISION)\b' backend/migrations >/dev/null 2>&1; then
  rg -ni --glob '*.sql' '\b(FLOAT|FLOAT4|FLOAT8|REAL|DOUBLE\s+PRECISION)\b' backend/migrations >&2
  fail \
    "Floating-point SQL column types found in backend/migrations." \
    "Use NUMERIC(18,2) for monetary columns and NUMERIC(18,8) for investment unit quantities."
fi

# 3. Enforce Cargo crate dependency DAG (ARCHITECTURE.md)
# Layer 1: domain must not depend on any sibling mk-* crate
if rg -n 'mk-(parsers|ledger|storage|api|worker)' backend/crates/domain/Cargo.toml >/dev/null 2>&1; then
  fail \
    "Layer 1 violation: mk-domain depends on a higher-layer crate." \
    "Keep mk-domain pure with zero sibling dependencies; move shared traits/types into mk-domain."
fi

# Layer 2: parsers, ledger, storage may only depend on mk-domain (no cross-Layer-2 or Layer-3 edges)
for crate in parsers ledger storage; do
  if rg -n 'mk-(parsers|ledger|storage|api|worker)' "backend/crates/${crate}/Cargo.toml" | grep -v "name = \"mk-${crate}\"" >/dev/null 2>&1; then
    fail \
      "Layer 2 violation: mk-${crate} depends on a sibling Layer 2 or Layer 3 crate." \
      "Layer 2 crates (parsers, ledger, storage) may only depend on mk-domain. Compose them in mk-api or mk-worker."
  fi
done

# 4. Forbid READ_SMS anywhere in Android manifests
if [ -d "apps/mobile" ] && rg -n --glob '*AndroidManifest*.xml' 'READ_SMS' apps/mobile >/dev/null 2>&1; then
  rg -n --glob '*AndroidManifest*.xml' 'READ_SMS' apps/mobile >&2
  fail \
    "Forbidden Android permission READ_SMS detected." \
    "Remove READ_SMS and use NotificationListenerService restricted to ANDROID_PACKAGE_ALLOWLIST (see docs/SECURITY.md)."
fi

# 5. Prevent tracked .env files or real private fixtures
TRACKED_SECRETS="$(git ls-files '.env' '.env.*' '**/.env' '**/.env.*' 'fixtures/private/*' 2>/dev/null | grep -v '^\.env\.example$' || true)"
if [ -n "$TRACKED_SECRETS" ]; then
  echo "$TRACKED_SECRETS" >&2
  fail \
    "Tracked secret or private fixture file detected in git index." \
    "Remove from git with 'git rm --cached <file>' and keep only synthetic data in fixtures/anonymized/."
fi

if [ "$FAILED" -ne 0 ]; then
  exit 1
fi
