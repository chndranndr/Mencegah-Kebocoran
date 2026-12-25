"use client";

import React, { useCallback, useEffect, useState } from "react";
import { Download, Plus, Sparkles, Trash2, X } from "lucide-react";
import { AppShell } from "@/components/AppShell";
import { MoneyDisplay } from "@/components/MoneyDisplay";
import {
  buildCanonicalSplits,
  SplitTransactionEditor,
  type SplitDraftRow,
} from "@/components/SplitTransactionEditor";
import {
  ReconciliationStatusBadge,
  TransactionKindBadge,
} from "@/components/StatusBadge";
import {
  accountGroupsApi,
  accountsApi,
  ApiError,
  categoriesApi,
  downloadExport,
  rulesApi,
  transactionsApi,
} from "@/lib/api";
import { useAuth } from "@/lib/auth";
import {
  dateInputToUtcIso,
  formatIsoDateId,
  getTodayDateInput,
} from "@/lib/dates";
import { parseUserMoneyInput, validateSplitSum } from "@/lib/money";
import type {
  AccountDto,
  AccountGroupDto,
  CategoryDto,
  ReconciliationStatus,
  TransactionDto,
  TransactionKind,
} from "@/lib/types";

export default function TransactionsPage() {
  const { status } = useAuth();
  const [transactions, setTransactions] = useState<TransactionDto[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const perPage = 25;

  const [accounts, setAccounts] = useState<AccountDto[]>([]);
  const [groups, setGroups] = useState<AccountGroupDto[]>([]);
  const [categories, setCategories] = useState<CategoryDto[]>([]);

  // Filters
  const [filterAccountId, setFilterAccountId] = useState("");
  const [filterGroupId, setFilterGroupId] = useState("");
  const [filterCategoryId, setFilterCategoryId] = useState("");
  const [filterKind, setFilterKind] = useState<"" | TransactionKind>("");
  const [filterRecon, setFilterRecon] = useState<"" | ReconciliationStatus>("");
  const [filterFrom, setFilterFrom] = useState("");
  const [filterTo, setFilterTo] = useState("");
  const [filterSearch, setFilterSearch] = useState("");

  // UI state
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [showCreateModal, setShowCreateModal] = useState(false);

  // Manual Entry + Split Form
  const [txAccountId, setTxAccountId] = useState("");
  const [txCounterpartyId, setTxCounterpartyId] = useState("");
  const [txCategoryId, setTxCategoryId] = useState("");
  const [txKind, setTxKind] = useState<TransactionKind>("expense");
  const [txAmount, setTxAmount] = useState("");
  const [txDate, setTxDate] = useState(() => getTodayDateInput());
  const [txMerchant, setTxMerchant] = useState("");
  const [txMemo, setTxMemo] = useState("");
  const [useSplit, setUseSplit] = useState(false);
  const [splitRows, setSplitRows] = useState<SplitDraftRow[]>([
    { id: "s-1", category_id: "", amount: "", memo: "" },
    { id: "s-2", category_id: "", amount: "", memo: "" },
  ]);

  // Quick Rule Creation Modal
  const [ruleTargetTx, setRuleTargetTx] = useState<TransactionDto | null>(null);
  const [rulePattern, setRulePattern] = useState("");
  const [ruleCategoryId, setRuleCategoryId] = useState("");

  const loadRefs = useCallback(async () => {
    if (status !== "authenticated") return;
    try {
      const [accRes, grpRes, catRes] = await Promise.all([
        accountsApi.list(),
        accountGroupsApi.list(),
        categoriesApi.list(),
      ]);
      setAccounts(accRes.accounts);
      setGroups(grpRes.groups);
      setCategories(catRes.categories);
      if (accRes.accounts.length > 0 && !txAccountId) {
        setTxAccountId(accRes.accounts[0].id);
      }
    } catch {
      // Errors surfaced by main list call
    }
  }, [status, txAccountId]);

  const loadTransactions = useCallback(async () => {
    if (status !== "authenticated") return;
    setLoading(true);
    setError(null);
    try {
      const res = await transactionsApi.list({
        account_id: filterAccountId || undefined,
        group_id: filterGroupId || undefined,
        category_id: filterCategoryId || undefined,
        kind: filterKind || undefined,
        reconciliation_status: filterRecon || undefined,
        from: filterFrom || undefined,
        to: filterTo || undefined,
        search: filterSearch.trim() || undefined,
        page,
        per_page: perPage,
      });
      setTransactions(res.transactions);
      setTotal(res.total);
    } catch (err) {
      setError(
        err instanceof ApiError ? err.message : "Gagal memuat daftar transaksi.",
      );
    } finally {
      setLoading(false);
    }
  }, [
    status,
    filterAccountId,
    filterGroupId,
    filterCategoryId,
    filterKind,
    filterRecon,
    filterFrom,
    filterTo,
    filterSearch,
    page,
  ]);

  useEffect(() => {
    let active = true;
    queueMicrotask(() => {
      if (active) void loadRefs();
    });
    return () => {
      active = false;
    };
  }, [loadRefs]);

  useEffect(() => {
    let active = true;
    queueMicrotask(() => {
      if (active) void loadTransactions();
    });
    return () => {
      active = false;
    };
  }, [loadTransactions]);

  const accountMap = new Map(accounts.map((a) => [a.id, a]));
  const categoryMap = new Map(categories.map((c) => [c.id, c]));

  const selectedTxAccount = accountMap.get(txAccountId) ?? accounts[0];
  const eligibleCategories =
    txKind === "transfer"
      ? []
      : categories.filter((c) => c.direction === txKind);

  const splitCheck = useSplit
    ? validateSplitSum(
        txAmount,
        splitRows.map((r) => r.amount),
      )
    : null;
  const splitCategoriesReady =
    !useSplit || splitRows.every((r) => r.category_id.length > 0);
  const canSubmitTx =
    Boolean(selectedTxAccount) &&
    parseUserMoneyInput(txAmount).ok &&
    (!useSplit ||
      (txKind !== "transfer" && Boolean(splitCheck?.valid) && splitCategoriesReady));

  const handleCreateTransaction = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedTxAccount) {
      setError("Pilih akun terlebih dahulu.");
      return;
    }
    const parsedAmount = parseUserMoneyInput(txAmount);
    if (!parsedAmount.ok || parsedAmount.minor <= 0n) {
      setError("Nominal transaksi harus lebih besar dari 0.");
      return;
    }

    if (txKind === "transfer" && !txCounterpartyId) {
      setError("Pilih akun tujuan transfer.");
      return;
    }

    let splitsPayload;
    if (useSplit && txKind !== "transfer") {
      const built = buildCanonicalSplits(txAmount, splitRows);
      if (!built.valid) {
        setError("Total split belum seimbang atau kategori split belum lengkap.");
        return;
      }
      splitsPayload = built.splits;
    }

    setError(null);
    setNotice(null);
    try {
      await transactionsApi.create({
        account_id: selectedTxAccount.id,
        counterparty_account_id:
          txKind === "transfer" ? txCounterpartyId : null,
        category_id:
          txKind === "transfer" || useSplit ? null : txCategoryId || null,
        kind: txKind,
        amount: parsedAmount.canonical,
        currency: selectedTxAccount.currency,
        occurred_at: dateInputToUtcIso(txDate),
        merchant: txMerchant.trim() || null,
        memo: txMemo.trim() || null,
        splits: splitsPayload,
      });

      setShowCreateModal(false);
      setTxAmount("");
      setTxMerchant("");
      setTxMemo("");
      setTxCategoryId("");
      setUseSplit(false);
      setNotice("Transaksi berhasil dicatat.");
      await Promise.all([loadTransactions(), loadRefs()]);
    } catch (err) {
      setError(
        err instanceof ApiError ? err.message : "Gagal menyimpan transaksi.",
      );
    }
  };

  const handleDeleteTx = async (id: string) => {
    setError(null);
    try {
      await transactionsApi.remove(id);
      setNotice("Transaksi dihapus dan saldo dikembalikan.");
      await Promise.all([loadTransactions(), loadRefs()]);
    } catch (err) {
      setError(
        err instanceof ApiError ? err.message : "Gagal menghapus transaksi.",
      );
    }
  };

  const handleExport = async (format: "csv" | "json") => {
    setError(null);
    try {
      await downloadExport({
        format,
        account_id: filterAccountId || undefined,
        group_id: filterGroupId || undefined,
        from: filterFrom || undefined,
        to: filterTo || undefined,
      });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Gagal mengekspor data.");
    }
  };

  const openRuleFromTx = (tx: TransactionDto) => {
    setRuleTargetTx(tx);
    setRulePattern(tx.merchant || tx.memo || "");
    setRuleCategoryId(tx.category_id || "");
  };

  const handleCreateRuleFromTx = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!rulePattern.trim() || !ruleCategoryId) return;
    setError(null);
    setNotice(null);
    try {
      await rulesApi.create({
        category_id: ruleCategoryId,
        priority: 50,
        match_type: "keyword",
        pattern: rulePattern.trim(),
        field: "any",
        is_active: true,
      });
      setRuleTargetTx(null);
      setNotice("Aturan otomatis berhasil dibuat dari transaksi.");
    } catch (err) {
      setError(
        err instanceof ApiError ? err.message : "Gagal membuat aturan otomatis.",
      );
    }
  };

  const totalPages = Math.max(1, Math.ceil(total / perPage));

  return (
    <AppShell
      title="Transaksi"
      subtitle="Buku besar terpadu dengan dukungan split transaksi presisi desimal, ekspor CSV/JSON, dan aturan otomatis."
      headerActions={
        <>
          <button
            type="button"
            onClick={() => handleExport("csv")}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
          >
            <Download className="h-3.5 w-3.5" />
            Ekspor CSV
          </button>
          <button
            type="button"
            onClick={() => handleExport("json")}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
          >
            <Download className="h-3.5 w-3.5" />
            Ekspor JSON
          </button>
          <button
            type="button"
            onClick={() => setShowCreateModal(true)}
            className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-2 text-xs font-semibold text-white hover:bg-emerald-700"
          >
            <Plus className="h-3.5 w-3.5" />
            Catat Transaksi
          </button>
        </>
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

      {/* Filter Bar */}
      <section className="mb-5 grid gap-3 rounded-xl border border-slate-200 bg-white p-4 shadow-sm sm:grid-cols-2 lg:grid-cols-4">
        <input
          type="text"
          placeholder="Cari merchant atau catatan..."
          value={filterSearch}
          onChange={(e) => {
            setFilterSearch(e.target.value);
            setPage(1);
          }}
          className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs focus:border-emerald-500 focus:outline-none"
        />
        <select
          value={filterAccountId}
          onChange={(e) => {
            setFilterAccountId(e.target.value);
            setPage(1);
          }}
          className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs focus:border-emerald-500 focus:outline-none"
        >
          <option value="">Semua Akun</option>
          {accounts.map((a) => (
            <option key={a.id} value={a.id}>
              {a.name}
            </option>
          ))}
        </select>
        <select
          value={filterGroupId}
          onChange={(e) => {
            setFilterGroupId(e.target.value);
            setPage(1);
          }}
          className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs focus:border-emerald-500 focus:outline-none"
        >
          <option value="">Semua Grup</option>
          {groups.map((g) => (
            <option key={g.id} value={g.id}>
              {g.name}
            </option>
          ))}
        </select>
        <select
          value={filterCategoryId}
          onChange={(e) => {
            setFilterCategoryId(e.target.value);
            setPage(1);
          }}
          className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs focus:border-emerald-500 focus:outline-none"
        >
          <option value="">Semua Kategori</option>
          {categories.map((c) => (
            <option key={c.id} value={c.id}>
              {c.parent_id ? `↳ ${c.name}` : c.name}
            </option>
          ))}
        </select>
        <select
          value={filterKind}
          onChange={(e) => {
            setFilterKind(e.target.value as "" | TransactionKind);
            setPage(1);
          }}
          className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs focus:border-emerald-500 focus:outline-none"
        >
          <option value="">Semua Jenis</option>
          <option value="expense">Pengeluaran</option>
          <option value="income">Pemasukan</option>
          <option value="transfer">Transfer</option>
        </select>
        <select
          value={filterRecon}
          onChange={(e) => {
            setFilterRecon(e.target.value as "" | ReconciliationStatus);
            setPage(1);
          }}
          className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs focus:border-emerald-500 focus:outline-none"
        >
          <option value="">Semua Status Rekonsiliasi</option>
          <option value="reconciled">Terekonsiliasi</option>
          <option value="unreconciled">Belum Rekonsiliasi</option>
          <option value="needs_review">Perlu Review</option>
        </select>
        <input
          type="date"
          aria-label="Dari tanggal"
          value={filterFrom}
          onChange={(e) => {
            setFilterFrom(e.target.value);
            setPage(1);
          }}
          className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs focus:border-emerald-500 focus:outline-none"
        />
        <input
          type="date"
          aria-label="Sampai tanggal"
          value={filterTo}
          onChange={(e) => {
            setFilterTo(e.target.value);
            setPage(1);
          }}
          className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs focus:border-emerald-500 focus:outline-none"
        />
      </section>

      {/* Transactions Table */}
      <section className="rounded-xl border border-slate-200 bg-white shadow-sm">
        <div className="overflow-x-auto">
          <table className="min-w-full divide-y divide-slate-200 text-left text-xs">
            <thead className="bg-slate-50 text-[11px] font-semibold uppercase tracking-wide text-slate-600">
              <tr>
                <th className="px-4 py-3">Tanggal</th>
                <th className="px-4 py-3">Akun</th>
                <th className="px-4 py-3">Merchant / Catatan</th>
                <th className="px-4 py-3">Kategori</th>
                <th className="px-4 py-3">Jenis</th>
                <th className="px-4 py-3">Status</th>
                <th className="px-4 py-3 text-right">Nominal</th>
                <th className="px-4 py-3 text-right">Aksi</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {loading && transactions.length === 0 ? (
                <tr>
                  <td colSpan={8} className="px-4 py-8 text-center text-slate-500">
                    Memuat transaksi...
                  </td>
                </tr>
              ) : transactions.length === 0 ? (
                <tr>
                  <td colSpan={8} className="px-4 py-8 text-center text-slate-500">
                    Belum ada transaksi yang sesuai filter.
                  </td>
                </tr>
              ) : (
                transactions.map((tx) => {
                  const acc = accountMap.get(tx.account_id);
                  const cp = tx.counterparty_account_id
                    ? accountMap.get(tx.counterparty_account_id)
                    : undefined;
                  const cat = tx.category_id
                    ? categoryMap.get(tx.category_id)
                    : undefined;

                  return (
                    <tr key={tx.id} className="hover:bg-slate-50/70">
                      <td className="px-4 py-3 whitespace-nowrap text-slate-700">
                        {formatIsoDateId(tx.occurred_at)}
                      </td>
                      <td className="px-4 py-3 whitespace-nowrap">
                        <p className="font-medium text-slate-900">
                          {acc?.name ?? "—"}
                        </p>
                        {cp && (
                          <p className="text-[11px] text-sky-700">→ {cp.name}</p>
                        )}
                      </td>
                      <td className="px-4 py-3">
                        <p className="font-medium text-slate-900">
                          {tx.merchant || tx.memo || "—"}
                        </p>
                        {tx.merchant && tx.memo && (
                          <p className="text-[11px] text-slate-500">{tx.memo}</p>
                        )}
                      </td>
                      <td className="px-4 py-3">
                        {tx.splits.length > 0 ? (
                          <span className="rounded bg-indigo-50 px-2 py-0.5 text-[11px] font-medium text-indigo-800 border border-indigo-200">
                            Split ({tx.splits.length} item)
                          </span>
                        ) : cat ? (
                          <span className="text-slate-700">{cat.name}</span>
                        ) : (
                          <span className="text-slate-400">Belum dikategorikan</span>
                        )}
                      </td>
                      <td className="px-4 py-3">
                        <TransactionKindBadge kind={tx.kind} />
                      </td>
                      <td className="px-4 py-3">
                        <ReconciliationStatusBadge status={tx.reconciliation_status} />
                      </td>
                      <td className="px-4 py-3 text-right font-semibold whitespace-nowrap">
                        <MoneyDisplay
                          value={
                            tx.kind === "expense" ? `-${tx.amount}` : tx.amount
                          }
                          currency={tx.currency}
                          colored={tx.kind !== "transfer"}
                        />
                      </td>
                      <td className="px-4 py-3 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-1">
                          {tx.kind !== "transfer" && (
                            <button
                              type="button"
                              onClick={() => openRuleFromTx(tx)}
                              title="Buat aturan otomatis dari koreksi ini"
                              className="rounded p-1.5 text-slate-500 hover:bg-emerald-50 hover:text-emerald-700"
                            >
                              <Sparkles className="h-3.5 w-3.5" />
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => handleDeleteTx(tx.id)}
                            aria-label="Hapus transaksi"
                            className="rounded p-1.5 text-slate-400 hover:bg-rose-50 hover:text-rose-600"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {/* Pagination */}
        <div className="flex items-center justify-between border-t border-slate-200 px-4 py-3 text-xs text-slate-600">
          <span>
            Total <strong>{total}</strong> transaksi &middot; Halaman {page} dari{" "}
            {totalPages}
          </span>
          <div className="flex gap-2">
            <button
              type="button"
              disabled={page <= 1}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              className="rounded border border-slate-300 px-2.5 py-1 hover:bg-slate-50 disabled:opacity-40"
            >
              Sebelumnya
            </button>
            <button
              type="button"
              disabled={page >= totalPages}
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              className="rounded border border-slate-300 px-2.5 py-1 hover:bg-slate-50 disabled:opacity-40"
            >
              Berikutnya
            </button>
          </div>
        </div>
      </section>

      {/* Manual Entry + Split Modal */}
      {showCreateModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
          <div className="max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-2xl bg-white p-6 shadow-xl">
            <div className="mb-4 flex items-center justify-between">
              <h2 className="text-lg font-bold text-slate-900">
                Catat Transaksi Baru
              </h2>
              <button
                type="button"
                onClick={() => setShowCreateModal(false)}
                className="rounded p-1 text-slate-500 hover:bg-slate-100"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <form onSubmit={handleCreateTransaction} className="space-y-4">
              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block text-xs font-medium text-slate-700">
                    Jenis Transaksi
                  </label>
                  <select
                    value={txKind}
                    onChange={(e) => {
                      const next = e.target.value as TransactionKind;
                      setTxKind(next);
                      if (next === "transfer") setUseSplit(false);
                    }}
                    className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
                  >
                    <option value="expense">Pengeluaran</option>
                    <option value="income">Pemasukan</option>
                    <option value="transfer">Transfer Antar Akun</option>
                  </select>
                </div>

                <div>
                  <label className="mb-1 block text-xs font-medium text-slate-700">
                    Tanggal
                  </label>
                  <input
                    type="date"
                    required
                    value={txDate}
                    onChange={(e) => setTxDate(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                  />
                </div>

                <div>
                  <label className="mb-1 block text-xs font-medium text-slate-700">
                    {txKind === "transfer" ? "Akun Sumber" : "Akun"}
                  </label>
                  <select
                    required
                    value={txAccountId}
                    onChange={(e) => setTxAccountId(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
                  >
                    {accounts.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.name} ({a.currency})
                      </option>
                    ))}
                  </select>
                </div>

                {txKind === "transfer" ? (
                  <div>
                    <label className="mb-1 block text-xs font-medium text-slate-700">
                      Akun Tujuan
                    </label>
                    <select
                      required
                      value={txCounterpartyId}
                      onChange={(e) => setTxCounterpartyId(e.target.value)}
                      className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
                    >
                      <option value="">-- Pilih Akun Tujuan --</option>
                      {accounts
                        .filter((a) => a.id !== txAccountId)
                        .map((a) => (
                          <option key={a.id} value={a.id}>
                            {a.name} ({a.currency})
                          </option>
                        ))}
                    </select>
                  </div>
                ) : (
                  <div>
                    <label className="mb-1 block text-xs font-medium text-slate-700">
                      Kategori
                    </label>
                    <select
                      disabled={useSplit}
                      value={txCategoryId}
                      onChange={(e) => setTxCategoryId(e.target.value)}
                      className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm disabled:bg-slate-100"
                    >
                      <option value="">Otomatis (via aturan)</option>
                      {eligibleCategories.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.parent_id ? `↳ ${c.name}` : c.name}
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                <div>
                  <label className="mb-1 block text-xs font-medium text-slate-700">
                    Nominal ({selectedTxAccount?.currency ?? "IDR"})
                  </label>
                  <input
                    type="text"
                    required
                    inputMode="decimal"
                    placeholder="cth. 150000.00"
                    value={txAmount}
                    onChange={(e) => setTxAmount(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm tabular-nums"
                  />
                </div>

                <div>
                  <label className="mb-1 block text-xs font-medium text-slate-700">
                    Merchant (Opsional)
                  </label>
                  <input
                    type="text"
                    placeholder="cth. Indomaret / Kopi Kenangan"
                    value={txMerchant}
                    onChange={(e) => setTxMerchant(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                  />
                </div>
              </div>

              <div>
                <label className="mb-1 block text-xs font-medium text-slate-700">
                  Catatan / Memo (Opsional)
                </label>
                <input
                  type="text"
                  placeholder="Catatan tambahan"
                  value={txMemo}
                  onChange={(e) => setTxMemo(e.target.value)}
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                />
              </div>

              {txKind !== "transfer" && (
                <label className="flex items-center gap-2 text-xs font-medium text-slate-700">
                  <input
                    type="checkbox"
                    checked={useSplit}
                    onChange={(e) => setUseSplit(e.target.checked)}
                    className="rounded border-slate-300 text-emerald-600 focus:ring-emerald-500"
                  />
                  Split transaksi ke beberapa kategori
                </label>
              )}

              {useSplit && txKind !== "transfer" && (
                <SplitTransactionEditor
                  totalAmount={txAmount}
                  currency={selectedTxAccount?.currency ?? "IDR"}
                  categories={eligibleCategories}
                  rows={splitRows}
                  onChange={setSplitRows}
                />
              )}

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setShowCreateModal(false)}
                  className="rounded-lg border border-slate-300 px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
                >
                  Batal
                </button>
                <button
                  type="submit"
                  disabled={!canSubmitTx}
                  className="rounded-lg bg-emerald-600 px-4 py-2 text-sm font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
                >
                  Simpan Transaksi
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Quick Create Rule Modal */}
      {ruleTargetTx && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
          <div className="w-full max-w-md rounded-2xl bg-white p-6 shadow-xl">
            <h2 className="text-base font-bold text-slate-900">
              Buat aturan otomatis dari koreksi ini
            </h2>
            <p className="mt-1 text-xs text-slate-500">
              Transaksi mendatang yang cocok akan otomatis diberi kategori terpilih.
            </p>
            <form onSubmit={handleCreateRuleFromTx} className="mt-4 space-y-3">
              <div>
                <label className="mb-1 block text-xs font-medium text-slate-700">
                  Kata Kunci
                </label>
                <input
                  type="text"
                  required
                  value={rulePattern}
                  onChange={(e) => setRulePattern(e.target.value)}
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium text-slate-700">
                  Kategori Tujuan
                </label>
                <select
                  required
                  value={ruleCategoryId}
                  onChange={(e) => setRuleCategoryId(e.target.value)}
                  className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
                >
                  <option value="">-- Pilih Kategori --</option>
                  {categories
                    .filter((c) => c.direction === ruleTargetTx.kind)
                    .map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.parent_id ? `↳ ${c.name}` : c.name}
                      </option>
                    ))}
                </select>
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setRuleTargetTx(null)}
                  className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-medium text-slate-700"
                >
                  Batal
                </button>
                <button
                  type="submit"
                  className="rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700"
                >
                  Simpan Aturan
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </AppShell>
  );
}
