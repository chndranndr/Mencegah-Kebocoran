"use client";

import React, { useState } from "react";
import { formatIsoDateId } from "@/lib/dates";
import { formatMoney, isNegativeMoney, isPositiveMoney } from "@/lib/money";
import type { CalendarDayItem } from "@/lib/types";

export interface DailyCalendarProps {
  periodStart: string;
  periodEnd: string;
  days: CalendarDayItem[];
}

export function DailyCalendar({
  periodStart,
  periodEnd,
  days,
}: DailyCalendarProps) {
  const [selectedDay, setSelectedDay] = useState<CalendarDayItem | null>(null);

  return (
    <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
      <div className="mb-4 flex flex-col gap-1 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="text-base font-semibold text-slate-900">
            Kalender Arus Kas Harian
          </h2>
          <p className="text-xs text-slate-500">
            Periode {formatIsoDateId(periodStart)} &ndash; {formatIsoDateId(periodEnd)}
          </p>
        </div>
        <div className="flex items-center gap-3 text-[11px] text-slate-500">
          <span className="flex items-center gap-1">
            <span className="h-2.5 w-2.5 rounded-sm bg-emerald-100 border border-emerald-300" />
            Surplus
          </span>
          <span className="flex items-center gap-1">
            <span className="h-2.5 w-2.5 rounded-sm bg-rose-100 border border-rose-300" />
            Defisit
          </span>
          <span className="flex items-center gap-1">
            <span className="h-2.5 w-2.5 rounded-sm bg-slate-50 border border-slate-200" />
            Tidak ada aktivitas
          </span>
        </div>
      </div>

      {days.length === 0 ? (
        <p className="rounded-lg border border-dashed border-slate-200 bg-slate-50 p-6 text-center text-xs text-slate-500">
          Tidak ada data kalender untuk periode ini.
        </p>
      ) : (
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 md:grid-cols-7">
          {days.map((day) => {
            const hasTx = day.transaction_count > 0;
            const neg = isNegativeMoney(day.net);
            const pos = isPositiveMoney(day.net);
            const isSelected = selectedDay?.date === day.date;

            let tone = "border-slate-200 bg-slate-50/70 hover:bg-slate-100";
            if (hasTx && neg) {
              tone = "border-rose-200 bg-rose-50 hover:bg-rose-100/80";
            } else if (hasTx && pos) {
              tone = "border-emerald-200 bg-emerald-50 hover:bg-emerald-100/80";
            }

            const dayNumber = day.date.slice(8, 10);
            const monthShort = day.date.slice(5, 7);

            return (
              <button
                key={day.date}
                type="button"
                onClick={() => setSelectedDay(day)}
                className={`flex flex-col rounded-lg border p-2 text-left transition ${tone} ${
                  isSelected ? "ring-2 ring-emerald-500 ring-offset-1" : ""
                }`}
              >
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-slate-800">
                    {dayNumber}/{monthShort}
                  </span>
                  {hasTx && (
                    <span className="rounded bg-white/80 px-1 text-[10px] font-medium text-slate-600">
                      {day.transaction_count}x
                    </span>
                  )}
                </div>
                <p
                  className={`mt-1 truncate text-[11px] font-medium tabular-nums ${
                    neg
                      ? "text-rose-700"
                      : pos
                        ? "text-emerald-700"
                        : "text-slate-400"
                  }`}
                >
                  {hasTx ? formatMoney(day.net, "IDR", { showPlus: true }) : "—"}
                </p>
              </button>
            );
          })}
        </div>
      )}

      {selectedDay && (
        <div className="mt-4 flex flex-col gap-2 rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs sm:flex-row sm:items-center sm:justify-between">
          <div>
            <p className="font-semibold text-slate-900">
              Detail {formatIsoDateId(selectedDay.date)} ({selectedDay.transaction_count}{" "}
              transaksi)
            </p>
          </div>
          <div className="flex flex-wrap gap-4 tabular-nums">
            <span className="text-emerald-700">
              Masuk: <strong>{formatMoney(selectedDay.income, "IDR")}</strong>
            </span>
            <span className="text-rose-700">
              Keluar: <strong>{formatMoney(selectedDay.expense, "IDR")}</strong>
            </span>
            <span className="text-slate-800">
              Bersih:{" "}
              <strong>
                {formatMoney(selectedDay.net, "IDR", { showPlus: true })}
              </strong>
            </span>
          </div>
        </div>
      )}
    </section>
  );
}
