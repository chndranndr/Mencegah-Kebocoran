"use client";

import React, { useCallback, useEffect, useState } from "react";
import { ChevronLeft, ChevronRight, RefreshCw } from "lucide-react";
import { AppShell } from "@/components/AppShell";
import { DailyCalendar } from "@/components/DailyCalendar";
import { DashboardCharts } from "@/components/DashboardCharts";
import { MoneyDisplay } from "@/components/MoneyDisplay";
import {
  accountGroupsApi,
  ApiError,
  dashboardApi,
  snapshotsApi,
} from "@/lib/api";
import { useAuth } from "@/lib/auth";
import {
  formatIsoDateId,
  formatYearMonthId,
  getCurrentYearMonth,
  shiftYearMonth,
} from "@/lib/dates";
import {
  ACCOUNT_TYPE_LABELS,
  type AccountGroupDto,
  type DashboardCalendarResponse,
  type DashboardSummaryResponse,
  type SnapshotRange,
  type SnapshotsResponse,
} from "@/lib/types";

export default function DashboardPage() {
  const { status } = useAuth();
  const [month, setMonth] = useState<string>(() => getCurrentYearMonth());
  const [groupId, setGroupId] = useState<string>("");
  const [range, setRange] = useState<SnapshotRange>("1M");
  const [groups, setGroups] = useState<AccountGroupDto[]>([]);
  const [summary, setSummary] = useState<DashboardSummaryResponse | null>(null);
  const [calendar, setCalendar] = useState<DashboardCalendarResponse | null>(null);
  const [snapshots, setSnapshots] = useState<SnapshotsResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [triggeringSnapshot, setTriggeringSnapshot] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadData = useCallback(async () => {
    if (status !== "authenticated") return;
    setLoading(true);
    setError(null);
    try {
      const [groupsRes, summaryRes, calendarRes, snapRes] = await Promise.all([
        accountGroupsApi.list(),
        dashboardApi.summary({ month, group_id: groupId || undefined }),
        dashboardApi.calendar({ month, group_id: groupId || undefined }),
        snapshotsApi.list({ range, group_id: groupId || undefined }),
      ]);
      setGroups(groupsRes.groups);
      setSummary(summaryRes);
      setCalendar(calendarRes);
      setSnapshots(snapRes);
    } catch (err) {
      setError(
        err instanceof ApiError
          ? err.message
          : "Gagal memuat data dashboard. Silakan coba kembali.",
      );
    } finally {
      setLoading(false);
    }
  }, [status, month, groupId, range]);

  useEffect(() => {
    let active = true;
    queueMicrotask(() => {
      if (active) void loadData();
    });
    return () => {
      active = false;
    };
  }, [loadData]);

  const handleTriggerSnapshot = async () => {
    setTriggeringSnapshot(true);
    setError(null);
    try {
      await snapshotsApi.trigger({});
      const snapRes = await snapshotsApi.list({
        range,
        group_id: groupId || undefined,
      });
      setSnapshots(snapRes);
    } catch (err) {
      setError(
        err instanceof ApiError
          ? err.message
          : "Gagal mengambil snapshot aset.",
      );
    } finally {
      setTriggeringSnapshot(false);
    }
  };

  return (
    <AppShell
      title="Dashboard Kakeibo"
      subtitle={
        summary
          ? `Periode ${formatIsoDateId(summary.period.start)} – ${formatIsoDateId(summary.period.end)} (Tutup buku tgl ${summary.period.closing_day})`
          : "Ringkasan kekayaan bersih, arus kas bulanan, dan pengeluaran harian."
      }
      headerActions={
        <>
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

          <select
            aria-label="Filter grup akun"
            value={groupId}
            onChange={(e) => setGroupId(e.target.value)}
            className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 focus:border-emerald-500 focus:outline-none"
          >
            <option value="">Semua Grup Akun</option>
            {groups.map((g) => (
              <option key={g.id} value={g.id}>
                {g.name}
              </option>
            ))}
          </select>

          <button
            type="button"
            onClick={loadData}
            disabled={loading}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            Muat Ulang
          </button>
        </>
      }
    >
      {error && (
        <div
          role="alert"
          className="mb-5 rounded-lg border border-rose-200 bg-rose-50 p-3 text-sm text-rose-800"
        >
          {error}
        </div>
      )}

      {summary && (
        <div className="space-y-6">
          {/* KPI Cards */}
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
            <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
              <p className="text-xs font-medium text-slate-500">Kekayaan Bersih</p>
              <p className="mt-1.5 text-lg font-bold text-slate-900">
                <MoneyDisplay value={summary.net_worth_idr} currency="IDR" />
              </p>
            </div>
            <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
              <p className="text-xs font-medium text-slate-500">Pemasukan</p>
              <p className="mt-1.5 text-lg font-bold text-emerald-700">
                <MoneyDisplay value={summary.total_income} currency="IDR" />
              </p>
            </div>
            <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
              <p className="text-xs font-medium text-slate-500">Pengeluaran</p>
              <p className="mt-1.5 text-lg font-bold text-rose-600">
                <MoneyDisplay value={summary.total_expense} currency="IDR" />
              </p>
            </div>
            <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
              <p className="text-xs font-medium text-slate-500">Arus Kas Bersih</p>
              <p className="mt-1.5 text-lg font-bold">
                <MoneyDisplay
                  value={summary.net_cashflow}
                  currency="IDR"
                  colored
                  showPlus
                />
              </p>
            </div>
            <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-4 shadow-sm">
              <p className="text-xs font-medium text-emerald-800">
                Safe-to-Spend Harian
              </p>
              <p className="mt-1.5 text-lg font-bold text-emerald-900">
                <MoneyDisplay
                  value={summary.safe_to_spend_daily}
                  currency="IDR"
                />
              </p>
            </div>
          </div>

          {/* Charts */}
          <DashboardCharts
            categoryBreakdown={summary.category_breakdown}
            snapshotSeries={snapshots?.series ?? []}
            allocation={snapshots?.allocation ?? []}
            range={range}
            onRangeChange={setRange}
            onTriggerSnapshot={handleTriggerSnapshot}
            triggeringSnapshot={triggeringSnapshot}
          />

          {/* Daily Calendar */}
          {calendar && (
            <DailyCalendar
              periodStart={calendar.period.start}
              periodEnd={calendar.period.end}
              days={calendar.days}
            />
          )}

          {/* Account Balances Summary */}
          <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
            <h2 className="mb-3 text-base font-semibold text-slate-900">
              Ringkasan Saldo Akun
            </h2>
            {summary.account_balances.length === 0 ? (
              <p className="text-xs text-slate-500">
                Belum ada akun. Tambahkan akun BCA atau ShopeePay melalui menu{" "}
                <strong>Akun &amp; Grup</strong>.
              </p>
            ) : (
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {summary.account_balances.map((acc) => (
                  <div
                    key={acc.account_id}
                    className="flex items-center justify-between rounded-lg border border-slate-200 bg-slate-50/70 p-3"
                  >
                    <div className="min-w-0">
                      <p className="truncate text-sm font-semibold text-slate-900">
                        {acc.name}
                      </p>
                      <p className="text-[11px] text-slate-500">
                        {ACCOUNT_TYPE_LABELS[acc.account_type]} &middot; {acc.currency}
                      </p>
                    </div>
                    <div className="text-right">
                      <p className="text-sm font-bold">
                        <MoneyDisplay
                          value={acc.balance}
                          currency={acc.currency}
                          colored
                        />
                      </p>
                      {acc.currency !== "IDR" && (
                        <p className="text-[11px] text-slate-500">
                          ≈ <MoneyDisplay value={acc.idr_balance} currency="IDR" />
                        </p>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      )}
    </AppShell>
  );
}
