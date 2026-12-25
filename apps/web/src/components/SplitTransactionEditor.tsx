"use client";

import React from "react";
import { Plus, Trash2 } from "lucide-react";
import {
  formatMoney,
  parseUserMoneyInput,
  validateSplitSum,
} from "@/lib/money";
import type {
  CategoryDto,
  Currency,
  TransactionSplitInput,
} from "@/lib/types";

export interface SplitDraftRow {
  id: string;
  category_id: string;
  amount: string;
  memo: string;
}

export interface SplitTransactionEditorProps {
  totalAmount: string;
  currency: Currency;
  categories: CategoryDto[];
  rows: SplitDraftRow[];
  onChange: (rows: SplitDraftRow[]) => void;
  onValidSplitsChange?: (splits: TransactionSplitInput[] | null) => void;
}

export function buildCanonicalSplits(
  totalAmount: string,
  rows: SplitDraftRow[],
): { valid: boolean; splits: TransactionSplitInput[] } {
  const validation = validateSplitSum(
    totalAmount,
    rows.map((r) => r.amount),
  );
  if (!validation.valid) {
    return { valid: false, splits: [] };
  }

  const result: TransactionSplitInput[] = [];
  for (const row of rows) {
    if (!row.category_id) {
      return { valid: false, splits: [] };
    }
    const parsed = parseUserMoneyInput(row.amount);
    if (!parsed.ok || parsed.minor <= 0n) {
      return { valid: false, splits: [] };
    }
    result.push({
      category_id: row.category_id,
      amount: parsed.canonical,
      memo: row.memo.trim() ? row.memo.trim() : null,
    });
  }

  return { valid: true, splits: result };
}

