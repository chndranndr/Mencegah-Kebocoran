//! Layer 3 HTTP API runtime (`axum`) composition root.

use mk_domain::TransactionParser;

fn main() {
    let parser = mk_parsers::ShopeePayNotificationParser;
    let _record_type = std::any::type_name::<mk_storage::RawIngestionRecord>();
    println!(
        "mk-api scaffold ready (allowlisted Android packages: {}, transfer window: {}s, parser: {})",
        mk_domain::ANDROID_PACKAGE_ALLOWLIST.len(),
        mk_ledger::INTERNAL_TRANSFER_WINDOW_SECS,
        parser.provider_key()
    );
}
