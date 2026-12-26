# Mobile Companion App (`apps/mobile`)

Phase 2 companion app for Android and iOS.

- [ADR-002](../../docs/design-docs/adr-002-mobile-stack.md) proposes React Native + TypeScript with a native Kotlin listener. Accept the ADR before scaffolding.
- [Phase 2 execution plan](../../docs/exec-plans/active/phase-2-mobile-listener-ocr.md) and [acceptance criteria](../../docs/product-specs/phase-2-acceptance.md).
- Core features: quick manual entry, biometric/PIN app lock, balance & budget summary, receipt OCR camera upload (`POST /api/ingest/receipt`), and Android real-time notification listener health status.
- See [android-listener/README.md](android-listener/README.md) for the native Kotlin `NotificationListenerService` privacy contract.
