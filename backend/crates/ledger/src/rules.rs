//! Feature #6 (FR-12): Priority-ordered deterministic `category_rules` evaluation engine.
//!
//! Rules are evaluated in `priority ASC, created_at ASC, id ASC` order. Inactive rules are
//! skipped, `TransactionKind::Transfer` is never auto-categorized, and regex rules are validated
//! and compiled with strict NFA/DFA memory limits to prevent pathological ReDoS patterns.

use std::collections::HashMap;

use chrono::{DateTime, Utc};
use mk_domain::{
    CategoryDirection, CategoryRule, DomainError, ReconciliationStatus, RuleMatchType,
    RuleTargetField, TransactionKind,
};
use regex::{Regex, RegexBuilder};
use uuid::Uuid;

/// Maximum allowed pattern length in Unicode scalar values (API Contract §5.3 #19).
pub const MAX_RULE_PATTERN_CHARS: usize = 256;

/// Upper bound on compiled regex NFA size (256 KiB) to prevent memory exhaustion.
pub const REGEX_SIZE_LIMIT_BYTES: usize = 256 * 1024;

/// Upper bound on compiled regex DFA cache size (256 KiB).
pub const REGEX_DFA_SIZE_LIMIT_BYTES: usize = 256 * 1024;

/// Input transaction fields inspected by the rule engine.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RuleMatchTarget<'a> {
    pub kind: TransactionKind,
    pub merchant: Option<&'a str>,
    pub memo: &'a str,
}

/// Result of a deterministic category rule match.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RuleMatch {
    pub rule_id: Uuid,
    pub category_id: Uuid,
    pub priority: i32,
}

#[derive(Debug, Clone)]
enum CompiledMatcher {
    Keyword(String),
    Regex(Regex),
}

#[derive(Debug, Clone)]
struct CompiledRule {
    id: Uuid,
    category_id: Uuid,
    category_direction: Option<CategoryDirection>,
    priority: i32,
    created_at: DateTime<Utc>,
    field: RuleTargetField,
    matcher: CompiledMatcher,
}

/// Pre-compiled, pre-sorted category rule engine for fast repeated evaluation
/// (e.g., 500-row statement import preview/commit and `POST /api/category-rules/apply`).
#[derive(Debug, Clone)]
pub struct CategoryRuleEngine {
    rules: Vec<CompiledRule>,
}

/// Validates a rule priority (`priority >= 0`, API Contract §5.3 #19).
pub fn validate_rule_priority(priority: i32) -> Result<i32, DomainError> {
    if priority < 0 {
        return Err(DomainError::Validation(
            "rule priority must be greater than or equal to 0".to_string(),
        ));
    }
    Ok(priority)
}

/// Compiles a bounded regex using `RegexBuilder` with `REGEX_SIZE_LIMIT_BYTES` and
/// `REGEX_DFA_SIZE_LIMIT_BYTES`.
pub fn compile_safe_regex(pattern: &str) -> Result<Regex, DomainError> {
    if pattern.trim().is_empty() {
        return Err(DomainError::Validation(
            "regex pattern must not be empty".to_string(),
        ));
    }
    if pattern.chars().count() > MAX_RULE_PATTERN_CHARS {
        return Err(DomainError::Validation(format!(
            "regex pattern exceeds maximum length of {MAX_RULE_PATTERN_CHARS} characters"
        )));
    }

    RegexBuilder::new(pattern)
        .size_limit(REGEX_SIZE_LIMIT_BYTES)
        .dfa_size_limit(REGEX_DFA_SIZE_LIMIT_BYTES)
        .build()
        .map_err(|err| DomainError::Validation(format!("invalid regex pattern: {err}")))
}

/// Validates a rule pattern (non-empty/non-whitespace-only, `<= 256` chars, and valid bounded
/// regex when `match_type == RuleMatchType::Regex`).
pub fn validate_rule_pattern(match_type: RuleMatchType, pattern: &str) -> Result<(), DomainError> {
    if pattern.trim().is_empty() {
        return Err(DomainError::Validation(
            "rule pattern must not be empty".to_string(),
        ));
    }
    if pattern.chars().count() > MAX_RULE_PATTERN_CHARS {
        return Err(DomainError::Validation(format!(
            "rule pattern exceeds maximum length of {MAX_RULE_PATTERN_CHARS} characters"
        )));
    }

    if match_type == RuleMatchType::Regex {
        compile_safe_regex(pattern)?;
    }

    Ok(())
}

