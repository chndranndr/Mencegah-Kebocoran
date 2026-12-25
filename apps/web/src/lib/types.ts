/**
 * Exact TypeScript DTOs matching docs/generated/api-contract.md (all 42 endpoints).
 * All monetary amounts, percentages, and FX rates are strictly typed as `string`.
 */

export type Currency = "IDR" | "USD" | "JPY" | "SGD";

export type AccountType =
  | "cash"
  | "bank"
  | "ewallet"
  | "credit_card"
  | "investment"
  | "loan";

export type TransactionKind = "income" | "expense" | "transfer";

export type CategoryDirection = "income" | "expense";

export type IngestionSource =
  | "manual"
  | "receipt_ocr"
  | "statement_csv"
  | "statement_pdf"
  | "android_notification"
  | "email_imap";

export type ReconciliationStatus = "unreconciled" | "reconciled" | "needs_review";

export type ParseStatus = "pending" | "parsed" | "needs_review" | "ignored_promo";

export type PreviewRowStatus =
  | "Baru"
  | "Duplikat"
  | "Transfer Terdeteksi"
  | "Perlu Review";

export type RuleMatchType = "keyword" | "regex";

export type RuleTargetField = "merchant" | "memo" | "any";

export type SnapshotRange = "1M" | "3M" | "6M" | "1Y" | "ALL";

export interface ApiErrorEnvelope {
  error: {
    code: string;
    message: string;
  };
}

export interface HealthResponse {
  status: string;
  db: string;
}

export interface UserDto {
  id: string;
  email: string;
  default_currency: Currency;
  closing_day: number;
  created_at?: string;
}

export interface AuthResponse {
  token: string;
  user: UserDto;
}

export interface AccountGroupDto {
  id: string;
  name: string;
  created_at: string;
}

export interface AccountDto {
  id: string;
  group_id: string | null;
  name: string;
  account_type: AccountType;
  currency: Currency;
  balance: string;
  idr_balance: string;
  institution: string | null;
  created_at?: string;
  updated_at?: string;
}

export interface CategoryDto {
  id: string;
  parent_id: string | null;
  name: string;
  direction: CategoryDirection;
  created_at?: string;
}

export interface CategoryRuleDto {
  id: string;
  category_id: string;
  priority: number;
  match_type: RuleMatchType;
  pattern: string;
  field: RuleTargetField;
  is_active: boolean;
  created_at?: string;
}

export interface TransactionSplitDto {
  id: string;
  category_id: string;
  amount: string;
  memo: string | null;
}

export interface TransactionSplitInput {
  category_id: string;
  amount: string;
  memo?: string | null;
}

export interface TransactionDto {
  id: string;
  account_id: string;
  counterparty_account_id: string | null;
  category_id: string | null;
  kind: TransactionKind;
  amount: string;
  currency: Currency;
  idr_amount: string;
  occurred_at: string;
  posted_at: string | null;
  merchant: string | null;
  memo: string | null;
  provider_ref: string | null;
  reconciliation_status: ReconciliationStatus;
  source_event_id: string | null;
  splits: TransactionSplitDto[];
  created_at?: string;
  updated_at?: string;
}

export interface TransactionListResponse {
  transactions: TransactionDto[];
  total: number;
  page: number;
  per_page: number;
}

export interface CreateTransactionResponse {
  transaction: TransactionDto;
  reconciled_transfer?: boolean;
  admin_fee_transaction?: TransactionDto | null;
}

export interface StatementPreviewTransaction {
  id: string | null;
  kind: TransactionKind;
  amount: string;
  currency: Currency;
  occurred_at: string;
  posted_at: string | null;
  merchant: string | null;
  memo: string | null;
  provider_ref: string | null;
}

export interface TransferCandidateDto {
  counterparty_account_id: string;
  counterparty_transaction_id: string | null;
  transfer_amount: string;
  direction: string;
}

