# Frozen HTTP REST API Contract (Phase 1)

This document is the canonical HTTP JSON interface contract between the Rust backend (`mk-api`), the Next.js web frontend (`apps/web`), and the automated acceptance / E2E test suites for Phase 1 of **Mencegah Kebocoran**.

Related system-of-record documents:
- Database schema: [db-schema.md](db-schema.md)
- Product requirements (PRD v1.2): [prd.md](../product-specs/prd.md)
- Architecture & crate boundaries: [ARCHITECTURE.md](../../ARCHITECTURE.md)
- BCA statement formats: [bca-formats.md](../references/bca-formats.md)
- ShopeePay notification formats: [shopeepay-formats.md](../references/shopeepay-formats.md)
- Security & privacy controls: [SECURITY.md](../SECURITY.md)
- Reliability & SLO targets: [RELIABILITY.md](../RELIABILITY.md)
- Active Phase 1 execution plan: [phase-1-core-ledger-bca.md](../exec-plans/active/phase-1-core-ledger-bca.md)

---

## 1. Overview, Base URL, Transport & Authentication

- **Base URL:** `http://127.0.0.1:8080` (configurable via `API_BIND_ADDR`).
- **Web Proxy & CORS:**
  - `apps/web` (`http://localhost:3000`) proxies `/api/:path*` to `BACKEND_API_URL` (default `http://127.0.0.1:8080`).
  - `mk-api` configures CORS via `CORS_ALLOWED_ORIGINS` (default `http://localhost:3000`), allowing methods `GET, POST, PUT, PATCH, DELETE, OPTIONS` and headers `Authorization, Content-Type`.
- **Content Types:**
  - Standard JSON API requests and responses: `application/json; charset=utf-8`
  - Statement upload (`POST /api/ingest/statement`): `multipart/form-data`
  - Export download (`GET /api/export`): `text/csv; charset=utf-8` or `application/json; charset=utf-8` with `Content-Disposition: attachment; filename="..."`
  - `204 No Content`: empty response body.
- **Authentication & Tenant Isolation:**
  - Public endpoints (no `Authorization` header required): `GET /health`, `POST /api/auth/register`, `POST /api/auth/login`.
  - All other `/api/*` endpoints require `Authorization: Bearer <jwt>` (HS256 signed with `JWT_SECRET`, `sub` = user UUID, `exp` = 24 hours by default).
  - Every query and mutation is strictly scoped to the authenticated `user_id`. Missing UUIDs or resources belonging to another user return `404 NOT_FOUND` (never `403`, to prevent UUID enumeration).
- **Axum 0.8 Routing Note:** Path parameters are written as `:id` in this contract table for readability; `mk-api` registers them using Axum 0.8 `/{id}` syntax.

---

## 2. Serialization, Precision & Error Envelope

### 2.1 Strict Data Types (Zero Floats for Money)

- **Monetary Amounts:** ALWAYS serialized as JSON **strings** normalized to exact 2 decimal places (e.g., `"0.00"`, `"1250000.00"`, `"-100000.00"`). NEVER JSON numbers/floats.
  - Request inputs accept strict ASCII decimal strings matching `^-?(0|[1-9][0-9]{0,28})(\.[0-9]{1,2})?$` (optional leading `-`, integer part `0` or `[1-9][0-9]{0,28}` with no redundant leading zeros and at most 29 integer digits, optional `.` followed by 1 to 2 ASCII digits, e.g., `"0"`, `"100"`, `"100.5"`, `"100.50"`), normalize `"-0"` / `"-0.00"` to `"0.00"`, and reject raw JSON numbers, redundant leading zeros (e.g., `"00"`, `"01.00"`), >29 integer digits, scientific notation (e.g., `"1e5"`), underscores (e.g., `"100_000.00"`), leading `+`, bare dots (`".5"`, `"5."`), or strings with more than 2 fractional digits (including trailing zeros like `"100.000"`) with `400 VALIDATION_ERROR`.
- **Percentages (`usage_pct`, `share_pct`):** ALWAYS JSON **strings** normalized to exact 2 decimal places (e.g., `"0.00"`, `"82.50"`).
- **FX Exchange Rates (`rate_to_idr`):** ALWAYS JSON **strings** normalized to exact 6 decimal places (e.g., `"1.000000"`, `"16000.000000"`).
  - Request inputs accept strict ASCII decimal strings matching `^-?(0|[1-9][0-9]{0,28})(\.[0-9]{1,6})?$` (no redundant leading zeros, at most 29 integer digits, optional `.` followed by 1 to 6 ASCII digits) strictly greater than `0`; raw JSON numbers, redundant leading zeros, >29 integer digits, scientific notation, underscores, or strings with more than 6 fractional digits (including trailing zeros) return `400 VALIDATION_ERROR`.
- **Timestamps:** RFC 3339 UTC strings (e.g., `"2026-12-01T08:30:00Z"`).
- **Dates:** ISO-8601 `YYYY-MM-DD` strings (e.g., `"2026-12-01"`).
- **Identifiers:** UUID v4 strings.
- **PATCH Nullability Rule (RFC 7396-style):** On `PATCH` endpoints (`accounts`, `categories`, `transactions`, etc.), omitting an optional key leaves the column unchanged, whereas passing an explicit `null` clears a nullable column to SQL `NULL`.

### 2.2 Canonical Enums

