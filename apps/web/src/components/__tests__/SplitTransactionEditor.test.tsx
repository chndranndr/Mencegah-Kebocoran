import React, { useState } from "react";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import {
  SplitTransactionEditor,
  type SplitDraftRow,
} from "../SplitTransactionEditor";
import type { CategoryDto, TransactionSplitInput } from "@/lib/types";

const SAMPLE_CATEGORIES: CategoryDto[] = [
  { id: "cat-food", parent_id: null, name: "Makanan", direction: "expense" },
  { id: "cat-home", parent_id: null, name: "Rumah", direction: "expense" },
  { id: "cat-misc", parent_id: null, name: "Lainnya", direction: "expense" },
];

function Harness({
  initialRows,
  onValid,
}: {
  initialRows: SplitDraftRow[];
  onValid: (splits: TransactionSplitInput[] | null) => void;
}) {
  const [rows, setRows] = useState<SplitDraftRow[]>(initialRows);
  return (
    <SplitTransactionEditor
      totalAmount="100000.00"
      currency="IDR"
      categories={SAMPLE_CATEGORIES}
      rows={rows}
      onChange={setRows}
      onValidSplitsChange={onValid}
    />
  );
}

describe("SplitTransactionEditor", () => {
  it("detects a 0.01 mismatch and reports unallocated amount", () => {
    const onValid = vi.fn();
    render(
      <Harness
        initialRows={[
          { id: "1", category_id: "cat-food", amount: "50000.00", memo: "" },
          { id: "2", category_id: "cat-home", amount: "49999.99", memo: "" },
        ]}
        onValid={onValid}
      />,
    );

    expect(screen.getByRole("status")).toHaveTextContent(
      /Total split masih kurang Rp 0,01/i,
    );
  });

  it("emits exact canonical decimal strings when 3-way split balances to 100000.00", async () => {
    const user = userEvent.setup();
    const onValid = vi.fn();

    render(
      <Harness
        initialRows={[
          { id: "1", category_id: "cat-food", amount: "33333.34", memo: "A" },
          { id: "2", category_id: "cat-home", amount: "33333.33", memo: "B" },
          { id: "3", category_id: "cat-misc", amount: "33333.32", memo: "C" },
        ]}
        onValid={onValid}
      />,
    );

    expect(screen.getByRole("status")).toHaveTextContent(/masih kurang Rp 0,01/i);

    const thirdInput = screen.getByLabelText("Nominal Split #3");
    await user.clear(thirdInput);
    await user.type(thirdInput, "33333.33");

    expect(screen.getByRole("status")).toHaveTextContent("Seimbang");
    const lastCall = onValid.mock.calls.at(-1)?.[0] as TransactionSplitInput[];
    expect(lastCall).toEqual([
      { category_id: "cat-food", amount: "33333.34", memo: "A" },
      { category_id: "cat-home", amount: "33333.33", memo: "B" },
      { category_id: "cat-misc", amount: "33333.33", memo: "C" },
    ]);
  });
});
