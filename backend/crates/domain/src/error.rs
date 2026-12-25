//! Core domain error taxonomy shared across Layers 1–3.

use thiserror::Error;

/// Core domain error taxonomy shared across Layers 1–3.
///
/// SECURITY: Never embed raw PDF passwords, JWT secrets, or banking PINs inside error messages
/// (especially `InvalidPassword` and `Internal`).
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum DomainError {
    #[error("currency mismatch between monetary values")]
    CurrencyMismatch,
    #[error("monetary arithmetic overflow")]
    Overflow,
    #[error("invalid format: {0}")]
    InvalidFormat(String),
    #[error("invalid password: {0}")]
    InvalidPassword(String),
    #[error("validation error: {0}")]
    Validation(String),
    #[error("not found: {0}")]
    NotFound(String),
    #[error("conflict: {0}")]
    Conflict(String),
    #[error("unauthorized: {0}")]
    Unauthorized(String),
    #[error("internal error: {0}")]
    Internal(String),
}