| Enum | Allowed JSON String Values |
| :--- | :--- |
| `Currency` | `"IDR"`, `"USD"`, `"JPY"`, `"SGD"` |
| `AccountType` | `"cash"`, `"bank"`, `"ewallet"`, `"credit_card"`, `"investment"`, `"loan"` |
| `TransactionKind` | `"income"`, `"expense"`, `"transfer"` |
| `CategoryDirection` | `"income"`, `"expense"` |
| `IngestionSource` | `"manual"`, `"receipt_ocr"`, `"statement_csv"`, `"statement_pdf"`, `"android_notification"`, `"email_imap"` |
| `ReconciliationStatus` | `"unreconciled"`, `"reconciled"`, `"needs_review"` |
| `ParseStatus` (`IngestionStatus` in `mk-domain`, aliased as `ParseStatus`) | `"pending"`, `"parsed"`, `"needs_review"`, `"ignored_promo"` |
| `PreviewRowStatus` | `"Baru"`, `"Duplikat"`, `"Transfer Terdeteksi"`, `"Perlu Review"` |
| `RuleMatchType` | `"keyword"`, `"regex"` |
| `RuleTargetField` | `"merchant"`, `"memo"`, `"any"` |

### 2.3 Canonical Error Envelope

Every `4xx` and `5xx` response returns:

```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Human-readable safe error message"
  }
}
```

**Security rule:** Error responses and structured logs MUST NEVER echo PDF passwords, user passwords, Argon2 hashes, JWT tokens, encryption keys, raw SQL queries, or internal stack traces.

| HTTP Status | `error.code` | When Returned |
| :--- | :--- | :--- |
| `400` | `VALIDATION_ERROR` | Missing/invalid fields, out-of-range values (`closing_day`, `page`, `per_page`), `amount <= 0`, raw JSON number for money/rate, split sum mismatch, invalid regex, category depth > 2 or direction mismatch, self-transfer, invalid `format`/`range`/`month`, attempting to change `IDR` FX rate away from `"1.000000"` |
| `400` | `INVALID_FORMAT` | Corrupted or unsupported CSV/PDF statement upload |
| `400` | `CURRENCY_MISMATCH` | Transaction currency does not match account currency, or cross-currency transfer in Phase 1 |
| `400` | `ARITHMETIC_OVERFLOW` | Fixed-precision decimal overflow during balance or total calculation |
| `401` | `UNAUTHORIZED` | Missing, malformed, or expired JWT, or invalid email/password on login |
| `403` | `PACKAGE_NOT_ALLOWLISTED` | `POST /api/ingest/notification` with `package_name` outside `ANDROID_PACKAGE_ALLOWLIST` |
| `404` | `NOT_FOUND` | Resource UUID does not exist or belongs to another user |
| `409` | `CONFLICT` | Duplicate email, duplicate group/category/budget, duplicate `(account_id, provider_ref)`, or `DELETE` blocked by foreign key (`accounts` with transactions, `categories` referenced by `transaction_splits`) |
| `422` | `INVALID_PASSWORD` | Password-protected BCA PDF missing a password or given a wrong password (password NEVER echoed) |
| `500` | `INTERNAL_ERROR` | Unexpected server error with generic safe message |
| `503` | `SERVICE_UNAVAILABLE` | `GET /health` when PostgreSQL connectivity check fails |

---

## 3. Signed Ledger Balance Convention & Net Worth

The Signed Ledger Balance Convention applies uniformly across **all** `AccountType` values (`cash`, `bank`, `ewallet`, `credit_card`, `investment`, `loan`):

- `income`: `account.balance += amount`
- `expense`: `account.balance -= amount`
- `transfer` (`account_id` -> `counterparty_account_id`): `source.balance -= amount` and `counterparty.balance += amount`

**Credit Card / SPayLater Example:**
1. Account starts at `"0.00"`.
2. A Rp100.000 purchase posted as `expense` decreases balance to `"-100000.00"` and counts toward `total_expense` once.
3. A Rp100.000 repayment posted as `transfer` from BCA to SPayLater decreases BCA by `100000.00` and increases SPayLater back to `"0.00"`, without inflating `total_expense`.

**IDR Conversion & Net Worth:**
- `idr_balance = round_dp_2(balance * rate_to_idr(account.currency))` using `MidpointAwayFromZero`.
- `net_worth_idr = SUM(account.idr_balance)` across all accounts in scope.

**ACID Guarantee:** Every balance-affecting mutation executes inside a single PostgreSQL transaction locking affected account rows in deterministic UUID order (`ORDER BY id FOR UPDATE`). Any validation, split-sum, or persistence failure rolls back completely.

---

## 4. Custom `closing_day` Period Calculation

Given `month = YYYY-MM` (default: current UTC month) and the authenticated user's `closing_day` (`1..=31`):

- If `closing_day == 1`:
  - `start = YYYY-MM-01`
  - `end = last_day_of(YYYY, MM)`
- If `closing_day > 1`:
  - Let `prev = (YYYY, MM) - 1 month`.
  - `start = clamp_day(prev.year, prev.month, closing_day)`
  - `end = clamp_day(YYYY, MM, closing_day) - 1 day`

