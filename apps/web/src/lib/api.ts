import type {
  AccountDto,
  AccountGroupDto,
  AccountType,
  ApiErrorEnvelope,
  AuthResponse,
  BudgetListResponse,
  BudgetProgressDto,
  CategoryDirection,
  CategoryDto,
  CategoryRuleDto,
  CreateTransactionResponse,
  Currency,
  DashboardCalendarResponse,
  DashboardSummaryResponse,
  ExchangeRateDto,
  ExchangeRatesResponse,
  IngestionEventDto,
  IngestionSource,
  ParseStatus,
  ReconciliationStatus,
  ReparseResponse,
  RuleMatchType,
  RuleTargetField,
  SnapshotRange,
  SnapshotsResponse,
  SnapshotTriggerResponse,
  StatementImportResponse,
  TransactionDto,
  TransactionKind,
  TransactionListResponse,
  TransactionSplitInput,
  UserDto,
} from "./types";

export const AUTH_TOKEN_STORAGE_KEY = "mk_auth_token";

export class ApiError extends Error {
  public readonly status: number;
  public readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

type UnauthorizedListener = () => void;
let unauthorizedListener: UnauthorizedListener | null = null;

export function setUnauthorizedListener(listener: UnauthorizedListener | null): void {
  unauthorizedListener = listener;
}

export function getStoredToken(): string | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage.getItem(AUTH_TOKEN_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function setStoredToken(token: string | null): void {
  if (typeof window === "undefined") return;
  try {
    if (token) {
      window.localStorage.setItem(AUTH_TOKEN_STORAGE_KEY, token);
    } else {
      window.localStorage.removeItem(AUTH_TOKEN_STORAGE_KEY);
    }
  } catch {
    // Ignore storage quota / private mode errors
  }
}

function buildQuery(params: Record<string, string | number | undefined | null>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== "") {
      search.set(key, String(value));
    }
  }
  const qs = search.toString();
  return qs ? `?${qs}` : "";
}

async function parseErrorResponse(res: Response): Promise<ApiError> {
  const fallbackMessage =
    res.status === 401
      ? "Sesi tidak valid atau telah berakhir. Silakan masuk kembali."
      : `Permintaan gagal dengan status ${res.status}.`;

  try {
    const data = (await res.json()) as Partial<ApiErrorEnvelope>;
    if (data?.error && typeof data.error.message === "string") {
      return new ApiError(
        res.status,
        typeof data.error.code === "string" ? data.error.code : "API_ERROR",
        data.error.message,
      );
    }
  } catch {
    // Non-JSON response body
  }

  return new ApiError(res.status, "API_ERROR", fallbackMessage);
}

export interface ApiFetchOptions extends Omit<RequestInit, "body"> {
  body?: unknown;
  skipAuth?: boolean;
}

export async function apiFetch<T>(path: string, options: ApiFetchOptions = {}): Promise<T> {
  const { body, skipAuth = false, headers: customHeaders, ...rest } = options;
  const headers = new Headers(customHeaders);

  if (!skipAuth) {
    const token = getStoredToken();
    if (token) {
      headers.set("Authorization", `Bearer ${token}`);
    }
  }

  let fetchBody: BodyInit | undefined;
  if (body instanceof FormData) {
    fetchBody = body;
  } else if (body !== undefined) {
    headers.set("Content-Type", "application/json");
    fetchBody = JSON.stringify(body);
  }

  const res = await fetch(path, {
    ...rest,
    headers,
    body: fetchBody,
  });

  if (!res.ok) {
    const err = await parseErrorResponse(res);
    if (res.status === 401 && !skipAuth && unauthorizedListener) {
      unauthorizedListener();
    }
    throw err;
  }

  if (res.status === 204) {
    return undefined as T;
  }

  return (await res.json()) as T;
}

// ---------------------------------------------------------------------------
// 5.1 Auth & User Profile
// ---------------------------------------------------------------------------

export const authApi = {
  register(payload: {
    email: string;
    password: string;
    default_currency?: Currency;
    closing_day?: number;
  }): Promise<AuthResponse> {
    return apiFetch<AuthResponse>("/api/auth/register", {
      method: "POST",
      body: payload,
      skipAuth: true,
    });
  },

  login(payload: { email: string; password: string }): Promise<AuthResponse> {
    return apiFetch<AuthResponse>("/api/auth/login", {
      method: "POST",
      body: payload,
      skipAuth: true,
    });
  },

  me(): Promise<{ user: UserDto }> {
    return apiFetch<{ user: UserDto }>("/api/me");
  },

  updateMe(payload: {
    default_currency?: Currency;
    closing_day?: number;
  }): Promise<{ user: UserDto }> {
    return apiFetch<{ user: UserDto }>("/api/me", {
      method: "PATCH",
      body: payload,
    });
  },
};

