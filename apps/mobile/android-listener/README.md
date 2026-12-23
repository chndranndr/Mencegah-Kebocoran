# Android Native Notification Listener (`apps/mobile/android-listener`)

Native Kotlin module implementing Android `NotificationListenerService` + `WorkManager` offline queue (PRD FR-08).

## Mandatory Privacy & Reliability Contract
- Never declare `READ_SMS` in `AndroidManifest.xml` (mechanically enforced by `scripts/check-invariants.sh`).
- Check `sbn.packageName` against the strict allowlist before inspecting any notification text:
  - `com.bca.mybca.omni.android`
  - `com.bca`
  - `com.shopeepay.id`
  - `com.shopee.id`
- Ignore notifications with `Notification.FLAG_GROUP_SUMMARY`.
- Prefer `Notification.EXTRA_BIG_TEXT` over `Notification.EXTRA_TEXT` so merchant names and reference numbers are not truncated.
- Drop promotional/marketing notifications locally via transactional keyword allowlist before enqueuing.
- Persist accepted payloads in a local `WorkManager` queue so offline notifications deliver reliably to `POST /api/ingest/notification` when connectivity resumes.