Examples (gapless, overlap-free, panic-free):
- `month=2026-12`, `closing_day=1` -> `2026-12-01` .. `2026-12-31`
- `month=2026-12`, `closing_day=25` -> `2026-11-25` .. `2026-12-24`
- `month=2026-02`, `closing_day=31` -> `2026-01-31` .. `2026-02-27` (and `month=2026-03` starts `2026-02-28` .. `2026-03-30`).

---

## 5. Endpoint Specifications

### 5.1 Health, Auth & User Profile

#### 1. `GET /health` (Public)
- **Response `200 OK`:**
  ```json
  { "status": "ok", "db": "ok" }
  ```
- **Errors:** `503 SERVICE_UNAVAILABLE` if PostgreSQL ping fails.

#### 2. `POST /api/auth/register` (Public)
- **Request:**
  ```json
  {
    "email": "user@example.com",
    "password": "strong-password-123",
    "default_currency": "IDR",
    "closing_day": 1
  }
  ```
  - `email`: required valid email string (case-insensitive uniqueness).
  - `password`: required, 8 to 128 characters.
  - `default_currency`: optional `Currency`, default `"IDR"`.
  - `closing_day`: optional integer `1..=31`, default `1`.
- **ACID Side Effect:** Hashes password with Argon2id, inserts `users` row, and seeds starter Indonesian Kakeibo 2-level categories in the same transaction:
  - `expense`:
    - `Makanan & Minuman` -> `Kopi & Jajan`, `Makan Harian`, `Belanja Dapur`
    - `Transportasi` -> `Bensin & Parkir`, `Transportasi Online`, `Tol`
    - `Tagihan & Utilitas` -> `Listrik & Air`, `Internet & Pulsa`
    - `Belanja` -> `Kebutuhan Rumah`, `E-Commerce`
    - `Biaya Admin Bank` *(required for Rp1.000 BCA to ShopeePay top-up fee reconciliation)*
    - `Kesehatan`
    - `Hiburan`
    - `Lainnya`
  - `income`: `Gaji`, `Bunga & Cashback`, `Pendapatan Lainnya`
- **Response `201 Created`:**
  ```json
  {
    "token": "<jwt>",
    "user": {
      "id": "uuid",
      "email": "user@example.com",
      "default_currency": "IDR",
      "closing_day": 1,
      "created_at": "2026-12-01T00:00:00Z"
    }
  }
  ```
- **Errors:** `400 VALIDATION_ERROR`, `409 CONFLICT` (duplicate email).

#### 3. `POST /api/auth/login` (Public)
- **Request:** `{ "email": "user@example.com", "password": "strong-password-123" }`
- **Response `200 OK`:** `{ "token": "<jwt>", "user": UserDto }`
- **Errors:** `400 VALIDATION_ERROR`, `401 UNAUTHORIZED` (generic invalid credentials message).

#### 4. `GET /api/me` (Auth)
- **Response `200 OK`:** `{ "user": UserDto }`

#### 5. `PATCH /api/me` (Auth)
- **Request:** `{ "default_currency": "USD", "closing_day": 25 }` (all fields optional; `closing_day` in `1..=31`).
- **Response `200 OK`:** `{ "user": UserDto }`
- **Errors:** `400 VALIDATION_ERROR`.

---

### 5.2 Account Groups & Accounts

#### 6. `GET /api/account-groups` (Auth)
- **Response `200 OK`:** ordered `created_at ASC, name ASC`:
  ```json
  {
    "groups": [
      { "id": "uuid", "name": "Personal", "created_at": "2026-12-01T00:00:00Z" }
    ]
  }
  ```

#### 7. `POST /api/account-groups` (Auth)
- **Request:** `{ "name": "Personal" }` (trimmed non-empty, 1..=100 chars).
- **Response `201 Created`:** `{ "group": AccountGroupDto }`
- **Errors:** `400 VALIDATION_ERROR`, `409 CONFLICT` (duplicate group name for user).

#### 8. `PATCH /api/account-groups/:id` (Auth)
- **Request:** `{ "name": "Family" }` (1..=100 chars).
- **Response `200 OK`:** `{ "group": AccountGroupDto }`
- **Errors:** `400 VALIDATION_ERROR`, `404 NOT_FOUND`, `409 CONFLICT`.

#### 9. `DELETE /api/account-groups/:id` (Auth)
- Sets `accounts.group_id = NULL` for member accounts and deletes the group.
- **Response `204 No Content`**
- **Errors:** `404 NOT_FOUND`.

#### 10. `GET /api/accounts` (Auth)
- **Query Params:** `?group_id=<uuid>&account_type=<AccountType>` (both optional).
- **Response `200 OK`:**
  ```json
  {
    "accounts": [
      {
        "id": "uuid",
        "group_id": "uuid",
        "name": "BCA Tahapan",
        "account_type": "bank",
        "currency": "IDR",
        "balance": "17349000.00",
        "idr_balance": "17349000.00",
        "institution": "Bank BCA",
        "created_at": "2026-12-01T00:00:00Z",
        "updated_at": "2026-12-01T00:00:00Z"
      }
    ]
  }
  ```

#### 11. `POST /api/accounts` (Auth)
- **Request:**
  ```json
  {
    "name": "BCA Tahapan",
    "account_type": "bank",
    "currency": "IDR",
    "initial_balance": "5000000.00",
    "group_id": null,
    "institution": "Bank BCA"
  }
  ```
  - `initial_balance`: optional decimal string, default `"0.00"` (signed negative values allowed for existing liabilities). Sets initial cached balance without creating a cashflow transaction.
