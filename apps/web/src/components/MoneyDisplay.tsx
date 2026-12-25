"use client";

import { formatMoney, isNegativeMoney, isPositiveMoney } from "@/lib/money";
import type { Currency } from "@/lib/types";

export interface MoneyDisplayProps {
  value: string;
  currency?: Currency;
  colored?: boolean;
  showPlus?: boolean;
  className?: string;
}

export function MoneyDisplay({
  value,
  currency = "IDR",
  colored = false,
  showPlus = false,
  className = "",
}: MoneyDisplayProps) {
  let colorClass = "";
  if (colored) {
    if (isNegativeMoney(value)) {
      colorClass = "text-rose-600";
    } else if (isPositiveMoney(value)) {
      colorClass = "text-emerald-700";
    }
  }

  return (
    <span className={`tabular-nums whitespace-nowrap ${colorClass} ${className}`}>
      {formatMoney(value, currency, { showPlus })}
    </span>
  );
}
