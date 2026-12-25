import React from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { StatementImportClient } from "../StatementImportClient";
import { ApiError, ingestStatement } from "@/lib/api";
import type { AccountDto, StatementImportResponse } from "@/lib/types";

vi.mock("@/lib/api", async () => {
  const actual = await vi.importActual<typeof import("@/lib/api")>("@/lib/api");
  return {
    ...actual,
    ingestStatement: vi.fn(),
  };
});

const mockedIngest = vi.mocked(ingestStatement);

const ACCOUNTS: AccountDto[] = [
  {
    id: "acc-bca",
    group_id: null,
    name: "BCA Tahapan",
    account_type: "bank",
    currency: "IDR",
    balance: "1000000.00",
    idr_balance: "1000000.00",
    institution: "Bank BCA",
  },
];

const PREVIEW_RESPONSE: StatementImportResponse = {
  format: "bca_pdf",
  committed: false,
  summary: {
    total: 4,
    baru: 1,
    duplikat: 1,
    transfer_terdeteksi: 1,
    perlu_review: 1,
  },
  rows: [
    {
      row_index: 0,
      status: "Baru",
      transaction: {
        id: null,
        kind: "expense",
        amount: "25000.00",
        currency: "IDR",
        occurred_at: "2026-12-01T00:00:00Z",
        posted_at: null,
        merchant: "Kopi Kenangan",
        memo: "QRIS",
        provider_ref: "REF-1",
      },
      matched_existing_id: null,
      transfer_candidate: null,
      suggested_category_id: null,
      admin_fee: null,
      error_reason: null,
    },
    {
      row_index: 1,
      status: "Duplikat",
      transaction: {
        id: null,
        kind: "expense",
        amount: "15000.00",
        currency: "IDR",
        occurred_at: "2026-12-01T00:00:00Z",
        posted_at: null,
        merchant: "Alfamart",
        memo: "Belanja",
        provider_ref: "REF-2",
      },
      matched_existing_id: "tx-existing",
      transfer_candidate: null,
      suggested_category_id: null,
      admin_fee: null,
      error_reason: null,
    },
    {
      row_index: 2,
      status: "Transfer Terdeteksi",
      transaction: {
        id: null,
        kind: "expense",
        amount: "101000.00",
        currency: "IDR",
        occurred_at: "2026-12-02T00:00:00Z",
        posted_at: null,
        merchant: "ShopeePay VA",
        memo: "Top-up",
        provider_ref: "REF-3",
      },
      matched_existing_id: null,
      transfer_candidate: {
        counterparty_account_id: "acc-spay",
        counterparty_transaction_id: "tx-spay",
        transfer_amount: "100000.00",
        direction: "bca_to_shopeepay",
      },
      suggested_category_id: null,
      admin_fee: "1000.00",
      error_reason: null,
    },
    {
      row_index: 3,
      status: "Perlu Review",
      transaction: null,
      matched_existing_id: null,
      transfer_candidate: null,
      suggested_category_id: null,
      admin_fee: null,
      error_reason: "Format nominal tidak dikenali",
    },
  ],
  account_balance: "874000.00",
};

describe("StatementImportClient", () => {
  beforeEach(() => {
    mockedIngest.mockReset();
    window.localStorage.clear();
  });

  it("renders all 4 Indonesian badges, fee indicator, clears password on success, and commits", async () => {
    const user = userEvent.setup();
    const onCommitted = vi.fn();

    mockedIngest
      .mockResolvedValueOnce(PREVIEW_RESPONSE)
      .mockResolvedValueOnce({ ...PREVIEW_RESPONSE, committed: true });

    const { container } = render(
      <StatementImportClient accounts={ACCOUNTS} onCommitted={onCommitted} />,
    );

    const fileInput = container.querySelector(
      "#import-file-input",
    ) as HTMLInputElement;
    const pdfFile = new File(["%PDF-1.4"], "bca-dec.pdf", {
      type: "application/pdf",
    });
    await user.upload(fileInput, pdfFile);

    const pwdInput = screen.getByLabelText(
      /Password PDF/i,
    ) as HTMLInputElement;
    await user.type(pwdInput, "rahasia123");
    expect(pwdInput.value).toBe("rahasia123");

    await user.click(screen.getByRole("button", { name: "Pratinjau Import" }));

    await waitFor(() => {
      expect(screen.getByText("Pratinjau Import (Dry-Run)")).toBeInTheDocument();
    });

    // Password cleared immediately after preview completes and never stored
    expect(pwdInput.value).toBe("");
    expect(JSON.stringify(window.localStorage)).not.toContain("rahasia123");

    // All 4 Indonesian status badges rendered
    expect(screen.getAllByText("Baru").length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText("Duplikat").length).toBeGreaterThanOrEqual(2);
    expect(
      screen.getAllByText("Transfer Terdeteksi").length,
    ).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText("Perlu Review").length).toBeGreaterThanOrEqual(2);

    // Fee indicator rendered
    expect(screen.getByText(/Biaya Admin Bank: Rp 1\.000,00/i)).toBeInTheDocument();

    // Commit flow
    await user.click(
      screen.getByRole("button", { name: "Konfirmasi & Simpan" }),
    );
    await waitFor(() => {
      expect(screen.getByText("Import Berhasil Disimpan")).toBeInTheDocument();
    });
    expect(mockedIngest).toHaveBeenLastCalledWith(
      expect.objectContaining({ commit: true, accountId: "acc-bca" }),
    );
    expect(onCommitted).toHaveBeenCalledTimes(1);
  });

  it("clears password immediately in finally when preview returns 422 INVALID_PASSWORD", async () => {
    const user = userEvent.setup();
    mockedIngest.mockRejectedValueOnce(
      new ApiError(422, "INVALID_PASSWORD", "Wrong PDF password"),
    );

    const { container } = render(
      <StatementImportClient accounts={ACCOUNTS} />,
    );
    const fileInput = container.querySelector(
      "#import-file-input",
    ) as HTMLInputElement;
    await user.upload(
      fileInput,
      new File(["%PDF"], "enc.pdf", { type: "application/pdf" }),
    );

    const pwdInput = screen.getByLabelText(
      /Password PDF/i,
    ) as HTMLInputElement;
    await user.type(pwdInput, "salah-banget");

    await user.click(screen.getByRole("button", { name: "Pratinjau Import" }));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(
        /PDF terenkripsi membutuhkan password yang benar/i,
      );
    });

    expect(pwdInput.value).toBe("");
    expect(JSON.stringify(window.localStorage)).not.toContain("salah-banget");
  });
});