- **Response `201 Created`:** `{ "account": AccountDto }`
- **Errors:** `400 VALIDATION_ERROR`, `404 NOT_FOUND` (missing `group_id`).

#### 12. `PATCH /api/accounts/:id` (Auth)
- **Request:** `{ "name"?: string, "group_id"?: Uuid | null, "institution"?: string | null }` (`balance`, `currency`, and `account_type` are immutable after creation).
- **Response `200 OK`:** `{ "account": AccountDto }`
- **Errors:** `400 VALIDATION_ERROR`, `404 NOT_FOUND`.

#### 13. `DELETE /api/accounts/:id` (Auth)
- **Response `204 No Content`**
- **Errors:** `404 NOT_FOUND`, `409 CONFLICT` (account is referenced by existing transactions as `account_id` or `counterparty_account_id`).

---

### 5.3 Categories & Category Rules

#### 14. `GET /api/categories` (Auth)
- **Query Params:** `?direction=income|expense` (optional).
- **Response `200 OK`:** ordered parent categories first, then `name ASC`:
  ```json
  {
    "categories": [
      {
        "id": "uuid",
        "parent_id": null,
        "name": "Makanan & Minuman",
        "direction": "expense",
        "created_at": "2026-12-01T00:00:00Z"
      }
    ]
  }
  ```

#### 15. `POST /api/categories` (Auth)
- **Request:** `{ "name": "Kopi & Jajan", "direction": "expense", "parent_id": "uuid" }` (`parent_id` optional).
- **Validation:** Max 2 levels (`parent.parent_id == null`) and `parent.direction == direction`.
- **Response `201 Created`:** `{ "category": CategoryDto }`
- **Errors:** `400 VALIDATION_ERROR`, `404 NOT_FOUND` (missing parent), `409 CONFLICT` (duplicate name under same parent).

#### 16. `PATCH /api/categories/:id` (Auth)
- **Request:** `{ "name"?: string, "parent_id"?: Uuid | null }`.
- **Validation:** Rejects self-parent, depth > 2 (including moving a category that already has children under another parent), and parent/child direction mismatch.
- **Response `200 OK`:** `{ "category": CategoryDto }`
- **Errors:** `400 VALIDATION_ERROR`, `404 NOT_FOUND`, `409 CONFLICT`.

#### 17. `DELETE /api/categories/:id` (Auth)
- **Response `204 No Content`**
- **Errors:** `404 NOT_FOUND`, `409 CONFLICT` (referenced by `transaction_splits`).

#### 18. `GET /api/category-rules` (Auth)
- **Response `200 OK`:** ordered `priority ASC, created_at ASC`:
  ```json
  {
    "rules": [
      {
        "id": "uuid",
        "category_id": "uuid",
        "priority": 10,
        "match_type": "keyword",
        "pattern": "kopi kenangan",
        "field": "any",
        "is_active": true,
        "created_at": "2026-12-01T00:00:00Z"
      }
    ]
  }
  ```

#### 19. `POST /api/category-rules` (Auth)
- **Request:**
  ```json
  {
    "category_id": "uuid",
    "priority": 10,
    "match_type": "keyword",
    "pattern": "kopi kenangan",
    "field": "any",
    "is_active": true
  }
  ```
  - `priority`: optional integer `>= 0`, default `100` (lower number = higher priority).
  - `pattern`: required, 1..=256 chars; validated with Rust `regex::RegexBuilder` when `match_type == "regex"` (`400 VALIDATION_ERROR` on invalid regex).
  - `field`: optional `RuleTargetField`, default `"any"`.
  - `is_active`: optional boolean, default `true`.
- **Response `201 Created`:** `{ "rule": CategoryRuleDto }`
- **Errors:** `400 VALIDATION_ERROR`, `404 NOT_FOUND` (missing `category_id`).

#### 20. `PATCH /api/category-rules/:id` (Auth)
- **Request:** partial fields (`category_id`, `priority`, `match_type`, `pattern`, `field`, `is_active`). Re-validates regex compilation whenever effective `match_type == "regex"`.
- **Response `200 OK`:** `{ "rule": CategoryRuleDto }`
- **Errors:** `400 VALIDATION_ERROR`, `404 NOT_FOUND`.

#### 21. `DELETE /api/category-rules/:id` (Auth)
- **Response `204 No Content`**
- **Errors:** `404 NOT_FOUND`.

#### 22. `POST /api/category-rules/apply` (Auth)
- **Request:** `{ "only_uncategorized": true }` (`only_uncategorized` optional, default `true`).
- Evaluates active rules in `priority ASC, created_at ASC` order against non-transfer, non-split user transactions where `rule_category.direction == tx.kind` (`keyword` = case-insensitive substring match; `regex` = compiled Rust regex match on `merchant`, `memo`, or both).
- **Response `200 OK`:** `{ "updated_count": 12 }`

---

### 5.4 Transactions & Splits

#### Shared `TransactionDto` Shape

