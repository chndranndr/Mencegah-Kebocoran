//! Feature #4 (FR-10): 2-layer deterministic & cross-format deduplication engine.
//!
//! - Layer 1: Exact `(account_id, trimmed non-empty provider_ref)`.
//! - Layer 2a: Deterministic SHA-256 `dedup_hash` over
//!   `(account_id, time_key, signed_amount_2dp, currency, normalized_memo, same_day_occurrence_index)`
//!   so legitimately repeated identical same-day purchases (e.g., two Rp35.000 coffees on a
//!   `DateOnly` statement) receive distinct occurrence indices (`0`, `1`, ...) and are NOT falsely
//!   deduplicated, while re-importing the same statement deduplicates 100%.
//! - Layer 2b: Cross-format fuzzy fallback `(account_id, signed_amount_2dp, ±24h)` with a
//!   distinct-`provider_ref` guard and 3-pass 1-to-1 batch matching (`consumed_existing_ids`).

use std::collections::{HashMap, HashSet};

use chrono::{DateTime, SecondsFormat, Utc};
use mk_domain::{
    Currency, DomainError, Money, ReconciliationStatus, TimestampPrecision, Transaction,
    TransactionKind,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use uuid::Uuid;

/// Fuzzy cross-source deduplication time window (`±24 hours`, FR-10).
pub const FUZZY_DEDUP_WINDOW_SECS: i64 = 24 * 60 * 60;

/// Lightweight projection of an already-persisted ledger transaction used for deduplication.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExistingTransactionRecord {
    pub id: Uuid,
    pub account_id: Uuid,
    pub counterparty_account_id: Option<Uuid>,
    pub kind: TransactionKind,
    /// Strictly positive magnitude in account currency.
    pub amount: Money,
    pub occurred_at: DateTime<Utc>,
    pub posted_at: Option<DateTime<Utc>>,
    pub merchant: Option<String>,
    pub memo: String,
    pub provider_ref: Option<String>,
    pub dedup_hash: Option<String>,
    pub reconciliation_status: ReconciliationStatus,
}

impl From<&Transaction> for ExistingTransactionRecord {
    fn from(tx: &Transaction) -> Self {
        Self {
            id: tx.id,
            account_id: tx.account_id,
            counterparty_account_id: tx.counterparty_account_id,
            kind: tx.kind,
            amount: tx.amount_money(),
            occurred_at: tx.occurred_at,
            posted_at: tx.posted_at,
            merchant: tx.merchant.clone(),
            memo: tx.memo.clone(),
            provider_ref: tx.provider_ref.clone(),
            dedup_hash: tx.dedup_hash.clone(),
            reconciliation_status: tx.reconciliation_status,
        }
    }
}

/// Incoming transaction candidate to evaluate against existing ledger records.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DedupCandidate {
    pub account_id: Uuid,
    pub kind: TransactionKind,
    /// Strictly positive magnitude in account currency.
    pub amount: Money,
    pub occurred_at: DateTime<Utc>,
    pub posted_at: Option<DateTime<Utc>>,
    pub timestamp_precision: TimestampPrecision,
    pub merchant: Option<String>,
    pub memo: String,
    pub provider_ref: Option<String>,
}

/// Which deduplication layer matched an existing transaction.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DedupMatchLayer {
    /// Layer 1: Exact `(account_id, normalized_provider_ref)`.
    ProviderRef,
    /// Layer 2a: Exact `(account_id, sha256 dedup_hash)` with occurrence index.
    DedupHash,
    /// Layer 2b: Cross-format fuzzy `(account_id, signed_amount, ±24h)`.
    FuzzyAmountAndWindow,
}

/// Metadata updates to apply when enriching an existing transaction on duplicate match (FR-10).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MetadataEnrichment {
    pub set_provider_ref: Option<String>,
    pub set_posted_at: Option<DateTime<Utc>>,
    pub set_merchant: Option<String>,
    pub set_dedup_hash: Option<String>,
    pub reconciliation_status: ReconciliationStatus,
}

/// Result of deduplicating one incoming candidate.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DedupDecision {
    New {
        dedup_hash: String,
    },
    Duplicate {
        existing_id: Uuid,
        layer: DedupMatchLayer,
        dedup_hash: String,
        enrichment: MetadataEnrichment,
    },
}

