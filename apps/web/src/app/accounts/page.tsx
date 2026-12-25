"use client";

import React, { useCallback, useEffect, useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import { AppShell } from "@/components/AppShell";
import { MoneyDisplay } from "@/components/MoneyDisplay";
import { accountGroupsApi, accountsApi, ApiError } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { parseUserMoneyInput } from "@/lib/money";
import {
  ACCOUNT_TYPE_LABELS,
  ACCOUNT_TYPES,
  CURRENCIES,
  type AccountDto,
  type AccountGroupDto,
  type AccountType,
  type Currency,
} from "@/lib/types";

export default function AccountsPage() {
  const { status } = useAuth();
  const [groups, setGroups] = useState<AccountGroupDto[]>([]);
  const [accounts, setAccounts] = useState<AccountDto[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Group form
  const [groupName, setGroupName] = useState("");

  // Account form
  const [accName, setAccName] = useState("");
  const [accType, setAccType] = useState<AccountType>("bank");
  const [accCurrency, setAccCurrency] = useState<Currency>("IDR");
  const [accInitialBalance, setAccInitialBalance] = useState("0");
  const [accGroupId, setAccGroupId] = useState("");
  const [accInstitution, setAccInstitution] = useState("");

  const loadData = useCallback(async () => {
    if (status !== "authenticated") return;
    setLoading(true);
    setError(null);
    try {
      const [gRes, aRes] = await Promise.all([
        accountGroupsApi.list(),
        accountsApi.list(),
      ]);
      setGroups(gRes.groups);
      setAccounts(aRes.accounts);
    } catch (err) {
      setError(
        err instanceof ApiError ? err.message : "Gagal memuat daftar akun.",
      );
    } finally {
      setLoading(false);
    }
  }, [status]);

  useEffect(() => {
    let active = true;
    queueMicrotask(() => {
      if (active) void loadData();
    });
    return () => {
      active = false;
    };
  }, [loadData]);

  const handleCreateGroup = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!groupName.trim()) return;
    setError(null);
    setNotice(null);
    try {
      await accountGroupsApi.create({ name: groupName.trim() });
      setGroupName("");
      setNotice("Grup akun berhasil ditambahkan.");
      await loadData();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Gagal menambah grup akun.");
    }
  };

  const handleDeleteGroup = async (id: string) => {
    setError(null);
    try {
      await accountGroupsApi.remove(id);
      await loadData();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Gagal menghapus grup akun.");
    }
  };

  const handleCreateAccount = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!accName.trim()) return;
    const parsedBal = parseUserMoneyInput(accInitialBalance || "0");
    if (!parsedBal.ok) {
      setError(parsedBal.error);
      return;
    }

    setError(null);
    setNotice(null);
    try {
      await accountsApi.create({
        name: accName.trim(),
        account_type: accType,
        currency: accCurrency,
        initial_balance: parsedBal.canonical,
        group_id: accGroupId || null,
        institution: accInstitution.trim() || null,
      });
      setAccName("");
      setAccInitialBalance("0");
      setAccInstitution("");
      setNotice("Akun baru berhasil dibuat.");
      await loadData();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Gagal menambah akun.");
    }
  };

  const handleDeleteAccount = async (id: string) => {
    setError(null);
    try {
      await accountsApi.remove(id);
      await loadData();
    } catch (err) {
      setError(
        err instanceof ApiError
          ? err.message
          : "Akun tidak dapat dihapus (mungkin sudah memiliki transaksi).",
      );
    }
  };

  const groupMap = new Map(groups.map((g) => [g.id, g.name]));

  return (
    <AppShell
      title="Akun & Grup Akun"
      subtitle="Kelola rekening Bank BCA, Saldo ShopeePay, Kartu Kredit/SPayLater, dan aset multi-mata uang."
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

      <div className="mb-6 rounded-xl border border-sky-200 bg-sky-50 p-4 text-xs text-sky-900">
        <strong>Konvensi Saldo Bertanda (Signed Ledger Balance):</strong> Untuk semua
        jenis akun termasuk <em>Kartu Kredit</em> dan <em>SPayLater</em>, pengeluaran
        selalu mengurangi saldo (contoh: tagihan Rp 100.000 tercatat sebagai{" "}
        <code>-Rp 100.000,00</code>). Pembayaran tagihan via transfer dari BCA ke
        SPayLater akan mengembalikan saldo ke <code>Rp 0,00</code> tanpa menghitung
        pengeluaran dua kali.
      </div>

      <div className="grid gap-6 lg:grid-cols-3">
        {/* Account Groups Column */}
        <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
          <h2 className="text-base font-semibold text-slate-900">Grup Akun</h2>
          <p className="mt-0.5 text-xs text-slate-500">
            Misalnya: Operasional Harian, Dana Darurat, Investasi.
          </p>

          <form onSubmit={handleCreateGroup} className="mt-4 flex gap-2">
            <input
              type="text"
              placeholder="Nama grup baru"
              value={groupName}
              onChange={(e) => setGroupName(e.target.value)}
              className="min-w-0 flex-1 rounded-lg border border-slate-300 px-3 py-1.5 text-sm focus:border-emerald-500 focus:outline-none"
            />
            <button
              type="submit"
              className="inline-flex items-center gap-1 rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-slate-800"
            >
              <Plus className="h-3.5 w-3.5" />
              Tambah
            </button>
          </form>

          <ul className="mt-4 divide-y divide-slate-100">
            {groups.length === 0 ? (
              <li className="py-4 text-center text-xs text-slate-400">
                Belum ada grup akun.
              </li>
            ) : (
              groups.map((g) => (
                <li
                  key={g.id}
                  className="flex items-center justify-between py-2.5 text-sm"
                >
                  <span className="font-medium text-slate-800">{g.name}</span>
                  <button
                    type="button"
                    onClick={() => handleDeleteGroup(g.id)}
                    aria-label={`Hapus grup ${g.name}`}
                    className="rounded p-1 text-slate-400 hover:bg-rose-50 hover:text-rose-600"
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </li>
              ))
            )}
          </ul>
        </section>

        {/* Accounts Column */}
        <section className="space-y-6 lg:col-span-2">
          <form
            onSubmit={handleCreateAccount}
            className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm"
          >
            <h2 className="text-base font-semibold text-slate-900">
              Tambah Akun Baru
            </h2>
            <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              <div>
                <label className="mb-1 block text-xs font-medium text-slate-600">
                  Nama Akun
                </label>
                <input
                  type="text"
                  required
                  placeholder="cth. BCA Tahapan"
                  value={accName}
                  onChange={(e) => setAccName(e.target.value)}
                  className="w-full rounded-lg border border-slate-300 px-3 py-1.5 text-sm focus:border-emerald-500 focus:outline-none"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium text-slate-600">
                  Jenis Akun
                </label>
                <select
                  value={accType}
                  onChange={(e) => setAccType(e.target.value as AccountType)}
                  className="w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm focus:border-emerald-500 focus:outline-none"
                >
                  {ACCOUNT_TYPES.map((t) => (
                    <option key={t} value={t}>
                      {ACCOUNT_TYPE_LABELS[t]}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium text-slate-600">
                  Mata Uang
                </label>
                <select
                  value={accCurrency}
                  onChange={(e) => setAccCurrency(e.target.value as Currency)}
                  className="w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm focus:border-emerald-500 focus:outline-none"
                >
                  {CURRENCIES.map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium text-slate-600">
                  Saldo Awal (boleh negatif)
                </label>
                <input
                  type="text"
                  inputMode="decimal"
                  value={accInitialBalance}
                  onChange={(e) => setAccInitialBalance(e.target.value)}
                  placeholder="0.00"
                  className="w-full rounded-lg border border-slate-300 px-3 py-1.5 text-sm tabular-nums focus:border-emerald-500 focus:outline-none"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium text-slate-600">
                  Grup Akun
                </label>
                <select
                  value={accGroupId}
                  onChange={(e) => setAccGroupId(e.target.value)}
                  className="w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm focus:border-emerald-500 focus:outline-none"
                >
                  <option value="">Tanpa Grup</option>
                  {groups.map((g) => (
                    <option key={g.id} value={g.id}>
                      {g.name}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium text-slate-600">
                  Institusi (Opsional)
                </label>
                <input
                  type="text"
                  placeholder="cth. Bank BCA"
                  value={accInstitution}
                  onChange={(e) => setAccInstitution(e.target.value)}
                  className="w-full rounded-lg border border-slate-300 px-3 py-1.5 text-sm focus:border-emerald-500 focus:outline-none"
                />
              </div>
            </div>
            <div className="mt-4">
              <button
                type="submit"
                className="rounded-lg bg-emerald-600 px-4 py-2 text-sm font-medium text-white hover:bg-emerald-700"
              >
                Simpan Akun
              </button>
            </div>
          </form>

          <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
            <h2 className="mb-3 text-base font-semibold text-slate-900">
              Daftar Akun ({accounts.length})
            </h2>
            {loading && accounts.length === 0 ? (
              <p className="text-xs text-slate-500">Memuat...</p>
            ) : accounts.length === 0 ? (
              <p className="rounded-lg border border-dashed border-slate-200 p-6 text-center text-xs text-slate-500">
                Belum ada akun terdaftar.
              </p>
            ) : (
              <div className="overflow-x-auto">
                <table className="min-w-full divide-y divide-slate-200 text-left text-xs">
                  <thead className="bg-slate-50 text-[11px] font-semibold uppercase tracking-wide text-slate-600">
                    <tr>
                      <th className="px-3 py-2">Nama Akun</th>
                      <th className="px-3 py-2">Jenis</th>
                      <th className="px-3 py-2">Grup</th>
                      <th className="px-3 py-2 text-right">Saldo Asli</th>
                      <th className="px-3 py-2 text-right">Ekuivalen IDR</th>
                      <th className="px-3 py-2 text-right">Aksi</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {accounts.map((acc) => (
                      <tr key={acc.id}>
                        <td className="px-3 py-2.5">
                          <p className="font-semibold text-slate-900">{acc.name}</p>
                          {acc.institution && (
                            <p className="text-[11px] text-slate-500">
                              {acc.institution}
                            </p>
                          )}
                        </td>
                        <td className="px-3 py-2.5 text-slate-600">
                          {ACCOUNT_TYPE_LABELS[acc.account_type]}
                        </td>
                        <td className="px-3 py-2.5 text-slate-600">
                          {acc.group_id ? groupMap.get(acc.group_id) ?? "—" : "—"}
                        </td>
                        <td className="px-3 py-2.5 text-right font-semibold">
                          <MoneyDisplay
                            value={acc.balance}
                            currency={acc.currency}
                            colored
                          />
                        </td>
                        <td className="px-3 py-2.5 text-right text-slate-700">
                          <MoneyDisplay value={acc.idr_balance} currency="IDR" />
                        </td>
                        <td className="px-3 py-2.5 text-right">
                          <button
                            type="button"
                            onClick={() => handleDeleteAccount(acc.id)}
                            aria-label={`Hapus akun ${acc.name}`}
                            className="rounded p-1 text-slate-400 hover:bg-rose-50 hover:text-rose-600"
                          >
                            <Trash2 className="h-4 w-4" />
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </section>
      </div>
    </AppShell>
  );
}
