"use client";

import type { PreviewRowStatus, ReconciliationStatus, TransactionKind } from "@/lib/types";

const PREVIEW_BADGE_STYLES: Record<PreviewRowStatus, string> = {
  Baru: "border-emerald-200 bg-emerald-50 text-emerald-800",
  Duplikat: "border-slate-200 bg-slate-100 text-slate-700",
  "Transfer Terdeteksi": "border-sky-200 bg-sky-50 text-sky-800",
  "Perlu Review": "border-amber-200 bg-amber-50 text-amber-800",
};

const RECON_BADGE_LABELS: Record<ReconciliationStatus, { label: string; style: string }> = {
  unreconciled: {
    label: "Belum Rekonsiliasi",
    style: "border-slate-200 bg-slate-100 text-slate-700",
  },
  reconciled: {
    label: "Terekonsiliasi",
    style: "border-emerald-200 bg-emerald-50 text-emerald-800",
  },
  needs_review: {
    label: "Perlu Review",
    style: "border-amber-200 bg-amber-50 text-amber-800",
  },
};

const KIND_BADGE_LABELS: Record<TransactionKind, { label: string; style: string }> = {
  income: {
    label: "Pemasukan",
    style: "border-emerald-200 bg-emerald-50 text-emerald-800",
  },
  expense: {
    label: "Pengeluaran",
    style: "border-rose-200 bg-rose-50 text-rose-800",
  },
  transfer: {
    label: "Transfer",
    style: "border-sky-200 bg-sky-50 text-sky-800",
  },
};

export function PreviewStatusBadge({ status }: { status: PreviewRowStatus }) {
  return (
    <span
      className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-medium whitespace-nowrap ${PREVIEW_BADGE_STYLES[status]}`}
    >
      {status}
    </span>
  );
}

export function ReconciliationStatusBadge({ status }: { status: ReconciliationStatus }) {
  const cfg = RECON_BADGE_LABELS[status];
  return (
    <span
      className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-medium whitespace-nowrap ${cfg.style}`}
    >
      {cfg.label}
    </span>
  );
}

export function TransactionKindBadge({ kind }: { kind: TransactionKind }) {
  const cfg = KIND_BADGE_LABELS[kind];
  return (
    <span
      className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-medium whitespace-nowrap ${cfg.style}`}
    >
      {cfg.label}
    </span>
  );
}
