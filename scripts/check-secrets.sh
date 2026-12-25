#!/usr/bin/env bash
set -euo pipefail

# Scans staged changes (--staged, default) or all tracked files (--all) for
# sensitive filenames and high-confidence secret/key patterns.
# Add an inline comment `secret-scan:allow` on a line only for intentional
# synthetic test fixtures.

MODE="${1:---staged}"
PROJECT_ROOT="$(git rev-parse --show-toplevel)"
cd "$PROJECT_ROOT"

FAILED=0

fail() {
  echo "SECRET SCAN BLOCKED: $1" >&2
  echo "  Remediation: $2" >&2
  FAILED=1
}

FORBIDDEN_PATH_REGEX='(^|/)\.env(\.[^/]+)?$|^fixtures/private/|\.(pem|key|p12|pfx|jks|keystore)$|(^|/)(id_rsa|id_ed25519|credentials\.json|service-account.*\.json)$'

SECRET_CONTENT_REGEX='(BEGIN (RSA |EC |OPENSSH |DSA |ENCRYPTED |PGP )?PRIVATE KEY|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|gh[pousr]_[0-9A-Za-z]{36,}|github_pat_[0-9A-Za-z_]{22,}|xox[baprs]-[0-9A-Za-z-]{10,}|sk-(proj-|ant-)?[0-9A-Za-z_-]{20,}|sk_live_[0-9A-Za-z]{20,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})'

# Filter out intentional synthetic test markers
filter_allowed() {
  grep -vE 'secret-scan:allow|\.invalidSignature\b' || true
}

check_paths() {
  local paths="$1"
  local hits
  hits="$(printf '%s\n' "$paths" | grep -E "$FORBIDDEN_PATH_REGEX" | grep -vE '(^|/)\.env\.example$' || true)"
  if [ -n "$hits" ]; then
    echo "$hits" >&2
    fail \
      "Sensitive file path detected." \
      "Unstage with 'git restore --staged <file>' (or 'git rm --cached <file>'), add it to .gitignore, and use .env.example or fixtures/anonymized/."
  fi
}

if [ "$MODE" = "--staged" ]; then
  STAGED_FILES="$(git diff --cached --name-only --diff-filter=ACMR)"
  if [ -z "$STAGED_FILES" ]; then
    exit 0
  fi

  check_paths "$STAGED_FILES"

  # Scan only added lines in staged diff (excluding deleted lines and diff metadata)
  STAGED_ADDED="$(git diff --cached -U0 --diff-filter=ACMR | grep -E '^\+[^+]' | sed 's/^+//' || true)"
  if [ -n "$STAGED_ADDED" ]; then
    CONTENT_HITS="$(printf '%s\n' "$STAGED_ADDED" | grep -nE "$SECRET_CONTENT_REGEX" | filter_allowed || true)"
    if [ -n "$CONTENT_HITS" ]; then
      echo "$CONTENT_HITS" >&2
      fail \
        "Potential secret, private key, or token detected in staged changes." \
        "Remove the secret and rotate it if exposed. For synthetic test fixtures, append 'secret-scan:allow' on that line."
    fi
  fi
elif [ "$MODE" = "--all" ]; then
  TRACKED_FILES="$(git ls-files)"
  check_paths "$TRACKED_FILES"

  CONTENT_HITS="$(git grep -nE "$SECRET_CONTENT_REGEX" -- ':!scripts/check-secrets.sh' 2>/dev/null | filter_allowed || true)"
  if [ -n "$CONTENT_HITS" ]; then
    echo "$CONTENT_HITS" >&2
    fail \
      "Potential secret, private key, or token detected in tracked files." \
      "Remove the secret and rotate it if exposed. For synthetic test fixtures, append 'secret-scan:allow' on that line."
  fi
else
  echo "Usage: $0 [--staged|--all]" >&2
  exit 2
fi

if [ "$FAILED" -ne 0 ]; then
  exit 1
fi
