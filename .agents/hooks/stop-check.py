#!/usr/bin/env python3
"""Antigravity Stop hook for Mencegah Kebocoran.

Runs ./scripts/check.sh on normal turn completion (terminationReason == "NO_TOOL_CALL").
When checks fail, returns {"decision": "continue", "reason": "..."} with exit 0 so
Antigravity re-enters the loop and fixes the failures before finishing.
"""

import json
import pathlib
import subprocess
import sys

PROJECT_ROOT = pathlib.Path(__file__).resolve().parents[2]
MAX_FORCED_CONTINUATIONS = 3
MAX_REASON_CHARS = 3000


def emit(decision: str, reason: str | None = None) -> None:
    payload = {"decision": decision}
    if reason:
        payload["reason"] = reason
    sys.stdout.write(json.dumps(payload) + "\n")
    sys.exit(0)


def main() -> None:
    try:
        event = json.load(sys.stdin)
    except Exception:
        emit("allow")

    termination_reason = event.get("terminationReason", "")
    execution_num = int(event.get("executionNum") or 0)

    # Only gate normal completions; never fight user cancellation, errors, or loop limits.
    if termination_reason and termination_reason != "NO_TOOL_CALL":
        emit("allow")

    if execution_num >= MAX_FORCED_CONTINUATIONS:
        emit("allow")

    result = subprocess.run(
        ["./scripts/check.sh"],
        cwd=str(PROJECT_ROOT),
        capture_output=True,
        text=True,
    )

    if result.returncode == 0:
        emit("allow")

    combined = (result.stdout + "\n" + result.stderr).strip()
    if len(combined) > MAX_REASON_CHARS:
        combined = "... (truncated)\n" + combined[-MAX_REASON_CHARS:]

    emit(
        "continue",
        "Stop hook blocked completion because ./scripts/check.sh failed. "
        "Fix the reported issues and re-run ./scripts/check.sh before finishing:\n\n"
        + combined,
    )


if __name__ == "__main__":
    main()