impl CategoryRuleEngine {
    /// Compiles and sorts active rules (`priority ASC, created_at ASC, id ASC`).
    ///
    /// - Skips rules where `!rule.is_active`.
    /// - If `category_directions` is `Some(map)`: looks up each rule's `category_id` in `map`;
    ///   rules whose category is absent from `map` are skipped (fail-closed) rather than
    ///   matching arbitrary directions.
    /// - If `category_directions` is `None`: direction check is omitted (still rejects `Transfer`).
    pub fn compile(
        rules: &[CategoryRule],
        category_directions: Option<&HashMap<Uuid, CategoryDirection>>,
    ) -> Result<Self, DomainError> {
        let mut compiled = Vec::with_capacity(rules.len());

        for rule in rules {
            if !rule.is_active {
                continue;
            }
            validate_rule_priority(rule.priority)?;

            let category_direction = match category_directions {
                Some(dir_map) => match dir_map.get(&rule.category_id) {
                    Some(&dir) => Some(dir),
                    None => continue,
                },
                None => None,
            };

            let matcher = match rule.match_type {
                RuleMatchType::Keyword => {
                    validate_rule_pattern(RuleMatchType::Keyword, &rule.pattern)?;
                    CompiledMatcher::Keyword(rule.pattern.to_lowercase())
                }
                RuleMatchType::Regex => CompiledMatcher::Regex(compile_safe_regex(&rule.pattern)?),
            };

            compiled.push(CompiledRule {
                id: rule.id,
                category_id: rule.category_id,
                category_direction,
                priority: rule.priority,
                created_at: rule.created_at,
                field: rule.field,
                matcher,
            });
        }

        compiled.sort_by(|a, b| {
            (a.priority, a.created_at, a.id).cmp(&(b.priority, b.created_at, b.id))
        });

        Ok(Self { rules: compiled })
    }

    /// Evaluates compiled rules in priority order and returns the first match, or `None`.
    ///
    /// Always returns `None` for `TransactionKind::Transfer`.
    pub fn evaluate(&self, target: RuleMatchTarget<'_>) -> Option<RuleMatch> {
        let expected_direction = match target.kind {
            TransactionKind::Income => CategoryDirection::Income,
            TransactionKind::Expense => CategoryDirection::Expense,
            TransactionKind::Transfer => return None,
        };

        let merchant_lower = target.merchant.map(str::to_lowercase);
        let memo_lower = target.memo.to_lowercase();

        for rule in &self.rules {
            if let Some(dir) = rule.category_direction {
                if dir != expected_direction {
                    continue;
                }
            }

            let matched = match (&rule.matcher, rule.field) {
                (CompiledMatcher::Keyword(needle), RuleTargetField::Merchant) => merchant_lower
                    .as_deref()
                    .is_some_and(|m| m.contains(needle.as_str())),
                (CompiledMatcher::Keyword(needle), RuleTargetField::Memo) => {
                    memo_lower.contains(needle.as_str())
                }
                (CompiledMatcher::Keyword(needle), RuleTargetField::Any) => {
                    merchant_lower
                        .as_deref()
                        .is_some_and(|m| m.contains(needle.as_str()))
                        || memo_lower.contains(needle.as_str())
                }
                (CompiledMatcher::Regex(re), RuleTargetField::Merchant) => {
                    target.merchant.is_some_and(|m| re.is_match(m))
                }
                (CompiledMatcher::Regex(re), RuleTargetField::Memo) => re.is_match(target.memo),
                (CompiledMatcher::Regex(re), RuleTargetField::Any) => {
                    target.merchant.is_some_and(|m| re.is_match(m)) || re.is_match(target.memo)
                }
            };

            if matched {
                return Some(RuleMatch {
                    rule_id: rule.id,
                    category_id: rule.category_id,
                    priority: rule.priority,
                });
            }
        }

        None
    }

    /// Returns the number of active compiled rules.
    pub fn len(&self) -> usize {
        self.rules.len()
    }

    /// Returns `true` if there are no active compiled rules.
    pub fn is_empty(&self) -> bool {
        self.rules.is_empty()
    }
}

/// Stateless convenience wrapper for one-off category rule evaluation.
pub fn match_category_rule(
    rules: &[CategoryRule],
    category_directions: Option<&HashMap<Uuid, CategoryDirection>>,
    target: RuleMatchTarget<'_>,
) -> Result<Option<RuleMatch>, DomainError> {
    let engine = CategoryRuleEngine::compile(rules, category_directions)?;
    Ok(engine.evaluate(target))
}

/// Maps a rule evaluation outcome to the initial `ReconciliationStatus` for uncategorized
/// non-transfer transactions (`None` -> `NeedsReview`, `Some(_)` -> `Unreconciled`).
pub const fn status_for_rule_match(matched: Option<RuleMatch>) -> ReconciliationStatus {
    match matched {
        Some(_) => ReconciliationStatus::Unreconciled,
        None => ReconciliationStatus::NeedsReview,
    }
}
