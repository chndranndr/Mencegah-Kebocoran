# Mobile Companion App (`apps/mobile`)

Phase 2 companion app for Android and iOS.

- Framework selection (Flutter vs. React Native) will be recorded in `docs/design-docs/adr-002-mobile-stack.md` before scaffolding.
- Core features: quick manual entry, biometric/PIN app lock, balance & budget summary, receipt OCR camera upload (`POST /api/ingest/receipt`), and Android real-time notification listener health status.
- See [android-listener/README.md](android-listener/README.md) for the native Kotlin `NotificationListenerService` privacy contract.
