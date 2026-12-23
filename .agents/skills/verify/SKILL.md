---
name: verify
description: >-
  Use this skill to verify changes end-to-end in Mencegah Kebocoran before
  finishing a task, committing, or opening a PR. Runs the canonical check suite,
  validates API/UI behavior, and checks financial and privacy invariants.
---

# Verify Changes End-to-End

Run this verification workflow before finishing a task or opening a pull request:

1. **Run the canonical check suite:**
   ```bash
   ./scripts/check.sh
   ```
   Every check (invariants, doc links, `rustfmt`, `clippy -D warnings`, and workspace tests) must exit `0`.

2. **Run acceptance tests (when present):**
   Execute tests under `tests/acceptance/` against real boundaries rather than mocked internals. Confirm no existing acceptance test was weakened or skipped.

3. **Verify runtime behavior for touched layers:**
   - **Parsers (`backend/crates/parsers`):** Confirm anonymized fixtures in `fixtures/anonymized/` cover both valid mutations and promo/noise rejection.
   - **Backend API (`backend/crates/api`):** Start PostgreSQL (`docker compose up -d postgres`), start the API server, verify `/health`, and exercise modified endpoints (e.g., confirm `POST /api/ingest/notification` responds `< 150ms` with HTTP `202`).
   - **Web Dashboard (`apps/web`):** Start the dev server (using a background daemon command), delegate visual and interactive verification to Antigravity's `browser` subagent, confirm zero console errors, and inspect rendered views.
   - **Mobile / Android Listener (`apps/mobile`):** Confirm no `READ_SMS` permission was introduced and package allowlist filtering executes before reading notification extras.

4. **Check git hygiene:**
   Run `git status` and `git diff --stat` to confirm no `.env` files, real bank statements, or unrelated edits are present.
