# Reference: ShopeePay & SPayLater Data Formats

Covers the standalone **ShopeePay** app and optional transaction notifications from the main **Shopee** app.

## 1. Account Modeling
- **Saldo ShopeePay:** `account_type = ewallet` (liquid asset).
- **SPayLater:** `account_type = credit_card` (liability).
  - QRIS / online purchases via SPayLater record as `expense` on the SPayLater account at purchase time.
  - Repayments from BCA or ShopeePay Saldo record as `transfer` (`BCA/ShopeePay -> SPayLater`) to avoid double-counting expenses.

## 2. Android Notifications (`ShopeePayNotificationParser`)
- **Package allowlist:**
  - `com.shopeepay.id` (ShopeePay – Dompet Serba Bisa)
  - `com.shopee.id` (optional, strictly filtered for ShopeePay/SPayLater transactional alerts)
- **Strict promo filtering (required both on Android and server):**
  - Drop `FLAG_GROUP_SUMMARY` notifications.
  - Require explicit transactional allowlist keywords (e.g., `"Pembayaran berhasil"`, `"Isi Saldo"`, `"Transfer berhasil"`, `"Pengembalian dana"`, `"Cashback"`, `"Tagihan"`) before parsing; silently classify marketing/flash-sale/voucher notifications as `ignored_promo`.
- **Supported transaction types:** QRIS payment (merchant + amount), top-up (`Isi Saldo`), transfer to bank / peer, pulsa & PLN bills, cashback/refund, and ShopeeFood payments.

## 3. Internal Transfer Reconciliation (`BCA <-> ShopeePay`)
- **BCA -> ShopeePay Top-Up:** Outgoing BCA transaction matching ShopeePay VA + incoming ShopeePay top-up within `±30 minutes` with equal amount (or Rp1.000 admin fee delta) merges into one `transfer` (`BCA -> ShopeePay`), booking any Rp1.000 admin fee under `Biaya Admin Bank`.
- **ShopeePay -> BCA Withdrawal / Transfer:** Outgoing ShopeePay transfer + incoming BCA credit within `±30 minutes` with identical amount merges into one `transfer` (`ShopeePay -> BCA`).

## 4. Synthetic Fixtures
Keep anonymized notification and promo rejection test payloads under `fixtures/anonymized/shopeepay/`.