```json
{
  "id": "uuid",
  "account_id": "uuid",
  "counterparty_account_id": null,
  "category_id": null,
  "kind": "expense",
  "amount": "150000.00",
  "currency": "IDR",
  "idr_amount": "150000.00",
  "occurred_at": "2026-12-01T08:30:00Z",
  "posted_at": null,
  "merchant": "Indomaret",
  "memo": "Belanja harian",
  "provider_ref": null,
  "reconciliation_status": "unreconciled",
  "source_event_id": null,
  "splits": [
    {
      "id": "uuid",
      "category_id": "uuid",
      "amount": "100000.00",
      "memo": "Groceries"
    },
    {
      "id": "uuid",
      "category_id": "uuid",
      "amount": "50000.00",
      "memo": "Household"
    }
  ],
  "created_at": "2026-12-01T08:31:00Z",
  "updated_at": "2026-12-01T08:31:00Z"
}
```
`splits` is always present as a JSON array (`[]` when unsplit).

#### 23. `GET /api/transactions` (Auth)
- **Query Params:**
  - `account_id`: UUID (matches `account_id` OR `counterparty_account_id`)
  - `group_id`: UUID (matches accounts belonging to group on either leg)
  - `category_id`: UUID (matches direct `category_id`, any subcategory when `category_id` is a parent category, or `transaction_splits.category_id`)
  - `kind`: `income | expense | transfer`
  - `reconciliation_status`: `unreconciled | reconciled | needs_review`
  - `from` / `to`: `YYYY-MM-DD` (inclusive full UTC day) or RFC 3339 timestamp
  - `search`: case-insensitive substring match against `merchant` or `memo`
  - `page`: integer `>= 1`, default `1`
  - `per_page`: integer `1..=500`, default `50` (`400 VALIDATION_ERROR` outside bounds)
- **Sort Order:** `occurred_at DESC, created_at DESC, id DESC`.
- **Response `200 OK`:**
  ```json
  {
    "transactions": [ ... ],
    "total": 42,
    "page": 1,
    "per_page": 50
  }
  ```

#### 24. `POST /api/transactions` (Auth)
- **Request:**
  ```json
  {
    "account_id": "uuid",
    "counterparty_account_id": null,
    "category_id": null,
    "kind": "expense",
    "amount": "150000.00",
    "currency": "IDR",
    "occurred_at": "2026-12-01T08:30:00Z",
    "posted_at": null,
    "merchant": "Indomaret",
    "memo": "Belanja harian",
    "provider_ref": null,
    "splits": [
      { "category_id": "uuid", "amount": "100000.00", "memo": "Groceries" },
      { "category_id": "uuid", "amount": "50000.00", "memo": "Household" }
    ]
  }
  ```
- **ACID Validation & Side Effects (single SQL transaction):**
  - `amount` MUST be strictly positive (`> "0.00"`).
  - `currency` defaults to `account.currency`; mismatch returns `400 CURRENCY_MISMATCH`.
  - When `kind == "transfer"`: `counterparty_account_id` is required, must differ from `account_id` (`400 VALIDATION_ERROR`), must share the same currency in Phase 1 (`400 CURRENCY_MISMATCH`), and `splits` must be empty (`400 VALIDATION_ERROR`).
  - When `splits` is non-empty: every split `amount > "0.00"`, `SUM(splits.amount) == amount` (`400 VALIDATION_ERROR` otherwise), all split `category_id` values must exist (`404 NOT_FOUND`), and `category_id` on the parent transaction is cleared or kept null. Any error rolls back the entire SQL transaction so account balances remain unchanged.
  - Auto-categorization: when `kind != "transfer"`, `category_id == null`, and `splits` is empty, active `category_rules` run in priority order; unmatched rows are marked `reconciliation_status = "needs_review"`.
  - Auto transfer reconciliation (`BCA <-> ShopeePay`, `±30m` window, `0` or `Rp1.000` admin fee -> `Biaya Admin Bank` expense): when a newly posted BCA or ShopeePay leg matches an existing unreconciled counterpart, both legs merge atomically into one reconciled `transfer` plus optional `"1000.00"` `Biaya Admin Bank` expense without double-counting balances.
- **Response `201 Created`:**
  ```json
  {
    "transaction": { "...": "TransactionDto" },
    "reconciled_transfer": false,
    "admin_fee_transaction": null
  }
  ```
- **Errors:** `400 VALIDATION_ERROR`, `400 CURRENCY_MISMATCH`, `400 ARITHMETIC_OVERFLOW`, `404 NOT_FOUND`, `409 CONFLICT` (duplicate `(account_id, provider_ref)`).

#### 25. `GET /api/transactions/:id` (Auth)
- **Response `200 OK`:** `{ "transaction": TransactionDto }`
- **Errors:** `404 NOT_FOUND`.

#### 26. `PATCH /api/transactions/:id` (Auth)
- **Request:** partial transaction fields plus optional `splits` array (passing `splits: []` clears existing splits; passing non-empty `splits` replaces splits atomically after verifying exact sum == effective `amount`).
- Locks affected account rows `FOR UPDATE`, reverses previous signed balance delta, validates new fields/splits, and applies new balance delta inside one PostgreSQL transaction.
- **Response `200 OK`:** `{ "transaction": TransactionDto }`
- **Errors:** `400 VALIDATION_ERROR`, `400 CURRENCY_MISMATCH`, `404 NOT_FOUND`, `409 CONFLICT`.

#### 27. `DELETE /api/transactions/:id` (Auth)
- Locks affected account rows `FOR UPDATE`, reverses the transaction's signed balance effect, and deletes the transaction (cascading `transaction_splits`) inside one PostgreSQL transaction.
- **Response `204 No Content`**
- **Errors:** `404 NOT_FOUND`.