export interface StatementPreviewRow {
  row_index: number;
  status: PreviewRowStatus;
  transaction: StatementPreviewTransaction | null;
  matched_existing_id: string | null;
  transfer_candidate: TransferCandidateDto | null;
  suggested_category_id: string | null;
  admin_fee: string | null;
  error_reason: string | null;
}

export interface StatementImportSummary {
  total: number;
  baru: number;
  duplikat: number;
  transfer_terdeteksi: number;
  perlu_review: number;
}

export interface StatementImportResponse {
  format: "bca_csv" | "bca_pdf" | string;
  committed: boolean;
  summary: StatementImportSummary;
  rows: StatementPreviewRow[];
  account_balance: string;
}

export interface NotificationIngestResponse {
  event_id: string;
  status: string;
}

export interface IngestionEventDto {
  id: string;
  account_id: string | null;
  provider_key: string;
  source: IngestionSource;
  parse_status: ParseStatus;
  parse_error: string | null;
  raw_payload: string;
  reparse_count: number;
  created_at: string;
  updated_at: string;
}

export interface ReparseResponse {
  event: IngestionEventDto;
  transaction: TransactionDto | null;
}

export interface PeriodDto {
  start: string;
  end: string;
  closing_day?: number;
}

export interface CategoryBreakdownItem {
  category_id: string | null;
  category_name: string;
  direction: CategoryDirection;
  total_idr: string;
  share_pct: string;
  transaction_count: number;
}

export interface AccountBalanceItem {
  account_id: string;
  name: string;
  account_type: AccountType;
  group_id: string | null;
  currency: Currency;
  balance: string;
  idr_balance: string;
}

export interface DashboardSummaryResponse {
  period: PeriodDto & { closing_day: number };
  total_income: string;
  total_expense: string;
  net_cashflow: string;
  net_worth_idr: string;
  safe_to_spend_daily: string;
  category_breakdown: CategoryBreakdownItem[];
  account_balances: AccountBalanceItem[];
}

export interface CalendarDayItem {
  date: string;
  income: string;
  expense: string;
  net: string;
  transaction_count: number;
}

export interface DashboardCalendarResponse {
  period: PeriodDto;
  days: CalendarDayItem[];
}

export interface BudgetProgressDto {
  id: string;
  category_id: string | null;
  category_name: string;
  currency: Currency;
  amount_limit: string;
  spent: string;
  remaining: string;
  usage_pct: string;
  safe_to_spend_daily: string;
  projected_end_of_month: string;
}

export interface BudgetListResponse {
  period: PeriodDto;
  budgets: BudgetProgressDto[];
}

export interface SnapshotAccountItem {
  account_id: string;
  account_name: string;
  account_type: AccountType;
  currency: Currency;
  balance: string;
  idr_balance: string;
}

export interface SnapshotSeriesPoint {
  date: string;
  net_worth_idr: string;
  by_account: SnapshotAccountItem[];
}

export interface AssetAllocationItem {
  account_type: AccountType;
  idr_balance: string;
  share_pct: string;
}

export interface SnapshotsResponse {
  series: SnapshotSeriesPoint[];
  allocation: AssetAllocationItem[];
}

export interface SnapshotTriggerResponse {
  snapshot_date: string;
  count: number;
  net_worth_idr: string;
}

export interface ExchangeRateDto {
  currency: Currency;
  rate_to_idr: string;
  updated_at: string;
}

export interface ExchangeRatesResponse {
  rates: ExchangeRateDto[];
}

export const ACCOUNT_TYPE_LABELS: Record<AccountType, string> = {
  cash: "Tunai",
  bank: "Bank (BCA / Lainnya)",
  ewallet: "E-Wallet (ShopeePay)",
  credit_card: "Kartu Kredit / SPayLater",
  investment: "Investasi",
  loan: "Pinjaman / Kewajiban",
};

export const CURRENCIES: readonly Currency[] = ["IDR", "USD", "JPY", "SGD"];

export const ACCOUNT_TYPES: readonly AccountType[] = [
  "bank",
  "ewallet",
  "cash",
  "credit_card",
  "investment",
  "loan",
];
