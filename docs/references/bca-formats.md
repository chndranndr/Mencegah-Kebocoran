# Reference: Bank BCA Data Formats

Covers `myBCA`, `BCA mobile`, and `KlikBCA Individual` (Tabungan/Giro and Kartu Kredit / Paylater BCA).

## 1. CSV & PDF e-Statement (`BcaStatementParser`)
- **Sources:** Monthly PDF e-Statement from `myBCA` or `KlikBCA Individual`, and KlikBCA CSV mutation exports.
- **Password-protected PDFs:** Decrypt strictly in RAM using user-supplied password on the request; never log, persist, or include in `raw_ingestion_events`.
- **Multi-line mutation entries:** BCA descriptions often wrap across multiple lines, e.g.:
  - `TRSF E-BANKING DB` / `TRSF E-BANKING CR`
  - `QRIS`
  - `BI-FAST`
  - `DEBIT CARD`
  - `BUNGA`, `PAJAK BUNGA`, `BIAYA ADM`
- **Direction markers:** Explicit `DB` (debit / outflow) and `CR` (credit / inflow) markers.
- **Number normalization:** Must parse both Indonesian (`1.250.000,00`) and international (`1,250,000.00`) formats into `rust_decimal::Decimal`.
- **ShopeePay top-up detection:** Look for ShopeePay Virtual Account patterns (e.g., `SHOPEEPAY` or ShopeePay VA prefix) on outgoing `DB` rows to trigger `±30m` internal transfer reconciliation.

## 2. Android Notifications (`BcaNotificationParser`)
- **Package allowlist:**
  - `com.bca.mybca.omni.android` (`myBCA`)
  - `com.bca` (`BCA mobile`)
- **Extraction fields:** Amount, direction (incoming/outgoing transfer, QRIS, Virtual Account, bill payment), merchant/counterparty, timestamp, and reference number when present.
- **Android capture rules:** Prefer `EXTRA_BIG_TEXT` over `EXTRA_TEXT`; drop `FLAG_GROUP_SUMMARY` and marketing promos.

## 3. Official Email Notifications (`BcaEmailParser`)
- **Scope:** Official BCA domain transaction notifications (myBCA, Kartu Kredit BCA) and monthly billing statement alerts.
- **Fallback role:** Deduplicated against real-time Android notifications and monthly e-Statements via `(provider_ref)` or `(account_id, amount, ±24h)`.

## 4. Synthetic Fixtures
Keep anonymized test samples under `fixtures/anonymized/bca/`. Never commit real personal statements or unmasked account numbers.
