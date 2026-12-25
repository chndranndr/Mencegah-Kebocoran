"use client";

import React, { useCallback, useEffect, useState } from "react";
import { Play, Trash2 } from "lucide-react";
import { AppShell } from "@/components/AppShell";
import { ApiError, categoriesApi, rulesApi } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import type {
  CategoryDirection,
  CategoryDto,
  CategoryRuleDto,
  RuleMatchType,
  RuleTargetField,
} from "@/lib/types";

export default function RulesPage() {
  const { status } = useAuth();
  const [categories, setCategories] = useState<CategoryDto[]>([]);
  const [rules, setRules] = useState<CategoryRuleDto[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Category form
  const [catName, setCatName] = useState("");
  const [catDirection, setCatDirection] = useState<CategoryDirection>("expense");
  const [catParentId, setCatParentId] = useState("");

  // Rule form
  const [ruleCategoryId, setRuleCategoryId] = useState("");
  const [rulePriority, setRulePriority] = useState("100");
  const [ruleMatchType, setRuleMatchType] = useState<RuleMatchType>("keyword");
  const [ruleField, setRuleField] = useState<RuleTargetField>("any");
  const [rulePattern, setRulePattern] = useState("");
  const [onlyUncategorized, setOnlyUncategorized] = useState(true);

  const loadData = useCallback(async () => {
    if (status !== "authenticated") return;
    setError(null);
    try {
      const [cRes, rRes] = await Promise.all([
        categoriesApi.list(),
        rulesApi.list(),
      ]);
      setCategories(cRes.categories);
      setRules(rRes.rules);
    } catch (err) {
      setError(
        err instanceof ApiError
          ? err.message
          : "Gagal memuat kategori dan aturan.",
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

  const handleCreateCategory = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!catName.trim()) return;
    setError(null);
    setNotice(null);
    try {
      await categoriesApi.create({
        name: catName.trim(),
        direction: catDirection,
        parent_id: catParentId || null,
      });
      setCatName("");
      setCatParentId("");
      setNotice("Kategori berhasil ditambahkan.");
      await loadData();
    } catch (err) {
      setError(
        err instanceof ApiError ? err.message : "Gagal menambah kategori.",
      );
    }
  };

  const handleDeleteCategory = async (id: string) => {
    setError(null);
    try {
      await categoriesApi.remove(id);
      await loadData();
    } catch (err) {
      setError(
        err instanceof ApiError ? err.message : "Gagal menghapus kategori.",
      );
    }
  };

  const handleCreateRule = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!ruleCategoryId || !rulePattern.trim()) return;
    const priorityNum = parseInt(rulePriority, 10);
    if (Number.isNaN(priorityNum) || priorityNum < 0) {
      setError("Prioritas harus berupa angka >= 0.");
      return;
    }

    setError(null);
    setNotice(null);
    try {
      await rulesApi.create({
        category_id: ruleCategoryId,
        priority: priorityNum,
        match_type: ruleMatchType,
        pattern: rulePattern.trim(),
        field: ruleField,
        is_active: true,
      });
      setRulePattern("");
      setNotice("Aturan kategorisasi berhasil dibuat.");
      await loadData();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Gagal membuat aturan.");
    }
  };

  const handleToggleRule = async (rule: CategoryRuleDto) => {
    setError(null);
    try {
      await rulesApi.update(rule.id, { is_active: !rule.is_active });
      await loadData();
    } catch (err) {
      setError(
        err instanceof ApiError ? err.message : "Gagal memperbarui aturan.",
      );
    }
  };

  const handleDeleteRule = async (id: string) => {
    setError(null);
    try {
      await rulesApi.remove(id);
      await loadData();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Gagal menghapus aturan.");
    }
  };

  const handleApplyRules = async () => {
    setError(null);
    setNotice(null);
    try {
      const res = await rulesApi.apply({
        only_uncategorized: onlyUncategorized,
      });
      setNotice(
        `Aturan diterapkan: ${res.updated_count} transaksi berhasil diperbarui.`,
      );
    } catch (err) {
      setError(
        err instanceof ApiError ? err.message : "Gagal menerapkan aturan.",
      );
    }
  };

  const parentCategories = categories.filter((c) => !c.parent_id);
  const categoryMap = new Map(categories.map((c) => [c.id, c]));

  return (
    <AppShell
      title="Kategori & Aturan Otomatis"
      subtitle="Atur hierarki kategori 2 level (Kakeibo) dan aturan otomatis berbasis prioritas."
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
        {/* Categories */}
        <section className="space-y-4 rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
          <div>
            <h2 className="text-base font-semibold text-slate-900">
              Kategori (Maks. 2 Level)
            </h2>
            <p className="text-xs text-slate-500">
              Subkategori harus memiliki arah (pemasukan/pengeluaran) yang sama
              dengan induknya.
            </p>
          </div>

          <form onSubmit={handleCreateCategory} className="grid gap-2 sm:grid-cols-2">
            <input
              type="text"
              required
              placeholder="Nama kategori"
              value={catName}
              onChange={(e) => setCatName(e.target.value)}
              className="rounded-lg border border-slate-300 px-3 py-1.5 text-sm"
            />
            <select
              value={catDirection}
              onChange={(e) => {
                setCatDirection(e.target.value as CategoryDirection);
                setCatParentId("");
              }}
              className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm"
            >
              <option value="expense">Pengeluaran</option>
              <option value="income">Pemasukan</option>
            </select>
            <select
              value={catParentId}
              onChange={(e) => setCatParentId(e.target.value)}
              className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm"
            >
              <option value="">-- Kategori Induk (Level 1) --</option>
              {parentCategories
                .filter((p) => p.direction === catDirection)
                .map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
            </select>
            <button
              type="submit"
              className="rounded-lg bg-emerald-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-emerald-700"
            >
              Tambah Kategori
            </button>
          </form>

          <div className="space-y-3 pt-2">
            {(["expense", "income"] as const).map((dir) => (
              <div key={dir}>
                <h3 className="mb-1.5 text-xs font-semibold uppercase tracking-wider text-slate-500">
                  {dir === "expense" ? "Pengeluaran" : "Pemasukan"}
                </h3>
                <ul className="divide-y divide-slate-100 rounded-lg border border-slate-200">
                  {parentCategories
                    .filter((p) => p.direction === dir)
                    .map((parent) => {
                      const children = categories.filter(
                        (c) => c.parent_id === parent.id,
                      );
                      return (
                        <li key={parent.id} className="px-3 py-2 text-xs">
                          <div className="flex items-center justify-between">
                            <span className="font-semibold text-slate-900">
                              {parent.name}
                            </span>
                            <button
                              type="button"
                              onClick={() => handleDeleteCategory(parent.id)}
                              aria-label={`Hapus kategori ${parent.name}`}
                              className="rounded p-1 text-slate-400 hover:bg-rose-50 hover:text-rose-600"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                          {children.length > 0 && (
                            <ul className="mt-1 space-y-1 pl-4">
                              {children.map((child) => (
                                <li
                                  key={child.id}
                                  className="flex items-center justify-between text-slate-600"
                                >
                                  <span>↳ {child.name}</span>
                                  <button
                                    type="button"
                                    onClick={() => handleDeleteCategory(child.id)}
                                    aria-label={`Hapus kategori ${child.name}`}
                                    className="rounded p-0.5 text-slate-400 hover:bg-rose-50 hover:text-rose-600"
                                  >
                                    <Trash2 className="h-3 w-3" />
                                  </button>
                                </li>
                              ))}
                            </ul>
                          )}
                        </li>
                      );
                    })}
                </ul>
              </div>
            ))}
          </div>
        </section>

        {/* Rules */}
        <section className="space-y-4 rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
            <div>
              <h2 className="text-base font-semibold text-slate-900">
                Aturan Otomatis (Priority-Ordered)
              </h2>
              <p className="text-xs text-slate-500">
                Angka prioritas lebih kecil dieksekusi lebih dahulu.
              </p>
            </div>
            <div className="flex items-center gap-2">
              <label className="flex items-center gap-1.5 text-[11px] text-slate-600">
                <input
                  type="checkbox"
                  checked={onlyUncategorized}
                  onChange={(e) => setOnlyUncategorized(e.target.checked)}
                />
                Hanya belum berkategori
              </label>
              <button
                type="button"
                onClick={handleApplyRules}
                className="inline-flex items-center gap-1 rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-slate-800"
              >
                <Play className="h-3 w-3" />
                Terapkan Aturan
              </button>
            </div>
          </div>

          <form onSubmit={handleCreateRule} className="grid gap-2 sm:grid-cols-2">
            <input
              type="text"
              required
              placeholder="Pola (cth. kopi kenangan)"
              value={rulePattern}
              onChange={(e) => setRulePattern(e.target.value)}
              className="rounded-lg border border-slate-300 px-3 py-1.5 text-sm sm:col-span-2"
            />
            <select
              required
              value={ruleCategoryId}
              onChange={(e) => setRuleCategoryId(e.target.value)}
              className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm"
            >
              <option value="">-- Kategori Tujuan --</option>
              {categories.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.parent_id ? `↳ ${c.name}` : c.name} ({c.direction})
                </option>
              ))}
            </select>
            <input
              type="number"
              min={0}
              value={rulePriority}
              onChange={(e) => setRulePriority(e.target.value)}
              placeholder="Prioritas (0+)"
              className="rounded-lg border border-slate-300 px-3 py-1.5 text-sm tabular-nums"
            />
            <select
              value={ruleMatchType}
              onChange={(e) =>
                setRuleMatchType(e.target.value as RuleMatchType)
              }
              className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm"
            >
              <option value="keyword">Keyword</option>
              <option value="regex">Regex</option>
            </select>
            <select
              value={ruleField}
              onChange={(e) => setRuleField(e.target.value as RuleTargetField)}
              className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm"
            >
              <option value="any">Merchant atau Memo</option>
              <option value="merchant">Merchant saja</option>
              <option value="memo">Memo saja</option>
            </select>
            <button
              type="submit"
              className="rounded-lg bg-emerald-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-emerald-700 sm:col-span-2"
            >
              Tambah Aturan
            </button>
          </form>

          <ul className="divide-y divide-slate-100 rounded-lg border border-slate-200">
            {rules.length === 0 ? (
              <li className="px-3 py-6 text-center text-xs text-slate-400">
                Belum ada aturan kategorisasi otomatis.
              </li>
            ) : (
              rules.map((rule) => (
                <li
                  key={rule.id}
                  className="flex items-center justify-between gap-2 px-3 py-2.5 text-xs"
                >
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-slate-700">
                        #{rule.priority}
                      </span>
                      <span className="font-mono font-semibold text-slate-900">
                        {rule.pattern}
                      </span>
                      <span className="rounded border border-slate-200 px-1.5 py-0.5 text-[10px] text-slate-600">
                        {rule.match_type} · {rule.field}
                      </span>
                    </div>
                    <p className="mt-0.5 text-[11px] text-slate-500">
                      → {categoryMap.get(rule.category_id)?.name ?? "Kategori"}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <button
                      type="button"
                      onClick={() => handleToggleRule(rule)}
                      className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                        rule.is_active
                          ? "bg-emerald-50 text-emerald-700 border border-emerald-200"
                          : "bg-slate-100 text-slate-500 border border-slate-200"
                      }`}
                    >
                      {rule.is_active ? "Aktif" : "Nonaktif"}
                    </button>
                    <button
                      type="button"
                      onClick={() => handleDeleteRule(rule.id)}
                      aria-label={`Hapus aturan ${rule.pattern}`}
                      className="rounded p-1 text-slate-400 hover:bg-rose-50 hover:text-rose-600"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </li>
              ))
            )}
          </ul>
        </section>
      </div>
    </AppShell>
  );
}
