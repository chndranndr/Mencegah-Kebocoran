"use client";

import React, { useRef, useState } from "react";
import { AlertCircle, CheckCircle2, FileText, Lock, Upload } from "lucide-react";
import { ApiError, ingestStatement } from "@/lib/api";
import { formatIsoDateId } from "@/lib/dates";
import { formatMoney, isPositiveMoney } from "@/lib/money";
import type { AccountDto, StatementImportResponse } from "@/lib/types";
import { PreviewStatusBadge } from "./StatusBadge";

export interface StatementImportClientProps {
  accounts: AccountDto[];
  onCommitted?: (result: StatementImportResponse) => void;
}

export function StatementImportClient({
  accounts,
  onCommitted,
}: StatementImportClientProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [selectedAccountId, setSelectedAccountId] = useState<string>(
    accounts[0]?.id ?? "",
  );
  const [file, setFile] = useState<File | null>(null);
  const [pdfPassword, setPdfPassword] = useState<string>("");
  const [dragActive, setDragActive] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [needsPasswordForCommit, setNeedsPasswordForCommit] = useState(false);
  const [preview, setPreview] = useState<StatementImportResponse | null>(null);

  const effectiveAccountId =
    selectedAccountId && accounts.some((a) => a.id === selectedAccountId)
      ? selectedAccountId
      : accounts[0]?.id ?? "";

  const isPdf = file ? file.name.toLowerCase().endsWith(".pdf") : false;

  const handleFileSelected = (nextFile: File | null) => {
    setFile(nextFile);
    setPreview(null);
    setError(null);
    setNeedsPasswordForCommit(false);
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragActive(false);
    const dropped = e.dataTransfer.files?.[0] ?? null;
    if (dropped) {
      handleFileSelected(dropped);
    }
  };

  const runIngest = async (commit: boolean) => {
    if (!file) {
      setError("Pilih file e-Statement CSV atau PDF terlebih dahulu.");
      return;
    }
    if (!effectiveAccountId) {
      setError("Pilih akun tujuan terlebih dahulu.");
      return;
    }

    const transientPassword = pdfPassword;
    setPdfPassword("");
    setLoading(true);
    setError(null);

    try {
      const response = await ingestStatement({
        file,
        accountId: effectiveAccountId,
        password: transientPassword.length > 0 ? transientPassword : undefined,
        commit,
      });
      setPreview(response);
      setNeedsPasswordForCommit(false);
      if (commit && onCommitted) {
        onCommitted(response);
      }
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.status === 422 || err.code === "INVALID_PASSWORD") {
          setNeedsPasswordForCommit(true);
          setError(
            "PDF terenkripsi membutuhkan password yang benar. Password hanya diproses di RAM dan tidak pernah disimpan.",
          );
        } else {
          setError(err.message);
        }
      } else {
        setError("Gagal memproses file e-Statement. Silakan coba kembali.");
      }
    } finally {
      // Strictly clear transient PDF password in memory immediately on both success and error.
      setPdfPassword("");
      setLoading(false);
    }
  };

  const selectedAccount = accounts.find((a) => a.id === effectiveAccountId);

  return (
    <div className="space-y-6">
      <section className="rounded-xl border border-slate-200 bg-white p-6 shadow-sm">
        <div className="grid gap-5 md:grid-cols-2">
          <div>
            <label
              htmlFor="import-account"
              className="mb-1.5 block text-sm font-medium text-slate-800"
            >
              Akun Tujuan
            </label>
            <select
              id="import-account"
              value={effectiveAccountId}
              onChange={(e) => {
                setSelectedAccountId(e.target.value);
                setPreview(null);
              }}
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-emerald-500 focus:outline-none"
            >
              {accounts.length === 0 ? (
                <option value="">Belum ada akun — buat di menu Akun</option>
              ) : (
                accounts.map((acc) => (
                  <option key={acc.id} value={acc.id}>
                    {acc.name} ({acc.currency})
                  </option>
                ))
              )}
            </select>
            {selectedAccount && (
              <p className="mt-1.5 text-xs text-slate-500">
                Saldo saat ini:{" "}
                <strong className="tabular-nums text-slate-700">
                  {formatMoney(selectedAccount.balance, selectedAccount.currency)}
                </strong>
              </p>
            )}
          </div>

          <div>
            <label
              htmlFor="import-pdf-password"
              className="mb-1.5 flex items-center gap-1.5 text-sm font-medium text-slate-800"
            >
              <Lock className="h-3.5 w-3.5 text-slate-500" />
              Password PDF (Opsional)
            </label>
            <input
              id="import-pdf-password"
              type="password"
              autoComplete="off"
              value={pdfPassword}
              onChange={(e) => setPdfPassword(e.target.value)}
              placeholder="Hanya jika e-Statement PDF terenkripsi"
              className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-emerald-500 focus:outline-none"
            />
            <p className="mt-1.5 text-xs text-slate-500">
              Password hanya diproses di RAM saat dekripsi dan tidak pernah disimpan
              di database, log, maupun penyimpanan browser.
            </p>
          </div>
        </div>

        {/* Drag-and-drop Zone */}
        <div
          onDragOver={(e) => {
            e.preventDefault();
            setDragActive(true);
          }}
          onDragLeave={() => setDragActive(false)}
          onDrop={handleDrop}
          onClick={() => fileInputRef.current?.click()}
          className={`mt-5 flex cursor-pointer flex-col items-center justify-center rounded-xl border-2 border-dashed px-6 py-8 text-center transition ${
            dragActive
              ? "border-emerald-500 bg-emerald-50"
              : "border-slate-300 bg-slate-50 hover:border-emerald-400 hover:bg-emerald-50/40"
          }`}
        >
          <input
            ref={fileInputRef}
            id="import-file-input"
            type="file"
            accept=".csv,.pdf,text/csv,application/pdf"
            className="hidden"
            onChange={(e) => handleFileSelected(e.target.files?.[0] ?? null)}
          />
          {file ? (
            <div className="flex flex-col items-center gap-2">
              <FileText className="h-8 w-8 text-emerald-600" />
              <p className="text-sm font-semibold text-slate-900">{file.name}</p>
              <p className="text-xs text-slate-500">
                {(file.size / 1024).toFixed(1)} KB &middot; Klik atau tarik file lain
                untuk mengganti
              </p>
            </div>
          ) : (
            <div className="flex flex-col items-center gap-2">
              <Upload className="h-8 w-8 text-slate-400" />
              <p className="text-sm font-medium text-slate-800">
                Tarik &amp; lepas e-Statement BCA (CSV atau PDF) di sini
              </p>
              <p className="text-xs text-slate-500">
                atau klik untuk memilih file dari perangkat Anda (maks. 20 MB)
              </p>
            </div>
          )}
        </div>

        {error && (
          <div
            role="alert"
            className="mt-4 flex items-start gap-2 rounded-lg border border-rose-200 bg-rose-50 p-3 text-sm text-rose-800"
          >
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{error}</span>
          </div>
        )}

        <div className="mt-5 flex flex-wrap items-center gap-3">
          <button
            type="button"
            disabled={loading || !file || !effectiveAccountId}
            onClick={() => runIngest(false)}
            className="rounded-lg bg-emerald-600 px-4 py-2 text-sm font-medium text-white transition hover:bg-emerald-700 disabled:opacity-50"
          >
            {loading ? "Memproses..." : "Pratinjau Import"}
          </button>

          {preview && !preview.committed && (
            <button
              type="button"
              disabled={loading}
              onClick={() => runIngest(true)}
              className="rounded-lg bg-slate-900 px-4 py-2 text-sm font-medium text-white transition hover:bg-slate-800 disabled:opacity-50"
            >
              {loading ? "Menyimpan..." : "Konfirmasi & Simpan"}
            </button>
          )}
        </div>

        {preview && !preview.committed && isPdf && needsPasswordForCommit && (
          <p className="mt-3 text-xs text-amber-700">
            Masukkan kembali password PDF sebelum menekan Konfirmasi &amp; Simpan.
          </p>
        )}
      </section>

      {/* Preview / Commit Results */}
      {preview && (
        <section className="space-y-4 rounded-xl border border-slate-200 bg-white p-6 shadow-sm">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-center gap-2">
              {preview.committed ? (
                <CheckCircle2 className="h-5 w-5 text-emerald-600" />
              ) : (
                <FileText className="h-5 w-5 text-sky-600" />
              )}
              <div>
                <h2 className="text-base font-semibold text-slate-900">
                  {preview.committed
                    ? "Import Berhasil Disimpan"
                    : "Pratinjau Import (Dry-Run)"}
                </h2>
                <p className="text-xs text-slate-500">
                  Format terdeteksi: <strong className="uppercase">{preview.format}</strong>
                  {" · "}Saldo {preview.committed ? "terbaru" : "proyeksi"}:{" "}
                  <strong className="tabular-nums text-slate-800">
                    {formatMoney(preview.account_balance, selectedAccount?.currency ?? "IDR")}
                  </strong>
                </p>
              </div>
            </div>
          </div>

          {/* Summary Counters */}
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
            <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
              <p className="text-[11px] font-medium text-slate-500">Total Baris</p>
              <p className="mt-1 text-lg font-bold tabular-nums text-slate-900">
                {preview.summary.total}
              </p>
            </div>
            <div className="rounded-lg border border-emerald-200 bg-emerald-50 p-3">
              <p className="text-[11px] font-medium text-emerald-800">Baru</p>
              <p className="mt-1 text-lg font-bold tabular-nums text-emerald-900">
                {preview.summary.baru}
              </p>
            </div>
            <div className="rounded-lg border border-slate-200 bg-slate-100 p-3">
              <p className="text-[11px] font-medium text-slate-700">Duplikat</p>
              <p className="mt-1 text-lg font-bold tabular-nums text-slate-900">
                {preview.summary.duplikat}
              </p>
            </div>
            <div className="rounded-lg border border-sky-200 bg-sky-50 p-3">
              <p className="text-[11px] font-medium text-sky-800">
                Transfer Terdeteksi
              </p>
              <p className="mt-1 text-lg font-bold tabular-nums text-sky-900">
                {preview.summary.transfer_terdeteksi}
              </p>
            </div>
            <div className="rounded-lg border border-amber-200 bg-amber-50 p-3">
              <p className="text-[11px] font-medium text-amber-800">Perlu Review</p>
              <p className="mt-1 text-lg font-bold tabular-nums text-amber-900">
                {preview.summary.perlu_review}
              </p>
            </div>
          </div>

          {/* Preview Table */}
          <div className="overflow-x-auto rounded-lg border border-slate-200">
            <table className="min-w-full divide-y divide-slate-200 text-left text-xs">
              <thead className="bg-slate-50 text-[11px] font-semibold uppercase tracking-wide text-slate-600">
                <tr>
                  <th className="px-3 py-2.5">#</th>
                  <th className="px-3 py-2.5">Status</th>
                  <th className="px-3 py-2.5">Tanggal</th>
                  <th className="px-3 py-2.5">Keterangan</th>
                  <th className="px-3 py-2.5 text-right">Nominal</th>
                  <th className="px-3 py-2.5">Detail Rekonsiliasi</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 bg-white">
                {preview.rows.map((row) => (
                  <tr key={row.row_index} className="hover:bg-slate-50/70">
                    <td className="px-3 py-2.5 tabular-nums text-slate-500">
                      {row.row_index + 1}
                    </td>
                    <td className="px-3 py-2.5">
                      <PreviewStatusBadge status={row.status} />
                    </td>
                    <td className="px-3 py-2.5 whitespace-nowrap text-slate-700">
                      {row.transaction
                        ? formatIsoDateId(row.transaction.occurred_at)
                        : "—"}
                    </td>
                    <td className="px-3 py-2.5 text-slate-800">
                      <p className="font-medium">
                        {row.transaction?.merchant ||
                          row.transaction?.memo ||
                          row.error_reason ||
                          "—"}
                      </p>
                      {row.transaction?.merchant && row.transaction?.memo && (
                        <p className="text-[11px] text-slate-500">
                          {row.transaction.memo}
                        </p>
                      )}
                    </td>
                    <td className="px-3 py-2.5 text-right tabular-nums font-medium whitespace-nowrap">
                      {row.transaction ? (
                        <span
                          className={
                            row.transaction.kind === "income"
                              ? "text-emerald-700"
                              : "text-rose-700"
                          }
                        >
                          {row.transaction.kind === "income" ? "+" : "-"}
                          {formatMoney(
                            row.transaction.amount,
                            row.transaction.currency,
                          )}
                        </span>
                      ) : (
                        "—"
                      )}
                    </td>
                    <td className="px-3 py-2.5 text-[11px] text-slate-600">
                      {row.admin_fee && isPositiveMoney(row.admin_fee) && (
                        <span className="inline-block rounded bg-amber-50 px-1.5 py-0.5 font-medium text-amber-800 border border-amber-200">
                          Biaya Admin Bank: {formatMoney(row.admin_fee, "IDR")}
                        </span>
                      )}
                      {row.error_reason && !row.admin_fee && (
                        <span className="text-amber-700">{row.error_reason}</span>
                      )}
                      {row.transfer_candidate && !row.admin_fee && (
                        <span className="text-sky-700">
                          Kandidat transfer:{" "}
                          {formatMoney(row.transfer_candidate.transfer_amount, "IDR")}
                        </span>
                      )}
                      {!row.admin_fee &&
                        !row.error_reason &&
                        !row.transfer_candidate &&
                        "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
}
