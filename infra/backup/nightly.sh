#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
# Load only trusted, owner-controlled configuration.
set -a
source "${1:?supply the absolute path of the private staging environment file}"
set +a
archive=$(bash db.sh backup)
bash db.sh verify "$archive"
echo "Verified $archive"
