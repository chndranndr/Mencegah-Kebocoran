//! PostgreSQL repository modules for `mk-storage`.

pub mod accounts;
pub mod analytics;
pub mod budgets;
pub mod categories;
pub mod exchange_rates;
pub mod ingestion;
pub mod snapshots;
pub mod transactions;
pub mod users;

pub use accounts::{
    AccountFilter, AccountGroupRepo, AccountRepo, CreateAccountInput, UpdateAccountInput,
};
pub use analytics::{
    AnalyticsRepo, CategoryExpenseRow, CategoryTotalRow, DailyCashflowRow, PeriodSummaryData,
};
pub use budgets::{BudgetRepo, CreateBudgetInput};
pub use categories::{
    CategoryRepo, CategoryRuleRepo, CreateCategoryInput, CreateCategoryRuleInput,
    UpdateCategoryInput, UpdateCategoryRuleInput,
};
pub use exchange_rates::ExchangeRateRepo;
pub use ingestion::{CreateRawIngestionEventInput, IngestionEventFilter, RawIngestionRepo};
pub use snapshots::{SnapshotCaptureResult, SnapshotRepo, SnapshotWithAccount};
pub use transactions::{
    CreateTransactionInput, ExportFilter, ExportTransactionRow, PaginatedTransactions,
    StatementCommitAction, StatementCommitPlan, StatementCommitResult, TransactionFilter,
    TransactionRepo, TransactionWithSplits, UpdateTransactionInput,
};
pub use users::{CreateUserInput, UpdateUserProfileInput, UserAuthRecord, UserRepo};