// ---------------------------------------------------------------------------
// 5.2 Account Groups & Accounts
// ---------------------------------------------------------------------------

export const accountGroupsApi = {
  list(): Promise<{ groups: AccountGroupDto[] }> {
    return apiFetch<{ groups: AccountGroupDto[] }>("/api/account-groups");
  },

  create(payload: { name: string }): Promise<{ group: AccountGroupDto }> {
    return apiFetch<{ group: AccountGroupDto }>("/api/account-groups", {
      method: "POST",
      body: payload,
    });
  },

  update(id: string, payload: { name: string }): Promise<{ group: AccountGroupDto }> {
    return apiFetch<{ group: AccountGroupDto }>(`/api/account-groups/${id}`, {
      method: "PATCH",
      body: payload,
    });
  },

  remove(id: string): Promise<void> {
    return apiFetch<void>(`/api/account-groups/${id}`, { method: "DELETE" });
  },
};

export const accountsApi = {
  list(filters?: {
    group_id?: string;
    account_type?: AccountType;
  }): Promise<{ accounts: AccountDto[] }> {
    const qs = buildQuery({
      group_id: filters?.group_id,
      account_type: filters?.account_type,
    });
    return apiFetch<{ accounts: AccountDto[] }>(`/api/accounts${qs}`);
  },

  create(payload: {
    name: string;
    account_type: AccountType;
    currency: Currency;
    initial_balance?: string;
    group_id?: string | null;
    institution?: string | null;
  }): Promise<{ account: AccountDto }> {
    return apiFetch<{ account: AccountDto }>("/api/accounts", {
      method: "POST",
      body: payload,
    });
  },

  update(
    id: string,
    payload: {
      name?: string;
      group_id?: string | null;
      institution?: string | null;
    },
  ): Promise<{ account: AccountDto }> {
    return apiFetch<{ account: AccountDto }>(`/api/accounts/${id}`, {
      method: "PATCH",
      body: payload,
    });
  },

  remove(id: string): Promise<void> {
    return apiFetch<void>(`/api/accounts/${id}`, { method: "DELETE" });
  },
};

// ---------------------------------------------------------------------------
// 5.3 Categories & Category Rules
// ---------------------------------------------------------------------------

export const categoriesApi = {
  list(direction?: CategoryDirection): Promise<{ categories: CategoryDto[] }> {
    const qs = buildQuery({ direction });
    return apiFetch<{ categories: CategoryDto[] }>(`/api/categories${qs}`);
  },

  create(payload: {
    name: string;
    direction: CategoryDirection;
    parent_id?: string | null;
  }): Promise<{ category: CategoryDto }> {
    return apiFetch<{ category: CategoryDto }>("/api/categories", {
      method: "POST",
      body: payload,
    });
  },

  update(
    id: string,
    payload: { name?: string; parent_id?: string | null },
  ): Promise<{ category: CategoryDto }> {
    return apiFetch<{ category: CategoryDto }>(`/api/categories/${id}`, {
      method: "PATCH",
      body: payload,
    });
  },

  remove(id: string): Promise<void> {
    return apiFetch<void>(`/api/categories/${id}`, { method: "DELETE" });
  },
};

export const rulesApi = {
  list(): Promise<{ rules: CategoryRuleDto[] }> {
    return apiFetch<{ rules: CategoryRuleDto[] }>("/api/category-rules");
  },

  create(payload: {
    category_id: string;
    priority?: number;
    match_type: RuleMatchType;
    pattern: string;
    field?: RuleTargetField;
    is_active?: boolean;
  }): Promise<{ rule: CategoryRuleDto }> {
    return apiFetch<{ rule: CategoryRuleDto }>("/api/category-rules", {
      method: "POST",
      body: payload,
    });
  },

  update(
    id: string,
    payload: Partial<{
      category_id: string;
      priority: number;
      match_type: RuleMatchType;
      pattern: string;
      field: RuleTargetField;
      is_active: boolean;
    }>,
  ): Promise<{ rule: CategoryRuleDto }> {
    return apiFetch<{ rule: CategoryRuleDto }>(`/api/category-rules/${id}`, {
      method: "PATCH",
      body: payload,
    });
  },

  remove(id: string): Promise<void> {
    return apiFetch<void>(`/api/category-rules/${id}`, { method: "DELETE" });
  },

  apply(payload?: { only_uncategorized?: boolean }): Promise<{ updated_count: number }> {
    return apiFetch<{ updated_count: number }>("/api/category-rules/apply", {
      method: "POST",
      body: payload ?? { only_uncategorized: true },
    });
  },
};

