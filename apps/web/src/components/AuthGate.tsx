"use client";

import Link from "next/link";
import { ShieldCheck } from "lucide-react";

export function AuthGate({ pageTitle }: { pageTitle: string }) {
  return (
    <div className="mx-auto max-w-lg rounded-2xl border border-slate-200 bg-white p-8 text-center shadow-sm">
      <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-xl bg-emerald-50 text-emerald-700">
        <ShieldCheck className="h-6 w-6" />
      </div>
      <h2 className="mt-4 text-xl font-semibold text-slate-900">
        Masuk untuk Mengakses {pageTitle}
      </h2>
      <p className="mt-2 text-sm text-slate-600">
        Kelola buku besar pribadi Anda, pantau arus kas Kakeibo, dan rekonsiliasi
        e-Statement BCA &amp; ShopeePay dengan presisi desimal penuh.
      </p>
      <div className="mt-6 flex flex-col justify-center gap-3 sm:flex-row">
        <Link
          href="/login"
          className="inline-flex items-center justify-center rounded-lg bg-emerald-600 px-5 py-2.5 text-sm font-medium text-white transition hover:bg-emerald-700"
        >
          Masuk
        </Link>
        <Link
          href="/register"
          className="inline-flex items-center justify-center rounded-lg border border-slate-300 bg-white px-5 py-2.5 text-sm font-medium text-slate-700 transition hover:bg-slate-50"
        >
          Daftar Akun
        </Link>
      </div>
    </div>
  );
}
