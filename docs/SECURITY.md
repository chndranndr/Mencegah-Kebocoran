# Security & Privacy Specification

Derived from PRD v1.2 Section 6 & Section 8. Hard boundaries are enforced mechanically via `.agents/hooks.json` (`PreToolUse` safety gate), `./scripts/check-invariants.sh`, and `REVIEW.md`.

## Data & Credential Security
- **Transport:** TLS 1.3 for all client-to-API traffic in production.
- **User passwords:** Hashed with `Argon2id` (never plaintext, MD5, SHA-256, or bcrypt).
- **IMAP credentials (Phase 3):** Encrypted at rest with `AES-256-GCM` using a key loaded from environment/secret storage (never committed).
- **BCA PDF e-Statement passwords:** Accepted per request, held strictly in RAM during PDF decryption, immediately dropped/zeroized, and never written to PostgreSQL, `raw_ingestion_events`, or logs.
- **No banking credentials:** Never prompt for, store, or proxy BCA PIN, m-PIN, KeyBCA, or ShopeePay PIN.

## Android Privacy Contract
- **Forbidden permissions:** `READ_SMS` must never appear in any Android manifest.
- **Strict allowlist before read:** `NotificationListenerService` checks `statusBarNotification.packageName` against `{com.bca.mybca.omni.android, com.bca, com.shopeepay.id, com.shopee.id}` first and immediately discards all other packages in memory without reading extras or transmitting them.
- **Device lock:** Mobile app requires biometric/PIN lock for local access.

## Repository Hygiene
- `.env` and `.env.*` are gitignored and blocked by `.agents/hooks/safety-gate.py` (`PreToolUse` deny rule).
- Only synthetic/anonymized data may live in `fixtures/anonymized/`.
