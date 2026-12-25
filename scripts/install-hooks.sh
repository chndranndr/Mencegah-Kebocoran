#!/usr/bin/env bash
set -euo pipefail

# Configures this clone to use the version-controlled Git hooks in .githooks/.

PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$PROJECT_ROOT"

chmod +x .githooks/* scripts/check-secrets.sh scripts/install-hooks.sh
git config core.hooksPath .githooks

echo "Git hooks enabled (core.hooksPath -> .githooks)."
