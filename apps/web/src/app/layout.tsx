import type { Metadata } from "next";
import { AuthProvider } from "@/lib/auth";
import "./globals.css";

export const metadata: Metadata = {
  icons: { icon: "/wallet.svg" },
  title: "Mencegah Kebocoran — Keuangan Pribadi & Kakeibo",
  description:
    "Platform pengelolaan keuangan pribadi, buku besar presisi tinggi, dan rekonsiliasi BCA & ShopeePay untuk Indonesia.",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="id">
      <body className="min-h-screen bg-slate-50 font-sans text-slate-900">
        <AuthProvider>{children}</AuthProvider>
      </body>
    </html>
  );
}
