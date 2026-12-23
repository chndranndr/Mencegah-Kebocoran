//! Layer 3 async background worker (reconciliation, IMAP email polling, daily snapshots, alerts).

use mk_domain::TransactionParser;

fn main() {
    let parser = mk_parsers::ShopeePayNotificationParser;
    let _record_type = std::any::type_name::<mk_storage::RawIngestionRecord>();
    println!(
        "mk-worker scaffold ready (transfer window: {}s, parser: {})",
        mk_ledger::INTERNAL_TRANSFER_WINDOW_SECS,
        parser.provider_key()
    );
}
