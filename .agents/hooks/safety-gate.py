#!/usr/bin/env python3
"""Antigravity PreToolUse safety gate for Mencegah Kebocoran.

Implements deterministic deny rules for secret files, harness tampering,
and irreversible git/GitHub commands using Antigravity's protojson contract
(exit 0 + camelCase JSON on stdout).
"""

import json
import pathlib
import re
import sys

PROJECT_ROOT = pathlib.Path(__file__).resolve().parents[2]

PROTECTED_WRITE_PATHS = (
    "scripts/check.sh",
    "scripts/check-invariants.sh",
    ".agents/hooks.json",
    ".agents/hooks/",
    # Uncomment once Phase 1 acceptance tests are reviewed and committed (TD-004):
    # "tests/acceptance/",
)

DESTRUCTIVE_CMD_PATTERNS = (
    (re.compile(r"\bgit\b[^\n]*--hard\b"), "Blocked destructive git command (--hard)."),
    (re.compile(r"\bgit\s+checkout\s+--\s+"), "Blocked destructive git checkout --."),
    (re.compile(r"\bgit\s+stash\s+(drop|clear)\b"), "Blocked destructive git stash drop/clear."),
    (re.compile(r"\bgit\s+clean\b"), "Blocked destructive git clean."),
    (re.compile(r"\bgit\s+restore\b"), "Blocked destructive git restore."),
    (re.compile(r"\bgit\s+push\b[^\n]*(\s--force\b|\s-f\b|\s--force-with-lease\b)"), "Blocked force push."),
    (re.compile(r"\bgh\s+pr\s+merge\b"), "Blocked automated PR merge; require explicit human merge."),
    (re.compile(r"\bgh\s+api\b[^\n]*merge"), "Blocked GitHub API merge call."),
)

SECRET_CMD_PATTERN = re.compile(
    r"(^|[\s'\"/])(\.env(\.[A-Za-z0-9_-]+)?|fixtures/private(/|\b))",
    re.IGNORECASE,
)


def emit(decision: str, reason: str | None = None) -> None:
    payload = {"decision": decision}
    if reason:
        payload["reason"] = reason
    sys.stdout.write(json.dumps(payload) + "\n")
    sys.exit(0)


def normalize_rel(raw_path: str) -> str:
    if not raw_path:
        return ""
    p = pathlib.Path(raw_path)
    try:
        resolved = p.resolve() if p.is_absolute() else (PROJECT_ROOT / p).resolve()
        return resolved.relative_to(PROJECT_ROOT).as_posix()
    except ValueError:
        return p.as_posix()


def is_secret_path(rel_path: str) -> bool:
    if not rel_path:
        return False
    name = pathlib.Path(rel_path).name
    if (name == ".env" or name.startswith(".env.")) and name != ".env.example":
        return True
    if rel_path == "fixtures/private" or rel_path.startswith("fixtures/private/"):
        return True
    return False


def is_protected_write_path(rel_path: str) -> bool:
    for prefix in PROTECTED_WRITE_PATHS:
        if prefix.endswith("/"):
            if rel_path.startswith(prefix):
                return True
        elif rel_path == prefix:
            return True
    return False


def main() -> None:
    try:
        event = json.load(sys.stdin)
    except Exception:
        emit("allow")

    tool_call = event.get("toolCall") or {}
    tool_name = tool_call.get("name", "")
    args = tool_call.get("args") or {}

    if tool_name == "view_file":
        rel = normalize_rel(str(args.get("AbsolutePath", "")))
        if is_secret_path(rel):
            emit(
                "deny",
                f"Blocked reading secret or private fixture path '{rel}'. Use .env.example or fixtures/anonymized/ instead.",
            )

    elif tool_name in ("replace_file_content", "write_to_file"):
        rel = normalize_rel(str(args.get("TargetFile", "")))
        if is_secret_path(rel):
            emit("deny", f"Blocked writing secret or private fixture path '{rel}'.")
        if is_protected_write_path(rel):
            emit(
                "deny",
                f"Blocked editing protected harness/check file '{rel}'. Changes to verification guardrails require explicit human approval.",
            )

    elif tool_name == "run_command":
        cmd = str(args.get("CommandLine", ""))
        for pattern, message in DESTRUCTIVE_CMD_PATTERNS:
            if pattern.search(cmd):
                emit("deny", message)

        # Block shell reads/exfiltration of .env* (except .env.example) and fixtures/private/
        scrubbed = cmd.replace(".env.example", "")
        if SECRET_CMD_PATTERN.search(scrubbed):
            emit(
                "deny",
                "Blocked shell command referencing .env or fixtures/private/. Use .env.example or fixtures/anonymized/ instead.",
            )

    emit("allow")


if __name__ == "__main__":
    main()