export function SplitTransactionEditor({
  totalAmount,
  currency,
  categories,
  rows,
  onChange,
  onValidSplitsChange,
}: SplitTransactionEditorProps) {
  const validation = validateSplitSum(
    totalAmount,
    rows.map((r) => r.amount),
    currency,
  );

  const missingCategory = rows.some((r) => !r.category_id);
  const allValid = validation.valid && !missingCategory;

  const notifyChange = (nextRows: SplitDraftRow[]) => {
    onChange(nextRows);
    if (onValidSplitsChange) {
      const built = buildCanonicalSplits(totalAmount, nextRows);
      onValidSplitsChange(built.valid ? built.splits : null);
    }
  };

  const handleAddRow = () => {
    const nextId = `split-${Date.now()}-${rows.length}`;
    const defaultCat = categories[0]?.id ?? "";
    const remaining =
      validation.diffMinor > 0n ? validation.diffCanonical : "";
    notifyChange([
      ...rows,
      { id: nextId, category_id: defaultCat, amount: remaining, memo: "" },
    ]);
  };

  const handleRemoveRow = (id: string) => {
    notifyChange(rows.filter((r) => r.id !== id));
  };

  const handleUpdateRow = (
    id: string,
    patch: Partial<Omit<SplitDraftRow, "id">>,
  ) => {
    notifyChange(rows.map((r) => (r.id === id ? { ...r, ...patch } : r)));
  };

  return (
    <div className="space-y-3 rounded-lg border border-slate-200 bg-slate-50/70 p-3">
      <div className="flex items-center justify-between">
        <div>
          <p className="text-xs font-semibold text-slate-800">
            Rincian Split Transaksi
          </p>
          <p className="text-[11px] text-slate-500">
            Jumlah seluruh split wajib sama persis dengan total transaksi (presisi
            BigInt).
          </p>
        </div>
        <button
          type="button"
          onClick={handleAddRow}
          className="inline-flex items-center gap-1 rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100"
        >
          <Plus className="h-3.5 w-3.5" />
          Tambah Split
        </button>
      </div>

      <div className="space-y-2">
        {rows.map((row, idx) => (
          <div
            key={row.id}
            className="grid gap-2 rounded-md border border-slate-200 bg-white p-2 sm:grid-cols-12"
          >
            <div className="sm:col-span-4">
              <label
                htmlFor={`split-cat-${row.id}`}
                className="mb-0.5 block text-[10px] font-medium text-slate-500"
              >
                Kategori Split #{idx + 1}
              </label>
              <select
                id={`split-cat-${row.id}`}
                aria-label={`Kategori Split #${idx + 1}`}
                value={row.category_id}
                onChange={(e) =>
                  handleUpdateRow(row.id, { category_id: e.target.value })
                }
                className="w-full rounded-md border border-slate-300 px-2 py-1.5 text-xs text-slate-900 focus:border-emerald-500 focus:outline-none"
              >
                <option value="">-- Pilih Kategori --</option>
                {categories.map((cat) => (
                  <option key={cat.id} value={cat.id}>
                    {cat.parent_id ? `↳ ${cat.name}` : cat.name}
                  </option>
                ))}
              </select>
            </div>
            <div className="sm:col-span-3">
              <label
                htmlFor={`split-amt-${row.id}`}
                className="mb-0.5 block text-[10px] font-medium text-slate-500"
              >
                Nominal Split #{idx + 1}
              </label>
              <input
                id={`split-amt-${row.id}`}
                aria-label={`Nominal Split #${idx + 1}`}
                type="text"
                inputMode="decimal"
                placeholder="0.00"
                value={row.amount}
                onChange={(e) =>
                  handleUpdateRow(row.id, { amount: e.target.value })
                }
                className="w-full rounded-md border border-slate-300 px-2 py-1.5 text-xs tabular-nums text-slate-900 focus:border-emerald-500 focus:outline-none"
              />
            </div>
            <div className="sm:col-span-4">
              <label
                htmlFor={`split-memo-${row.id}`}
                className="mb-0.5 block text-[10px] font-medium text-slate-500"
              >
                Catatan Split #{idx + 1}
              </label>
              <input
                id={`split-memo-${row.id}`}
                aria-label={`Catatan Split #${idx + 1}`}
                type="text"
                placeholder="Opsional"
                value={row.memo}
                onChange={(e) =>
                  handleUpdateRow(row.id, { memo: e.target.value })
                }
                className="w-full rounded-md border border-slate-300 px-2 py-1.5 text-xs text-slate-900 focus:border-emerald-500 focus:outline-none"
              />
            </div>
            <div className="flex items-end justify-end sm:col-span-1">
              <button
                type="button"
                aria-label={`Hapus split #${idx + 1}`}
                onClick={() => handleRemoveRow(row.id)}
                className="rounded-md p-1.5 text-slate-400 hover:bg-rose-50 hover:text-rose-600"
              >
                <Trash2 className="h-4 w-4" />
              </button>
            </div>
          </div>
        ))}
      </div>

      {/* Live BigInt Reconciliation Footer */}
      <div
        className={`flex flex-col gap-1 rounded-md border px-3 py-2 text-xs sm:flex-row sm:items-center sm:justify-between ${
          allValid
            ? "border-emerald-200 bg-emerald-50 text-emerald-800"
            : "border-amber-200 bg-amber-50 text-amber-900"
        }`}
        role="status"
      >
        <div className="flex flex-wrap gap-3 tabular-nums">
          <span>
            Total: <strong>{formatMoney(validation.totalCanonical, currency)}</strong>
          </span>
          <span>
            Jumlah Split:{" "}
            <strong>{formatMoney(validation.splitsSumCanonical, currency)}</strong>
          </span>
          <span>
            Selisih:{" "}
            <strong>{formatMoney(validation.diffCanonical, currency)}</strong>
          </span>
        </div>
        <span className="font-medium">
          {allValid
            ? "Seimbang"
            : missingCategory && validation.valid
              ? "Pilih kategori untuk setiap baris split."
              : validation.error}
        </span>
      </div>
    </div>
  );
}
