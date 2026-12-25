//! Cryptographic helpers: Argon2id password hashing, AES-256-GCM credential encryption,
//! and SHA-256 payload hashing.
//!
//! SECURITY: Never log, trace, or embed passwords, hashes, encryption keys, or decrypted
//! plaintext in error messages.

use std::fmt;

use aes_gcm::aead::{Aead, AeadCore, KeyInit, OsRng as AesOsRng};
use aes_gcm::{Aes256Gcm, Key, Nonce};
use argon2::password_hash::{
    rand_core::OsRng as ArgonOsRng, PasswordHash, PasswordHasher, PasswordVerifier, SaltString,
};
use argon2::{Algorithm, Argon2, Params, Version};
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine;
use mk_domain::DomainError;
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

const CIPHER_PREFIX: &str = "v1:";
const NONCE_LEN: usize = 12;
const GCM_TAG_LEN: usize = 16;

/// 256-bit AES-GCM encryption key stored in zeroized memory with redacted `Debug` output.
#[derive(Clone)]
pub struct EncryptionKey(Zeroizing<[u8; 32]>);

impl EncryptionKey {
    /// Constructs a key from raw 32-byte material.
    pub fn from_bytes(bytes: [u8; 32]) -> Self {
        Self(Zeroizing::new(bytes))
    }

    /// Parses a base64-encoded 32-byte key (standard base64).
    pub fn from_base64(encoded: &str) -> Result<Self, DomainError> {
        let decoded = BASE64_STANDARD
            .decode(encoded.trim())
            .map_err(|_| DomainError::Validation("invalid encryption key encoding".to_string()))?;
        let bytes: [u8; 32] = decoded
            .try_into()
            .map_err(|_| DomainError::Validation("encryption key must be 32 bytes".to_string()))?;
        Ok(Self::from_bytes(bytes))
    }

    /// Parses a 64-character hex-encoded 32-byte key.
    pub fn from_hex(encoded: &str) -> Result<Self, DomainError> {
        let decoded = hex::decode(encoded.trim())
            .map_err(|_| DomainError::Validation("invalid encryption key encoding".to_string()))?;
        let bytes: [u8; 32] = decoded
            .try_into()
            .map_err(|_| DomainError::Validation("encryption key must be 32 bytes".to_string()))?;
        Ok(Self::from_bytes(bytes))
    }

    /// Returns a reference to the 32-byte key material.
    pub fn as_bytes(&self) -> &[u8; 32] {
        &self.0
    }
}

impl fmt::Debug for EncryptionKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("EncryptionKey([REDACTED])")
    }
}

/// Hashes a plaintext password using Argon2id (`v0x13`) with a random cryptographic salt.
pub fn hash_password(password: &str) -> Result<String, DomainError> {
    if password.is_empty() {
        return Err(DomainError::Validation(
            "password must not be empty".to_string(),
        ));
    }
    let salt = SaltString::generate(&mut ArgonOsRng);
    let argon2 = Argon2::new(Algorithm::Argon2id, Version::V0x13, Params::default());
    argon2
        .hash_password(password.as_bytes(), &salt)
        .map(|h| h.to_string())
        .map_err(|_| DomainError::Internal("password hashing failed".to_string()))
}

/// Verifies a plaintext password against a PHC-formatted Argon2id hash.
///
/// Rejects malformed or non-Argon2id hashes (prevents algorithm downgrade) with `Ok(false)`.
pub fn verify_password(password: &str, password_hash: &str) -> Result<bool, DomainError> {
    let Ok(parsed) = PasswordHash::new(password_hash) else {
        return Ok(false);
    };
    if parsed.algorithm != Algorithm::Argon2id.ident() {
        return Ok(false);
    }
    let argon2 = Argon2::new(Algorithm::Argon2id, Version::V0x13, Params::default());
    match argon2.verify_password(password.as_bytes(), &parsed) {
        Ok(()) => Ok(true),
        Err(argon2::password_hash::Error::Password) => Ok(false),
        Err(_) => Err(DomainError::Internal(
            "password verification failed".to_string(),
        )),
    }
}

/// Encrypts UTF-8 plaintext with AES-256-GCM using a fresh random 96-bit nonce.
///
/// Wire format: `"v1:" + base64(nonce_12_bytes || ciphertext || gcm_tag_16_bytes)`.
pub fn encrypt_aes256_gcm(key: &EncryptionKey, plaintext: &str) -> Result<String, DomainError> {
    let cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(key.as_bytes()));
    let nonce = Aes256Gcm::generate_nonce(&mut AesOsRng);
    let ciphertext = cipher
        .encrypt(&nonce, plaintext.as_bytes())
        .map_err(|_| DomainError::Internal("encryption failed".to_string()))?;

    let mut combined = Vec::with_capacity(NONCE_LEN + ciphertext.len());
    combined.extend_from_slice(nonce.as_slice());
    combined.extend_from_slice(&ciphertext);

    Ok(format!(
        "{CIPHER_PREFIX}{}",
        BASE64_STANDARD.encode(&combined)
    ))
}

