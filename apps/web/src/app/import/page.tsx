"use client";

import React, { useCallback, useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import { AppShell } from "@/components/AppShell";
import { StatementImportClient } from "@/components/StatementImportClient";
import { accountsApi, ApiError, ingestApi } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { formatIsoDateTimeId } from "@/lib/dates";
import type { AccountDto, IngestionEventDto } from "@/lib/types";

export default function ImportPage() {
  const { status } = useAuth();
  const [accounts, setAccounts] = useState<AccountDto[]>([]);
  const [reviewEvents, setReviewEvents] = useState<IngestionEventDto[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [reparsingId, setReparsingId] = useState<string | null>(null);

  const loadData = useCallback(async () => {
    if (status !== "authenticated") return;
    setError(null);
    try {
      const [accRes, eventsRes] = await Promise.all([
        accountsApi.list(),
        ingestApi.listEvents({ status: "needs_review", per_page: 50 }),
      ]);
      setAccounts(accRes.accounts);
      setReviewEvents(eventsRes.events);
    } catch (err) {
      setError(
        err instanceof ApiError
          ? err.message
          : "Gagal memuat akun atau antrean review.",
      );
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

  const handleReparse = async (id: string) => {
    setReparsingId(id);
    setError(null);
    setNotice(null);
    try {
      const res = await ingestApi.reparseEvent(id);
      setNotice(
        res.transaction
          ? "Event berhasil diparse ulang dan transaksi ditambahkan."
          : `Status terbaru: ${res.event.parse_status}`,
      );
      await loadData();
    } catch (err) {
      setError(
        err instanceof ApiError ? err.message : "Gagal melakukan parse ulang.",
      );
    } finally {
      setReparsingId(null);
    }
  };

  return (
    <AppShell
      title="Import e-Statement BCA"
      subtitle="Unggah CSV KlikBCA atau PDF myBCA/KlikBCA, periksa pratinjau rekonsiliasi, lalu simpan secara atomik."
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

      <StatementImportClient
        accounts={accounts}
        onCommitted={() => {
          loadData();
        }}
      />

      {/* Optional Needs Review Queue */}
      <section className="mt-8 rounded-xl border border-slate-200 bg-white p-6 shadow-sm">
        <div className="mb-4 flex items-center justify-between">
          <div>
            <h2 className="text-base font-semibold text-slate-900">
              Antrean Raw Event &ldquo;Perlu Review&rdquo; ({reviewEvents.length})
            </h2>
            <p className="text-xs text-slate-500">
              Baris mentah disimpan utuh di <code>raw_ingestion_events</code> agar
              dapat diparse ulang saat aturan parser diperbarui.
            </p>
          </div>
          <button
            type="button"
            onClick={loadData}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Segarkan
          </button>
        </div>

        {reviewEvents.length === 0 ? (
          <p className="rounded-lg border border-dashed border-slate-200 p-6 text-center text-xs text-slate-500">
            Tidak ada event yang menunggu review.
          </p>
        ) : (
          <div className="space-y-2">
            {reviewEvents.map((ev) => (
              <div
                key={ev.id}
                className="flex flex-col gap-3 rounded-lg border border-amber-200 bg-amber-50/50 p-3 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="min-w-0">
                  <p className="text-xs font-semibold text-slate-900">
                    {ev.provider_key} &middot; {formatIsoDateTimeId(ev.created_at)}
                  </p>
                  <p className="mt-0.5 truncate font-mono text-[11px] text-slate-600">
                    {ev.raw_payload}
                  </p>
                  {ev.parse_error && (
                    <p className="mt-0.5 text-[11px] text-amber-800">
                      Alasan: {ev.parse_error}
                    </p>
                  )}
                </div>
                <button
                  type="button"
                  disabled={reparsingId === ev.id}
                  onClick={() => handleReparse(ev.id)}
                  className="shrink-0 rounded-lg border border-amber-300 bg-white px-3 py-1.5 text-xs font-medium text-amber-900 hover:bg-amber-100 disabled:opacity-50"
                >
                  {reparsingId === ev.id ? "Memproses..." : "Parse Ulang"}
                </button>
              </div>
            ))}
          </div>
        )}
      </section>
    </AppShell>
  );
}