---

### 5.5 Data Ingestion & Raw Events

#### 28. `POST /api/ingest/statement` (Auth, SLO: `< 3s` for `< 500` rows)
- **Content-Type:** `multipart/form-data`
  - `file` (required): KlikBCA CSV or myBCA/KlikBCA PDF bytes (max 20 MiB).
  - `account_id` (required): UUID of the target account owned by the authenticated user.
  - `password` (optional): UTF-8 PDF password for encrypted BCA e-Statements. Kept strictly in RAM using `zeroize::Zeroizing<String>` and dropped immediately after decryption; NEVER persisted to PostgreSQL, `raw_ingestion_events`, logs, or error responses.
  - `commit` (optional): `"false"` (default: dry-run preview with zero ledger/balance mutation) or `"true"` (ACID commit).
- **Status Codes:**
  - `200 OK` when `commit = "false"` (dry-run preview).
  - `201 Created` when `commit = "true"` (ACID commit).
- **Response Body:**
  ```json
  {
    "format": "bca_csv",
    "committed": false,
    "summary": {
      "total": 4,
      "baru": 2,
      "duplikat": 1,
      "transfer_terdeteksi": 1,
      "perlu_review": 0
    },
    "rows": [
      {
        "row_index": 0,
        "status": "Transfer Terdeteksi",
        "transaction": {
          "id": null,
          "kind": "expense",
          "amount": "101000.00",
          "currency": "IDR",
          "occurred_at": "2026-12-01T00:00:00Z",
          "posted_at": "2026-12-01T00:00:00Z",
          "merchant": "ShopeePay VA",
          "memo": "TRSF E-BANKING DB 122081234567890 SHOPEEPAY",
          "provider_ref": "BCA-20261201-001"
        },
        "matched_existing_id": null,
        "transfer_candidate": {
          "counterparty_account_id": "uuid",
          "counterparty_transaction_id": "uuid",
          "transfer_amount": "100000.00",
          "direction": "bca_to_shopeepay"
        },
        "suggested_category_id": null,
        "admin_fee": "1000.00",
        "error_reason": null
      }
    ],
    "account_balance": "17349000.00"
  }
  ```
  - `format`: `"bca_csv"` or `"bca_pdf"`.
  - `rows[].status`: `"Baru" | "Duplikat" | "Transfer Terdeteksi" | "Perlu Review"`.
  - `account_balance`: projected balance in preview mode (`committed: false`), or committed post-import account balance (`committed: true`).
- **Commit Semantics (`commit = "true"`):**
  - Raw rows (never including PDF passwords) are archived idempotently in `raw_ingestion_events` before parsing outcomes are applied.
  - `Baru`: inserted into `transactions` and account balance updated atomically.
  - `Duplikat`: skipped (zero duplicate rows inserted); existing transaction is enriched with missing metadata and marked `reconciliation_status = "reconciled"`.
  - `Transfer Terdeteksi`: if a matching ShopeePay counterpart exists in DB (`±30m` for exact timestamps or same-day / `±24h` posting-date window for date-only statements, with `0.00` or `"1000.00"` fee), merges into 1 reconciled `transfer` plus optional `"1000.00"` `Biaya Admin Bank` expense. If no counterpart exists yet, inserts the BCA outflow so BCA balance reconciles to the exact cent until the ShopeePay leg arrives.
  - `Perlu Review`: archived in `raw_ingestion_events` with `parse_status = "needs_review"`; never aborts valid rows in the same file.
- **Errors:** `400 VALIDATION_ERROR`, `400 INVALID_FORMAT`, `404 NOT_FOUND`, `422 INVALID_PASSWORD`.

#### 29. `POST /api/ingest/notification` (Auth, SLO: `< 150ms` p95)
- **Request:**
  ```json
  {
    "package_name": "com.shopeepay.id",
    "title": "Pembayaran Berhasil",
    "text": "Pembayaran sebesar Rp25.000 di Kopi Kenangan berhasil",
    "received_at": "2026-12-01T09:00:00Z",
    "is_group_summary": false
  }
  ```
  - `is_group_summary`: optional boolean, defaults to `false` when omitted (`mk-api` MUST deserialize with `#[serde(default)]` so payloads omitting `is_group_summary`, per `PROJECT.md`, succeed).
- **Privacy Allowlist Gate:** Checks `package_name` against `ANDROID_PACKAGE_ALLOWLIST` (`com.bca.mybca.omni.android`, `com.bca`, `com.shopeepay.id`, `com.shopee.id`) **before** any persistence. Non-allowlisted packages are discarded immediately with `403 PACKAGE_NOT_ALLOWLISTED` and NEVER stored.
- **Response `202 Accepted`:**
  ```json
  { "event_id": "uuid", "status": "pending" }
  ```
- **Errors:** `400 VALIDATION_ERROR`, `403 PACKAGE_NOT_ALLOWLISTED`.

