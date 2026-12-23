#!/usr/bin/env bash
set -euo pipefail

# Doc-gardening check: verifies that all relative markdown links in AGENTS.md,
# ARCHITECTURE.md, REVIEW.md, and docs/**/*.md point to existing files or directories.

PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$PROJECT_ROOT"

python3 - <<'PY'
import pathlib
import re
import sys

root = pathlib.Path(".").resolve()
md_files = []
for top in ["AGENTS.md", "ARCHITECTURE.md", "REVIEW.md"]:
    p = root / top
    if p.exists():
        md_files.append(p)
if (root / "docs").exists():
    md_files.extend(sorted((root / "docs").rglob("*.md")))
if (root / ".agents" / "skills").exists():
    md_files.extend(sorted((root / ".agents" / "skills").rglob("*.md")))

link_re = re.compile(r'\[[^\]]+\]\(([^)]+)\)')
broken = []

for md in md_files:
    text = md.read_text(encoding="utf-8")
    # Strip fenced code blocks so example snippets are not treated as links
    text = re.sub(r'```[\s\S]*?```', '', text)
    for match in link_re.finditer(text):
        target = match.group(1).strip()
        if target.startswith(("http://", "https://", "mailto:", "#")):
            continue
        path_part = target.split("#", 1)[0]
        if not path_part:
            continue
        resolved = (md.parent / path_part).resolve()
        if not resolved.exists():
            broken.append((md.relative_to(root), target))

if broken:
    print("DOC LINK VIOLATION: Broken relative markdown links detected:", file=sys.stderr)
    for src, target in broken:
        print(f"  - {src}: {target}", file=sys.stderr)
    print(
        "  Remediation: Update the broken link or create the missing target doc so the repository knowledge base stays accurate.",
        file=sys.stderr,
    )
    sys.exit(1)
PY
