# Web Dashboard (`apps/web`)

Phase 1 web frontend (Next.js / React + TypeScript + Tailwind CSS + ECharts/Recharts).

## Scope (PRD Section 7 & Phase 1)
- Cashflow dashboard with custom closing day and interactive daily spending calendar
- Drag-and-drop BCA CSV/PDF e-Statement upload with dry-run Import Preview (`Baru`, `Duplikat`, `Transfer Terdeteksi`, `Perlu Review`)
- Split-transaction editor and `category_rules` management
- Monthly budgets with burn-rate projection and `safe-to-spend` indicator
- Daily asset snapshots trend charts (1M/3M/6M/1Y/All) and CSV/JSON export

When scaffolding this package, add its typecheck, lint, and test commands to `scripts/check.sh`.
