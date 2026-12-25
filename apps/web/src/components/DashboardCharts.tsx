"use client";

import React, { useSyncExternalStore } from "react";
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { formatIsoDateId } from "@/lib/dates";
import { formatMoney, toChartNumber } from "@/lib/money";
import {
  ACCOUNT_TYPE_LABELS,
  type AssetAllocationItem,
  type CategoryBreakdownItem,
  type SnapshotRange,
  type SnapshotSeriesPoint,
} from "@/lib/types";

const CHART_COLORS = [
  "#059669",
  "#0284c7",
  "#d97706",
  "#7c3aed",
  "#e11d48",
  "#0d9488",
  "#4f46e5",
  "#64748b",
];

const RANGE_OPTIONS: readonly SnapshotRange[] = ["1M", "3M", "6M", "1Y", "ALL"];

const emptySubscribe = () => () => {};

function ChartPlaceholder() {
  return (
    <div className="flex h-[260px] w-full items-center justify-center rounded-lg border border-dashed border-slate-200 bg-slate-50 text-xs text-slate-400">
      Memuat grafik...
    </div>
  );
}

function formatCompactRupiahAxis(val: number): string {
  const abs = Math.abs(val);
  if (abs >= 1_000_000_000) return `${(val / 1_000_000_000).toFixed(1)}M`;
  if (abs >= 1_000_000) return `${(val / 1_000_000).toFixed(1)}jt`;
  if (abs >= 1_000) return `${(val / 1_000).toFixed(0)}rb`;
  return String(val);
}

export interface DashboardChartsProps {
  categoryBreakdown: CategoryBreakdownItem[];
  snapshotSeries: SnapshotSeriesPoint[];
  allocation: AssetAllocationItem[];
  range: SnapshotRange;
  onRangeChange: (nextRange: SnapshotRange) => void;
  onTriggerSnapshot: () => void;
  triggeringSnapshot: boolean;
}