#### 30. `GET /api/ingestion-events` (Auth)
- **Query Params:** `?status=<ParseStatus>&source=<IngestionSource>&page=1&per_page=50` (all optional).
- **Response `200 OK`:**
  ```json
  {
    "events": [
      {
        "id": "uuid",
        "account_id": "uuid",
        "provider_key": "bca_statement_csv",
        "source": "statement_csv",
        "parse_status": "needs_review",
        "parse_error": "unparseable amount column",
        "raw_payload": "...",
        "reparse_count": 0,
        "created_at": "2026-12-01T10:00:00Z",
        "updated_at": "2026-12-01T10:00:00Z"
      }
    ]
  }
  ```

#### 31. `POST /api/ingestion-events/:id/reparse` (Auth)
- **Request:** `{}`
- Increments `reparse_count`, re-runs the registered parser plus dedup/category rules, updates `parse_status` / `parse_error`, and persists a transaction if newly parsed.
- **Response `200 OK`:** `{ "event": IngestionEventDto, "transaction": TransactionDto | null }`
- **Errors:** `404 NOT_FOUND`.

---

### 5.6 Dashboard, Calendar & Budgets

#### 32. `GET /api/dashboard/summary` (Auth, SLO: `< 500ms` p95)
- **Query Params:** `?month=YYYY-MM&group_id=<uuid>` (both optional; `month` defaults to current UTC month).
- **Aggregation Rules:**
  - Period bounds computed via Section 4 using user's `closing_day`.
  - Excludes `kind == "transfer"` from `total_income`, `total_expense`, and `category_breakdown`.
  - Uses `transaction_splits` instead of parent category when splits exist (zero double-counting).
  - `safe_to_spend_daily`: uses the user's overall monthly budget (`category_id IS NULL`) when present; otherwise computes `max(0, total_income - total_expense) / remaining_days` where `remaining_days = clamp(days(max(ref_date, start)..=end), 1, total_days)` if `ref_date <= end` else `0` (`"0.00"` if negative or `remaining_days == 0`; never divides by zero).
- **Response `200 OK`:**
  ```json
  {
    "period": {
      "start": "2026-12-01",
      "end": "2026-12-31",
      "closing_day": 1
    },
    "total_income": "15000000.00",
    "total_expense": "4500000.00",
    "net_cashflow": "10500000.00",
    "net_worth_idr": "25000000.00",
    "safe_to_spend_daily": "350000.00",
    "category_breakdown": [
      {
        "category_id": "uuid",
        "category_name": "Makanan & Minuman",
        "direction": "expense",
        "total_idr": "1500000.00",
        "share_pct": "33.33",
        "transaction_count": 18
      }
    ],
    "account_balances": [
      {
        "account_id": "uuid",
        "name": "BCA Tahapan",
        "account_type": "bank",
        "group_id": "uuid",
        "currency": "IDR",
        "balance": "17349000.00",
        "idr_balance": "17349000.00"
      }
    ]
  }
  ```

#### 33. `GET /api/dashboard/calendar` (Auth)
- **Query Params:** `?month=YYYY-MM&group_id=<uuid>` (both optional).
- Returns **every** calendar date from `period.start` through `period.end` ascending (`"0.00"` on days without transactions; transfers excluded from daily income/expense/net).
- **Response `200 OK`:**
  ```json
  {
    "period": { "start": "2026-12-01", "end": "2026-12-31" },
    "days": [
      {
        "date": "2026-12-01",
        "income": "0.00",
        "expense": "125000.00",
        "net": "-125000.00",
        "transaction_count": 3
      }
    ]
  }
  ```

#### 34. `GET /api/budgets` (Auth)
- **Query Params:** `?month=YYYY-MM` (optional; defaults to current UTC month).
- **Budget Progress Formulas (exact `Decimal`, zero division-by-zero):**
  - `category_id: null` represents the overall monthly budget (`category_name: "Total Bulanan"`).
  - Parent-category budgets aggregate expenses of the parent category plus all direct subcategories, respecting `transaction_splits`.
  - Multi-currency aggregation (Phase 1): `spent` is aggregated from `idr_amount` for `IDR` budgets, and converted from `idr_amount` into `budget.currency` via `exchange_rates` (`rate_to_idr`, rounded to 2 dp via `MidpointAwayFromZero`) when `budget.currency != "IDR"`.
  - Let `total_days = days(start..=end)` (`>= 1`) and `ref_date = today_utc`.
  - `remaining = amount_limit - spent`
  - `usage_pct = round_dp_2(spent * 100 / amount_limit)`
  - `remaining_days = clamp(days(max(ref_date, start)..=end), 1, total_days)` if `ref_date <= end` else `0`
  - `safe_to_spend_daily = "0.00"` if `remaining <= 0` or `remaining_days == 0`, else `round_dp_2(remaining / remaining_days)`
  - `elapsed_days = clamp(days(start..=ref_date), 1, total_days)` if `ref_date >= start` else `0`
  - `projected_end_of_month = "0.00"` if `elapsed_days == 0`, else `round_dp_2(spent * total_days / elapsed_days)`
- **Response `200 OK`:**
  ```json
  {
    "period": { "start": "2026-12-01", "end": "2026-12-31" },
    "budgets": [
      {
        "id": "uuid",
        "category_id": "uuid",
        "category_name": "Makanan & Minuman",
        "currency": "IDR",
        "amount_limit": "3000000.00",
        "spent": "1200000.00",
        "remaining": "1800000.00",
        "usage_pct": "40.00",
        "safe_to_spend_daily": "90000.00",
        "projected_end_of_month": "3100000.00"
      }
    ]
  }
  ```

