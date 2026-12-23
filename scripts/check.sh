#!/usr/bin/env bash
set -euo pipefail

# Canonical verification script run locally, by the Antigravity Stop hook (.agents/hooks/stop-check.py), and by CI.

PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$PROJECT_ROOT"

echo "==> [1/5] Checking repository invariants..."
./scripts/check-invariants.sh

echo "==> [2/5] Checking documentation links..."
./scripts/check-docs.sh

echo "==> [3/5] Checking Rust formatting..."
cargo fmt --manifest-path backend/Cargo.toml --all -- --check

echo "==> [4/5] Running Rust clippy (warnings denied)..."
cargo clippy --manifest-path backend/Cargo.toml --workspace --all-targets -- -D warnings

echo "==> [5/5] Running Rust workspace tests..."
cargo test --manifest-path backend/Cargo.toml --workspace

if [ -f "apps/web/package.json" ]; then
  echo "==> [Web] Running frontend checks..."
  pnpm --dir apps/web lint
  pnpm --dir apps/web test
fi

echo ""
echo "All checks passed."
