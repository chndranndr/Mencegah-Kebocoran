"use client";

import React, { useCallback, useEffect, useState } from "react";
import { Lock } from "lucide-react";
import { AppShell } from "@/components/AppShell";
import {
  ApiError,
  authApi,
  exchangeRatesApi,
  ingestApi,
} from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { formatIsoDateTimeId } from "@/lib/dates";
import { parseUserFxRateInput } from "@/lib/money";
import {
  CURRENCIES,
  type Currency,
  type ExchangeRateDto,
  type IngestionEventDto,
} from "@/lib/types";

export default function SettingsPage() {
  const { user, status, setUser } = useAuth();
  const [defaultCurrencyDraft, setDefaultCurrencyDraft] =
    useState<Currency | null>(null);
  const [closingDayDraft, setClosingDayDraft] = useState<string | null>(null);
  const [rates, setRates] = useState<ExchangeRateDto[]>([]);
  const [rateDrafts, setRateDrafts] = useState<Record<string, string>>({});
  const [reviewEvents, setReviewEvents] = useState<IngestionEventDto[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const defaultCurrency: Currency =
    defaultCurrencyDraft ?? user?.default_currency ?? "IDR";
  const closingDay: string =
    closingDayDraft ?? (user ? String(user.closing_day) : "1");

  const loadData = useCallback(async () => {
    if (status !== "authenticated") return;
    setError(null);
    try {
      const [fxRes, evRes] = await Promise.all([
        exchangeRatesApi.list(),
        ingestApi.listEvents({ status: "needs_review", per_page: 25 }),
      ]);
      setRates(fxRes.rates);
      const drafts: Record<string, string> = {};
      for (const r of fxRes.rates) {
        drafts[r.currency] = r.rate_to_idr;
      }
      setRateDrafts(drafts);
      setReviewEvents(evRes.events);
    } catch (err) {
      setError(
        err instanceof ApiError ? err.message : "Gagal memuat pengaturan.",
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

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    const parsed = parseInt(closingDay, 10);
    if (Number.isNaN(parsed) || parsed < 1 || parsed > 31) {
      setError("Tanggal tutup buku harus antara 1 sampai 31.");
      return;
    }

    setError(null);
    setNotice(null);
    try {
      const res = await authApi.updateMe({
        default_currency: defaultCurrency,
        closing_day: parsed,
      });
      setUser(res.user);
      setNotice("Profil berhasil diperbarui.");
    } catch (err) {
      setError(
        err instanceof ApiError ? err.message : "Gagal menyimpan profil.",
      );
    }
  };

  const handleSaveRate = async (currency: Currency) => {
    if (currency === "IDR") return;
    const raw = rateDrafts[currency] ?? "";
    const parsed = parseUserFxRateInput(raw);
    if (!parsed.ok) {
      setError(parsed.error);
      return;
    }

    setError(null);
    setNotice(null);
    try {
      await exchangeRatesApi.upsert({
        currency,
        rate_to_idr: parsed.canonical,
      });
      setNotice(`Kurs ${currency} berhasil diperbarui ke ${parsed.canonical}.`);
      await loadData();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Gagal memperbarui kurs.");
    }
  };

  const handleReparse = async (id: string) => {
    setError(null);
    setNotice(null);
    try {
      await ingestApi.reparseEvent(id);
      setNotice("Event berhasil diparse ulang.");
      await loadData();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Gagal parse ulang.");
    }
  };

  return (
    <AppShell
      title="Pengaturan"
      subtitle="Atur tanggal tutup buku (siklus gajian), mata uang utama, dan kurs valuta asing."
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

      <div className="grid gap-6 lg:grid-cols-2">
        {/* User Profile */}
        <section className="rounded-xl border border-slate-200 bg-white p-6 shadow-sm">
          <h2 className="text-base font-semibold text-slate-900">
            Profil &amp; Siklus Anggaran
          </h2>
          <p className="mt-1 text-xs text-slate-500">
            Gunakan tanggal tutup buku sesuai tanggal gajian (misal 25 untuk
            periode 25 bulan lalu &ndash; 24 bulan ini).
          </p>

          <form onSubmit={handleSaveProfile} className="mt-4 space-y-4">
            <div>
              <label className="mb-1 block text-xs font-medium text-slate-700">
                Email
              </label>
              <input
                type="email"
                disabled
                value={user?.email ?? ""}
                className="w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-sm text-slate-500"
              />
            </div>

            <div>
              <label
                htmlFor="settings-currency"
                className="mb-1 block text-xs font-medium text-slate-700"
              >
                Mata Uang Utama
              </label>
              <select
                id="settings-currency"
                value={defaultCurrency}
                onChange={(e) =>
                  setDefaultCurrencyDraft(e.target.value as Currency)
                }
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
              >
                {CURRENCIES.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label
                htmlFor="settings-closing-day"
                className="mb-1 block text-xs font-medium text-slate-700"
              >
                Tanggal Tutup Buku (1–31)
              </label>
              <input
                id="settings-closing-day"
                type="number"
                min={1}
                max={31}
                required
                value={closingDay}
                onChange={(e) => setClosingDayDraft(e.target.value)}
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm tabular-nums"
              />
            </div>

            <button
              type="submit"
              className="rounded-lg bg-emerald-600 px-4 py-2 text-sm font-semibold text-white hover:bg-emerald-700"
            >
              Simpan Profil
            </button>
          </form>
        </section>

        {/* FX Rates */}
        <section className="rounded-xl border border-slate-200 bg-white p-6 shadow-sm">
          <h2 className="text-base font-semibold text-slate-900">
            Kurs Mata Uang ke IDR
          </h2>
          <p className="mt-1 text-xs text-slate-500">
            Presisi 6 angka di belakang koma. Kurs <code>IDR</code> terkunci pada{" "}
            <code>1.000000</code>.
          </p>

          <div className="mt-4 divide-y divide-slate-100">
            {rates.map((rate) => {
              const isIdr = rate.currency === "IDR";
              return (
                <div
                  key={rate.currency}
                  className="flex items-center justify-between gap-3 py-3"
                >
                  <div className="flex items-center gap-2">
                    <span className="w-10 text-sm font-bold text-slate-900">
                      {rate.currency}
                    </span>
                    {isIdr && (
                      <Lock
                        className="h-3.5 w-3.5 text-slate-400"
                        aria-label="Terkunci"
                      />
                    )}
                  </div>
                  <input
                    type="text"
                    inputMode="decimal"
                    disabled={isIdr}
                    aria-label={`Kurs ${rate.currency}`}
                    value={rateDrafts[rate.currency] ?? rate.rate_to_idr}
                    onChange={(e) =>
                      setRateDrafts((prev) => ({
                        ...prev,
                        [rate.currency]: e.target.value,
                      }))
                    }
                    className="w-40 rounded-lg border border-slate-300 px-3 py-1.5 text-right text-sm tabular-nums disabled:bg-slate-100 disabled:text-slate-500"
                  />
                  {isIdr ? (
                    <span className="w-16 text-right text-xs text-slate-400">
                      Terkunci
                    </span>
                  ) : (
                    <button
                      type="button"
                      onClick={() => handleSaveRate(rate.currency)}
                      className="w-16 rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-slate-800"
                    >
                      Simpan
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        </section>

        {/* Review Queue */}
        <section className="rounded-xl border border-slate-200 bg-white p-6 shadow-sm lg:col-span-2">
          <h2 className="text-base font-semibold text-slate-900">
            Antrean Ingestion Events ({reviewEvents.length})
          </h2>
          {reviewEvents.length === 0 ? (
            <p className="mt-3 text-xs text-slate-500">
              Tidak ada event mentah yang memerlukan review saat ini.
            </p>
          ) : (
            <div className="mt-3 space-y-2">
              {reviewEvents.map((ev) => (
                <div
                  key={ev.id}
                  className="flex flex-col gap-2 rounded-lg border border-amber-200 bg-amber-50/50 p-3 text-xs sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="min-w-0">
                    <p className="font-semibold text-slate-900">
                      {ev.provider_key} &middot; {formatIsoDateTimeId(ev.created_at)}
                    </p>
                    <p className="truncate font-mono text-[11px] text-slate-600">
                      {ev.raw_payload}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => handleReparse(ev.id)}
                    className="shrink-0 rounded-lg border border-amber-300 bg-white px-3 py-1 font-medium text-amber-900 hover:bg-amber-100"
                  >
                    Parse Ulang
                  </button>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </AppShell>
  );
}
