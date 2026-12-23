---
name: add-parser
description: >-
  Use this skill when implementing or updating a bank or e-wallet parser in
  Mencegah Kebocoran (e.g., Bank BCA CSV/PDF/email/notification, ShopeePay,
  Mandiri, Jago, GoPay, or OVO).
---

# Add or Update a Provider Parser

Follow this runbook so every parser stays modular, lossless, and resistant to format drift:

1. **Read the provider reference doc:**
   Inspect [docs/references/bca-formats.md](../../../docs/references/bca-formats.md) or [docs/references/shopeepay-formats.md](../../../docs/references/shopeepay-formats.md) (or add a new reference file under `docs/references/` for a new provider).

2. **Create anonymized fixtures first:**
   Add synthetic test inputs under `fixtures/anonymized/<provider>/` covering:
   - Valid outflows (`DB`), inflows (`CR`), QRIS, VA/top-up, and admin fee lines
   - Both Indonesian (`1.250.000,00`) and international (`1,250,000.00`) numeric formats where applicable
   - Non-transactional noise (promos, marketing notifications, `FLAG_GROUP_SUMMARY`)
   - Malformed payloads expected to return `ParseOutcome::NeedsReview` instead of panicking

3. **Implement `mk_domain::TransactionParser` in `backend/crates/parsers`:**
   - Keep `mk-parsers` depending strictly on `mk-domain` (no database or HTTP crates).
   - Never use `f32`/`f64`, `unwrap()`, or `expect()`.
   - Never log or persist PDF e-Statement passwords.

4. **Verify:**
   Run `./scripts/check.sh` and confirm all new fixture tests pass with zero warnings.