#### 35. `POST /api/budgets` (Auth)
- **Request:** `{ "category_id": null, "amount_limit": "5000000.00", "currency": "IDR" }` (`category_id` optional, `currency` optional default `"IDR"`, `amount_limit > "0.00"`).
- **Response `201 Created`:** `{ "budget": BudgetProgressDto }`
- **Errors:** `400 VALIDATION_ERROR` (`amount_limit <= 0` or income category), `404 NOT_FOUND`, `409 CONFLICT` (duplicate budget for category or duplicate overall budget).

#### 36. `PATCH /api/budgets/:id` (Auth)
- **Request:** `{ "amount_limit": "6000000.00" }` (`> "0.00"`).
- **Response `200 OK`:** `{ "budget": BudgetProgressDto }`
- **Errors:** `400 VALIDATION_ERROR`, `404 NOT_FOUND`.

#### 37. `DELETE /api/budgets/:id` (Auth)
- **Response `204 No Content`**
- **Errors:** `404 NOT_FOUND`.

---

### 5.7 Asset Snapshots, Exchange Rates & Export

#### 38. `GET /api/snapshots` (Auth)
- **Query Params:** `?range=1M|3M|6M|1Y|ALL&group_id=<uuid>` (`range` optional, default `"1M"`).
  - Window sizes: `1M` = 30 days, `3M` = 90 days, `6M` = 180 days, `1Y` = 365 days, `ALL` = unbounded.
- **Allocation Rule:** `allocation` is computed from live account balances in scope grouped by `account_type`, with `share_pct = round_dp_2(abs(bucket.idr_balance) * 100 / SUM(abs(all_buckets.idr_balance)))` (or `"0.00"` if denominator is `0`) so negative liability balances never cause division-by-zero or >100% shares.
- **Response `200 OK`:**
  ```json
  {
    "series": [
      {
        "date": "2026-12-01",
        "net_worth_idr": "25000000.00",
        "by_account": [
          {
            "account_id": "uuid",
            "account_name": "BCA Tahapan",
            "account_type": "bank",
            "currency": "IDR",
            "balance": "17349000.00",
            "idr_balance": "17349000.00"
          }
        ]
      }
    ],
    "allocation": [
      {
        "account_type": "bank",
        "idr_balance": "17349000.00",
        "share_pct": "69.40"
      }
    ]
  }
  ```

#### 39. `POST /api/snapshots/trigger` (Auth)
- **Request:** `{ "snapshot_date": "2026-12-01" }` (`snapshot_date` optional, defaults to today UTC; empty object `{}` allowed).
- Idempotently upserts one `asset_snapshots` row per user account for `(user_id, account_id, snapshot_date)` in a single PostgreSQL transaction.
- **Response `201 Created`:**
  ```json
  {
    "snapshot_date": "2026-12-01",
    "count": 3,
    "net_worth_idr": "25000000.00"
  }
  ```

#### 40. `GET /api/exchange-rates` (Auth)
- Effective rates for the authenticated user. Each currency falls back to the installation default. Accounts, reports, transactions and snapshots use the same scope.
- Seeded defaults: `IDR = "1.000000"`, `USD = "16000.000000"`, `JPY = "105.000000"`, `SGD = "11800.000000"`.
- **Response `200 OK`:**
  ```json
  {
    "rates": [
      { "currency": "IDR", "rate_to_idr": "1.000000", "updated_at": "2026-12-01T00:00:00Z" },
      { "currency": "USD", "rate_to_idr": "16000.000000", "updated_at": "2026-12-01T00:00:00Z" }
    ]
  }
  ```

#### 41. `PUT /api/exchange-rates` (Auth)
- Upserts an override for the JWT subject only. Request fields cannot select another owner. Previously booked IDR amounts remain unchanged.
- **Request:** `{ "currency": "USD", "rate_to_idr": "16250.500000" }` (`rate_to_idr > 0`, max 6 decimal places).
- Rejects modifying `IDR` to any rate other than `"1.000000"` with `400 VALIDATION_ERROR`.
- **Response `200 OK`:** `{ "rate": { "currency": "USD", "rate_to_idr": "16250.500000", "updated_at": "2026-12-01T12:00:00Z" } }`
- **Errors:** `400 VALIDATION_ERROR`.

#### 42. `GET /api/export` (Auth)
- **Query Params:** `?format=csv|json&from=&to=&account_id=&group_id=` (`format` required; `400 VALIDATION_ERROR` if missing or unsupported).
- When `format=csv`:
  - `200 OK`, `Content-Type: text/csv; charset=utf-8`, `Content-Disposition: attachment; filename="mencegah-kebocoran-transactions.csv"`
  - Exact CSV header row:
    ```text
    id,occurred_at,posted_at,account_id,account_name,counterparty_account_id,kind,amount,currency,idr_amount,category_id,category_name,merchant,memo,provider_ref,reconciliation_status
    ```
- When `format=json`:
  - `200 OK`, `Content-Type: application/json; charset=utf-8`, `Content-Disposition: attachment; filename="mencegah-kebocoran-transactions.json"`
  - Body:
    ```json
    {
      "exported_at": "2026-12-01T12:00:00Z",
      "filters": {
        "from": null,
        "to": null,
        "account_id": null,
        "group_id": null
      },
      "transactions": [ ... ]
    }
    ```