// ---------------------------------------------------------------------------
// 5.4 Transactions & Splits
// ---------------------------------------------------------------------------

export interface TransactionFilters {
  account_id?: string;
  group_id?: string;
  category_id?: string;
  kind?: TransactionKind;
  reconciliation_status?: ReconciliationStatus;
  from?: string;
  to?: string;
  search?: string;
  page?: number;
  per_page?: number;
}

export const transactionsApi = {
  list(filters?: TransactionFilters): Promise<TransactionListResponse> {
    const qs = buildQuery({
      account_id: filters?.account_id,
      group_id: filters?.group_id,
      category_id: filters?.category_id,
      kind: filters?.kind,
      reconciliation_status: filters?.reconciliation_status,
      from: filters?.from,
      to: filters?.to,
      search: filters?.search,
      page: filters?.page,
      per_page: filters?.per_page,
    });
    return apiFetch<TransactionListResponse>(`/api/transactions${qs}`);
  },

  get(id: string): Promise<{ transaction: TransactionDto }> {
    return apiFetch<{ transaction: TransactionDto }>(`/api/transactions/${id}`);
  },

  create(payload: {
    account_id: string;
    counterparty_account_id?: string | null;
    category_id?: string | null;
    kind: TransactionKind;
    amount: string;
    currency?: Currency;
    occurred_at: string;
    posted_at?: string | null;
    merchant?: string | null;
    memo?: string | null;
    provider_ref?: string | null;
    splits?: TransactionSplitInput[];
  }): Promise<CreateTransactionResponse> {
    return apiFetch<CreateTransactionResponse>("/api/transactions", {
      method: "POST",
      body: payload,
    });
  },

  update(
    id: string,
    payload: {
      account_id?: string;
      counterparty_account_id?: string | null;
      category_id?: string | null;
      kind?: TransactionKind;
      amount?: string;
      currency?: Currency;
      occurred_at?: string;
      posted_at?: string | null;
      merchant?: string | null;
      memo?: string | null;
      provider_ref?: string | null;
      reconciliation_status?: ReconciliationStatus;
      splits?: TransactionSplitInput[];
    },
  ): Promise<{ transaction: TransactionDto }> {
    return apiFetch<{ transaction: TransactionDto }>(`/api/transactions/${id}`, {
      method: "PATCH",
      body: payload,
    });
  },

  remove(id: string): Promise<void> {
    return apiFetch<void>(`/api/transactions/${id}`, { method: "DELETE" });
  },
};

// ---------------------------------------------------------------------------
// 5.5 Data Ingestion & Raw Events
// ---------------------------------------------------------------------------

/**
 * Upload a BCA CSV/PDF e-Statement for dry-run preview (`commit: false`) or ACID commit (`commit: true`).
 * Security invariant: `password` is strictly transient in FormData; never logged or persisted.
 */
export async function ingestStatement(params: {
  file: File;
  accountId: string;
  password?: string;
  commit: boolean;
}): Promise<StatementImportResponse> {
  const form = new FormData();
  form.append("file", params.file);
  form.append("account_id", params.accountId);
  form.append("commit", params.commit ? "true" : "false");
  if (params.password && params.password.length > 0) {
    form.append("password", params.password);
  }

  return apiFetch<StatementImportResponse>("/api/ingest/statement", {
    method: "POST",
    body: form,
  });
}

export const ingestApi = {
  ingestStatement,

  listEvents(filters?: {
    status?: ParseStatus;
    source?: IngestionSource;
    page?: number;
    per_page?: number;
  }): Promise<{ events: IngestionEventDto[] }> {
    const qs = buildQuery({
      status: filters?.status,
      source: filters?.source,
      page: filters?.page,
      per_page: filters?.per_page,
    });
    return apiFetch<{ events: IngestionEventDto[] }>(`/api/ingestion-events${qs}`);
  },

  reparseEvent(id: string): Promise<ReparseResponse> {
    return apiFetch<ReparseResponse>(`/api/ingestion-events/${id}/reparse`, {
      method: "POST",
      body: {},
    });
  },
};