export function DashboardCharts({
  categoryBreakdown,
  snapshotSeries,
  allocation,
  range,
  onRangeChange,
  onTriggerSnapshot,
  triggeringSnapshot,
}: DashboardChartsProps) {
  const mounted = useSyncExternalStore(
    emptySubscribe,
    () => true,
    () => false,
  );

  const expenseCategories = categoryBreakdown
    .filter((c) => c.direction === "expense")
    .map((c) => ({
      name: c.category_name,
      value: toChartNumber(c.total_idr),
      raw: c.total_idr,
      sharePct: c.share_pct,
      count: c.transaction_count,
    }));

  const netWorthData = snapshotSeries.map((pt) => ({
    date: pt.date,
    label: formatIsoDateId(pt.date),
    value: toChartNumber(pt.net_worth_idr),
    raw: pt.net_worth_idr,
  }));

  const allocationData = allocation.map((item) => ({
    name: ACCOUNT_TYPE_LABELS[item.account_type] ?? item.account_type,
    value: Math.abs(toChartNumber(item.idr_balance)),
    raw: item.idr_balance,
    sharePct: item.share_pct,
  }));

  return (
    <div className="grid gap-6 lg:grid-cols-2">
      {/* Net Worth Trend */}
      <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm lg:col-span-2">
        <div className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h2 className="text-base font-semibold text-slate-900">
              Tren Kekayaan Bersih
            </h2>
            <p className="text-xs text-slate-500">
              Berdasarkan snapshot harian saldo aset dikurangi kewajiban (IDR).
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex rounded-lg border border-slate-200 bg-slate-50 p-0.5">
              {RANGE_OPTIONS.map((opt) => (
                <button
                  key={opt}
                  type="button"
                  onClick={() => onRangeChange(opt)}
                  className={`rounded-md px-2.5 py-1 text-xs font-medium transition ${
                    range === opt
                      ? "bg-white text-emerald-700 shadow-sm"
                      : "text-slate-600 hover:text-slate-900"
                  }`}
                >
                  {opt}
                </button>
              ))}
            </div>
            <button
              type="button"
              onClick={onTriggerSnapshot}
              disabled={triggeringSnapshot}
              className="rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-emerald-700 disabled:opacity-50"
            >
              {triggeringSnapshot ? "Menyimpan..." : "Ambil Snapshot"}
            </button>
          </div>
        </div>

        {!mounted ? (
          <ChartPlaceholder />
        ) : netWorthData.length === 0 ? (
          <div className="flex h-[260px] flex-col items-center justify-center rounded-lg border border-dashed border-slate-200 bg-slate-50 text-center">
            <p className="text-sm font-medium text-slate-700">
              Belum ada snapshot kekayaan bersih.
            </p>
            <p className="mt-1 text-xs text-slate-500">
              Klik &ldquo;Ambil Snapshot&rdquo; untuk merekam posisi aset hari ini.
            </p>
          </div>
        ) : (
          <div className="h-[260px] w-full">
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart
                data={netWorthData}
                margin={{ top: 10, right: 16, left: 4, bottom: 0 }}
              >
                <defs>
                  <linearGradient id="mkNetWorthFill" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="#059669" stopOpacity={0.25} />
                    <stop offset="95%" stopColor="#059669" stopOpacity={0} />
                  </linearGradient>
                </defs>
                <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                <XAxis
                  dataKey="label"
                  tick={{ fontSize: 11, fill: "#64748b" }}
                  tickLine={false}
                />
                <YAxis
                  tickFormatter={formatCompactRupiahAxis}
                  tick={{ fontSize: 11, fill: "#64748b" }}
                  tickLine={false}
                  width={56}
                />
                <Tooltip
                  formatter={(_value, _name, item) => {
                    const raw = (item?.payload as { raw?: string } | undefined)?.raw ?? "0.00";
                    return [formatMoney(raw, "IDR"), "Kekayaan Bersih"];
                  }}
                />
                <Area
                  type="monotone"
                  dataKey="value"
                  stroke="#059669"
                  strokeWidth={2}
                  fillOpacity={1}
                  fill="url(#mkNetWorthFill)"
                />
              </AreaChart>
            </ResponsiveContainer>
          </div>
        )}
      </section>

      {/* Expense Breakdown by Category */}
      <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
        <h2 className="text-base font-semibold text-slate-900">
          Pengeluaran per Kategori
        </h2>
        <p className="mb-4 text-xs text-slate-500">
          Transfer internal tidak dihitung sebagai pengeluaran.
        </p>

        {!mounted ? (
          <ChartPlaceholder />
        ) : expenseCategories.length === 0 ? (
          <div className="flex h-[260px] items-center justify-center rounded-lg border border-dashed border-slate-200 bg-slate-50 text-xs text-slate-500">
            Belum ada pengeluaran pada periode ini.
          </div>
        ) : (
          <div className="h-[260px] w-full">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart
                data={expenseCategories}
                layout="vertical"
                margin={{ top: 4, right: 20, left: 10, bottom: 4 }}
              >
                <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" horizontal={false} />
                <XAxis
                  type="number"
                  tickFormatter={formatCompactRupiahAxis}
                  tick={{ fontSize: 11, fill: "#64748b" }}
                />
                <YAxis
                  type="category"
                  dataKey="name"
                  width={120}
                  tick={{ fontSize: 11, fill: "#334155" }}
                />
                <Tooltip
                  formatter={(_value, _name, item) => {
                    const p = item?.payload as { raw?: string; sharePct?: string } | undefined;
                    return [
                      `${formatMoney(p?.raw ?? "0.00", "IDR")} (${p?.sharePct ?? "0.00"}%)`,
                      "Total",
                    ];
                  }}
                />
                <Bar dataKey="value" radius={[0, 4, 4, 0]}>
                  {expenseCategories.map((entry, idx) => (
                    <Cell
                      key={entry.name}
                      fill={CHART_COLORS[idx % CHART_COLORS.length]}
                    />
                  ))}
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          </div>
        )}
      </section>

      {/* Asset Allocation */}
      <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
        <h2 className="text-base font-semibold text-slate-900">
          Alokasi Aset &amp; Kewajiban
        </h2>
        <p className="mb-4 text-xs text-slate-500">
          Proporsi saldo berdasarkan jenis akun (konversi IDR).
        </p>

        {!mounted ? (
          <ChartPlaceholder />
        ) : allocationData.length === 0 ? (
          <div className="flex h-[260px] items-center justify-center rounded-lg border border-dashed border-slate-200 bg-slate-50 text-xs text-slate-500">
            Tambahkan akun untuk melihat alokasi aset.
          </div>
        ) : (
          <div className="grid items-center gap-4 sm:grid-cols-2">
            <div className="h-[240px] w-full">
              <ResponsiveContainer width="100%" height="100%">
                <PieChart>
                  <Pie
                    data={allocationData}
                    dataKey="value"
                    nameKey="name"
                    cx="50%"
                    cy="50%"
                    innerRadius={52}
                    outerRadius={86}
                    paddingAngle={2}
                  >
                    {allocationData.map((entry, idx) => (
                      <Cell
                        key={entry.name}
                        fill={CHART_COLORS[idx % CHART_COLORS.length]}
                      />
                    ))}
                  </Pie>
                  <Tooltip
                    formatter={(_value, _name, item) => {
                      const p = item?.payload as { raw?: string; sharePct?: string } | undefined;
                      return [
                        `${formatMoney(p?.raw ?? "0.00", "IDR")} (${p?.sharePct ?? "0.00"}%)`,
                        "Saldo",
                      ];
                    }}
                  />
                </PieChart>
              </ResponsiveContainer>
            </div>
            <ul className="space-y-2">
              {allocationData.map((item, idx) => (
                <li
                  key={item.name}
                  className="flex items-center justify-between gap-2 text-xs"
                >
                  <span className="flex items-center gap-2 text-slate-700">
                    <span
                      className="h-2.5 w-2.5 shrink-0 rounded-full"
                      style={{
                        backgroundColor: CHART_COLORS[idx % CHART_COLORS.length],
                      }}
                    />
                    <span className="truncate">{item.name}</span>
                  </span>
                  <span className="tabular-nums font-medium text-slate-900">
                    {item.sharePct}%
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </section>
    </div>
  );
}
