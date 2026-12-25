use chrono::Utc;
use mk_domain::{IngestionStatus, ParseOutcome, TransactionParser};
use mk_parsers::ShopeePayNotificationParser;
use mk_storage::{connect_pool, run_migrations, RawIngestionRepo, SnapshotRepo, UserRepo};
use tokio::time::{interval, Duration};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let pool = connect_pool(&std::env::var("DATABASE_URL")?, 4).await?;
    run_migrations(&pool).await?;
    let users = UserRepo::new(pool.clone());
    let snapshots = SnapshotRepo::new(pool.clone());
    let events = RawIngestionRepo::new(pool);
    let mut last = None;
    let mut timer = interval(Duration::from_secs(2));
    loop {
        timer.tick().await;
        let today = Utc::now().date_naive();
        if last != Some(today) {
            for u in users.list_all_ids().await? {
                snapshots.capture_for_user(u, today).await?;
            }
            last = Some(today);
        }
        for e in events.list_pending(100).await? {
            let status = if e.provider_key == ShopeePayNotificationParser.provider_key()
                && matches!(
                    ShopeePayNotificationParser.parse(&e.raw_payload),
                    Ok(ParseOutcome::IgnoredPromo { .. })
                ) {
                IngestionStatus::IgnoredPromo
            } else {
                IngestionStatus::NeedsReview
            };
            events
                .update_parse_outcome(e.user_id, e.id, status, None, false)
                .await?;
        }
    }
}
