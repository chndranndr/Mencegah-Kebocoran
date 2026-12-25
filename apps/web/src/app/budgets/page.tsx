"use client";

import React, { useCallback, useEffect, useState } from "react";
import { ChevronLeft, ChevronRight, Trash2 } from "lucide-react";
import { AppShell } from "@/components/AppShell";
import { MoneyDisplay } from "@/components/MoneyDisplay";
import { ApiError, budgetsApi, categoriesApi } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import {
  formatIsoDateId,
  formatYearMonthId,
  getCurrentYearMonth,
  shiftYearMonth,
} from "@/lib/dates";
import {
  isValidApiDecimal,
  parseMoneyToMinor,
  parseUserMoneyInput,
} from "@/lib/money";
import {
  CURRENCIES,
  type BudgetListResponse,
  type CategoryDto,
  type Currency,
} from "@/lib/types";

export default function BudgetsPage() {
  const { status } = useAuth();
  const [month, setMonth] = useState<string>(() => getCurrentYearMonth());
  const [data, setData] = useState<BudgetListResponse | null>(null);
  const [categories, setCategories] = useState<CategoryDto[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [categoryId, setCategoryId] = useState("");
  const [amountLimit, setAmountLimit] = useState("");
  const [currency, setCurrency] = useState<Currency>("IDR");

  const loadData = useCallback(async () => {
    if (status !== "authenticated") return;
    setError(null);
    try {
      const [bRes, cRes] = await Promise.all([
        budgetsApi.list(month),
        categoriesApi.list("expense"),
      ]);
      setData(bRes);
      setCategories(cRes.categories);
    } catch (err) {
      setError(
        err instanceof ApiError ? err.message : "Gagal memuat anggaran bulanan.",
      );
    }
  }, [status, month]);

  useEffect(() => {
    let active = true;
    queueMicrotask(() => {
      if (active) void loadData();
    });
    return () => {
      active = false;
    };
  }, [loadData]);

  const handleCreateBudget = async (e: React.FormEvent) => {
    e.preventDefault();
    const parsed = parseUserMoneyInput(amountLimit);
    if (!parsed.ok || parsed.minor <= 0n) {
      setError("Batas anggaran harus lebih besar dari 0.");
      return;
    }

    setError(null);
    setNotice(null);
    try {
      await budgetsApi.create({
        category_id: categoryId || null,
        amount_limit: parsed.canonical,
        currency,
      });
      setAmountLimit("");
      setCategoryId("");
      setNotice("Anggaran berhasil ditambahkan.");
      await loadData();
    } catch (err) {
      setError(
        err instanceof ApiError ? err.message : "Gagal menambahkan anggaran.",
      );
    }
  };

  const handleDeleteBudget = async (id: string) => {
    setError(null);
    try {
      await budgetsApi.remove(id);
      await loadData();
    } catch (err) {
      setError(
        err instanceof ApiError ? err.message : "Gagal menghapus anggaran.",
      );
    }
  };

  return (
    <AppShell
      title="Anggaran Bulanan"
      subtitle={
        data
          ? `Periode ${formatIsoDateId(data.period.start)} – ${formatIsoDateId(data.period.end)}`
          : "Pantau burn rate, proyeksi akhir bulan, dan batas aman harian."
      }
      headerActions={
        <div className="inline-flex items-center rounded-lg border border-slate-200 bg-white">
          <button
            type="button"
            onClick={() => setMonth((m) => shiftYearMonth(m, -1))}
            className="p-2 text-slate-600 hover:bg-slate-50"
            aria-label="Bulan sebelumnya"
          >
            <ChevronLeft className="h-4 w-4" />
          </button>
          <span className="min-w-[130px] px-2 text-center text-xs font-semibold text-slate-800">
            {formatYearMonthId(month)}
          </span>
          <button
            type="button"
            onClick={() => setMonth((m) => shiftYearMonth(m, 1))}
            className="p-2 text-slate-600 hover:bg-slate-50"
            aria-label="Bulan berikutnya"
          >
            <ChevronRight className="h-4 w-4" />
          </button>
        </div>
      }
    >
      {error && (
        <div
          role="alert"
          className="mb-4 rounded-lg border border-rose-200 bg-rose-50 p-3 text-sm text-rose-800"
        >
          {error}
        </div>
      )}
      {notice && (
        <div className="mb-4 rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-800">
          {notice}
        </div>
      )}

      {/* Create Budget Form */}
      <form
        onSubmit={handleCreateBudget}
        className="mb-6 grid gap-3 rounded-xl border border-slate-200 bg-white p-5 shadow-sm sm:grid-cols-4"
      >
        <select
          value={categoryId}
          onChange={(e) => setCategoryId(e.target.value)}
          className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
        >
          <option value="">Total Bulanan (Keseluruhan)</option>
          {categories.map((c) => (
            <option key={c.id} value={c.id}>
              {c.parent_id ? `↳ ${c.name}` : c.name}
            </option>
          ))}
        </select>
        <input
          type="text"
          required
          inputMode="decimal"
          placeholder="Batas anggaran (cth. 3000000)"
          value={amountLimit}
          onChange={(e) => setAmountLimit(e.target.value)}
          className="rounded-lg border border-slate-300 px-3 py-2 text-sm tabular-nums"
        />
        <select
          value={currency}
          onChange={(e) => setCurrency(e.target.value as Currency)}
          className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
        >
          {CURRENCIES.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </select>
        <button
          type="submit"
          className="rounded-lg bg-emerald-600 px-4 py-2 text-sm font-semibold text-white hover:bg-emerald-700"
        >
          Simpan Anggaran
        </button>
      </form>

      {/* Budget Cards */}
      {!data || data.budgets.length === 0 ? (
        <div className="rounded-xl border border-dashed border-slate-300 bg-white p-10 text-center text-sm text-slate-500">
          Belum ada anggaran untuk bulan ini. Tambahkan{" "}
          <strong>Total Bulanan</strong> atau anggaran per kategori di atas.
        </div>
      ) : (
        <div className="grid gap-4 md:grid-cols-2">
          {data.budgets.map((b) => {
            const usageValid = isValidApiDecimal(b.usage_pct);
            const usageMinor = usageValid ? parseMoneyToMinor(b.usage_pct) : 0n;
            const isOver = usageValid && usageMinor >= 10000n;
            const isWarn = usageValid && !isOver && usageMinor >= 8000n;
            const barColor = isOver
              ? "bg-rose-500"
              : isWarn
                ? "bg-amber-500"
                : "bg-emerald-500";
            const barWidthPct =
              !usageValid || usageMinor <= 0n
                ? "0"
                : isOver
                  ? "100"
                  : (usageMinor / 100n).toString();

            return (
              <article
                key={b.id}
                className={`rounded-xl border bg-white p-5 shadow-sm ${
                  isOver
                    ? "border-rose-200"
                    : isWarn
                      ? "border-amber-200"
                      : "border-slate-200"
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <h2 className="text-base font-semibold text-slate-900">
                      {b.category_name}
                    </h2>
                    <p className="text-xs text-slate-500">
                      Batas:{" "}
                      <MoneyDisplay value={b.amount_limit} currency={b.currency} />
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <span
                      className={`rounded-full px-2.5 py-0.5 text-xs font-semibold tabular-nums ${
                        isOver
                          ? "bg-rose-50 text-rose-700"
                          : isWarn
                            ? "bg-amber-50 text-amber-800"
                            : "bg-emerald-50 text-emerald-700"
                      }`}
                    >
                      {b.usage_pct}%
                    </span>
                    <button
                      type="button"
                      onClick={() => handleDeleteBudget(b.id)}
                      aria-label={`Hapus anggaran ${b.category_name}`}
                      className="rounded p-1 text-slate-400 hover:bg-rose-50 hover:text-rose-600"
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </div>
                </div>

                <div className="mt-3 h-2.5 w-full overflow-hidden rounded-full bg-slate-100">
                  <div
                    className={`h-full rounded-full transition-all ${barColor}`}
                    style={{ width: `${barWidthPct}%` }}
                  />
                </div>

                <div className="mt-4 grid grid-cols-2 gap-3 text-xs">
                  <div>
                    <p className="text-slate-500">Terpakai</p>
                    <p className="font-semibold text-slate-900">
                      <MoneyDisplay value={b.spent} currency={b.currency} />
                    </p>
                  </div>
                  <div>
                    <p className="text-slate-500">Sisa Anggaran</p>
                    <p className="font-semibold">
                      <MoneyDisplay
                        value={b.remaining}
                        currency={b.currency}
                        colored
                      />
                    </p>
                  </div>
                  <div>
                    <p className="text-slate-500">Safe-to-Spend Harian</p>
                    <p className="font-semibold text-emerald-700">
                      <MoneyDisplay
                        value={b.safe_to_spend_daily}
                        currency={b.currency}
                      />
                    </p>
                  </div>
                  <div>
                    <p className="text-slate-500">Proyeksi Akhir Bulan</p>
                    <p className="font-semibold text-slate-800">
                      <MoneyDisplay
                        value={b.projected_end_of_month}
                        currency={b.currency}
                      />
                    </p>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </AppShell>
  );
}