/// Decrypts a `"v1:"`-prefixed AES-256-GCM ciphertext into a zeroized UTF-8 string.
pub fn decrypt_aes256_gcm(
    key: &EncryptionKey,
    encoded: &str,
) -> Result<Zeroizing<String>, DomainError> {
    let payload_b64 = encoded
        .strip_prefix(CIPHER_PREFIX)
        .ok_or_else(|| DomainError::Validation("decryption failed".to_string()))?;
    let raw = BASE64_STANDARD
        .decode(payload_b64)
        .map_err(|_| DomainError::Validation("decryption failed".to_string()))?;
    if raw.len() < NONCE_LEN + GCM_TAG_LEN {
        return Err(DomainError::Validation("decryption failed".to_string()));
    }

    let (nonce_bytes, ct_bytes) = raw.split_at(NONCE_LEN);
    let cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(key.as_bytes()));
    let nonce = Nonce::from_slice(nonce_bytes);
    let plaintext_bytes = Zeroizing::new(
        cipher
            .decrypt(nonce, ct_bytes)
            .map_err(|_| DomainError::Validation("decryption failed".to_string()))?,
    );

    let plaintext = String::from_utf8(plaintext_bytes.to_vec())
        .map_err(|_| DomainError::Validation("decryption failed".to_string()))?;
    Ok(Zeroizing::new(plaintext))
}

/// Computes lowercase hex-encoded SHA-256 digest (used for `raw_ingestion_events.payload_hash`).
pub fn sha256_hex(data: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(data);
    hex::encode(hasher.finalize())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn argon2id_hash_and_verify_roundtrip() -> Result<(), Box<dyn std::error::Error>> {
        let hash = hash_password("kakeibo-secret-2026")?;
        assert!(hash.starts_with("$argon2id$"));
        assert!(verify_password("kakeibo-secret-2026", &hash)?);
        assert!(!verify_password("wrong-password", &hash)?);
        assert!(!verify_password(
            "kakeibo-secret-2026",
            "not-a-valid-phc-hash"
        )?);

        // Reject algorithm downgrade (argon2i instead of argon2id)
        let downgraded = hash.replacen("$argon2id$", "$argon2i$", 1);
        assert!(!verify_password("kakeibo-secret-2026", &downgraded)?);
        Ok(())
    }

    #[test]
    fn aes256_gcm_roundtrip_and_tamper_detection() -> Result<(), Box<dyn std::error::Error>> {
        let key_a = EncryptionKey::from_bytes([0x11; 32]);
        let key_b = EncryptionKey::from_bytes([0x22; 32]);

        let debug_str = format!("{key_a:?}");
        assert_eq!(debug_str, "EncryptionKey([REDACTED])");
        assert!(!debug_str.contains("17"));

        let ct1 = encrypt_aes256_gcm(&key_a, "imap://user:app-password@imap.gmail.com")?;
        let ct2 = encrypt_aes256_gcm(&key_a, "imap://user:app-password@imap.gmail.com")?;
        assert!(ct1.starts_with("v1:"));
        assert_ne!(
            ct1, ct2,
            "fresh 96-bit nonce must produce unique ciphertext"
        );

        let pt = decrypt_aes256_gcm(&key_a, &ct1)?;
        assert_eq!(pt.as_str(), "imap://user:app-password@imap.gmail.com");

        // Wrong key must fail
        match decrypt_aes256_gcm(&key_b, &ct1) {
            Err(DomainError::Validation(_)) => {}
            other => return Err(format!("expected Validation error, got {other:?}").into()),
        }

        // Tampered ciphertext must fail
        let mut tampered = ct1.clone();
        let last = tampered.pop().unwrap_or('A');
        tampered.push(if last == 'A' { 'B' } else { 'A' });
        match decrypt_aes256_gcm(&key_a, &tampered) {
            Err(DomainError::Validation(_)) => {}
            other => return Err(format!("expected Validation error, got {other:?}").into()),
        }

        // Hex and base64 key constructors
        let key_hex = EncryptionKey::from_hex(&hex::encode([0x11u8; 32]))?;
        let pt_hex = decrypt_aes256_gcm(&key_hex, &ct1)?;
        assert_eq!(pt_hex.as_str(), "imap://user:app-password@imap.gmail.com");

        let key_b64 = EncryptionKey::from_base64(&BASE64_STANDARD.encode([0x11u8; 32]))?;
        let pt_b64 = decrypt_aes256_gcm(&key_b64, &ct1)?;
        assert_eq!(pt_b64.as_str(), "imap://user:app-password@imap.gmail.com");

        Ok(())
    }

    #[test]
    fn sha256_hex_is_deterministic() {
        let digest = sha256_hex(b"hello-kakeibo");
        assert_eq!(digest.len(), 64);
        assert_eq!(digest, sha256_hex(b"hello-kakeibo"));
        assert_ne!(digest, sha256_hex(b"hello-kakeibo-2"));
    }
}