// ---------------------------------------------------------------------------
// 5.6 Dashboard, Calendar & Budgets
// ---------------------------------------------------------------------------

export const dashboardApi = {
  summary(params?: {
    month?: string;
    group_id?: string;
  }): Promise<DashboardSummaryResponse> {
    const qs = buildQuery({
      month: params?.month,
      group_id: params?.group_id,
    });
    return apiFetch<DashboardSummaryResponse>(`/api/dashboard/summary${qs}`);
  },

  calendar(params?: {
    month?: string;
    group_id?: string;
  }): Promise<DashboardCalendarResponse> {
    const qs = buildQuery({
      month: params?.month,
      group_id: params?.group_id,
    });
    return apiFetch<DashboardCalendarResponse>(`/api/dashboard/calendar${qs}`);
  },
};

export const budgetsApi = {
  list(month?: string): Promise<BudgetListResponse> {
    const qs = buildQuery({ month });
    return apiFetch<BudgetListResponse>(`/api/budgets${qs}`);
  },

  create(payload: {
    category_id?: string | null;
    amount_limit: string;
    currency?: Currency;
  }): Promise<{ budget: BudgetProgressDto }> {
    return apiFetch<{ budget: BudgetProgressDto }>("/api/budgets", {
      method: "POST",
      body: payload,
    });
  },

  update(
    id: string,
    payload: { amount_limit: string },
  ): Promise<{ budget: BudgetProgressDto }> {
    return apiFetch<{ budget: BudgetProgressDto }>(`/api/budgets/${id}`, {
      method: "PATCH",
      body: payload,
    });
  },

  remove(id: string): Promise<void> {
    return apiFetch<void>(`/api/budgets/${id}`, { method: "DELETE" });
  },
};

// ---------------------------------------------------------------------------
// 5.7 Asset Snapshots, Exchange Rates & Export
// ---------------------------------------------------------------------------

export const snapshotsApi = {
  list(params?: {
    range?: SnapshotRange;
    group_id?: string;
  }): Promise<SnapshotsResponse> {
    const qs = buildQuery({
      range: params?.range,
      group_id: params?.group_id,
    });
    return apiFetch<SnapshotsResponse>(`/api/snapshots${qs}`);
  },

  trigger(payload?: { snapshot_date?: string }): Promise<SnapshotTriggerResponse> {
    return apiFetch<SnapshotTriggerResponse>("/api/snapshots/trigger", {
      method: "POST",
      body: payload ?? {},
    });
  },
};

export const exchangeRatesApi = {
  list(): Promise<ExchangeRatesResponse> {
    return apiFetch<ExchangeRatesResponse>("/api/exchange-rates");
  },

  upsert(payload: {
    currency: Currency;
    rate_to_idr: string;
  }): Promise<{ rate: ExchangeRateDto }> {
    return apiFetch<{ rate: ExchangeRateDto }>("/api/exchange-rates", {
      method: "PUT",
      body: payload,
    });
  },
};

export function buildExportUrl(params: {
  format: "csv" | "json";
  from?: string;
  to?: string;
  account_id?: string;
  group_id?: string;
}): string {
  const qs = buildQuery({
    format: params.format,
    from: params.from,
    to: params.to,
    account_id: params.account_id,
    group_id: params.group_id,
  });
  return `/api/export${qs}`;
}

export async function downloadExport(params: {
  format: "csv" | "json";
  from?: string;
  to?: string;
  account_id?: string;
  group_id?: string;
}): Promise<{ filename: string; blob: Blob }> {
  const url = buildExportUrl(params);
  const headers = new Headers();
  const token = getStoredToken();
  if (token) {
    headers.set("Authorization", `Bearer ${token}`);
  }

  const res = await fetch(url, { method: "GET", headers });
  if (!res.ok) {
    const err = await parseErrorResponse(res);
    if (res.status === 401 && unauthorizedListener) {
      unauthorizedListener();
    }
    throw err;
  }

  const blob = await res.blob();
  const disposition = res.headers.get("Content-Disposition") ?? "";
  const match = /filename="?([^";]+)"?/i.exec(disposition);
  const filename =
    match?.[1] ?? `mencegah-kebocoran-transactions.${params.format}`;

  if (typeof window !== "undefined" && typeof URL.createObjectURL === "function") {
    const objectUrl = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = objectUrl;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(objectUrl);
  }

  return { filename, blob };
}