/// Trims a provider reference, returning `None` if blank.
///
/// Exact casing is preserved to align 1:1 with PostgreSQL
/// `UNIQUE (account_id, provider_ref) WHERE provider_ref IS NOT NULL`.
pub fn normalize_provider_ref(raw: Option<&str>) -> Option<String> {
    raw.map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

/// Normalizes a memo string for deterministic hashing: lowercase + collapsed Unicode whitespace.
pub fn normalize_memo(memo: &str) -> String {
    memo.to_lowercase()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

/// Formats a signed 2-dp amount string (`+12500000.00` for `Income`, `-35000.00` for `Expense`/`Transfer`).
pub fn format_signed_amount_2dp(kind: TransactionKind, amount: Money) -> String {
    let magnitude = amount.abs().rescale(2).amount();
    let sign = match kind {
        TransactionKind::Income => '+',
        TransactionKind::Expense | TransactionKind::Transfer => '-',
    };
    format!("{sign}{magnitude}")
}

fn format_time_key(occurred_at: DateTime<Utc>, precision: TimestampPrecision) -> String {
    match precision {
        TimestampPrecision::DateOnly => occurred_at.format("%Y-%m-%d").to_string(),
        TimestampPrecision::ExactTimestamp => {
            occurred_at.to_rfc3339_opts(SecondsFormat::Secs, true)
        }
    }
}

fn signed_amount_value(kind: TransactionKind, amount: Money) -> Result<Money, DomainError> {
    let mag = amount.abs().rescale(2);
    match kind {
        TransactionKind::Income => Ok(mag),
        TransactionKind::Expense | TransactionKind::Transfer => mag.checked_neg(),
    }
}

fn signed_amount_for_account(
    existing: &ExistingTransactionRecord,
    target_account_id: Uuid,
) -> Result<Option<Money>, DomainError> {
    if existing.account_id == target_account_id {
        return signed_amount_value(existing.kind, existing.amount).map(Some);
    }
    if existing.kind == TransactionKind::Transfer
        && existing.counterparty_account_id == Some(target_account_id)
    {
        return Ok(Some(existing.amount.abs().rescale(2)));
    }
    Ok(None)
}

/// Computes the deterministic Layer 2a SHA-256 `dedup_hash` (64 lowercase hex characters).
pub fn compute_dedup_hash(
    account_id: Uuid,
    kind: TransactionKind,
    amount: Money,
    occurred_at: DateTime<Utc>,
    timestamp_precision: TimestampPrecision,
    memo: &str,
    same_day_occurrence_index: u32,
) -> String {
    let time_key = format_time_key(occurred_at, timestamp_precision);
    let signed_amount_2dp = format_signed_amount_2dp(kind, amount);
    let normalized_memo = normalize_memo(memo);
    compute_dedup_hash_from_parts(
        account_id,
        &time_key,
        &signed_amount_2dp,
        amount.currency(),
        &normalized_memo,
        same_day_occurrence_index,
    )
}

fn compute_dedup_hash_from_parts(
    account_id: Uuid,
    time_key: &str,
    signed_amount_2dp: &str,
    currency: Currency,
    normalized_memo: &str,
    same_day_occurrence_index: u32,
) -> String {
    let preimage = format!(
        "v1|{account_id}|{time_key}|{signed_amount_2dp}|{}|{normalized_memo}|{same_day_occurrence_index}",
        currency.as_str()
    );
    let digest = Sha256::digest(preimage.as_bytes());
    hex::encode(digest)
}

/// Plans metadata enrichment for an existing transaction matched as a duplicate (FR-10).
///
/// Only fills missing fields on `existing` and transitions `reconciliation_status` to `Reconciled`.
pub fn plan_metadata_enrichment(
    incoming: &DedupCandidate,
    existing: &ExistingTransactionRecord,
    dedup_hash: &str,
) -> MetadataEnrichment {
    let same_account = existing.account_id == incoming.account_id;
    let existing_ref = normalize_provider_ref(existing.provider_ref.as_deref());
    let incoming_ref = normalize_provider_ref(incoming.provider_ref.as_deref());
    let set_provider_ref = if same_account && existing_ref.is_none() {
        incoming_ref
    } else {
        None
    };

    let set_posted_at = if existing.posted_at.is_none() {
        incoming.posted_at
    } else {
        None
    };

    let existing_merchant = existing
        .merchant
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let incoming_merchant = incoming
        .merchant
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let set_merchant = if existing_merchant.is_none() {
        incoming_merchant.map(ToOwned::to_owned)
    } else {
        None
    };

    let set_dedup_hash = if same_account
        && existing
            .dedup_hash
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .is_none()
    {
        Some(dedup_hash.to_owned())
    } else {
        None
    };

    MetadataEnrichment {
        set_provider_ref,
        set_posted_at,
        set_merchant,
        set_dedup_hash,
        reconciliation_status: ReconciliationStatus::Reconciled,
    }
}

/// Runs 3-pass 2-layer deduplication over a batch of incoming candidates against existing records.
///
/// Pass 1: Exact `(account_id, normalized_provider_ref)` (Layer 1).
/// Pass 2: Exact `(account_id, dedup_hash)` with same-day occurrence indexing (Layer 2a).
/// Pass 3: Cross-format fuzzy `(account_id, signed_amount_2dp, ±24h)` with distinct-`provider_ref`
///         guard and deterministic `(time_delta, existing_id)` tie-break (Layer 2b).
///
/// Each existing record can be matched at most once (`consumed_existing_ids`).
pub fn deduplicate_batch(
    incoming: &[DedupCandidate],
    existing: &[ExistingTransactionRecord],
) -> Result<Vec<DedupDecision>, DomainError> {
    for (idx, candidate) in incoming.iter().enumerate() {
        if !candidate.amount.is_positive() {
            return Err(DomainError::Validation(format!(
                "dedup candidate at index {idx} must have a positive amount"
            )));
        }
    }

    // Precompute deterministic Layer 2a hashes with per-batch occurrence indexing.
    let mut occurrence_counts: HashMap<(Uuid, String, String, Currency, String), u32> =
        HashMap::with_capacity(incoming.len());
    let mut dedup_hashes = Vec::with_capacity(incoming.len());

    for candidate in incoming {
        let time_key = format_time_key(candidate.occurred_at, candidate.timestamp_precision);
        let signed_amount_2dp = format_signed_amount_2dp(candidate.kind, candidate.amount);
        let normalized_memo = normalize_memo(&candidate.memo);
        let key = (
            candidate.account_id,
            time_key.clone(),
            signed_amount_2dp.clone(),
            candidate.amount.currency(),
            normalized_memo.clone(),
        );
        let occ_idx = occurrence_counts.entry(key).or_insert(0);
        let current_occ = *occ_idx;
        *occ_idx = occ_idx.checked_add(1).ok_or(DomainError::Overflow)?;

        dedup_hashes.push(compute_dedup_hash_from_parts(
            candidate.account_id,
            &time_key,
            &signed_amount_2dp,
            candidate.amount.currency(),
            &normalized_memo,
            current_occ,
        ));
    }

    let existing_by_id: HashMap<Uuid, &ExistingTransactionRecord> =
        existing.iter().map(|ex| (ex.id, ex)).collect();

    let mut consumed_existing_ids: HashSet<Uuid> = HashSet::new();
    let mut decisions: Vec<Option<DedupDecision>> = vec![None; incoming.len()];

    // Pass 1 — Layer 1: Exact (account_id, normalized_provider_ref).
    let mut provider_ref_index: HashMap<(Uuid, String), Uuid> = HashMap::new();
    for ex in existing {
        if let Some(ref_str) = normalize_provider_ref(ex.provider_ref.as_deref()) {
            provider_ref_index
                .entry((ex.account_id, ref_str))
                .or_insert(ex.id);
        }
    }

    for (idx, candidate) in incoming.iter().enumerate() {
        if let Some(ref_str) = normalize_provider_ref(candidate.provider_ref.as_deref()) {
            if let Some(&existing_id) = provider_ref_index.get(&(candidate.account_id, ref_str)) {
                if !consumed_existing_ids.contains(&existing_id) {
                    if let Some(ex) = existing_by_id.get(&existing_id) {
                        let hash = dedup_hashes[idx].clone();
                        let enrichment = plan_metadata_enrichment(candidate, ex, &hash);
                        decisions[idx] = Some(DedupDecision::Duplicate {
                            existing_id,
                            layer: DedupMatchLayer::ProviderRef,
                            dedup_hash: hash,
                            enrichment,
                        });
                        consumed_existing_ids.insert(existing_id);
                    }
                }
            }
        }
    }

    // Pass 2 — Layer 2a: Exact (account_id, dedup_hash) with distinct-provider-ref guard.
    let mut hash_index: HashMap<(Uuid, &str), Vec<Uuid>> = HashMap::new();
    for ex in existing {
        if consumed_existing_ids.contains(&ex.id) {
            continue;
        }
        if let Some(hash) = ex
            .dedup_hash
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            hash_index
                .entry((ex.account_id, hash))
                .or_default()
                .push(ex.id);
        }
    }

    for (idx, candidate) in incoming.iter().enumerate() {
        if decisions[idx].is_some() {
            continue;
        }
        if let Some(candidate_ids) =
            hash_index.get(&(candidate.account_id, dedup_hashes[idx].as_str()))
        {
            let incoming_ref = normalize_provider_ref(candidate.provider_ref.as_deref());
            for &existing_id in candidate_ids {
                if consumed_existing_ids.contains(&existing_id) {
                    continue;
                }
                let Some(ex) = existing_by_id.get(&existing_id) else {
                    continue;
                };
                let existing_ref = normalize_provider_ref(ex.provider_ref.as_deref());
                if let (Some(inc_r), Some(ex_r)) =
                    (incoming_ref.as_deref(), existing_ref.as_deref())
                {
                    if inc_r != ex_r {
                        continue;
                    }
                }
                let hash = dedup_hashes[idx].clone();
                let enrichment = plan_metadata_enrichment(candidate, ex, &hash);
                decisions[idx] = Some(DedupDecision::Duplicate {
                    existing_id,
                    layer: DedupMatchLayer::DedupHash,
                    dedup_hash: hash,
                    enrichment,
                });
                consumed_existing_ids.insert(existing_id);
                break;
            }
        }
    }

    // Pass 3 — Layer 2b: Fuzzy (account_id, signed_amount_2dp, ±24h) with distinct-provider-ref guard.
    for (idx, candidate) in incoming.iter().enumerate() {
        if decisions[idx].is_some() {
            continue;
        }
        let incoming_signed = signed_amount_value(candidate.kind, candidate.amount)?;
        let incoming_ref = normalize_provider_ref(candidate.provider_ref.as_deref());

        let mut best_match: Option<(i64, Uuid, &ExistingTransactionRecord)> = None;

        for ex in existing {
            if consumed_existing_ids.contains(&ex.id) {
                continue;
            }
            let Some(existing_signed) = signed_amount_for_account(ex, candidate.account_id)? else {
                continue;
            };
            if existing_signed != incoming_signed {
                continue;
            }

            let existing_ref = normalize_provider_ref(ex.provider_ref.as_deref());
            if let (Some(inc_r), Some(ex_r)) = (incoming_ref.as_deref(), existing_ref.as_deref()) {
                if inc_r != ex_r {
                    continue;
                }
            }

            let d1 = (candidate.occurred_at - ex.occurred_at)
                .num_seconds()
                .saturating_abs();
            let d2 = ex
                .posted_at
                .map(|p| (candidate.occurred_at - p).num_seconds().saturating_abs());
            let best_delta = d2.map_or(d1, |v| d1.min(v));
            if best_delta > FUZZY_DEDUP_WINDOW_SECS {
                continue;
            }

            let is_better = match best_match {
                None => true,
                Some((prev_delta, prev_id, _)) => (best_delta, ex.id) < (prev_delta, prev_id),
            };
            if is_better {
                best_match = Some((best_delta, ex.id, ex));
            }
        }

        if let Some((_, existing_id, ex)) = best_match {
            let hash = dedup_hashes[idx].clone();
            let enrichment = plan_metadata_enrichment(candidate, ex, &hash);
            decisions[idx] = Some(DedupDecision::Duplicate {
                existing_id,
                layer: DedupMatchLayer::FuzzyAmountAndWindow,
                dedup_hash: hash,
                enrichment,
            });
            consumed_existing_ids.insert(existing_id);
        }
    }

    // Finalize remaining undecided slots as New.
    let mut output = Vec::with_capacity(incoming.len());
    for (decision, dedup_hash) in decisions.into_iter().zip(dedup_hashes) {
        match decision {
            Some(d) => output.push(d),
            None => output.push(DedupDecision::New { dedup_hash }),
        }
    }

    Ok(output)
}

/// Convenience wrapper for deduplicating a single incoming candidate against existing records.
pub fn deduplicate_single(
    candidate: &DedupCandidate,
    existing: &[ExistingTransactionRecord],
) -> Result<DedupDecision, DomainError> {
    let mut results = deduplicate_batch(std::slice::from_ref(candidate), existing)?;
    results
        .pop()
        .ok_or_else(|| DomainError::Internal("deduplicate_batch returned empty result".to_string()))
}
